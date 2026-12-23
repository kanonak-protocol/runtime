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

const tie = { most: accepts('16.110000610351562'), rust: accepts('16.110000610351563') };

test('each known difference is explained by its own issue', () => {
  const cases = [
    [106, lexical('float', '16.11'), answers(tie.most, { rust: tie.rust })],
    [107, lexical('integer', '\u00a01'), answers(accepts('1'), { java: '!' })],
    [108, lexical('float', '1e44'), answers('!', { python: '?OverflowError' })],
    [109, lexical('string', '\uac00\u11a8'), answers(accepts('\uac01'), { swift: accepts('\uac00\u11a8') })],
    [110, lexical('string', '\ufffe'), answers(accepts('\ufffe'), { csharp: '?ArgumentException' })],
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
    [lexical('float', '16.11'), answers(tie.most, { go: tie.rust })],
    [lexical('float', '16.11'), answers(tie.most, { rust: accepts('16.110000610351662') })],
    [lexical('integer', ' 1'), answers(accepts('1'), { java: '!' })],
    [lexical('integer', '\u00a01'), answers(accepts('1'), { java: accepts('2') })],
    [lexical('double', '1e400'), answers('!', { python: '?OverflowError' })],
    [lexical('string', 'a'), answers(accepts('a'), { swift: accepts('b') })],
    [lexical('string', 'a'), answers(accepts('a'), { csharp: '?ArgumentException' })],
  ];
  for (const [line, byPort] of cases) assert.equal(compared(line, byPort)[0].unexplained, true, line);
});

const form = (text) => `form 1 x${hex(text)} 0`;
const hashed = (text, of = text) => `${accepts(text)} sha256:${createHash('sha256').update(of, 'utf8').digest('hex')}`;
const float = (value) => `{"type":"typed","carrier":"float","value":"${value}"}`;

test('no issue explains a wrong hash', () => {
  const [value, tied] = [float('16.110000610351562'), float('16.110000610351563')];
  const cases = {
    'the right text from the port of #106': [form('a'), answers(hashed(value), { rust: hashed(value, 'b') })],
    'the right text where a mark would let #111 explain it': [form('a\u0301'), answers(hashed('a\u0301'), { go: hashed('a\u0301', 'b') })],
    'the text #106 is about': [form('a'), answers(hashed(value), { rust: hashed(tied, 'b') })],
    'the same from every port': [form('a'), answers(hashed('a', 'b'))],
  };
  for (const [name, [line, byPort]] of Object.entries(cases)) assert.equal(compared(line, byPort)[0]?.unexplained, true, name);
});

test('a package whose text and own hash both differ is explained by the issue about its text', () => {
  const byPort = answers(hashed(float('16.110000610351562')), { rust: hashed(float('16.110000610351563')) });
  const [difference] = compared(form('a'), byPort);
  assert.deepEqual([difference.issues, difference.unexplained], [[106], false]);
});

test('one explained port never hides another that is not', () => {
  const [difference] = compared(lexical('float', '16.11'), answers(tie.most, { rust: tie.rust, go: accepts('17') }));
  assert.equal(difference.unexplained, true);
});

test('an issue that no difference shows is gone', () => {
  const differences = compared(lexical('float', '1e44'), answers('!', { python: '?OverflowError' }));
  assert.deepEqual(gone(differences, KNOWN), KNOWN.map((k) => k.issue).filter((issue) => issue !== 108));
});

test('a seed gives the same inputs every time, and another seed gives others', () => {
  assert.deepEqual(generate(7, 20), generate(7, 20));
  assert.notDeepEqual(generate(7, 20), generate(8, 20));
});
