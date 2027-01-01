# @kanonak-protocol/canonical

The canonical form + content hash for the [Kanonak Protocol](https://kanonak.org) —
the TypeScript port of `kanonak.org/canonical-form` (`canonicalFormVersion "1"`),
verified byte-for-byte against the shared golden vectors. The identity primitive
every generated SDK content-addresses through.

```ts
import { canonicalForm, canonicalHash } from '@kanonak-protocol/canonical';
import type { CanonicalInput } from '@kanonak-protocol/canonical';

const input: CanonicalInput = {
  subjects: [
    {
      uri: 'example.com/data@1.0.0/a1',
      statements: [
        { predicate: 'example.com/schema@1.0.0/qty', value: { lit: '0100', datatype: 'kanonak.org/core-xsd/integer' } },
      ],
    },
  ],
};

canonicalForm(input); // deterministic, representation-independent JSON
canonicalHash(input); // sha256:… — matches `kanonak hash`
```

`canonicalScalarLexical` checks one value: it gives the canonical text of a value its
datatype can hold, and throws for any other, by the rule the content hash uses.

```ts
import { canonicalScalarLexical, Carrier } from '@kanonak-protocol/canonical';

canonicalScalarLexical(Carrier.Date, '2027-01-01'); // '2027-01-01'
canonicalScalarLexical(Carrier.Date, ' 2027-01-01 '); // '2027-01-01': XML Schema allows spaces around a date
canonicalScalarLexical(Carrier.Date, '2027-02-30'); // throws: February has no day 30
```

`carrierOf` gives the `Carrier` of a datatype's address, or `undefined` for one the
canonical form doesn't know.

`canonicalFormVersion: "1"` — the content-address rules are frozen and evolve
only by minting a new version.

Source & issues: https://github.com/kanonak-protocol/runtime
