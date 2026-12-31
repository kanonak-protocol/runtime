# kanonak-expression

The Kanonak **expression runtime** — `expressionRuntimeVersion: "2"`.

A small, deterministic tree-walker that folds a `kanonak.org/transformations`
(`tx`) + `kanonak.org/math` expression to a **value**. The codec family's
third member: `canonical` content-addresses, `codec` serializes, **`expression`
evaluates**. Generated SDKs reference it so a typed expression can be *run*, not
just *represented* — without each language hand-writing (and diverging on) an
evaluator.

Every language port (Python, JavaScript/TypeScript, Go, Rust, Java, C#, Swift)
produces identical values for the shared parity vectors in
[`vectors/`](./vectors), including the determinism traps that expose language
differences.

## Ports

Every port passes BOTH vector files: `expression-vectors.json` (v1 — the
numeric-regression gate, unchanged) and `expression-vectors-2.json` (the v2
value-domain surface).

| Language | Path | v1 vectors | v2 vectors | Conformance command |
|---|---|---|---|---|
| TypeScript | [`typescript/`](./typescript) | ✅ | ✅ | `npm run conformance` |
| Rust | [`rust/`](./rust) | ✅ | ✅ | `cargo test` |
| Python | [`python/`](./python) | ✅ | ✅ | `python conformance.py ../vectors` |
| Go | [`go/`](./go) | ✅ | ✅ | `go test ./...` (or `go run ./cmd/conformance`) |
| Java | [`java/`](./java) | ✅ | ✅ | `javac -d out src/main/java/org/kanonak/expression/*.java conformance/Conformance.java && java -cp out Conformance ../vectors` |
| C# | [`csharp/`](./csharp) | ✅ | ✅ | `cd csharp && dotnet run --project test/Kanonak.Expression.Conformance -- ../vectors` |
| Swift | [`swift/`](./swift) | ✅ | ✅ | `swift test --filter ExpressionVectorTests` (at the repo root) |

All seven ports are conformance-verified: six on the development host, Swift
in CI (swift:6.1, run 31351227813 — no local Swift toolchain here).

Every port compiles a `Matches` pattern itself, by the same steps, and takes
its case folding from one generated table
(`node gen-folding/generate.mjs`, which CI runs with `--check`).

## The three layers

1. **Dispatch — derived from the ontology.** An operator's shape falls out of
   its `tx` superclass: `UnaryNumericOp` → unary `value`; `BinaryArithmetic` /
   `BinaryComparison` → binary; `BooleanLogic` → n-ary `operands`;
   `ListSourcedExpression` / `ListAggregate` → `source`; `IteratingExpression`
   → `source` + `loopVar` + a body; plus the structural shapes the hierarchy
   can't imply (`Not`'s `operand`, `Clip`'s ternary, `Contains`'
   haystack/needle, `Matches`' matchSource/pattern).
2. **Primitives — the one authored, determinism-bearing artifact.** Tables from
   operator URI to its fold, matched per language. This is where determinism is
   pinned and frozen.
3. **The fold.** Operators recurse + apply a primitive; literals yield their
   value; **everything else is the caller's**.

## The runtime is a pure operator engine

It knows operators and literals. **Every other node** — a `tx.VarRef`, a domain's
typed `refersTo` VarRef, a host graph read, a `Step` / `Time` / `Smooth` /
`Delay`, any future leaf — is handed to a caller-supplied hook:

```
resolve(node, ctx, evaluate) -> Value
```

`ctx` is opaque caller state (the binding env, a graph handle, a sim clock,
integration state); `evaluate` is passed back so a domain leaf containing
sub-expressions can recurse into the kernel. The runtime never privileges
`tx.VarRef` as a *binding* mechanism — it is just one leaf a domain may resolve.
**A property read is a caller leaf that returns a list**: the kernel NEVER
touches a graph, in any language, ever. Operators (shared, derived) on one
side; variable binding, graph access, and domain-leaf semantics (the caller's
`resolve`) on the other.

## Value domain (new in version 2)

`number | string | ref | list`.

- **Booleans and comparison results are `1` / `0` numbers** (the v1 rule,
  unchanged), so every language keeps one numeric path for logic.
- A **ref** is a canonical versionless URI identity
  (`publisher/package/name`), compared by URI-key equality — the same identity
  rule the ordered comparisons and `tx.Equals` share. In JSON (vectors, tree
  interchange) a ref is `{"ref": "publisher/package/name"}`.
- A **list** is an ordered sequence of values.
- **There is no null: absence is the empty list.** A caller leaf for a
  property with no values returns `[]`; `IsSet` distinguishes; `Count` of
  absence is `0`. A scalar `source` promotes to a one-element list.
- Kinds that exist only in a host object model — a *boolean-typed* statement
  (booleans are numbers here) or an *embedded* node — are answered by the
  host: `IsBoolean` / `IsEmbedded` are NOT kernel operators and fall through
  to `resolve`, where the host has full fidelity.

## Error contract (frozen by `expressionRuntimeVersion`)

The v1 traps, unchanged: **Round** half away from zero; **Modulo** floored,
errors on zero; **Sign(0) = 0**; **Divide by zero**, **Ln/Log10 of ≤ 0**,
**Sqrt of < 0** — explicit runtime errors, never `NaN`/`Inf`. Only these are:
any other result past a double's range is an infinity or `NaN`, as below.

The v2 extension splits by role:

- **Computations fail LOUD.** Arithmetic / unary-numeric / boolean-logic
  operators on a non-number, an aggregate over a non-numeric element,
  `Min`/`Max`/`Average`/`Median` on an empty list, a nested list in `Join`, a
  non-string `Matches` source, an out-of-subset `Matches` pattern, a
  non-integer or negative `ListItemAt` index, a `NameBasedUuid` namespace
  that isn't a UUID in canonical text, a non-string or ill-formed name, an
  unknown `uuidFormat`, an `EpochMilliseconds` or `EpochDays` source that
  isn't a date-time or a date in its lexical form, or whose count passes
  2^53 - 1, a `UriPublisher`, `UriPackage` or `UriName` ref that isn't
  `publisher/package/name`, a part given to `concat` that is a URI segment
  with no value, text given to `normalize` that holds a lone surrogate or a
  kind that isn't one of its four — all raise, never coerce.
- **Predicates fail CLOSED.** `Equals` on any cross-kind pair (a URI is never
  equal to the string spelling of it; lists are containers, never equal), the
  ordering comparisons (`GreaterThan` et al.) on non-numeric operands, and
  `StartsWith` on any operand but a well-formed string return `0`, never error — the rule the reference engine and SHACL share: a
  non-comparable value falsifies a constraint, it doesn't crash the gate.

A change to any primitive, value rule, or dispatch entry requires a **new**
`expressionRuntimeVersion`, never an edit in place. Adding an operator, or
widening the `Matches` subset (an error becoming a defined result), is
additive **within** a version. **Every v1 vector passes unchanged under v2**
— the conformance suite runs the v1 file through the v2 kernel as the
regression gate.

**Past a double's range**, arithmetic is IEEE 754's, alike in every language
since 1.10.1. A result too large is an infinity (`1e200 * 1e200`, `Exp(1000)`,
`Power(0, -1)`), never an error, and a result that has no value is `NaN` (an
infinity less itself, `Power(-8, 0.5)`). So `Power(0, -1)` is an infinity though
`1 / 0` is an error, and `Power(-8, 0.5)` is `NaN` though `Sqrt(-8)` is an
error. `NaN` equals nothing, itself included,
and every ordering of it is `0`. `Minimum`, `Maximum`, `Clip`, `Median` and
`Sign` of a `NaN` are `NaN`, and `Sqrt`, `Ln` and `Log10` refuse it. `0` and
`-0` are equal; `Sign` and `Median` give `0` for either.

**Text is compared character by character**, in `Equals`, `Contains`,
`StartsWith` and between references: `é` written as one character isn't equal
to `e` and an accent written apart. A host that wants them equal normalizes
first.

## Operators

| Group (dispatch) | Operands | Operators |
|---|---|---|
| `BinaryArithmetic` | `arithLeft`, `arithRight` | Add, Subtract, Multiply, Divide, Power, Modulo, Minimum, Maximum |
| `UnaryNumericOp` | `value` | Abs, Negate, Exp, Ln, Log10, Sqrt, Floor, Ceil, Round, Sign |
| `BinaryComparison` | `compareLeft`, `compareRight` | Equals (polymorphic), GreaterThan, LessThan, GreaterThanOrEqual, LessThanOrEqual, StartsWith (1.3.0) |
| `OrderedComparison` | `compareLeft`, `compareRight`, `viaProperty` | IsAtLeast, Dominates |
| `BooleanLogic` | `operands` (list) | And, Or |
| (direct) | `operand` | Not |
| (direct, ternary) | `clipValue`, `clipLower`, `clipUpper` | Clip |
| `ListAggregate` | `source` | Count, Sum, Min, Max, Average, Median (1.8.0) |
| `ListSourced` | `source` (+ data) | Join (`separator`), Reverse |
| (direct) | `source`, `itemIndex` | ListItemAt |
| (direct) | `haystack`, `needle` | Contains |
| (direct) | `checkExpr` | IsSet |
| `IteratingExpression` | `source`, `loopVar`, body | Filter (`predicate`), ListMap (`mapBody`), ForEach (`emit`) |
| `KindPredicate` | `kindCheck` | IsString, IsNumber, IsReference, IsList |
| (direct) | `matchSource`, `pattern` (data) | Matches |
| (direct) | `uuidNamespace`, `uuidName`, `uuidFormat` (data, optional) | NameBasedUuid (1.2.0) |
| `EpochCount` | `temporalSource` | EpochMilliseconds, EpochDays (1.4.0) |
| (direct) | `uriPublisherOf`, `uriPackageOf`, `uriNameOf` | UriPublisher, UriPackage, UriName (1.5.0) |

Literals: `IntegerLiteral`, `DecimalLiteral`, `BooleanLiteral` (→ `1`/`0`),
`StringLiteral`, `UriLiteral` (→ a ref value; doubles as the identity leaf
inside ordered comparisons).

A `BooleanLiteral`'s `booleanLiteral` is read as `xsd:boolean`, its declared
range, reads it: a JSON `true` or `false`, or one of its lexical forms `"true"`,
`"false"`, `"1"` and `"0"`. Anything else, a missing value, a list, a number,
`null` or any other string, is a loud error naming what it holds (1.9.1). Before
1.9.1 every such value folded to `0`, and `"1"` did too
([runtime#103](https://github.com/kanonak-protocol/runtime/issues/103)).

An `IntegerLiteral`'s and a `DecimalLiteral`'s value is a number, or its text:
digits with a sign, a point or an exponent, as in `"-1.5"`, `".5"` and `"1e5"`.
Anything else is a loud error: a missing value, any other text, white space
around a number included, and a number past a double's range, which would be
lost without a word (1.10.1). Before 1.10.1 each language's own reader decided,
so `" 1"`, `"1_000"`, `"0x10"`, `"INF"`, `"1d"` and `""` were each a number in
some languages and an error in others
([runtime#132](https://github.com/kanonak-protocol/runtime/issues/132)).

A number is only as exact as the JSON reader that gave it. In Rust, this crate turns on `serde_json`'s
`float_roundtrip`, which Cargo then applies to the whole program, so each number is the double nearest its
digits. In Swift the host picks the reader, and on Linux Foundation's `JSONSerialization` can change a number's
last digit, `-0.000423842864577` for one. Its text, `"-0.000423842864577"`, is read exactly in every port.

List-family semantics are the SDK reference engine's, frozen as vectors:
`Sum` on empty = 0; `Min`/`Max`/`Average`/`Median` on empty = loud error; `Count`
type-agnostic; `Median` is the middle number once sorted, or on an even count
the `Average` of the two middle numbers, `(a + b) / 2`, and every element must
be a number, not only the middle ones; `Join` stringifies numbers per the ECMAScript rule RFC 8785
pins (the same serialization the canonical layer implements in every port)
and refs to their local name; `Sum` and `Average` add each number in turn, with
no correction for rounding; `ForEach` flattens one level (an empty body
list contributes nothing — absence doing the skip).

The remaining iterating family (`WindowedMap`, `PairwiseMap`, `Scan`,
`DistinctBy`, `PartitionBy`) is additive within v2 under the reserved lambda
shape below.

### Which classes the kernel folds — `evaluates` (1.1.0)

`evaluates(typeUri)` is true exactly for the classes in the table above and
the literals: the node classes the kernel folds itself. It is false for
everything `evaluate` hands to the caller's `resolve`: a binding (`VarRef`;
the kernel binds only its own iterators' loop variables), a graph read
(`PropertyRead`), a domain leaf, and an expression class only a host engine
implements (`Let`, `When`, `Concat`, `Normalize`, `Fallback`, `Traverse`, `DistinctBy`, the
host kinds `IsBoolean` and `IsEmbedded`, `UriVersion` and `SubjectUri`, …). A host that compiles authored
expressions checks each tree against it — every node either `evaluates`, or
is a leaf the host resolves — instead of probing `evaluate` class by class.
Each port answers it from the fold's own dispatch, and
`expression-surface-vectors.json` pins the set across ports.

## Lambda binding (the one genuinely-new dispatch shape)

The iterating operators bind their `loopVar` per element. Within an iterating
operator's body — and ONLY there — a `tx.VarRef` whose `varName` names a
lexically-enclosing `loopVar` is resolved by the kernel to the bound element
(innermost binder wins; shadowing is lexical). Every other leaf, including a
`VarRef` naming anything else, still goes to the caller's `resolve`. This is
the scoped exception to "the kernel never privileges VarRef": VarRef is the
bound-variable mechanism of the kernel's own binders, nothing more.

The `evaluate` handed back to `resolve` carries the frames in force at the
leaf, so a caller subtree keeps the lexical scope it was written in. That is
what makes the documented caller-leaf shape work inside a body:
`Filter(items, it => PropertyRead(it, size) == 20)` — the binding of `it` is
the kernel's, the read of `size` is the caller's, and the caller's
`PropertyRead` evaluates its `readSource` through the hand-back and gets the
element. (Runtime releases before **0.3.2** dropped the frames at the
hand-back, so this shape raised "unbound variable" — runtime#25; a consumer
pinning a floor below 0.3.2 keeps that behaviour.) Inside a body the kernel's
binding wins over any caller binding of the same name — innermost binder,
uniformly — and outside the body the caller's binding is untouched; a
generator that knows the caller's namespace should refuse the collision where
it is visible, because the shadowing itself is silent.

## Matches — the pinned regex subset

`Matches(matchSource, pattern)` follows XPath `fn:matches` semantics:
**unanchored** (substring) — authors write `^…$` for a whole-string match.
Without the `m` flag, `$` is the end of the whole text alone, never the place
before a final line break. Until 1.9.2 it was also that in Python, Java, C# and
Swift, so `^[a-z]+$` accepted `admin` and a line feed there
([runtime#118](https://github.com/kanonak-protocol/runtime/issues/118)).

The pattern language is the **RE2-compatible XSD-regex subset**. Since 1.10.0
every port compiles it itself, by the same steps, rather than hand it to its
language's own engine, so a pattern is accepted by every port or by none, and
means the same in each. Until 1.9.2 the engines differed on some patterns
([runtime#122](https://github.com/kanonak-protocol/runtime/issues/122),
[runtime#123](https://github.com/kanonak-protocol/runtime/issues/123)).

**Cost.** The time to test a text grows with the text's length times the
pattern's size, never faster. A pattern has at most **10,000 steps** once its
counts are written out: a character, a class or an assertion is one, `a{3}` is
three, and each optional part and each `|` adds one or two. A larger pattern is
refused. A length limit has no such bound: `^X{m,n}$`, one repeated character
that is the whole pattern after any flag but `m`, is counted, so
`(?s)^.{0,5592408}$` is accepted. A host that takes a pattern from someone it
doesn't trust should limit the text's length too, since 10,000 steps over a long
text is still a lot of work.

A pattern is also at most **10,000 characters** as written, which bounds the
time to compile it in the same way.

**Counting unit — pinned: code points.** `.` and quantifiers count Unicode
code points in every port: an astral-plane character (a surrogate pair in
UTF-16 hosts) is ONE `.`, and `.{3}` matches exactly three code points. This
matches RE2's rune model, Python, and what SHACL/SPARQL string length means —
and it is why the `minLength`/`maxLength` lowering (`(?s)^.{m,}$`) is safe to
express as regex cardinality. The astral vectors gate it, so a port that counts
code units fails conformance, not the tenant.

**Shorthand classes — pinned: ASCII, by textual expansion.** `\d` ≡ `[0-9]`,
`\w` ≡ `[0-9A-Za-z_]`, `\s` ≡ ASCII whitespace (` \t\n\r\f\x0B`), negations
likewise outside classes, so `\d` takes no Arabic-Indic digit and `\s` no
no-break space. `\b`/`\B` are ASCII word boundaries, under `i` too. Negated
shorthands inside a class (`[\D]`) are rejected — inexpressible as fragments.

**Lines.** `.` is any character but a line feed, and any at all under `s`. Under
`m`, `^` and `$` are also the start and the end of a line, which a **line feed
alone** ends: never a carriage return, U+0085 or U+2028. So in a text with
`\r\n`, the `\r` belongs to its line.

**Case.** `i` pairs letters by Unicode's simple case folding (17.0): `ſ` with
`s`, the Kelvin sign with `k` and `ς` with `Σ`, but neither `İ` nor `ı` with
`i`, and never one letter with two, as `ß` and `ss`.

- **Allowed**: literals; `.`; `^` `$`; `|`; `(...)`, `(?:...)`; a
  whole-pattern flag prefix `(?i)` / `(?m)` / `(?s)` (position 0
  only); `*` `+` `?` `{m}` `{m,}`
  `{m,n}`; character classes with ranges and negation; escapes
  `\d \D \w \W \s \S \b \B \n \r \t \f \v \xHH` (per the pinned ASCII
  semantics above), escaped syntax punctuation, and `\-` inside character
  classes. An assertion may be repeated, `a**` and `a+?*` are as `a*`, and a
  `]` or `}` that closes nothing, a `[` in a class and a `]` first in one are
  characters. A pattern may be empty.
- **Rejected, loud error**: lookahead/lookbehind, named groups,
  backreferences, mid-pattern flag groups (`(?i:…)`), `\p{…}`/`\P{…}`, POSIX
  classes (`[[:alpha:]]`), atomic groups, conditionals, comments,
  octal/`\u`/`\x{…}` escapes, escaped space, `\-` outside a class,
  `\b`/`\B`/`\D`/`\W`/`\S` inside a class, and a bare unescaped `{` that is
  not a quantifier (write `\{`).
- **Rejected because engines read them differently**, so that a pattern means
  the same wherever else it's used: `&&`, `--` and `~~` in a class; `+` or `{`
  after a quantifier (`a++`, `a{2}{3}`); a count that starts with 0 (`a{02}`);
  `[]` and `[^]`; a bare `]` after a class that holds a bare `[` (`[[a]]`); a
  class that starts with `]` and holds `[`; and a range that starts with a first
  `]` or with `\-` (`[]-a]`, `[\--a]`).

Out-of-subset patterns error at evaluation — the same fail-closed discipline
as `Round`/`Modulo` — and the adversarial vectors probe exactly the
points where engines diverge. Widening the subset later is additive within v2.

**For a host engine (1.1.0).** `matches(input, pattern)` tests a string
exactly as `Matches` evaluates it, and `validateMatchesPattern(pattern)`
pre-flights an authored pattern by the same rules (an out-of-subset pattern
is an `ExpressionError` from both). An engine that evaluates `Matches` over
its own value domain — the SDK's look and transformation engine, say — calls
these rather than re-implement the dialect: the subset is defined once per
port, here.

**Compiled once, tested many times (1.7.0).** A host that tests one pattern
against many inputs compiles it once, and `matches` is itself that compile
followed by one test. Compiling refuses exactly what `matches` refuses, with
the same error, so an out-of-subset pattern fails when it is compiled, never
at a later test. The test gives exactly what `matches(input, pattern)` gives,
whatever it was given before, so one compiled pattern serves every input, and
threads may share it.

| Port | Compile | Test |
|---|---|---|
| TypeScript | `compileMatches(pattern)` | the function it returns |
| Python | `compile_matches(pattern)` | the function it returns |
| Rust | `MatchesPattern::new(pattern)` | `is_match(&self, input)` |
| Go | `CompileMatches(pattern)` | the function it returns |
| Java | `Expression.compileMatches(pattern)` | the `Predicate<String>` it returns |
| C# | `Expr.CompileMatches(pattern)` | the `Func<string, bool>` it returns |
| Swift | `compileMatches(pattern)` | the closure it returns |

The `matches` cases of `expression-surface-vectors.json` run through both
forms in every port: an error case must be refused when compiled with the
message `matches` gives, and any other case must give its answer twice in a
row from one compiled pattern.

## NameBasedUuid — RFC 9562 version 5 (1.2.0)

`NameBasedUuid(uuidNamespace, uuidName)` yields the version 5 UUID of a name
under a namespace (RFC 9562, section 5.5): SHA-1 over the namespace's 16
bytes followed by the name's UTF-8 bytes, with the version and variant bits
set. The same namespace and name give the same UUID in every port, so an
identifier derived from a declaration, such as the UUID of its versionless
URI, is stated in the declaration rather than computed in each consumer.

- **The namespace** is a string holding a UUID in canonical text, exactly
  `8-4-4-4-12` ASCII hex digits, in either case. Nothing else is read as one:
  a hyphenless, braced or `urn:uuid:` form, a fullwidth digit, or a trailing
  newline is an error, though a language's own UUID parser may accept it.
- **The name** is a string. A list, even of one string, and absence are not.
  A name holding a lone surrogate, which only a UTF-16 or byte-string host
  can hold, is an error, never replaced: it has no UTF-8 form every port
  would agree on.
- **`uuidFormat`** is data, a versionless URI: `tx.canonical-uuid` (the
  default, 36 characters with hyphens) or `tx.hex-uuid` (the 32 digits
  alone). Any other value is an error. The result is always lower-case.

**For a host engine.** `nameBasedUuid(namespace, name, format)` computes it
exactly as the node folds, so an engine evaluating `NameBasedUuid` over its
own value domain calls it rather than hash a name itself.

## StartsWith — a prefix test (1.3.0)

`StartsWith(compareLeft, compareRight)` is `1` when the string `compareLeft`
begins with the string `compareRight`, and `0` otherwise. Both operands are
expressions, so a prefix can be read from another value, where `Matches`
takes its pattern as data.

- **Code point by code point,** with no case folding and no Unicode
  normalization: a decomposed `é` doesn't start with the precomposed one, and
  a prefix may end before a combining mark. On well-formed strings a prefix
  of UTF-16 code units, of UTF-8 bytes and of code points is the same, so
  each port compares in its own string's units.
- **Every string starts with the empty string.**
- **A predicate, so it fails closed:** a number, a ref, a list (even of one
  string) or absence on either side gives `0`, never an error. So does a
  string holding a lone surrogate, which only a UTF-16 or byte-string host
  can hold, and which isn't well-formed Unicode. No vector holds one, since
  JSON parsers disagree on reading it, so each port pins it in code.
- **Linear** in the length of its operands.

**For a host engine.** `startsWith(input, prefix)` decides two strings exactly
as the node folds them, so an engine evaluating `StartsWith` over its own
value domain calls it.

## EpochMilliseconds and EpochDays — a date read as a number (1.4.0)

`EpochMilliseconds(temporalSource)` is the instant an `xsd:dateTime` names,
as the whole milliseconds since 1970-01-01T00:00:00Z, and
`EpochDays(temporalSource)` the calendar day an `xsd:date` names, as the
whole days since 1970-01-01, each negative before it. The value domain has
no date kind, so a date reaches the kernel as a string, and the ordering
comparisons fail closed on strings. Read as numbers, two dates order with
`LessThan` and its siblings, and `Subtract` gives the time between them.

- **XSD 1.1's lexical forms only** (Part 2, 3.3.7 and 3.3.9), matched as a
  whole string by each port, in ASCII digits: no surrounding whitespace, no
  lower-case `t` or `z`, no leap second (`:60`), and a day its month has.
  Each port reads the fields from its own match of XSD's own expression,
  never a language's date parser, whose forms and ranges differ.
- **A date-time must carry a time zone,** since the instant of one without
  is indeterminate. A date's time zone is read and ignored, so `EpochDays`
  counts the day as written.
- **A fraction finer than a millisecond is floored,** toward the earlier
  instant, so `1969-12-31T23:59:59.9995Z` is `-1`. `24:00:00` is the next
  day's first instant.
- **The proleptic Gregorian calendar, year 0 being 1 BCE,** as XSD 1.1 has
  it, so years before 1970, year zero and negative years all count. Each port
  counts days with Howard Hinnant's `days_from_civil`, in 64-bit integers.
- **A count past 2^53 - 1 is refused,** since a number no longer holds every
  whole value there: from `-283457-03-21T15:00:59.009Z` to
  `287396-10-12T08:59:00.991Z` in milliseconds. A year of more than 15 digits
  is refused before any arithmetic, which keeps a 64-bit day count from
  overflowing, and a day count further than 104 249 992 from zero before it's
  multiplied into milliseconds, which no instant in range has: in 64 bits,
  `10522000000-01-01T00:00:00Z` would otherwise wrap to a count in range.
- **A computation, so it fails loud:** a source that isn't a string (absence,
  the empty list, among them), or a string outside the form, raises. A value
  that may be absent is guarded with `IsSet`.

**For a host engine.** `epochMilliseconds(text)` and `epochDays(text)` read a
string exactly as the nodes fold it, so an engine evaluating either over its
own value domain calls them rather than parse a date itself.

## UriPublisher, UriPackage and UriName — a reference's segments (1.5.0)

`UriPublisher`, `UriPackage` and `UriName` of a ref are its canonical
versionless URI's three segments, `publisher/package/name`, each a string,
so an expression can compare a reference's publisher or package with
another's, or its name with an identifier.

- **A source that isn't a ref folds to absence,** the empty list: a string,
  even one spelling a URI, a number, a list (even of one ref), and absence
  itself. That is `transformations`' "undefined for unrecognised sources" in
  the kernel's terms, as the SDK's engine answers `undefined`. It fails closed
  where a check uses it: absence is unset, and equal to nothing.
- **A ref that isn't `publisher/package/name` raises:** fewer or more than two
  `/`, an empty segment, or a version on its package. A kernel ref is
  versionless, and each port splits on `/` alone, keeping empty segments, so
  none reads a malformed one some way of its own.
- **`UriVersion` is not folded,** and `evaluates` is false for it. A kernel
  ref names no version, so it could only answer the empty string, and an
  expression using it would look checked and pass every value. A host engine
  whose references keep their version folds it there.

**For a host engine.** `uriSegments(uri)` splits a URI exactly as the three
fold a ref, so an engine evaluating them over its own value domain calls it.

## Concat, for a host engine (1.6.0)

`Concat` stays a host's: `evaluates` is false for it, as 1.5.0 published. The
runtime gives a host its rule instead, defined once in each port.
`concat(parts)` takes each part's node type and the value the host evaluated
it to, and returns them, in order, as one list, as `transformations` defines
it: "a part that yields a list adds its elements". So a host's binding answers
`Concat` in its `resolve`: it evaluates each part with `evaluate`, then calls
`concat`, and `Join` puts a separator between them.

- **A list part adds its elements, one level:** a list inside it stays a list.
  Any other value adds itself, and no parts give the empty list.
- **An empty list adds nothing.** In the kernel it is also absence, and the
  spec's `When` with no `elseBuild` yields it "deliberately: an empty list,
  which Concat adds nothing for". `When` is a host's too, so `concat` sees
  only the empty list it gives back, and can't tell it from any other.
- **A part with no value raises,** as `transformations` has it: a
  `UriPublisher`, `UriPackage` or `UriName` part whose value is the empty
  list, since its source wasn't a ref. Those are the only kernel nodes that
  fold to absence for a missing value, and the SDK's engine refuses the
  `undefined` it gives there.
- **A leaf that may have no value is guarded where it's a part.** By the caller
  convention above, a leaf for a property with no values resolves to the empty
  list, which `IsSet` and `Count` rely on, so `concat` adds nothing for it and
  the joined text can look right with a value missing. Where a part must have
  a value, say so as the spec does: `When` (`IsSet` of it) to make it optional
  on purpose, or a `Fallback`, and a host refuses a missing value it can name.

## Normalize, for a host engine (1.9.0)

`Normalize` stays a host's: `evaluates` is false for it. `transformations`
defines its four kinds in words that each language's string functions read
differently, so the runtime gives a host its rule, defined once in each port.
`normalize(text, kind)` takes the text a host evaluated the source to, and one
of the four kinds by its local name:

| Kind | Its value, in every port | Where a language's own function differs |
|---|---|---|
| `trim-end` | the text without its trailing code points that have Unicode's `White_Space` property | JavaScript's `\s` strips U+FEFF, which isn't `White_Space`, and leaves U+0085, which is; each language's trim has its own set |
| `to-upper` | Unicode's full default uppercase mapping, with no locale: `ß` gives `SS` | Go's `strings.ToUpper` and .NET's `ToUpperInvariant` map one code point to one, leaving `ß`; Java's no-argument `toUpperCase` follows the platform's locale |
| `to-lower` | Unicode's full default lowercase mapping, with no locale and with `Final_Sigma`: a word-final `Σ` gives `ς`, and `İ` gives `i` and U+0307 | Go's `strings.ToLower` and .NET's `ToLowerInvariant` give `σ` for every `Σ` |
| `first-char` | the first code point, or the empty text | a UTF-16 code unit is half of a character outside the BMP, and a grapheme cluster can hold several code points |

- **Text holding a lone surrogate raises,** as `nameBasedUuid` refuses one:
  it isn't well-formed Unicode, and not every port's strings can hold it.
- **`Final_Sigma` is the one condition of Unicode's `SpecialCasing` that
  holds in every language.** A `Σ` lowercases to `ς` when a cased letter comes
  before it and none after it, skipping case-ignorable code points such as a
  combining accent either way, and to `σ` otherwise. A code point that is
  both cased and case-ignorable, such as `ʰ` U+02B0, is skipped as
  case-ignorable, as ICU, JavaScript, Python and Rust read the rule. Java's own
  `toLowerCase` decides by word boundaries instead, so its port applies the
  rule itself, as the Go, .NET and Swift ports do.
- **The case mappings are those of each port's Unicode version.** They change
  rarely, but a letter added in a newer version of Unicode may have no mapping
  in an older one, so the vectors hold only letters every port's version maps
  alike.

## Ordered comparisons

`IsAtLeast` / `Dominates` compare **ordered vocabulary members** — members of a
closed set ranked by an `owl:TransitiveProperty` — by consulting that property's
transitive closure. Identity is canonical versionless URI equality
(`publisher/package/name`), the same rule as `tx.Equals`; the ordering is never
a projected ordinal, so inserting a member into a scale cannot silently shift
the meaning of persisted rules.

- **The closure is caller-supplied evaluation context** (`EvalOptions.closures`:
  `property → member → reachable members`). Flat, already-closed data —
  typically the SDK reasoner's `prp-trp` saturation emitted at code-generation
  time. The kernel does set membership only; it never resolves a package or
  computes a closure, the same division that keeps variable binding out of the
  kernel. A missing closure table is a loud error, never a silent false.
- **`IsAtLeast` is reflexive at the operator** (same member → true) so a
  strictly-ordered vocabulary need not declare itself reflexive to be
  comparable; **`Dominates` is strict** (same member → false).
- **Unrelated members yield false, not an error** — the fail-closed direction
  for a predicate.
- Operand leaves: `UriLiteral` is kernel-known (its `refTo` IS the identity,
  as a literal's value is its number), and so is a `VarRef` naming an enclosing
  loop's variable, which is the member it's bound to, innermost loop first
  (1.11.0). One bound to a value that's no reference is an error. Any other leaf
  goes to the caller's `resolveRef(node, ctx)` — the identity-domain mirror of
  `resolve`.
- **An operand that resolves to nothing is an error** naming it, whether
  `resolveRef` gave nothing or an empty text (1.11.0). Two of them would
  otherwise be the same member, so a name mistyped on both sides would satisfy
  `IsAtLeast`.

## explain — the verdict tree

`explain(node, ctx, resolve, options)` evaluates and returns a trace mirroring
the expression — the regex-debugger view: each evaluated node with its own
verdict (`type`, `value`, `children`). `evaluate` stays a bare value and is
untouched by tracing; every parity vector runs through both entry points and
their values must agree, so they cannot drift. The trace is a runtime return
shape, not an ontology class — nothing authors one. (A host assembling an
AUTHORED report — e.g. a SHACL ValidationReport — builds it FROM these traces;
the report vocabulary lives with the host's ontology, not here.)

### The trace↔expression contract (runtime#26)

A trace node carries a verdict, not a label: it says `PropertyRead = 10`, not
*which property* was read or *on which element*. Both are recoverable, but
only by walking the trace and the expression together — and the two trees do
NOT mirror node-for-node. The trace's shape follows the operator's **dispatch
group** (the table above), and a walker keyed on the group stays correct when
the group gains operators (the reserved iterating family is additive for
`evaluate` AND for every trace consumer only under this rule). There are
exactly four shapes:

| Group | Trace children | Pairing with the expression |
|---|---|---|
| every other group (`UnaryNumericOp`, `BinaryArithmetic`, `BinaryComparison`, `ListAggregate`, `ListSourced`, `KindPredicate`, the direct operators) | one per operand, in the operand order of the table above | positional: child *i* ↔ operand *i* |
| `BooleanLogic` (`And`, `Or`) | a **prefix** of `operands` — operands after the deciding one are ABSENT (the same short-circuit as `evaluate`; the trace is truthful about what ran) | child *i* ↔ `operands[i]`; a missing tail means "never evaluated", never "evaluated to nothing" |
| `OrderedComparison` (`IsAtLeast`, `Dominates`) | **none** — the node carries the resolved `leftRef` / `rightRef` identities instead | nothing to pair; the verdict is on the node |
| `IteratingExpression` (`Filter`, `ListMap`, `ForEach`, and the reserved family) | the **source** trace, then **one body trace per element** — every element, including one a `Filter` rejects (its body verdict is `0`) | `children[0]` ↔ `source`; body trace *k* ↔ the body operand, evaluated with `loopVar` bound to **element *k* of the source value coerced to a list** |

The coercion in the last row is the one place a walker silently goes wrong: a
source that resolves to ONE value (the caller convention — absent → `[]`, one
→ itself, many → a list) is iterated as a one-element list, but the source
trace carries the scalar. `children[0].value[k]` is the element only when the
value IS a list; the rule is "element *k* of the source value coerced to a
list". Pinned by `filter-trace-scalar-source-is-coerced-to-a-list`.

So, to answer "which element failed and what was read" for
`Count(Filter(items, it => PropertyRead(it, size) == 20))`: the Filter's
`children[0].value` is the element list; body trace *k* is the verdict for
element *k*; inside it, the `PropertyRead` leaf's `value` is what came back
and the paired expression node's `readProp` is what was asked for. A caller
leaf appears as a leaf carrying its resolved value — what the caller did to
produce it is the caller's business and is not traced. Pinned by
`filter-trace-pairs-body-k-with-source-element-k` and
`list-map-caller-leaf-reads-each-element`.

### align — the walk, once per port (0.3.3)

Every consumer that wants to LABEL a verdict — a generated `format(explanation)`
in each language binding — must perform the walk above, and there are seven
of them. So the walk ships here, next to the group table it depends on, and
grows with it: `align(expr, trace)` pairs the two trees and returns, per node,
the expression node (where `readProp`, `varName`, … live), its trace node,
`operand` (the key on the parent expression through which the node was
reached; absent at the root), `index` (the position within a list operand, or
the element index of an iterating body), `element` (`{loopVar, value}` for an
iterating body — element *index* of the source value coerced to a list) and
`children`. It pairs; it never renders — no strings, no display choices — so
it is portable and pinnable. A trace that does not fit the expression (a
different node type, a child count the group's shape does not allow) is an
ERROR, never a best-effort pairing that would label the wrong node.

[`vectors/expression-alignment-vectors.json`](./vectors/expression-alignment-vectors.json)
pins it in all seven ports — including the two cases that mislabel silently
without it: a short-circuited `And` (the aligned tree has ONE child) and a
scalar source (`element` is the scalar, not `[k]` of it) — plus every direct
operator's child order, nested binders with the same `loopVar`, and the two
rejections. `expectError` there means: the trace of `expr`, aligned against
`alignExpr`, must be refused.

## Totality

Evaluation always terminates: the operator set has no loops, no recursion
beyond tree depth, and no unbounded iteration — an expression over a finite
tree performs a bounded fold (iterating operators are bounded by their finite
source lists), ordered comparisons are set-membership lookups in supplied
data, and `Matches` takes time in proportion to its text's length times its
pattern's size, which is bounded ([Matches](#matches--the-pinned-regex-subset)). This
is a stated property of the runtime, not an accident: predicates evaluated
over third-party-authored rules (access decisions, policy checks, conformance
gates) may rely on it.

## Vectors

Three evaluation files, all required for a v2-complete port, and one for the
public surface:

- [`vectors/expression-vectors.json`](./vectors/expression-vectors.json) —
  the v1 parity gate (69 vectors, unchanged). **Every vector passes unchanged
  under a v2 kernel**; this file is the proof that the numeric core did not
  move.
- [`vectors/expression-vectors-2.json`](./vectors/expression-vectors-2.json)
  — the v2 surface: the value domain, the list/aggregate/membership family,
  lambda binding, polymorphic `Equals`, kind predicates, and the `Matches`
  subset with its adversarial divergence probes, `NameBasedUuid` (1.2.0),
  checked against Python's `uuid.uuid5`, with the namespace forms and
  operand kinds it refuses, `StartsWith` (1.3.0), with the normalization,
  astral and operand-kind cases, and `EpochMilliseconds` and `EpochDays`
  (1.4.0), each value computed with Python's `datetime` and whole 400-year
  cycles rather than the ports' algorithm, with every edge XSD allows and a
  refusal for each form it doesn't, and `UriPublisher`, `UriPackage` and
  `UriName` (1.5.0), with every kind of source that folds to absence and each
  malformed ref refused.
- [`vectors/expression-alignment-vectors.json`](./vectors/expression-alignment-vectors.json)
  — `align(expr, trace)`.
- [`vectors/expression-surface-vectors.json`](./vectors/expression-surface-vectors.json)
  — `evaluates(typeUri)` for every kernel class and for the leaves and host
  classes it must refuse, `matches(input, pattern)` over the v2 `Matches`
  cases with a literal source and, since 1.10.0, each pattern the ports once
  read differently, and `concat(parts)` (1.6.0), with each kind of
  part, an empty one, and each URI segment with no value refused, and
  `normalize(text, kind)` (1.9.0), with each kind's cases where languages
  differ. A lone surrogate can't be held alike by every port's JSON parser, so
  each port that can hold one pins its refusal in its own runner. Each port
  also cross-checks `evaluates` against the evaluation files: every class they
  fold must report true.

`expr` is the tree; `env` binds `tx.VarRef` names for the conformance
`resolve` hook (values are Values: numbers, strings, arrays, `{"ref": …}`
objects); `graph` is a host graph for the hook's `tx.PropertyRead` caller leaf
(ref URI → property → Value — the leaf evaluates `readSource` through the
handed-back `evaluate`, requires a ref, and returns absent → `[]`, several
values → a list, one value → itself: the reference engine's convention,
pinned by the vectors so every port's harness agrees rather than each
inventing it); `refEnv` binds identity leaves for `resolveRef`; `expected` is the
exact result (`tolerance` for the few transcendentals where libm differs by
an ULP); `expectError` marks required errors; `trace` structurally asserts
the `explain` verdict tree. Every language port runs both files;
emission/build must fail if any ontology operator lacks a primitive in a
language.
