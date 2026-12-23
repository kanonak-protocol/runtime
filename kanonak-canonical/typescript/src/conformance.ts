/**
 * Drives the shared golden vectors through this port: the lexical vectors
 * (carrier + raw -> canonical lexical) and the full-form vectors (CanonicalInput
 * -> canonical form + content hash). Run: `npm run conformance`.
 */
import { readFileSync } from 'node:fs';
import { canonicalForm, canonicalHash, canonicalBase64, canonicalHexBinary } from './index.js';
import { canonicalScalarLexical, Carrier } from './Datatypes.js';
import {
  parseCoordinate,
  parsePackageCoordinate,
  versionlessKey,
  localName,
  displayName,
  lenientVersionlessKey, isReadableBy,
} from './Coordinate.js';

const vdir = new URL('../../vectors/', import.meta.url);
const read = (f: string): any => JSON.parse(readFileSync(new URL(f, vdir), 'utf8'));

let fails = 0;

function runLexical(file: string): void {
  const lx = read(file);
  let lpass = 0;
  for (const v of lx.vectors) {
    if (v.expectError) {
      // Negative case: a valid implementation must reject the malformed lexical.
      try {
        const got = canonicalScalarLexical(v.carrier as Carrier, v.input);
        fails++; console.error(`lexical ${v.id}: expected an error, got ${JSON.stringify(got)}`);
      } catch { lpass++; }
      continue;
    }
    let got: string;
    try {
      got = canonicalScalarLexical(v.carrier as Carrier, v.input);
    } catch (e) {
      fails++; console.error(`lexical ${v.id}: threw ${(e as Error).message}`); continue;
    }
    if (got === v.expected) lpass++;
    else { fails++; console.error(`lexical ${v.id}: expected ${JSON.stringify(v.expected)} got ${JSON.stringify(got)}`); }
  }
  console.log(`${file.replace(/\.json$/, '')}: ${lpass}/${lx.vectors.length} pass`);
}
runLexical('lexical-vectors.json');
runLexical('lexical-ieee-vectors.json');
runLexical('lexical-temporal-vectors.json');

// The binary carriers' functions are exported from the entry point (runtime#83),
// so their vectors run through those exports too, as a consumer calls them.
const binaryExports = new Map<string, (raw: string) => string>([
  [Carrier.HexBinary, canonicalHexBinary],
  [Carrier.Base64Binary, canonicalBase64],
]);
let bpass = 0;
let bcount = 0;
for (const v of read('lexical-vectors.json').vectors) {
  const exported = binaryExports.get(v.carrier);
  if (!exported) continue;
  bcount++;
  let got: string;
  try {
    got = exported(v.input);
  } catch (e) {
    if (v.expectError) bpass++;
    else { fails++; console.error(`exported ${v.id}: threw ${(e as Error).message}`); }
    continue;
  }
  if (v.expectError) { fails++; console.error(`exported ${v.id}: expected an error, got ${JSON.stringify(got)}`); }
  else if (got === v.expected) bpass++;
  else { fails++; console.error(`exported ${v.id}: expected ${JSON.stringify(v.expected)} got ${JSON.stringify(got)}`); }
}
console.log(`binary carriers through the entry point's exports: ${bpass}/${bcount} pass`);

const ff = read('full-form-vectors.json');
let fpass = 0;
for (const v of ff.vectors) {
  const form = canonicalForm(v.input);
  const hash = canonicalHash(v.input);
  const ok = form === v.expectedCanonicalForm && hash === v.expectedHash;
  if (ok) fpass++;
  else {
    fails++;
    if (form !== v.expectedCanonicalForm) {
      console.error(`full-form ${v.id}: canonical form mismatch\n  expected ${v.expectedCanonicalForm}\n  got      ${form}`);
    }
    if (hash !== v.expectedHash) console.error(`full-form ${v.id}: hash expected ${v.expectedHash} got ${hash}`);
  }
}
console.log(`full-form-vectors: ${fpass}/${ff.vectors.length} pass`);

// No shared case: how large a number may be differs between the languages.
let vpass = 0;
const beyondExact = ['9007199254740992.0.0', '1.9007199254740993.0', '1.0.99999999999999999999'];
for (const version of beyondExact) {
  for (const read of [() => parseCoordinate(`example.org/pkg@${version}/Name`), () => parsePackageCoordinate(`example.org/pkg@${version}`)]) {
    try { const got = read(); fails++; console.error(`version ${version}: expected an error, got ${JSON.stringify(got.version)}`); } catch { vpass++; }
  }
}
if (parsePackageCoordinate('example.org/pkg@1.0.9007199254740991').version.patch === 9007199254740991) vpass++;
else { fails++; console.error('version 1.0.9007199254740991: expected it read exactly'); }
console.log(`version numbers beyond exact (TypeScript only): ${vpass}/${beyondExact.length * 2 + 1} pass`);

const co = read('coordinate-vectors.json');
let cpass = 0;
for (const v of co.parseVectors) {
  if (v.expectError) {
    try {
      const got = parseCoordinate(v.input);
      fails++; console.error(`coordinate ${v.id}: expected an error, got ${JSON.stringify(got)}`);
    } catch { cpass++; }
    continue;
  }
  try {
    const got = parseCoordinate(v.input);
    const e = v.expected;
    const versionOk = e.version === null
      ? got.version === undefined
      : got.version !== undefined
        && got.version.major === e.version.major
        && got.version.minor === e.version.minor
        && got.version.patch === e.version.patch;
    const expectedKey = `${e.publisher}/${e.package}/${e.name}`;
    const ok = got.publisher === e.publisher
      && got.package_ === e.package
      && got.name === e.name
      && versionOk
      && versionlessKey(v.input) === expectedKey
      && localName(v.input) === e.name;
    if (ok) cpass++;
    else { fails++; console.error(`coordinate ${v.id}: expected ${JSON.stringify(e)} got ${JSON.stringify(got)}`); }
  } catch (e) {
    fails++; console.error(`coordinate ${v.id}: threw ${(e as Error).message}`);
  }
}
for (const v of co.packageParseVectors) {
  if (v.expectError) {
    try {
      const got = parsePackageCoordinate(v.input);
      fails++; console.error(`package coordinate ${v.id}: expected an error, got ${JSON.stringify(got)}`);
    } catch { cpass++; }
    continue;
  }
  try {
    const got = parsePackageCoordinate(v.input);
    const e = v.expected;
    const ok = got.publisher === e.publisher
      && got.package_ === e.package
      && got.version.major === e.version.major
      && got.version.minor === e.version.minor
      && got.version.patch === e.version.patch;
    if (ok) cpass++;
    else { fails++; console.error(`package coordinate ${v.id}: expected ${JSON.stringify(e)} got ${JSON.stringify(got)}`); }
  } catch (e) {
    fails++; console.error(`package coordinate ${v.id}: threw ${(e as Error).message}`);
  }
}
for (const v of co.lenientKeyVectors) {
  const got = lenientVersionlessKey(v.input) ?? null;
  if (got === v.expected) cpass++;
  else { fails++; console.error(`coordinate ${v.id}: expected ${JSON.stringify(v.expected)} got ${JSON.stringify(got)}`); }
}
for (const v of co.displayNameVectors) {
  let got: string;
  try {
    got = displayName(v.input);
  } catch (e) {
    fails++; console.error(`coordinate ${v.id}: displayName must be total, threw ${(e as Error).message}`); continue;
  }
  if (got === v.expected) cpass++;
  else { fails++; console.error(`coordinate ${v.id}: expected ${JSON.stringify(v.expected)} got ${JSON.stringify(got)}`); }
}
for (const v of co.readableVectors) {
  const got = isReadableBy(v.written, v.reader);
  if (got === v.readable) cpass++;
  else { fails++; console.error(`coordinate ${v.id}: isReadableBy expected ${v.readable} got ${got}`); }
}
console.log(`coordinate-vectors: ${cpass}/${co.parseVectors.length + co.packageParseVectors.length + co.lenientKeyVectors.length + co.displayNameVectors.length + co.readableVectors.length} pass`);

if (fails > 0) { console.error(`\n${fails} FAILURES`); process.exit(1); }
console.log('\nALL VECTORS PASS');
