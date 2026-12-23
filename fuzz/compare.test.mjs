import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import * as bindings from './bindings.mjs';
import { generate } from './canonical.mjs';
import * as codec from './codec.mjs';
import { compare, gone, report } from './compare.mjs';
import * as expressions from './expressions.mjs';
import * as host from './host.mjs';
import { KNOWN } from './known.mjs';
import * as patterns from './patterns.mjs';
import * as wire from './wire.mjs';

const hex = (text) => Buffer.from(text, 'utf8').toString('hex');
const hashed = (text, of = text) => `${accepts(text)} sha256:${createHash('sha256').update(of, 'utf8').digest('hex')}`;
const lexical = (carrier, text) => `lexical ${carrier} x${hex(text)}`;
const accepts = (text) => `=${hex(text)}`;
const PORTS = ['typescript', 'python', 'rust', 'go', 'java', 'csharp', 'swift'];
const normalize = (kind, text) => `normalize x${hex(kind)} x${hex(text)}`;
const answers = (most, odd = {}) => Object.fromEntries(PORTS.map((port) => [port, [odd[port] ?? most]]));
const compared = (line, byPort) => compare([line], byPort, KNOWN);

test('ports that agree have no difference', () => {
  assert.deepEqual(compared(lexical('integer', '1'), answers(accepts('1'))), []);
  assert.deepEqual(compared(lexical('integer', 'a'), answers('!')), []);
});

test('a crash is a difference even where every port crashes', () => {
  const [difference] = compared(lexical('integer', '1'), answers('?panic'));
  assert.equal(difference.unexplained, true);
});

test('a difference with no issue is unexplained, and its report shows the input and every answer', () => {
  const differences = compared(lexical('integer', '\u00071'), answers(accepts('1'), { go: accepts('2') }));
  assert.equal(differences[0].unexplained, true);
  const said = report(differences);
  for (const part of ['\\u00071', 'go: "2"', 'typescript, python, rust, java, csharp, swift: "1"']) assert.ok(said.includes(part), said);
});

const json = (value) => {
  if (value === null) return 'z';
  if (typeof value === 'number') return `j${hex(String(value))}`;
  if (typeof value === 'string') return /^#/.test(value) ? `j${hex(value.slice(1))}` : `x${hex(value)}`;
  if (Array.isArray(value)) return ['l', value.length, ...value.map(json)].join(' ');
  return ['o', Object.keys(value).length, ...Object.entries(value).map(([name, held]) => `x${hex(name)} ${json(held)}`)].join(' ');
};
const PART = { $type: 'example.com/shop@1.2.0/Part' };
const packaged = (fields) => `package - ${json([{ ...PART, ...fields }])}`;
const write = (fields) => `write ${json({ ...PART, ...fields })}`;
const wrote = (fields) => accepts(json({ ...PART, ...fields }));
const bind = (field, text) => `bind ${field} x${hex(text)}`;
const held = (canonical, written) => accepts(`${json(canonical)} ${json(written)}`);

test('each known difference is explained by its own issue', () => {
  const cases = [
    [111, lexical('string', '\u06e1\u089a'), answers(accepts('\u089a\u06e1'), { java: accepts('\u06e1\u089a') })],
    [111, `read ${json({ ...PART, label: '\u06e1\u089a' })}`, answers(accepts(json(['\u089a\u06e1'])), { java: accepts(json(['\u06e1\u089a'])) })],
    [147, bind('int', '4e3'), answers(held('4000', 4000), { rust: '!', go: '!' })],
    [147, bind('short', '-0'), answers(held('0', 0), { rust: '!' })],
  ];
  assert.deepEqual([...new Set(cases.map(([issue]) => issue))], KNOWN.map((k) => k.issue), 'every known issue has a case here');
  for (const [issue, line, byPort] of cases) {
    const [difference] = compared(line, byPort);
    assert.deepEqual(difference.issues, [issue]);
    assert.equal(difference.unexplained, false);
  }
});

test('a known issue explains only its own port and its own difference', () => {
  const cases = [
    [lexical('float', '16.11'), answers(accepts('16.110000610351562'), { rust: accepts('16.110000610351563') })],
    [lexical('string', '\uac00\u11a8'), answers(accepts('\uac01'), { go: accepts('\uac00\u11a8') })],
    [lexical('integer', '\u00a01'), answers('!', { rust: accepts('1') })],
    [lexical('float', '1e44'), answers('!', { python: '?OverflowError' })],
    [lexical('string', '\u{10061}\u0301'), answers(accepts('\u{10061}\u0301'), { swift: accepts('\u00e1') })],
    [lexical('string', '\u{10061}\u0301'), answers(accepts('\u{10061}\u0301'), { go: accepts('\u00e1') })],
    [lexical('string', 'a'), answers(accepts('a'), { swift: accepts('b') })],
    [lexical('string', 'a'), answers(accepts('a'), { csharp: '?ArgumentException' })],
    [normalize('to-upper', '\u03b9\u0308\u0301'), answers(accepts('\u0399\u0308\u0301'), { swift: accepts('\u03aa\u0301') })],
    [bind('int', '4e3'), answers(held('4000', 4000), { rust: held('4001', 4001) })],
    [bind('int', '4e3'), answers(held('4000', 4000), { java: '!' })],
    [bind('long', '4e3'), answers(held('4000', '4000'), { go: '!' })],
    [bind('int', '"4"'), answers(held('4', 4), { go: '!' })],
    [bind('int', '5'), answers(held('5', 5), { go: '!' })],
    [packaged({ label: 'a', size: 5, count: [], $types: [PART.$type, null] }), answers(hashed('a'), { typescript: hashed('b') })],
  ];
  for (const [line, byPort] of cases) assert.equal(compared(line, byPort)[0].unexplained, true, line);
});

const form = (text) => `form 1 x${hex(text)} 0`;
const [ordered, unordered] = ['\u089a\u06e1', '\u06e1\u089a'];

test('no issue explains a wrong hash', () => {
  const cases = {
    'the right text where a mark would let #111 explain it': [form('a\u0301'), answers(hashed('a\u0301'), { go: hashed('a\u0301', 'b') })],
    'the text #111 is about': [form(unordered), answers(hashed(ordered), { java: hashed(unordered, 'b') })],
    'the same from every port': [form('a'), answers(hashed('a', 'b'))],
  };
  for (const [name, [line, byPort]] of Object.entries(cases)) assert.equal(compared(line, byPort)[0]?.unexplained, true, name);
});

test('a package whose text and own hash both differ is explained by the issue about its text', () => {
  const [difference] = compared(form(unordered), answers(hashed(ordered), { java: hashed(unordered) }));
  assert.deepEqual([difference.issues, difference.unexplained], [[111], false]);
});

test('one explained port never hides another that is not', () => {
  const [difference] = compared(lexical('string', unordered), answers(accepts(ordered), { java: accepts(unordered), go: accepts('x') }));
  assert.equal(difference.unexplained, true);
});

test('an issue that no difference shows is gone', () => {
  const shown = compared(lexical('string', unordered), answers(accepts(ordered), { java: accepts(unordered) }));
  assert.deepEqual(gone(shown, KNOWN), [147]);
  assert.deepEqual(gone([], KNOWN), KNOWN.map((k) => k.issue));
});

test('a seed gives the same inputs every time, and another seed gives others', () => {
  for (const each of [generate, codec.generate, bindings.generate, patterns.generate, expressions.generate, host.generate, wire.generate]) {
    assert.deepEqual(each(7, 20), each(7, 20));
    assert.notDeepEqual(each(7, 20), each(8, 20));
  }
});

const bits = (value) => {
  const bytes = Buffer.alloc(8);
  bytes.writeDoubleBE(value);
  return `d${bytes.toString('hex')}`;
};
const negate = `n x${hex('kanonak.org/transformations/Negate')} 1 x${hex('value')} n x${hex('kanonak.org/transformations/VarRef')} 1 x${hex('varName')} x${hex('n')}`;
const expression = (kind) => `${kind} 1 x${hex('n')} ${bits(1.5)} 0 ${negate}`;
const trace = (value) => accepts(`x${hex('kanonak.org/transformations/Negate')} ${value} - - 0`);

test('only a near input lets the last digits differ, and only the last digits', () => {
  const [exact, last, off] = [-1.5, -1.5000000000000002, -1.50001].map((value) => trace(bits(value)));
  assert.equal(compared(expression('evaluate'), answers(exact, { go: last }))[0].unexplained, true);
  assert.deepEqual(compared(expression('near'), answers(exact, { go: last })), []);
  for (const odd of [off, trace('nan'), trace(bits(Infinity)), trace(`x${hex('-1.5')}`), '!', '?panic']) {
    assert.equal(compared(expression('near'), answers(exact, { go: odd }))[0].unexplained, true, odd);
  }
});

test('one JSON number written two ways is no difference, and two numbers are', () => {
  for (const [one, other] of [['5', '5.0'], ['800', '8E+2'], ['-0', '0'], ['1.5e-7', '0.00000015'], ['100', '1.00e2']]) {
    assert.deepEqual(compared(write({ size: 1 }), answers(wrote({ size: `#${one}` }), { java: wrote({ size: `#${other}` }) })), [], one);
  }
  for (const [one, other] of [['5', '-5'], ['5', '50'], ['0.5', '5'], ['1e21', '1e22'], ['5', '"5"']]) {
    const held = other.startsWith('"') ? other.slice(1, -1) : `#${other}`;
    assert.equal(compared(write({ size: 1 }), answers(wrote({ size: `#${one}` }), { java: wrote({ size: held }) }))[0].unexplained, true, other);
  }
});

test('random packages are read by every class, and reach every field, of the schema they are drawn from', () => {
  const lines = codec.generate(105, 3000).join(' ');
  const classes = Object.values(codec.SCHEMA.classes);
  const wanted = [...classes.map(({ typeUri }) => typeUri), ...classes.flatMap(({ props }) => Object.keys(props))];
  assert.ok(wanted.includes('__proto__'));
  assert.deepEqual(wanted.filter((name) => !lines.includes(` x${hex(name)} `)), []);
});

test("a report shows an expression, its bindings and each port's trace as a person reads them", () => {
  const said = report(compared(expression('evaluate'), answers(trace(bits(-0)), { java: trace(bits(0)) })));
  for (const part of ['Negate(value: VarRef(varName: "n"))', 'where n = 1.5', 'java: Negate = 0', 'swift: Negate = -0']) assert.ok(said.includes(part), said);
});

test('random expressions reach every operator the shared vectors say a port evaluates', () => {
  const lines = expressions.generate(105, 3000).join(' ');
  const written = JSON.parse(readFileSync(new URL('../kanonak-expression/vectors/expression-surface-vectors.json', import.meta.url), 'utf8'));
  const operators = written.evaluates.filter(({ expected }) => expected).map(({ type }) => type);
  assert.ok(operators.length > 40);
  assert.deepEqual(operators.filter((type) => !lines.includes(` x${hex(type)} `)), []);
});

test("a report shows a concat's parts and its list as a person reads them", () => {
  const parts = `concat 2 x${hex('kanonak.org/transformations/VarRef')} l 1 r x${hex('example.org/a')} x${hex('kanonak.org/transformations/UriName')} x${hex('b')}`;
  const said = report(compared(parts, answers(accepts(`l 2 r x${hex('example.org/a')} x${hex('b')}`), { java: '!' })));
  for (const part of ['concat VarRef = [<example.org/a>], UriName = "b"', 'swift: [<example.org/a>, "b"]', 'java: refused']) assert.ok(said.includes(part), said);
});

test('random calls of a host reach each kind of normalize, both sigmas, and a concat that is refused', () => {
  const lines = host.generate(105, 3000);
  const texts = (kind) => lines.filter((line) => line.startsWith(normalize(kind, ''))).map((line) => Buffer.from(line.split(' ')[2].slice(1), 'hex').toString('utf8'));
  for (const kind of ['trim-end', 'to-upper', 'to-lower', 'first-char']) assert.ok(texts(kind).length > 100, kind);
  const lowered = texts('to-lower').filter((text) => text.includes('\u03a3')).map((text) => text.toLowerCase());
  for (const sigma of ['\u03c2', '\u03c3']) assert.ok(lowered.filter((text) => text.includes(sigma)).length > 100, sigma);
  const absent = ` x${hex('kanonak.org/transformations/UriName')} l 0`;
  assert.ok(lines.some((line) => line.startsWith('concat ') && line.includes(absent)));
});

test('random typed fields reach every field as text, with a fraction and with an exponent, and every text that is no number', () => {
  const lines = bindings.generate(105, 3000).map((line) => line.split(' '));
  for (const field of bindings.FIELDS) {
    const texts = lines.filter(([, name]) => name === field).map(([, , text]) => Buffer.from(text.slice(1), 'hex').toString('utf8'));
    for (const form of [/"-?\d+"/, /\d\.\d/, /\d[eE]/]) assert.ok(texts.some((text) => form.test(text)), `${field} ${form}`);
  }
  const every = lines.map(([, , text]) => Buffer.from(text.slice(1), 'hex').toString('utf8').trim());
  assert.deepEqual(bindings.OTHERS.filter((other) => !every.some((text) => text.includes(other))), []);
});

test("a report shows a typed field's canonical text and what it is written as", () => {
  const said = report(compared(bind('amount', '{"value":"1.50"}'), answers(held({ value: '1.5' }, { value: '1.5' }), { go: '!' })));
  for (const part of ['bind amount "{\\"value\\":\\"1.50\\"}"', 'java, csharp, swift: {value: "1.5"} | {value: "1.5"}', 'go: refused']) assert.ok(said.includes(part), said);
});

test("a report shows a wire script's steps and each port's answers as a person reads them", () => {
  const line = `wire-read befbbbf05 utf8:3 u16`;
  const said = report(compared(line, answers(accepts('xefbbbf !Truncated@3'), { typescript: accepts('x !Truncated@3') })));
  for (const part of [line, 'typescript: "" !Truncated@3', 'swift: "\\u{feff}" !Truncated@3']) assert.ok(said.includes(part), said);
  assert.ok(report(compared(`wire-write uuid:x${hex('a-b')}`, answers(accepts('!InvalidUuid@- b'), { go: accepts('. b00') }))).includes('wire-write uuid:"a-b"'));
});

test('random scripts reach every read and write, and a length on each side of the longest that can be written', () => {
  const steps = new Set(wire.generate(105, 3000).flatMap((line) => line.split(' ').map((step, at) => (at === 0 ? step : step.split(':')[0]))));
  assert.deepEqual([...wire.READS, ...wire.WRITES].filter((name) => !steps.has(name)), []);
  const zeros = wire.generate(105, 3000).join(' ').match(/zeros:\d+/g).map((step) => Number(step.slice(6)));
  assert.ok(zeros.some((n) => n > 65535) && zeros.some((n) => n <= 65535), String(zeros));
});
