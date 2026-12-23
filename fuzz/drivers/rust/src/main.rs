mod bindings;
mod wire_kernel;

use kanonak_canonical::{
    canonical_form, canonical_hash, canonical_scalar_lexical, carrier_of, CanonError, Carrier, Package, Statement,
    Subject, Value,
};
use kanonak_codec::{content_hash, deserialize, enum_member, serialize, type_matches, CodecError};
use kanonak_expression::{
    align, concat, evaluate_with_options, explain, normalize, ClosureTable, ConcatPart, EvalOptions, EvalValue,
    ExpressionError, MatchesPattern, NormalizeKind, TraceNode,
};
use serde_json::{json, Map, Value as Json};
use std::collections::HashMap;
use std::panic::catch_unwind;

fn text(token: &str) -> String {
    let bytes = (1..token.len())
        .step_by(2)
        .map(|at| u8::from_str_radix(&token[at..at + 2], 16).unwrap())
        .collect();
    String::from_utf8(bytes).unwrap()
}

fn encode(value: &str) -> String {
    let hex: String = value.bytes().map(|byte| format!("{byte:02x}")).collect();
    format!("={hex}")
}

struct Reader<'a> {
    tokens: std::str::Split<'a, char>,
}

impl Reader<'_> {
    fn token(&mut self) -> &str {
        self.tokens.next().unwrap()
    }

    fn many<T>(&mut self, read: impl Fn(&mut Self) -> T) -> Vec<T> {
        let count: usize = self.token().parse().unwrap();
        (0..count).map(|_| read(self)).collect()
    }

    fn statements(&mut self) -> Vec<Statement> {
        self.many(|r| Statement { predicate: text(r.token()), value: r.value() })
    }

    fn text(&mut self) -> String {
        text(self.token())
    }

    fn term(&mut self) -> Json {
        let token = self.token().to_owned();
        match &token[..1] {
            "x" => Json::from(text(&token)),
            "d" => Json::from(double(&token)),
            "t" => Json::from(true),
            "f" => Json::from(false),
            "l" => Json::from(self.many(Self::term)),
            "n" => {
                let kind = Json::from(self.text());
                let mut node: Map<String, Json> = self.many(|r| (r.text(), r.term())).into_iter().collect();
                node.insert("type".to_owned(), kind);
                Json::from(node)
            }
            _ => panic!("no term starts with {token}"),
        }
    }

    fn json(&mut self) -> Json {
        let token = self.token().to_owned();
        match &token[..1] {
            "x" => Json::from(text(&token)),
            "j" => serde_json::from_str(&text(&token)).unwrap(),
            "t" => Json::from(true),
            "f" => Json::from(false),
            "z" => Json::Null,
            "l" => Json::from(self.many(Self::json)),
            "o" => Json::from(self.many(|r| (r.text(), r.json())).into_iter().collect::<Map<_, _>>()),
            _ => panic!("no JSON starts with {token}"),
        }
    }

    fn node(&mut self) -> Map<String, Json> {
        object(self.json())
    }

    fn bound(&mut self) -> EvalValue {
        let token = self.token().to_owned();
        match &token[..1] {
            "x" => EvalValue::Str(text(&token)),
            "d" => EvalValue::Num(double(&token)),
            "l" => EvalValue::List(self.many(Self::bound)),
            "r" => EvalValue::Ref(self.text()),
            _ => panic!("no value starts with {token}"),
        }
    }

    fn value(&mut self) -> Value {
        match self.token() {
            "l" => {
                let carrier = carrier_of(&text(self.token()));
                let lexical = text(self.token());
                match carrier {
                    Some(carrier) => Value::Typed { carrier, lexical },
                    None => Value::Raw(lexical),
                }
            }
            "w" => Value::Raw(text(self.token())),
            "r" => Value::Reference(text(self.token())),
            "e" => {
                let name = match self.token() {
                    "-" => None,
                    name => Some(text(name)),
                };
                Value::Embedded { name, statements: self.statements() }
            }
            "i" => Value::List(self.many(Self::value)),
            kind => panic!("no value starts with {kind}"),
        }
    }
}

struct Refused;

impl From<CanonError> for Refused {
    fn from(_: CanonError) -> Self {
        Refused
    }
}

impl From<ExpressionError> for Refused {
    fn from(_: ExpressionError) -> Self {
        Refused
    }
}

impl From<CodecError> for Refused {
    fn from(_: CodecError) -> Self {
        Refused
    }
}

fn object(value: Json) -> Map<String, Json> {
    match value {
        Json::Object(node) => node,
        other => panic!("{other} is no node"),
    }
}

fn wire(value: &Json) -> String {
    match value {
        Json::Null => "z".to_owned(),
        Json::Bool(held) => if *held { "t" } else { "f" }.to_owned(),
        Json::String(string) => hexed(string),
        Json::Number(number) => hexed(&number.to_string()).replacen('x', "j", 1),
        Json::Array(items) => {
            let count = items.len();
            let items: String = items.iter().map(|item| format!(" {}", wire(item))).collect();
            format!("l {count}{items}")
        }
        Json::Object(node) => {
            let mut fields: Vec<String> = node.iter().map(|(name, held)| format!(" {} {}", hexed(name), wire(held))).collect();
            fields.sort();
            format!("o {}{}", fields.len(), fields.concat())
        }
    }
}

fn package() -> Json {
    json!({ "publisher": "example.com", "packageName": "data", "version": "1.0.0" })
}

/// The outcome of a line about a codec, or `None` for any other line.
fn coded(what: &str, reader: &mut Reader, schema: &Json) -> Option<Result<String, Refused>> {
    let outcome = match what {
        "package" => packaged(reader, schema),
        "write" => serialize(&reader.node(), schema).map(|node| encode(&wire(&Json::Object(node)))).map_err(Refused::from),
        "read" => read(&reader.node(), schema),
        "is" => {
            let class_uri = reader.text();
            type_matches(&reader.node(), &class_uri, schema)
                .map(|matches| encode(if matches { "1" } else { "0" }))
                .map_err(Refused::from)
        }
        "bind" => {
            let field = reader.token().to_owned();
            bindings::bound(&field, &reader.text()).ok_or(Refused)
        }
        "member" => Ok(encode(&match enum_member(schema, &reader.text()) {
            Some(found) => wire(&json!([found.enum_type, found.uri, found.member["label"]])),
            None => "-".to_owned(),
        })),
        _ => return None,
    };
    Some(outcome)
}

fn packaged(reader: &mut Reader, schema: &Json) -> Result<String, Refused> {
    let mut pkg = package();
    match reader.token() {
        "-" => {}
        label => pkg["label"] = Json::from(text(label)),
    }
    let nodes: Vec<_> = match reader.json() {
        Json::Array(nodes) => nodes.into_iter().map(object).collect(),
        other => panic!("{other} is no package"),
    };
    let form = kanonak_codec::canonical_form(&nodes, schema, &pkg)?;
    Ok(format!("{} {}", encode(&form), content_hash(&nodes, schema, &pkg)?))
}

fn read(json: &Map<String, Json>, schema: &Json) -> Result<String, Refused> {
    let node = deserialize(json, schema)?;
    let mut extra: Vec<&String> = node.get("$extra").and_then(Json::as_object).map_or(vec![], |all| all.keys().collect());
    extra.sort();
    let hashed = kanonak_codec::canonical_form(&[node.clone()], schema, &package()).map_or("-".to_owned(), |form| hexed(&form));
    let written = serialize(&node, schema).expect("what a codec reads, it writes");
    Ok(encode(&format!("{} {} {hashed}", wire(&json!(extra)), wire(&Json::Object(written)))))
}

fn double(token: &str) -> f64 {
    f64::from_bits(u64::from_str_radix(&token[1..], 16).unwrap())
}

fn hexed(value: &str) -> String {
    encode(value).replacen('=', "x", 1)
}

fn written(value: &EvalValue) -> String {
    match value {
        EvalValue::Num(number) if number.is_nan() => "nan".to_owned(),
        EvalValue::Num(number) => format!("d{:016x}", number.to_bits()),
        EvalValue::Str(string) => hexed(string),
        EvalValue::Ref(uri) => format!("r {}", hexed(uri)),
        EvalValue::List(items) => {
            let count = items.len();
            let items: String = items.iter().map(|item| format!(" {}", written(item))).collect();
            format!("l {count}{items}")
        }
    }
}

fn traced(trace: &TraceNode) -> String {
    let reference = |uri: &Option<String>| uri.as_deref().map_or("-".to_owned(), hexed);
    let children: String = trace.children.iter().map(|child| format!(" {}", traced(child))).collect();
    format!(
        "{} {} {} {} {}{children}",
        hexed(&trace.typ),
        written(&trace.value),
        reference(&trace.left_ref),
        reference(&trace.right_ref),
        trace.children.len()
    )
}

const VARIABLE: &str = "kanonak.org/transformations/VarRef";
const SAME: &str = "example.org/host/Same";
type Bound = HashMap<String, EvalValue>;

fn variable(node: &Json, bound: &Bound) -> Result<EvalValue, ExpressionError> {
    let name = node["varName"].as_str().filter(|_| node["type"] == VARIABLE);
    name.and_then(|name| bound.get(name)).cloned().ok_or_else(|| ExpressionError("the host has no such leaf".to_owned()))
}

fn evaluated(reader: &mut Reader) -> Result<String, Refused> {
    let mut bound: Bound = reader.many(|r| (r.text(), r.bound())).into_iter().collect();
    let closures: ClosureTable = reader
        .many(|r| (r.text(), r.many(|r| (r.text(), r.many(Reader::text))).into_iter().collect()))
        .into_iter()
        .collect();
    let tree = reader.term();
    let resolve = |node: &Json,
                   bound: &mut Bound,
                   again: &mut dyn FnMut(&Json, &mut Bound) -> Result<EvalValue, ExpressionError>| {
        if node["type"] != SAME {
            return variable(node, bound);
        }
        match &node["of"] {
            of @ Json::Object(_) => again(of, bound),
            _ => Err(ExpressionError("Same is missing of".to_owned())),
        }
    };
    let resolve_ref = |node: &Json, bound: &mut Bound| match variable(node, bound)? {
        EvalValue::Ref(uri) => Ok(uri),
        _ => Err(ExpressionError("the variable is no reference".to_owned())),
    };
    let options = EvalOptions { closures: Some(&closures), resolve_ref: Some(&resolve_ref) };
    let value = evaluate_with_options(&tree, &mut bound, &resolve, &options);
    let trace = explain(&tree, &mut bound, &resolve, Some(&options));
    assert_eq!(value.is_err(), trace.is_err(), "evaluate and explain disagree");
    let trace = trace?;
    assert_eq!(written(&value?), written(&trace.value), "evaluate and explain disagree");
    align(&tree, &trace).expect("a trace aligns with its own expression");
    Ok(encode(&traced(&trace)))
}

fn result(line: &str, schema: &Json) -> Result<String, Refused> {
    let mut reader = Reader { tokens: line.split(' ') };
    let what = reader.token().to_owned();
    if let Some(outcome) = coded(&what, &mut reader, schema) {
        return outcome;
    }
    match what.as_str() {
        "lexical" => {
            let carrier = Carrier::from_tag(reader.token()).unwrap();
            return Ok(encode(&canonical_scalar_lexical(carrier, &text(reader.token()))?));
        }
        "wire-read" | "wire-write" => return Ok(encode(&wire_kernel::wired(&what, reader.tokens))),
        "matches" => {
            let pattern = MatchesPattern::new(&text(reader.token()))?;
            let answers = reader.many(|r| if pattern.is_match(&text(r.token())) { "1" } else { "0" });
            return Ok(encode(&answers.concat()));
        }
        "evaluate" | "near" => return evaluated(&mut reader),
        "concat" => {
            let parts = reader.many(|r| ConcatPart { typ: r.text(), value: r.bound() });
            return Ok(encode(&written(&EvalValue::List(concat(parts)?))));
        }
        "normalize" => {
            let kind: NormalizeKind = reader.text().parse()?;
            return Ok(encode(&normalize(&reader.text(), kind)));
        }
        _ => {}
    }
    let subjects = reader.many(|r| Subject { uri: text(r.token()), statements: r.statements() });
    let package = Package { subjects };
    Ok(format!("{} {}", encode(&canonical_form(&package)?), canonical_hash(&package)?))
}

fn main() {
    let arguments: Vec<String> = std::env::args().collect();
    let input = std::fs::read_to_string(&arguments[1]).unwrap();
    let schema: Json = serde_json::from_str(&std::fs::read_to_string(&arguments[3]).unwrap()).unwrap();
    let mut output = String::new();
    for line in input.lines() {
        match catch_unwind(|| result(line, &schema)) {
            Ok(Ok(value)) => output.push_str(&value),
            Ok(Err(_)) => output.push('!'),
            Err(_) => output.push_str("?panic"),
        }
        output.push('\n');
    }
    std::fs::write(&arguments[2], output).unwrap();
}
