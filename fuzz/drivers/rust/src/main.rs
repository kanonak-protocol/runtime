use kanonak_canonical::{
    canonical_form, canonical_hash, canonical_scalar_lexical, carrier_of, CanonError, Carrier, Package, Statement,
    Subject, Value,
};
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

fn result(line: &str) -> Result<String, CanonError> {
    let mut reader = Reader { tokens: line.split(' ') };
    if reader.token() == "lexical" {
        let carrier = Carrier::from_tag(reader.token()).unwrap();
        return Ok(encode(&canonical_scalar_lexical(carrier, &text(reader.token()))?));
    }
    let subjects = reader.many(|r| Subject { uri: text(r.token()), statements: r.statements() });
    let package = Package { subjects };
    Ok(format!("{} {}", encode(&canonical_form(&package)?), canonical_hash(&package)?))
}

fn main() {
    let arguments: Vec<String> = std::env::args().collect();
    let input = std::fs::read_to_string(&arguments[1]).unwrap();
    let mut output = String::new();
    for line in input.lines() {
        match catch_unwind(|| result(line)) {
            Ok(Ok(value)) => output.push_str(&value),
            Ok(Err(_)) => output.push('!'),
            Err(_) => output.push_str("?panic"),
        }
        output.push('\n');
    }
    std::fs::write(&arguments[2], output).unwrap();
}
