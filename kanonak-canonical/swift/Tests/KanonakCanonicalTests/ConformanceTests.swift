// Conformance: drive the Swift port with the shared golden vectors and assert
// the canonical lexicals, canonical form, and content hash all match the
// authoritative (TypeScript-generated) expected values.

import Foundation
import XCTest
@testable import KanonakCanonical

private func vectorsURL(_ name: String) -> URL {
    // .../kanonak-canonical/swift/Tests/KanonakCanonicalTests/ConformanceTests.swift
    URL(fileURLWithPath: #filePath)
        .deletingLastPathComponent()  // -> KanonakCanonicalTests
        .deletingLastPathComponent()  // -> Tests
        .deletingLastPathComponent()  // -> swift
        .deletingLastPathComponent()  // -> kanonak-canonical
        .appendingPathComponent("vectors")
        .appendingPathComponent(name)
}

private func loadJSON(_ name: String) throws -> [String: Any] {
    let data = try Data(contentsOf: vectorsURL(name))
    guard let doc = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
        throw CanonicalError("vectors \(name): not a JSON object")
    }
    return doc
}

final class LexicalVectorTests: XCTestCase {
    func testLexicalVectors() throws {
        try runLexical("lexical-vectors.json")
    }

    func testLexicalIeeeVectors() throws {
        try runLexical("lexical-ieee-vectors.json")
    }

    func testLexicalTemporalVectors() throws {
        try runLexical("lexical-temporal-vectors.json")
    }

    private func runLexical(_ name: String) throws {
        let doc = try loadJSON(name)
        let vectors = doc["vectors"] as! [[String: Any]]
        XCTAssertFalse(vectors.isEmpty)
        for v in vectors {
            let id = v["id"] as! String
            let carrier = Carrier(rawValue: v["carrier"] as! String)!
            let input = v["input"] as! String
            let expectError = v["expectError"] as? Bool ?? false
            if expectError {
                XCTAssertThrowsError(try canonicalScalarLexical(carrier, input), "[\(id)] expected error")
                continue
            }
            let expected = v["expected"] as! String
            XCTAssertEqual(try canonicalScalarLexical(carrier, input), expected, "[\(id)]")
        }
    }
}

final class FullFormVectorTests: XCTestCase {
    func testFullFormVectors() throws {
        let doc = try loadJSON("full-form-vectors.json")
        let vectors = doc["vectors"] as! [[String: Any]]
        XCTAssertFalse(vectors.isEmpty)
        for v in vectors {
            let id = v["id"] as! String
            let pkg = decodeSubjects(v["input"] as! [String: Any])
            let form = try canonicalForm(pkg)
            let hash = try canonicalHash(pkg)
            XCTAssertEqual(form, v["expectedCanonicalForm"] as! String, "[\(id)] form")
            XCTAssertEqual(hash, v["expectedHash"] as! String, "[\(id)] hash")
        }
    }
}

final class CoordinateVectorTests: XCTestCase {
    func testParseVectors() throws {
        let doc = try loadJSON("coordinate-vectors.json")
        let vectors = doc["parseVectors"] as! [[String: Any]]
        XCTAssertFalse(vectors.isEmpty)
        for v in vectors {
            let id = v["id"] as! String
            let input = v["input"] as! String
            let expectError = v["expectError"] as? Bool ?? false
            if expectError {
                XCTAssertThrowsError(try parseCoordinate(input), "[\(id)] expected error")
                continue
            }
            let e = v["expected"] as! [String: Any]
            let publisher = e["publisher"] as! String
            let pkg = e["package"] as! String
            let name = e["name"] as! String
            let version = (e["version"] as? [String: Any]).map { ev in
                CoordinateVersion(major: ev["major"] as! Int,
                                  minor: ev["minor"] as! Int,
                                  patch: ev["patch"] as! Int)
            }
            let got = try parseCoordinate(input)
            XCTAssertEqual(got, Coordinate(publisher: publisher, package: pkg,
                                           name: name, version: version), "[\(id)]")
            XCTAssertEqual(try versionlessKey(input), "\(publisher)/\(pkg)/\(name)", "[\(id)] key")
            XCTAssertEqual(try localName(input), name, "[\(id)] localName")
        }
    }

    func testPackageParseVectors() throws {
        let doc = try loadJSON("coordinate-vectors.json")
        let vectors = doc["packageParseVectors"] as! [[String: Any]]
        XCTAssertFalse(vectors.isEmpty)
        for v in vectors {
            let id = v["id"] as! String
            let input = v["input"] as! String
            let expectError = v["expectError"] as? Bool ?? false
            if expectError {
                XCTAssertThrowsError(try parsePackageCoordinate(input), "[\(id)] expected error")
                continue
            }
            let e = v["expected"] as! [String: Any]
            let ev = e["version"] as! [String: Any]
            let want = PackageCoordinate(
                publisher: e["publisher"] as! String, package: e["package"] as! String,
                version: CoordinateVersion(major: ev["major"] as! Int,
                                           minor: ev["minor"] as! Int,
                                           patch: ev["patch"] as! Int))
            XCTAssertEqual(try parsePackageCoordinate(input), want, "[\(id)]")
        }
    }

    func testLenientKeyVectors() throws {
        let doc = try loadJSON("coordinate-vectors.json")
        let vectors = doc["lenientKeyVectors"] as! [[String: Any]]
        XCTAssertFalse(vectors.isEmpty)
        for v in vectors {
            let id = v["id"] as! String
            let input = v["input"] as! String
            // JSON null decodes as NSNull; `as? String` maps it to nil, matching
            // the lenient variant's no-key return.
            let expected = v["expected"] as? String
            XCTAssertEqual(lenientVersionlessKey(input), expected, "[\(id)]")
        }
    }

    func testDisplayNameVectors() throws {
        let doc = try loadJSON("coordinate-vectors.json")
        let vectors = doc["displayNameVectors"] as! [[String: Any]]
        XCTAssertFalse(vectors.isEmpty)
        for v in vectors {
            let id = v["id"] as! String
            let input = v["input"] as! String
            let expected = v["expected"] as! String
            XCTAssertEqual(displayName(input), expected, "[\(id)]")
        }
    }

    func testReadableVectors() throws {
        let doc = try loadJSON("coordinate-vectors.json")
        let vectors = doc["readableVectors"] as! [[String: Any]]
        XCTAssertFalse(vectors.isEmpty)
        func ver(_ raw: Any?) -> CoordinateVersion {
            let m = raw as! [String: Any]
            return CoordinateVersion(major: m["major"] as! Int, minor: m["minor"] as! Int, patch: m["patch"] as! Int)
        }
        for v in vectors {
            let id = v["id"] as! String
            let expected = v["readable"] as! Bool
            XCTAssertEqual(isReadableBy(ver(v["written"]), ver(v["reader"])), expected, "[\(id)]")
        }
    }

    // No shared case: how large a number may be differs between the languages.
    func testAVersionNumberBeyond64BitsIsRefused() throws {
        for version in ["9223372036854775808.0.0", "1.99999999999999999999.0"] {
            XCTAssertThrowsError(try parseCoordinate("example.org/pkg@\(version)/Name"), version)
            XCTAssertThrowsError(try parsePackageCoordinate("example.org/pkg@\(version)"), version)
        }
        XCTAssertEqual(try parseCoordinate("example.org/pkg@1.0.9223372036854775807/Name").version?.patch, Int.max)
    }
}

private func decodeSubjects(_ input: [String: Any]) -> Package {
    let subjects = (input["subjects"] as! [[String: Any]]).map { sm in
        Subject(uri: sm["uri"] as! String, statements: decodeStatements(sm))
    }
    return Package(subjects: subjects)
}

private func decodeStatements(_ node: [String: Any]) -> [Statement] {
    guard let stmts = node["statements"] as? [[String: Any]] else { return [] }
    return stmts.map { sm in
        Statement(predicate: sm["predicate"] as! String,
                  value: decodeValue(sm["value"] as! [String: Any]))
    }
}

private func decodeValue(_ v: [String: Any]) -> Value {
    if let lit = v["lit"] as? String {
        if let c = carrierOf(v["datatype"] as! String) {
            return .typed(carrier: c, lexical: lit)
        }
        return .raw(lit)
    }
    if let raw = v["raw"] as? String { return .raw(raw) }
    if let r = v["ref"] as? String { return .ref(r) }
    if let emb = v["embed"] as? [String: Any] {
        return .embedded(name: emb["name"] as? String, statements: decodeStatements(emb))
    }
    if let list = v["list"] as? [[String: Any]] {
        return .list(list.map(decodeValue))
    }
    fatalError("decode: unknown value shape \(v)")
}

final class LongTextTests: XCTestCase {
    private let texts: [(name: String, text: (Int) -> String, expected: (Int) -> String)] = [
        (
            "composed Hangul and an accented letter",
            { String(repeating: "\u{E9}\u{AC01}", count: $0 / 2) },
            { String(repeating: "\u{E9}\u{AC01}", count: $0 / 2) }
        ),
        (
            "Hangul letters and an accent",
            { String(repeating: "e\u{301}\u{1100}\u{1161}\u{11A8}", count: $0 / 5) },
            { String(repeating: "\u{E9}\u{AC01}", count: $0 / 5) }
        ),
        (
            "one run of marks, out of order",
            { "a" + String(repeating: "\u{301}", count: $0 / 2) + String(repeating: "\u{323}", count: $0 / 2) },
            { "\u{1EA1}" + String(repeating: "\u{323}", count: $0 / 2 - 1) + String(repeating: "\u{301}", count: $0 / 2) }
        ),
    ]

    func testALongTextComposesAsAShortOneDoes() {
        for (name, text, expected) in texts {
            for length in [250, 1_000, 100_000] {
                let same = Array(canonicalString(text(length)).unicodeScalars) == Array(expected(length).unicodeScalars)
                XCTAssertTrue(same, "\(name), \(length) scalars")
            }
        }
    }

    /// Eight times the text takes about 8 times as long, and with Foundation's decomposition of the whole at once, far more.
    func testTheTimeGrowsWithTheLengthOfTheText() {
        func seconds(_ text: String) -> Double {
            (0..<3).map { _ in
                let start = DispatchTime.now().uptimeNanoseconds
                _ = canonicalString(text)
                return Double(DispatchTime.now().uptimeNanoseconds - start) / 1e9
            }.min()!
        }
        for (name, text, _) in texts {
            let (short, long) = (seconds(text(100_000)), seconds(text(800_000)))
            print("\(name): \(short) s, then \(long) s")
            XCTAssertLessThan(long, short * 20, "\(name): \(short) s for 100,000 scalars, and \(long) s for 800,000")
        }
    }
}
