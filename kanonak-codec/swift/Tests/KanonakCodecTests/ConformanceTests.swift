// Conformance: drive KanonakCodec with the shared codec vectors and assert the
// canonical form, content hash, and normalized-JSON serialize all match the
// authoritative (TypeScript-generated) expected values — on the dictionary
// contract AND the typed (KanonakNode/Ref) surface.

import Foundation
import XCTest
@testable import KanonakCodec

private func vectorsURL(_ name: String) -> URL {
    URL(fileURLWithPath: #filePath)
        .deletingLastPathComponent()  // -> KanonakCodecTests
        .deletingLastPathComponent()  // -> Tests
        .deletingLastPathComponent()  // -> swift
        .deletingLastPathComponent()  // -> kanonak-codec
        .appendingPathComponent("vectors")
        .appendingPathComponent(name)
}

private struct VectorFile {
    let schema: CodecSchema
    let cases: [[String: Any]]
}

private func loadVectors(_ name: String) throws -> VectorFile {
    let data = try Data(contentsOf: vectorsURL(name))
    guard let doc = try parseJSON(data) as? [String: Any],
          let schemaDict = doc["schema"] as? [String: Any],
          let cases = doc["cases"] as? [[String: Any]] else {
        throw CodecError("vectors \(name): unexpected shape")
    }
    let schema = try CodecSchema.fromJSON(try writeJSON(schemaDict))
    return VectorFile(schema: schema, cases: cases)
}

private func jsonEqual(_ a: Any, _ b: Any) -> Bool {
    switch (a, b) {
    case let (x as String, y as String): return x == y
    case let (x as Bool, y as Bool): return x == y
    case let (x as JSONNumber, y as JSONNumber): return x == y
    case (is NSNull, is NSNull): return true
    case let (x as [Any], y as [Any]):
        return x.count == y.count && zip(x, y).allSatisfy { jsonEqual($0, $1) }
    case let (x as [String: Any], y as [String: Any]):
        return x.count == y.count && x.allSatisfy { k, v in y[k].map { jsonEqual(v, $0) } ?? false }
    default: return false
    }
}

final class CodecVectorTests: XCTestCase {
    private func runFile(_ name: String) throws {
        let file = try loadVectors(name)
        XCTAssertFalse(file.cases.isEmpty)
        for c in file.cases {
            let cid = c["id"] as! String
            let nodes = c["nodes"] as! [[String: Any]]
            let pkg = packageContext(c["pkg"] as! [String: Any])

            if let kind = c["expectHashError"] as? String {
                // Serializing still carries what hashing refuses (runtime#37).
                for (what, run) in [
                    ("canonical form", { _ = try canonicalForm(nodes, schema: file.schema, pkg: pkg) }),
                    ("hash", { _ = try contentHash(nodes, schema: file.schema, pkg: pkg) }),
                ] as [(String, () throws -> Void)] {
                    do {
                        try run()
                        XCTFail("[\(cid)] expected the \(what) to refuse with [\(kind)], it did not")
                    } catch {
                        let message = (error as? CodecError)?.message ?? String(describing: error)
                        XCTAssertTrue(message.hasSuffix("[\(kind)]"), "[\(cid)] \(what) expected [\(kind)], got: \(message)")
                    }
                }
            } else {
                XCTAssertEqual(try canonicalForm(nodes, schema: file.schema, pkg: pkg),
                               c["expectedCanonicalForm"] as! String, "[\(cid)] canonical form")
                XCTAssertEqual(try contentHash(nodes, schema: file.schema, pkg: pkg),
                               c["expectedHash"] as! String, "[\(cid)] hash")
            }

            let expectedSerialize = c["expectedSerialize"] as! [[String: Any]]
            for (i, node) in nodes.enumerated() {
                let got = try serialize(node, schema: file.schema)
                XCTAssertTrue(jsonEqual(got, expectedSerialize[i]),
                              "[\(cid)] serialize[\(i)]\n  got: \(got)\n  exp: \(expectedSerialize[i])")
                // deserialize(serialize(node)) recovers the modeled + $extra split.
                let back = try deserialize(got, schema: file.schema)
                XCTAssertEqual(back["$type"] as? String, node["$type"] as? String,
                               "[\(cid)] deserialize[\(i)] $type")
            }
        }
    }

    func testCodecVectors() throws {
        try runFile("codec-vectors.json")
    }

    func testEmbeddedVectors() throws {
        try runFile("codec-vectors-embedded.json")
    }

    /// The multi-typed-subjects file. Beyond the standard checks it exercises
    /// the $types contract: expectError cases must be rejected on ALL THREE
    /// surfaces — serialize (the producer fails at emit time), deserialize
    /// (the reader rejects, never repairs), and canonicalization — and
    /// positive cases must round-trip to the same hash.
    func testTypesVectors() throws {
        try runTypesFile("codec-vectors-types.json")
    }

    /// The reference-values file (runtime#6): a {"$ref"} must address a named
    /// resource; a URI fragment is rejected on all three surfaces, at any
    /// depth. Same format and contract as the $types file.
    func testReferencesVectors() throws {
        try runTypesFile("codec-vectors-references.json")
    }

    private func runTypesFile(_ name: String) throws {
        let file = try loadVectors(name)
        XCTAssertFalse(file.cases.isEmpty)
        for c in file.cases {
            let cid = c["id"] as! String
            let nodes = c["nodes"] as! [[String: Any]]
            let pkg = packageContext(c["pkg"] as! [String: Any])

            if c["expectError"] as? Bool == true {
                XCTAssertThrowsError(try canonicalForm(nodes, schema: file.schema, pkg: pkg),
                                     "[\(cid)] expected canonicalize to reject")
                XCTAssertThrowsError(try nodes.map { try serialize($0, schema: file.schema) },
                                     "[\(cid)] expected serialize to reject")
                XCTAssertThrowsError(try nodes.map { try deserialize($0, schema: file.schema) },
                                     "[\(cid)] expected deserialize to reject")
                continue
            }

            XCTAssertEqual(try canonicalForm(nodes, schema: file.schema, pkg: pkg),
                           c["expectedCanonicalForm"] as! String, "[\(cid)] canonical form")
            XCTAssertEqual(try contentHash(nodes, schema: file.schema, pkg: pkg),
                           c["expectedHash"] as! String, "[\(cid)] hash")

            let expectedSerialize = c["expectedSerialize"] as! [[String: Any]]
            let ser = try nodes.map { try serialize($0, schema: file.schema) }
            XCTAssertTrue(jsonEqual(ser, expectedSerialize), "[\(cid)] serialize")

            let roundTripped = try ser.map { try deserialize($0, schema: file.schema) }
            let rtSer = try roundTripped.map { try serialize($0, schema: file.schema) }
            XCTAssertTrue(jsonEqual(rtSer, expectedSerialize), "[\(cid)] round-trip serialize")
            XCTAssertEqual(try contentHash(roundTripped, schema: file.schema, pkg: pkg),
                           c["expectedHash"] as! String, "[\(cid)] round-trip hash")
        }
    }

    /// The 0.5.0 enumerations file (`enums`, runtime#21). Beyond the standard
    /// form/hash/serialize checks it pins the enumeration contract: the schema
    /// parses with `enums` keyed by durable VERSIONED URIs at both levels (a
    /// versionless key would look right and miss every lookup); an enumeration
    /// STANDS ALONE, with no `classes` twin; `enums` and an enum-ranged `range`
    /// are canonicalization-INERT; and expectError cases are rejected at
    /// CANONICALIZATION. Unlike the $types file's all-three-surfaces contract
    /// this violation is schema-DEPENDENT: serialize and deserialize carry an
    /// embedded value whose class the schema lacks as it stands, so
    /// canonicalization is the only surface that can see it.
    func testEnumsVectors() throws {
        let file = try loadVectors("codec-vectors-enums.json")
        XCTAssertFalse(file.cases.isEmpty)

        // -- structural assertions on the schema itself --
        let enums = try XCTUnwrap(file.schema.enums, "schema carries no enums")
        XCTAssertFalse(enums.isEmpty, "schema carries no enums")
        for (key, en) in enums {
            XCTAssertEqual(key, en.typeUri, "enum key must equal its typeUri")
            // An enumeration stands alone. The absence of a `classes` twin is
            // load-bearing: it is what makes an embedded value on an
            // enum-ranged property fail instead of being mapped as a resource.
            XCTAssertNil(file.schema.classes[key],
                         "enum \(key) must NOT also appear in classes")
            XCTAssertFalse(en.members.isEmpty, "enum \(key) declares no members")
            for memberUri in en.members.keys {
                XCTAssertTrue(isVersionedDurableUri(memberUri),
                              "member key \(memberUri) is not a versioned durable URI")
            }
        }

        // -- cases --
        for c in file.cases {
            let cid = c["id"] as! String
            let nodes = c["nodes"] as! [[String: Any]]
            let pkg = packageContext(c["pkg"] as! [String: Any])

            if c["expectError"] as? Bool == true {
                XCTAssertThrowsError(try canonicalForm(nodes, schema: file.schema, pkg: pkg),
                                     "[\(cid)] expected canonicalization to reject")
                continue
            }

            XCTAssertEqual(try canonicalForm(nodes, schema: file.schema, pkg: pkg),
                           c["expectedCanonicalForm"] as! String, "[\(cid)] canonical form")
            XCTAssertEqual(try contentHash(nodes, schema: file.schema, pkg: pkg),
                           c["expectedHash"] as! String, "[\(cid)] hash")

            let expectedSerialize = c["expectedSerialize"] as! [[String: Any]]
            let ser = try nodes.map { try serialize($0, schema: file.schema) }
            XCTAssertTrue(jsonEqual(ser, expectedSerialize), "[\(cid)] serialize")
        }
    }

    /// The 0.6.1 compatibility file (runtime#28): deserialize / typeMatches /
    /// enumMember / hashing over a node typed at an earlier compatible version
    /// of the schema's package. Mirrors the TypeScript reference runner
    /// (`runCompatFile`). A rejection must END in the bracketed kind the vector
    /// names — the one part of an error message every port reproduces.
    func testCompatVectors() throws {
        let data = try Data(contentsOf: vectorsURL("codec-vectors-compat.json"))
        guard let doc = try parseJSON(data) as? [String: Any],
              let schemaDicts = doc["schemas"] as? [String: Any],
              let pkgDict = doc["pkg"] as? [String: Any],
              let deserializeCases = doc["deserializeCases"] as? [[String: Any]],
              let typeMatchesCases = doc["typeMatchesCases"] as? [[String: Any]],
              let enumMemberCases = doc["enumMemberCases"] as? [[String: Any]],
              let hashCases = doc["hashCases"] as? [[String: Any]] else {
            throw CodecError("vectors codec-vectors-compat.json: unexpected shape")
        }
        var schemas: [String: CodecSchema] = [:]
        for (name, schemaDict) in schemaDicts {
            schemas[name] = try CodecSchema.fromJSON(try writeJSON(schemaDict))
        }
        let pkg = packageContext(pkgDict)
        XCTAssertFalse(deserializeCases.isEmpty)
        XCTAssertFalse(typeMatchesCases.isEmpty)
        XCTAssertFalse(enumMemberCases.isEmpty)
        XCTAssertFalse(hashCases.isEmpty)

        // -- deserialize: the exact class, else the same class at a version that
        //    can read the written one; the node keeps its WRITTEN $type --
        for c in deserializeCases {
            let cid = c["id"] as! String
            let schema = try XCTUnwrap(schemas[c["schema"] as! String], "[\(cid)] schema")
            let input = c["input"] as! [String: Any]
            if let kind = c["expectError"] as? String {
                assertRejects(kind, cid) { _ = try deserialize(input, schema: schema) }
            } else {
                let got = try deserialize(input, schema: schema)
                XCTAssertTrue(jsonEqual(got, c["expected"] ?? NSNull()),
                              "[\(cid)] deserialize\n  got: \(got)\n  exp: \(c["expected"] ?? "nil")")
            }
        }

        // -- typeMatches: what a generated type guard asks, subclass-aware --
        for c in typeMatchesCases {
            let cid = c["id"] as! String
            let schema = try XCTUnwrap(schemas[c["schema"] as! String], "[\(cid)] schema")
            let node = c["node"] as! [String: Any]
            let got = try typeMatches(node, classUri: c["classUri"] as! String, schema: schema)
            XCTAssertEqual(got, c["expected"] as! Bool, "[\(cid)] typeMatches")
            let typed = KanonakNode(type: node["$type"] as? String, types: node["$types"] as? [String])
            let gotTyped = try typeMatches(typed, classUri: c["classUri"] as! String, schema: schema)
            XCTAssertEqual(gotTyped, c["expected"] as! Bool, "[\(cid)] typeMatches (KanonakNode)")
        }

        // -- enumMember: exact key, else the same member at a readable version --
        for c in enumMemberCases {
            let cid = c["id"] as! String
            let schema = try XCTUnwrap(schemas[c["schema"] as! String], "[\(cid)] schema")
            var got: Any = NSNull()
            if let m = enumMember(c["ref"] as! String, schema: schema) {
                var label: Any = NSNull()
                if let l = m.member.label { label = l }
                got = ["enumType": m.enumType, "uri": m.uri, "label": label] as [String: Any]
            }
            XCTAssertTrue(jsonEqual(got, c["expected"] ?? NSNull()),
                          "[\(cid)] enumMember\n  got: \(got)\n  exp: \(c["expected"] ?? "nil")")
        }

        // -- hashing: exact-version only --
        for c in hashCases {
            let cid = c["id"] as! String
            let schema = try XCTUnwrap(schemas[c["schema"] as! String], "[\(cid)] schema")
            let nodes = c["nodes"] as! [[String: Any]]
            if let kind = c["expectError"] as? String {
                assertRejects(kind, cid) { _ = try contentHash(nodes, schema: schema, pkg: pkg) }
            } else {
                XCTAssertEqual(try contentHash(nodes, schema: schema, pkg: pkg),
                               c["expectedHash"] as! String, "[\(cid)] hash")
            }
        }
    }

    /// Asserts `body` throws an error whose message ENDS in `[kind]`.
    private func assertRejects(_ kind: String, _ cid: String, _ body: () throws -> Void) {
        do {
            try body()
            XCTFail("[\(cid)] expected a [\(kind)] rejection, got a value")
        } catch {
            let message = (error as? CodecError)?.message ?? String(describing: error)
            XCTAssertTrue(message.hasSuffix("[\(kind)]"), "[\(cid)] expected [\(kind)], got: \(message)")
        }
    }

    /// `ancestors` is optional and canonicalization-inert: a class without it
    /// still decodes, and without it a type match is by the class itself only
    /// (a subclass node does not match its superclass check).
    func testAncestorsAbsentIsStricterNeverLooser() throws {
        let app = "example.com/vocab@5.1.0/Application"
        let terminal = "example.com/vocab@5.1.0/TerminalApplication"
        let props = ["name": CodecProp(predicate: "example.com/vocab@5.1.0/name", kind: "datatype",
                                       datatype: "kanonak.org/core-xsd/string")]
        func schema(ancestors: [String]?) -> CodecSchema {
            CodecSchema(typePredicate: "kanonak.org/core-rdf@1.1.0/type",
                        labelPredicate: "kanonak.org/core-rdf@1.1.0/label",
                        packageTypeUri: "kanonak.org/core-kanonak@2.2.0/Package",
                        classes: [app: CodecClass(typeUri: app, props: props),
                                  terminal: CodecClass(typeUri: terminal, props: props, ancestors: ancestors)])
        }
        let node: [String: Any] = ["$type": "example.com/vocab@5.0.0/TerminalApplication"]
        XCTAssertTrue(try typeMatches(node, classUri: app, schema: schema(ancestors: [app])))
        XCTAssertFalse(try typeMatches(node, classUri: app, schema: schema(ancestors: nil)))
        XCTAssertTrue(try typeMatches(node, classUri: terminal, schema: schema(ancestors: nil)))
        XCTAssertThrowsError(try typeMatches(node, classUri: "not a coordinate", schema: schema(ancestors: nil)))

        let decoded = try CodecSchema.fromJSON(
            "{\"typePredicate\":\"t\",\"labelPredicate\":\"l\",\"packageTypeUri\":\"p\","
            + "\"classes\":{\"\(app)\":{\"typeUri\":\"\(app)\",\"props\":{}}}}")
        XCTAssertNil(decoded.classes[app]?.ancestors)
    }

    /// `publisher/package@version/name` - the durable versioned formation,
    /// checked structurally so the test needs no regex dependency.
    private func isVersionedDurableUri(_ uri: String) -> Bool {
        let segs = uri.split(separator: "/", omittingEmptySubsequences: false)
        guard segs.count == 3, !segs.contains(where: { $0.isEmpty }) else { return false }
        let pkgAtVer = segs[1].split(separator: "@", maxSplits: 1, omittingEmptySubsequences: false)
        guard pkgAtVer.count == 2, !pkgAtVer[0].isEmpty else { return false }
        let nums = pkgAtVer[1].split(separator: ".", omittingEmptySubsequences: false)
        return nums.count == 3 && nums.allSatisfy { !$0.isEmpty && $0.allSatisfy { $0.isNumber } }
    }

    private func packageContext(_ pkg: [String: Any]) -> PackageContext {
        PackageContext(publisher: pkg["publisher"] as! String,
                       packageName: pkg["packageName"] as! String,
                       version: pkg["version"] as! String,
                       label: pkg["label"] as? String)
    }
}

// ---------------------------------------------------------------------------
// Dictionary-path helpers reproduce the golden vectors
// ---------------------------------------------------------------------------

final class DictionaryHelperTests: XCTestCase {
    private let schemaNS = "probe.example.com/schema@1.0.0"
    private let dataNS = "probe.example.com/data@1.0.0"
    private func t(_ local: String) -> String { "\(schemaNS)/\(local)" }
    private func d(_ local: String) -> String { "\(dataNS)/\(local)" }

    private func check(_ file: VectorFile, _ cid: String, _ nodes: [[String: Any]]) throws {
        let c = file.cases.first { $0["id"] as? String == cid }!
        let pkgDict = c["pkg"] as! [String: Any]
        let pkg = PackageContext(publisher: pkgDict["publisher"] as! String,
                                 packageName: pkgDict["packageName"] as! String,
                                 version: pkgDict["version"] as! String,
                                 label: pkgDict["label"] as? String)
        XCTAssertEqual(try canonicalForm(nodes, schema: file.schema, pkg: pkg),
                       c["expectedCanonicalForm"] as! String, "[helpers:\(cid)] canonical form")
        XCTAssertEqual(try contentHash(nodes, schema: file.schema, pkg: pkg),
                       c["expectedHash"] as! String, "[helpers:\(cid)] hash")
    }

    func testEmbedAndRefHelpers() throws {
        let emb = try loadVectors("codec-vectors-embedded.json")
        try check(emb, "embedded-named-in-list", [
            ["$type": t("Order"), "$id": d("o1"), "note": "A",
             "items": [embed(["sku": "X", "qty": 1], name: "first")]],
        ])
        try check(emb, "embedded-explicit-type", [
            ["$type": t("Order"), "$id": d("o1"), "note": "A",
             "items": [embed(["$type": t("LineItem"), "sku": "X", "qty": 1], name: "first")]],
        ])
        try check(emb, "empty-list-emits-nothing", [
            ["$type": t("Order"), "$id": d("o1"), "note": "A", "items": [] as [Any]],
        ])

        let basic = try loadVectors("codec-vectors.json")
        let person: [String: Any] = ["$type": t("Person"), "$id": d("p1"), "name": "Alice"]
        let account: [String: Any] = [
            "$type": t("Account"), "$id": d("a1"),
            "accountCode": "paul", "seats": 5, "rate": 1.5, "active": true,
            "owner": try ref(person), "tags": ["x", "y"],
        ]
        try check(basic, "basic-scalars-ref-list", [person, account])
    }
}

// ---------------------------------------------------------------------------
// The typed surface: generated-SDK-shaped structs reproduce the same vectors.
// These structs are the EXECUTABLE SPEC for what the platform's SwiftGenerator
// emits — a KanonakNode-carrying struct with flattening custom Codable and
// Ref<T> object properties.
// ---------------------------------------------------------------------------

private let schemaNS = "probe.example.com/schema@1.0.0"
private let dataNS = "probe.example.com/data@1.0.0"

private struct Person: Codable, KanonakResource {
    var kanonakNode = KanonakNode()
    var name: String?

    enum CodingKeys: String, CodingKey { case name }

    init(id: String? = nil, name: String? = nil) {
        kanonakNode = KanonakNode(id: id, type: "\(schemaNS)/Person")
        self.name = name
    }

    init(from decoder: Decoder) throws {
        kanonakNode = try KanonakNode(from: decoder)
        let c = try decoder.container(keyedBy: CodingKeys.self)
        name = try c.decodeIfPresent(String.self, forKey: .name)
    }

    func encode(to encoder: Encoder) throws {
        try kanonakNode.encode(to: encoder)
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encodeIfPresent(name, forKey: .name)
    }
}

private struct Account: Codable, KanonakResource {
    var kanonakNode = KanonakNode(type: "\(schemaNS)/Account")
    var accountCode: String?
    var seats: Int64?
    var rate: Double?
    var active: Bool?
    var owner: Ref<Person>?
    var tags: [String]?

    enum CodingKeys: String, CodingKey { case accountCode, seats, rate, active, owner, tags }

    init(from decoder: Decoder) throws {
        kanonakNode = try KanonakNode(from: decoder)
        let c = try decoder.container(keyedBy: CodingKeys.self)
        accountCode = try c.decodeIfPresent(String.self, forKey: .accountCode)
        seats = try c.decodeIfPresent(Int64.self, forKey: .seats)
        rate = try c.decodeIfPresent(Double.self, forKey: .rate)
        active = try c.decodeIfPresent(Bool.self, forKey: .active)
        owner = try c.decodeIfPresent(Ref<Person>.self, forKey: .owner)
        tags = try c.decodeIfPresent([String].self, forKey: .tags)
    }

    init(id: String) {
        kanonakNode = KanonakNode(id: id, type: "\(schemaNS)/Account")
    }

    func encode(to encoder: Encoder) throws {
        try kanonakNode.encode(to: encoder)
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encodeIfPresent(accountCode, forKey: .accountCode)
        try c.encodeIfPresent(seats, forKey: .seats)
        try c.encodeIfPresent(rate, forKey: .rate)
        try c.encodeIfPresent(active, forKey: .active)
        try c.encodeIfPresent(owner, forKey: .owner)
        try c.encodeIfPresent(tags, forKey: .tags)
    }
}

/// runtime#27's shape: an objective that supports ONE other objective.
private struct Objective: Codable, KanonakResource {
    var kanonakNode = KanonakNode(type: "\(schemaNS)/Objective")
    var title: String?
    var supportsObjective: Ref<Objective>?

    enum CodingKeys: String, CodingKey { case title, supportsObjective }

    init(id: String) { kanonakNode = KanonakNode(id: id, type: "\(schemaNS)/Objective") }
    init(type: String) { kanonakNode = KanonakNode(type: type) }

    init(from decoder: Decoder) throws {
        kanonakNode = try KanonakNode(from: decoder)
        let c = try decoder.container(keyedBy: CodingKeys.self)
        title = try c.decodeIfPresent(String.self, forKey: .title)
        supportsObjective = try c.decodeIfPresent(Ref<Objective>.self, forKey: .supportsObjective)
    }

    func encode(to encoder: Encoder) throws {
        try kanonakNode.encode(to: encoder)
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encodeIfPresent(title, forKey: .title)
        try c.encodeIfPresent(supportsObjective, forKey: .supportsObjective)
    }
}

final class TypedSurfaceTests: XCTestCase {
    func testTypedReproducesBasicVector() throws {
        let file = try loadVectors("codec-vectors.json")
        let c = file.cases.first { $0["id"] as? String == "basic-scalars-ref-list" }!
        let pkgDict = c["pkg"] as! [String: Any]
        let pkg = PackageContext(publisher: pkgDict["publisher"] as! String,
                                 packageName: pkgDict["packageName"] as! String,
                                 version: pkgDict["version"] as! String,
                                 label: pkgDict["label"] as? String)

        let person = Person(id: "\(dataNS)/p1", name: "Alice")
        var account = Account(id: "\(dataNS)/a1")
        account.accountCode = "paul"
        account.seats = 5
        account.rate = 1.5
        account.active = true
        account.owner = try .to(person)
        account.tags = ["x", "y"]

        XCTAssertEqual(try contentHashTyped([person, account], schema: file.schema, pkg: pkg),
                       c["expectedHash"] as! String, "typed hash")
        XCTAssertEqual(try canonicalFormTyped([person, account], schema: file.schema, pkg: pkg),
                       c["expectedCanonicalForm"] as! String, "typed canonical form")
    }

    /// runtime#27: a single-valued property ranging over its own class. Before
    /// `indirect` this struct did not compile ("value type 'Objective' cannot
    /// have a stored property that recursively contains it"); compiling IS the
    /// assertion, the round trip is the proof the arms still work.
    func testSelfReferentialSingleValuedPropertyCompilesAndRoundTrips() throws {
        var goal = Objective(id: "\(dataNS)/g1")
        goal.title = "Grow"
        var child = Objective(id: "\(dataNS)/g2")
        child.title = "Ship"
        child.supportsObjective = try .to(goal)
        let wire = try JSONEncoder().encode(child)
        let obj = try parseJSON(wire) as! [String: Any]
        XCTAssertEqual((obj["supportsObjective"] as? [String: Any])?["$ref"] as? String, "\(dataNS)/g1")

        var inner = Objective(type: "\(schemaNS)/Objective")
        inner.title = "Inner"
        var innermost = Objective(type: "\(schemaNS)/Objective")
        innermost.title = "Innermost"
        inner.supportsObjective = .embed(innermost)
        var outer = Objective(id: "\(dataNS)/g3")
        outer.title = "Outer"
        outer.supportsObjective = .embed(inner)
        XCTAssertEqual(outer.supportsObjective?.value?.title, "Inner")
        XCTAssertEqual(outer.supportsObjective?.value?.supportsObjective?.value?.title, "Innermost")
        XCTAssertNil(outer.supportsObjective?.uri)
        let decoded = try JSONDecoder().decode(Objective.self, from: try JSONEncoder().encode(outer))
        XCTAssertEqual(decoded.supportsObjective?.value?.supportsObjective?.value?.title, "Innermost")
    }

    func testRefDecodeRoundTrip() throws {
        let refJSON = Data("{\"$ref\":\"\(dataNS)/p1\"}".utf8)
        let decodedRef = try JSONDecoder().decode(Ref<Person>.self, from: refJSON)
        XCTAssertEqual(decodedRef.uri, "\(dataNS)/p1")

        let embJSON = Data("{\"$name\":\"cust\",\"name\":\"Ada\"}".utf8)
        let decodedEmb = try JSONDecoder().decode(Ref<Person>.self, from: embJSON)
        XCTAssertEqual(decodedEmb.value?.name, "Ada")
        XCTAssertEqual(decodedEmb.value?.kanonakNode.name, "cust")
    }
}

/// The JSON forms of integer and decimal values (runtime#54): serialize and
/// deserialize against the shared vectors.
final class JSONNumberVectorTests: XCTestCase {
    private static let narrowFields: Set<String> = ["int", "short", "byte", "unsignedInt", "unsignedShort", "unsignedByte"]

    /// A value read back as its canonical lexical form, item by item and field by field.
    private func lexicalOf(_ value: Any) -> Any {
        switch value {
        case let items as [Any]: return items.map(lexicalOf)
        case let map as [String: Any]: return map.mapValues(lexicalOf)
        case let n as Int64: return String(n)
        case let n as UInt64: return String(n)
        case let n as JSONNumber: return n.token
        default: return value
        }
    }

    /// This port's type for a value, from its canonical lexical form, or the
    /// lexical form itself where the value doesn't fit the type.
    private func exactValue(_ field: String, _ lexical: Any) -> Any {
        if let items = lexical as? [Any] { return items.map { exactValue(field, $0) } }
        if let map = lexical as? [String: Any] { return map }
        let text = lexical as! String
        if field == "long" { return Int64(text) ?? text }
        if field == "unsignedLong" { return UInt64(text) ?? text }
        if Self.narrowFields.contains(field) { return Int64(text) ?? text }
        return text
    }

    private func expectRefusal(_ id: String, _ body: () throws -> Any) {
        XCTAssertThrowsError(try body(), "[\(id)] expected a refusal") { error in
            XCTAssertTrue("\(error)".hasSuffix("[json-number-form]"), "[\(id)] refused for another reason: \(error)")
        }
    }

    func testJSONNumberVectors() throws {
        let data = try Data(contentsOf: vectorsURL("codec-vectors-json-numbers.json"))
        guard let doc = try parseJSON(data) as? [String: Any],
              let schemaDict = doc["schema"] as? [String: Any],
              let cls = doc["class"] as? String,
              let reads = doc["readCases"] as? [[String: Any]],
              let writes = doc["writeCases"] as? [[String: Any]] else {
            throw CodecError("vectors codec-vectors-json-numbers.json: unexpected shape")
        }
        let schema = try CodecSchema.fromJSON(try writeJSON(schemaDict))
        XCTAssertFalse(reads.isEmpty)
        XCTAssertFalse(writes.isEmpty)

        for c in reads {
            let id = c["id"] as! String
            let field = c["field"] as! String
            let text = "{\"$type\": \(try writeJSON(cls)), \(try writeJSON(field)): \(c["json"] as! String)}"
            let node = try parseJSON(text) as! [String: Any]
            if c["expectError"] as? Bool == true {
                expectRefusal(id) { try deserialize(node, schema: schema) }
                continue
            }
            let got = try deserialize(node, schema: schema)
            XCTAssertTrue(jsonEqual(lexicalOf(got[field]!), c["expected"]!), "[\(id)] got \(got[field]!)")
        }

        for c in writes {
            let id = c["id"] as! String
            let field = c["field"] as! String
            let node: [String: Any] = ["$type": cls, field: exactValue(field, c["value"]!)]
            if c["expectError"] as? Bool == true {
                expectRefusal(id) { try serialize(node, schema: schema) }
                continue
            }
            let got = try serialize(node, schema: schema)
            let expected = try parseJSON(c["json"] as! String)
            XCTAssertTrue(jsonEqual(got[field]!, expected), "[\(id)] got \(got[field]!)")
        }

        // A JSON number is judged from its token, so one a double would round to a whole number isn't taken for it.
        let edge = try parseJSON("{\"$type\": \(try writeJSON(cls)), \"integer\": 1.0000000000000000001}") as! [String: Any]
        expectRefusal("integer-number-not-whole-past-double-precision") { try deserialize(edge, schema: schema) }
    }
}

// The Codable binding of the JSON forms (runtime#54): each read and write case
// of the shared vectors through JSONDecoder and JSONEncoder, with each field
// typed as a generated struct types it. Our types refuse with
// [json-number-form]; Int32 and the rest refuse with Codable's own error,
// which the forms ask for.
final class JSONFormBindingTests: XCTestCase {
    private struct Field<T: Codable>: Codable { let v: T }

    private struct Amount: Codable { let value: KanonakDecimal }

    private struct Unit: Error, CustomStringConvertible {
        let description: String
    }

    private func read<T: Codable>(_ type: T.Type, _ json: String) throws -> T {
        try JSONDecoder().decode(Field<T>.self, from: Data("{\"v\": \(json)}".utf8)).v
    }

    private func written<T: Codable>(_ value: T) throws -> Any {
        (try parseJSON(try JSONEncoder().encode(Field(v: value))) as! [String: Any])["v"]!
    }

    private func narrow<T: FixedWidthInteger>(_ type: T.Type, _ text: String) throws -> T {
        guard let n = T(text) else { throw Unit(description: "\(text) does not fit \(T.self)") }
        return n
    }

    /// A field's JSON read into the type a generated struct gives it, as each
    /// value's canonical lexical form, and whether the type is one of ours.
    private func readCase(_ field: String, _ json: String) throws -> (lexical: Any, ours: Bool) {
        switch field {
        case "integer": return (try read(KanonakInteger<XsdInteger>.self, json).description, true)
        case "nonNegativeInteger": return (try read(KanonakInteger<NonNegativeInteger>.self, json).description, true)
        case "positiveInteger": return (try read(KanonakInteger<PositiveInteger>.self, json).description, true)
        case "nonPositiveInteger": return (try read(KanonakInteger<NonPositiveInteger>.self, json).description, true)
        case "negativeInteger": return (try read(KanonakInteger<NegativeInteger>.self, json).description, true)
        case "long": return (try read(KanonakLong.self, json).description, true)
        case "unsignedLong": return (try read(KanonakUnsignedLong.self, json).description, true)
        case "decimal": return (try read(KanonakDecimal.self, json).description, true)
        case "int": return (String(try read(Int32.self, json)), false)
        case "short": return (String(try read(Int16.self, json)), false)
        case "byte": return (String(try read(Int8.self, json)), false)
        case "unsignedInt": return (String(try read(UInt32.self, json)), false)
        case "unsignedShort": return (String(try read(UInt16.self, json)), false)
        case "unsignedByte": return (String(try read(UInt8.self, json)), false)
        case "counts": return (try read([KanonakInteger<XsdInteger>].self, json).map { $0.digits }, true)
        case "amount": return (["value": try read(Amount.self, json).value.digits], true)
        default: throw Unit(description: "no binding type for field \(field)")
        }
    }

    /// A write case's value, made from its canonical lexical form into the
    /// field's type, as JSONEncoder writes it; or the refusal when the type
    /// can't hold it.
    private func writeCase(_ field: String, _ value: Any) throws -> (json: Any, ours: Bool) {
        let text = value as? String ?? ""
        switch field {
        case "integer": return (try written(try KanonakInteger<XsdInteger>(text)), true)
        case "nonNegativeInteger": return (try written(try KanonakInteger<NonNegativeInteger>(text)), true)
        case "positiveInteger": return (try written(try KanonakInteger<PositiveInteger>(text)), true)
        case "long": return (try written(try KanonakLong(text)), true)
        case "unsignedLong": return (try written(try KanonakUnsignedLong(text)), true)
        case "decimal": return (try written(try KanonakDecimal(text)), true)
        case "int": return (try written(try narrow(Int32.self, text)), false)
        case "byte": return (try written(try narrow(Int8.self, text)), false)
        case "unsignedShort": return (try written(try narrow(UInt16.self, text)), false)
        case "counts":
            return (try written(try (value as! [Any]).map { try KanonakInteger<XsdInteger>($0 as! String) }), true)
        case "amount":
            let lexical = (value as! [String: Any])["value"] as! String
            return (try written(Amount(value: try KanonakDecimal(lexical))), true)
        default: throw Unit(description: "no binding type for field \(field)")
        }
    }

    private func expectRefusal(_ id: String, ours: Bool, _ body: () throws -> Any) {
        XCTAssertThrowsError(try body(), "[\(id)] expected a refusal") { error in
            if ours {
                XCTAssertTrue("\(error)".contains("[json-number-form]"), "[\(id)] refused for another reason: \(error)")
            }
        }
    }

    private func isOurs(_ field: String) -> Bool {
        !["int", "short", "byte", "unsignedInt", "unsignedShort", "unsignedByte"].contains(field)
    }

    func testJSONFormBindingVectors() throws {
        let data = try Data(contentsOf: vectorsURL("codec-vectors-json-numbers.json"))
        guard let doc = try parseJSON(data) as? [String: Any],
              let reads = doc["readCases"] as? [[String: Any]],
              let writes = doc["writeCases"] as? [[String: Any]] else {
            throw CodecError("vectors codec-vectors-json-numbers.json: unexpected shape")
        }
        XCTAssertFalse(reads.isEmpty)
        XCTAssertFalse(writes.isEmpty)

        for c in reads {
            let id = c["id"] as! String
            let field = c["field"] as! String
            let json = c["json"] as! String
            if c["expectError"] as? Bool == true {
                expectRefusal(id, ours: isOurs(field)) { try readCase(field, json).lexical }
                continue
            }
            do {
                let got = try readCase(field, json).lexical
                XCTAssertTrue(jsonEqual(got, c["expected"]!), "[\(id)] got \(got)")
            } catch {
                XCTFail("[\(id)] refused: \(error)")
            }
        }

        for c in writes {
            let id = c["id"] as! String
            let field = c["field"] as! String
            if c["expectError"] as? Bool == true {
                expectRefusal(id, ours: isOurs(field)) { try writeCase(field, c["value"]!).json }
                continue
            }
            do {
                let got = try writeCase(field, c["value"]!).json
                XCTAssertTrue(jsonEqual(got, try parseJSON(c["json"] as! String)), "[\(id)] got \(got)")
            } catch {
                XCTFail("[\(id)] refused: \(error)")
            }
        }
    }

    // Swift's `==` calls these two names equal, so a dictionary holds one of them.
    func testTwoNamesADictionaryCannotTellApartAreRefused() throws {
        XCTAssertThrowsError(try parseJSON("{\"caf\u{e9}\": 1, \"cafe\u{301}\": 2}"))
        XCTAssertEqual((try parseJSON("{\"caf\u{e9}\": 1, \"caf\u{e9}\": 2}") as? [String: Any])?.count, 1)
    }

    func testTypesAreComparedCharacterByCharacter() throws {
        let types = ["example.com/cafes@1.0.0/Cafe\u{301}", "example.com/cafes@1.0.0/Caf\u{e9}"]
        XCTAssertEqual(try validatedTypes(["$type": types[0], "$types": types], where: "test")?.count, 2)
        XCTAssertThrowsError(try validatedTypes(["$type": types[0], "$types": ["example.com/a@1.0.0/B", types[1]]], where: "test"))
    }

    func testANumberIsReadExactly() throws {
        for json in ["1.0000000000000000001", "1.00000000000000000000000000001", "1e-500"] {
            expectRefusal("integer-number-not-whole \(json)", ours: true) {
                try read(KanonakInteger<XsdInteger>.self, json)
            }
        }
        XCTAssertEqual(try read(KanonakInteger<XsdInteger>.self, "-0.0").digits, "0")
    }

    func testTheCaseThatAskedForIt() throws {
        struct Restriction: Codable { let cardinality: KanonakInteger<NonNegativeInteger> }
        let got = try JSONDecoder().decode(Restriction.self, from: Data("{\"cardinality\": \"1\"}".utf8))
        XCTAssertEqual(got.cardinality.digits, "1")
        XCTAssertEqual(String(decoding: try JSONEncoder().encode(got), as: UTF8.self), "{\"cardinality\":\"1\"}")
    }

    func testAnOptionalFieldReadsNullAndAbsenceAsNil() throws {
        struct Holder: Codable { let count: KanonakInteger<XsdInteger>? }
        XCTAssertNil(try JSONDecoder().decode(Holder.self, from: Data("{\"count\": null}".utf8)).count)
        XCTAssertNil(try JSONDecoder().decode(Holder.self, from: Data("{}".utf8)).count)
    }

    func testAnIntegerIsMadeFromAnyBinaryIntegerInsideItsRange() throws {
        XCTAssertEqual(try KanonakInteger<XsdInteger>(UInt64.max).digits, "18446744073709551615")
        XCTAssertEqual(try written(try KanonakInteger<NonNegativeInteger>(0)) as? String, "0")
        expectRefusal("positiveInteger-zero-from-an-Int", ours: true) { try KanonakInteger<PositiveInteger>(0) }
        XCTAssertEqual(try KanonakInteger<XsdInteger>("+007"), try KanonakInteger<XsdInteger>(7))
        XCTAssertEqual(try written(KanonakLong(Int64.min)) as? String, "-9223372036854775808")
    }
}
