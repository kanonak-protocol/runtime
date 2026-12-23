//! Drives the shared parity vectors through the Rust kanonak-expression port —
//! BOTH files: `expression-vectors.json` (v1 — must pass UNCHANGED under the
//! v2 kernel; the numeric-regression gate) and `expression-vectors-2.json`
//! (the value-domain extension). Every vector runs through `evaluate` AND
//! `explain` and their values must agree; `env` bindings and `expected` are
//! Values (numbers, strings, arrays, `{"ref": …}` objects); vectors with a
//! `trace` assert the verdict tree structurally. Then the alignment vectors,
//! and the public surface beside `evaluate` (`expression-surface-vectors.json`:
//! `evaluates`, `matches`, `concat` and `normalize`).

use kanonak_expression::*;
use serde_json::Value as J;
use std::collections::{BTreeSet, HashMap};
use std::fs;
use std::path::PathBuf;

/// The harness's own leaves: the classes `resolve_vector` answers.
const VARREF: &str = "kanonak.org/transformations/VarRef";
const PROPERTY_READ: &str = "kanonak.org/transformations/PropertyRead";

fn vectors_dir() -> PathBuf {
    // tests run from the crate root (rust/); vectors are at ../vectors.
    let mut p = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    p.push("..");
    p.push("vectors");
    p
}

fn read(name: &str) -> J {
    let path = vectors_dir().join(name);
    serde_json::from_str(&fs::read_to_string(&path).unwrap()).unwrap()
}

/// JSON → Value, the vector-file encoding: numbers, strings, arrays (lists),
/// `{"ref": …}` objects (refs). Booleans normalize to 1/0 per the domain.
fn value_of(v: &J) -> EvalValue {
    match v {
        J::Number(n) => EvalValue::Num(n.as_f64().unwrap()),
        J::String(s) => EvalValue::Str(s.clone()),
        J::Bool(b) => EvalValue::Num(if *b { 1.0 } else { 0.0 }),
        J::Array(items) => EvalValue::List(items.iter().map(value_of).collect()),
        J::Object(o) => match o.get("ref").and_then(J::as_str) {
            Some(r) => EvalValue::Ref(r.to_string()),
            None => panic!("unrepresentable vector value: {v}"),
        },
        J::Null => panic!("null is not a Value"),
    }
}

struct Ctx {
    env: HashMap<String, EvalValue>,
    ref_env: HashMap<String, String>,
    /// A host graph for the caller's `tx.PropertyRead` leaf: ref URI → property → Value.
    graph: HashMap<String, HashMap<String, EvalValue>>,
}

/// Conformance resolve hook: a `tx.VarRef` returns `env[varName]` (error if
/// absent); a `tx.PropertyRead` is a host graph read — the documented
/// caller-leaf shape, the kernel never touches a graph. PropertyRead is the
/// reference engine's convention, pinned by the vectors so every port's harness
/// agrees: `readSource` is evaluated through the handed-back `recurse` (so a
/// loopVar bound by an enclosing iterator is visible — runtime#25) and MUST
/// yield a ref; then graph[ref][readProp] is absent → the empty list, several
/// values → a list, one value → itself. Any other unknown leaf is an error.
fn resolve_vector(
    node: &J,
    ctx: &mut Ctx,
    recurse: &mut dyn FnMut(&J, &mut Ctx) -> Result<EvalValue, ExpressionError>,
) -> Result<EvalValue, ExpressionError> {
    let typ = node.get("type").and_then(|t| t.as_str()).unwrap_or("");
    if typ == VARREF {
        let name = node
            .get("varName")
            .and_then(|n| n.as_str())
            .ok_or_else(|| ExpressionError("VarRef missing varName".into()))?;
        match ctx.env.get(name) {
            Some(v) => Ok(v.clone()),
            None => Err(ExpressionError(format!("unbound variable '{name}'"))),
        }
    } else if typ == PROPERTY_READ {
        let source_node = node
            .get("readSource")
            .ok_or_else(|| ExpressionError("PropertyRead missing readSource".into()))?;
        let uri = match recurse(source_node, ctx)? {
            EvalValue::Ref(u) => u,
            other => return Err(ExpressionError(format!("PropertyRead over a non-ref: {other:?}"))),
        };
        let prop = node
            .get("readProp")
            .and_then(|p| p.as_str())
            .ok_or_else(|| ExpressionError("PropertyRead missing readProp".into()))?;
        Ok(ctx
            .graph
            .get(&uri)
            .and_then(|props| props.get(prop))
            .cloned()
            .unwrap_or(EvalValue::List(Vec::new())))
    } else {
        Err(ExpressionError(format!("unresolved leaf '{typ}'")))
    }
}

/// The identity-domain mirror: a `tx.VarRef` returns `refEnv[varName]` as a
/// member URI. Same division as `resolve_vector` — the kernel owns UriLiteral,
/// the caller owns bindings.
fn resolve_ref_vector(node: &J, ctx: &mut Ctx) -> Result<String, ExpressionError> {
    let typ = node.get("type").and_then(|t| t.as_str()).unwrap_or("");
    if typ == VARREF {
        let name = node
            .get("varName")
            .and_then(|n| n.as_str())
            .ok_or_else(|| ExpressionError("VarRef missing varName".into()))?;
        match ctx.ref_env.get(name) {
            Some(v) => Ok(v.clone()),
            None => Err(ExpressionError(format!("unbound reference '{name}'"))),
        }
    } else {
        Err(ExpressionError(format!("no reference resolver for leaf '{typ}'")))
    }
}

fn ctx_of(v: &J) -> Ctx {
    let mut env = HashMap::new();
    if let Some(obj) = v.get("env").and_then(|e| e.as_object()) {
        for (k, val) in obj {
            env.insert(k.clone(), value_of(val));
        }
    }
    let mut ref_env = HashMap::new();
    if let Some(obj) = v.get("refEnv").and_then(|e| e.as_object()) {
        for (k, val) in obj {
            if let Some(s) = val.as_str() {
                ref_env.insert(k.clone(), s.to_string());
            }
        }
    }
    let mut graph = HashMap::new();
    if let Some(obj) = v.get("graph").and_then(|g| g.as_object()) {
        for (uri, props) in obj {
            let mut m = HashMap::new();
            if let Some(pm) = props.as_object() {
                for (prop, val) in pm {
                    m.insert(prop.clone(), value_of(val));
                }
            }
            graph.insert(uri.clone(), m);
        }
    }
    Ctx { env, ref_env, graph }
}

fn closures_of(v: &J) -> Option<ClosureTable> {
    let obj = v.get("closures")?.as_object()?;
    let mut table = ClosureTable::new();
    for (prop, members) in obj {
        let mut inner = HashMap::new();
        if let Some(m) = members.as_object() {
            for (from, reachable) in m {
                let set: Vec<String> = reachable
                    .as_array()
                    .map(|a| a.iter().filter_map(|x| x.as_str().map(String::from)).collect())
                    .unwrap_or_default();
                inner.insert(from.clone(), set);
            }
        }
        table.insert(prop.clone(), inner);
    }
    Some(table)
}

/// Deep Value equality — the vector-comparison rule (lists compare
/// structurally so a list-valued `expected` can be asserted; NOT the
/// runtime's `Equals` primitive).
fn values_deep_equal(a: &EvalValue, b: &EvalValue) -> bool {
    match (a, b) {
        (EvalValue::Num(x), EvalValue::Num(y)) => x == y,
        (EvalValue::Str(x), EvalValue::Str(y)) => x == y,
        (EvalValue::Ref(x), EvalValue::Ref(y)) => x == y,
        (EvalValue::List(x), EvalValue::List(y)) => {
            x.len() == y.len() && x.iter().zip(y.iter()).all(|(a, b)| values_deep_equal(a, b))
        }
        _ => false,
    }
}

/// Structural equality of a produced verdict tree against the vector's expected
/// JSON tree, including absent-vs-present refs.
fn trace_matches(got: &TraceNode, want: &J) -> bool {
    if want.get("type").and_then(|t| t.as_str()) != Some(got.typ.as_str()) {
        return false;
    }
    match want.get("value") {
        Some(w) => {
            if !values_deep_equal(&got.value, &value_of(w)) {
                return false;
            }
        }
        None => return false,
    }
    let want_left = want.get("leftRef").and_then(|v| v.as_str());
    if want_left != got.left_ref.as_deref() {
        return false;
    }
    let want_right = want.get("rightRef").and_then(|v| v.as_str());
    if want_right != got.right_ref.as_deref() {
        return false;
    }
    let want_children: &[J] = want
        .get("children")
        .and_then(|c| c.as_array())
        .map(|a| a.as_slice())
        .unwrap_or(&[]);
    if want_children.len() != got.children.len() {
        return false;
    }
    got.children
        .iter()
        .zip(want_children.iter())
        .all(|(g, w)| trace_matches(g, w))
}

fn run_file(name: &str) -> (usize, usize) {
    let doc = read(name);
    let vectors = doc["vectors"].as_array().unwrap();
    let total = vectors.len();
    let mut pass = 0;

    for v in vectors {
        let id = v["id"].as_str().unwrap();
        let expr = &v["expr"];
        let expect_error = v.get("expectError").and_then(|x| x.as_bool()).unwrap_or(false);
        let closures = closures_of(v);
        let options = EvalOptions {
            closures: closures.as_ref(),
            resolve_ref: Some(&resolve_ref_vector),
        };

        let mut ctx = ctx_of(v);
        let result = evaluate_with_options(expr, &mut ctx, &resolve_vector, &options);
        let mut trace_ctx = ctx_of(v);
        let traced = explain(expr, &mut trace_ctx, &resolve_vector, Some(&options));

        if expect_error {
            if result.is_err() && traced.is_err() {
                pass += 1;
            } else {
                eprintln!("FAIL [{name}/{id}] expected an error from evaluate AND explain");
            }
            continue;
        }

        let got = match result {
            Ok(got) => got,
            Err(e) => {
                eprintln!("FAIL [{name}/{id}] raised: {}", e.0);
                continue;
            }
        };
        let trace = match traced {
            Ok(t) => t,
            Err(e) => {
                eprintln!("FAIL [{name}/{id}] explain raised: {}", e.0);
                continue;
            }
        };
        let expected = value_of(&v["expected"]);
        let ok = match v.get("tolerance").and_then(|t| t.as_f64()) {
            Some(tol) => match (&got, &expected) {
                (EvalValue::Num(g), EvalValue::Num(e)) => (g - e).abs() <= tol,
                _ => false,
            },
            None => values_deep_equal(&got, &expected),
        };
        if !ok {
            eprintln!("FAIL [{name}/{id}] expected {expected:?}, got {got:?}");
            continue;
        }
        if !values_deep_equal(&trace.value, &got) {
            eprintln!(
                "FAIL [{name}/{id}] explain value {:?} != evaluate value {:?}",
                trace.value, got
            );
            continue;
        }
        if let Some(want) = v.get("trace") {
            if !trace_matches(&trace, want) {
                eprintln!("FAIL [{name}/{id}] trace mismatch");
                continue;
            }
        }
        pass += 1;
    }

    println!("{name}: {pass}/{total} pass");
    (pass, total)
}

#[test]
fn expression_vectors() {
    // v1 vectors are the regression gate: every one passes unchanged under v2.
    let (p1, t1) = run_file("expression-vectors.json");
    let (p2, t2) = run_file("expression-vectors-2.json");
    let (p3, t3) = run_align_file("expression-alignment-vectors.json");
    let mut exercised = node_types("expression-vectors.json");
    exercised.extend(node_types("expression-vectors-2.json"));
    let (p4, t4) = run_surface_file("expression-surface-vectors.json", &exercised);
    assert_eq!(p1, t1, "{} v1 vector(s) failed", t1 - p1);
    assert_eq!(p2, t2, "{} v2 vector(s) failed", t2 - p2);
    assert_eq!(p3, t3, "{} alignment vector(s) failed", t3 - p3);
    assert_eq!(p4, t4, "{} surface check(s) failed", t4 - p4);
}

/// The public surface beside `evaluate`: `evaluates(type_uri)`,
/// `matches(input, pattern)`, `MatchesPattern::new(pattern)`,
/// `concat(parts)` and `normalize(text, kind)`. Then a cross-check of
/// `evaluates` against the evaluate vectors themselves: every node class they
/// exercise is either one the kernel folds, or a leaf this harness's `resolve`
/// answers — so a class the fold handles cannot be missing from `evaluates`.
fn run_surface_file(name: &str, exercised: &BTreeSet<String>) -> (usize, usize) {
    let doc = read(name);
    let mut pass = 0;
    let mut fail = 0;
    for v in doc["evaluates"].as_array().unwrap() {
        let id = v["id"].as_str().unwrap();
        let typ = v["type"].as_str().unwrap();
        let expected = v["expected"].as_bool().unwrap();
        if evaluates(typ) == expected {
            pass += 1;
        } else {
            fail += 1;
            eprintln!("FAIL [{name}/{id}] evaluates({typ}) should be {expected}");
        }
    }
    for v in doc["matches"].as_array().unwrap() {
        let id = v["id"].as_str().unwrap();
        let input = v["input"].as_str().unwrap();
        let pattern = v["pattern"].as_str().unwrap();
        let expect_error = v.get("expectError").and_then(|x| x.as_bool()).unwrap_or(false);
        let got = matches(input, pattern);
        let ok = if expect_error {
            got.is_err()
        } else {
            matches!(&got, Ok(b) if Some(*b) == v["expected"].as_bool())
        };
        if ok {
            pass += 1;
        } else {
            fail += 1;
            match got {
                Ok(b) => eprintln!("FAIL [{name}/{id}] matches gave {b}"),
                Err(e) => eprintln!("FAIL [{name}/{id}] matches gave an error: {}", e.0),
            }
        }
        match compiled_matches_disagreement(v) {
            None => pass += 1,
            Some(disagreement) => {
                fail += 1;
                eprintln!("FAIL [{name}/{id}] MatchesPattern {disagreement}");
            }
        }
    }
    for v in doc["concat"].as_array().unwrap() {
        let id = v["id"].as_str().unwrap();
        let parts = v["parts"]
            .as_array()
            .unwrap()
            .iter()
            .map(|p| ConcatPart { typ: p["type"].as_str().unwrap().to_string(), value: value_of(&p["value"]) })
            .collect();
        let expect_error = v.get("expectError").and_then(|x| x.as_bool()).unwrap_or(false);
        let got = concat(parts).map(EvalValue::List);
        let ok = if expect_error {
            got.is_err()
        } else {
            matches!(&got, Ok(l) if values_deep_equal(l, &value_of(&v["expected"])))
        };
        if ok {
            pass += 1;
        } else {
            fail += 1;
            match got {
                Ok(l) => eprintln!("FAIL [{name}/{id}] concat gave {l:?}"),
                Err(e) => eprintln!("FAIL [{name}/{id}] concat gave an error: {}", e.0),
            }
        }
    }
    for v in doc["normalize"].as_array().unwrap() {
        let id = v["id"].as_str().unwrap();
        let expected = v["expected"].as_str().unwrap();
        match v["kind"].as_str().unwrap().parse::<NormalizeKind>() {
            Ok(kind) => {
                let got = normalize(v["text"].as_str().unwrap(), kind);
                if got == expected {
                    pass += 1;
                } else {
                    fail += 1;
                    eprintln!("FAIL [{name}/{id}] normalize gave {got:?}");
                }
            }
            Err(e) => {
                fail += 1;
                eprintln!("FAIL [{name}/{id}] normalize's kind was refused: {}", e.0);
            }
        }
    }
    if "trim".parse::<NormalizeKind>().is_err() {
        pass += 1;
    } else {
        fail += 1;
        eprintln!("FAIL [{name}/normalize-refuses-an-unknown-kind] \"trim\" parsed as a NormalizeKind");
    }
    for typ in exercised {
        if typ == VARREF || typ == PROPERTY_READ || evaluates(typ) {
            pass += 1;
        } else {
            fail += 1;
            eprintln!(
                "FAIL [{name}/exercised] the vectors fold {typ}, but evaluates() says the kernel does not"
            );
        }
    }
    let total = pass + fail;
    println!("{name}: {pass}/{total} pass");
    (pass, total)
}

/// Where `MatchesPattern` disagrees with a `matches` vector, how; `None` where
/// it agrees. A pattern `matches` refuses is refused when compiled, with the
/// same message. Any other gives the vector's answer, twice in a row, so a test
/// that kept state between calls would show.
fn compiled_matches_disagreement(v: &J) -> Option<String> {
    let input = v["input"].as_str().unwrap();
    let pattern = v["pattern"].as_str().unwrap();
    let compiled = MatchesPattern::new(pattern);
    if v.get("expectError").and_then(|x| x.as_bool()).unwrap_or(false) {
        let compile_error = match compiled {
            Ok(_) => return Some("compiled a pattern matches refuses".to_string()),
            Err(e) => e.0,
        };
        let matches_error = match matches(input, pattern) {
            Ok(b) => format!("nothing (it gave {b})"),
            Err(e) => e.0,
        };
        return (compile_error != matches_error).then(|| {
            format!("refused with \"{compile_error}\", where matches refused with \"{matches_error}\"")
        });
    }
    let test = match compiled {
        Ok(test) => test,
        Err(e) => return Some(format!("refused a pattern matches accepts: {}", e.0)),
    };
    let expected = v["expected"].as_bool();
    let first = test.is_match(input);
    let second = test.is_match(input);
    (Some(first) != expected || Some(second) != expected).then(|| format!("gave {first}, then {second}"))
}

/// Every node `type` in a vector file's expression trees.
fn node_types(name: &str) -> BTreeSet<String> {
    fn walk(x: &J, out: &mut BTreeSet<String>) {
        match x {
            J::Array(items) => items.iter().for_each(|i| walk(i, out)),
            J::Object(o) => {
                if let Some(t) = o.get("type").and_then(J::as_str) {
                    out.insert(t.to_string());
                }
                o.values().for_each(|v| walk(v, out));
            }
            _ => {}
        }
    }
    let doc = read(name);
    let mut out = BTreeSet::new();
    for v in doc["vectors"].as_array().unwrap() {
        walk(&v["expr"], &mut out);
    }
    out
}

/// Structural equality of an aligned tree against the vector's expected tree.
fn aligned_matches(got: &AlignedNode, want: &J) -> bool {
    let typ = want.get("type").and_then(|t| t.as_str()).unwrap_or("");
    if got.expr.get("type").and_then(|t| t.as_str()) != Some(typ) || got.trace.typ != typ {
        return false;
    }
    if got.operand.as_deref() != want.get("operand").and_then(|o| o.as_str()) {
        return false;
    }
    if got.index.map(|i| i as u64) != want.get("index").and_then(|i| i.as_u64()) {
        return false;
    }
    match (&got.element, want.get("element")) {
        (None, None) => {}
        (Some(el), Some(w)) => {
            if Some(el.loop_var.as_str()) != w.get("loopVar").and_then(|l| l.as_str()) {
                return false;
            }
            match w.get("value") {
                Some(v) if values_deep_equal(&el.value, &value_of(v)) => {}
                _ => return false,
            }
        }
        _ => return false,
    }
    match want.get("value") {
        Some(v) if values_deep_equal(&got.trace.value, &value_of(v)) => {}
        _ => return false,
    }
    let want_children: &[J] = want.get("children").and_then(|c| c.as_array()).map(|a| a.as_slice()).unwrap_or(&[]);
    if want_children.len() != got.children.len() {
        return false;
    }
    got.children.iter().zip(want_children.iter()).all(|(g, w)| aligned_matches(g, w))
}

/// The alignment vectors: explain `expr`, then `align` — the pairing must be
/// exactly the expected tree, or an error where one is expected.
fn run_align_file(name: &str) -> (usize, usize) {
    let doc = read(name);
    let vectors = doc["vectors"].as_array().unwrap();
    let mut pass = 0;
    for v in vectors {
        let id = v["id"].as_str().unwrap();
        let expr = &v["expr"];
        let closures = closures_of(v);
        let options = EvalOptions { closures: closures.as_ref(), resolve_ref: Some(&resolve_ref_vector) };
        let mut ctx = ctx_of(v);
        let trace = match explain(expr, &mut ctx, &resolve_vector, Some(&options)) {
            Ok(t) => t,
            Err(e) => {
                println!("{name}/{id}: explain failed: {}", e.0);
                continue;
            }
        };
        if v.get("expectError").and_then(|x| x.as_bool()).unwrap_or(false) {
            let target = v.get("alignExpr").unwrap_or(expr);
            if align(target, &trace).is_ok() {
                println!("{name}/{id}: expected align to reject the trace");
            } else {
                pass += 1;
            }
            continue;
        }
        match align(expr, &trace) {
            Ok(got) => {
                if aligned_matches(&got, &v["expected"]) {
                    pass += 1;
                } else {
                    println!("{name}/{id}: alignment mismatch");
                }
            }
            Err(e) => println!("{name}/{id}: align failed: {}", e.0),
        }
    }
    println!("{name}: {pass}/{} pass", vectors.len());
    (pass, vectors.len())
}

/// One compiled pattern gives each thread its own answers, though it keeps where its steps lead between tests.
#[test]
fn a_compiled_pattern_is_shared() {
    let pattern = MatchesPattern::new("^[ab]*a[ab]{10}$").expect("in the subset");
    std::thread::scope(|scope| {
        for n in 0..16 {
            let pattern = &pattern;
            scope.spawn(move || {
                for i in (n..1 << 16).step_by(16) {
                    let text = format!("{i:016b}").replace('0', "a").replace('1', "b");
                    assert_eq!(pattern.is_match(&text), text.as_bytes()[5] == b'a', "{text}");
                }
            });
        }
    });
}

/// A number a host reads from JSON is the nearest double to its digits, as the other ports' readers give it (runtime#125).
#[test]
fn a_literal_from_json_keeps_its_last_digit() {
    let literal: J = serde_json::from_str(r#"{"type": "kanonak.org/transformations/DecimalLiteral", "decimalLiteral": 0.49729603715008125}"#).unwrap();
    let value = evaluate(&literal, &mut (), &|_, _, _| Err(ExpressionError("a literal has no leaf".to_owned()))).unwrap();
    assert_eq!(value, EvalValue::Num(0.49729603715008125));
}
