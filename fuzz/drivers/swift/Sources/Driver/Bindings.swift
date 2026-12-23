import Foundation
import KanonakCanonical
import KanonakCodec

private struct Amount: Codable { let value: KanonakDecimal }

private struct Holder<T: Codable>: Codable { let v: T }

private func canonical(_ value: Any) -> Any {
    if let amount = value as? Amount { return ["value": amount.value.description] }
    if let items = value as? [KanonakInteger<XsdInteger>] { return items.map(\.description) }
    return String(describing: value)
}

private func bound<T: Codable>(as type: T.Type, _ json: String) throws -> String {
    let held: Holder<T>
    do {
        held = try JSONDecoder().decode(Holder<T>.self, from: Data("{\"v\":\(json)}".utf8))
    } catch is DecodingError {
        return "!"
    } catch is CanonicalError {
        return "!"
    }
    let written = try parseJSON(try JSONEncoder().encode(held)) as! [String: Any]
    return encode("\(try wire(canonical(held.v))) \(try wire(written["v"]!))")
}

/// A field's JSON read as its type, then its canonical text and the JSON it's written as; or `!` where it's refused.
func bound(_ field: String, _ json: String) throws -> String {
    switch field {
    case "integer": return try bound(as: KanonakInteger<XsdInteger>.self, json)
    case "nonNegativeInteger": return try bound(as: KanonakInteger<NonNegativeInteger>.self, json)
    case "positiveInteger": return try bound(as: KanonakInteger<PositiveInteger>.self, json)
    case "nonPositiveInteger": return try bound(as: KanonakInteger<NonPositiveInteger>.self, json)
    case "negativeInteger": return try bound(as: KanonakInteger<NegativeInteger>.self, json)
    case "long": return try bound(as: KanonakLong.self, json)
    case "unsignedLong": return try bound(as: KanonakUnsignedLong.self, json)
    case "decimal": return try bound(as: KanonakDecimal.self, json)
    case "int": return try bound(as: Int32.self, json)
    case "short": return try bound(as: Int16.self, json)
    case "byte": return try bound(as: Int8.self, json)
    case "unsignedInt": return try bound(as: UInt32.self, json)
    case "unsignedShort": return try bound(as: UInt16.self, json)
    case "unsignedByte": return try bound(as: UInt8.self, json)
    case "counts": return try bound(as: [KanonakInteger<XsdInteger>].self, json)
    case "amount": return try bound(as: Amount.self, json)
    default: fatalError("no field is named \(field)")
    }
}
