import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { generate } from './canonical.mjs';
import { compare, gone, report } from './compare.mjs';
import { KNOWN } from './known.mjs';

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
    [107, lexical('integer', '\u00a01'), answers(accepts('1'), { java: '!' })],
    [111, lexical('string', '\u06e1\u089a'), answers(accepts('\u089a\u06e1'), { java: accepts('\u06e1\u089a') })],
    [115, lexical('string', '\u{10061}\u0301'), answers(accepts('\u{10061}\u0301'), { go: accepts('\u00e1') })],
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
    [lexical('integer', ' 1'), answers(accepts('1'), { java: '!' })],
    [lexical('integer', '\u00a01'), answers(accepts('1'), { java: accepts('2') })],
    [lexical('float', '1e44'), answers('!', { python: '?OverflowError' })],
    [lexical('string', '\u{10061}\u0301'), answers(accepts('\u{10061}\u0301'), { swift: accepts('\u00e1') })],
    [lexical('string', '\u{10061}\u0301'), answers(accepts('\u{10061}\u0301'), { go: accepts('\u00e9') })],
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
    'the right text from the port of #115': [form('\u{10061}\u0301'), answers(hashed('\u{10061}\u0301'), { go: hashed('\u{10061}\u0301', 'b') })],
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
  const [difference] = compared(lexical('integer', '\u00a01'), answers(accepts('1'), { java: '!', go: accepts('2') }));
  assert.equal(difference.unexplained, true);
});

test('an issue that no difference shows is gone', () => {
  const differences = compared(lexical('integer', '\u00a01'), answers(accepts('1'), { java: '!' }));
  assert.deepEqual(gone(differences, KNOWN), KNOWN.map((k) => k.issue).filter((issue) => issue !== 107));
});

test('a seed gives the same inputs every time, and another seed gives others', () => {
  assert.deepEqual(generate(7, 20), generate(7, 20));
  assert.notDeepEqual(generate(7, 20), generate(8, 20));
});
