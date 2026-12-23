# kanonak-codec (Go)

The generic, ontology-independent Kanonak codec runtime — Go port.

Given a `CodecSchema` (the per-package metadata a generated SDK embeds) and a
set of typed nodes, it builds the canonical input model and content-addresses it
via [`kanonak.org/canonical`](../../kanonak-canonical/go) — producing the same
content-form as the TypeScript/Python references and the `kanonak hash` CLI. It
also (de)serializes the normalized-JSON wire form.

## Recompute hashes made before 3.3.6

Before 3.3.6, this module composed some rare text wrongly, so a package holding it got a wrong content hash. Three
kinds of text are affected ([runtime#115](https://github.com/kanonak-protocol/runtime/issues/115)):

- **Some characters above U+FFFF with an accent after them:** U+20069 and an acute accent became `í`.
- **A letter, another above U+FFFF, then two accents:** the first accent could join the first letter, past the one between.
- **A Korean syllable, then marks that join each other,** such as two of U+113C2: they stayed apart. They join when your
  program is built with Go 1.27 or later, whose Unicode tables know them.

If you stored a hash this module made of a package holding such text, compute it again.

### Before 3.3.5

This module required `kanonak-canonical` 1.0.0, and Go builds with exactly that unless your own `go.mod`
requires a newer one. That version writes some values differently from every other language, so a package holding one
got a different content hash. `0.1` as an `xsd:float` was written `0.1`, and is now `0.10000000149011612`.

It affects most `xsd:float` values that aren't whole numbers, `xsd:float` and `xsd:double` values of a million or more
or under 0.0001, and rare dates and times, such as an hour of 24. It also accepted some characters around a value that
are now refused. If you stored a hash this module made of a package holding such a value, compute it again
([runtime#127](https://github.com/kanonak-protocol/runtime/issues/127)).

## Node representation

A node is a plain `map[string]interface{}`: the `$`-envelope (`$type`, `$id`,
optional `$extra`) plus fields keyed as its class's `Props` are. Decode JSON with a
`json.Decoder` configured via `UseNumber()` so numeric lexicals survive as
`json.Number` (e.g. `"5"`, `"1.5"`) rather than being widened to `float64`:

```go
dec := json.NewDecoder(r)
dec.UseNumber()
dec.Decode(&node)
```

## API

```go
schema := codec.CodecSchema{ /* typePredicate, labelPredicate, packageTypeUri, classes */ }
pkg    := codec.PackageContext{Publisher: "...", PackageName: "...", Version: "..."}

form, err := codec.CanonicalForm(nodes, schema, pkg) // {"subjects":[...]} JSON
hash, err := codec.ContentHash(nodes, schema, pkg)   // "sha256:..."

wire, err := codec.Serialize(node, schema)   // typed node -> normalized JSON
node, err := codec.Deserialize(wire, schema) // normalized JSON -> typed node

ok, err := codec.TypeMatches(node, classURI, schema) // generated type guard
ok, err = typed.KanonakNode.TypeMatches(classURI, schema) // same, on a typed instance
m, found := codec.LookupEnumMember(schema, ref)      // {"$ref": ...} -> enum member
```

`Serialize` and `Deserialize` carry the normalized-JSON wire form. Open-world
assertions outside the type-model round-trip losslessly through `$extra`
(top-level wire fields, collected under `$extra` on the node —
`[JsonExtensionData]` semantics). From 3.0.0, each integer and decimal value
travels in its JSON form (kanonak-protocol 4.11.0's `numbers-in-json`,
runtime#54), through lists and embedded values. `Deserialize` gives `integer`
and its four sign-restricted forms as a `*big.Int`, `long` as an `int64`,
`unsignedLong` as a `uint64`, `decimal` as a `string` of its canonical digits,
and `int`, `short`, `byte`, `unsignedInt`, `unsignedShort` and `unsignedByte`
as an `int64`, from a `json.Number` or a `float64` alike. `Serialize` writes a
wide integer and a decimal as a string of their canonical digits, and a narrow
integer as an `int64`. An embedded value whose class the schema doesn't hold
is carried as given. A JSON number past ±(2^53 − 1) for a wide integer, a
number for a decimal, a string for a narrow integer, or a value outside its
datatype's range is refused with an error ending in `[json-number-form]`, gated
by `codec-vectors-json-numbers.json`.

From 3.1.0, a generated struct's fields take the `encoding/json` binding of the
same forms, so `json.Marshal` and `json.Unmarshal` read and write them as
`Serialize` and `Deserialize` do: `Integer[D]`, with `D` one of `XsdInteger`,
`NonNegativeInteger`, `PositiveInteger`, `NonPositiveInteger` and
`NegativeInteger`; `Long`; `UnsignedLong`; and `Decimal`. Each refuses what the
forms refuse, with an error ending in `[json-number-form]`, and `int` and
narrower take `int32` and the rest, which `encoding/json` already holds to the
forms. `ParseInteger[D]`, `ParseLong`, `ParseUnsignedLong` and `ParseDecimal`
take a lexical form, `Integer[D].Int` gives a `*big.Int`, and `String` gives
the canonical digits. The same vectors gate it, through `encoding/json`.

A reference value (`{"$ref": uri}`) must address a named resource
(`publisher/package[@version]/name`): a `$ref` carrying a URI fragment (`#`), at
any depth, is rejected by canonicalization, `Serialize` and `Deserialize` alike,
with an error ending in `[fragment-reference]`.

### Compatible versions

A node is typed with the class version its producer resolved; a codec generated
from a later COMPATIBLE version of the same package still reads it.
`Deserialize` resolves `$type` through the exact versioned class first, then the
same publisher/package/name at the highest schema version that can read the
written one (`canonical.IsReadableBy`), and keeps the `$type` it was written
with. `TypeMatches` answers a generated type guard the same way, subclass-aware
through a class's optional `Ancestors` (`"ancestors"`: every superclass's
versioned URI; canonicalization never reads it); it errors only when `classURI`
is not a class coordinate. `LookupEnumMember` resolves a member reference the
same way (`EnumMemberMatch{EnumType, URI, Member}`, or `found == false` for
"not this schema's"). Hashing stays exact-version only. Every rejection message
ends in a bracketed kind: `[unknown-type]`, `[newer-version]`, `[other-major]`,
`[other-minor-line]`, `[hash-needs-exact-version]`, `[hash-undeclared-statement]`.
Hashing also refuses a statement the schema doesn't declare, an `$extra` entry or a key the class doesn't model, with `[hash-undeclared-statement]`: a codec holds one package's schema and can't type another package's predicate, so such a node is hashed with the SDK, over the graph. Serializing and deserializing still carry it (codec 2.0.0, runtime#37). From 2.0.0 the module path is
`github.com/kanonak-protocol/runtime/kanonak-codec/go/v3`.

An object property carries a reference (`{"$ref": "..."}`) or an embedded
node, gated by `codec-vectors-embedded.json`. Malformed input fails loudly;
there are no silent fallbacks.

## How a number is hashed (3.3.7)

A number is hashed by its value, so `5.0` and `8E+2` in an integer or decimal field are hashed as `5` and `800`, in
every language. A field that holds text, a date, an address, a boolean or binary refuses a number, ending
`[number-in-text]`: pass its text.

Under a datatype this library doesn't know, such as one a publisher declared, a number is hashed as the shortest plain
digits that read back as the same double. **There, a number and its text can hash differently:** the number `5.0` is
hashed as `5`, and the text `"5.0"` as `5.0`. If that matters, pass text. Pass text too for a number with more digits
than a double holds: it's refused, ending `[unsafe-number]`, unless the JSON reader has already rounded it, as most do.

## Dependency

`go.mod` resolves `kanonak.org/canonical` via a local `replace` directive
pointing at `../../kanonak-canonical/go`.

## Test

```sh
go test ./...
```

Conformance is driven by the shared vectors at
`../vectors/codec-vectors*.json` (the same vectors every `kanonak-codec` port
runs; `codec-vectors-compat.json` pins the compatible-version contract). The basic case hash is
`sha256:6ed4e664dbaf7d3331d71af297f48da23994af34d081a86f555cb34706de2913`.
