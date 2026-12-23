import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { generate } from './canonical.mjs';
import { compare, gone, report } from './compare.mjs';
import * as expressions from './expressions.mjs';
import { KNOWN } from './known.mjs';
import * as patterns from './patterns.mjs';

const hex = (text) => Buffer.from(text, 'utf8').toString('hex');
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

test('each known difference is explained by its own issue', () => {
  const cases = [
    [111, lexical('string', '\u06e1\u089a'), answers(accepts('\u089a\u06e1'), { java: accepts('\u06e1\u089a') })],
  ];
  assert.deepEqual(cases.map(([issue]) => issue), KNOWN.map((k) => k.issue), 'every known issue has a case here');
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
  ];
  for (const [line, byPort] of cases) assert.equal(compared(line, byPort)[0].unexplained, true, line);
});

const form = (text) => `form 1 x${hex(text)} 0`;
const hashed = (text, of = text) => `${accepts(text)} sha256:${createHash('sha256').update(of, 'utf8').digest('hex')}`;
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
  assert.deepEqual(gone(shown, KNOWN), []);
  assert.deepEqual(gone([], KNOWN), KNOWN.map((k) => k.issue));
});

test('a seed gives the same inputs every time, and another seed gives others', () => {
  for (const each of [generate, patterns.generate, expressions.generate]) {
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

test("a report shows an expression, its bindings and each port's trace as a person reads them", () => {
  const said = report(compared(expression('evaluate'), answers(trace(bits(-0)), { java: trace(bits(0)) })));
  for (const part of ['Negate(value: VarRef(varName: "n"))', 'where n = 1.5', 'java: Negate = 0', 'swift: Negate = -0']) assert.ok(said.includes(part), said);
});

test('random expressions are mostly ones every port accepts, and reach every operator the library has', async () => {
  const { evaluates } = await import('../kanonak-expression/typescript/dist/index.js');
  const lines = expressions.generate(105, 3000).join(' ');
  const written = JSON.parse(readFileSync(new URL('../kanonak-expression/vectors/expression-surface-vectors.json', import.meta.url), 'utf8'));
  const operators = written.evaluates.filter(({ expected }) => expected).map(({ type }) => type);
  assert.ok(operators.length > 40 && operators.every(evaluates));
  assert.deepEqual(operators.filter((type) => !lines.includes(` x${hex(type)} `)), []);
});
