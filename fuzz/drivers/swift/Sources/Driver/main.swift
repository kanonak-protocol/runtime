import Foundation
import KanonakCanonical
import KanonakExpression

func text(_ token: Substring) -> String {
    let digits = Array(token.utf8.dropFirst())
    let bytes = stride(from: 0, to: digits.count, by: 2).map { at in
        UInt8(String(decoding: digits[at..<at + 2], as: UTF8.self), radix: 16)!
    }
    return String(decoding: bytes, as: UTF8.self)
}

func encode(_ value: String) -> String {
    let digits = Array("0123456789abcdef".utf8)
    var hex: [UInt8] = [UInt8(ascii: "=")]
    for byte in value.utf8 {
        hex.append(digits[Int(byte >> 4)])
        hex.append(digits[Int(byte & 15)])
    }
    return String(decoding: hex, as: UTF8.self)
}

struct Reader {
    var tokens: ArraySlice<Substring>

    mutating func token() -> Substring { tokens.removeFirst() }

    mutating func many<T>(_ read: (inout Reader) -> T) -> [T] {
        let count = Int(token())!
        return (0..<count).map { _ in read(&self) }
    }

    mutating func statements() -> [Statement] {
        many { reader in
            let predicate = text(reader.token())
            return Statement(predicate: predicate, value: reader.value())
        }
    }

    mutating func string() -> String { text(token()) }

    mutating func term() -> Any {
        let token = token()
        switch token.first {
        case "x": return text(token)
        case "d": return double(token)
        case "t": return true
        case "f": return false
        case "l": return many { $0.term() }
        case "n":
            var node: ExprNode = ["type": string()]
            for (field, held) in many({ reader in (reader.string(), reader.term()) }) { node[field] = held }
            return node
        default: fatalError("no term starts with \(token)")
        }
    }

    mutating func bound() -> EvalValue {
        let token = token()
        switch token.first {
        case "x": return .str(text(token))
        case "d": return .num(double(token))
        case "l": return .list(many { $0.bound() })
        case "r": return .ref(string())
        default: fatalError("no value starts with \(token)")
        }
    }

    mutating func value() -> Value {
        switch token() {
        case "l":
            let carrier = carrierOf(text(token()))
            let lexical = text(token())
            return carrier.map { .typed(carrier: $0, lexical: lexical) } ?? .raw(lexical)
        case "w": return .raw(text(token()))
        case "r": return .ref(text(token()))
        case "e":
            let name = token()
            return .embedded(name: name == "-" ? nil : text(name), statements: statements())
        case "i": return .list(many { $0.value() })
        case let kind: fatalError("no value starts with \(kind)")
        }
    }
}

func double(_ token: Substring) -> Double { Double(bitPattern: UInt64(token.dropFirst(), radix: 16)!) }

func hexed(_ value: String?) -> String { value.map { "x" + encode($0).dropFirst() } ?? "-" }

func written(_ value: EvalValue) -> String {
    switch value {
    case let .num(number):
        let digits = String(number.bitPattern, radix: 16)
        return number.isNaN ? "nan" : "d" + String(repeating: "0", count: 16 - digits.count) + digits
    case let .str(string): return hexed(string)
    case let .ref(uri): return "r " + hexed(uri)
    case let .list(items): return (["l \(items.count)"] + items.map(written)).joined(separator: " ")
    }
}

func traced(_ trace: TraceNode) -> String {
    let own = [hexed(trace.type), written(trace.value), hexed(trace.leftRef), hexed(trace.rightRef), String(trace.children.count)]
    return (own + trace.children.map(traced)).joined(separator: " ")
}

struct Disagreement: Error {}

func attempt<T>(_ run: () throws -> T) throws -> T? {
    do { return try run() } catch is ExpressionError { return nil }
}

func evaluated(_ reader: inout Reader) throws -> String {
    typealias Bound = [String: EvalValue]
    let bound = Bound(uniqueKeysWithValues: reader.many { ($0.string(), $0.bound()) })
    let closures = ClosureTable(uniqueKeysWithValues: reader.many { reader in
        (reader.string(), [String: [String]](uniqueKeysWithValues: reader.many { reader in (reader.string(), reader.many { $0.string() }) }))
    })
    let tree = reader.term() as! ExprNode
    func variable(_ node: ExprNode, _ bound: Bound) throws -> EvalValue {
        guard node["type"] as? String == "kanonak.org/transformations/VarRef", let name = node["varName"] as? String, let value = bound[name]
        else { throw ExpressionError("the host has no such leaf") }
        return value
    }
    let resolve: Resolve<Bound> = { node, bound, again in
        guard node["type"] as? String == "example.org/host/Same" else { return try variable(node, bound) }
        guard let of = node["of"] as? ExprNode else { throw ExpressionError("Same is missing of") }
        return try again(of, bound)
    }
    let options = EvalOptions<Bound>(closures: closures, resolveRef: { node, bound in
        guard case let .ref(uri) = try variable(node, bound) else { throw ExpressionError("the variable is no reference") }
        return uri
    })
    let value = try attempt { try evaluate(tree, bound, resolve, options: options) }
    let trace = try attempt { try explain(tree, bound, resolve, options: options) }
    guard let value, let trace else {
        if value != nil || trace != nil { throw Disagreement() }
        return "!"
    }
    guard written(value) == written(trace.value), try attempt({ try align(tree, trace) }) != nil else { throw Disagreement() }
    return encode(traced(trace))
}

func result(_ line: Substring) throws -> String {
    var reader = Reader(tokens: line.split(separator: " ")[...])
    let what = reader.token()
    if what == "matches" {
        let test = try compileMatches(text(reader.token()))
        return encode(reader.many { test(text($0.token())) ? "1" : "0" }.joined())
    }
    if what == "lexical" {
        let carrier = Carrier(rawValue: String(reader.token()))!
        return encode(try canonicalScalarLexical(carrier, text(reader.token())))
    }
    if what == "evaluate" || what == "near" { return try evaluated(&reader) }
    if what == "concat" {
        return encode(written(.list(try concat(reader.many { ConcatPart(type: $0.string(), value: $0.bound()) }))))
    }
    if what == "normalize" {
        let kind = try NormalizeKind(named: reader.string())
        return encode(normalize(reader.string(), kind))
    }
    let package = Package(subjects: reader.many { reader in
        let uri = text(reader.token())
        return Subject(uri: uri, statements: reader.statements())
    })
    return "\(encode(try canonicalForm(package))) \(try canonicalHash(package))"
}

func outcome(_ line: Substring) -> String {
    do {
        return try result(line)
    } catch is CanonicalError {
        return "!"
    } catch is ExpressionError {
        return "!"
    } catch {
        return "?\(type(of: error))"
    }
}

let input = try String(contentsOfFile: CommandLine.arguments[1], encoding: .utf8)
let output = input.split(separator: "\n").map { outcome($0) + "\n" }.joined()
try output.write(toFile: CommandLine.arguments[2], atomically: true, encoding: .utf8)
