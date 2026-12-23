import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { generate } from './canonical.mjs';
import * as codec from './codec.mjs';
import { compare, gone, report } from './compare.mjs';
import * as expressions from './expressions.mjs';
import { KNOWN } from './known.mjs';
import * as patterns from './patterns.mjs';

const hex = (text) => Buffer.from(text, 'utf8').toString('hex');
const hashed = (text, of = text) => `${accepts(text)} sha256:${createHash('sha256').update(of, 'utf8').digest('hex')}`;
const lexical = (carrier, text) => `lexical ${carrier} x${hex(text)}`;
const accepts = (text) => `=${hex(text)}`;
const PORTS = ['typescript', 'python', 'rust', 'go', 'java', 'csharp', 'swift'];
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
const is = (types) => `is x${hex(PART.$type)} ${json({ ...PART, $types: types })}`;
const wrote = (fields) => accepts(json({ ...PART, ...fields }));

test('each known difference is explained by its own issue', () => {
  const cases = [
    [111, lexical('string', '\u06e1\u089a'), answers(accepts('\u089a\u06e1'), { java: accepts('\u06e1\u089a') })],
    [111, `read ${json({ ...PART, label: '\u06e1\u089a' })}`, answers(accepts(json(['\u089a\u06e1'])), { java: accepts(json(['\u06e1\u089a'])) })],
    [102, packaged({ label: {} }), answers('!', { typescript: hashed('[object Object]') })],
    [102, packaged({ label: [null] }), answers('!', { python: hashed('None') })],
    [102, packaged({ count: [['1']] }), answers('!', { typescript: hashed('1') })],
    [102, packaged({ part: { part: { $ref: null } } }), answers('!', { python: '?TypeError' })],
    [102, packaged({ label: {} }), answers(hashed('{}'), { go: '!', swift: '!' })],
    [136, packaged({ label: '#5.0' }), answers(hashed('5.0'), { typescript: hashed('5'), csharp: hashed('5') })],
    [136, packaged({ part: { count: ['#8E+2'] } }), answers('!', { typescript: hashed('800') })],
    [136, packaged({ size: '#-0' }), answers(hashed('0'), { rust: '!' })],
    [137, write({ size: null }), answers(wrote({}), { typescript: wrote({ size: null }) })],
    [138, write({ part: { $type: '', weight: '-.0' } }), answers(wrote({ part: { $type: '', weight: '-.0' } }), { go: wrote({ part: { $type: '', weight: '0' } }) })],
    [138, packaged({ part: { $type: '' } }), answers('!', { go: hashed('a'), swift: hashed('a') })],
    [138, is([PART.$type, null]), answers(accepts('1'), { rust: '!', swift: '!' })],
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
    [packaged({ label: 'a', size: 5, count: [], $types: [PART.$type, null] }), answers(hashed('a'), { typescript: hashed('b') })],
    [packaged({ part: { $ref: 'example.com/data/a' } }), answers(hashed('a'), { python: '!' })],
    [packaged({ label: '#5.0' }), answers('!', { python: '?TypeError' })],
    [packaged({ size: null }), answers(hashed('a'), { typescript: hashed('b') })],
    [write({ size: null }), answers(wrote({}), { python: wrote({ size: null }) })],
    [write({ size: '#5.0' }), answers(wrote({ size: 5 }), { python: '!' })],
    [write({ part: { $type: '' } }), answers(wrote({}), { java: '!' })],
    [is([PART.$type, null]), answers(accepts('1'), { go: '!' })],
    [is([PART.$type, '']), answers(accepts('1'), { rust: '!' })],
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
  assert.deepEqual(gone(shown, KNOWN), KNOWN.map((k) => k.issue).filter((issue) => issue !== 111));
  assert.deepEqual(gone([], KNOWN), KNOWN.map((k) => k.issue));
});

test('a seed gives the same inputs every time, and another seed gives others', () => {
  for (const each of [generate, codec.generate, patterns.generate, expressions.generate]) {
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
