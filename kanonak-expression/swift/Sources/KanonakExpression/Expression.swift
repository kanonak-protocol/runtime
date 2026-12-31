// `KanonakExpression` — the Kanonak expression RUNTIME, Swift port
// (expressionRuntimeVersion "2").
//
// A small, deterministic tree-walker that folds a `kanonak.org/transformations`
// (`tx`) + `kanonak.org/math` expression tree to a VALUE. Generated SDKs
// reference it so a typed expression can be *run*, not just *represented*.
//
// VALUE DOMAIN (v2): `number | string | ref | list` (`EvalValue`). Booleans and
// comparison results remain `1`/`0` numbers; a ref is a canonical versionless
// URI identity (distinct from string so Equals holds the cross-kind-is-false
// rule); ABSENCE IS THE EMPTY LIST — there is no nil value. The caller's
// `resolve` may return any value: a property read is just a caller leaf that
// returns a list. The kernel NEVER touches a graph.
//
// ERROR CONTRACT: computations fail LOUD (arithmetic on a non-number, an
// aggregate over non-numeric elements, Min/Max/Average/Median on empty, a nested list
// in Join, an out-of-subset Matches pattern, an `EpochMilliseconds`/`EpochDays`
// source that isn't a date-time or a date in its lexical form, a
// `UriPublisher`/`UriPackage`/`UriName` ref that isn't `publisher/package/name`,
// a part given to `concat` that is a URI segment with no value, a
// `NormalizeKind` named by text that isn't one of the four);
// predicates fail CLOSED (`Equals` cross-kind, the ordering comparisons on
// non-numbers, and `StartsWith` on any operand but a string yield `0`).
// `UriPublisher`, `UriPackage` and `UriName` of anything but a ref fold to
// absence, the empty list: the spec's "undefined" for a source with no URI.
//
// LAMBDA BINDING: Filter/ListMap/ForEach bind their `loopVar` per element;
// within their bodies — and only there — a `tx.VarRef` naming a
// lexically-enclosing loopVar is resolved by the kernel (innermost binder
// wins). The `evaluate` handed back to `resolve` carries the frames in force at
// the leaf, so a caller subtree keeps the lexical scope it was written in
// (runtime#25).
//
// MATCHES: the pinned RE2-compatible XSD-regex subset, which this port compiles
// itself, by the same steps as every other, so a pattern means the same in
// each. The README's Matches section says what it holds.
//
// Node representation is `[String: Any]` — the same dictionary node contract
// the codec port uses, so a node decoded with `JSONSerialization` feeds
// straight in.

import Crypto
import Foundation

/// The frozen expression-runtime version (determinism contract). Not hashed.
public let expressionRuntimeVersion = "2"

public struct ExpressionError: Error, CustomStringConvertible {
    public let message: String
    public init(_ message: String) { self.message = message }
    public var description: String { message }
}

private let tx = "kanonak.org/transformations"
private let math = "kanonak.org/math"

// The operators the fold dispatches by name, beside its dispatch functions.
private let notType = "\(tx)/Not"
private let isAtLeastType = "\(tx)/IsAtLeast"
private let dominatesType = "\(tx)/Dominates"
private let containsType = "\(tx)/Contains"
private let isSetType = "\(tx)/IsSet"
private let listItemAtType = "\(tx)/ListItemAt"
private let matchesType = "\(tx)/Matches"
private let nameBasedUuidType = "\(tx)/NameBasedUuid"
private let epochMillisecondsType = "\(tx)/EpochMilliseconds"
private let epochDaysType = "\(tx)/EpochDays"
private let uriPublisherType = "\(tx)/UriPublisher"
private let uriPackageType = "\(tx)/UriPackage"
private let uriNameType = "\(tx)/UriName"
private let startsWithType = "\(tx)/StartsWith"

// The literal classes the kernel answers itself (see `literalValue`).
private let integerLiteralType = "\(tx)/IntegerLiteral"
private let decimalLiteralType = "\(tx)/DecimalLiteral"
private let booleanLiteralType = "\(tx)/BooleanLiteral"
private let stringLiteralType = "\(tx)/StringLiteral"
private let uriLiteralType = "\(tx)/UriLiteral"

/// A node in the expression tree: `type` is the operator/literal/leaf canonical
/// URI; operand keys are the frozen `tx` operand property local names.
public typealias ExprNode = [String: Any]

/// The v2 value domain. Booleans are `1`/`0` numbers; absence is the empty list.
public indirect enum EvalValue: Equatable {
    case num(Double)
    case str(String)
    case ref(String)
    case list([EvalValue])

    /// Texts and references are equal where their characters are the same, as every other port has it.
    public static func == (a: EvalValue, b: EvalValue) -> Bool {
        switch (a, b) {
        case let (.list(x), .list(y)): return x == y
        default: return valuesEqual(a, b)
        }
    }

    var kind: String {
        switch self {
        case .num: return "number"
        case .str: return "string"
        case .ref: return "ref"
        case .list: return "list"
        }
    }
}

/// Recurse back into the kernel — handed to `resolve` so a domain leaf holding
/// sub-expressions can evaluate them (WITH the lambda frames in force at the leaf).
public typealias Evaluator<C> = (ExprNode, C) throws -> EvalValue

/// Resolve any node the kernel does not recognise as an operator or literal — a
/// binding (`tx.VarRef`), a host graph read (a property-read leaf returning a
/// list), or a domain leaf — to a value.
public typealias Resolve<C> = (ExprNode, C, Evaluator<C>) throws -> EvalValue

/// Resolve an identity leaf inside an ordered comparison.
public typealias ResolveRef<C> = (ExprNode, C) throws -> String

/// The transitive closures ordered comparisons consult.
public typealias ClosureTable = [String: [String: [String]]]

/// Optional evaluation context for the ordered comparisons.
public struct EvalOptions<C> {
    public let closures: ClosureTable?
    public let resolveRef: ResolveRef<C>?
    public init(closures: ClosureTable? = nil, resolveRef: ResolveRef<C>? = nil) {
        self.closures = closures
        self.resolveRef = resolveRef
    }
}

/// One node of an evaluation trace — the verdict tree `explain` returns.
/// Short-circuited operands are ABSENT from `children`; an iterating operator's
/// children are its source trace followed by one body trace per visited
/// element. A runtime return shape, not an ontology class.
public struct TraceNode {
    public let type: String
    public let value: EvalValue
    public let children: [TraceNode]
    public let leftRef: String?
    public let rightRef: String?
    init(_ type: String, _ value: EvalValue, _ children: [TraceNode] = [],
         leftRef: String? = nil, rightRef: String? = nil) {
        self.type = type
        self.value = value
        self.children = children
        self.leftRef = leftRef
        self.rightRef = rightRef
    }
}

// MARK: - Dispatch

private enum Arity {
    case unary(String)
    case binary(String, String)
    case nary(String)
    case ternary(String, String, String)
}

private func operatorArity(_ typ: String) -> Arity? {
    switch typ {
    case "\(tx)/Add", "\(tx)/Subtract", "\(tx)/Multiply", "\(tx)/Divide",
         "\(math)/Power", "\(math)/Modulo", "\(math)/Minimum", "\(math)/Maximum":
        return .binary("arithLeft", "arithRight")
    case "\(tx)/Abs", "\(tx)/Negate", "\(math)/Exp", "\(math)/Ln", "\(math)/Log10",
         "\(math)/Sqrt", "\(math)/Floor", "\(math)/Ceil", "\(math)/Round", "\(math)/Sign":
        return .unary("value")
    case "\(tx)/Equals", "\(tx)/GreaterThan", "\(tx)/LessThan",
         "\(tx)/GreaterThanOrEqual", "\(tx)/LessThanOrEqual", startsWithType:
        return .binary("compareLeft", "compareRight")
    case "\(tx)/And", "\(tx)/Or":
        return .nary("operands")
    case "\(math)/Clip":
        return .ternary("clipValue", "clipLower", "clipUpper")
    default:
        return nil
    }
}

private func iteratorBody(_ typ: String) -> String? {
    switch typ {
    case "\(tx)/ForEach": return "emit"
    case "\(tx)/ListMap": return "mapBody"
    case "\(tx)/Filter": return "predicate"
    default: return nil
    }
}

private func isListFold(_ typ: String) -> Bool {
    switch typ {
    case "\(tx)/Count", "\(tx)/Sum", "\(tx)/Min", "\(tx)/Max",
         "\(tx)/Average", "\(tx)/Median", "\(tx)/Join", "\(tx)/Reverse":
        return true
    default:
        return false
    }
}

// MARK: - Primitives

private func flooredMod(_ a: Double, _ b: Double) throws -> Double {
    guard b != 0 else { throw ExpressionError("Modulo by zero") }
    return a - b * (a / b).rounded(.down)
}

/// Round half away from zero: Round(-2.5) = -3, Round(2.5) = 3.
private func roundHalfAway(_ a: Double) -> Double {
    a.rounded(.toNearestOrAwayFromZero)
}

private func truthy(_ n: Double) -> Bool { n != 0 }
private func boolNum(_ b: Bool) -> Double { b ? 1 : 0 }

/// A BooleanLiteral's value, read as xsd:boolean reads it: the booleans, or the lexical forms true, false, 1 and 0.
/// Anything else is refused, since it was once read as false without a word (kanonak-protocol/runtime#103).
private func booleanLiteralValue(_ b: Any?) throws -> Bool {
    guard let b else { throw ExpressionError("BooleanLiteral is missing booleanLiteral") }
    if let flag = jsonBoolean(b) { return flag }
    if let s = b as? String {
        if s == "true" || s == "1" { return true }
        if s == "false" || s == "0" { return false }
    }
    let held = (b as? String).map { "\"\($0)\"" } ?? (b is NSNull ? "null" : String(describing: b))
    throw ExpressionError(
        "BooleanLiteral's booleanLiteral must be an xsd:boolean (true, false, \"1\" or \"0\"), got \(held)")
}

/// A JSON boolean, never a number: JSONSerialization hands both over as NSNumber, so `as? Bool` would read 1 as true,
/// and only a boolean's NSNumber has the type "c".
private func jsonBoolean(_ v: Any) -> Bool? {
    if let n = v as? NSNumber { return String(cString: n.objCType) == "c" ? n.boolValue : nil }
    return v as? Bool
}

private func requireDomain(_ ok: Bool, _ msg: String) throws {
    if !ok { throw ExpressionError(msg) }
}

private func requireNum(_ v: EvalValue, _ op: String) throws -> Double {
    guard case let .num(n) = v else {
        throw ExpressionError("\(op) requires a numeric operand, got \(v.kind)")
    }
    return n
}

/// The lesser number, NaN where either is, and -0 below 0, whatever their order.
private func least(_ a: Double, _ b: Double) -> Double {
    if a.isNaN || b.isNaN { return .nan }
    if a == 0, b == 0 { return a.sign == .minus ? a : b }
    return Swift.min(a, b)
}

private func greatest(_ a: Double, _ b: Double) -> Double { -least(-a, -b) }

/// Whether two texts are the same characters. Swift's own `==` calls an accented letter equal to the letter and its
/// accent written apart, which no other language does.
private func isSameText(_ a: String, _ b: String) -> Bool { a.utf8.elementsEqual(b.utf8) }

private func unaryPrim(_ typ: String, _ x: Double) throws -> Double {
    switch typ {
    case "\(tx)/Abs": return abs(x)
    case "\(tx)/Negate": return -x
    case "\(math)/Exp": return Foundation.exp(x)
    case "\(math)/Ln":
        try requireDomain(x > 0, "Ln of a non-positive number")
        return Foundation.log(x)
    case "\(math)/Log10":
        try requireDomain(x > 0, "Log10 of a non-positive number")
        return Foundation.log10(x)
    case "\(math)/Sqrt":
        try requireDomain(x >= 0, "Sqrt of a negative number")
        return Foundation.sqrt(x)
    case "\(math)/Floor": return x.rounded(.down)
    case "\(math)/Ceil": return x.rounded(.up)
    case "\(math)/Round": return roundHalfAway(x)
    case "\(math)/Sign": return x > 0 ? 1 : (x < 0 ? -1 : x + 0) // 0 for a -0, and NaN for NaN
    default: throw ExpressionError("No unary primitive for \(typ)")
    }
}

private func binaryArith(_ typ: String, _ a: Double, _ b: Double) throws -> Double {
    switch typ {
    case "\(tx)/Add": return a + b
    case "\(tx)/Subtract": return a - b
    case "\(tx)/Multiply": return a * b
    case "\(tx)/Divide":
        try requireDomain(b != 0, "Divide by zero")
        return a / b
    case "\(math)/Power": return Foundation.pow(a, b)
    case "\(math)/Modulo": return try flooredMod(a, b)
    case "\(math)/Minimum": return least(a, b)
    case "\(math)/Maximum": return greatest(a, b)
    default: throw ExpressionError("No arithmetic primitive for \(typ)")
    }
}

private func isOrderComparison(_ typ: String) -> Bool {
    typ == "\(tx)/GreaterThan" || typ == "\(tx)/LessThan"
        || typ == "\(tx)/GreaterThanOrEqual" || typ == "\(tx)/LessThanOrEqual"
}

private func binaryOrder(_ typ: String, _ a: Double, _ b: Double) -> Double {
    switch typ {
    case "\(tx)/GreaterThan": return boolNum(a > b)
    case "\(tx)/LessThan": return boolNum(a < b)
    case "\(tx)/GreaterThanOrEqual": return boolNum(a >= b)
    default: return boolNum(a <= b)
    }
}

/// Polymorphic tx.Equals: scalars by value, refs by URI identity, lists never
/// equal, cross-kind false. Never errors.
private func valuesEqual(_ a: EvalValue, _ b: EvalValue) -> Bool {
    switch (a, b) {
    case let (.num(x), .num(y)): return x == y
    case let (.str(x), .str(y)): return isSameText(x, y)
    case let (.ref(x), .ref(y)): return isSameText(x, y)
    default: return false
    }
}

private func nodeType(_ node: ExprNode) throws -> String {
    guard let t = node["type"] as? String else {
        throw ExpressionError("Expression node has no 'type'")
    }
    return t
}

private func operand(_ node: ExprNode, _ typ: String, _ key: String) throws -> ExprNode {
    guard let v = node[key] as? ExprNode else {
        throw ExpressionError("\(typ) is missing operand '\(key)'")
    }
    return v
}

private func toNumber(_ v: Any?) throws -> Double {
    if let v, type(of: v) == Bool.self { throw ExpressionError("a numeric literal must be a finite number or its text, got \(v)") }
    if let n = v as? Double { return n }
    if let n = v as? Int { return Double(n) }
    if let n = v as? NSNumber { return n.doubleValue }
    if let s = v as? String, let n = numeral(s) { return n }
    throw ExpressionError("a numeric literal must be a finite number or its text, got \(String(describing: v))")
}

/// A numeral's value. What Swift's own reader takes beyond a numeral's characters, such as `0x1p3` or `inf`, differs from
/// the other languages'.
private func numeral(_ text: String) -> Double? {
    let characters = Set("0123456789+-.eE".utf8)
    guard text.utf8.allSatisfy(characters.contains) else { return nil }
    return Double(text).flatMap { $0.isFinite ? $0 : nil }
}

/// A literal node's value, or nil when not a literal.
private func literalValue(_ node: ExprNode, _ typ: String) throws -> EvalValue? {
    switch typ {
    case integerLiteralType: return .num(try toNumber(node["integerLiteral"]))
    case decimalLiteralType: return .num(try toNumber(node["decimalLiteral"]))
    case booleanLiteralType:
        return .num(boolNum(try booleanLiteralValue(node["booleanLiteral"])))
    case stringLiteralType:
        guard let s = node["stringLiteral"] as? String else {
            throw ExpressionError("StringLiteral is missing stringLiteral")
        }
        return .str(s)
    case uriLiteralType:
        guard let s = node["refTo"] as? String, !s.isEmpty else {
            throw ExpressionError("UriLiteral is missing refTo")
        }
        return .ref(s)
    default:
        return nil
    }
}

/// ECMAScript's Number::toString of a finite, non-zero double: the number notation RFC 8785 pins.
private func ecmaScriptDoubleToken(_ d: Double) -> String {
    // Swift's description is the shortest round-trip decimal; re-notate it
    // per ECMAScript rules (plain while -6 < n <= 21, else exponential).
    var s = "\(d)"
    var sign = ""
    if s.hasPrefix("-") { sign = "-"; s.removeFirst() }
    var mantissa = s, exp = 0
    if let e = s.firstIndex(where: { $0 == "e" || $0 == "E" }) {
        mantissa = String(s[..<e])
        exp = Int(s[s.index(after: e)...]) ?? 0
    }
    var intPart = mantissa, fracPart = ""
    if let dot = mantissa.firstIndex(of: ".") {
        intPart = String(mantissa[..<dot])
        fracPart = String(mantissa[mantissa.index(after: dot)...])
    }
    let combined = intPart + fracPart
    let lead = combined.prefix(while: { $0 == "0" }).count
    var digits = String(combined.dropFirst(lead))
    // n: the decimal exponent with value = 0.digits × 10^n.
    let n = intPart.count - lead + exp
    while digits.hasSuffix("0") { digits.removeLast() }
    let k = digits.count
    let body: String
    if k <= n && n <= 21 {
        body = digits + String(repeating: "0", count: n - k)
    } else if 0 < n && n <= 21 {
        let cut = digits.index(digits.startIndex, offsetBy: n)
        body = "\(digits[..<cut]).\(digits[cut...])"
    } else if -6 < n && n <= 0 {
        body = "0." + String(repeating: "0", count: -n) + digits
    } else {
        let head = k == 1 ? digits : "\(digits.first!).\(digits.dropFirst())"
        let e = n - 1
        body = "\(head)e\(e >= 0 ? "+" : "-")\(abs(e))"
    }
    return sign + body
}

/// ECMAScript's number-to-string.
private func formatNumber(_ n: Double) -> String {
    if n == 0 { return "0" }
    if n.isNaN { return "NaN" }
    if n.isInfinite { return n > 0 ? "Infinity" : "-Infinity" }
    return ecmaScriptDoubleToken(n)
}

private func joinElement(_ v: EvalValue) throws -> String {
    switch v {
    case let .str(s): return s
    case let .num(n): return formatNumber(n)
    case let .ref(r):
        if let i = r.lastIndex(of: "/") {
            return String(r[r.index(after: i)...])
        }
        return r
    case .list:
        throw ExpressionError("Join cannot stringify a nested list")
    }
}

private func isSetValue(_ v: EvalValue) -> Bool {
    switch v {
    case let .str(s): return !s.isEmpty
    case let .list(l): return !l.isEmpty
    default: return true
    }
}

private func listFold(_ typ: String, _ items: [EvalValue], _ node: ExprNode) throws -> EvalValue {
    switch typ {
    case "\(tx)/Count":
        return .num(Double(items.count))
    case "\(tx)/Sum":
        var total = 0.0
        for el in items { total += try requireNum(el, "Sum") }
        return .num(total)
    case "\(tx)/Min", "\(tx)/Max":
        let name = typ.hasSuffix("Min") ? "Min" : "Max"
        guard !items.isEmpty else {
            throw ExpressionError("\(name) on an empty list is undefined; guard with IsSet")
        }
        var best = try requireNum(items[0], name)
        for el in items.dropFirst() {
            let n = try requireNum(el, name)
            if (name == "Min" && n < best) || (name == "Max" && n > best) { best = n }
        }
        return .num(best)
    case "\(tx)/Average":
        guard !items.isEmpty else {
            throw ExpressionError("Average on an empty list is undefined; guard with IsSet")
        }
        var total = 0.0
        for el in items { total += try requireNum(el, "Average") }
        return .num(total / Double(items.count))
    case "\(tx)/Median":
        guard !items.isEmpty else {
            throw ExpressionError("Median on an empty list is undefined; guard with IsSet")
        }
        let nums = try items.map { try requireNum($0, "Median") }.sorted()
        if nums.contains(where: \.isNaN) { return .num(.nan) }
        let middle = nums.count / 2
        // Adding 0 makes a -0 0, since where a sort puts one beside a 0 is each language's own.
        return .num(nums.count % 2 == 1 ? nums[middle] + 0 : (nums[middle - 1] + nums[middle]) / 2)
    case "\(tx)/Join":
        let sep = node["separator"] as? String ?? ""
        var parts: [String] = []
        parts.reserveCapacity(items.count)
        for el in items { parts.append(try joinElement(el)) }
        return .str(parts.joined(separator: sep))
    case "\(tx)/Reverse":
        return .list(items.reversed())
    default:
        throw ExpressionError("No list fold for \(typ)")
    }
}

private func kindPredicate(_ typ: String, _ v: EvalValue) -> Double? {
    switch typ {
    case "\(tx)/IsString": if case .str = v { return 1 } else { return 0 }
    case "\(tx)/IsNumber": if case .num = v { return 1 } else { return 0 }
    case "\(tx)/IsReference": if case .ref = v { return 1 } else { return 0 }
    case "\(tx)/IsList": if case .list = v { return 1 } else { return 0 }
    default: return nil
    }
}

// MARK: - Matches: the pinned RE2-compatible XSD-regex subset

/// Validate a `Matches` pattern against the pinned subset, by compiling it as
/// `matches` and the `tx.Matches` fold do, so the three never disagree. Every
/// port accepts the same patterns and reads each the same way; the README's
/// Matches section says which. A pattern outside it throws an
/// `ExpressionError`, the same discipline as Round/Modulo; WIDENING the subset
/// later (an error becoming a defined result) is additive within v2.
///
/// `.` and quantifiers count Unicode CODE POINTS, so an astral-plane character
/// is ONE `.`. A pattern has at most 10,000 steps once its counts are written
/// out, and a test takes time in proportion to its text's length times the
/// pattern's steps.
public func validateMatchesPattern(_ pattern: String) throws {
    _ = try compileMatches(pattern)
}

private func matchesPattern(_ input: String, _ pattern: String) throws -> Bool {
    try compileMatches(pattern)(input)
}

/// Compile a `Matches` pattern once, for testing many inputs against it: the
/// returned test gives exactly what `matches(input, pattern)` gives. Compiling
/// refuses exactly what `matches` refuses, with the same `ExpressionError`, so a
/// pattern outside the pinned subset throws here, never later at a test. What
/// a test was given before never changes what it gives, and threads may share it.
public func compileMatches(_ pattern: String) throws -> (String) -> Bool {
    try compilePattern(pattern) { what in
        ExpressionError("Matches pattern is outside the pinned regex subset (\(what)): \(pattern)")
    }
}

/// Test `input` against `pattern` exactly as `tx.Matches` evaluates it: the
/// pinned RE2-compatible XSD-regex subset under fn:matches semantics —
/// UNANCHORED, counting code points, with a whole-pattern flag prefix. A
/// pattern outside the subset throws `ExpressionError`, never a silent false.
///
/// For a host engine that evaluates `Matches` over its own value domain: it
/// calls this rather than re-implement the dialect, and pre-flights an authored
/// pattern with `validateMatchesPattern`, which applies the same rules. A host
/// testing one pattern many times compiles it once with `compileMatches`.
public func matches(_ input: String, _ pattern: String) throws -> Bool {
    try matchesPattern(input, pattern)
}

// MARK: - StartsWith: a prefix test of one string by another

/// True when `input` begins with `prefix`, code point by code point, with no
/// case folding and no Unicode normalization, exactly as `tx.StartsWith`
/// evaluates two strings.
///
/// For a host engine that evaluates `StartsWith` over its own value domain: it
/// calls this rather than compare the strings itself.
public func startsWith(_ input: String, _ prefix: String) -> Bool {
    // Scalars, never `hasPrefix`, which compares grapheme clusters under canonical equivalence.
    input.unicodeScalars.starts(with: prefix.unicodeScalars)
}

/// `StartsWith` over the value domain: a predicate, so any operand but a string fails closed.
private func startsWithValue(_ a: EvalValue, _ b: EvalValue) -> Bool {
    guard case let .str(input) = a, case let .str(prefix) = b else { return false }
    return startsWith(input, prefix)
}

// MARK: - NameBasedUuid: the RFC 9562 version 5 UUID of a name under a namespace

/// The text forms `tx.UuidFormat` names: `canonical-uuid` and `hex-uuid`.
public enum UuidFormat {
    case canonical
    case hex
}

private let uuidFormats: [String: UuidFormat] = [
    "\(tx)/canonical-uuid": .canonical,
    "\(tx)/hex-uuid": .hex,
]

// Bytes, never Character.hexDigitValue, which also reads fullwidth digits.
private func asciiHexValue(_ c: UInt8) -> UInt8? {
    switch c {
    case UInt8(ascii: "0")...UInt8(ascii: "9"): return c - UInt8(ascii: "0")
    case UInt8(ascii: "a")...UInt8(ascii: "f"): return c - UInt8(ascii: "a") + 10
    case UInt8(ascii: "A")...UInt8(ascii: "F"): return c - UInt8(ascii: "A") + 10
    default: return nil
    }
}

/// The 16 bytes of a UUID in canonical text (`8-4-4-4-12` ASCII hex digits, in
/// either case), or nil for any other text: braced, `urn:uuid:` and hyphenless
/// forms included.
private func canonicalUuidBytes(_ text: String) -> [UInt8]? {
    let chars = Array(text.utf8)
    guard chars.count == 36 else { return nil }
    var out = [UInt8](repeating: 0, count: 16)
    var nibble = 0
    for (i, c) in chars.enumerated() {
        if i == 8 || i == 13 || i == 18 || i == 23 {
            guard c == UInt8(ascii: "-") else { return nil }
            continue
        }
        guard let digit = asciiHexValue(c) else { return nil }
        out[nibble / 2] |= nibble % 2 == 0 ? digit << 4 : digit
        nibble += 1
    }
    return out
}

/// The RFC 9562 version 5 UUID of `name` under `namespace`: SHA-1 over the
/// namespace's 16 bytes and the name's UTF-8 bytes, with the version and variant
/// bits set (section 5.5), as lower-case text in `format`. The namespace is a
/// UUID in canonical text, in either case; anything else throws
/// `ExpressionError`.
///
/// For a host engine that evaluates `NameBasedUuid` over its own value domain:
/// it calls this rather than hash a name itself.
public func nameBasedUuid(_ namespace: String, _ name: String, format: UuidFormat = .canonical) throws -> String {
    guard let namespaceBytes = canonicalUuidBytes(namespace) else {
        throw ExpressionError("NameBasedUuid requires uuidNamespace to be a UUID in canonical text, got \"\(namespace)\"")
    }
    var input = Data(namespaceBytes)
    input.append(contentsOf: Array(name.utf8))
    var uuid = Array(Insecure.SHA1.hash(data: input).prefix(16))
    uuid[6] = (uuid[6] & 0x0f) | 0x50
    uuid[8] = (uuid[8] & 0x3f) | 0x80
    let hex = uuid.map { String(format: "%02x", $0) }
    switch format {
    case .hex:
        return hex.joined()
    case .canonical:
        return [hex[0..<4], hex[4..<6], hex[6..<8], hex[8..<10], hex[10..<16]]
            .map { $0.joined() }
            .joined(separator: "-")
    }
}

/// The form a `NameBasedUuid` node's `uuidFormat` names: canonical where it's absent.
private func uuidFormatOf(_ node: ExprNode) throws -> UuidFormat {
    guard let named = node["uuidFormat"] else { return .canonical }
    guard let s = named as? String, let format = uuidFormats[s] else {
        throw ExpressionError("NameBasedUuid uuidFormat must be \(tx)/canonical-uuid or \(tx)/hex-uuid, got \(named)")
    }
    return format
}

private func foldNameBasedUuid(_ node: ExprNode, _ namespace: EvalValue, _ name: EvalValue) throws -> EvalValue {
    guard case let .str(ns) = namespace else {
        throw ExpressionError("NameBasedUuid requires a string uuidNamespace, got \(namespace.kind)")
    }
    guard case let .str(n) = name else {
        throw ExpressionError("NameBasedUuid requires a string uuidName, got \(name.kind)")
    }
    return .str(try nameBasedUuid(ns, n, format: try uuidFormatOf(node)))
}

// MARK: - EpochMilliseconds and EpochDays: a date-time or a date read as a whole count since 1970-01-01

// XSD 1.1 Part 2's own expressions for the lexical forms (3.3.7, 3.3.9), with the fields captured.
// `\A` and `\z`, never `^` and `$`: ICU's `$` also matches before a final line terminator.
private let xsdDateTime = try! NSRegularExpression(
    pattern: #"\A(-?)([1-9][0-9]{3,}|0[0-9]{3})-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])T(?:([01][0-9]|2[0-3]):([0-5][0-9]):([0-5][0-9])(?:\.([0-9]+))?|24:00:00(?:\.0+)?)(Z|[+-](?:(?:0[0-9]|1[0-3]):[0-5][0-9]|14:00))?\z"#
)
private let xsdDate = try! NSRegularExpression(
    pattern: #"\A(-?)([1-9][0-9]{3,}|0[0-9]{3})-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])(Z|[+-](?:(?:0[0-9]|1[0-3]):[0-5][0-9]|14:00))?\z"#
)

/// The largest count every port's number holds exactly, with every whole value below it.
private let maxExactCount: Int64 = (Int64(1) << 53) - 1
// A year of more digits names a count past maxExactCount, so it's refused before any arithmetic, which keeps
// every port's 64-bit integers from overflowing.
private let maxYearDigits = 15
private let millisecondsPerDay: Int64 = 86_400_000
// No instant whose count is within maxExactCount, at any zone, is more days from 1970, and a year of up to
// maxYearDigits has days enough to overflow 64 bits once read in milliseconds, which traps.
private let maxMillisecondDays: Int64 = 104_249_992

/// The ASCII bytes each capture group of `form` matched in `text`, nil for a group that matched nothing, as
/// an absent sign, hour, fraction or zone does, or nil when `text` isn't in the form. Only ASCII is in a form,
/// so a UTF-16 offset into a match is a byte offset.
private func xsdFields(_ form: NSRegularExpression, _ text: String) -> [[UInt8]?]? {
    guard let match = form.firstMatch(in: text, options: [], range: NSRange(text.startIndex..., in: text)) else {
        return nil
    }
    let bytes = Array(text.utf8)
    // By its length, never its location: Darwin marks a group that took no part NSNotFound, and CF -1.
    return (0..<match.numberOfRanges).map { i -> [UInt8]? in
        let range = match.range(at: i)
        return range.length == 0 ? nil : Array(bytes[range.location..<(range.location + range.length)])
    }
}

/// The whole number a run of ASCII digits names, once the lexical form has matched only ASCII digits.
private func asciiInt<Digits: Sequence>(_ digits: Digits) -> Int64 where Digits.Element == UInt8 {
    digits.reduce(Int64(0)) { $0 * 10 + Int64($1 - UInt8(ascii: "0")) }
}

/// The instant an `xsd:dateTime` names, as the whole milliseconds since
/// 1970-01-01T00:00:00Z, exactly as `tx.EpochMilliseconds` evaluates one. It
/// must carry a time zone; a fraction of a second finer than a millisecond is
/// floored; `24:00:00` is the next day's first instant. Anything outside the
/// lexical form, a day its month lacks, or a count past 2^53 - 1 throws
/// `ExpressionError`.
///
/// For a host engine that evaluates `EpochMilliseconds` over its own value
/// domain: it calls this rather than parse a date-time itself.
public func epochMilliseconds(_ text: String) throws -> Double {
    let op = "EpochMilliseconds"
    guard let field = xsdFields(xsdDateTime, text) else {
        throw ExpressionError("\(op) requires an xsd:dateTime in its lexical form, got \(text.debugDescription)")
    }
    guard let zone = field[9] else {
        throw ExpressionError(
            "\(op) requires an xsd:dateTime with a time zone, since the instant of one without is indeterminate, got \(text.debugDescription)"
        )
    }
    let days = try civilDays(op, text, field[1] != nil, field[2]!, field[3]!, field[4]!)
    if days > maxMillisecondDays || days < -maxMillisecondDays { throw countOutOfRange(op, text) }
    let secondOfDay: Int64
    if let hour = field[5] {
        secondOfDay = asciiInt(hour) * 3_600 + asciiInt(field[6]!) * 60 + asciiInt(field[7]!)
    } else {
        secondOfDay = 86_400
    }
    let millisecond: Int64 = field[8].map { asciiInt(($0 + Array("000".utf8)).prefix(3)) } ?? 0
    let count = days * millisecondsPerDay + secondOfDay * 1_000 + millisecond - zoneMinutes(zone) * 60_000
    return try exactCount(op, text, count)
}

/// The calendar day an `xsd:date` names, as the whole days since 1970-01-01,
/// exactly as `tx.EpochDays` evaluates one. A time zone it carries is read and
/// ignored. Anything outside the lexical form, a day its month lacks, or a
/// count past 2^53 - 1 throws `ExpressionError`.
///
/// For a host engine that evaluates `EpochDays` over its own value domain: it
/// calls this rather than parse a date itself.
public func epochDays(_ text: String) throws -> Double {
    let op = "EpochDays"
    guard let field = xsdFields(xsdDate, text) else {
        throw ExpressionError("\(op) requires an xsd:date in its lexical form, got \(text.debugDescription)")
    }
    return try exactCount(op, text, try civilDays(op, text, field[1] != nil, field[2]!, field[3]!, field[4]!))
}

/// Days since 1970-01-01 of a proleptic Gregorian date, year 0 being 1 BCE, once its day is one its month has.
private func civilDays(
    _ op: String, _ text: String, _ negative: Bool, _ yearDigits: [UInt8], _ month: [UInt8], _ day: [UInt8]
) throws -> Int64 {
    if yearDigits.count > maxYearDigits { throw countOutOfRange(op, text) }
    let year = negative ? -asciiInt(yearDigits) : asciiInt(yearDigits)
    let m = asciiInt(month)
    let d = asciiInt(day)
    if d > daysInMonth(year, m) {
        throw ExpressionError("\(op) requires a day its month has, got \(text.debugDescription)")
    }
    // Howard Hinnant's days_from_civil: a year counted from March, in 400-year eras of 146097 days.
    // Swift's `/` truncates toward zero, so a negative year steps down 399 to floor its era.
    let y = m <= 2 ? year - 1 : year
    let era = (y >= 0 ? y : y - 399) / 400
    let yearOfEra = y - era * 400
    let dayOfYear = (153 * ((m + 9) % 12) + 2) / 5 + d - 1
    let dayOfEra = yearOfEra * 365 + yearOfEra / 4 - yearOfEra / 100 + dayOfYear
    return era * 146_097 + dayOfEra - 719_468
}

private func daysInMonth(_ year: Int64, _ month: Int64) -> Int64 {
    switch month {
    case 2: return year % 4 == 0 && (year % 100 != 0 || year % 400 == 0) ? 29 : 28
    case 4, 6, 9, 11: return 30
    default: return 31
    }
}

/// A time zone's offset from UTC in minutes: the local time is UTC plus it.
private func zoneMinutes(_ zone: [UInt8]) -> Int64 {
    if zone == Array("Z".utf8) { return 0 }
    let minutes = asciiInt(zone[1..<3]) * 60 + asciiInt(zone[4..<6])
    return zone[0] == UInt8(ascii: "-") ? -minutes : minutes
}

private func exactCount(_ op: String, _ text: String, _ count: Int64) throws -> Double {
    if count > maxExactCount || count < -maxExactCount { throw countOutOfRange(op, text) }
    return Double(count)
}

private func countOutOfRange(_ op: String, _ text: String) -> ExpressionError {
    ExpressionError(
        "\(op) counts \(text.debugDescription) past 2^53 - 1 from 1970, beyond which a number no longer holds every whole value"
    )
}

private func foldEpochCount(_ typ: String, _ source: EvalValue) throws -> EvalValue {
    let op = typ == epochMillisecondsType ? "EpochMilliseconds" : "EpochDays"
    guard case let .str(text) = source else {
        throw ExpressionError("\(op) requires a string temporalSource, got \(source.kind)")
    }
    if typ == epochMillisecondsType { return .num(try epochMilliseconds(text)) }
    return .num(try epochDays(text))
}

// MARK: - UriPublisher, UriPackage and UriName: a reference's three segments (1.5.0)

// UriVersion is left to a host engine: a kernel ref is versionless, so it could
// only ever answer the empty string, and an expression using it would look
// checked and pass every value.

/// The operand each reads its source from, as `transformations` names it.
private func uriSegmentOperand(_ typ: String) -> String? {
    switch typ {
    case uriPublisherType: return "uriPublisherOf"
    case uriPackageType: return "uriPackageOf"
    case uriNameType: return "uriNameOf"
    default: return nil
    }
}

/// A reference's three segments.
public struct UriSegments: Equatable {
    public let publisher: String
    public let package: String
    public let name: String
}

/// A reference's publisher, package and local name, exactly as
/// `tx.UriPublisher`, `tx.UriPackage` and `tx.UriName` read a ref: its
/// canonical versionless URI split at its two `/`. A URI that isn't
/// `publisher/package/name`, with three non-empty segments and no version on
/// its package, throws `ExpressionError`.
///
/// For a host engine that evaluates the three over its own value domain: it
/// calls this rather than split a URI itself.
public func uriSegments(_ uri: String) throws -> UriSegments {
    try segmentsOf("uriSegments", uri)
}

private func segmentsOf(_ op: String, _ uri: String) throws -> UriSegments {
    // Scalars, never Characters: a `/` followed by a combining mark is one grapheme cluster, not a `/`.
    let segments = uri.unicodeScalars.split(separator: "/", omittingEmptySubsequences: false)
    guard segments.count == 3, segments.allSatisfy({ !$0.isEmpty }), !segments[1].contains("@") else {
        throw ExpressionError(
            "\(op) requires a reference of the form publisher/package/name, with no version, got \(uri.debugDescription)"
        )
    }
    let segment = { (i: Int) in String(Substring(segments[i])) }
    return UriSegments(publisher: segment(0), package: segment(1), name: segment(2))
}

private func foldUriSegment(_ typ: String, _ source: EvalValue) throws -> EvalValue {
    guard case let .ref(uri) = source else { return .list([]) }
    switch typ {
    case uriPublisherType: return .str(try segmentsOf("UriPublisher", uri).publisher)
    case uriPackageType: return .str(try segmentsOf("UriPackage", uri).package)
    default: return .str(try segmentsOf("UriName", uri).name)
    }
}

// MARK: - Concat (1.6.0), for a host engine

// The kernel leaves `Concat` to the host, whose binding evaluates each part and
// hands the values here.

/// One part of a `Concat`, as a host evaluated it: the part's node type, and its value.
public struct ConcatPart: Equatable {
    public let type: String
    public let value: EvalValue
    public init(type: String, value: EvalValue) {
        self.type = type
        self.value = value
    }
}

/// `Concat`'s parts' values, in order, as one list. A list part adds its
/// elements, one level, and any other value adds itself. A URI segment of a
/// source that isn't a ref has no value, and a part with no value throws
/// `ExpressionError`; every other empty list adds nothing, as a `When` with no
/// `elseBuild` does by design.
public func concat(_ parts: [ConcatPart]) throws -> [EvalValue] {
    var out: [EvalValue] = []
    for (index, part) in parts.enumerated() {
        guard case let .list(items) = part.value else {
            out.append(part.value)
            continue
        }
        if items.isEmpty && uriSegmentOperand(part.type) != nil {
            throw ExpressionError(
                "Concat: part \(index) (\(part.type)) has no value: its source isn't a reference. "
                    + "A part that may be absent must say so: wrap it in a When, or give it a Fallback."
            )
        }
        out.append(contentsOf: items)
    }
    return out
}

// MARK: - Normalize (1.9.0), for a host engine

// The kernel leaves `Normalize` to the host, whose binding evaluates its source
// and hands the text here.

/// The four kinds `tx.NormalizeKind` names: `trim-end`, `to-upper`, `to-lower`
/// and `first-char`.
public enum NormalizeKind {
    case trimEnd
    case toUpper
    case toLower
    case firstChar

    /// A kind by its local name; any other name throws `ExpressionError`.
    public init(named name: String) throws {
        guard let kind = normalizeKinds[name] else {
            throw ExpressionError(
                "Normalize: unknown kind \"\(name)\", which is one of trim-end, to-upper, to-lower or first-char"
            )
        }
        self = kind
    }
}

private let normalizeKinds: [String: NormalizeKind] = [
    "trim-end": .trimEnd,
    "to-upper": .toUpper,
    "to-lower": .toLower,
    "first-char": .firstChar,
]

/// The code points with Unicode's `White_Space` property. Never a language's
/// own trim, since each strips its own set: JavaScript's `\s` holds U+FEFF,
/// which isn't `White_Space`.
private let whiteSpace: Set<UInt32> = [
    0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x20, 0x85, 0xa0, 0x1680,
    0x2000, 0x2001, 0x2002, 0x2003, 0x2004, 0x2005, 0x2006, 0x2007, 0x2008, 0x2009, 0x200a,
    0x2028, 0x2029, 0x202f, 0x205f, 0x3000,
]

private let capitalSigma: Unicode.Scalar = "\u{03A3}"
private let finalSigma: Unicode.Scalar = "\u{03C2}"

/// `Normalize`'s value for `text`, as every port gives it:
/// - `trimEnd` strips trailing code points with Unicode's `White_Space` property;
/// - `toUpper` and `toLower` are Unicode's full default case mappings, with no
///   locale, `toLower` with `Final_Sigma`, so `ß` uppercases to `SS` and a
///   word-final `Σ` lowercases to `ς`;
/// - `firstChar` is the first code point, or the empty text.
///
/// A Swift string is always well-formed Unicode, and a kind that isn't one of
/// the four is refused where it is named, so nothing here throws. For a host
/// engine that evaluates `Normalize` over its own value domain: it calls this
/// rather than a language's own string functions, which each read a
/// character, a case and whitespace their own way.
public func normalize(_ text: String, _ kind: NormalizeKind) -> String {
    switch kind {
    case .trimEnd:
        let scalars = text.unicodeScalars
        var end = scalars.endIndex
        while end > scalars.startIndex {
            let before = scalars.index(before: end)
            guard whiteSpace.contains(scalars[before].value) else { break }
            end = before
        }
        return String(scalars[..<end])
    // Swift's own uppercase mapping is Unicode's full default with no locale.
    case .toUpper:
        return text.uppercased()
    case .toLower:
        return lowercasedWithFinalSigma(text)
    case .firstChar:
        return text.unicodeScalars.first.map { String($0) } ?? ""
    }
}

// Swift's `lowercased()` gives `σ` for every `Σ`, so `Final_Sigma` is applied
// here, per scalar.
private func lowercasedWithFinalSigma(_ text: String) -> String {
    let scalars = Array(text.unicodeScalars)
    var out = String.UnicodeScalarView()
    for (i, scalar) in scalars.enumerated() {
        if scalar == capitalSigma && isWordFinal(scalars, i) {
            out.append(finalSigma)
        } else {
            // One at a time: appending a collection copies all of `out`, so a long text's time would grow with its square.
            for mapped in scalar.properties.lowercaseMapping.unicodeScalars { out.append(mapped) }
        }
    }
    return String(out)
}

/// `Final_Sigma` (Unicode section 3.13, Table 3-17): a cased code point comes
/// before `i` and none after it, skipping case-ignorable ones either way.
private func isWordFinal(_ scalars: [Unicode.Scalar], _ i: Int) -> Bool {
    casedPastIgnorables(scalars[..<i].reversed()) && !casedPastIgnorables(scalars[(i + 1)...])
}

private func casedPastIgnorables<S: Sequence>(_ scalars: S) -> Bool where S.Element == Unicode.Scalar {
    for scalar in scalars where !scalar.properties.isCaseIgnorable {
        return scalar.properties.isCased
    }
    return false
}

// MARK: - Ordered comparisons (unchanged from v1)

private func identityOf<C>(
    _ comparison: ExprNode, _ comparisonType: String, _ key: String, _ ctx: C, _ options: EvalOptions<C>?,
    _ frames: Frames
) throws -> String {
    let node = try operand(comparison, comparisonType, key)
    let typ = try nodeType(node)
    if typ == uriLiteralType {
        guard let s = node["refTo"] as? String, !s.isEmpty else {
            throw ExpressionError("UriLiteral is missing refTo")
        }
        return s
    }
    if typ == "\(tx)/VarRef", let name = node["varName"] as? String, let bound = boundValue(frames, name) {
        guard case .ref(let member) = bound, !member.isEmpty else {
            throw ExpressionError("\(comparisonType) operand '\(key)' is the loop variable '\(name)', whose value is no reference")
        }
        return member
    }
    guard let resolveRef = options?.resolveRef else {
        throw ExpressionError("No resolveRef supplied for identity leaf '\(typ)'")
    }
    let member = try resolveRef(node, ctx)
    guard !member.isEmpty else {
        throw ExpressionError("\(comparisonType) operand '\(key)' resolves to nothing: resolveRef gave no member URI for '\(typ)'")
    }
    return member
}

private func foldOrdered<C>(
    _ node: ExprNode, _ typ: String, _ ctx: C, _ options: EvalOptions<C>?, _ frames: Frames
) throws -> (value: Double, left: String, right: String) {
    guard let via = node["viaProperty"] as? String, !via.isEmpty else {
        throw ExpressionError("\(typ) is missing viaProperty")
    }
    let left = try identityOf(node, typ, "compareLeft", ctx, options, frames)
    let right = try identityOf(node, typ, "compareRight", ctx, options, frames)
    guard let closure = options?.closures?[via] else {
        throw ExpressionError("No closure supplied for ordering property '\(via)'")
    }
    let value: Double
    if isSameText(left, right) {
        value = boolNum(typ == isAtLeastType)
    } else {
        value = boolNum(closure[left]?.contains { isSameText($0, right) } ?? false)
    }
    return (value, left, right)
}

// MARK: - The kernel's node classes

/// The operators the fold dispatches by name, and the literals it answers.
private let byNameOperators: Set<String> = [
    notType, isAtLeastType, dominatesType, containsType, isSetType, listItemAtType, matchesType,
    nameBasedUuidType, epochMillisecondsType, epochDaysType, uriPublisherType, uriPackageType, uriNameType,
]
private let literalTypes: Set<String> = [
    integerLiteralType, decimalLiteralType, booleanLiteralType, stringLiteralType, uriLiteralType,
]

/// True when the kernel folds a node of class `typeUri` (a canonical versionless
/// URI) itself — an operator or a literal. False for everything `evaluate` hands
/// to the caller's `resolve`: a binding (`tx.VarRef`; the kernel binds only its
/// own iterators' loop variables), a graph read (`tx.PropertyRead`), a domain
/// leaf, and any expression class only a host engine implements.
///
/// A host that compiles authored expressions checks a tree against this — every
/// node either `evaluates`, or is a leaf the host resolves — instead of probing
/// `evaluate` class by class. Asked of the fold's own dispatch, so the two cannot
/// disagree; pinned across ports by `expression-surface-vectors.json`.
public func evaluates(_ typeUri: String) -> Bool {
    operatorArity(typeUri) != nil
        || iteratorBody(typeUri) != nil
        || isListFold(typeUri)
        || kindPredicate(typeUri, .num(0)) != nil
        || byNameOperators.contains(typeUri)
        || literalTypes.contains(typeUri)
}

// MARK: - The fold

private typealias Frames = [(name: String, value: EvalValue)]

private func boundValue(_ frames: Frames, _ name: String) -> EvalValue? {
    for (n, v) in frames.reversed() where isSameText(n, name) { return v }
    return nil
}

/// Evaluate an expression tree to a value.
public func evaluate<C>(
    _ node: ExprNode, _ ctx: C, _ resolve: @escaping Resolve<C>,
    options: EvalOptions<C>? = nil
) throws -> EvalValue {
    var frames: Frames = []
    return try go(node, ctx, resolve, options, &frames)
}

private func sourceList<C>(
    _ node: ExprNode, _ typ: String, _ ctx: C, _ resolve: @escaping Resolve<C>,
    _ options: EvalOptions<C>?, _ frames: inout Frames
) throws -> [EvalValue] {
    let v = try go(try operand(node, typ, "source"), ctx, resolve, options, &frames)
    if case let .list(l) = v { return l }
    return [v]
}

private func go<C>(
    _ node: ExprNode, _ ctx: C, _ resolve: @escaping Resolve<C>,
    _ options: EvalOptions<C>?, _ frames: inout Frames
) throws -> EvalValue {
    let typ = try nodeType(node)

    if let arity = operatorArity(typ) {
        switch arity {
        case let .unary(key):
            let x = try go(try operand(node, typ, key), ctx, resolve, options, &frames)
            return .num(try unaryPrim(typ, try requireNum(x, typ)))
        case let .binary(leftKey, rightKey):
            let a = try go(try operand(node, typ, leftKey), ctx, resolve, options, &frames)
            let b = try go(try operand(node, typ, rightKey), ctx, resolve, options, &frames)
            if typ == "\(tx)/Equals" { return .num(boolNum(valuesEqual(a, b))) }
            if typ == startsWithType { return .num(boolNum(startsWithValue(a, b))) }
            if isOrderComparison(typ) {
                // Predicate: non-numeric operands fail CLOSED.
                guard case let .num(x) = a, case let .num(y) = b else { return .num(0) }
                return .num(binaryOrder(typ, x, y))
            }
            return .num(try binaryArith(typ, try requireNum(a, typ), try requireNum(b, typ)))
        case let .nary(key):
            guard let items = node[key] as? [Any] else {
                throw ExpressionError("\(typ) expects an '\(key)' list")
            }
            let isAnd = typ == "\(tx)/And"
            for item in items {
                guard let sub = item as? ExprNode else {
                    throw ExpressionError("\(typ) operand is not a node")
                }
                let v = truthy(try requireNum(try go(sub, ctx, resolve, options, &frames), typ))
                if isAnd && !v { return .num(0) }
                if !isAnd && v { return .num(1) }
            }
            return .num(boolNum(isAnd))
        case let .ternary(aKey, bKey, cKey):
            // Only Clip today: clamp clipValue into [clipLower, clipUpper].
            let v = try requireNum(try go(try operand(node, typ, aKey), ctx, resolve, options, &frames), typ)
            let lo = try requireNum(try go(try operand(node, typ, bKey), ctx, resolve, options, &frames), typ)
            let hi = try requireNum(try go(try operand(node, typ, cKey), ctx, resolve, options, &frames), typ)
            return .num(least(greatest(v, lo), hi))
        }
    }

    if typ == notType {
        let x = try go(try operand(node, typ, "operand"), ctx, resolve, options, &frames)
        return .num(boolNum(!truthy(try requireNum(x, typ))))
    }

    if typ == isAtLeastType || typ == dominatesType {
        return .num(try foldOrdered(node, typ, ctx, options, frames).value)
    }

    if isListFold(typ) {
        let items = try sourceList(node, typ, ctx, resolve, options, &frames)
        return try listFold(typ, items, node)
    }

    if let bodyKey = iteratorBody(typ) {
        guard let loopVar = node["loopVar"] as? String, !loopVar.isEmpty else {
            throw ExpressionError("\(typ) is missing loopVar")
        }
        let items = try sourceList(node, typ, ctx, resolve, options, &frames)
        let body = try operand(node, typ, bodyKey)
        var out: [EvalValue] = []
        for el in items {
            frames.append((loopVar, el))
            defer { frames.removeLast() }
            let v = try go(body, ctx, resolve, options, &frames)
            switch typ {
            case "\(tx)/Filter":
                if truthy(try requireNum(v, "Filter predicate")) { out.append(el) }
            case "\(tx)/ForEach":
                // Flatten one level; an empty list contributes nothing.
                if case let .list(items) = v { out.append(contentsOf: items) }
                else { out.append(v) }
            default:
                out.append(v)
            }
        }
        return .list(out)
    }

    if typ == containsType {
        let hay = try go(try operand(node, typ, "haystack"), ctx, resolve, options, &frames)
        let needle = try go(try operand(node, typ, "needle"), ctx, resolve, options, &frames)
        let items: [EvalValue]
        if case let .list(l) = hay { items = l } else { items = [hay] }
        return .num(boolNum(items.contains { valuesEqual($0, needle) }))
    }

    if typ == isSetType {
        let v = try go(try operand(node, typ, "checkExpr"), ctx, resolve, options, &frames)
        return .num(boolNum(isSetValue(v)))
    }

    if typ == listItemAtType {
        let items = try sourceList(node, typ, ctx, resolve, options, &frames)
        let idx = try go(try operand(node, typ, "itemIndex"), ctx, resolve, options, &frames)
        guard case let .num(n) = idx, n.isFinite, n == n.rounded(.down), n >= 0 else {
            throw ExpressionError("ListItemAt itemIndex must be a non-negative integer")
        }
        // Past the end is ABSENCE (the empty list); guard with IsSet. Compared as a double, since the index may not fit an Int.
        return n < Double(items.count) ? items[Int(n)] : .list([])
    }

    if typ == matchesType {
        let src = try go(try operand(node, typ, "matchSource"), ctx, resolve, options, &frames)
        guard case let .str(s) = src else {
            throw ExpressionError("Matches requires a string matchSource, got \(src.kind)")
        }
        guard let pattern = node["pattern"] as? String else {
            throw ExpressionError("Matches is missing pattern")
        }
        return .num(boolNum(try matchesPattern(s, pattern)))
    }

    if typ == nameBasedUuidType {
        let namespace = try go(try operand(node, typ, "uuidNamespace"), ctx, resolve, options, &frames)
        let name = try go(try operand(node, typ, "uuidName"), ctx, resolve, options, &frames)
        return try foldNameBasedUuid(node, namespace, name)
    }

    if typ == epochMillisecondsType || typ == epochDaysType {
        let source = try go(try operand(node, typ, "temporalSource"), ctx, resolve, options, &frames)
        return try foldEpochCount(typ, source)
    }

    if let of = uriSegmentOperand(typ) {
        let source = try go(try operand(node, typ, of), ctx, resolve, options, &frames)
        return try foldUriSegment(typ, source)
    }

    if let v = try kindPredicateValue(typ, node, ctx, resolve, options, &frames) {
        return v
    }

    if let lit = try literalValue(node, typ) {
        return lit
    }

    // A VarRef naming a lexically-enclosing loopVar is the kernel's own bound
    // variable — the ONLY leaf the kernel answers. Everything else is the
    // caller's; recursion from inside `resolve` re-enters WITHOUT frames.
    if typ == "\(tx)/VarRef", let name = node["varName"] as? String,
       let bound = boundValue(frames, name) {
        return bound
    }

    // The hand-back carries the frames in force at this leaf (a value copy — an
    // inout parameter cannot be captured), so a caller subtree keeps the
    // lexical scope it was written in (runtime#25).
    let scope = frames
    return try resolve(node, ctx) { n, c in
        var inner = scope
        return try go(n, c, resolve, options, &inner)
    }
}

private func kindPredicateValue<C>(
    _ typ: String, _ node: ExprNode, _ ctx: C, _ resolve: @escaping Resolve<C>,
    _ options: EvalOptions<C>?, _ frames: inout Frames
) throws -> EvalValue? {
    guard kindPredicate(typ, .num(0)) != nil else { return nil }
    let x = try go(try operand(node, typ, "kindCheck"), ctx, resolve, options, &frames)
    return .num(kindPredicate(typ, x)!)
}

// MARK: - explain

/// Evaluate and return the verdict tree. The root's `value` is exactly what
/// `evaluate` returns for the same inputs; the conformance suite runs every
/// vector through both and requires agreement.
public func explain<C>(
    _ node: ExprNode, _ ctx: C, _ resolve: @escaping Resolve<C>,
    options: EvalOptions<C>? = nil
) throws -> TraceNode {
    var frames: Frames = []
    return try trace(node, ctx, resolve, options, &frames)
}

private func trace<C>(
    _ node: ExprNode, _ ctx: C, _ resolve: @escaping Resolve<C>,
    _ options: EvalOptions<C>?, _ frames: inout Frames
) throws -> TraceNode {
    let typ = try nodeType(node)

    if let arity = operatorArity(typ) {
        switch arity {
        case let .unary(key):
            let x = try trace(try operand(node, typ, key), ctx, resolve, options, &frames)
            return TraceNode(typ, .num(try unaryPrim(typ, try requireNum(x.value, typ))), [x])
        case let .binary(leftKey, rightKey):
            let a = try trace(try operand(node, typ, leftKey), ctx, resolve, options, &frames)
            let b = try trace(try operand(node, typ, rightKey), ctx, resolve, options, &frames)
            let value: EvalValue
            if typ == "\(tx)/Equals" {
                value = .num(boolNum(valuesEqual(a.value, b.value)))
            } else if typ == startsWithType {
                value = .num(boolNum(startsWithValue(a.value, b.value)))
            } else if isOrderComparison(typ) {
                if case let .num(x) = a.value, case let .num(y) = b.value {
                    value = .num(binaryOrder(typ, x, y))
                } else {
                    value = .num(0)
                }
            } else {
                value = .num(try binaryArith(typ, try requireNum(a.value, typ), try requireNum(b.value, typ)))
            }
            return TraceNode(typ, value, [a, b])
        case let .nary(key):
            guard let items = node[key] as? [Any] else {
                throw ExpressionError("\(typ) expects an '\(key)' list")
            }
            let isAnd = typ == "\(tx)/And"
            var children: [TraceNode] = []
            for item in items {
                guard let sub = item as? ExprNode else {
                    throw ExpressionError("\(typ) operand is not a node")
                }
                let child = try trace(sub, ctx, resolve, options, &frames)
                children.append(child)
                let v = truthy(try requireNum(child.value, typ))
                // Same short-circuit as `evaluate`: later operands never run
                // and never appear in the trace.
                if isAnd && !v { return TraceNode(typ, .num(0), children) }
                if !isAnd && v { return TraceNode(typ, .num(1), children) }
            }
            return TraceNode(typ, .num(boolNum(isAnd)), children)
        case let .ternary(aKey, bKey, cKey):
            let tv = try trace(try operand(node, typ, aKey), ctx, resolve, options, &frames)
            let tlo = try trace(try operand(node, typ, bKey), ctx, resolve, options, &frames)
            let thi = try trace(try operand(node, typ, cKey), ctx, resolve, options, &frames)
            let v = try requireNum(tv.value, typ)
            let lo = try requireNum(tlo.value, typ)
            let hi = try requireNum(thi.value, typ)
            return TraceNode(typ, .num(least(greatest(v, lo), hi)), [tv, tlo, thi])
        }
    }

    if typ == notType {
        let x = try trace(try operand(node, typ, "operand"), ctx, resolve, options, &frames)
        return TraceNode(typ, .num(boolNum(!truthy(try requireNum(x.value, typ)))), [x])
    }

    if typ == isAtLeastType || typ == dominatesType {
        let r = try foldOrdered(node, typ, ctx, options, frames)
        return TraceNode(typ, .num(r.value), [], leftRef: r.left, rightRef: r.right)
    }

    if isListFold(typ) {
        let src = try trace(try operand(node, typ, "source"), ctx, resolve, options, &frames)
        let items: [EvalValue]
        if case let .list(l) = src.value { items = l } else { items = [src.value] }
        return TraceNode(typ, try listFold(typ, items, node), [src])
    }

    if let bodyKey = iteratorBody(typ) {
        guard let loopVar = node["loopVar"] as? String, !loopVar.isEmpty else {
            throw ExpressionError("\(typ) is missing loopVar")
        }
        let src = try trace(try operand(node, typ, "source"), ctx, resolve, options, &frames)
        let items: [EvalValue]
        if case let .list(l) = src.value { items = l } else { items = [src.value] }
        let body = try operand(node, typ, bodyKey)
        var children: [TraceNode] = [src]
        var out: [EvalValue] = []
        for el in items {
            frames.append((loopVar, el))
            defer { frames.removeLast() }
            let bt = try trace(body, ctx, resolve, options, &frames)
            children.append(bt)
            let v = bt.value
            switch typ {
            case "\(tx)/Filter":
                if truthy(try requireNum(v, "Filter predicate")) { out.append(el) }
            case "\(tx)/ForEach":
                if case let .list(items) = v { out.append(contentsOf: items) }
                else { out.append(v) }
            default:
                out.append(v)
            }
        }
        return TraceNode(typ, .list(out), children)
    }

    if typ == containsType {
        let hay = try trace(try operand(node, typ, "haystack"), ctx, resolve, options, &frames)
        let needle = try trace(try operand(node, typ, "needle"), ctx, resolve, options, &frames)
        let items: [EvalValue]
        if case let .list(l) = hay.value { items = l } else { items = [hay.value] }
        let v = boolNum(items.contains { valuesEqual($0, needle.value) })
        return TraceNode(typ, .num(v), [hay, needle])
    }

    if typ == isSetType {
        let x = try trace(try operand(node, typ, "checkExpr"), ctx, resolve, options, &frames)
        return TraceNode(typ, .num(boolNum(isSetValue(x.value))), [x])
    }

    if typ == listItemAtType {
        let src = try trace(try operand(node, typ, "source"), ctx, resolve, options, &frames)
        let idx = try trace(try operand(node, typ, "itemIndex"), ctx, resolve, options, &frames)
        let items: [EvalValue]
        if case let .list(l) = src.value { items = l } else { items = [src.value] }
        guard case let .num(n) = idx.value, n.isFinite, n == n.rounded(.down), n >= 0 else {
            throw ExpressionError("ListItemAt itemIndex must be a non-negative integer")
        }
        let value: EvalValue = n < Double(items.count) ? items[Int(n)] : .list([])
        return TraceNode(typ, value, [src, idx])
    }

    if typ == matchesType {
        let src = try trace(try operand(node, typ, "matchSource"), ctx, resolve, options, &frames)
        guard case let .str(s) = src.value else {
            throw ExpressionError("Matches requires a string matchSource, got \(src.value.kind)")
        }
        guard let pattern = node["pattern"] as? String else {
            throw ExpressionError("Matches is missing pattern")
        }
        return TraceNode(typ, .num(boolNum(try matchesPattern(s, pattern))), [src])
    }

    if typ == nameBasedUuidType {
        let namespace = try trace(try operand(node, typ, "uuidNamespace"), ctx, resolve, options, &frames)
        let name = try trace(try operand(node, typ, "uuidName"), ctx, resolve, options, &frames)
        return TraceNode(typ, try foldNameBasedUuid(node, namespace.value, name.value), [namespace, name])
    }

    if typ == epochMillisecondsType || typ == epochDaysType {
        let source = try trace(try operand(node, typ, "temporalSource"), ctx, resolve, options, &frames)
        return TraceNode(typ, try foldEpochCount(typ, source.value), [source])
    }

    if let of = uriSegmentOperand(typ) {
        let source = try trace(try operand(node, typ, of), ctx, resolve, options, &frames)
        return TraceNode(typ, try foldUriSegment(typ, source.value), [source])
    }

    if kindPredicate(typ, .num(0)) != nil {
        let x = try trace(try operand(node, typ, "kindCheck"), ctx, resolve, options, &frames)
        return TraceNode(typ, .num(kindPredicate(typ, x.value)!), [x])
    }

    if let lit = try literalValue(node, typ) {
        return TraceNode(typ, lit)
    }

    if typ == "\(tx)/VarRef", let name = node["varName"] as? String,
       let bound = boundValue(frames, name) {
        return TraceNode(typ, bound)
    }

    let scope = frames
    let v = try resolve(node, ctx) { n, c in
        var inner = scope
        return try go(n, c, resolve, options, &inner)
    }
    return TraceNode(typ, v)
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

/// The binding in force for an iterating body: the loopVar and element `index`
/// of the source value coerced to a list.
public struct AlignedElement {
    public let loopVar: String
    public let value: EvalValue
}

/// One node of the expression paired with its verdict. `operand` is the key on
/// the PARENT expression through which the node was reached (nil at the root);
/// `index` the position within a list operand or the element index of an
/// iterating body; `element` is set for an iterating body only.
public struct AlignedNode {
    public let expr: ExprNode
    public let trace: TraceNode
    public let operand: String?
    public let index: Int?
    public let element: AlignedElement?
    public let children: [AlignedNode]
}

private func isOrderedComparison(_ typ: String) -> Bool {
    typ == isAtLeastType || typ == dominatesType
}

/// Trace-child order for the direct and list operators — the order `explain`
/// visits them. Data operands (Join's separator, Matches' pattern, NameBasedUuid's
/// uuidFormat) are not children.
private func directChildren(_ typ: String) -> [String]? {
    switch typ {
    case notType: return ["operand"]
    case listItemAtType: return ["source", "itemIndex"]
    case containsType: return ["haystack", "needle"]
    case isSetType: return ["checkExpr"]
    case matchesType: return ["matchSource"]
    case nameBasedUuidType: return ["uuidNamespace", "uuidName"]
    case epochMillisecondsType, epochDaysType: return ["temporalSource"]
    case uriPublisherType: return ["uriPublisherOf"]
    case uriPackageType: return ["uriPackageOf"]
    case uriNameType: return ["uriNameOf"]
    case "\(tx)/Count", "\(tx)/Sum", "\(tx)/Min", "\(tx)/Max", "\(tx)/Average", "\(tx)/Median", "\(tx)/Join", "\(tx)/Reverse":
        return ["source"]
    case "\(tx)/IsString", "\(tx)/IsNumber", "\(tx)/IsReference", "\(tx)/IsList":
        return ["kindCheck"]
    default: return nil
    }
}

/// Pair an expression with the trace `explain` produced for it.
public func align(_ expr: ExprNode, _ trace: TraceNode) throws -> AlignedNode {
    try alignNode(expr, trace, nil, nil, nil)
}

private func alignNode(
    _ expr: ExprNode, _ trace: TraceNode, _ operandKey: String?, _ index: Int?, _ element: AlignedElement?
) throws -> AlignedNode {
    let typ = try nodeType(expr)
    let at: String
    if let k = operandKey {
        at = index.map { "at operand '\(k)'[\($0)]" } ?? "at operand '\(k)'"
    } else {
        at = "at the root"
    }
    guard typ == trace.type else {
        throw ExpressionError("align: expression node \(typ) does not match trace node \(trace.type) \(at)")
    }
    var children: [AlignedNode] = []
    // IteratingExpression: [source, body×N], N = |source value coerced to a list|.
    if let body = iteratorBody(typ) {
        guard !trace.children.isEmpty else { throw ExpressionError("align: \(typ) trace has no source child \(at)") }
        children.append(try alignNode(try operand(expr, typ, "source"), trace.children[0], "source", nil, nil))
        let elements: [EvalValue]
        if case let .list(l) = trace.children[0].value { elements = l } else { elements = [trace.children[0].value] }
        guard trace.children.count == 1 + elements.count else {
            throw ExpressionError("align: \(typ) trace has \(trace.children.count - 1) body traces for \(elements.count) source elements \(at)")
        }
        let loopVar = expr["loopVar"] as? String ?? ""
        let bodyNode = try operand(expr, typ, body)
        for (k, el) in elements.enumerated() {
            children.append(try alignNode(bodyNode, trace.children[k + 1], body, k, AlignedElement(loopVar: loopVar, value: el)))
        }
        return AlignedNode(expr: expr, trace: trace, operand: operandKey, index: index, element: element, children: children)
    }
    let arity = operatorArity(typ)
    // BooleanLogic: a PREFIX of `operands` — the tail was never evaluated.
    if case let .nary(key)? = arity {
        guard let operands = expr[key] as? [Any] else { throw ExpressionError("align: \(typ) is missing list operand '\(key)'") }
        guard trace.children.count <= operands.count else {
            throw ExpressionError("align: \(typ) trace has \(trace.children.count) children for \(operands.count) operands \(at)")
        }
        for (i, child) in trace.children.enumerated() {
            guard let sub = operands[i] as? ExprNode else { throw ExpressionError("align: \(typ) operand '\(key)'[\(i)] is not a node") }
            children.append(try alignNode(sub, child, key, i, nil))
        }
        return AlignedNode(expr: expr, trace: trace, operand: operandKey, index: index, element: element, children: children)
    }
    // OrderedComparison: nothing beneath is traced.
    if isOrderedComparison(typ) {
        guard trace.children.isEmpty else { throw ExpressionError("align: \(typ) trace must have no children \(at)") }
        return AlignedNode(expr: expr, trace: trace, operand: operandKey, index: index, element: element, children: [])
    }
    // Everything else with operands: positional, in the group's operand order.
    var keys: [String]? = nil
    if let a = arity {
        switch a {
        case let .unary(k): keys = [k]
        case let .binary(l, r): keys = [l, r]
        case let .ternary(x, y, z): keys = [x, y, z]
        case .nary: keys = nil
        }
    } else {
        keys = directChildren(typ)
    }
    if let keys = keys {
        guard trace.children.count == keys.count else {
            throw ExpressionError("align: \(typ) trace has \(trace.children.count) children, expected \(keys.count) \(at)")
        }
        for (i, key) in keys.enumerated() {
            children.append(try alignNode(try operand(expr, typ, key), trace.children[i], key, nil, nil))
        }
        return AlignedNode(expr: expr, trace: trace, operand: operandKey, index: index, element: element, children: children)
    }
    // A leaf — literal, binding, caller leaf: the trace carries its value and nothing beneath.
    guard trace.children.isEmpty else { throw ExpressionError("align: \(typ) is a leaf but its trace has children \(at)") }
    return AlignedNode(expr: expr, trace: trace, operand: operandKey, index: index, element: element, children: [])
}
