// Conformance: drive the Swift port with the shared expression parity vectors —
// BOTH files: expression-vectors.json (v1 — passes UNCHANGED under the v2
// kernel; the numeric-regression gate) and expression-vectors-2.json (the
// value-domain extension). env bindings and expected are Values (numbers,
// strings, arrays, {"ref": …} objects). Every vector runs through `evaluate`
// AND `explain` and their values must agree; vectors with a `trace` assert the
// verdict tree structurally.

import Foundation
import XCTest
@testable import KanonakExpression

private let varRef = "kanonak.org/transformations/VarRef"
private let propertyRead = "kanonak.org/transformations/PropertyRead"

private func vectorsURL(_ name: String) -> URL {
    // .../kanonak-expression/swift/Tests/KanonakExpressionTests/ConformanceTests.swift
    URL(fileURLWithPath: #filePath)
        .deletingLastPathComponent()  // -> KanonakExpressionTests
        .deletingLastPathComponent()  // -> Tests
        .deletingLastPathComponent()  // -> swift
        .deletingLastPathComponent()  // -> kanonak-expression
        .appendingPathComponent("vectors")
        .appendingPathComponent(name)
}

private func loadJSON(_ name: String) throws -> [String: Any] {
    let data = try Data(contentsOf: vectorsURL(name))
    guard let doc = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
        throw ExpressionError("vectors \(name): not a JSON object")
    }
    return doc
}

/// JSON -> Value, the vector-file encoding. Booleans normalize to 1/0 — and
/// JSONSerialization surfaces them as NSNumber, whose doubleValue is already
/// exactly that normalization, so no boolean special-case is needed (and the
/// CoreFoundation type-id probe it would take is not portable to
/// swift-corelibs-foundation on Linux).
private func valueOf(_ v: Any) throws -> EvalValue {
    if let n = v as? NSNumber { return .num(n.doubleValue) }
    if let s = v as? String { return .str(s) }
    if let arr = v as? [Any] { return .list(try arr.map(valueOf)) }
    if let obj = v as? [String: Any], let r = obj["ref"] as? String { return .ref(r) }
    throw ExpressionError("unrepresentable vector value: \(v)")
}

/// Deep Value equality — the vector-comparison rule (lists structural; EvalValue
/// is Equatable with exactly these semantics).
private func deepEqual(_ a: EvalValue, _ b: EvalValue) -> Bool { a == b }

/// The conformance context: value bindings (env), identity bindings (refEnv), and
/// a host graph for the caller's tx.PropertyRead leaf (ref URI -> property -> Value).
private struct Ctx {
    let env: [String: EvalValue]
    let refEnv: [String: String]
    let graph: [String: [String: EvalValue]]
}

/// The caller's resolve: tx.VarRef -> env binding; tx.PropertyRead -> a host graph
/// read (the documented caller-leaf shape — the kernel never touches a graph); any
/// other leaf is unbound here. PropertyRead is the reference engine's convention,
/// pinned by the vectors so every port's harness agrees: readSource is evaluated
/// through the handed-back evaluate (so a loopVar bound by an enclosing iterator is
/// visible — runtime#25) and MUST yield a ref; then graph[ref][readProp] is absent
/// -> the empty list, several values -> a list, one value -> itself.
private let resolve: Resolve<Ctx> = { node, ctx, evaluate in
    let typ = node["type"] as? String ?? ""
    if typ == varRef {
        guard let name = node["varName"] as? String else {
            throw ExpressionError("VarRef without a varName")
        }
        guard let bound = ctx.env[name] else {
            throw ExpressionError("Unbound variable \"\(name)\"")
        }
        return bound
    }
    if typ == propertyRead {
        guard let sourceNode = node["readSource"] as? ExprNode else {
            throw ExpressionError("PropertyRead missing readSource")
        }
        let source = try evaluate(sourceNode, ctx)
        guard case let .ref(uri) = source else {
            throw ExpressionError("PropertyRead over a non-ref: \(source)")
        }
        guard let prop = node["readProp"] as? String else {
            throw ExpressionError("PropertyRead missing readProp")
        }
        return ctx.graph[uri]?[prop] ?? .list([])
    }
    throw ExpressionError("No resolver for leaf '\(typ)'")
}

/// The identity-domain mirror: tx.VarRef -> refEnv member URI.
private let resolveRef: ResolveRef<Ctx> = { node, ctx in
    guard node["type"] as? String == varRef else {
        throw ExpressionError("No reference resolver for leaf '\(node["type"] as? String ?? "")'")
    }
    guard let name = node["varName"] as? String else {
        throw ExpressionError("VarRef without a varName")
    }
    guard let bound = ctx.refEnv[name] else {
        throw ExpressionError("Unbound reference \"\(name)\"")
    }
    return bound
}

private func closuresOf(_ v: [String: Any]) -> ClosureTable? {
    guard let raw = v["closures"] as? [String: Any] else { return nil }
    var table: ClosureTable = [:]
    for (prop, members) in raw {
        var inner: [String: [String]] = [:]
        if let m = members as? [String: Any] {
            for (from, reach) in m {
                inner[from] = (reach as? [Any])?.compactMap { $0 as? String } ?? []
            }
        }
        table[prop] = inner
    }
    return table
}

/// Structural equality of a verdict tree against the vector's expected JSON tree.
private func traceMatches(_ got: TraceNode, _ want: [String: Any]) throws -> Bool {
    guard want["type"] as? String == got.type else { return false }
    guard let wantValue = want["value"], deepEqual(got.value, try valueOf(wantValue)) else { return false }
    if want["leftRef"] as? String != got.leftRef { return false }
    if want["rightRef"] as? String != got.rightRef { return false }
    let wantChildren = want["children"] as? [[String: Any]] ?? []
    guard wantChildren.count == got.children.count else { return false }
    for (g, w) in zip(got.children, wantChildren) {
        if !(try traceMatches(g, w)) { return false }
    }
    return true
}

final class ExpressionVectorTests: XCTestCase {
    private func runFile(_ name: String) throws {
        let doc = try loadJSON(name)
        guard let vectors = doc["vectors"] as? [[String: Any]], !vectors.isEmpty else {
            XCTFail("\(name): no vectors loaded — refusing to report a passing gate")
            return
        }

        var pass = 0
        for v in vectors {
            let id = v["id"] as? String ?? "(no id)"
            guard let expr = v["expr"] as? [String: Any] else {
                XCTFail("[\(name)/\(id)] missing expr")
                continue
            }
            var env: [String: EvalValue] = [:]
            for (k, x) in (v["env"] as? [String: Any] ?? [:]) {
                env[k] = try valueOf(x)
            }
            let refEnv = (v["refEnv"] as? [String: String]) ?? [:]
            var graph: [String: [String: EvalValue]] = [:]
            for (uri, props) in (v["graph"] as? [String: Any] ?? [:]) {
                var m: [String: EvalValue] = [:]
                for (prop, x) in (props as? [String: Any] ?? [:]) {
                    m[prop] = try valueOf(x)
                }
                graph[uri] = m
            }
            let ctx = Ctx(env: env, refEnv: refEnv, graph: graph)
            let options = EvalOptions<Ctx>(closures: closuresOf(v), resolveRef: resolveRef)

            let expectError = v["expectError"] as? Bool ?? false
            if expectError {
                var evalThrew = false
                var explainThrew = false
                do { _ = try evaluate(expr, ctx, resolve, options: options) } catch { evalThrew = true }
                do { _ = try explain(expr, ctx, resolve, options: options) } catch { explainThrew = true }
                if evalThrew && explainThrew { pass += 1 }
                else { XCTFail("[\(name)/\(id)] expected an error from evaluate AND explain") }
                continue
            }

            let got: EvalValue
            let traced: TraceNode
            do {
                got = try evaluate(expr, ctx, resolve, options: options)
                traced = try explain(expr, ctx, resolve, options: options)
            } catch {
                XCTFail("[\(name)/\(id)] threw: \(error)")
                continue
            }

            let expected = try valueOf(v["expected"] ?? NSNull())
            let ok: Bool
            if let tol = (v["tolerance"] as? NSNumber)?.doubleValue {
                if case let .num(g) = got, case let .num(e) = expected {
                    ok = abs(g - e) <= tol
                } else {
                    ok = false
                }
            } else {
                ok = deepEqual(got, expected)
            }
            guard ok else {
                XCTFail("[\(name)/\(id)] expected \(expected), got \(got)")
                continue
            }
            guard deepEqual(traced.value, got) else {
                XCTFail("[\(name)/\(id)] explain value \(traced.value) != evaluate value \(got)")
                continue
            }
            if let wantTrace = v["trace"] as? [String: Any] {
                guard try traceMatches(traced, wantTrace) else {
                    XCTFail("[\(name)/\(id)] trace mismatch")
                    continue
                }
            }
            pass += 1
        }
        print("\(name): \(pass)/\(vectors.count) pass")
        XCTAssertEqual(pass, vectors.count, "\(name): \(vectors.count - pass) vector(s) failed")
    }

    func testExpressionVectors() throws {
        // v1 vectors are the regression gate: every one passes unchanged under v2.
        try runFile("expression-vectors.json")
        try runFile("expression-vectors-2.json")
    }
}

/// Structural equality of an aligned tree against the vector's expected JSON tree.
private func alignedMatches(_ got: AlignedNode, _ want: [String: Any]) throws -> Bool {
    let typ = want["type"] as? String ?? ""
    guard got.expr["type"] as? String == typ, got.trace.type == typ else { return false }
    guard got.operand == want["operand"] as? String else { return false }
    guard got.index == (want["index"] as? NSNumber).map({ $0.intValue }) else { return false }
    if let wel = want["element"] as? [String: Any] {
        guard let el = got.element, el.loopVar == wel["loopVar"] as? String,
              let wv = wel["value"], el.value == (try valueOf(wv)) else { return false }
    } else if got.element != nil {
        return false
    }
    guard let wv = want["value"], got.trace.value == (try valueOf(wv)) else { return false }
    let wantChildren = want["children"] as? [[String: Any]] ?? []
    guard wantChildren.count == got.children.count else { return false }
    for (g, w) in zip(got.children, wantChildren) where !(try alignedMatches(g, w)) { return false }
    return true
}

final class ExpressionAlignmentTests: XCTestCase {
    /// The alignment vectors: explain `expr`, then `align` — the pairing must be
    /// exactly the expected tree, or an error where one is expected.
    func testAlignmentVectors() throws {
        let name = "expression-alignment-vectors.json"
        let doc = try loadJSON(name)
        guard let vectors = doc["vectors"] as? [[String: Any]], !vectors.isEmpty else {
            XCTFail("\(name): no vectors loaded — refusing to report a passing gate")
            return
        }
        var pass = 0
        for v in vectors {
            let id = v["id"] as? String ?? "(no id)"
            guard let expr = v["expr"] as? [String: Any] else { XCTFail("[\(name)/\(id)] missing expr"); continue }
            var env: [String: EvalValue] = [:]
            for (k, x) in (v["env"] as? [String: Any] ?? [:]) { env[k] = try valueOf(x) }
            let refEnv = (v["refEnv"] as? [String: String]) ?? [:]
            var graph: [String: [String: EvalValue]] = [:]
            for (uri, props) in (v["graph"] as? [String: Any] ?? [:]) {
                var m: [String: EvalValue] = [:]
                for (prop, x) in (props as? [String: Any] ?? [:]) { m[prop] = try valueOf(x) }
                graph[uri] = m
            }
            let ctx = Ctx(env: env, refEnv: refEnv, graph: graph)
            let options = EvalOptions<Ctx>(closures: closuresOf(v), resolveRef: resolveRef)
            let trace: TraceNode
            do { trace = try explain(expr, ctx, resolve, options: options) }
            catch { XCTFail("[\(name)/\(id)] explain: \(error)"); continue }
            if v["expectError"] as? Bool ?? false {
                let target = (v["alignExpr"] as? [String: Any]) ?? expr
                if (try? align(target, trace)) != nil { XCTFail("[\(name)/\(id)] expected align to reject the trace"); continue }
                pass += 1
                continue
            }
            let got: AlignedNode
            do { got = try align(expr, trace) }
            catch { XCTFail("[\(name)/\(id)] align: \(error)"); continue }
            guard let want = v["expected"] as? [String: Any], try alignedMatches(got, want) else {
                XCTFail("[\(name)/\(id)] alignment mismatch"); continue
            }
            pass += 1
        }
        print("\(name): \(pass)/\(vectors.count) pass")
    }
}

/// Every node `type` in a vector file's expression trees.
private func nodeTypes(_ name: String) throws -> [String] {
    let doc = try loadJSON(name)
    var out: [String] = []
    func walk(_ x: Any) {
        if let arr = x as? [Any] { arr.forEach(walk); return }
        if let obj = x as? [String: Any] {
            if let t = obj["type"] as? String { out.append(t) }
            obj.values.forEach(walk)
        }
    }
    for v in (doc["vectors"] as? [[String: Any]] ?? []) {
        if let expr = v["expr"] { walk(expr) }
    }
    return out
}

/// Where `compileMatches` disagrees with a `matches` vector, how; nil where it
/// agrees. A pattern `matches` refuses is refused when compiled, with the same
/// message. Any other gives the vector's answer, twice in a row, so a test that
/// kept state between calls would show.
private func compiledMatchesDisagreement(_ v: [String: Any], _ input: String, _ pattern: String) throws -> String? {
    var compiled: ((String) -> Bool)?
    var compileError: String?
    do { compiled = try compileMatches(pattern) } catch let e as ExpressionError { compileError = e.message }
    if v["expectError"] as? Bool ?? false {
        guard let refused = compileError else { return "compiled a pattern matches refuses" }
        var matchesError: String?
        do { _ = try matches(input, pattern) } catch { matchesError = "\(error)" }
        return refused == matchesError
            ? nil : "refused with \"\(refused)\", where matches refused with \"\(matchesError ?? "nothing")\""
    }
    guard let test = compiled else { return "refused a pattern matches accepts: \(compileError ?? "")" }
    let expected = v["expected"] as? Bool ?? false
    let first = test(input)
    let second = test(input)
    return first == expected && second == expected ? nil : "gave \(first), then \(second)"
}

final class ExpressionSurfaceTests: XCTestCase {
    /// One compiled pattern gives each thread its own answers, though it keeps where its steps lead between tests.
    func testCompiledMatchesIsShared() throws {
        let test = try compileMatches("^[ab]*a[ab]{10}$")
        DispatchQueue.concurrentPerform(iterations: 16) { n in
            for i in stride(from: n, to: 1 << 13, by: 16) {
                let text = String((0..<13).map { i >> $0 & 1 == 0 ? Character("a") : Character("b") })
                XCTAssertEqual(test(text), text.dropFirst(2).first == "a", text)
            }
        }
    }

    /// The public surface beside `evaluate`: `evaluates(_:)`, `matches(_:_:)`,
    /// `compileMatches(_:)`, `concat(_:)` and `normalize(_:_:)`. Then a
    /// cross-check of `evaluates` against the evaluate vectors themselves: every
    /// node class they exercise is either one the kernel folds, or a leaf this
    /// harness's `resolve` answers.
    func testSurfaceVectors() throws {
        let name = "expression-surface-vectors.json"
        let doc = try loadJSON(name)
        guard let evaluatesCases = doc["evaluates"] as? [[String: Any]], !evaluatesCases.isEmpty,
              let matchesCases = doc["matches"] as? [[String: Any]], !matchesCases.isEmpty,
              let concatCases = doc["concat"] as? [[String: Any]], !concatCases.isEmpty,
              let normalizeCases = doc["normalize"] as? [[String: Any]], !normalizeCases.isEmpty else {
            XCTFail("\(name): no vectors loaded — refusing to report a passing gate")
            return
        }
        var pass = 0
        var total = 0
        for v in evaluatesCases {
            total += 1
            let id = v["id"] as? String ?? "(no id)"
            guard let typ = v["type"] as? String, let expected = v["expected"] as? Bool else {
                XCTFail("[\(name)/\(id)] malformed evaluates case"); continue
            }
            if evaluates(typ) == expected { pass += 1 }
            else { XCTFail("[\(name)/\(id)] evaluates(\(typ)) should be \(expected)") }
        }
        for v in matchesCases {
            total += 1
            let id = v["id"] as? String ?? "(no id)"
            guard let input = v["input"] as? String, let pattern = v["pattern"] as? String else {
                XCTFail("[\(name)/\(id)] malformed matches case"); continue
            }
            total += 1
            if let disagreement = try compiledMatchesDisagreement(v, input, pattern) {
                XCTFail("[\(name)/\(id)] compileMatches \(disagreement)")
            } else {
                pass += 1
            }
            if v["expectError"] as? Bool ?? false {
                if (try? matches(input, pattern)) == nil { pass += 1 }
                else { XCTFail("[\(name)/\(id)] expected an error") }
                continue
            }
            let expected = v["expected"] as? Bool ?? false
            do {
                if try matches(input, pattern) == expected { pass += 1 }
                else { XCTFail("[\(name)/\(id)] matches should be \(expected)") }
            } catch {
                XCTFail("[\(name)/\(id)] matches threw \(error)")
            }
        }
        for v in concatCases {
            total += 1
            let id = v["id"] as? String ?? "(no id)"
            guard let rawParts = v["parts"] as? [[String: Any]] else {
                XCTFail("[\(name)/\(id)] malformed concat case"); continue
            }
            let parts = try rawParts.map { p -> ConcatPart in
                guard let type = p["type"] as? String, let value = p["value"] else {
                    throw ExpressionError("[\(name)/\(id)] malformed concat part")
                }
                return ConcatPart(type: type, value: try valueOf(value))
            }
            let expectError = v["expectError"] as? Bool ?? false
            let got: [EvalValue]
            do {
                got = try concat(parts)
            } catch let error as ExpressionError {
                if expectError { pass += 1 }
                else { XCTFail("[\(name)/\(id)] concat threw \(error)") }
                continue
            }
            if expectError { XCTFail("[\(name)/\(id)] expected an ExpressionError, concat gave \(got)") }
            else if deepEqual(.list(got), try valueOf(v["expected"] ?? NSNull())) { pass += 1 }
            else { XCTFail("[\(name)/\(id)] concat gave \(got)") }
        }
        for v in normalizeCases {
            total += 1
            let id = v["id"] as? String ?? "(no id)"
            guard let text = v["text"] as? String, let named = v["kind"] as? String,
                  let expected = v["expected"] as? String else {
                XCTFail("[\(name)/\(id)] malformed normalize case"); continue
            }
            let got = normalize(text, try NormalizeKind(named: named))
            // By scalars, since String's == holds canonically equivalent texts equal.
            if Array(got.unicodeScalars) == Array(expected.unicodeScalars) { pass += 1 }
            else { XCTFail("[\(name)/\(id)] normalize gave \(got.unicodeScalars.map { String($0.value, radix: 16) })") }
        }
        total += 1
        if (try? NormalizeKind(named: "trim")) == nil { pass += 1 }
        else { XCTFail("[\(name)/normalize-refuses-an-unknown-kind] \"trim\" named a NormalizeKind") }
        let exercised = Set(try nodeTypes("expression-vectors.json") + nodeTypes("expression-vectors-2.json"))
        for typ in exercised {
            total += 1
            if typ == varRef || typ == propertyRead || evaluates(typ) { pass += 1 }
            else { XCTFail("[\(name)/exercised] the vectors fold \(typ), but evaluates() says the kernel does not") }
        }
        print("\(name): \(pass)/\(total) pass")
        XCTAssertEqual(pass, total, "\(name): \(total - pass) case(s) failed")
    }
}
