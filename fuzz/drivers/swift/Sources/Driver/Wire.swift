import KanonakWire

private func hexed<C: Collection>(_ kind: String, _ held: C) -> String where C.Element == UInt8 {
    let digits = Array("0123456789abcdef".utf8)
    return kind + String(decoding: held.flatMap { [digits[Int($0 >> 4)], digits[Int($0 & 15)]] }, as: UTF8.self)
}

private func taken(_ token: Substring) -> [UInt8] {
    let digits = Array(token.utf8.dropFirst())
    return stride(from: 0, to: digits.count, by: 2).map { UInt8(String(decoding: digits[$0..<$0 + 2], as: UTF8.self), radix: 16)! }
}

private func step(_ run: () throws -> String) throws -> String {
    do { return try run() } catch let error as WireError {
        return "!\(error.kind.rawValue)@\(error.offset.map(String.init) ?? "-")"
    }
}

private func read(_ reader: inout WireReader, _ name: Substring, _ argument: Substring) throws -> String {
    switch name {
    case "u8": return String(try reader.u8())
    case "u16": return String(try reader.u16BE())
    case "u32": return String(try reader.u32BE())
    case "uuid": return hexed("x", try reader.uuid().utf8)
    case "bytes": return hexed("b", try reader.bytes(Int(argument)!))
    case "utf8": return hexed("x", try reader.utf8(Int(argument)!).utf8)
    case "sized": return hexed("b", try reader.lenPrefixedBytes16())
    case "rest": return hexed("b", reader.rest())
    case "remaining": return String(reader.remaining)
    case "end":
        try reader.expectEnd()
        return "."
    default: fatalError("no read is named \(name)")
    }
}

private func write(_ writer: inout WireWriter, _ name: Substring, _ argument: Substring) throws -> String {
    switch name {
    case "u8": writer.u8(UInt8(argument)!)
    case "u16": writer.u16BE(UInt16(argument)!)
    case "u32": writer.u32BE(UInt32(argument)!)
    case "uuid": try writer.uuid(String(decoding: taken(argument), as: UTF8.self))
    case "bytes": writer.bytes(taken(argument))
    case "utf8": writer.utf8(String(decoding: taken(argument), as: UTF8.self))
    case "sized": try writer.lenPrefixedBytes16(taken(argument))
    case "zeros": try writer.lenPrefixedBytes16([UInt8](repeating: 0, count: Int(argument)!))
    default: fatalError("no write is named \(name)")
    }
    return "."
}

/// Each step's value, or its error's kind and offset, and what a writer holds at the end.
func wired(_ what: Substring, _ tokens: ArraySlice<Substring>) throws -> String {
    let named = { (op: Substring) -> (Substring, Substring) in
        let parts = op.split(separator: ":")
        return (parts[0], parts.count > 1 ? parts[1] : "")
    }
    if what == "wire-read" {
        var reader = WireReader(taken(tokens.first!))
        return try tokens.dropFirst().map(named).map { name, argument in try step { try read(&reader, name, argument) } }.joined(separator: " ")
    }
    var writer = WireWriter()
    let steps = try tokens.map(named).map { name, argument in try step { try write(&writer, name, argument) } }
    return (steps + [hexed("b", writer.toBytes())]).joined(separator: " ")
}
