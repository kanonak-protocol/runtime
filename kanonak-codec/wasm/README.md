# kanonak-codec (WebAssembly component)

The generic, ontology-independent Kanonak codec runtime — as a WebAssembly
component (the 7th port). This is the [Rust reference](../rust) compiled to
`wasm32-wasip2` behind the `kanonak:codec` WIT interface, statically bundling
[`kanonak-canonical`](../../kanonak-canonical/rust) — **not a
reimplementation**. A Wasm host or component holding Kanonak-typed data gets
the exact content-identity contract of the six native ports: byte-identical
canonical form, the same `sha256:` content hash as the `kanonak hash` CLI, and
identical (de)serialization.

**Recompute hashes made before 3.3.4 of nodes holding an `xsd:float` or an `xsd:double`.** This component wrote some of
them with a different last digit from every other port, as [`kanonak-canonical`'s Rust
README](../../kanonak-canonical/rust/README.md) says
([runtime#106](https://github.com/kanonak-protocol/runtime/issues/106)).

## Interface

The surface is JSON text in / JSON text out ([`wit/codec.wit`](./wit/codec.wit)):

```wit
interface codec {
    content-hash:   func(nodes: string, schema: string, pkg: string) -> result<string, string>;
    canonical-form: func(nodes: string, schema: string, pkg: string) -> result<string, string>;
    serialize:      func(node: string, schema: string) -> result<string, string>;
    deserialize:    func(node: string, schema: string) -> result<string, string>;
}
```

`nodes` is a JSON array of typed nodes (the `$`-envelope plus alias-collapsed
fields), `schema` the embedded `CodecSchema`, `pkg` the package context
(`{publisher, packageName, version, label?}`). The schema is just an input
string — the component stays agnostic to how a caller obtained it. From 3.0.0,
`serialize` and `deserialize` carry each integer and decimal value in its JSON
form (kanonak-protocol 4.11.0's `numbers-in-json`, runtime#54), as the native
ports do: a wide integer (`integer`, its four sign-restricted forms, `long`,
`unsignedLong`) and a decimal as a string of their canonical digits, a narrow
integer (`int` and narrower) as a number. `deserialize` reads a wide integer
from a string or a whole number within ±(2^53 − 1), a decimal from a string
only, and a narrow integer from a whole number only, and refuses a value JSON
may already have rounded, or one outside its datatype's range, ending
`[json-number-form]`. An embedded value whose class the schema doesn't hold is
carried as given. Errors are the codec's fail-loud messages; there are no
fallbacks.

The WIT package version is the component's ABI version, and it is the codec
version: `package kanonak:codec@X.Y.Z` always equals the codec release it
ships in, and the release workflow refuses to publish when they differ. A
component importing `kanonak:codec/codec@X.Y.Z` is satisfied by any
semver-compatible export, so a minor or patch release needs nothing from it;
a breaking interface change is a codec major.

## How a number is hashed (3.3.7)

A number is hashed by its value, so `5.0` and `8E+2` in an integer or decimal field are hashed as `5` and `800`, in
every language. A field that holds text, a date, an address, a boolean or binary refuses a number, ending
`[number-in-text]`: pass its text.

Under a datatype this library doesn't know, such as one a publisher declared, a number is hashed as the shortest plain
digits that read back as the same double. **There, a number and its text can hash differently:** the number `5.0` is
hashed as `5`, and the text `"5.0"` as `5.0`. If that matters, pass text. Pass text too for a number with more digits
than a double holds: it's refused, ending `[unsafe-number]`, unless the JSON reader has already rounded it, as most do.

## Fetch

Released components are published to GHCR as wkg-format Wasm OCI Artifacts,
tagged with the codec version (the native `kanonak-codec@X.Y.Z` and the
component `codec:X.Y.Z` ship as one coordinated release):

```sh
wkg oci pull ghcr.io/kanonak-protocol/codec:3.0.0 -o codec.wasm
```

Anonymous pull, no auth — any OCI-capable fetcher (`oras`, etc.) works too.

## Build

```sh
rustup target add wasm32-wasip2
cargo build --target wasm32-wasip2 --release
```

Produces the component at
`target/wasm32-wasip2/release/kanonak_codec_wasm.wasm`
(`wasm-tools component wit` shows the exported `kanonak:codec/codec` surface;
the `wasi:*@0.2` imports come from Rust's std and any component host provides
them).

## Conformance

```sh
cd conformance
npm install
npm run conformance
```

Transpiles the component with [`@bytecodealliance/jco`](https://github.com/bytecodealliance/jco)
and drives the SAME shared golden vectors as the six native ports —
`../vectors/codec-vectors.json`, `codec-vectors-embedded.json`, and
`codec-vectors-types.json` (including the `$ref` object-reference and `$extra`
open-world cases, and the `$types` reject-on-all-three-surfaces + round-trip
contract) — through the component's WIT surface, plus the deserialize and hash
sections of `codec-vectors-compat.json` (reading a node typed at an earlier
compatible version; hashing stays exact-version).
