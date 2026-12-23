//! Kanonak expression runtime (expressionRuntimeVersion "2").
//!
//! A small, deterministic tree-walker that folds a `kanonak.org/transformations`
//! (`tx`) + `kanonak.org/math` expression tree to a VALUE. A faithful port of
//! the reference TypeScript kernel, verified against the shared parity vectors
//! — including the determinism traps (Round half-away-from-zero, floored
//! Modulo, Sign(0)=0, comparisons as 1/0, the pinned Matches dialect).
//!
//! VALUE DOMAIN (v2): `number | string | ref | list` ([`EvalValue`]).
//! Booleans and comparison results remain `1.0`/`0.0` numbers; a ref is a
//! canonical versionless URI identity; ABSENCE IS THE EMPTY LIST — there is
//! no null. The caller's `resolve` may return any value: a property read is
//! just a caller leaf that returns a list. The kernel NEVER touches a graph.
//!
//! ERROR CONTRACT: computations fail LOUD (arithmetic on a non-number, an
//! aggregate over non-numeric elements, Min/Max/Average/Median on empty, a nested
//! list in Join, an out-of-subset Matches pattern, an
//! `EpochMilliseconds`/`EpochDays` source that isn't a date-time or a date in
//! its lexical form, a `UriPublisher`/`UriPackage`/`UriName` ref that isn't
//! `publisher/package/name`, a part given to [`concat`] that is a URI segment
//! with no value, a [`NormalizeKind`] named by text that isn't one of the four);
//! predicates fail CLOSED
//! (`Equals` cross-kind, the ordering comparisons on non-numbers, and
//! `StartsWith` on any operand but a string yield `0.0`, never an error).
//! `UriPublisher`, `UriPackage` and `UriName` of anything but a ref fold to
//! absence, the empty list: the spec's "undefined" for a source with no URI.
//!
//! LAMBDA BINDING: the iterating operators (Filter/ListMap/ForEach) bind
//! their `loopVar` per element; within their bodies — and only there — a
//! `tx.VarRef` naming a lexically-enclosing loopVar is resolved by the
//! kernel (innermost binder wins). Every other leaf is the caller's, and
//! the `evaluate` handed back to `resolve` carries the frames in force at the
//! leaf, so a caller subtree keeps the lexical scope it was written in
//! (runtime#25).
//!
//! MATCHES: the pinned RE2-compatible XSD-regex subset. `.` and quantifiers
//! count Unicode CODE POINTS (this engine's native rune model); the shorthand
//! classes are ASCII by textual expansion; `\b`/`\B` compile as `(?-u:\b)` —
//! the ASCII word boundary. Out-of-subset constructs are loud errors.
//!
//! Operator/literal type tags are matched against `&'static str` URIs (the
//! frozen canonical URIs, in static dispatch tables and named constants) — no
//! allocation in the evaluation hot path. [`evaluates`] answers from those same
//! tables, so it cannot drift from what the fold dispatches.

use serde_json::Value as Json;
use std::collections::HashSet;
use std::sync::OnceLock;

/// The frozen expression-runtime version (determinism contract). Not hashed.
pub const EXPRESSION_RUNTIME_VERSION: &str = "2";

/// An evaluation error. Determinism traps and structural problems raise this —
/// never `NaN`/`Inf`, never a silent coercion.
#[derive(Debug, Clone)]
pub struct ExpressionError(pub String);

impl std::fmt::Display for ExpressionError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}", self.0)
    }
}

impl std::error::Error for ExpressionError {}

fn err<T>(msg: impl Into<String>) -> Result<T, ExpressionError> {
    Err(ExpressionError(msg.into()))
}

/// The v2 value domain: `number | string | ref | list`. Booleans are
/// `1.0`/`0.0` numbers; absence is the empty list; there is no null. A `Ref`
/// carries a canonical versionless URI (`publisher/package/name`) and is
/// distinct from `Str` so `Equals` can hold the cross-kind-is-false rule.
#[derive(Debug, Clone, PartialEq)]
pub enum EvalValue {
    Num(f64),
    Str(String),
    Ref(String),
    List(Vec<EvalValue>),
}

impl EvalValue {
    fn kind(&self) -> &'static str {
        match self {
            EvalValue::Num(_) => "number",
            EvalValue::Str(_) => "string",
            EvalValue::Ref(_) => "ref",
            EvalValue::List(_) => "list",
        }
    }
}

/// Resolve any node the kernel does not recognise as an operator or literal —
/// a binding (`tx.VarRef`), a host graph read (a property-read leaf returning
/// a list), or a domain leaf — to a value. `ctx` is opaque caller state;
/// `recurse` is handed back so a domain leaf containing sub-expressions can
/// recurse into the kernel (WITH the lambda frames in force at the leaf — see
/// the caller's scope).
pub type Resolve<'a, C> = &'a dyn Fn(
    &Json,
    &mut C,
    &mut dyn FnMut(&Json, &mut C) -> Result<EvalValue, ExpressionError>,
) -> Result<EvalValue, ExpressionError>;

/// Resolve an identity leaf inside an ordered comparison — any operand node
/// that is not a `tx.UriLiteral` — to a member's canonical versionless URI.
/// The identity-domain mirror of [`Resolve`].
pub type ResolveRef<'a, C> = &'a dyn Fn(&Json, &mut C) -> Result<String, ExpressionError>;

/// The transitive closures ordered comparisons consult, keyed by the ordering
/// property's canonical URI, then by member. Flat, already-closed data. The
/// kernel does set membership only; it never computes a closure or reasons.
pub type ClosureTable =
    std::collections::HashMap<String, std::collections::HashMap<String, Vec<String>>>;

/// Optional evaluation context for the ordered comparisons. Absent (or missing
/// a needed entry), an ordered comparison fails loudly.
pub struct EvalOptions<'a, C> {
    pub closures: Option<&'a ClosureTable>,
    pub resolve_ref: Option<ResolveRef<'a, C>>,
}

/// One node of an evaluation trace — the verdict tree [`explain`] returns.
/// Mirrors the expression; a short-circuited operand is ABSENT from
/// `children`; an iterating operator's children are its source trace followed
/// by one body trace per visited element; ordered comparisons carry
/// `left_ref`/`right_ref` instead of children. A runtime return shape, not an
/// ontology class.
#[derive(Debug, Clone)]
pub struct TraceNode {
    pub typ: String,
    pub value: EvalValue,
    pub children: Vec<TraceNode>,
    pub left_ref: Option<String>,
    pub right_ref: Option<String>,
}

/// Operand shape per operator, derived from the `tx` superclass hierarchy.
#[derive(Clone, Copy)]
enum Arity {
    Unary { operand: &'static str },
    Binary { left: &'static str, right: &'static str },
    Nary { operands: &'static str },
    Ternary { a: &'static str, b: &'static str, c: &'static str },
}

const ARITH: Arity = Arity::Binary { left: "arithLeft", right: "arithRight" };
const COMPARE: Arity = Arity::Binary { left: "compareLeft", right: "compareRight" };
const VALUE: Arity = Arity::Unary { operand: "value" };

/// The frozen dispatch table for the numeric/boolean core, keyed by type URI.
/// `Not` is handled explicitly (boolean, not numeric-unary semantics).
const OPERATOR_ARITY: &[(&str, Arity)] = &[
    ("kanonak.org/transformations/Add", ARITH),
    ("kanonak.org/transformations/Subtract", ARITH),
    ("kanonak.org/transformations/Multiply", ARITH),
    ("kanonak.org/transformations/Divide", ARITH),
    ("kanonak.org/math/Power", ARITH),
    ("kanonak.org/math/Modulo", ARITH),
    ("kanonak.org/math/Minimum", ARITH),
    ("kanonak.org/math/Maximum", ARITH),
    ("kanonak.org/transformations/Abs", VALUE),
    ("kanonak.org/transformations/Negate", VALUE),
    ("kanonak.org/math/Exp", VALUE),
    ("kanonak.org/math/Ln", VALUE),
    ("kanonak.org/math/Log10", VALUE),
    ("kanonak.org/math/Sqrt", VALUE),
    ("kanonak.org/math/Floor", VALUE),
    ("kanonak.org/math/Ceil", VALUE),
    ("kanonak.org/math/Round", VALUE),
    ("kanonak.org/math/Sign", VALUE),
    ("kanonak.org/transformations/Equals", COMPARE),
    ("kanonak.org/transformations/GreaterThan", COMPARE),
    ("kanonak.org/transformations/LessThan", COMPARE),
    ("kanonak.org/transformations/GreaterThanOrEqual", COMPARE),
    ("kanonak.org/transformations/LessThanOrEqual", COMPARE),
    (STARTS_WITH, COMPARE),
    ("kanonak.org/transformations/And", Arity::Nary { operands: "operands" }),
    ("kanonak.org/transformations/Or", Arity::Nary { operands: "operands" }),
    (
        "kanonak.org/math/Clip",
        Arity::Ternary { a: "clipValue", b: "clipLower", c: "clipUpper" },
    ),
];

fn operator_arity(typ: &str) -> Option<Arity> {
    OPERATOR_ARITY.iter().find(|(t, _)| *t == typ).map(|&(_, arity)| arity)
}

/// The operators the fold dispatches by name, beside its tables.
const NOT: &str = "kanonak.org/transformations/Not";
const IS_AT_LEAST: &str = "kanonak.org/transformations/IsAtLeast";
const DOMINATES: &str = "kanonak.org/transformations/Dominates";
const CONTAINS: &str = "kanonak.org/transformations/Contains";
const IS_SET: &str = "kanonak.org/transformations/IsSet";
const LIST_ITEM_AT: &str = "kanonak.org/transformations/ListItemAt";
const MATCHES: &str = "kanonak.org/transformations/Matches";
const NAME_BASED_UUID: &str = "kanonak.org/transformations/NameBasedUuid";
const EPOCH_MILLISECONDS: &str = "kanonak.org/transformations/EpochMilliseconds";
const EPOCH_DAYS: &str = "kanonak.org/transformations/EpochDays";
const URI_PUBLISHER: &str = "kanonak.org/transformations/UriPublisher";
const URI_PACKAGE: &str = "kanonak.org/transformations/UriPackage";
const URI_NAME: &str = "kanonak.org/transformations/UriName";
const STARTS_WITH: &str = "kanonak.org/transformations/StartsWith";

/// The literal classes the kernel answers itself (see `literal_value`).
const INTEGER_LITERAL: &str = "kanonak.org/transformations/IntegerLiteral";
const DECIMAL_LITERAL: &str = "kanonak.org/transformations/DecimalLiteral";
const BOOLEAN_LITERAL: &str = "kanonak.org/transformations/BooleanLiteral";
const STRING_LITERAL: &str = "kanonak.org/transformations/StringLiteral";
const URI_LITERAL: &str = "kanonak.org/transformations/UriLiteral";

/// IteratingExpression operators: `source` + `loopVar` + the body operand,
/// keyed by type URI.
const ITERATOR_BODY: &[(&str, &str)] = &[
    ("kanonak.org/transformations/ForEach", "emit"),
    ("kanonak.org/transformations/ListMap", "mapBody"),
    ("kanonak.org/transformations/Filter", "predicate"),
];

/// The iterating operators' body operand, keyed by type URI.
fn iterator_body(typ: &str) -> Option<&'static str> {
    ITERATOR_BODY.iter().find(|(t, _)| *t == typ).map(|&(_, body)| body)
}

/// Floored modulo (the host `%` truncates toward zero): Modulo(-7,3) = 2.
fn floored_mod(a: f64, b: f64) -> Result<f64, ExpressionError> {
    if b == 0.0 {
        return err("Modulo by zero");
    }
    Ok(a - b * (a / b).floor())
}

/// Round half away from zero: Round(-2.5) = -3, Round(2.5) = 3.
fn round_half_away(a: f64) -> f64 {
    a.round()
}

fn sign(x: f64) -> f64 {
    if x > 0.0 {
        1.0
    } else if x < 0.0 {
        -1.0
    } else {
        0.0 // matches JS Math.sign for +0/-0 within the always-finite domain
    }
}

fn truthy(n: f64) -> bool {
    n != 0.0
}

fn boolnum(b: bool) -> f64 {
    if b {
        1.0
    } else {
        0.0
    }
}

fn require_num(v: &EvalValue, op: &str) -> Result<f64, ExpressionError> {
    match v {
        EvalValue::Num(n) => Ok(*n),
        other => err(format!("{op} requires a numeric operand, got {}", other.kind())),
    }
}

/// Unary numeric primitives — the authored, determinism-bearing folds.
fn unary(typ: &str, x: f64) -> Result<f64, ExpressionError> {
    match typ {
        "kanonak.org/transformations/Abs" => Ok(x.abs()),
        "kanonak.org/transformations/Negate" => Ok(-x),
        "kanonak.org/math/Exp" => Ok(x.exp()),
        "kanonak.org/math/Ln" => {
            if x <= 0.0 {
                err("Ln of a non-positive number")
            } else {
                Ok(x.ln())
            }
        }
        "kanonak.org/math/Log10" => {
            if x <= 0.0 {
                err("Log10 of a non-positive number")
            } else {
                Ok(x.log10())
            }
        }
        "kanonak.org/math/Sqrt" => {
            if x < 0.0 {
                err("Sqrt of a negative number")
            } else {
                Ok(x.sqrt())
            }
        }
        "kanonak.org/math/Floor" => Ok(x.floor()),
        "kanonak.org/math/Ceil" => Ok(x.ceil()),
        "kanonak.org/math/Round" => Ok(round_half_away(x)),
        "kanonak.org/math/Sign" => Ok(sign(x)),
        _ => err(format!("No unary primitive for {typ}")),
    }
}

/// Binary ARITHMETIC primitives — computations, fail loud.
fn binary_arith(typ: &str, a: f64, b: f64) -> Result<f64, ExpressionError> {
    match typ {
        "kanonak.org/transformations/Add" => Ok(a + b),
        "kanonak.org/transformations/Subtract" => Ok(a - b),
        "kanonak.org/transformations/Multiply" => Ok(a * b),
        "kanonak.org/transformations/Divide" => {
            if b == 0.0 {
                err("Divide by zero")
            } else {
                Ok(a / b)
            }
        }
        "kanonak.org/math/Power" => Ok(a.powf(b)),
        "kanonak.org/math/Modulo" => floored_mod(a, b),
        "kanonak.org/math/Minimum" => Ok(a.min(b)),
        "kanonak.org/math/Maximum" => Ok(a.max(b)),
        _ => err(format!("No arithmetic primitive for {typ}")),
    }
}

/// Ordering comparisons — PREDICATES: on non-numeric operands they fail
/// CLOSED (`0.0`), matching the reference engine and SHACL's verdict for a
/// non-comparable value.
fn binary_order(typ: &str, a: f64, b: f64) -> Option<f64> {
    match typ {
        "kanonak.org/transformations/GreaterThan" => Some(boolnum(a > b)),
        "kanonak.org/transformations/LessThan" => Some(boolnum(a < b)),
        "kanonak.org/transformations/GreaterThanOrEqual" => Some(boolnum(a >= b)),
        "kanonak.org/transformations/LessThanOrEqual" => Some(boolnum(a <= b)),
        _ => None,
    }
}

fn is_order_comparison(typ: &str) -> bool {
    matches!(
        typ,
        "kanonak.org/transformations/GreaterThan"
            | "kanonak.org/transformations/LessThan"
            | "kanonak.org/transformations/GreaterThanOrEqual"
            | "kanonak.org/transformations/LessThanOrEqual"
    )
}

/// Polymorphic value equality — the full `tx.Equals` contract: value equality
/// for scalars, URI-key identity for refs, lists never equal, cross-kind
/// false. Never errors.
fn values_equal(a: &EvalValue, b: &EvalValue) -> bool {
    match (a, b) {
        (EvalValue::Num(x), EvalValue::Num(y)) => x == y,
        (EvalValue::Str(x), EvalValue::Str(y)) => x == y,
        (EvalValue::Ref(x), EvalValue::Ref(y)) => x == y,
        _ => false,
    }
}

fn node_type(node: &Json) -> Result<&str, ExpressionError> {
    match node.get("type").and_then(Json::as_str) {
        Some(t) => Ok(t),
        None => err("Expression node has no 'type'"),
    }
}

fn operand<'a>(node: &'a Json, typ: &str, key: &str) -> Result<&'a Json, ExpressionError> {
    match node.get(key) {
        Some(v) if v.is_object() => Ok(v),
        _ => err(format!("{typ} is missing operand '{key}'")),
    }
}

/// A BooleanLiteral's value, read as xsd:boolean reads it: the booleans, or the lexical forms true, false, 1 and 0.
/// Anything else is refused, since it was once read as false without a word (kanonak-protocol/runtime#103).
fn boolean_literal_value(b: Option<&Json>) -> Result<bool, ExpressionError> {
    match b {
        Some(Json::Bool(b)) => Ok(*b),
        Some(Json::String(s)) if s == "true" || s == "1" => Ok(true),
        Some(Json::String(s)) if s == "false" || s == "0" => Ok(false),
        None => err("BooleanLiteral is missing booleanLiteral"),
        Some(other) => err(format!(
            "BooleanLiteral's booleanLiteral must be an xsd:boolean (true, false, \"1\" or \"0\"), got {other}"
        )),
    }
}

/// Value of a literal node, or `None` if it is not a literal. `StringLiteral`
/// and `UriLiteral` are kernel-known in v2 (a UriLiteral's `refTo` IS its
/// identity, the way a literal's number is its value).
fn literal_value(node: &Json, typ: &str) -> Result<Option<EvalValue>, ExpressionError> {
    match typ {
        INTEGER_LITERAL => Ok(as_number(node.get("integerLiteral")).map(EvalValue::Num)),
        DECIMAL_LITERAL => Ok(as_number(node.get("decimalLiteral")).map(EvalValue::Num)),
        BOOLEAN_LITERAL => Ok(Some(EvalValue::Num(boolnum(boolean_literal_value(node.get("booleanLiteral"))?)))),
        STRING_LITERAL => match node.get("stringLiteral") {
            Some(Json::String(s)) => Ok(Some(EvalValue::Str(s.clone()))),
            _ => err("StringLiteral is missing stringLiteral"),
        },
        URI_LITERAL => match node.get("refTo") {
            Some(Json::String(s)) if !s.is_empty() => Ok(Some(EvalValue::Ref(s.clone()))),
            _ => err("UriLiteral is missing refTo"),
        },
        _ => Ok(None),
    }
}

fn as_number(v: Option<&Json>) -> Option<f64> {
    match v {
        Some(Json::Number(n)) => n.as_f64(),
        Some(Json::String(s)) => s.parse::<f64>().ok(),
        _ => None,
    }
}

/// Stringify one Join element. Numbers follow the ECMAScript number-to-string
/// rule RFC 8785 pins (integers without a decimal point); refs stringify to
/// their LOCAL name; a nested list is a loud computation error.
fn join_element(v: &EvalValue) -> Result<String, ExpressionError> {
    match v {
        EvalValue::Str(s) => Ok(s.clone()),
        EvalValue::Num(n) => Ok(format_number(*n)),
        EvalValue::Ref(r) => Ok(r.rsplit('/').next().unwrap_or(r).to_string()),
        EvalValue::List(_) => err("Join cannot stringify a nested list"),
    }
}

/// The shortest decimal that reads back as `d`, in scientific notation, and the even one of two equally near, as RFC
/// 8785 requires. `{:e}` finds the length and rounds such a tie up, which a float widened to a double often is; a
/// stated precision rounds it to even. Beside a power of two the nearest decimal of that length may not read back.
fn shortest_scientific(d: f64) -> String {
    let shortest = format!("{:e}", d);
    let fraction = shortest
        .split_once('e')
        .and_then(|(mantissa, _)| mantissa.split_once('.'))
        .map_or(0, |(_, fraction)| fraction.len());
    let nearest = format!("{:.*e}", fraction, d);
    if nearest.parse() == Ok(d) {
        nearest
    } else {
        shortest
    }
}

/// ECMAScript's Number::toString of a finite, non-zero double: RFC 8785's number notation, re-derived from the
/// shortest digits, plain while -6 < n <= 21.
fn ecmascript_double_token(d: f64) -> String {
    let sign = if d < 0.0 { "-" } else { "" };
    let scientific = shortest_scientific(d.abs());
    let (mantissa, exponent) = scientific
        .split_once('e')
        .expect("Rust's {:e} always writes an exponent");
    let exponent: i32 = exponent.parse().expect("Rust's {:e} exponent is an integer");
    let (int_part, frac_part) = mantissa.split_once('.').unwrap_or((mantissa, ""));
    let combined = format!("{}{}", int_part, frac_part);
    let lead = combined.len() - combined.trim_start_matches('0').len();
    let digits = combined[lead..].trim_end_matches('0');
    let n = int_part.len() as i32 - lead as i32 + exponent;
    let k = digits.len() as i32;
    let body = if k <= n && n <= 21 {
        format!("{}{}", digits, "0".repeat((n - k) as usize))
    } else if 0 < n && n <= 21 {
        format!("{}.{}", &digits[..n as usize], &digits[n as usize..])
    } else if -6 < n && n <= 0 {
        format!("0.{}{}", "0".repeat((-n) as usize), digits)
    } else {
        let e = n - 1;
        let head = if k == 1 {
            digits.to_string()
        } else {
            format!("{}.{}", &digits[..1], &digits[1..])
        };
        format!("{}e{}{}", head, if e >= 0 { "+" } else { "-" }, e.abs())
    };
    format!("{}{}", sign, body)
}

/// ECMAScript's number-to-string.
fn format_number(n: f64) -> String {
    if n == 0.0 {
        "0".to_string()
    } else if n.is_nan() {
        "NaN".to_string()
    } else if n.is_infinite() {
        if n > 0.0 { "Infinity" } else { "-Infinity" }.to_string()
    } else {
        ecmascript_double_token(n)
    }
}

/// `IsSet`: the empty list (absence) and the empty string are unset;
/// everything else — including 0 — is set.
fn is_set(v: &EvalValue) -> bool {
    match v {
        EvalValue::Str(s) => !s.is_empty(),
        EvalValue::List(l) => !l.is_empty(),
        _ => true,
    }
}

/// The non-iterating list family: the operators folded over their `source`
/// operand by [`list_fold`], keyed by type URI.
const LIST_FOLDS: &[&str] = &[
    "kanonak.org/transformations/Count",
    "kanonak.org/transformations/Sum",
    "kanonak.org/transformations/Min",
    "kanonak.org/transformations/Max",
    "kanonak.org/transformations/Average",
    "kanonak.org/transformations/Median",
    "kanonak.org/transformations/Join",
    "kanonak.org/transformations/Reverse",
];

fn is_list_fold(typ: &str) -> bool {
    LIST_FOLDS.contains(&typ)
}

/// The `source`-operand folds for the non-iterating list family. Normative
/// semantics frozen from the SDK reference engine: Sum on empty = 0;
/// Min/Max/Average/Median on empty = loud error; Count type-agnostic.
fn list_fold(typ: &str, list: Vec<EvalValue>, node: &Json) -> Result<EvalValue, ExpressionError> {
    match typ {
        "kanonak.org/transformations/Count" => Ok(EvalValue::Num(list.len() as f64)),
        "kanonak.org/transformations/Sum" => {
            let mut total = 0.0;
            for el in &list {
                total += require_num(el, "Sum")?;
            }
            Ok(EvalValue::Num(total))
        }
        "kanonak.org/transformations/Min" | "kanonak.org/transformations/Max" => {
            let name = if typ.ends_with("Min") { "Min" } else { "Max" };
            if list.is_empty() {
                return err(format!("{name} on an empty list is undefined; guard with IsSet"));
            }
            let mut best = require_num(&list[0], name)?;
            for el in &list[1..] {
                let n = require_num(el, name)?;
                if (name == "Min" && n < best) || (name == "Max" && n > best) {
                    best = n;
                }
            }
            Ok(EvalValue::Num(best))
        }
        "kanonak.org/transformations/Average" => {
            if list.is_empty() {
                return err("Average on an empty list is undefined; guard with IsSet");
            }
            let mut total = 0.0;
            for el in &list {
                total += require_num(el, "Average")?;
            }
            Ok(EvalValue::Num(total / list.len() as f64))
        }
        "kanonak.org/transformations/Median" => {
            if list.is_empty() {
                return err("Median on an empty list is undefined; guard with IsSet");
            }
            let mut nums = Vec::with_capacity(list.len());
            for el in &list {
                nums.push(require_num(el, "Median")?);
            }
            nums.sort_by(f64::total_cmp);
            let middle = nums.len() / 2;
            Ok(EvalValue::Num(if nums.len() % 2 == 1 {
                nums[middle]
            } else {
                (nums[middle - 1] + nums[middle]) / 2.0
            }))
        }
        "kanonak.org/transformations/Join" => {
            let sep = node.get("separator").and_then(Json::as_str).unwrap_or("");
            let mut parts = Vec::with_capacity(list.len());
            for el in &list {
                parts.push(join_element(el)?);
            }
            Ok(EvalValue::Str(parts.join(sep)))
        }
        "kanonak.org/transformations/Reverse" => {
            let mut l = list;
            l.reverse();
            Ok(EvalValue::List(l))
        }
        _ => err(format!("No list fold for {typ}")),
    }
}

/// KindPredicates the kernel can answer over ITS value domain. `IsBoolean` /
/// `IsEmbedded` name host-only kinds and fall through to `resolve`.
fn kind_predicate(typ: &str, v: &EvalValue) -> Option<f64> {
    match typ {
        "kanonak.org/transformations/IsString" => Some(boolnum(matches!(v, EvalValue::Str(_)))),
        "kanonak.org/transformations/IsNumber" => Some(boolnum(matches!(v, EvalValue::Num(_)))),
        "kanonak.org/transformations/IsReference" => Some(boolnum(matches!(v, EvalValue::Ref(_)))),
        "kanonak.org/transformations/IsList" => Some(boolnum(matches!(v, EvalValue::List(_)))),
        _ => None,
    }
}

/// The KindPredicates [`kind_predicate`] answers, keyed by type URI.
const KIND_PREDICATES: &[&str] = &[
    "kanonak.org/transformations/IsString",
    "kanonak.org/transformations/IsNumber",
    "kanonak.org/transformations/IsReference",
    "kanonak.org/transformations/IsList",
];

fn is_kind_predicate(typ: &str) -> bool {
    KIND_PREDICATES.contains(&typ)
}

// ---------------------------------------------------------------------------
// Matches — the pinned RE2-compatible XSD-regex subset.
// ---------------------------------------------------------------------------

/// Validate a `Matches` pattern against the pinned subset — the intersection of
/// RE2 and the host regex engines, chosen so every port compiles the same
/// pattern to the same language. RE2 is both the restrictive common denominator
/// and ReDoS-safe (no catastrophic backtracking), which is a REQUIREMENT for a
/// predicate that may gate on adversarial input. Out-of-subset constructs are a
/// LOUD error, the same discipline as Round/Modulo; WIDENING the subset later
/// (an error becoming a defined result) is additive within v2.
///
/// Checks the WHOLE pattern, flag prefix included, through the same parser
/// [`matches()`] and the `tx.Matches` fold use — so this pre-flight and the
/// evaluator can never disagree about what is a valid pattern.
///
/// COUNTING UNIT — pinned: `.` and quantifiers count Unicode CODE POINTS, in
/// every port (this engine's native rune model). An astral-plane character is
/// ONE `.`, and `.{3}` matches exactly three code points — matching RE2's rune
/// model and Python's, and what SHACL/SPARQL string length means.
///
/// Allowed: literals; `.`; anchors `^` `$`; alternation `|`; groups `(...)`,
/// `(?:...)`; a WHOLE-PATTERN flag prefix over `i`/`m`/`s` (`(?i)` at position
/// 0 only, each flag at most once — each port translates it to its host flag
/// mechanism); quantifiers `*` `+` `?` `{m}` `{m,}` `{m,n}`; character classes
/// with ranges and negation; escapes `\d \D \w \W \s \S \b \B \n \r \t \f \v
/// \xHH`, escaped syntax punctuation (`\.` `\*` `\+` `\?` `\(` `\)` `\[` `\]`
/// `\{` `\}` `\|` `\^` `\$` `\\` `\/`), and `\-` inside character classes.
///
/// Rejected (divergent or unsafe across engines): lookahead/lookbehind, named
/// groups, backreferences (`\1`…, `\k`), MID-pattern flag groups (`(?i:…)` —
/// not portable to the JS and Python engines), a REPEATED flag in the prefix
/// (`(?ii)` — the JS engine rejects it while the Go, Python and Rust engines
/// accept it), `\p{…}`/`\P{…}` unicode property classes, POSIX classes
/// (`[[:alpha:]]`), class intersection (`&&`), atomic groups, conditionals,
/// comments, octal/`\u`/`\x{…}` escapes, escaped space (`\ `), `\-` outside a
/// class, and a bare unescaped `{` that is not a quantifier (literal braces
/// must be escaped — engines disagree on the lenient reading, so the subset
/// requires the explicit form).
pub fn validate_matches_pattern(pattern: &str) -> Result<(), ExpressionError> {
    parse_matches_pattern(pattern).map(|_| ())
}

/// THE definition of a valid `Matches` pattern: the single place that decides
/// what the pinned subset accepts AND how a whole pattern decomposes into its
/// flag prefix and body. Every diagnostic quotes the WHOLE pattern the caller
/// passed, never the flag-stripped body.
fn parse_matches_pattern(pattern: &str) -> Result<(String, &str), ExpressionError> {
    let fail = |what: &str| -> Result<(String, &str), ExpressionError> {
        err(format!(
            "Matches pattern is outside the pinned regex subset ({what}): {pattern}"
        ))
    };

    // Whole-pattern flag prefix - position 0 only, over i/m/s, EACH AT MOST
    // ONCE. The repeat rule is the subset's, not the host engine's: the JS
    // engine rejects (?ii) at compile time while the Go, Python and Rust
    // engines accept it, so the subset decides rather than the host.
    let mut flags = String::new();
    let mut body = pattern;
    let bytes = pattern.as_bytes();
    if bytes.len() >= 4 && bytes[0] == b'(' && bytes[1] == b'?' {
        let mut j = 2;
        while j < bytes.len() && matches!(bytes[j], b'i' | b'm' | b's') {
            j += 1;
        }
        if j > 2 && j < bytes.len() && bytes[j] == b')' {
            flags = pattern[2..j].to_string();
            let mut seen: Vec<char> = Vec::new();
            for f in flags.chars() {
                if seen.contains(&f) {
                    return fail(&format!("repeated flag in prefix (?{flags})"));
                }
                seen.push(f);
            }
            body = &pattern[j + 1..];
        }
    }
    const ALLOWED: &[char] = &[
        'd', 'D', 'w', 'W', 's', 'S', 'b', 'B', 'n', 'r', 't', 'f', 'v', '.', '*', '+', '?', '(',
        ')', '[', ']', '{', '}', '|', '^', '$', '\\', '/',
    ];
    let chars: Vec<char> = body.chars().collect();
    let mut in_class = false;
    let mut i = 0usize;
    while i < chars.len() {
        let c = chars[i];
        if c == '\\' {
            let e = match chars.get(i + 1) {
                Some(e) => *e,
                None => return fail("trailing backslash"),
            };
            if e == 'x' {
                let h1 = chars.get(i + 2).copied().unwrap_or('!');
                let h2 = chars.get(i + 3).copied().unwrap_or('!');
                if h1 == '{' {
                    return fail("\\x{…} escape");
                }
                if !h1.is_ascii_hexdigit() || !h2.is_ascii_hexdigit() {
                    return fail("\\x escape must be \\xHH");
                }
                i += 4;
                continue;
            }
            if e.is_ascii_digit() {
                return fail(&format!("backreference or octal escape \\{e}"));
            }
            if e == 'p' || e == 'P' {
                return fail(&format!("unicode property class \\{e}{{…}}"));
            }
            if e == 'k' {
                return fail("named backreference \\k");
            }
            if e == 'u' {
                return fail("\\u escape");
            }
            if e == '-' {
                if !in_class {
                    return fail("\\- outside a character class");
                }
                i += 2;
                continue;
            }
            if (e == 'b' || e == 'B' || e == 'D' || e == 'W' || e == 'S') && in_class {
                return fail(&format!("\\{e} inside a character class"));
            }
            if !ALLOWED.contains(&e) {
                return fail(&format!("escape \\{e}"));
            }
            i += 2;
            continue;
        }
        if in_class {
            if c == ']' {
                in_class = false;
            } else if c == '&' && chars.get(i + 1) == Some(&'&') {
                return fail("character-class intersection &&");
            } else if c == '[' && chars.get(i + 1) == Some(&':') {
                return fail("POSIX class [[:…:]]");
            }
            i += 1;
            continue;
        }
        if c == '[' {
            in_class = true;
            i += 1;
            continue;
        }
        if c == '(' && chars.get(i + 1) == Some(&'?') {
            // Only (?: survives mid-pattern; the flag prefix is split off
            // before this scanner runs.
            if chars.get(i + 2) != Some(&':') {
                let after = chars.get(i + 2).map(|c| c.to_string()).unwrap_or_default();
                return fail(&format!("group construct (?{after}"));
            }
            i += 3;
            continue;
        }
        if c == '{' {
            // A bare `{` must start a valid quantifier — the SCANNER enforces
            // this uniformly (a literal brace is written \{); engines disagree
            // on the lenient literal reading.
            let mut j = i + 1;
            let digits = |k: &mut usize| {
                let start = *k;
                while *k < chars.len() && chars[*k].is_ascii_digit() {
                    *k += 1;
                }
                *k > start
            };
            let mut ok = digits(&mut j);
            if ok && chars.get(j) == Some(&',') {
                j += 1;
                while j < chars.len() && chars[j].is_ascii_digit() {
                    j += 1;
                }
            }
            ok = ok && chars.get(j) == Some(&'}');
            if !ok {
                return fail("bare '{' that is not a quantifier (write \\{)");
            }
        }
        i += 1;
    }
    if in_class {
        return fail("unterminated character class");
    }
    Ok((flags, body))
}

/// Apply the pinned ASCII expansions of the shorthand classes (the dialect
/// DEFINES `\d` `\w` `\s` by these), and rewrite `\b`/`\B` to the ASCII word
/// boundary this engine expresses as `(?-u:\b)` — its native `\b` is Unicode.
fn expand_shorthand_classes(body: &str) -> String {
    let chars: Vec<char> = body.chars().collect();
    let mut out = String::with_capacity(body.len() + 16);
    let mut in_class = false;
    let mut i = 0usize;
    while i < chars.len() {
        let c = chars[i];
        if c == '\\' {
            let e = chars[i + 1]; // subset-validated: never a trailing backslash
            let expansion: Option<&str> = if in_class {
                match e {
                    'd' => Some("0-9"),
                    'w' => Some("0-9A-Za-z_"),
                    's' => Some(" \\t\\n\\r\\f\\x0B"),
                    _ => None,
                }
            } else {
                match e {
                    'd' => Some("[0-9]"),
                    'D' => Some("[^0-9]"),
                    'w' => Some("[0-9A-Za-z_]"),
                    'W' => Some("[^0-9A-Za-z_]"),
                    's' => Some("[ \\t\\n\\r\\f\\x0B]"),
                    'S' => Some("[^ \\t\\n\\r\\f\\x0B]"),
                    'b' => Some("(?-u:\\b)"),
                    'B' => Some("(?-u:\\B)"),
                    _ => None,
                }
            };
            match expansion {
                Some(x) => out.push_str(x),
                None => {
                    out.push('\\');
                    out.push(e);
                }
            }
            i += 2;
            continue;
        }
        if !in_class && c == '[' {
            in_class = true;
        } else if in_class && c == ']' {
            in_class = false;
        }
        out.push(c);
        i += 1;
    }
    out
}

/// Compile + test under fn:matches semantics: UNANCHORED. `.` and quantifiers
/// count code points (this engine's native model); flags translate via
/// RegexBuilder.
fn matches_pattern(input: &str, pattern: &str) -> Result<bool, ExpressionError> {
    Ok(MatchesPattern::new(pattern)?.is_match(input))
}

/// A `Matches` pattern compiled once, for testing many inputs against it:
/// [`MatchesPattern::is_match`] gives exactly what [`matches()`] gives for the
/// same input and pattern. Compiling refuses exactly what [`matches()`] refuses,
/// with the same [`ExpressionError`], so a pattern outside the pinned subset
/// fails at [`MatchesPattern::new`], never later at a test. The test holds no
/// state between calls, and one compiled pattern may be shared across threads.
#[derive(Debug, Clone)]
pub struct MatchesPattern {
    re: regex::Regex,
}

impl MatchesPattern {
    pub fn new(pattern: &str) -> Result<MatchesPattern, ExpressionError> {
        let (flags, body) = parse_matches_pattern(pattern)?;
        let expanded = expand_shorthand_classes(body);
        let re = regex::RegexBuilder::new(&expanded)
            .case_insensitive(flags.contains('i'))
            .multi_line(flags.contains('m'))
            .dot_matches_new_line(flags.contains('s'))
            .build()
            .map_err(|_| ExpressionError(format!("Matches pattern does not compile: {pattern}")))?;
        Ok(MatchesPattern { re })
    }

    pub fn is_match(&self, input: &str) -> bool {
        self.re.is_match(input)
    }
}

/// Test `input` against `pattern` exactly as `tx.Matches` evaluates it: the
/// pinned RE2-compatible XSD-regex subset under fn:matches semantics —
/// UNANCHORED, counting code points, with a whole-pattern flag prefix. A
/// pattern outside the subset is an [`ExpressionError`], never a silent false.
///
/// For a host engine that evaluates `Matches` over its own value domain: it
/// calls this rather than re-implement the dialect, and pre-flights an authored
/// pattern with [`validate_matches_pattern`], which applies the same rules.
/// A host testing one pattern many times compiles it once with
/// [`MatchesPattern::new`].
pub fn matches(input: &str, pattern: &str) -> Result<bool, ExpressionError> {
    matches_pattern(input, pattern)
}

// ---------------------------------------------------------------------------
// StartsWith — a prefix test of one string by another.
// ---------------------------------------------------------------------------

/// True when `input` begins with `prefix`, code point by code point, with no
/// case folding and no Unicode normalization, exactly as `tx.StartsWith`
/// evaluates two strings.
///
/// For a host engine that evaluates `StartsWith` over its own value domain: it
/// calls this rather than compare the strings itself.
pub fn starts_with(input: &str, prefix: &str) -> bool {
    // A `&str` is always well-formed UTF-8, where a prefix of bytes is a prefix of code points.
    input.starts_with(prefix)
}

/// `StartsWith` over the value domain: a predicate, so any operand but a string fails closed.
fn starts_with_value(a: &EvalValue, b: &EvalValue) -> bool {
    match (a, b) {
        (EvalValue::Str(input), EvalValue::Str(prefix)) => starts_with(input, prefix),
        _ => false,
    }
}

// ---------------------------------------------------------------------------
// NameBasedUuid — the RFC 9562 version 5 UUID of a name under a namespace.
// ---------------------------------------------------------------------------

const CANONICAL_UUID: &str = "kanonak.org/transformations/canonical-uuid";
const HEX_UUID: &str = "kanonak.org/transformations/hex-uuid";

/// The text forms `tx.UuidFormat` names: `canonical-uuid` and `hex-uuid`.
// Non-exhaustive, so a form the protocol adds later is an addition, not a break.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
#[non_exhaustive]
pub enum UuidFormat {
    #[default]
    Canonical,
    Hex,
}

/// The 16 bytes of a UUID in canonical text (`8-4-4-4-12` ASCII hex digits, in
/// either case), or `None` for any other text: braced, `urn:uuid:` and
/// hyphenless forms included.
fn canonical_uuid_bytes(text: &str) -> Option<[u8; 16]> {
    let bytes = text.as_bytes();
    if bytes.len() != 36 {
        return None;
    }
    let mut out = [0u8; 16];
    let mut nibble = 0;
    for (i, &c) in bytes.iter().enumerate() {
        if matches!(i, 8 | 13 | 18 | 23) {
            if c != b'-' {
                return None;
            }
            continue;
        }
        let digit = (c as char).to_digit(16)? as u8;
        out[nibble / 2] |= if nibble % 2 == 0 { digit << 4 } else { digit };
        nibble += 1;
    }
    Some(out)
}

/// The RFC 9562 version 5 UUID of `name` under `namespace`: SHA-1 over the
/// namespace's 16 bytes and the name's UTF-8 bytes, with the version and variant
/// bits set (section 5.5), as lower-case text in `format`. The namespace is a
/// UUID in canonical text, in either case; anything else is an
/// [`ExpressionError`].
///
/// For a host engine that evaluates `NameBasedUuid` over its own value domain:
/// it calls this rather than hash a name itself.
pub fn name_based_uuid(
    namespace: &str,
    name: &str,
    format: UuidFormat,
) -> Result<String, ExpressionError> {
    use sha1::{Digest, Sha1};
    let namespace_bytes = match canonical_uuid_bytes(namespace) {
        Some(b) => b,
        None => {
            return err(format!(
                "NameBasedUuid requires uuidNamespace to be a UUID in canonical text, got {namespace:?}"
            ))
        }
    };
    let mut hasher = Sha1::new();
    hasher.update(namespace_bytes);
    hasher.update(name.as_bytes());
    let digest = hasher.finalize();
    let mut uuid = [0u8; 16];
    uuid.copy_from_slice(&digest[..16]);
    uuid[6] = (uuid[6] & 0x0f) | 0x50;
    uuid[8] = (uuid[8] & 0x3f) | 0x80;
    let hex: String = uuid.iter().map(|b| format!("{b:02x}")).collect();
    Ok(match format {
        UuidFormat::Hex => hex,
        UuidFormat::Canonical => format!(
            "{}-{}-{}-{}-{}",
            &hex[..8],
            &hex[8..12],
            &hex[12..16],
            &hex[16..20],
            &hex[20..]
        ),
    })
}

/// The form a `NameBasedUuid` node's `uuidFormat` names: canonical where it's absent.
fn uuid_format_of(node: &Json) -> Result<UuidFormat, ExpressionError> {
    let named = match node.get("uuidFormat") {
        None => return Ok(UuidFormat::Canonical),
        Some(named) => named,
    };
    match named.as_str() {
        Some(CANONICAL_UUID) => Ok(UuidFormat::Canonical),
        Some(HEX_UUID) => Ok(UuidFormat::Hex),
        _ => err(format!(
            "NameBasedUuid uuidFormat must be {CANONICAL_UUID} or {HEX_UUID}, got {named}"
        )),
    }
}

fn fold_name_based_uuid(
    node: &Json,
    namespace: &EvalValue,
    name: &EvalValue,
) -> Result<EvalValue, ExpressionError> {
    let namespace = match namespace {
        EvalValue::Str(s) => s,
        other => {
            return err(format!(
                "NameBasedUuid requires a string uuidNamespace, got {}",
                other.kind()
            ))
        }
    };
    let name = match name {
        EvalValue::Str(s) => s,
        other => {
            return err(format!(
                "NameBasedUuid requires a string uuidName, got {}",
                other.kind()
            ))
        }
    };
    Ok(EvalValue::Str(name_based_uuid(namespace, name, uuid_format_of(node)?)?))
}

// ---------------------------------------------------------------------------
// EpochMilliseconds and EpochDays — a date-time or a date read as a whole count
// since 1970-01-01, so the numeric comparisons order it (1.4.0).
// ---------------------------------------------------------------------------

// XSD 1.1 Part 2's own expressions for the lexical forms (3.3.7, 3.3.9), with the fields captured.
// Without the multi-line flag, `$` is the end of the text, never before a final newline.
const XSD_DATE_TIME: &str = r"^(-?)([1-9][0-9]{3,}|0[0-9]{3})-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])T(?:([01][0-9]|2[0-3]):([0-5][0-9]):([0-5][0-9])(?:\.([0-9]+))?|24:00:00(?:\.0+)?)(Z|[+-](?:(?:0[0-9]|1[0-3]):[0-5][0-9]|14:00))?$";
const XSD_DATE: &str = r"^(-?)([1-9][0-9]{3,}|0[0-9]{3})-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])(Z|[+-](?:(?:0[0-9]|1[0-3]):[0-5][0-9]|14:00))?$";

/// The largest count every port's number holds exactly, with every whole value below it.
const MAX_EXACT_COUNT: i64 = (1 << 53) - 1;
// A year of more digits names a count past MAX_EXACT_COUNT, so it's refused before any arithmetic, which keeps
// every port's 64-bit integers from overflowing.
const MAX_YEAR_DIGITS: usize = 15;
const MILLISECONDS_PER_DAY: i64 = 86_400_000;
// No instant whose count is within MAX_EXACT_COUNT, at any zone, is more days from 1970, and a year of up to
// MAX_YEAR_DIGITS has days enough to overflow 64 bits once read in milliseconds.
const MAX_MILLISECOND_DAYS: i64 = 104_249_992;

fn xsd_form(cell: &'static OnceLock<regex::Regex>, pattern: &str) -> &'static regex::Regex {
    cell.get_or_init(|| regex::Regex::new(pattern).expect("XSD 1.1's lexical forms compile"))
}

/// The whole number a run of ASCII digits names, once the lexical form has matched only ASCII digits.
fn ascii_int(digits: &str) -> i64 {
    digits.bytes().fold(0, |n, d| n * 10 + i64::from(d - b'0'))
}

/// The instant an `xsd:dateTime` names, as the whole milliseconds since
/// 1970-01-01T00:00:00Z, exactly as `tx.EpochMilliseconds` evaluates one. It
/// must carry a time zone; a fraction of a second finer than a millisecond is
/// floored; `24:00:00` is the next day's first instant. Anything outside the
/// lexical form, a day its month lacks, or a count past 2^53 - 1 is an
/// [`ExpressionError`].
///
/// For a host engine that evaluates `EpochMilliseconds` over its own value
/// domain: it calls this rather than parse a date-time itself.
pub fn epoch_milliseconds(text: &str) -> Result<f64, ExpressionError> {
    const OP: &str = "EpochMilliseconds";
    static FORM: OnceLock<regex::Regex> = OnceLock::new();
    let m = match xsd_form(&FORM, XSD_DATE_TIME).captures(text) {
        Some(m) => m,
        None => return err(format!("{OP} requires an xsd:dateTime in its lexical form, got {text:?}")),
    };
    let zone = match m.get(9) {
        Some(zone) => zone.as_str(),
        None => {
            return err(format!(
                "{OP} requires an xsd:dateTime with a time zone, since the instant of one without is indeterminate, got {text:?}"
            ))
        }
    };
    let days = civil_days(OP, text, &m[1], &m[2], &m[3], &m[4])?;
    if days > MAX_MILLISECOND_DAYS || days < -MAX_MILLISECOND_DAYS {
        return Err(count_out_of_range(OP, text));
    }
    let second_of_day = match m.get(5) {
        None => 86_400,
        Some(hour) => ascii_int(hour.as_str()) * 3_600 + ascii_int(&m[6]) * 60 + ascii_int(&m[7]),
    };
    let millisecond = m.get(8).map_or(0, |fraction| {
        let digits = fraction.as_str().as_bytes();
        (0..3).fold(0, |ms, i| ms * 10 + digits.get(i).map_or(0, |d| i64::from(d - b'0')))
    });
    let count = days * MILLISECONDS_PER_DAY + second_of_day * 1_000 + millisecond - zone_minutes(zone) * 60_000;
    exact_count(OP, text, count)
}

/// The calendar day an `xsd:date` names, as the whole days since 1970-01-01,
/// exactly as `tx.EpochDays` evaluates one. A time zone it carries is read and
/// ignored. Anything outside the lexical form, a day its month lacks, or a
/// count past 2^53 - 1 is an [`ExpressionError`].
///
/// For a host engine that evaluates `EpochDays` over its own value domain: it
/// calls this rather than parse a date itself.
pub fn epoch_days(text: &str) -> Result<f64, ExpressionError> {
    const OP: &str = "EpochDays";
    static FORM: OnceLock<regex::Regex> = OnceLock::new();
    let m = match xsd_form(&FORM, XSD_DATE).captures(text) {
        Some(m) => m,
        None => return err(format!("{OP} requires an xsd:date in its lexical form, got {text:?}")),
    };
    exact_count(OP, text, civil_days(OP, text, &m[1], &m[2], &m[3], &m[4])?)
}

/// Days since 1970-01-01 of a proleptic Gregorian date, year 0 being 1 BCE, once its day is one its month has.
fn civil_days(
    op: &str,
    text: &str,
    sign: &str,
    year_digits: &str,
    month: &str,
    day: &str,
) -> Result<i64, ExpressionError> {
    if year_digits.len() > MAX_YEAR_DIGITS {
        return Err(count_out_of_range(op, text));
    }
    let year = if sign == "-" { -ascii_int(year_digits) } else { ascii_int(year_digits) };
    let m = ascii_int(month);
    let d = ascii_int(day);
    if d > days_in_month(year, m) {
        return err(format!("{op} requires a day its month has, got {text:?}"));
    }
    // Howard Hinnant's days_from_civil: a year counted from March, in 400-year eras of 146097 days.
    // Rust's `/` truncates toward zero, so a negative year steps down 399 to floor its era.
    let y = if m <= 2 { year - 1 } else { year };
    let era = (if y >= 0 { y } else { y - 399 }) / 400;
    let year_of_era = y - era * 400;
    let day_of_year = (153 * ((m + 9) % 12) + 2) / 5 + d - 1;
    let day_of_era = year_of_era * 365 + year_of_era / 4 - year_of_era / 100 + day_of_year;
    Ok(era * 146_097 + day_of_era - 719_468)
}

fn days_in_month(year: i64, month: i64) -> i64 {
    match month {
        2 if year % 4 == 0 && (year % 100 != 0 || year % 400 == 0) => 29,
        2 => 28,
        4 | 6 | 9 | 11 => 30,
        _ => 31,
    }
}

/// A time zone's offset from UTC in minutes: the local time is UTC plus it.
fn zone_minutes(zone: &str) -> i64 {
    if zone == "Z" {
        return 0;
    }
    let minutes = ascii_int(&zone[1..3]) * 60 + ascii_int(&zone[4..6]);
    if zone.starts_with('-') {
        -minutes
    } else {
        minutes
    }
}

fn exact_count(op: &str, text: &str, count: i64) -> Result<f64, ExpressionError> {
    if count > MAX_EXACT_COUNT || count < -MAX_EXACT_COUNT {
        return Err(count_out_of_range(op, text));
    }
    Ok(count as f64)
}

fn count_out_of_range(op: &str, text: &str) -> ExpressionError {
    ExpressionError(format!(
        "{op} counts {text:?} past 2^53 - 1 from 1970, beyond which a number no longer holds every whole value"
    ))
}

fn fold_epoch_count(typ: &str, source: &EvalValue) -> Result<EvalValue, ExpressionError> {
    let op = if typ == EPOCH_MILLISECONDS { "EpochMilliseconds" } else { "EpochDays" };
    let text = match source {
        EvalValue::Str(s) => s,
        other => {
            return err(format!("{op} requires a string temporalSource, got {}", other.kind()))
        }
    };
    Ok(EvalValue::Num(if typ == EPOCH_MILLISECONDS {
        epoch_milliseconds(text)?
    } else {
        epoch_days(text)?
    }))
}

// ---------------------------------------------------------------------------
// UriPublisher, UriPackage and UriName — a reference's three segments (1.5.0).
// UriVersion is left to a host engine: a kernel ref is versionless, so it could
// only ever answer the empty string, and an expression using it would look
// checked and pass every value.
// ---------------------------------------------------------------------------

/// The operand each reads its source from, as `transformations` names it.
fn uri_segment_operand(typ: &str) -> Option<&'static str> {
    match typ {
        URI_PUBLISHER => Some("uriPublisherOf"),
        URI_PACKAGE => Some("uriPackageOf"),
        URI_NAME => Some("uriNameOf"),
        _ => None,
    }
}

/// A reference's three segments.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UriSegments {
    pub publisher: String,
    pub package: String,
    pub name: String,
}

/// A reference's publisher, package and local name, exactly as
/// `tx.UriPublisher`, `tx.UriPackage` and `tx.UriName` read a ref: its
/// canonical versionless URI split at its two `/`. A URI that isn't
/// `publisher/package/name`, with three non-empty segments and no version on
/// its package, is an [`ExpressionError`].
///
/// For a host engine that evaluates the three over its own value domain: it
/// calls this rather than split a URI itself.
pub fn uri_segments(uri: &str) -> Result<UriSegments, ExpressionError> {
    segments_of("uri_segments", uri)
}

fn segments_of(op: &str, uri: &str) -> Result<UriSegments, ExpressionError> {
    match uri.split('/').collect::<Vec<_>>()[..] {
        [publisher, package, name]
            if !publisher.is_empty() && !package.is_empty() && !name.is_empty() && !package.contains('@') =>
        {
            Ok(UriSegments { publisher: publisher.into(), package: package.into(), name: name.into() })
        }
        _ => err(format!(
            "{op} requires a reference of the form publisher/package/name, with no version, got {uri:?}"
        )),
    }
}

fn fold_uri_segment(typ: &str, source: &EvalValue) -> Result<EvalValue, ExpressionError> {
    let uri = match source {
        EvalValue::Ref(uri) => uri,
        _ => return Ok(EvalValue::List(Vec::new())),
    };
    Ok(EvalValue::Str(match typ {
        URI_PUBLISHER => segments_of("UriPublisher", uri)?.publisher,
        URI_PACKAGE => segments_of("UriPackage", uri)?.package,
        _ => segments_of("UriName", uri)?.name,
    }))
}

// ---------------------------------------------------------------------------
// Concat (1.6.0), for a host engine: the kernel leaves `Concat` to the host,
// whose binding evaluates each part and hands the values here.
// ---------------------------------------------------------------------------

/// One part of a `Concat`, as a host evaluated it: the part's node type, and its value.
#[derive(Debug, Clone, PartialEq)]
pub struct ConcatPart {
    pub typ: String,
    pub value: EvalValue,
}

/// `Concat`'s parts' values, in order, as one list. A list part adds its
/// elements, one level, and any other value adds itself. A URI segment of a
/// source that isn't a ref has no value, and a part with no value is an
/// [`ExpressionError`]; every other empty list adds nothing, as a `When` with
/// no `elseBuild` does by design.
pub fn concat(parts: Vec<ConcatPart>) -> Result<Vec<EvalValue>, ExpressionError> {
    let mut out = Vec::new();
    for (index, ConcatPart { typ, value }) in parts.into_iter().enumerate() {
        match value {
            EvalValue::List(l) if l.is_empty() && uri_segment_operand(&typ).is_some() => {
                return err(format!(
                    "Concat: part {index} ({typ}) has no value: its source isn't a reference. \
                     A part that may be absent must say so: wrap it in a When, or give it a Fallback."
                ))
            }
            EvalValue::List(l) => out.extend(l),
            scalar => out.push(scalar),
        }
    }
    Ok(out)
}

// ---------------------------------------------------------------------------
// Normalize (1.9.0), for a host engine: the kernel leaves `Normalize` to the
// host, whose binding evaluates its source and hands the text here.
// ---------------------------------------------------------------------------

/// The four kinds `tx.NormalizeKind` names: `trim-end`, `to-upper`, `to-lower`
/// and `first-char`, by their local names when parsed from text.
// Non-exhaustive, so a kind the protocol adds later is an addition, not a break.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[non_exhaustive]
pub enum NormalizeKind {
    TrimEnd,
    ToUpper,
    ToLower,
    FirstChar,
}

impl std::str::FromStr for NormalizeKind {
    type Err = ExpressionError;

    /// A kind by its local name; any other name is an [`ExpressionError`].
    fn from_str(name: &str) -> Result<Self, ExpressionError> {
        match name {
            "trim-end" => Ok(NormalizeKind::TrimEnd),
            "to-upper" => Ok(NormalizeKind::ToUpper),
            "to-lower" => Ok(NormalizeKind::ToLower),
            "first-char" => Ok(NormalizeKind::FirstChar),
            _ => err(format!(
                "Normalize: unknown kind {name:?}, which is one of trim-end, to-upper, to-lower or first-char"
            )),
        }
    }
}

/// The code points with Unicode's `White_Space` property. Never a language's
/// own trim, since each strips its own set: JavaScript's `\s` holds U+FEFF,
/// which isn't `White_Space`.
const WHITE_SPACE: [char; 25] = [
    '\u{09}', '\u{0a}', '\u{0b}', '\u{0c}', '\u{0d}', '\u{20}', '\u{85}', '\u{a0}', '\u{1680}',
    '\u{2000}', '\u{2001}', '\u{2002}', '\u{2003}', '\u{2004}', '\u{2005}', '\u{2006}', '\u{2007}',
    '\u{2008}', '\u{2009}', '\u{200a}', '\u{2028}', '\u{2029}', '\u{202f}', '\u{205f}', '\u{3000}',
];

/// `Normalize`'s value for `text`, as every port gives it:
/// - `TrimEnd` strips trailing code points with Unicode's `White_Space` property;
/// - `ToUpper` and `ToLower` are Unicode's full default case mappings, with no
///   locale, `ToLower` with `Final_Sigma`, so `ß` uppercases to `SS` and a
///   word-final `Σ` lowercases to `ς`;
/// - `FirstChar` is the first code point, or the empty text.
///
/// A Rust string is always well-formed Unicode, and a kind that isn't one of
/// the four is refused where it is parsed, so nothing here raises. For a host
/// engine that evaluates `Normalize` over its own value domain: it calls this
/// rather than a language's own string functions, which each read a
/// character, a case and whitespace their own way.
pub fn normalize(text: &str, kind: NormalizeKind) -> String {
    match kind {
        NormalizeKind::TrimEnd => text.trim_end_matches(|c| WHITE_SPACE.contains(&c)).to_string(),
        // Rust's own case mappings are Unicode's full defaults with no locale, `Final_Sigma` included.
        NormalizeKind::ToUpper => text.to_uppercase(),
        NormalizeKind::ToLower => text.to_lowercase(),
        NormalizeKind::FirstChar => text.chars().next().map(String::from).unwrap_or_default(),
    }
}

// ---------------------------------------------------------------------------
// Ordered comparisons (unchanged from v1).
// ---------------------------------------------------------------------------

fn identity_of<C>(
    node: &Json,
    ctx: &mut C,
    options: Option<&EvalOptions<'_, C>>,
) -> Result<String, ExpressionError> {
    let typ = node_type(node)?;
    if typ == URI_LITERAL {
        return match node.get("refTo") {
            Some(Json::String(s)) if !s.is_empty() => Ok(s.clone()),
            _ => err("UriLiteral is missing refTo"),
        };
    }
    match options.and_then(|o| o.resolve_ref) {
        Some(rr) => rr(node, ctx),
        None => err(format!("No resolveRef supplied for identity leaf '{typ}'")),
    }
}

fn fold_ordered<C>(
    node: &Json,
    typ: &str,
    ctx: &mut C,
    options: Option<&EvalOptions<'_, C>>,
) -> Result<(f64, String, String), ExpressionError> {
    let via = match node.get("viaProperty").and_then(Json::as_str) {
        Some(v) if !v.is_empty() => v,
        _ => return err(format!("{typ} is missing viaProperty")),
    };
    let left = identity_of(operand(node, typ, "compareLeft")?, ctx, options)?;
    let right = identity_of(operand(node, typ, "compareRight")?, ctx, options)?;
    let closure = match options.and_then(|o| o.closures).and_then(|c| c.get(via)) {
        Some(c) => c,
        None => return err(format!("No closure supplied for ordering property '{via}'")),
    };
    let value = if left == right {
        boolnum(typ == IS_AT_LEAST)
    } else {
        boolnum(
            closure
                .get(&left)
                .map(|reach| reach.iter().any(|m| m == &right))
                .unwrap_or(false),
        )
    };
    Ok((value, left, right))
}

// ---------------------------------------------------------------------------
// The kernel's node classes.
// ---------------------------------------------------------------------------

/// Every node class the fold answers itself: its tables, the operators it
/// dispatches by name, and its literals. Built once, on first use.
fn kernel_node_classes() -> &'static HashSet<&'static str> {
    static KERNEL_NODE_CLASSES: OnceLock<HashSet<&'static str>> = OnceLock::new();
    KERNEL_NODE_CLASSES.get_or_init(|| {
        OPERATOR_ARITY
            .iter()
            .map(|&(t, _)| t)
            .chain(LIST_FOLDS.iter().copied())
            .chain(ITERATOR_BODY.iter().map(|&(t, _)| t))
            .chain(KIND_PREDICATES.iter().copied())
            .chain([
                NOT, IS_AT_LEAST, DOMINATES, CONTAINS, IS_SET, LIST_ITEM_AT, MATCHES,
                NAME_BASED_UUID, EPOCH_MILLISECONDS, EPOCH_DAYS, URI_PUBLISHER, URI_PACKAGE, URI_NAME,
                INTEGER_LITERAL, DECIMAL_LITERAL, BOOLEAN_LITERAL, STRING_LITERAL, URI_LITERAL,
            ])
            .collect()
    })
}

/// True when the kernel folds a node of class `type_uri` (a canonical
/// versionless URI) itself — an operator or a literal. False for everything
/// [`evaluate`] hands to the caller's `resolve`: a binding (`tx.VarRef`; the
/// kernel binds only its own iterators' loop variables), a graph read
/// (`tx.PropertyRead`), a domain leaf, and any expression class only a host
/// engine implements.
///
/// A host that compiles authored expressions checks a tree against this —
/// every node either `evaluates`, or is a leaf the host resolves — instead of
/// probing [`evaluate`] class by class. Pinned across ports by
/// `expression-surface-vectors.json`.
pub fn evaluates(type_uri: &str) -> bool {
    kernel_node_classes().contains(type_uri)
}

// ---------------------------------------------------------------------------
// The fold.
// ---------------------------------------------------------------------------

type Frames = Vec<(String, EvalValue)>;

fn bound_value(frames: &Frames, name: &str) -> Option<EvalValue> {
    frames
        .iter()
        .rev()
        .find(|(n, _)| n == name)
        .map(|(_, v)| v.clone())
}

/// Evaluate an expression tree to a value (no ordered-comparison context).
pub fn evaluate<C>(
    node: &Json,
    ctx: &mut C,
    resolve: Resolve<'_, C>,
) -> Result<EvalValue, ExpressionError> {
    go(node, ctx, resolve, None, &mut Vec::new())
}

/// Evaluate with ordered-comparison context (closures + identity resolution).
pub fn evaluate_with_options<C>(
    node: &Json,
    ctx: &mut C,
    resolve: Resolve<'_, C>,
    options: &EvalOptions<'_, C>,
) -> Result<EvalValue, ExpressionError> {
    go(node, ctx, resolve, Some(options), &mut Vec::new())
}

fn source_list<C>(
    node: &Json,
    typ: &str,
    ctx: &mut C,
    resolve: Resolve<'_, C>,
    options: Option<&EvalOptions<'_, C>>,
    frames: &mut Frames,
) -> Result<Vec<EvalValue>, ExpressionError> {
    let v = go(operand(node, typ, "source")?, ctx, resolve, options, frames)?;
    Ok(match v {
        EvalValue::List(l) => l,
        scalar => vec![scalar],
    })
}

fn go<C>(
    node: &Json,
    ctx: &mut C,
    resolve: Resolve<'_, C>,
    options: Option<&EvalOptions<'_, C>>,
    frames: &mut Frames,
) -> Result<EvalValue, ExpressionError> {
    let typ = node_type(node)?;

    if let Some(arity) = operator_arity(typ) {
        match arity {
            Arity::Unary { operand: key } => {
                let x = go(operand(node, typ, key)?, ctx, resolve, options, frames)?;
                return Ok(EvalValue::Num(unary(typ, require_num(&x, typ)?)?));
            }
            Arity::Binary { left, right } => {
                let a = go(operand(node, typ, left)?, ctx, resolve, options, frames)?;
                let b = go(operand(node, typ, right)?, ctx, resolve, options, frames)?;
                if typ == "kanonak.org/transformations/Equals" {
                    return Ok(EvalValue::Num(boolnum(values_equal(&a, &b))));
                }
                if typ == STARTS_WITH {
                    return Ok(EvalValue::Num(boolnum(starts_with_value(&a, &b))));
                }
                if is_order_comparison(typ) {
                    // Predicate: non-numeric operands fail CLOSED.
                    return Ok(match (&a, &b) {
                        (EvalValue::Num(x), EvalValue::Num(y)) => {
                            EvalValue::Num(binary_order(typ, *x, *y).unwrap())
                        }
                        _ => EvalValue::Num(0.0),
                    });
                }
                // Arithmetic: computation — fail LOUD on non-numbers.
                return Ok(EvalValue::Num(binary_arith(
                    typ,
                    require_num(&a, typ)?,
                    require_num(&b, typ)?,
                )?));
            }
            Arity::Nary { operands } => {
                let items = match node.get(operands) {
                    Some(Json::Array(items)) => items,
                    _ => return err(format!("{typ} expects an '{operands}' list")),
                };
                let is_and = typ == "kanonak.org/transformations/And";
                // Short-circuit; empty And vacuously true, empty Or false.
                for item in items {
                    let v = go(item, ctx, resolve, options, frames)?;
                    let t = truthy(require_num(&v, typ)?);
                    if is_and && !t {
                        return Ok(EvalValue::Num(0.0));
                    }
                    if !is_and && t {
                        return Ok(EvalValue::Num(1.0));
                    }
                }
                return Ok(EvalValue::Num(boolnum(is_and)));
            }
            Arity::Ternary { a, b, c } => {
                // Only Clip today: clamp clipValue into [clipLower, clipUpper].
                let v = require_num(&go(operand(node, typ, a)?, ctx, resolve, options, frames)?, typ)?;
                let lo = require_num(&go(operand(node, typ, b)?, ctx, resolve, options, frames)?, typ)?;
                let hi = require_num(&go(operand(node, typ, c)?, ctx, resolve, options, frames)?, typ)?;
                return Ok(EvalValue::Num(v.max(lo).min(hi)));
            }
        }
    }

    if typ == NOT {
        let x = go(operand(node, typ, "operand")?, ctx, resolve, options, frames)?;
        return Ok(EvalValue::Num(boolnum(!truthy(require_num(&x, typ)?))));
    }

    if typ == IS_AT_LEAST || typ == DOMINATES {
        let (value, _, _) = fold_ordered(node, typ, ctx, options)?;
        return Ok(EvalValue::Num(value));
    }

    if is_list_fold(typ) {
        let list = source_list(node, typ, ctx, resolve, options, frames)?;
        return list_fold(typ, list, node);
    }

    if let Some(body_key) = iterator_body(typ) {
        let loop_var = match node.get("loopVar").and_then(Json::as_str) {
            Some(v) if !v.is_empty() => v.to_string(),
            _ => return err(format!("{typ} is missing loopVar")),
        };
        let list = source_list(node, typ, ctx, resolve, options, frames)?;
        let body = operand(node, typ, body_key)?;
        let mut out: Vec<EvalValue> = Vec::new();
        for el in list {
            frames.push((loop_var.clone(), el.clone()));
            let v = go(body, ctx, resolve, options, frames);
            frames.pop();
            let v = v?;
            match typ {
                "kanonak.org/transformations/Filter" => {
                    if truthy(require_num(&v, "Filter predicate")?) {
                        out.push(el);
                    }
                }
                "kanonak.org/transformations/ForEach" => match v {
                    // Flatten one level; an empty list contributes nothing —
                    // the absence rule doing the reference engine's skip.
                    EvalValue::List(items) => out.extend(items),
                    scalar => out.push(scalar),
                },
                _ => out.push(v),
            }
        }
        return Ok(EvalValue::List(out));
    }

    if typ == CONTAINS {
        let hay = go(operand(node, typ, "haystack")?, ctx, resolve, options, frames)?;
        let needle = go(operand(node, typ, "needle")?, ctx, resolve, options, frames)?;
        let list = match hay {
            EvalValue::List(l) => l,
            scalar => vec![scalar],
        };
        return Ok(EvalValue::Num(boolnum(
            list.iter().any(|el| values_equal(el, &needle)),
        )));
    }

    if typ == IS_SET {
        let v = go(operand(node, typ, "checkExpr")?, ctx, resolve, options, frames)?;
        return Ok(EvalValue::Num(boolnum(is_set(&v))));
    }

    if typ == LIST_ITEM_AT {
        let list = source_list(node, typ, ctx, resolve, options, frames)?;
        let idx = go(operand(node, typ, "itemIndex")?, ctx, resolve, options, frames)?;
        let n = match idx {
            EvalValue::Num(n) if n.fract() == 0.0 && n >= 0.0 => n as usize,
            _ => return err("ListItemAt itemIndex must be a non-negative integer"),
        };
        // Past the end is ABSENCE (the empty list); guard with IsSet.
        return Ok(list.into_iter().nth(n).unwrap_or(EvalValue::List(Vec::new())));
    }

    if typ == MATCHES {
        let src = go(operand(node, typ, "matchSource")?, ctx, resolve, options, frames)?;
        let s = match &src {
            EvalValue::Str(s) => s,
            other => {
                return err(format!(
                    "Matches requires a string matchSource, got {}",
                    other.kind()
                ))
            }
        };
        let pattern = match node.get("pattern").and_then(Json::as_str) {
            Some(p) => p,
            None => return err("Matches is missing pattern"),
        };
        return Ok(EvalValue::Num(boolnum(matches_pattern(s, pattern)?)));
    }

    if typ == NAME_BASED_UUID {
        let namespace = go(operand(node, typ, "uuidNamespace")?, ctx, resolve, options, frames)?;
        let name = go(operand(node, typ, "uuidName")?, ctx, resolve, options, frames)?;
        return fold_name_based_uuid(node, &namespace, &name);
    }

    if typ == EPOCH_MILLISECONDS || typ == EPOCH_DAYS {
        let source = go(operand(node, typ, "temporalSource")?, ctx, resolve, options, frames)?;
        return fold_epoch_count(typ, &source);
    }

    if let Some(of) = uri_segment_operand(typ) {
        let source = go(operand(node, typ, of)?, ctx, resolve, options, frames)?;
        return fold_uri_segment(typ, &source);
    }

    if is_kind_predicate(typ) {
        let v = go(operand(node, typ, "kindCheck")?, ctx, resolve, options, frames)?;
        return Ok(EvalValue::Num(kind_predicate(typ, &v).unwrap()));
    }

    if let Some(lit) = literal_value(node, typ)? {
        return Ok(lit);
    }

    // A VarRef naming a lexically-enclosing loopVar is the kernel's own bound
    // variable — the ONLY leaf the kernel answers. Everything else is the
    // caller's; recursion from inside `resolve` re-enters WITHOUT frames.
    if typ == "kanonak.org/transformations/VarRef" {
        if let Some(name) = node.get("varName").and_then(Json::as_str) {
            if let Some(v) = bound_value(frames, name) {
                return Ok(v);
            }
        }
    }

    resolve(node, ctx, &mut |n, c| go(n, c, resolve, options, frames))
}

// ---------------------------------------------------------------------------
// explain — the verdict tree.
// ---------------------------------------------------------------------------

/// Evaluate and return the verdict tree. The root's `value` is exactly what
/// [`evaluate`] returns for the same inputs; the conformance suite runs every
/// vector through both and requires agreement. Errors propagate exactly as in
/// `evaluate` — a failed evaluation yields an error, not a partial trace.
pub fn explain<C>(
    node: &Json,
    ctx: &mut C,
    resolve: Resolve<'_, C>,
    options: Option<&EvalOptions<'_, C>>,
) -> Result<TraceNode, ExpressionError> {
    trace(node, ctx, resolve, options, &mut Vec::new())
}

fn leaf(typ: &str, value: EvalValue) -> TraceNode {
    TraceNode {
        typ: typ.to_string(),
        value,
        children: Vec::new(),
        left_ref: None,
        right_ref: None,
    }
}

fn parent(typ: &str, value: EvalValue, children: Vec<TraceNode>) -> TraceNode {
    TraceNode {
        typ: typ.to_string(),
        value,
        children,
        left_ref: None,
        right_ref: None,
    }
}

fn trace<C>(
    node: &Json,
    ctx: &mut C,
    resolve: Resolve<'_, C>,
    options: Option<&EvalOptions<'_, C>>,
    frames: &mut Frames,
) -> Result<TraceNode, ExpressionError> {
    let typ = node_type(node)?;

    if let Some(arity) = operator_arity(typ) {
        match arity {
            Arity::Unary { operand: key } => {
                let x = trace(operand(node, typ, key)?, ctx, resolve, options, frames)?;
                let v = unary(typ, require_num(&x.value, typ)?)?;
                return Ok(parent(typ, EvalValue::Num(v), vec![x]));
            }
            Arity::Binary { left, right } => {
                let a = trace(operand(node, typ, left)?, ctx, resolve, options, frames)?;
                let b = trace(operand(node, typ, right)?, ctx, resolve, options, frames)?;
                let value = if typ == "kanonak.org/transformations/Equals" {
                    EvalValue::Num(boolnum(values_equal(&a.value, &b.value)))
                } else if typ == STARTS_WITH {
                    EvalValue::Num(boolnum(starts_with_value(&a.value, &b.value)))
                } else if is_order_comparison(typ) {
                    match (&a.value, &b.value) {
                        (EvalValue::Num(x), EvalValue::Num(y)) => {
                            EvalValue::Num(binary_order(typ, *x, *y).unwrap())
                        }
                        _ => EvalValue::Num(0.0),
                    }
                } else {
                    EvalValue::Num(binary_arith(
                        typ,
                        require_num(&a.value, typ)?,
                        require_num(&b.value, typ)?,
                    )?)
                };
                return Ok(parent(typ, value, vec![a, b]));
            }
            Arity::Nary { operands } => {
                let items = match node.get(operands) {
                    Some(Json::Array(items)) => items,
                    _ => return err(format!("{typ} expects an '{operands}' list")),
                };
                let is_and = typ == "kanonak.org/transformations/And";
                let mut children = Vec::new();
                for item in items {
                    let child = trace(item, ctx, resolve, options, frames)?;
                    let t = truthy(require_num(&child.value, typ)?);
                    children.push(child);
                    // Same short-circuit as `evaluate`: later operands never
                    // run and never appear in the trace.
                    if is_and && !t {
                        return Ok(parent(typ, EvalValue::Num(0.0), children));
                    }
                    if !is_and && t {
                        return Ok(parent(typ, EvalValue::Num(1.0), children));
                    }
                }
                return Ok(parent(typ, EvalValue::Num(boolnum(is_and)), children));
            }
            Arity::Ternary { a, b, c } => {
                let tv = trace(operand(node, typ, a)?, ctx, resolve, options, frames)?;
                let tlo = trace(operand(node, typ, b)?, ctx, resolve, options, frames)?;
                let thi = trace(operand(node, typ, c)?, ctx, resolve, options, frames)?;
                let v = require_num(&tv.value, typ)?;
                let lo = require_num(&tlo.value, typ)?;
                let hi = require_num(&thi.value, typ)?;
                return Ok(parent(typ, EvalValue::Num(v.max(lo).min(hi)), vec![tv, tlo, thi]));
            }
        }
    }

    if typ == NOT {
        let x = trace(operand(node, typ, "operand")?, ctx, resolve, options, frames)?;
        let v = boolnum(!truthy(require_num(&x.value, typ)?));
        return Ok(parent(typ, EvalValue::Num(v), vec![x]));
    }

    if typ == IS_AT_LEAST || typ == DOMINATES {
        let (value, l, r) = fold_ordered(node, typ, ctx, options)?;
        return Ok(TraceNode {
            typ: typ.to_string(),
            value: EvalValue::Num(value),
            children: Vec::new(),
            left_ref: Some(l),
            right_ref: Some(r),
        });
    }

    if is_list_fold(typ) {
        let src = trace(operand(node, typ, "source")?, ctx, resolve, options, frames)?;
        let list = match &src.value {
            EvalValue::List(l) => l.clone(),
            scalar => vec![scalar.clone()],
        };
        let value = list_fold(typ, list, node)?;
        return Ok(parent(typ, value, vec![src]));
    }

    if let Some(body_key) = iterator_body(typ) {
        let loop_var = match node.get("loopVar").and_then(Json::as_str) {
            Some(v) if !v.is_empty() => v.to_string(),
            _ => return err(format!("{typ} is missing loopVar")),
        };
        let src = trace(operand(node, typ, "source")?, ctx, resolve, options, frames)?;
        let list = match &src.value {
            EvalValue::List(l) => l.clone(),
            scalar => vec![scalar.clone()],
        };
        let body = operand(node, typ, body_key)?;
        let mut children = vec![src];
        let mut out: Vec<EvalValue> = Vec::new();
        for el in list {
            frames.push((loop_var.clone(), el.clone()));
            let bt = trace(body, ctx, resolve, options, frames);
            frames.pop();
            let bt = bt?;
            let v = bt.value.clone();
            children.push(bt);
            match typ {
                "kanonak.org/transformations/Filter" => {
                    if truthy(require_num(&v, "Filter predicate")?) {
                        out.push(el);
                    }
                }
                "kanonak.org/transformations/ForEach" => match v {
                    EvalValue::List(items) => out.extend(items),
                    scalar => out.push(scalar),
                },
                _ => out.push(v),
            }
        }
        return Ok(parent(typ, EvalValue::List(out), children));
    }

    if typ == CONTAINS {
        let hay = trace(operand(node, typ, "haystack")?, ctx, resolve, options, frames)?;
        let needle = trace(operand(node, typ, "needle")?, ctx, resolve, options, frames)?;
        let list = match &hay.value {
            EvalValue::List(l) => l.clone(),
            scalar => vec![scalar.clone()],
        };
        let v = boolnum(list.iter().any(|el| values_equal(el, &needle.value)));
        return Ok(parent(typ, EvalValue::Num(v), vec![hay, needle]));
    }

    if typ == IS_SET {
        let x = trace(operand(node, typ, "checkExpr")?, ctx, resolve, options, frames)?;
        let v = boolnum(is_set(&x.value));
        return Ok(parent(typ, EvalValue::Num(v), vec![x]));
    }

    if typ == LIST_ITEM_AT {
        let src = trace(operand(node, typ, "source")?, ctx, resolve, options, frames)?;
        let idx = trace(operand(node, typ, "itemIndex")?, ctx, resolve, options, frames)?;
        let list = match &src.value {
            EvalValue::List(l) => l.clone(),
            scalar => vec![scalar.clone()],
        };
        let n = match &idx.value {
            EvalValue::Num(n) if n.fract() == 0.0 && *n >= 0.0 => *n as usize,
            _ => return err("ListItemAt itemIndex must be a non-negative integer"),
        };
        let value = list.into_iter().nth(n).unwrap_or(EvalValue::List(Vec::new()));
        return Ok(parent(typ, value, vec![src, idx]));
    }

    if typ == MATCHES {
        let src = trace(operand(node, typ, "matchSource")?, ctx, resolve, options, frames)?;
        let s = match &src.value {
            EvalValue::Str(s) => s.clone(),
            other => {
                return err(format!(
                    "Matches requires a string matchSource, got {}",
                    other.kind()
                ))
            }
        };
        let pattern = match node.get("pattern").and_then(Json::as_str) {
            Some(p) => p,
            None => return err("Matches is missing pattern"),
        };
        let v = boolnum(matches_pattern(&s, pattern)?);
        return Ok(parent(typ, EvalValue::Num(v), vec![src]));
    }

    if typ == NAME_BASED_UUID {
        let namespace = trace(operand(node, typ, "uuidNamespace")?, ctx, resolve, options, frames)?;
        let name = trace(operand(node, typ, "uuidName")?, ctx, resolve, options, frames)?;
        let v = fold_name_based_uuid(node, &namespace.value, &name.value)?;
        return Ok(parent(typ, v, vec![namespace, name]));
    }

    if typ == EPOCH_MILLISECONDS || typ == EPOCH_DAYS {
        let source = trace(operand(node, typ, "temporalSource")?, ctx, resolve, options, frames)?;
        let v = fold_epoch_count(typ, &source.value)?;
        return Ok(parent(typ, v, vec![source]));
    }

    if let Some(of) = uri_segment_operand(typ) {
        let source = trace(operand(node, typ, of)?, ctx, resolve, options, frames)?;
        let v = fold_uri_segment(typ, &source.value)?;
        return Ok(parent(typ, v, vec![source]));
    }

    if is_kind_predicate(typ) {
        let x = trace(operand(node, typ, "kindCheck")?, ctx, resolve, options, frames)?;
        let v = kind_predicate(typ, &x.value).unwrap();
        return Ok(parent(typ, EvalValue::Num(v), vec![x]));
    }

    if let Some(lit) = literal_value(node, typ)? {
        return Ok(leaf(typ, lit));
    }

    if typ == "kanonak.org/transformations/VarRef" {
        if let Some(name) = node.get("varName").and_then(Json::as_str) {
            if let Some(v) = bound_value(frames, name) {
                return Ok(leaf(typ, v));
            }
        }
    }

    let v = resolve(node, ctx, &mut |n, c| go(n, c, resolve, options, frames))?;
    Ok(leaf(typ, v))
}


// ---------------------------------------------------------------------------
// align — the trace↔expression walk (runtime#26). A trace carries verdicts,
// not labels, and it does not mirror the expression node-for-node: its shape
// follows the operator's DISPATCH GROUP (README, "The trace↔expression
// contract"). Every consumer that wants to label a verdict — "which property was
// read, on which element" — must walk both trees under that contract; this is
// that walk, once per port, pinned by vectors/expression-alignment-vectors.json
// so all seven agree. It PAIRS; it never renders. A trace that does not fit the
// expression is an error, never a best-effort pairing that would label the wrong
// node.
// ---------------------------------------------------------------------------

/// The binding in force for an iterating body: the loopVar and element
/// `index` of the source value coerced to a list.
#[derive(Debug, Clone, PartialEq)]
pub struct AlignedElement {
    pub loop_var: String,
    pub value: EvalValue,
}

/// One node of the expression paired with its verdict. `operand` is the key on
/// the PARENT expression through which the node was reached (`None` at the
/// root); `index` the position within a list operand or the element index of
/// an iterating body; `element` is set for an iterating body only.
#[derive(Debug, Clone)]
pub struct AlignedNode<'a> {
    pub expr: &'a Json,
    pub trace: &'a TraceNode,
    pub operand: Option<String>,
    pub index: Option<usize>,
    pub element: Option<AlignedElement>,
    pub children: Vec<AlignedNode<'a>>,
}

/// Trace-child order for the direct and list operators — the order `explain`
/// visits them. Data operands (Join's separator, Matches' pattern, NameBasedUuid's
/// uuidFormat) are not children.
fn direct_children(typ: &str) -> Option<&'static [&'static str]> {
    match typ {
        NOT => Some(&["operand"]),
        LIST_ITEM_AT => Some(&["source", "itemIndex"]),
        CONTAINS => Some(&["haystack", "needle"]),
        IS_SET => Some(&["checkExpr"]),
        MATCHES => Some(&["matchSource"]),
        NAME_BASED_UUID => Some(&["uuidNamespace", "uuidName"]),
        EPOCH_MILLISECONDS | EPOCH_DAYS => Some(&["temporalSource"]),
        URI_PUBLISHER => Some(&["uriPublisherOf"]),
        URI_PACKAGE => Some(&["uriPackageOf"]),
        URI_NAME => Some(&["uriNameOf"]),
        "kanonak.org/transformations/Count"
        | "kanonak.org/transformations/Sum"
        | "kanonak.org/transformations/Min"
        | "kanonak.org/transformations/Max"
        | "kanonak.org/transformations/Average"
        | "kanonak.org/transformations/Median"
        | "kanonak.org/transformations/Join"
        | "kanonak.org/transformations/Reverse" => Some(&["source"]),
        "kanonak.org/transformations/IsString"
        | "kanonak.org/transformations/IsNumber"
        | "kanonak.org/transformations/IsReference"
        | "kanonak.org/transformations/IsList" => Some(&["kindCheck"]),
        _ => None,
    }
}

fn is_ordered_comparison(typ: &str) -> bool {
    matches!(typ, IS_AT_LEAST | DOMINATES)
}

/// Pair an expression with the trace [`explain`] produced for it.
pub fn align<'a>(expr: &'a Json, trace: &'a TraceNode) -> Result<AlignedNode<'a>, ExpressionError> {
    align_node(expr, trace, None, None, None)
}

fn align_node<'a>(
    expr: &'a Json,
    trace: &'a TraceNode,
    operand_key: Option<&'static str>,
    index: Option<usize>,
    element: Option<AlignedElement>,
) -> Result<AlignedNode<'a>, ExpressionError> {
    let typ = expr.get("type").and_then(|t| t.as_str()).unwrap_or("");
    let at = match (operand_key, index) {
        (None, _) => "at the root".to_string(),
        (Some(k), None) => format!("at operand '{k}'"),
        (Some(k), Some(i)) => format!("at operand '{k}'[{i}]"),
    };
    if typ != trace.typ {
        return Err(ExpressionError(format!(
            "align: expression node {typ} does not match trace node {} {at}",
            trace.typ
        )));
    }
    let mut node = AlignedNode {
        expr,
        trace,
        operand: operand_key.map(|s| s.to_string()),
        index,
        element,
        children: Vec::new(),
    };
    // IteratingExpression: [source, body×N], N = |source value coerced to a list|.
    if let Some(body) = iterator_body(typ) {
        if trace.children.is_empty() {
            return Err(ExpressionError(format!("align: {typ} trace has no source child {at}")));
        }
        node.children
            .push(align_node(operand(expr, typ, "source")?, &trace.children[0], Some("source"), None, None)?);
        let elements: Vec<EvalValue> = match &trace.children[0].value {
            EvalValue::List(l) => l.clone(),
            other => vec![other.clone()],
        };
        if trace.children.len() != 1 + elements.len() {
            return Err(ExpressionError(format!(
                "align: {typ} trace has {} body traces for {} source elements {at}",
                trace.children.len() - 1,
                elements.len()
            )));
        }
        let loop_var = expr.get("loopVar").and_then(|v| v.as_str()).unwrap_or("").to_string();
        let body_node = operand(expr, typ, body)?;
        for (k, el) in elements.into_iter().enumerate() {
            node.children.push(align_node(
                body_node,
                &trace.children[k + 1],
                Some(body),
                Some(k),
                Some(AlignedElement { loop_var: loop_var.clone(), value: el }),
            )?);
        }
        return Ok(node);
    }
    // BooleanLogic: a PREFIX of `operands` — the tail was never evaluated.
    if let Some(Arity::Nary { operands }) = operator_arity(typ) {
        let list = expr
            .get(operands)
            .and_then(|o| o.as_array())
            .ok_or_else(|| ExpressionError(format!("align: {typ} is missing list operand '{operands}'")))?;
        if trace.children.len() > list.len() {
            return Err(ExpressionError(format!(
                "align: {typ} trace has {} children for {} operands {at}",
                trace.children.len(),
                list.len()
            )));
        }
        for (i, child) in trace.children.iter().enumerate() {
            node.children.push(align_node(&list[i], child, Some(operands), Some(i), None)?);
        }
        return Ok(node);
    }
    // OrderedComparison: nothing beneath is traced.
    if is_ordered_comparison(typ) {
        if !trace.children.is_empty() {
            return Err(ExpressionError(format!("align: {typ} trace must have no children {at}")));
        }
        return Ok(node);
    }
    // Everything else with operands: positional, in the group's operand order.
    let keys: Option<Vec<&'static str>> = match operator_arity(typ) {
        Some(Arity::Unary { operand }) => Some(vec![operand]),
        Some(Arity::Binary { left, right }) => Some(vec![left, right]),
        Some(Arity::Ternary { a, b, c }) => Some(vec![a, b, c]),
        Some(Arity::Nary { .. }) => None,
        None => direct_children(typ).map(|k| k.to_vec()),
    };
    if let Some(keys) = keys {
        if trace.children.len() != keys.len() {
            return Err(ExpressionError(format!(
                "align: {typ} trace has {} children, expected {} {at}",
                trace.children.len(),
                keys.len()
            )));
        }
        for (i, key) in keys.iter().enumerate() {
            node.children.push(align_node(operand(expr, typ, key)?, &trace.children[i], Some(key), None, None)?);
        }
        return Ok(node);
    }
    // A leaf — literal, binding, caller leaf: the trace carries its value and nothing beneath.
    if !trace.children.is_empty() {
        return Err(ExpressionError(format!("align: {typ} is a leaf but its trace has children {at}")));
    }
    Ok(node)
}
