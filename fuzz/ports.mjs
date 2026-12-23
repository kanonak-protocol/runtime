/** How each port's driver is built and run, from the repository's root. `{out}` is a folder of the port's own. */
export const PORTS = {
  typescript: {
    build: ['canonical', 'codec', 'expression', 'wire'].map((library) => ['npm', 'run', '--silent', 'build', '-w', `@kanonak-protocol/${library}`]),
    run: ['node', 'fuzz/drivers/typescript/driver.mjs'],
  },
  python: { build: [], run: ['python3', 'fuzz/drivers/python/driver.py'] },
  rust: {
    build: [['cargo', 'build', '--quiet', '--release', '--manifest-path', 'fuzz/drivers/rust/Cargo.toml', '--target-dir', '{out}']],
    run: ['{out}/release/kanonak-fuzz-driver'],
  },
  go: { build: [['go', 'build', '-C', 'fuzz/drivers/go', '-o', '{out}/driver', '.']], run: ['{out}/driver'] },
  java: {
    build: [
      ['sh', 'kanonak-codec/java-jackson/jackson.sh', '{out}/jackson'],
      ['sh', '-c', 'javac -d {out} -cp "{out}/jackson/*" kanonak-canonical/java/src/main/java/org/kanonak/canonical/*.java kanonak-codec/java/src/main/java/org/kanonak/codec/*.java kanonak-codec/java-jackson/src/main/java/org/kanonak/codec/jackson/*.java kanonak-expression/java/src/main/java/org/kanonak/expression/*.java kanonak-wire/java/src/main/java/org/kanonak/wire/*.java fuzz/drivers/java/*.java'],
    ],
    run: ['java', '-cp', '{out}:{out}/jackson/*', 'Driver'],
  },
  csharp: {
    build: [['dotnet', 'build', 'fuzz/drivers/csharp/Driver.csproj', '-c', 'Release', '-o', '{out}', '-v', 'quiet', '--nologo']],
    run: ['dotnet', '{out}/Driver.dll'],
  },
  swift: {
    build: [['swift', 'build', '-c', 'release', '--package-path', 'fuzz/drivers/swift', '--scratch-path', '{out}']],
    run: ['{out}/release/Driver'],
  },
};
