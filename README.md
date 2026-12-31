# Kanonak runtime

**Four small open-source libraries that give the same answer in seven languages:** TypeScript, Python, Rust, Go, Java,
C# and Swift. Use them where two programs, written apart, have to agree on what data is, what a rule says about it, or
how it travels.

| Library | What you can do with it |
|---|---|
| **`kanonak-canonical`** | Give data a fingerprint that doesn't depend on who wrote it down, or in which language. It's the reference implementation of the open specification [`kanonak.org/canonical-form`](https://kanonak.org/canonical-form) (`canonicalFormVersion "1"`) |
| **`kanonak-expression`** | Write a rule once, as data, and work it out in every language: an expression of `kanonak.org/transformations` and `kanonak.org/math` (`expressionRuntimeVersion "2"`) |
| **`kanonak-codec`** | Write typed data as JSON and read it back, and fingerprint it, given a schema of its package. It depends on `kanonak-canonical` |
| **`kanonak-wire`** | Read and write binary messages, with every read checked against the end of the data (`wireFormatVersion "1"`) |

## Try one

The same integer written two ways has one fingerprint. In JavaScript, after `npm install @kanonak-protocol/canonical`:

```js
import { canonicalHash } from '@kanonak-protocol/canonical';

const order = (lit) => ({ subjects: [{ uri: 'example.com/orders@1.0.0/order-1', statements: [
  { predicate: 'example.com/shop@1.0.0/quantity', value: { lit, datatype: 'kanonak.org/core-xsd/integer' } }] }] });

console.log(canonicalHash(order('0100')) === canonicalHash(order('100'))); // true
console.log(canonicalHash(order('100')));
```

And in Python, after `pip install kanonak-canonical`, the same fingerprint:

```python
from kanonak_canonical import Package, Statement, Subject, TypedScalar, canonical_hash, carrier_of

quantity = TypedScalar(carrier_of("kanonak.org/core-xsd/integer"), "100")
print(canonical_hash(Package([Subject("example.com/orders@1.0.0/order-1", [
    Statement("example.com/shop@1.0.0/quantity", quantity)])])))
```

[The tests they share](#layout) hold every language to the right answers, and [random inputs](./fuzz/README.md) compared
across all seven on every change find where two disagree.

## Compatibility

Every member is on `1.x`, and the promise is: **within a major, a newer runtime
works with code built against an older one**, in every language, at the
source and the binary level. So depend on a floor, not a pin. `^1.0.0` in npm
and Cargo, `>=1.0.0,<2` in pip, `[1.0.0,2.0.0)` in NuGet and Maven, and
`v1.0.0` in Go all resolve packages built across many releases into one
dependency graph.

- A **minor** adds API or behaviour compatibly; a **patch** fixes without
  adding. A breaking change is a new **major**. In Go that also means a
  `/vN` module path, so breaking changes are rare and batched.
- A published conformance vector case never changes within a major, so the
  results every port produces are frozen with it.
- The release pipeline checks all of this against the last published release,
  in every language, before anything publishes. See
  [`PUBLISHING.md`](./PUBLISHING.md#the-1x-compatibility-gate).

The frozen format versions (`canonicalFormVersion`, `expressionRuntimeVersion`,
`wireFormatVersion`) are separate and stricter: a content hash, an evaluation
or a wire encoding never changes under a given format version.

## Layout

```
kanonak-canonical/{python,rust,go,java,csharp,typescript,swift}/        + vectors/
kanonak-codec/{python,rust,go,java,csharp,typescript,swift,wasm}/      + vectors/
kanonak-expression/{python,rust,go,java,csharp,typescript,swift}/      + vectors/
kanonak-wire/{python,rust,go,java,csharp,typescript,swift}/            + vectors/
```

The Swift ports of all four members are exposed as ONE SwiftPM package by the
root [`Package.swift`](./Package.swift) — SwiftPM resolves git-URL dependencies
only against a root manifest, so each member's Swift sources live beside its
other language ports and are surfaced as the products `KanonakCanonical`,
`KanonakCodec`, `KanonakExpression`, and `KanonakWire`.

`kanonak-codec/wasm/` is the 7th codec port: a WebAssembly component
(`wasm32-wasip2`, exporting the `kanonak:codec` WIT interface) built from the
Rust reference — not a reimplementation — and conformance-gated by the same
vectors. See [`kanonak-codec/wasm/README.md`](./kanonak-codec/wasm/README.md).

Each `vectors/` directory is the shared conformance contract: every language
implementation is tested against the same `(input → canonical form, content
hash, serialization)` golden vectors.

[`fuzz/`](./fuzz/README.md) runs the same random inputs through every port of
`kanonak-canonical`, and fails on any difference the vectors don't hold.

## Published packages

| Language | Registry | `canonical` | `codec` | `expression` | `wire` |
|---|---|---|---|---|---|
| Python | PyPI | `kanonak-canonical` | `kanonak-codec` | `kanonak-expression` | `kanonak-wire` |
| Rust | crates.io | `kanonak-canonical` | `kanonak-codec` | `kanonak-expression` | `kanonak-wire` |
| TypeScript | npm | `@kanonak-protocol/canonical` | `@kanonak-protocol/codec` | `@kanonak-protocol/expression` | `@kanonak-protocol/wire` |
| C# | NuGet | `Kanonak.Canonical` | `Kanonak.Codec` | `Kanonak.Expression` | `Kanonak.Wire` |
| Java | Maven Central | `org.kanonak:kanonak-canonical` | `org.kanonak:kanonak-codec`, and `org.kanonak:kanonak-codec-jackson` at its version | `org.kanonak:kanonak-expression` | `org.kanonak:kanonak-wire` |
| Go | proxy | `github.com/kanonak-protocol/runtime/kanonak-canonical/go` | `.../kanonak-codec/go/v3` | `.../kanonak-expression/go` | `.../kanonak-wire/go` |
| Swift | this repo, root `v*` tag | `KanonakCanonical` | `KanonakCodec` | `KanonakExpression` | `KanonakWire` |
| Wasm component | GHCR (OCI) | — | `ghcr.io/kanonak-protocol/codec` | — | — |

Swift has no central package registry — a public repo plus ROOT semver tags IS
the ecosystem's registry mechanism, so a consumer depends on the repo URL and
picks the product(s) they need:

```swift
.package(url: "https://github.com/kanonak-protocol/runtime", from: "2.0.0"),
```

Tags `v0.2.0`–`v0.4.0` predate the root `Package.swift` and cannot resolve, so
`v0.5.0` is the first Swift-consumable version — but it shipped
`KanonakCanonical` + `KanonakCodec` only. **`KanonakExpression` and
`KanonakWire` require `v0.6.0` or later.**

**Before `v3.12.2`, `KanonakCanonical` on Linux didn't normalize some rare text to Unicode's NFC, so its hash was wrong:**
Hangul whose final consonant is a character of its own, a character above U+FFFF followed by a combining mark, and a
combining mark that decomposes into several, such as Tibetan's U+0F73, after another mark. If you stored a hash of a
package holding such text, compute it again
([runtime#109](https://github.com/kanonak-protocol/runtime/issues/109)).

The `kanonak-codec` Wasm component ships as a wkg-format OCI artifact, tagged
with the codec version:

```sh
wkg oci pull ghcr.io/kanonak-protocol/codec:2.0.0 -o codec.wasm
```

## Releasing

See **[`PUBLISHING.md`](./PUBLISHING.md)** for the strategy and
**[`release-targets.yml`](./release-targets.yml)** for the single source of truth
on every registry connection, account, and secret. Publish order is always
`canonical` → `codec`, gated on the conformance vectors.

## License

[Apache-2.0](./LICENSE).
