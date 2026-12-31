// Package codec is the generic, ontology-independent Kanonak codec runtime
// (Go port). Given a CodecSchema (the per-package metadata a generated SDK
// embeds) and a set of typed nodes, it builds the canonical input model and
// content-addresses it via kanonak.org/canonical — the same content-form the
// TypeScript/Python references and the `kanonak hash` CLI produce. It also
// (de)serializes the normalized-JSON wire form.
//
// A node is a plain map[string]interface{} (the $-envelope plus fields keyed as
// its class's Props are). Decode it with a json.Decoder configured via UseNumber()
// so numeric lexicals survive as json.Number (e.g. "5", "1.5") rather than
// being widened to float64.
package codec

import (
	"encoding/json"
	"errors"
	"fmt"
	"math/big"
	"strconv"
	"strings"

	canonical "github.com/kanonak-protocol/runtime/kanonak-canonical/go"
)

// envelopeKeys are the $-envelope keys excluded from statement/field emission.
// $name (0.2.0) carries an embedded value's authored dict-key — hash-relevant.
// $types (0.4.0, runtime#10) carries a multi-typed node's FULL type set.
var envelopeKeys = map[string]bool{
	"$type": true, "$types": true, "$id": true, "$name": true, "$contentHash": true, "$version": true, "$extra": true,
}

// validatedTypes validates a node-or-embedded's $types envelope (0.4.0,
// runtime#10) and returns the validated set, or nil when the node is
// single-typed. Invariants: sorted by UTF-8 bytes (Go string comparison IS
// byte-wise lexicographic), at least two members, no duplicates, and $type
// (the dispatch key, chosen by the schema layer's primary rule) is a member.
// Enforced wherever the envelope is touched — Serialize, Deserialize, and
// canonicalization — so a producer fails at emit time and a reader never masks
// a nondeterministic emitter by silently repairing the set.
func validatedTypes(m map[string]interface{}, where string) ([]string, error) {
	raw, has := m["$types"]
	if !has || raw == nil {
		return nil, nil
	}
	list, ok := raw.([]interface{})
	if !ok {
		return nil, fmt.Errorf("codec: %s: $types must be a list of non-empty type URIs", where)
	}
	types := make([]string, 0, len(list))
	for _, item := range list {
		s, isStr := item.(string)
		if !isStr || s == "" {
			return nil, fmt.Errorf("codec: %s: $types must be a list of non-empty type URIs", where)
		}
		types = append(types, s)
	}
	if len(types) < 2 {
		return nil, fmt.Errorf(
			"codec: %s: $types with %d member(s) is forbidden — a single-typed node carries "+
				"only $type (a second encoding of the same content would be hash-ambiguous)",
			where, len(types))
	}
	for i := 1; i < len(types); i++ {
		if types[i-1] == types[i] {
			return nil, fmt.Errorf("codec: %s: $types carries duplicate member %s", where, types[i])
		}
		if types[i-1] > types[i] {
			return nil, fmt.Errorf(
				"codec: %s: $types is not sorted by UTF-8 bytes (%s sorts after %s) — "+
					"ordering is the producer's job, never the reader's",
				where, types[i-1], types[i])
		}
	}
	primary, _ := m["$type"].(string)
	for _, t := range types {
		if primary != "" && t == primary {
			return types, nil
		}
	}
	return nil, fmt.Errorf(
		"codec: %s: $type (%q) must be present and a member of $types", where, primary)
}

// assertTypesEnvelopes recursively validates every $types envelope in a wire
// value (the node itself and any embedded node at any depth). Shared by
// Serialize (the producer fails at emit time) and Deserialize (the strict
// reader rejects rather than repairs).
func assertTypesEnvelopes(value interface{}, where string) error {
	switch v := value.(type) {
	case []interface{}:
		for i, item := range v {
			if err := assertTypesEnvelopes(item, fmt.Sprintf("%s[%d]", where, i)); err != nil {
				return err
			}
		}
	case map[string]interface{}:
		if _, has := v["$types"]; has {
			if _, err := validatedTypes(v, where); err != nil {
				return err
			}
		}
		for key, item := range v {
			if key == "$types" {
				continue
			}
			if err := assertTypesEnvelopes(item, where+"."+key); err != nil {
				return err
			}
		}
	}
	return nil
}

// assertReferenceValues checks that every reference value ({"$ref": uri}) in a
// wire value, at any depth, addresses a NAMED resource:
// publisher/package[@version]/name, no URI fragment (runtime#6). Fragments
// address embedded resources for navigation and deep-linking; they are not
// part of the reference graph, and accepting one here would establish that
// capability by accident. Shared by Serialize, Deserialize and
// canonicalization, so all three reject the same input.
func assertReferenceValues(value interface{}, where string) error {
	switch v := value.(type) {
	case []interface{}:
		for i, item := range v {
			if err := assertReferenceValues(item, fmt.Sprintf("%s[%d]", where, i)); err != nil {
				return err
			}
		}
	case map[string]interface{}:
		if uri, ok := v["$ref"].(string); ok {
			if err := assertNamedReference(uri, where); err != nil {
				return err
			}
		}
		for key, item := range v {
			if err := assertReferenceValues(item, where+"."+key); err != nil {
				return err
			}
		}
	}
	return nil
}

func assertNamedReference(uri, where string) error {
	if strings.Contains(uri, "#") {
		return fmt.Errorf(
			"codec: %s: reference value '%s' contains a URI fragment. A reference addresses a named "+
				"resource (publisher/package[@version]/name); fragments are a navigation convention, not "+
				"part of the reference graph [fragment-reference]",
			where, uri)
	}
	return nil
}

// Prop describes a single modeled property of a class. Range (0.2.0) is the
// range class's URI — present for object props; maps an embedded value's fields
// when the embedded carries no explicit $type (inference only, never
// materialized as a statement).
type Prop struct {
	Predicate string `json:"predicate"`
	Kind      string `json:"kind"` // "datatype" | "object"
	Datatype  string `json:"datatype,omitempty"`
	Range     string `json:"range,omitempty"`
}

// Class describes a modeled type: its URI and its properties keyed by wire field
// name, a property's local name or, where the class holds two properties of one
// local name, the versionless URI of each but the one declared by the package of
// the class where the two first meet (runtime#81).
type Class struct {
	TypeURI string          `json:"typeUri"`
	Props   map[string]Prop `json:"props"`
	// Ancestors is every superclass of the class, transitively, by durable
	// VERSIONED URI (0.6.1, runtime#28) - what lets TypeMatches accept a
	// subclass node for a superclass check (an Application check accepts a
	// TerminalApplication). Optional and additive: a schema without it is still
	// valid, and canonicalization never reads it. Absent, a type match is by the
	// class itself only - stricter, never looser.
	Ancestors []string `json:"ancestors,omitempty"`
}

// EnumMember is one member of a closed set of named individuals. A struct even
// when Label is its only field, so a later addition (an ordered scale's
// dominates closure, runtime#16) stays additive rather than a breaking shape
// change.
type EnumMember struct {
	// The member's own label - the ontology's, read through the same predicate
	// LabelPredicate names. Display-lens resolution is a RENDERING concern and
	// deliberately not here.
	Label string `json:"label,omitempty"`
}

// Enum is a closed set of named individuals - the metadata that lets a consumer
// holding only the schema resolve a member URI it received on the wire, with no
// generated SDK for the declaring package.
//
// Carried, never enforced. A prop ranged at an enumeration in ANOTHER package
// has no entry here (Classes and Enums both describe the SDK's OWN package), so
// a codec that validated a $ref against these members would false-reject valid
// cross-package data. Absence means "not mine", never "invalid".
//
// What makes a set closed is the PRODUCER's decision, taken in the ontology and
// resolved by the schema layer above; this runtime carries the outcome and
// names no vocabulary term.
type Enum struct {
	// The enumeration class's durable URI - the same key form Classes uses.
	TypeURI string `json:"typeUri"`
	// Members keyed by durable VERSIONED URI (publisher/package@version/name),
	// byte-identical to what the wire carries as {"$ref": ...}. A versionless
	// key would look right and miss every lookup, so the formation is an
	// invariant, not a convention. The local name is NOT duplicated as a key:
	// derive it from the URI with canonical's local-name parser (runtime#17).
	Members map[string]EnumMember `json:"members"`
}

// CodecSchema is the per-package metadata a generated SDK embeds.
type CodecSchema struct {
	TypePredicate  string           `json:"typePredicate"`
	LabelPredicate string           `json:"labelPredicate"`
	PackageTypeURI string           `json:"packageTypeUri"`
	Classes        map[string]Class `json:"classes"`
	// Enums are closed sets of named individuals keyed by durable type URI
	// (0.5.0, runtime#21). Optional, so it is additive. Canonicalization-INERT
	// - content hashes are unchanged by its presence, which the enums vectors
	// pin rather than assert. An entry here does NOT require a twin in Classes:
	// a Classes entry is needed only when instances of that class are emitted
	// as NODES, which an enumeration's members are not. That absence is
	// load-bearing - it is what makes an embedded value on an enum-ranged
	// property fail loudly instead of being mapped as if it were a resource.
	Enums map[string]Enum `json:"enums,omitempty"`
}

// PackageContext identifies the package being built/hashed.
type PackageContext struct {
	Publisher   string  `json:"publisher"`
	PackageName string  `json:"packageName"`
	Version     string  `json:"version"`
	Label       *string `json:"label,omitempty"`
}

// lexical is the text a scalar is hashed as. A string is its own text, and a double or
// float the token its carrier reads. Any other number is hashed by its value,
// where its datatype is an integer, a decimal, or one this library doesn't
// know, so every language hashes 5.0 as 5. A datatype known to hold no
// number refuses one, and every datatype refuses what isn't a scalar, rather
// than hash a language's own way of writing it (runtime#136, runtime#102).
func lexical(prop Prop, raw interface{}) (string, error) {
	var number string
	switch v := raw.(type) {
	case bool:
		return strconv.FormatBool(v), nil
	case string:
		return v, nil
	case json.Number:
		number = v.String()
	case *big.Int:
		if v == nil {
			return "", notAScalar(prop, raw)
		}
		number = v.String()
	default:
		if n, ok := goInteger(raw); ok {
			number = n.String()
		} else if text, ok := raw.(fmt.Stringer); ok {
			return text.String(), nil
		} else {
			return "", notAScalar(prop, raw)
		}
	}
	carrier, known := canonical.CarrierOf(prop.Datatype)
	switch {
	case carrier == canonical.CarrierDouble || carrier == canonical.CarrierFloat:
		return number, nil
	case known && carrier != canonical.CarrierInteger && carrier != canonical.CarrierDecimal:
		return "", fmt.Errorf("codec: %s: %s holds no number, got %s; pass its text [number-in-text]",
			prop.Predicate, prop.Datatype, number)
	}
	digits, ok := plainDigits(number)
	if !ok || (!known && digits != doubleDigits(number)) {
		return "", fmt.Errorf("codec: %s: a double doesn't hold %s; pass its text [unsafe-number]", prop.Predicate, number)
	}
	return digits, nil
}

func notAScalar(prop Prop, raw interface{}) error {
	return fmt.Errorf("codec: %s: a value of %s is a string, a number or a boolean, got %T [not-a-scalar]",
		prop.Predicate, prop.Datatype, raw)
}

// value builds a canonical Value for a single (non-list) raw field value.
func value(prop Prop, raw interface{}, schema CodecSchema) (canonical.Value, error) {
	if prop.Kind == "object" {
		// A node: a reference ({"$ref"}) or an embedded resource.
		m, ok := raw.(map[string]interface{})
		if !ok {
			return nil, fmt.Errorf(
				"codec: object property %s expects a reference ({\"$ref\": ...}) or an "+
					"embedded node (a map), got %T [not-a-node]", prop.Predicate, raw)
		}
		if ref, has := m["$ref"]; has {
			uri, isStr := ref.(string)
			if !isStr {
				return nil, fmt.Errorf("codec: %s: $ref must be a string, got %T [not-a-scalar]", prop.Predicate, ref)
			}
			return canonical.Ref{URI: uri}, nil
		}
		return embeddedValue(prop, m, schema)
	}
	lex, err := lexical(prop, raw)
	if err != nil {
		return nil, err
	}
	carrier, ok := canonical.CarrierOf(prop.Datatype)
	if !ok {
		return canonical.Raw{Token: lex}, nil
	}
	return canonical.Typed{Carrier: carrier, Lexical: lex}, nil
}

// embeddedValue canonicalizes an embedded value (0.2.0): a map with no $id, an
// optional $name (the authored dict-key — hash-relevant), an optional $type,
// and schema-mapped fields. An explicit $type emits a type statement inside the
// embedded (hash-relevant even when it equals the range-derived type); without
// it, fields map via the containing property's Range and NO type statement is
// emitted — range-derived typing is inference only.
func embeddedValue(prop Prop, m map[string]interface{}, schema CodecSchema) (canonical.Value, error) {
	if _, has := m["$id"]; has {
		return nil, fmt.Errorf(
			"codec: an embedded value under %s must not carry $id — to point at a "+
				"named resource, pass a reference ({\"$ref\": ...})", prop.Predicate)
	}
	types, err := validatedTypes(m, fmt.Sprintf("embedded value under %s", prop.Predicate))
	if err != nil {
		return nil, err
	}
	explicitType, isExplicit := m["$type"].(string)
	clsURI := prop.Range
	if isExplicit {
		clsURI = explicitType
	}
	if !isExplicit && clsURI == "" {
		return nil, fmt.Errorf(
			"codec: cannot map embedded value under %s: it carries no $type and the "+
				"property declares no range", prop.Predicate)
	}
	cls, err := hashClassFor(schema, clsURI, "embedded type")
	if err != nil {
		return nil, err
	}

	stmts, err := fieldStatements(m, cls, schema)
	if err != nil {
		return nil, err
	}
	if types != nil {
		// A multi-typed embedded ($types implies an explicit $type): one type
		// statement per member, in $types (UTF-8 sorted) order — all hash-relevant.
		for _, member := range types {
			stmts = append(stmts, canonical.Statement{
				Predicate: schema.TypePredicate,
				Value:     canonical.Ref{URI: member},
			})
		}
	} else if isExplicit {
		stmts = append(stmts, canonical.Statement{
			Predicate: schema.TypePredicate,
			Value:     canonical.Ref{URI: explicitType},
		})
	}
	var name *string
	if n, isStr := m["$name"].(string); isStr && n != "" {
		name = &n
	}
	return canonical.Embedded{Name: name, Statements: stmts}, nil
}

// fieldStatements builds the canonical statements for one node-or-embedded's
// modeled fields plus its $extra — everything except the type triple (subjects
// always carry one; embeddeds only when explicitly typed).
func fieldStatements(source map[string]interface{}, cls Class, schema CodecSchema) ([]canonical.Statement, error) {
	var out []canonical.Statement

	for key, raw := range source {
		if envelopeKeys[key] || raw == nil {
			continue
		}
		prop, has := cls.Props[key]
		if !has {
			return nil, undeclaredStatement(cls, fmt.Sprintf("%q", key))
		}
		if list, isList := raw.([]interface{}); isList {
			// An empty list contributes NO statement — absent and empty are
			// identical at the canonical layer (the wire serialize still
			// preserves the empty list).
			if len(list) == 0 {
				continue
			}
			items := make([]canonical.Value, 0, len(list))
			for _, x := range list {
				v, err := value(prop, x, schema)
				if err != nil {
					return nil, err
				}
				items = append(items, v)
			}
			out = append(out, canonical.Statement{Predicate: prop.Predicate, Value: canonical.List{Items: items}})
		} else {
			v, err := value(prop, raw, schema)
			if err != nil {
				return nil, err
			}
			out = append(out, canonical.Statement{Predicate: prop.Predicate, Value: v})
		}
	}

	// Open-world extras ride through Serialize and Deserialize, but this codec
	// can't type them, so it refuses to hash them rather than hash them as text.
	if extra, ok := source["$extra"].(map[string]interface{}); ok {
		for predicate, raw := range extra {
			if raw == nil {
				continue
			}
			return nil, undeclaredStatement(cls, "$extra statement "+predicate)
		}
	}
	return out, nil
}

// undeclaredStatement refuses to hash a statement the class doesn't declare. A
// codec holds one package's schema, so it can't know the range of a predicate
// another package declares on its classes (open-world augmentation). Hashing it
// as untyped text would give a hash that differs from `kanonak hash`'s without
// a word ([hash-undeclared-statement]). Serialize and Deserialize carry it.
func undeclaredStatement(cls Class, what string) error {
	return fmt.Errorf(
		"codec: cannot hash %s's %s: this codec's schema doesn't declare it, so it can't type its value. "+
			"Hash it with the SDK, over the graph [hash-undeclared-statement]",
		cls.TypeURI, what)
}

// statements builds the canonical statements for one subject node: the rdf:type
// triple(s), then its fields.
func statements(node map[string]interface{}, schema CodecSchema) ([]canonical.Statement, error) {
	id, _ := node["$id"].(string)
	if id == "" {
		id = "(no $id)"
	}
	types, err := validatedTypes(node, fmt.Sprintf("node %s", id))
	if err != nil {
		return nil, err
	}
	if err := assertReferenceValues(node, fmt.Sprintf("node %s", id)); err != nil {
		return nil, err
	}
	typeURI, _ := node["$type"].(string)
	if typeURI == "" {
		return nil, fmt.Errorf("codec: node is missing $type")
	}
	cls, err := hashClassFor(schema, typeURI, "type")
	if err != nil {
		return nil, err
	}

	// The rdf:type triple(s) every subject carries: one per $types member for a
	// multi-typed node (in $types' UTF-8 sorted order), else the single $type.
	members := types
	if members == nil {
		members = []string{typeURI}
	}
	out := make([]canonical.Statement, 0, len(members))
	for _, member := range members {
		out = append(out, canonical.Statement{
			Predicate: schema.TypePredicate, Value: canonical.Ref{URI: member},
		})
	}
	fields, err := fieldStatements(node, cls, schema)
	if err != nil {
		return nil, err
	}
	return append(out, fields...), nil
}

// BuildPackage builds the canonical input model: a subject per node plus the
// synthesized package-wrapper subject (raw label + Package type), exactly the
// subject set `kanonak hash` produces for the equivalent authored package.
func BuildPackage(nodes []map[string]interface{}, schema CodecSchema, pkg PackageContext) (canonical.Package, error) {
	subjects := make([]canonical.Subject, 0, len(nodes)+1)
	for _, node := range nodes {
		id, _ := node["$id"].(string)
		if id == "" {
			return canonical.Package{}, fmt.Errorf("codec: node is missing $id")
		}
		stmts, err := statements(node, schema)
		if err != nil {
			return canonical.Package{}, err
		}
		subjects = append(subjects, canonical.Subject{URI: id, Statements: stmts})
	}

	pkgURI := fmt.Sprintf("%s/%s@%s/%s", pkg.Publisher, pkg.PackageName, pkg.Version, pkg.PackageName)
	var pkgStmts []canonical.Statement
	if pkg.Label != nil {
		pkgStmts = append(pkgStmts, canonical.Statement{
			Predicate: schema.LabelPredicate,
			Value:     canonical.Raw{Token: *pkg.Label},
		})
	}
	pkgStmts = append(pkgStmts, canonical.Statement{
		Predicate: schema.TypePredicate,
		Value:     canonical.Ref{URI: schema.PackageTypeURI},
	})
	subjects = append(subjects, canonical.Subject{URI: pkgURI, Statements: pkgStmts})

	return canonical.Package{Subjects: subjects}, nil
}

// CanonicalForm returns the canonical form (the {subjects:[...]} JSON) of a
// package built from nodes.
func CanonicalForm(nodes []map[string]interface{}, schema CodecSchema, pkg PackageContext) (string, error) {
	p, err := BuildPackage(nodes, schema, pkg)
	if err != nil {
		return "", err
	}
	return canonical.CanonicalForm(p)
}

// ContentHash returns the sha256: content hash of a package built from nodes —
// matches `kanonak hash`.
func ContentHash(nodes []map[string]interface{}, schema CodecSchema, pkg PackageContext) (string, error) {
	p, err := BuildPackage(nodes, schema, pkg)
	if err != nil {
		return "", err
	}
	return canonical.CanonicalHash(p)
}

// projectNode is a node's normalized-JSON wire projection. $extra entries ride
// as sibling fields after the modeled ones; a modeled field wins a name
// collision ([JsonExtensionData] semantics). nil values are dropped.
func projectNode(node map[string]interface{}) map[string]interface{} {
	out := make(map[string]interface{})
	for key, val := range node {
		if key == "$extra" || val == nil {
			continue
		}
		out[key] = val
	}
	if extra, ok := node["$extra"].(map[string]interface{}); ok {
		for key, val := range extra {
			if val == nil {
				continue
			}
			if _, exists := out[key]; !exists {
				out[key] = val
			}
		}
	}
	return out
}

// parseNode is a node parsed from normalized JSON, its values as JSON gave
// them. $-envelope keys and fields modeled on the node's $type stay top-level;
// every other key is collected into $extra so a strongly-typed consumer
// round-trips it losslessly.
//
// Requires a class in the schema that can read $type: the exact class, or the
// same class at a compatible later version (runtime#28 - see classFor). The
// node keeps the $type it was WRITTEN with; the producer's bytes are the
// producer's.
func parseNode(jsonObj map[string]interface{}, schema CodecSchema) (map[string]interface{}, error) {
	typeURI, ok := jsonObj["$type"].(string)
	if !ok {
		return nil, fmt.Errorf("codec: cannot deserialize: missing string $type")
	}
	// Reader-side $types validation, at every depth: an unsorted / singleton /
	// duplicate / non-member set is REJECTED, never silently repaired —
	// determinism belongs to the producer, and a lenient reader would mask a
	// nondeterministic emitter.
	where, _ := jsonObj["$id"].(string)
	if where == "" {
		where = typeURI
	}
	if err := assertTypesEnvelopes(jsonObj, "deserialize "+where); err != nil {
		return nil, err
	}
	if err := assertReferenceValues(jsonObj, "deserialize "+where); err != nil {
		return nil, err
	}
	cls, err := classFor(schema, typeURI)
	if err != nil {
		return nil, fmt.Errorf("codec: cannot deserialize: %w", err)
	}

	node := map[string]interface{}{"$type": typeURI}
	extra := make(map[string]interface{})
	for key, val := range jsonObj {
		if key == "$type" {
			continue
		}
		_, modeled := cls.Props[key]
		if len(key) > 0 && key[0] == '$' || modeled {
			node[key] = val
		} else {
			extra[key] = val
		}
	}
	if len(extra) > 0 {
		node["$extra"] = extra
	}
	return node, nil
}

// --- Compatible-version lookup (0.6.1, runtime#28) ---------------------------

// coordinateOf parses uri with canonical's STRICT coordinate grammar, reporting
// false when it is not one (never errors).
func coordinateOf(uri string) (canonical.Coordinate, bool) {
	c, err := canonical.ParseCoordinate(uri)
	return c, err == nil
}

func keyOf(c canonical.Coordinate) string {
	return c.Publisher + "/" + c.Package + "/" + c.Name
}

// mayBeNamed reports whether a schema key may be an entry of written's name, at
// some version, told from its text alone: parsing every key of the schema for
// each value written at an earlier version made a read's cost grow with it
// (runtime#160).
func mayBeNamed(uri string, written canonical.Coordinate) bool {
	rest, ok := strings.CutPrefix(uri, written.Publisher)
	if ok {
		rest, ok = strings.CutPrefix(rest, "/")
	}
	if ok {
		rest, ok = strings.CutPrefix(rest, written.Package)
	}
	if !ok || !strings.HasPrefix(rest, "@") {
		return false
	}
	rest, ok = strings.CutSuffix(rest, written.Name)
	return ok && strings.HasSuffix(rest, "/")
}

func compareVersions(a, b canonical.CoordinateVersion) int {
	switch {
	case a.Major != b.Major:
		return a.Major - b.Major
	case a.Minor != b.Minor:
		return a.Minor - b.Minor
	default:
		return a.Patch - b.Patch
	}
}

func formatVersion(v canonical.CoordinateVersion) string {
	return fmt.Sprintf("%d.%d.%d", v.Major, v.Minor, v.Patch)
}

// classFor is THE class lookup (runtime#28). A node is typed with the version
// of the class its producer's import resolved to; a codec generated from a
// later COMPATIBLE version of the same package must still read it. So: the
// exact versioned key first, then the class with the same publisher, package
// and name whose version can read the written one - canonical.IsReadableBy,
// the protocol's single compatibility rule, pinned in every port. When nothing
// matches, the error says why, ending in a bracketed kind the conformance
// vectors pin: [unknown-type], [newer-version] (the data may use terms this
// schema lacks), [other-major], or [other-minor-line] (below 1.0.0 the minor is
// the incompatible line).
func classFor(schema CodecSchema, typeURI string) (Class, error) {
	if exact, ok := schema.Classes[typeURI]; ok {
		return exact, nil
	}
	written, ok := coordinateOf(typeURI)
	if !ok || written.Version == nil {
		return Class{}, fmt.Errorf("no schema for type %s [unknown-type]", typeURI)
	}
	key := keyOf(written)

	var readable Class
	var readableVersion, nearest *canonical.CoordinateVersion
	for uri, cls := range schema.Classes {
		if !mayBeNamed(uri, written) {
			continue
		}
		c, ok := coordinateOf(uri)
		if !ok || c.Version == nil || keyOf(c) != key {
			continue
		}
		if canonical.IsReadableBy(*written.Version, *c.Version) {
			if readableVersion == nil || compareVersions(*c.Version, *readableVersion) > 0 {
				readable, readableVersion = cls, c.Version
			}
		} else if nearest == nil || compareVersions(*c.Version, *nearest) > 0 {
			nearest = c.Version
		}
	}
	if readableVersion != nil {
		return readable, nil
	}
	if nearest == nil {
		return Class{}, fmt.Errorf("no schema for type %s [unknown-type]", typeURI)
	}
	return Class{}, incompatibleVersion(typeURI, *written.Version, *nearest)
}

func incompatibleVersion(typeURI string, w, r canonical.CoordinateVersion) error {
	ws, rs := formatVersion(w), formatVersion(r)
	if w.Major != r.Major {
		return fmt.Errorf(
			"%s is written at %s, a different major version than this codec's schema (%s) [other-major]",
			typeURI, ws, rs)
	}
	if w.Major == 0 && w.Minor != r.Minor {
		return fmt.Errorf(
			"%s is written at %s; below 1.0.0 a different minor is a different version line than this "+
				"codec's schema (%s) [other-minor-line]",
			typeURI, ws, rs)
	}
	return fmt.Errorf(
		"%s is written at %s, newer than this codec's schema (%s); upgrade the codec to read it [newer-version]",
		typeURI, ws, rs)
}

// hashClassFor returns the class to HASH a node or embedded value with: the
// exact versioned class only. A content hash is computed over the producer's
// predicate and type URIs, versions included, so a node written at an earlier
// compatible version cannot be re-hashed with a later schema - its predicates
// would carry the later version and the hash would differ. When only a
// compatible class exists, say so ([hash-needs-exact-version]) rather than
// produce a different hash or the bare "no schema" error.
func hashClassFor(schema CodecSchema, typeURI, what string) (Class, error) {
	if exact, ok := schema.Classes[typeURI]; ok {
		return exact, nil
	}
	cls, err := classFor(schema, typeURI)
	if err != nil {
		return Class{}, fmt.Errorf("codec: no schema for %s %s [unknown-type]", what, typeURI)
	}
	return Class{}, fmt.Errorf(
		"codec: cannot hash %s %s: this codec's schema has it at %s, and a content hash is computed "+
			"with the producer's schema version — hashing needs the exact class [hash-needs-exact-version]",
		what, typeURI, cls.TypeURI)
}

// TypeMatches reports whether a node is an instance of the class classURI -
// what a generated type guard asks (runtime#28). Each of the node's types
// ($types, else its $type) is resolved through the same compatible lookup
// Deserialize uses, so a node written at an earlier compatible version
// satisfies the later version's guard; it matches when that class IS classURI
// or has it among its Ancestors. Classes compare by versionless identity. A
// type this schema cannot read (unknown, newer, another major) never matches.
// Errors only when classURI is not a class coordinate. For a typed instance,
// KanonakNode.TypeMatches asks the same question of its envelope.
func TypeMatches(node map[string]interface{}, classURI string, schema CodecSchema) (bool, error) {
	var members []string
	switch raw := node["$types"].(type) {
	case []string:
		members = raw
	case []interface{}:
		for _, m := range raw {
			s, isStr := m.(string)
			if !isStr {
				return false, errors.New("codec: TypeMatches: $types must be a list of type URIs")
			}
			members = append(members, s)
		}
	case nil:
		if primary, _ := node["$type"].(string); primary != "" {
			members = []string{primary}
		}
	default:
		return false, errors.New("codec: TypeMatches: $types must be a list of type URIs")
	}
	return typeMatchesMembers(members, classURI, schema)
}

// typeMatchesMembers is the one type-match walk over a node's type members
// ($types, else $type), shared by the map and typed surfaces.
func typeMatchesMembers(members []string, classURI string, schema CodecSchema) (bool, error) {
	target, ok := coordinateOf(classURI)
	if !ok {
		return false, fmt.Errorf("codec: TypeMatches: %q is not a class coordinate", classURI)
	}
	targetKey := keyOf(target)
	matches := func(uri string) bool {
		c, ok := coordinateOf(uri)
		return ok && keyOf(c) == targetKey
	}
	for _, member := range members {
		cls, err := classFor(schema, member)
		if err != nil {
			continue
		}
		if matches(cls.TypeURI) {
			return true, nil
		}
		for _, a := range cls.Ancestors {
			if matches(a) {
				return true, nil
			}
		}
	}
	return false, nil
}

// EnumMemberMatch is an enumeration member found by LookupEnumMember.
type EnumMemberMatch struct {
	// EnumType is the enumeration class's durable URI (its key in Enums).
	EnumType string
	// URI is the member's durable URI as this schema keys it.
	URI    string
	Member EnumMember
}

// LookupEnumMember returns the enumeration member a {"$ref": ...} names
// (runtime#28): the exact versioned key first, then the same member at a
// version that can read the written one - so a member referenced at an earlier
// compatible version of the package resolves against a later schema. ok is
// false when this schema has no such member, which, as for Enums itself, means
// "not mine", never "invalid". (Named Lookup* because EnumMember is the member
// type.)
func LookupEnumMember(schema CodecSchema, ref string) (EnumMemberMatch, bool) {
	for enumType, e := range schema.Enums {
		if member, ok := e.Members[ref]; ok {
			return EnumMemberMatch{EnumType: enumType, URI: ref, Member: member}, true
		}
	}
	written, ok := coordinateOf(ref)
	if !ok || written.Version == nil {
		return EnumMemberMatch{}, false
	}
	key := keyOf(written)
	var best EnumMemberMatch
	var bestVersion *canonical.CoordinateVersion
	for enumType, e := range schema.Enums {
		for uri, member := range e.Members {
			if !mayBeNamed(uri, written) {
				continue
			}
			c, ok := coordinateOf(uri)
			if !ok || c.Version == nil || keyOf(c) != key {
				continue
			}
			if !canonical.IsReadableBy(*written.Version, *c.Version) {
				continue
			}
			if bestVersion == nil || compareVersions(*c.Version, *bestVersion) > 0 {
				best, bestVersion = EnumMemberMatch{EnumType: enumType, URI: uri, Member: member}, c.Version
			}
		}
	}
	return best, bestVersion != nil
}
