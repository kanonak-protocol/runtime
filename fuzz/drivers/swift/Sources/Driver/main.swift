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
