# kanonak-canonical

The canonical form + content hash for the [Kanonak Protocol](https://kanonak.org) —
the Rust port of `kanonak.org/canonical-form` (`canonicalFormVersion "1"`), verified
byte-for-byte against the shared golden vectors.

The identity primitive every generated Kanonak SDK content-addresses through:
turn typed values into a deterministic, representation-independent canonical form
and its `sha256:` content hash — byte-identical across all six language ports.

## Recompute hashes made before 1.3.1

Before 1.3.1, this crate wrote some `xsd:float` and `xsd:double` values with a different last digit from every other
port, so a package holding one got a different content hash. `16.11` as a float was written `16.110000610351563`, and is
now `16.110000610351562`, as RFC 8785 requires.

It affects a value exactly halfway between two shortest decimals: about 1 in 7 floats of two decimals, and few doubles.
Integers and decimals never were. If you stored a hash this crate made of a package holding a float or a double, compute
it again ([runtime#106](https://github.com/kanonak-protocol/runtime/issues/106)).

Source & issues: https://github.com/kanonak-protocol/runtime
