// The generic, ontology-independent Kanonak codec runtime (Swift port). Given
// a CodecSchema (the per-package metadata a generated SDK embeds) and a set of
// typed nodes, it builds the canonical input model and content-addresses it
// via KanonakCanonical — the same content-form the TypeScript/Python
// references and the `kanonak hash` CLI produce. It also (de)serializes the
// normalized-JSON wire form.
//
// A node is a plain [String: Any] (the $-envelope plus fields keyed as its
// class's props are). Values: String, Bool, JSONNumber (lexical-preserving —
// what parseJSON produces), Int/Int64/Double for programmatic construction,
// [Any] for lists, [String: Any] for references/embeddeds, NSNull for null.

import Foundation
import KanonakCanonical

public struct CodecError: Error, CustomStringConvertible {
    public let message: String
    public init(_ message: String) { self.message = message }
    public var description: String { message }
}

// ---------------------------------------------------------------------------
// Schema
// ---------------------------------------------------------------------------

/// A single modeled property of a class. `range` is the range class's URI —
/// present for object props; maps an embedded value's fields when the embedded
/// carries no explicit $type (inference only, never materialized as a statement).
public struct CodecProp: Decodable {
    public let predicate: String
    public let kind: String // "datatype" | "object"
    public let datatype: String?
    public let range: String?

    public init(predicate: String, kind: String, datatype: String? = nil, range: String? = nil) {
        self.predicate = predicate
        self.kind = kind
        self.datatype = datatype
        self.range = range
    }
}

/// A modeled type: its URI and its properties keyed by wire field name, a
/// property's local name or, where the class holds two properties of one local
/// name, the versionless URI of each but the one declared by the package of the
/// class where the two first meet (runtime#81).
public struct CodecClass: Decodable {
    public let typeUri: String
    public let props: [String: CodecProp]
    /// Every superclass of the class, transitively, by durable VERSIONED URI
    /// (0.6.1, runtime#28) — what lets `typeMatches` accept a subclass node for
    /// a superclass check (an `Application` check accepts a
    /// `TerminalApplication`). Optional and additive: a schema without it
    /// decodes to nil, and canonicalization never reads it. Absent, a type
    /// match is by the class itself only — stricter, never looser.
    public let ancestors: [String]?

    public init(typeUri: String, props: [String: CodecProp], ancestors: [String]? = nil) {
        self.typeUri = typeUri
        self.props = props
        self.ancestors = ancestors
    }
}

/// One member of a closed set of named individuals. A struct even when `label`
/// is its only field, so a later addition (an ordered scale's dominates
/// closure, runtime#16) stays additive rather than a breaking shape change.
public struct CodecEnumMember: Decodable {
    /// The member's own label - the ontology's, read through the same predicate
    /// `labelPredicate` names. Display-lens resolution is a RENDERING concern
    /// and deliberately not here.
    public let label: String?

    public init(label: String? = nil) {
        self.label = label
    }
}

/// A closed set of named individuals - the metadata that lets a consumer
/// holding only the schema resolve a member URI it received on the wire, with
/// no generated SDK for the declaring package.
///
/// Carried, never enforced. A prop ranged at an enumeration in ANOTHER package
/// has no entry here (`classes` and `enums` both describe the SDK's OWN
/// package), so a codec that validated a `$ref` against these members would
/// false-reject valid cross-package data. Absence means "not mine", never
/// "invalid".
///
/// What makes a set closed is the PRODUCER's decision, taken in the ontology
/// and resolved by the schema layer above; this runtime carries the outcome and
/// names no vocabulary term.
public struct CodecEnum: Decodable {
    /// The enumeration class's durable URI - the same key form `classes` uses.
    public let typeUri: String
    /// Members keyed by durable VERSIONED URI (publisher/package@version/name),
    /// byte-identical to what the wire carries as {"$ref": ...}. A versionless
    /// key would look right and miss every lookup, so the formation is an
    /// invariant, not a convention. The local name is NOT duplicated as a key:
    /// derive it from the URI with canonical's local-name parser (runtime#17).
    public let members: [String: CodecEnumMember]

    public init(typeUri: String, members: [String: CodecEnumMember]) {
        self.typeUri = typeUri
        self.members = members
    }
}

/// The per-package metadata a generated SDK embeds.
public struct CodecSchema: Decodable {
    public let typePredicate: String
    public let labelPredicate: String
    public let packageTypeUri: String
    public let classes: [String: CodecClass]
    /// Closed sets of named individuals keyed by durable type URI (0.5.0,
    /// runtime#21). Optional, so it is additive: a schema written before this
    /// field decodes to nil. Canonicalization-INERT - content hashes are
    /// unchanged by its presence, which the enums vectors pin rather than
    /// assert. An entry here does NOT require a twin in `classes`: a `classes`
    /// entry is needed only when instances of that class are emitted as NODES,
    /// which an enumeration's members are not. That absence is load-bearing -
    /// it is what makes an embedded value on an enum-ranged property fail
    /// loudly instead of being mapped as if it were a resource.
    public let enums: [String: CodecEnum]?

    public init(typePredicate: String, labelPredicate: String, packageTypeUri: String,
                classes: [String: CodecClass], enums: [String: CodecEnum]? = nil) {
        self.typePredicate = typePredicate
        self.labelPredicate = labelPredicate
        self.packageTypeUri = packageTypeUri
        self.classes = classes
        self.enums = enums
    }

    public static func fromJSON(_ json: String) throws -> CodecSchema {
        try JSONDecoder().decode(CodecSchema.self, from: Data(json.utf8))
    }

    /// Merge the imported SDKs' generated codec schemas into this one
    /// (transitively, by induction) — durable versioned URIs make the merge
    /// collision-free, so mixed-package graphs hash through this one codec
    /// with no consumer-side schema merging. Own classes win: this package is
    /// authoritative for its own URIs.
    public func merging(imports: [CodecSchema]) -> CodecSchema {
        var merged: [String: CodecClass] = [:]
        for imported in imports {
            merged.merge(imported.classes) { _, new in new }
        }
        merged.merge(classes) { _, own in own }
        // Enumerations merge on the same "own wins" rule. Omitting them here
        // would drop `enums` on every mixed-package graph - the merge rebuilds
        // the schema, so a field this method does not carry is a field that
        // silently disappears.
        var mergedEnums: [String: CodecEnum] = [:]
        for imported in imports {
            if let e = imported.enums { mergedEnums.merge(e) { _, new in new } }
        }
        if let ownEnums = enums { mergedEnums.merge(ownEnums) { _, mine in mine } }
        return CodecSchema(typePredicate: typePredicate, labelPredicate: labelPredicate,
                           packageTypeUri: packageTypeUri, classes: merged,
                           enums: mergedEnums.isEmpty ? nil : mergedEnums)
    }
}

/// Identifies the package being built/hashed.
public struct PackageContext {
    public let publisher: String
    public let packageName: String
    public let version: String
    public let label: String?

    public init(publisher: String, packageName: String, version: String, label: String? = nil) {
        self.publisher = publisher
        self.packageName = packageName
        self.version = version
        self.label = label
    }
}

// ---------------------------------------------------------------------------
// Class lookup across compatible versions (runtime#28)
// ---------------------------------------------------------------------------

/// A coordinate's versionless key and version, or nil when the string is not a
/// STRICTLY well-formed coordinate or carries no version (never throws).
private func versionedCoordinate(_ uri: String) -> (key: String, version: CoordinateVersion)? {
    guard let c = try? parseCoordinate(uri), let version = c.version else { return nil }
    return ("\(c.publisher)/\(c.package)/\(c.name)", version)
}

/// Whether a schema key may be the entry `key` names, at some version, told
/// from its bytes alone: parsing every key of the schema for each value written
/// at an earlier version made a read's cost grow with it (runtime#160).
private func mayBeNamed(_ uri: String, _ key: String) -> Bool {
    let uri = uri.utf8, key = key.utf8
    guard let slash = key.lastIndex(of: UInt8(ascii: "/")) else { return false }
    let package = key[..<slash], slashName = key[slash...]
    return uri.starts(with: package) && uri.dropFirst(package.count).first == UInt8(ascii: "@")
        && uri.suffix(slashName.count).elementsEqual(slashName)
}

/// The versionless identity of a coordinate (versioned or not), or nil when
/// the string is not one.
private func identityOf(_ uri: String) -> String? {
    try? versionlessKey(uri)
}

private func isNewer(_ a: CoordinateVersion, than b: CoordinateVersion) -> Bool {
    (a.major, a.minor, a.patch) > (b.major, b.minor, b.patch)
}

private func formatVersion(_ v: CoordinateVersion) -> String {
    "\(v.major).\(v.minor).\(v.patch)"
}

/// THE class lookup (runtime#28). A node is typed with the version of the
/// class its producer's import resolved to; a codec generated from a later
/// COMPATIBLE version of the same package must still read it. So: the exact
/// versioned key first, then the class with the same publisher, package and
/// name whose version can read the written one — `isReadableBy` from
/// KanonakCanonical, the protocol's single compatibility rule, pinned in every
/// port. When nothing matches, the error says why, ending in a bracketed kind
/// the conformance vectors pin: `[unknown-type]`, `[newer-version]` (the data
/// may use terms this schema lacks), `[other-major]`, or `[other-minor-line]`
/// (below 1.0.0 the minor is the incompatible line).
func classFor(_ schema: CodecSchema, _ typeUri: String) -> Result<CodecClass, CodecError> {
    if let exact = schema.classes.value(spelled: typeUri) { return .success(exact) }
    let unknown = CodecError("no schema for type \(typeUri) [unknown-type]")
    guard let written = versionedCoordinate(typeUri) else { return .failure(unknown) }

    var readable: (cls: CodecClass, version: CoordinateVersion)?
    var nearest: CoordinateVersion?
    for (uri, cls) in schema.classes {
        guard mayBeNamed(uri, written.key), let c = versionedCoordinate(uri), spelledAlike(c.key, written.key) else { continue }
        if isReadableBy(written.version, c.version) {
            if readable.map({ isNewer(c.version, than: $0.version) }) ?? true {
                readable = (cls: cls, version: c.version)
            }
        } else if nearest.map({ isNewer(c.version, than: $0) }) ?? true {
            nearest = c.version
        }
    }
    if let found = readable { return .success(found.cls) }
    guard let r = nearest else { return .failure(unknown) }
    return .failure(CodecError(incompatibleVersion(typeUri, written.version, r)))
}

private func incompatibleVersion(_ typeUri: String, _ w: CoordinateVersion, _ r: CoordinateVersion) -> String {
    let ws = formatVersion(w), rs = formatVersion(r)
    if w.major != r.major {
        return "\(typeUri) is written at \(ws), a different major version than this codec's schema (\(rs)) "
            + "[other-major]"
    }
    if w.major == 0 && w.minor != r.minor {
        return "\(typeUri) is written at \(ws); below 1.0.0 a different minor is a different version line "
            + "than this codec's schema (\(rs)) [other-minor-line]"
    }
    return "\(typeUri) is written at \(ws), newer than this codec's schema (\(rs)); upgrade the codec to "
        + "read it [newer-version]"
}

/// The class to HASH a node or embedded value with: the exact versioned class
/// only. A content hash is computed over the producer's predicate and type
/// URIs, versions included, so a node written at an earlier compatible version
/// cannot be re-hashed with a later schema — its predicates would carry the
/// later version and the hash would differ. When only a compatible class
/// exists, say so (`[hash-needs-exact-version]`) rather than produce a
/// different hash or the bare "no schema" error.
private func hashClassFor(_ schema: CodecSchema, _ typeUri: String, _ what: String) throws -> CodecClass {
    if let exact = schema.classes.value(spelled: typeUri) { return exact }
    if case .success(let cls) = classFor(schema, typeUri) {
        throw CodecError(
            "codec: cannot hash \(what) \(typeUri): this codec's schema has it at \(cls.typeUri), and a content "
            + "hash is computed with the producer's schema version — hashing needs the exact class "
            + "[hash-needs-exact-version]")
    }
    throw CodecError("codec: no schema for \(what) \(typeUri) [unknown-type]")
}

/// Whether a node is an instance of the class `classUri` — what a generated
/// type guard asks (runtime#28). Each of the node's types (`$types`, else its
/// `$type`) is resolved through the same compatible lookup `deserialize` uses,
/// so a node written at an earlier compatible version satisfies the later
/// version's guard; it matches when that class IS `classUri` or has it among
/// its `ancestors`. Classes compare by versionless identity. A type this
/// schema cannot read (unknown, newer, another major) never matches. Throws
/// when `classUri` is not a class coordinate.
public func typeMatches(_ node: [String: Any], classUri: String, schema: CodecSchema) throws -> Bool {
    var members: [String] = []
    if let raw = node["$types"], !(raw is NSNull) {
        guard let list = raw as? [Any] else {
            throw CodecError("codec: typeMatches: $types must be a list of type URIs")
        }
        for item in list {
            guard let member = item as? String else {
                throw CodecError("codec: typeMatches: $types must be a list of type URIs")
            }
            members.append(member)
        }
    } else if let primary = node["$type"] as? String, !primary.isEmpty {
        members = [primary]
    }
    return try typeMatches(members: members, classUri: classUri, schema: schema)
}

/// `typeMatches` for a typed instance: the same question over its envelope's
/// `types`, else its `type` — what a generated type guard calls.
public func typeMatches(_ node: KanonakNode, classUri: String, schema: CodecSchema) throws -> Bool {
    var members: [String] = []
    if let types = node.types {
        members = types
    } else if let primary = node.type, !primary.isEmpty {
        members = [primary]
    }
    return try typeMatches(members: members, classUri: classUri, schema: schema)
}

/// The one type-match walk over a node's type members, shared by the
/// dictionary and typed surfaces.
private func typeMatches(members: [String], classUri: String, schema: CodecSchema) throws -> Bool {
    guard let target = identityOf(classUri) else {
        throw CodecError("codec: typeMatches: '\(classUri)' is not a class coordinate")
    }
    for member in members {
        guard case .success(let cls) = classFor(schema, member) else { continue }
        if ([cls.typeUri] + (cls.ancestors ?? [])).contains(where: { identityOf($0).map { spelledAlike($0, target) } ?? false }) {
            return true
        }
    }
    return false
}

/// An enumeration member found by `enumMember`.
public struct EnumMemberMatch {
    /// The enumeration class's durable URI (its key in `schema.enums`).
    public let enumType: String
    /// The member's durable URI as this schema keys it.
    public let uri: String
    public let member: CodecEnumMember

    public init(enumType: String, uri: String, member: CodecEnumMember) {
        self.enumType = enumType
        self.uri = uri
        self.member = member
    }
}

/// The enumeration member a `{"$ref": …}` names (runtime#28): the exact
/// versioned key first, then the same member at a version that can read the
/// written one — so a member referenced at an earlier compatible version of
/// the package resolves against a later schema. nil when this schema has no
/// such member, which, as for `enums` itself, means "not mine", never
/// "invalid".
public func enumMember(_ ref: String, schema: CodecSchema) -> EnumMemberMatch? {
    let enums = schema.enums ?? [:]
    for (enumType, e) in enums {
        if let member = e.members.value(spelled: ref) { return EnumMemberMatch(enumType: enumType, uri: ref, member: member) }
    }
    guard let written = versionedCoordinate(ref) else { return nil }
    var best: (match: EnumMemberMatch, version: CoordinateVersion)?
    for (enumType, e) in enums {
        for (uri, member) in e.members {
            guard mayBeNamed(uri, written.key), let c = versionedCoordinate(uri), spelledAlike(c.key, written.key) else { continue }
            guard isReadableBy(written.version, c.version) else { continue }
            if best.map({ isNewer(c.version, than: $0.version) }) ?? true {
                best = (match: EnumMemberMatch(enumType: enumType, uri: uri, member: member), version: c.version)
            }
        }
    }
    return best?.match
}

// ---------------------------------------------------------------------------
// $types validation
// ---------------------------------------------------------------------------

// The $-envelope keys excluded from statement/field emission. $name carries an
// embedded value's authored dict-key — hash-relevant. $types carries a
// multi-typed node's FULL type set.
private let envelopeKeys: Set<String> = ["$type", "$types", "$id", "$name", "$contentHash", "$version", "$extra"]

/// Validate a node-or-embedded's $types envelope and return the validated set,
/// or nil when the node is single-typed. Invariants: sorted by UTF-8 bytes, at
/// least two members, no duplicates, and $type (the dispatch key) a member.
/// Enforced wherever the envelope is touched — serialize, deserialize, and
/// canonicalization — so a producer fails at emit time and a reader never
/// masks a nondeterministic emitter by silently repairing the set.
func validatedTypes(_ m: [String: Any], where context: String) throws -> [String]? {
    guard let raw = m["$types"], !(raw is NSNull) else { return nil }
    guard let list = raw as? [Any] else {
        throw CodecError("codec: \(context): $types must be a list of non-empty type URIs")
    }
    var types: [String] = []
    for item in list {
        guard let s = item as? String, !s.isEmpty else {
            throw CodecError("codec: \(context): $types must be a list of non-empty type URIs")
        }
        types.append(s)
    }
    if types.count < 2 {
        throw CodecError(
            "codec: \(context): $types with \(types.count) member(s) is forbidden — a single-typed node carries "
            + "only $type (a second encoding of the same content would be hash-ambiguous)")
    }
    for i in 1..<types.count {
        if spelledAlike(types[i - 1], types[i]) {
            throw CodecError("codec: \(context): $types carries duplicate member \(types[i])")
        }
        if utf8OrderedAfter(types[i - 1], types[i]) {
            throw CodecError(
                "codec: \(context): $types is not sorted by UTF-8 bytes (\(types[i - 1]) sorts after \(types[i])) — "
                + "ordering is the producer's job, never the reader's")
        }
    }
    let primary = m["$type"] as? String ?? ""
    if !primary.isEmpty, types.contains(where: { spelledAlike($0, primary) }) { return types }
    throw CodecError("codec: \(context): $type (\"\(primary)\") must be present and a member of $types")
}

/// Whether two texts are the same characters. Swift's `==` also calls `é` and `e` with an accent after it equal.
func spelledAlike(_ a: String, _ b: String) -> Bool { a.utf8.elementsEqual(b.utf8) }

extension Dictionary where Key == String {
    /// The value whose key is spelled as `name` is.
    func value(spelled name: String) -> Value? {
        index(forKey: name).flatMap { spelledAlike(self[$0].key, name) ? self[$0].value : nil }
    }
}

private func utf8OrderedAfter(_ a: String, _ b: String) -> Bool {
    // a > b in UTF-8 byte order.
    let ab = [UInt8](a.utf8), bb = [UInt8](b.utf8)
    for (x, y) in zip(ab, bb) where x != y { return x > y }
    return ab.count > bb.count
}

/// Recursively validate every $types envelope in a wire value (the node itself
/// and any embedded node at any depth). Shared by serialize (the producer
/// fails at emit time) and deserialize (the strict reader rejects, never repairs).
func assertTypesEnvelopes(_ value: Any, where context: String) throws {
    if let list = value as? [Any] {
        for (i, item) in list.enumerated() {
            try assertTypesEnvelopes(item, where: "\(context)[\(i)]")
        }
        return
    }
    if let m = value as? [String: Any] {
        if m["$types"] != nil {
            _ = try validatedTypes(m, where: context)
        }
        for (key, item) in m where key != "$types" {
            try assertTypesEnvelopes(item, where: "\(context).\(key)")
        }
    }
}

// ---------------------------------------------------------------------------
// Reference-value validation
// ---------------------------------------------------------------------------

/// Every reference value ({"$ref": uri}) in a wire value, at any depth, must
/// address a NAMED resource: publisher/package[@version]/name, no URI fragment
/// (runtime#6). Fragments address embedded resources for navigation and
/// deep-linking; they are not part of the reference graph, and accepting one
/// here would establish that capability by accident. Shared by serialize,
/// deserialize and canonicalization, so all three reject the same input.
func assertReferenceValues(_ value: Any, where context: String) throws {
    if let list = value as? [Any] {
        for (i, item) in list.enumerated() {
            try assertReferenceValues(item, where: "\(context)[\(i)]")
        }
        return
    }
    if let m = value as? [String: Any] {
        if let uri = m["$ref"] as? String {
            try assertNamedReference(uri, where: context)
        }
        for (key, item) in m {
            try assertReferenceValues(item, where: "\(context).\(key)")
        }
    }
}

private func assertNamedReference(_ uri: String, where context: String) throws {
    if uri.unicodeScalars.contains("#") {
        throw CodecError(
            "codec: \(context): reference value '\(uri)' contains a URI fragment. A reference addresses a named "
            + "resource (publisher/package[@version]/name); fragments are a navigation convention, not "
            + "part of the reference graph [fragment-reference]")
    }
}

// ---------------------------------------------------------------------------
// Canonicalization
// ---------------------------------------------------------------------------

/// Past any exponent a double reaches, so a number's plain digits stay short.
private let maxExponent = 400

/// A number's value in canonical plain digits, whatever way its token writes
/// it: `5.0` is `5`, `8E+2` is `800`.
private func plainDigits(_ token: String) -> String? {
    var rest = Substring(token)
    let sign = rest.hasPrefix("-") ? "-" : ""
    rest = rest.dropFirst(sign.count)
    var shift = 0
    if let e = rest.firstIndex(where: { $0 == "e" || $0 == "E" }) {
        guard let exponent = Int(rest[rest.index(after: e)...]) else { return nil }
        shift = exponent
        rest = rest[..<e]
    }
    let parts = rest.split(separator: ".", omittingEmptySubsequences: false)
    guard (-maxExponent...maxExponent).contains(shift), parts.count <= 2, let whole = parts.first, !whole.isEmpty,
          parts.allSatisfy({ $0.utf8.allSatisfy { (0x30...0x39).contains($0) } }) else { return nil }
    let zeros = { (count: Int) in String(repeating: "0", count: max(0, count)) }
    let digits = Array(zeros(-shift) + String(whole) + String(parts.count == 2 ? parts[1] : "") + zeros(shift))
    let point = whole.count + max(0, shift)
    return try? canonicalDecimal(sign + String(digits[..<point]) + "." + String(digits[point...]))
}

/// The shortest plain digits that read back as the double nearest a number,
/// which is all most JSON readers keep of it.
private func doubleDigits(_ token: String) -> String? {
    (try? canonicalDouble(token)).flatMap(plainDigits)
}

/// The text a scalar is hashed as. A string is its own text, and a double or
/// float the token its carrier reads. Any other number is hashed by its value,
/// where its datatype is an integer, a decimal, or one this library doesn't
/// know, so every language hashes `5.0` as `5`. A datatype known to hold no
/// number refuses one, and every datatype refuses what isn't a scalar, rather
/// than hash a language's own way of writing it (runtime#136, runtime#102).
private func lexical(_ prop: CodecProp, _ carrier: Carrier?, _ value: Any) throws -> String {
    let number: String
    switch value {
    case let b as Bool: return b ? "true" : "false"
    case let s as String: return s
    case let n as JSONNumber: number = n.token
    case let n as Int: number = String(n)
    case let n as Int64: number = String(n)
    case let n as UInt64: number = String(n)
    case let d as Double: number = ecmaScriptDoubleToken(d)
    default:
        throw CodecError(
            "codec: \(prop.predicate): a value of \(prop.datatype ?? "no datatype") is a string, a number or a "
            + "boolean, got \(type(of: value)) [not-a-scalar]")
    }
    switch carrier {
    case .double, .float: return number
    case nil, .integer, .decimal:
        guard let digits = plainDigits(number), carrier != nil || digits == doubleDigits(number) else {
            throw CodecError("codec: \(prop.predicate): a double doesn't hold \(number); pass its text [unsafe-number]")
        }
        return digits
    default:
        throw CodecError(
            "codec: \(prop.predicate): \(prop.datatype ?? "no datatype") holds no number, got \(number); pass its "
            + "text [number-in-text]")
    }
}

/// Build a canonical Value for a single (non-list) raw field value.
private func canonicalValue(_ prop: CodecProp, _ raw: Any, _ schema: CodecSchema) throws -> Value {
    if prop.kind == "object" {
        // A node: a reference ({"$ref"}) or an embedded resource.
        guard let m = raw as? [String: Any] else {
            throw CodecError(
                "codec: object property \(prop.predicate) expects a reference ({\"$ref\": ...}) or an "
                + "embedded node (a dictionary), got \(type(of: raw)) [not-a-node]")
        }
        if let ref = m["$ref"] {
            guard let uri = ref as? String else {
                throw CodecError("codec: \(prop.predicate): $ref must be a string, got \(type(of: ref)) [not-a-scalar]")
            }
            return .ref(uri)
        }
        return try embeddedValue(prop, m, schema)
    }
    let carrier = prop.datatype.flatMap(carrierOf)
    let lex = try lexical(prop, carrier, raw)
    guard let carrier else { return .raw(lex) }
    return .typed(carrier: carrier, lexical: lex)
}

/// Canonicalize an embedded value: a dictionary with no $id, an optional $name
/// (the authored dict-key — hash-relevant), an optional $type, and
/// schema-mapped fields. An explicit $type emits a type statement inside the
/// embedded (hash-relevant even when it equals the range-derived type);
/// without it, fields map via the containing property's range and NO type
/// statement is emitted — range-derived typing is inference only.
private func embeddedValue(_ prop: CodecProp, _ m: [String: Any], _ schema: CodecSchema) throws -> Value {
    if m["$id"] != nil {
        throw CodecError(
            "codec: an embedded value under \(prop.predicate) must not carry $id — to point at a "
            + "named resource, pass a reference ({\"$ref\": ...})")
    }
    let types = try validatedTypes(m, where: "embedded value under \(prop.predicate)")
    let explicitType = m["$type"] as? String
    guard let clsUri = explicitType ?? prop.range else {
        throw CodecError(
            "codec: cannot map embedded value under \(prop.predicate): it carries no $type and the "
            + "property declares no range")
    }
    let cls = try hashClassFor(schema, clsUri, "embedded type")

    var stmts = try fieldStatements(m, cls, schema)
    if let types {
        // A multi-typed embedded ($types implies an explicit $type): one type
        // statement per member, in $types (UTF-8 sorted) order — all hash-relevant.
        for member in types {
            stmts.append(Statement(predicate: schema.typePredicate, value: .ref(member)))
        }
    } else if let explicitType {
        stmts.append(Statement(predicate: schema.typePredicate, value: .ref(explicitType)))
    }
    var name: String?
    if let n = m["$name"] as? String, !n.isEmpty { name = n }
    return .embedded(name: name, statements: stmts)
}

/// The canonical statements for one node-or-embedded's modeled fields plus its
/// $extra — everything except the type triple (subjects always carry one;
/// embeddeds only when explicitly typed).
private func fieldStatements(_ source: [String: Any], _ cls: CodecClass, _ schema: CodecSchema) throws -> [Statement] {
    var out: [Statement] = []

    for (key, raw) in source {
        if envelopeKeys.contains(key) || raw is NSNull { continue }
        guard let prop = cls.props.value(spelled: key) else {
            throw undeclaredStatement(cls, "\"\(key)\"")
        }
        if let list = raw as? [Any] {
            // An empty list contributes NO statement — absent and empty are
            // identical at the canonical layer (the wire serialize still
            // preserves the empty list).
            if list.isEmpty { continue }
            let items = try list.map { try canonicalValue(prop, $0, schema) }
            out.append(Statement(predicate: prop.predicate, value: .list(items)))
        } else {
            out.append(Statement(predicate: prop.predicate, value: try canonicalValue(prop, raw, schema)))
        }
    }

    // Open-world extras ride through serialize and deserialize, but this codec
    // can't type them, so it refuses to hash them rather than hash them as text.
    if let extra = source["$extra"] as? [String: Any] {
        for (predicate, raw) in extra {
            if raw is NSNull { continue }
            throw undeclaredStatement(cls, "$extra statement \(predicate)")
        }
    }
    return out
}

/// A codec holds one package's schema, so it can't know the range of a
/// predicate another package declares on its classes (open-world augmentation).
/// Hashing such a statement as untyped text would give a hash that differs from
/// `kanonak hash`'s without a word, so hashing refuses it, naming it
/// (`[hash-undeclared-statement]`). Serializing and deserializing carry it.
private func undeclaredStatement(_ cls: CodecClass, _ what: String) -> CodecError {
    CodecError(
        "codec: cannot hash \(cls.typeUri)'s \(what): this codec's schema doesn't declare it, so it can't type its "
        + "value. Hash it with the SDK, over the graph [hash-undeclared-statement]")
}

/// The canonical statements for one subject node: the rdf:type triple(s), then
/// its fields.
private func subjectStatements(_ node: [String: Any], _ schema: CodecSchema) throws -> [Statement] {
    var id = node["$id"] as? String ?? ""
    if id.isEmpty { id = "(no $id)" }
    let types = try validatedTypes(node, where: "node \(id)")
    try assertReferenceValues(node, where: "node \(id)")
    guard let typeUri = node["$type"] as? String, !typeUri.isEmpty else {
        throw CodecError("codec: node is missing $type")
    }
    let cls = try hashClassFor(schema, typeUri, "type")

    // The rdf:type triple(s) every subject carries: one per $types member for a
    // multi-typed node (in $types' UTF-8 sorted order), else the single $type.
    let members = types ?? [typeUri]
    var out = members.map { Statement(predicate: schema.typePredicate, value: .ref($0)) }
    out.append(contentsOf: try fieldStatements(node, cls, schema))
    return out
}

/// Build the canonical input model: a subject per node plus the synthesized
/// package-wrapper subject (raw label + Package type), exactly the subject set
/// `kanonak hash` produces for the equivalent authored package.
public func buildPackage(_ nodes: [[String: Any]], schema: CodecSchema, pkg: PackageContext) throws -> Package {
    var subjects: [Subject] = []
    subjects.reserveCapacity(nodes.count + 1)
    for node in nodes {
        guard let id = node["$id"] as? String, !id.isEmpty else {
            throw CodecError("codec: node is missing $id")
        }
        subjects.append(Subject(uri: id, statements: try subjectStatements(node, schema)))
    }

    let pkgUri = "\(pkg.publisher)/\(pkg.packageName)@\(pkg.version)/\(pkg.packageName)"
    var pkgStmts: [Statement] = []
    if let label = pkg.label {
        pkgStmts.append(Statement(predicate: schema.labelPredicate, value: .raw(label)))
    }
    pkgStmts.append(Statement(predicate: schema.typePredicate, value: .ref(schema.packageTypeUri)))
    subjects.append(Subject(uri: pkgUri, statements: pkgStmts))

    return Package(subjects: subjects)
}

/// The canonical form (the {subjects:[...]} JSON) of a package built from nodes.
public func canonicalForm(_ nodes: [[String: Any]], schema: CodecSchema, pkg: PackageContext) throws -> String {
    try KanonakCanonical.canonicalForm(buildPackage(nodes, schema: schema, pkg: pkg))
}

/// The sha256: content hash of a package built from nodes — matches `kanonak hash`.
public func contentHash(_ nodes: [[String: Any]], schema: CodecSchema, pkg: PackageContext) throws -> String {
    try KanonakCanonical.canonicalHash(buildPackage(nodes, schema: schema, pkg: pkg))
}

// ---------------------------------------------------------------------------
// Wire form
// ---------------------------------------------------------------------------

private func assertSerializable(_ node: [String: Any]) throws {
    var context = node["$id"] as? String ?? ""
    if context.isEmpty { context = node["$type"] as? String ?? "" }
    if context.isEmpty { context = "(node)" }
    try assertTypesEnvelopes(node, where: "serialize \(context)")
    try assertReferenceValues(node, where: "serialize \(context)")
}

func serializeNode(_ node: [String: Any]) throws -> [String: Any] {
    try assertSerializable(node)
    var out: [String: Any] = [:]
    for (key, val) in node {
        if key == "$extra" || val is NSNull { continue }
        out[key] = val
    }
    if let extra = node["$extra"] as? [String: Any] {
        for (key, val) in extra {
            if val is NSNull { continue }
            if out[key] == nil { out[key] = val }
        }
    }
    return out
}

func deserializeNode(_ jsonObj: [String: Any], schema: CodecSchema) throws -> [String: Any] {
    guard let typeUri = jsonObj["$type"] as? String else {
        throw CodecError("codec: cannot deserialize: missing string $type")
    }
    // Reader-side $types validation, at every depth: an unsorted / singleton /
    // duplicate / non-member set is REJECTED, never silently repaired —
    // determinism belongs to the producer, and a lenient reader would mask a
    // nondeterministic emitter.
    var context = jsonObj["$id"] as? String ?? ""
    if context.isEmpty { context = typeUri }
    try assertTypesEnvelopes(jsonObj, where: "deserialize \(context)")
    try assertReferenceValues(jsonObj, where: "deserialize \(context)")
    let cls: CodecClass
    switch classFor(schema, typeUri) {
    case .success(let found): cls = found
    case .failure(let lookup): throw CodecError("codec: cannot deserialize: \(lookup.message)")
    }

    var node: [String: Any] = ["$type": typeUri]
    var extra: [String: Any] = [:]
    for (key, val) in jsonObj {
        if key == "$type" { continue }
        if key.unicodeScalars.first == "$" || cls.props.value(spelled: key) != nil {
            node[key] = val
        } else {
            extra[key] = val
        }
    }
    if !extra.isEmpty { node["$extra"] = extra }
    return node
}

// ---------------------------------------------------------------------------
// The JSON forms of integer and decimal values (kanonak-protocol 4.11.0's
// numbers-in-json, runtime#54). A JSON number can't carry every integer or
// decimal exactly in every language, so a wide integer and a decimal travel as
// a string of their digits, and a reader refuses a number that may already
// have been rounded.
// ---------------------------------------------------------------------------

/// What a wide integer reads as here: its canonical digits, or the fixed-width
/// type that holds every value of `long` or `unsignedLong`.
private enum WideHolder {
    case digits, int64, uint64

    func holding(_ digits: String) -> Any {
        switch self {
        case .digits: return digits
        case .int64: return Int64(digits)!
        case .uint64: return UInt64(digits)!
        }
    }
}

/// How JSON carries a datatype's values: a wide integer as a string, read from
/// a string or a whole number within ±(2^53 − 1); a decimal as a string only; a
/// narrow integer as a number only. Each inside its datatype's range, bounds
/// given as canonical integer lexical forms.
private enum JSONNumberForm {
    case wide(min: String?, max: String?, holder: WideHolder)
    case decimal
    case narrow(min: Int64, max: Int64)
}

private let xsd = "kanonak.org/core-xsd"

private let jsonNumberForms: [String: JSONNumberForm] = [
    "\(xsd)/integer": .wide(min: nil, max: nil, holder: .digits),
    "\(xsd)/nonNegativeInteger": .wide(min: "0", max: nil, holder: .digits),
    "\(xsd)/positiveInteger": .wide(min: "1", max: nil, holder: .digits),
    "\(xsd)/nonPositiveInteger": .wide(min: nil, max: "0", holder: .digits),
    "\(xsd)/negativeInteger": .wide(min: nil, max: "-1", holder: .digits),
    "\(xsd)/long": .wide(min: String(Int64.min), max: String(Int64.max), holder: .int64),
    "\(xsd)/unsignedLong": .wide(min: "0", max: String(UInt64.max), holder: .uint64),
    "\(xsd)/decimal": .decimal,
    "\(xsd)/int": .narrow(min: Int64(Int32.min), max: Int64(Int32.max)),
    "\(xsd)/short": .narrow(min: Int64(Int16.min), max: Int64(Int16.max)),
    "\(xsd)/byte": .narrow(min: Int64(Int8.min), max: Int64(Int8.max)),
    "\(xsd)/unsignedInt": .narrow(min: 0, max: Int64(UInt32.max)),
    "\(xsd)/unsignedShort": .narrow(min: 0, max: Int64(UInt16.max)),
    "\(xsd)/unsignedByte": .narrow(min: 0, max: Int64(UInt8.max)),
]

private let maxSafeWhole = "9007199254740991"

private typealias NumberConversion = (CodecProp, JSONNumberForm, Any) throws -> Any

private func jsonNumberError(_ prop: CodecProp, _ why: String) -> CodecError {
    CodecError("codec: \(prop.predicate): \(why) [json-number-form]")
}

private func describeJSON(_ value: Any) -> String {
    if let s = value as? String { return "the string \"\(s)\"" }
    return "\(type(of: value)) \(value)"
}

/// Two canonical integer lexical forms compared by value: no leading zeros, so
/// a longer magnitude is the larger one.
private func compareCanonicalIntegers(_ a: String, _ b: String) -> Int {
    let aNegative = a.hasPrefix("-"), bNegative = b.hasPrefix("-")
    if aNegative != bNegative { return aNegative ? -1 : 1 }
    let am = aNegative ? String(a.dropFirst()) : a
    let bm = bNegative ? String(b.dropFirst()) : b
    let magnitude = am.count != bm.count ? (am.count < bm.count ? -1 : 1) : (am == bm ? 0 : (am < bm ? -1 : 1))
    return aNegative ? -magnitude : magnitude
}

private func inWideRange(_ prop: CodecProp, _ digits: String, _ min: String?, _ max: String?) throws -> String {
    if let min = min, compareCanonicalIntegers(digits, min) < 0 {
        throw jsonNumberError(prop, "\(digits) is outside \(prop.datatype ?? "its datatype")'s range")
    }
    if let max = max, compareCanonicalIntegers(digits, max) > 0 {
        throw jsonNumberError(prop, "\(digits) is outside \(prop.datatype ?? "its datatype")'s range")
    }
    return digits
}

private func inNarrowRange(_ prop: CodecProp, _ n: Int64, _ min: Int64, _ max: Int64) throws -> Int64 {
    guard n >= min && n <= max else {
        throw jsonNumberError(prop, "\(n) is outside \(prop.datatype ?? "its datatype")'s range")
    }
    return n
}

private func integerOfLexical(_ prop: CodecProp, _ lexical: String) throws -> String {
    do { return try canonicalInteger(lexical) } catch {
        throw jsonNumberError(prop, "\"\(lexical)\" is not an integer lexical form")
    }
}

private func decimalOfLexical(_ prop: CodecProp, _ lexical: String) throws -> String {
    do { return try canonicalDecimal(lexical) } catch {
        throw jsonNumberError(prop, "\"\(lexical)\" is not a decimal lexical form")
    }
}

/// A JSON number's value as canonical integer digits, when it is a whole
/// number within ±(2^53 − 1). It is judged from the token, never through a
/// double, so `1.0000000000000000001` isn't taken for 1.
private func safeWholeDigits(_ n: JSONNumber) -> String? {
    var token = Substring(n.token)
    let negative = token.hasPrefix("-")
    if negative { token = token.dropFirst() }
    var exponent = 0
    if let e = token.firstIndex(where: { $0 == "e" || $0 == "E" }) {
        guard let x = Int(token[token.index(after: e)...]) else { return nil }
        exponent = x
        token = token[..<e]
    }
    let parts = token.split(separator: ".", omittingEmptySubsequences: false)
    guard parts.count <= 2, let intPart = parts.first, !intPart.isEmpty else { return nil }
    let digits = Array(intPart + (parts.count == 2 ? parts[1] : ""))
    guard digits.allSatisfy({ ("0"..."9").contains($0) }) else { return nil }
    let point = intPart.count + exponent
    if point < digits.count, !digits[max(point, 0)...].allSatisfy({ $0 == "0" }) { return nil }
    let magnitude = point <= 0 ? "0"
        : point < digits.count ? String(digits[..<point])
        : String(digits) + String(repeating: "0", count: min(point - digits.count, maxSafeWhole.count))
    guard let canonical = try? canonicalInteger(magnitude),
          compareCanonicalIntegers(canonical, maxSafeWhole) <= 0 else { return nil }
    return negative && canonical != "0" ? "-" + canonical : canonical
}

private func digitsOf<T: BinaryInteger>(_ n: T) -> String { String(n) }

/// A value as JSON carries it, to its type here: an unbounded wide integer its
/// canonical digits, `long` an Int64, `unsignedLong` a UInt64, a decimal its
/// canonical digits, a narrow integer an Int64.
private func readJSONNumber(_ prop: CodecProp, _ form: JSONNumberForm, _ value: Any) throws -> Any {
    switch form {
    case .decimal:
        guard let s = value as? String else {
            throw jsonNumberError(prop, "a decimal is read from a JSON string only, so it can't have been rounded; got \(describeJSON(value))")
        }
        return try decimalOfLexical(prop, s)
    case .wide(let min, let max, let holder):
        if let s = value as? String {
            return holder.holding(try inWideRange(prop, try integerOfLexical(prop, s), min, max))
        }
        if let n = value as? JSONNumber, let digits = safeWholeDigits(n) {
            return holder.holding(try inWideRange(prop, digits, min, max))
        }
        throw jsonNumberError(prop, "a wide integer is read from a string, or from a whole JSON number within ±(2^53 − 1); got \(describeJSON(value))")
    case .narrow(let min, let max):
        guard let n = value as? JSONNumber, let digits = safeWholeDigits(n), let whole = Int64(digits) else {
            throw jsonNumberError(prop, "a narrow integer is read from a whole JSON number only; got \(describeJSON(value))")
        }
        return try inNarrowRange(prop, whole, min, max)
    }
}

/// A value of its type here, to its JSON form: a wide integer and a decimal as
/// a string of canonical digits, a narrow integer as a number.
private func writeJSONNumber(_ prop: CodecProp, _ form: JSONNumberForm, _ value: Any) throws -> Any {
    switch form {
    case .decimal:
        guard let s = value as? String else {
            throw jsonNumberError(prop, "pass a decimal as a string of its digits, which holds it exactly; got \(describeJSON(value))")
        }
        return try decimalOfLexical(prop, s)
    case .wide(let min, let max, _):
        let digits: String
        if let s = value as? String {
            digits = try integerOfLexical(prop, s)
        } else if let n = value as? any BinaryInteger {
            digits = digitsOf(n)
        } else if let n = value as? JSONNumber, let whole = safeWholeDigits(n) {
            digits = whole
        } else {
            throw jsonNumberError(prop, "pass a wide integer as an integer, a string, or a whole number within ±(2^53 − 1); got \(describeJSON(value))")
        }
        return try inWideRange(prop, digits, min, max)
    case .narrow(let min, let max):
        let n: Int64
        if let i = value as? any BinaryInteger, let fits = Int64(exactly: i) {
            n = fits
        } else if let j = value as? JSONNumber, let digits = safeWholeDigits(j), let whole = Int64(digits) {
            n = whole
        } else {
            throw jsonNumberError(prop, "pass a narrow integer as a whole number; got \(describeJSON(value))")
        }
        return JSONNumber(String(try inNarrowRange(prop, n, min, max)))
    }
}

/// One datatype's form, by its local name in core-xsd, for the `Codable`
/// types, which hold a value with no schema to read its datatype from.
private func jsonFormOf(_ localName: String) throws -> (CodecProp, JSONNumberForm) {
    let datatype = "\(xsd)/\(localName)"
    guard let form = jsonNumberForms[datatype] else {
        throw CodecError("codec: xsd:\(localName) has no JSON form; only integer and decimal datatypes have one [json-number-form]")
    }
    return (CodecProp(predicate: "xsd:\(localName)", kind: "datatype", datatype: datatype), form)
}

func readJSONForm(_ localName: String, _ value: Any) throws -> Any {
    let (prop, form) = try jsonFormOf(localName)
    return try readJSONNumber(prop, form, value)
}

func writeJSONForm(_ localName: String, _ value: Any) throws -> Any {
    let (prop, form) = try jsonFormOf(localName)
    return try writeJSONNumber(prop, form, value)
}

private func jsonNumberForm(_ prop: CodecProp) -> JSONNumberForm? {
    guard prop.kind == "datatype", let datatype = prop.datatype,
          let key = lenientVersionlessKey(datatype) else { return nil }
    return jsonNumberForms[key]
}

private func classOrThrow(_ schema: CodecSchema, _ typeUri: String, _ what: String) throws -> CodecClass {
    switch classFor(schema, typeUri) {
    case .success(let cls): return cls
    case .failure(let lookup): throw CodecError("codec: cannot convert \(what): \(lookup.message)")
    }
}

/// Each modeled field's value, through lists and embedded values, with its
/// integers and decimals converted.
private func convertFields(_ fields: [String: Any], _ cls: CodecClass, _ schema: CodecSchema,
                           _ convert: NumberConversion) throws -> [String: Any] {
    var out = fields
    for (name, prop) in cls.props {
        guard let value = out[name], !(value is NSNull) else { continue }
        out[name] = try convertValue(prop, value, schema, convert)
    }
    return out
}

private func convertValue(_ prop: CodecProp, _ value: Any, _ schema: CodecSchema,
                          _ convert: NumberConversion) throws -> Any {
    if let items = value as? [Any] {
        return try items.map { try convertValue(prop, $0, schema, convert) }
    }
    if prop.kind == "datatype" {
        guard let form = jsonNumberForm(prop) else { return value }
        return try convert(prop, form, value)
    }
    guard let map = value as? [String: Any], map["$ref"] == nil else { return value }
    // A value no class here types is carried as given, as $extra is; hashing refuses it where it must (runtime#37).
    guard let clsUri = (map["$type"] as? String) ?? prop.range,
          case .success(let cls) = classFor(schema, clsUri) else { return value }
    return try convertFields(map, cls, schema, convert)
}

/// Render a node to its normalized-JSON wire form. $extra entries ride as
/// sibling fields after the modeled ones; a modeled field wins a name
/// collision. Null values are dropped. An invalid $types envelope (at any
/// depth) is a producer bug and fails at emit time, as does a fragment
/// reference (runtime#6). Each integer and decimal value is written in its JSON
/// form (kanonak-protocol 4.11.0's numbers-in-json, runtime#54): a wide integer
/// and a decimal as a string of their canonical digits, a narrow integer as a
/// number. A value outside its datatype's range is refused, ending
/// `[json-number-form]`.
public func serialize(_ node: [String: Any], schema: CodecSchema) throws -> [String: Any] {
    try assertSerializable(node)
    guard let typeUri = node["$type"] as? String else {
        throw CodecError("codec: cannot serialize: missing string $type")
    }
    let cls = try classOrThrow(schema, typeUri, "node \(node["$id"] as? String ?? typeUri)")
    return try serializeNode(try convertFields(node, cls, schema, writeJSONNumber))
}

/// Parse normalized JSON into a node. $-envelope keys and fields modeled on the
/// node's $type stay top-level; every other key is collected into $extra so a
/// strongly-typed consumer round-trips it losslessly. Requires $type (the one
/// field that cannot be inferred) and a class in the schema that can read it:
/// the exact class, or the same class at a compatible later version
/// (runtime#28 — see `classFor`). The node keeps the $type it was WRITTEN
/// with; the producer's bytes are the producer's. Each integer and decimal
/// value is read exactly: an unbounded wide integer to its
/// canonical digits, `long` to an Int64 and `unsignedLong` to a UInt64, from a
/// string or a whole number within ±(2^53 − 1); a decimal to its canonical
/// digits, from a string only; a narrow integer to an Int64, from a whole
/// number only. A value JSON may already have rounded, or one outside its
/// datatype's range, is refused, ending `[json-number-form]`.
public func deserialize(_ jsonObj: [String: Any], schema: CodecSchema) throws -> [String: Any] {
    let node = try deserializeNode(jsonObj, schema: schema)
    let typeUri = node["$type"] as! String
    let cls = try classOrThrow(schema, typeUri, "node \(node["$id"] as? String ?? typeUri)")
    return try convertFields(node, cls, schema, readJSONNumber)
}

// ---------------------------------------------------------------------------
// Dictionary-path helpers
// ---------------------------------------------------------------------------

/// A reference to a named resource by its canonical URI.
public func ref(_ uri: String) -> [String: Any] { ["$ref": uri] }

/// A reference to a named resource by the node itself — resolved through its $id.
public func ref(_ node: [String: Any]) throws -> [String: Any] {
    guard let id = node["$id"] as? String, !id.isEmpty else {
        throw CodecError(
            "codec: ref(node) requires a node with a non-empty $id — "
            + "to carry the value inline instead, use embed")
    }
    return ["$ref": id]
}

/// An embedded value, carried inline (derived identity, no $id); `name` is the
/// authored dict-key — HASH-RELEVANT (rides $name).
public func embed(_ value: [String: Any], name: String? = nil) -> [String: Any] {
    var out = value
    if let name { out["$name"] = name }
    return out
}
