# Fuzzing the ports against each other

Runs the same random inputs through a library in all seven languages, and fails when any two ports answer differently
or any port crashes. The shared vectors hold the cases someone thought of. This finds the others.

It covers `kanonak-canonical`, each carrier's lexical form, and whole packages through the canonical form and hash, and in
`kanonak-expression`, the patterns of `Matches`.

```sh
npm ci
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
| `matches {pattern} {n} {text}{n}` | n texts to test against a pattern |

`{statements}` is `{n} ({predicate} {value}){n}`, and `{value}` is one of `l {datatype} {text}`, `w {text}` (raw),
`r {uri}`, `e {name or -} {statements}` (embedded) and `i {n} {value}{n}` (a list).

| Outcome line | |
|---|---|
| `={hex}`, and the hash after it for a package | the canonical text, or a `1` or a `0` for each text tested |
| `!` | refused, by the error the port documents for that |
| `?{error}` | any other error, which always fails the run |
