# Fuzzing the ports against each other

Runs the same random inputs through a library in all seven languages, and fails when any two ports answer differently,
any port crashes, or one takes far too long. The shared vectors hold the cases someone thought of. This finds the others.

It covers `kanonak-canonical`, each carrier's lexical form, and whole packages through the canonical form and hash; in
`kanonak-codec`, nodes hashed, written, read and matched to a class or an enumeration's member, and a number's JSON read
and written by each language's own typed fields, such as a pydantic model's or a Jackson class's; in
`kanonak-expression`, the patterns of `Matches`, whole expression trees, by `evaluate`, `explain` and `align`, and the two
functions a host calls itself, `normalize` and `concat`; and in `kanonak-wire`, scripts of reads over random bytes, and
of writes.

```sh
npm ci
pip install -r kanonak-codec/python/binding-requirements.txt
node fuzz/run.mjs                                      # what CI runs: a fixed seed, every port
node fuzz/run.mjs --seed random --count 20000          # new inputs, more of them
node fuzz/run.mjs --ports typescript,python,rust       # only the languages you have
node --test fuzz/compare.test.mjs                      # the comparison's own tests
```

It needs each port's toolchain. Where Swift isn't installed, `KANONAK_FUZZ_SWIFT` is the command that runs it in a
container, as the `fuzz` job in `release.yml` sets it.

It shows that the ports agree, not that they're right. A mistake every port shares is for the spec and the vectors.

## When it finds a difference

The report gives the seed, the shortest input that shows it, and what each port answered. Then either:

- **fix it in the same change**, and add the input to the shared vectors, so it stays fixed; or
- **open an issue**, and add it to `known.mjs` with a test in `compare.test.mjs`. The run names it and passes.

The change that fixes a known issue deletes its entry. The default run fails on an entry that explains nothing any more,
so the list never outlives the bugs.

## What a driver does

`drivers/{language}` reads a file of inputs and writes one line of outcome for each. Every text is `x` and the hex of
its UTF-8, so no port's own reading of JSON or of a line comes into it.

| Input line | |
|---|---|
| `lexical {carrier} {text}` | a value to canonicalize for that carrier |
| `form {n} ({uri} {statements}){n}` | a package of n subjects |
| `package {label or -} {json}` | a list of nodes, for `kanonak-codec` to hash as a package |
| `write {json}`, `read {json}` | a node to serialize, or JSON to deserialize |
| `is {type} {json}`, `member {uri}` | a node to match to a class, or a reference to an enumeration's member |
| `bind {field} {text}` | a number's JSON, to read as the type a generated class gives that field, and write again |
| `matches {pattern} {n} {text}{n}` | n texts to test against a pattern |
| `evaluate {bindings} {closures} {node}` | an expression, the variables the host binds, and the closures its orderings use |
| `near {bindings} {closures} {node}` | the same, for `Exp`, `Ln`, `Log10` and `Power`, whose last digits are each language's own |
| `normalize {kind} {text}` | a text to normalize, and the kind's name, which may be no kind's |
| `wire-read {bytes} {read}...` | bytes, and reads to make of them one after another |
| `wire-write {write}...` | writes to make one after another |
| `concat {n} ({type} {term}){n}` | n parts, each its node's type and its value |

`{statements}` is `{n} ({predicate} {value}){n}`, and `{value}` is one of `l {datatype} {text}`, `w {text}` (raw),
`r {uri}`, `e {name or -} {statements}` (embedded) and `i {n} {value}{n}` (a list).

`{json}` is one of a text, `j` and a number's own text in hex, `t`, `f`, `z` (null), `l {n} {json}{n}` (a list) and
`o {n} ({name} {json}){n}` (an object). Every node is read by one schema, which `codec.mjs` holds and each driver is given
as its third argument, a file of JSON. Numbers are ones that every language's own JSON reader holds exactly.

In an expression, a `{term}` is one of a text, `d` and a number's 64 bits in hex, `t` or `f`, `l {n} {term}{n}` (a list),
`r {uri}` (a reference) and `{node}`, which is `n {type} {n} ({field} {term}){n}`. `{bindings}` is `{n} ({name} {term}){n}`,
and `{closures}` is `{n} ({property} {n} ({from} {n} {to}{n}){n}){n}`. The host resolves a `VarRef` to its binding, and
`example.org/host/Same` by evaluating its `of`, and refuses any other leaf.

Bytes are `b` and their hex. A `{read}` is `u8`, `u16`, `u32`, `uuid`, `bytes:{n}`, `utf8:{n}`, `sized` (a length, then that
many bytes), `rest`, `remaining` or `end`. A `{write}` is the same name and its value, `u8:7` or `sized:b0102`, or
`zeros:{n}`, which is `sized` with n zeros. The script goes on after an error, so where a reader stands then is compared too.

| Outcome line | |
|---|---|
| `={hex}`, and the hash after it for a package | the canonical text, a `1` or a `0` for each text tested, an expression's trace, the list of `concat`, or what a codec gave |
| `!` | refused, by the error the port documents for that |
| `?{error}` | any other error, which always fails the run |

What a codec gives is `{json}`, an object's fields sorted by name. For `read` it's the names in `$extra`, the node serialized
again, and its canonical form or `-`. For `bind` it's the value's canonical text and the JSON it's written as. Its input may
be malformed JSON, since it's each language's own reader that's asked. One number written two ways, such as `5` and `5.0`, is
one number.

A script gives each read's value, or `.` for a write, and `!{kind}@{offset or -}` for an error, and at a write script's end
the bytes written.

A trace is `{type} {value} {left reference or -} {right reference or -} {n} {trace}{n}`, with `nan` for any NaN. The driver
fails the run where `evaluate` and `explain` disagree, or `align` refuses an expression's own trace.
