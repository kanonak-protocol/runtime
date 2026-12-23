import { readFileSync, writeFileSync } from 'node:fs';
import { canonicalForm, canonicalHash } from '../../../kanonak-canonical/typescript/dist/CanonicalForm.js';
import { canonicalScalarLexical } from '../../../kanonak-canonical/typescript/dist/Datatypes.js';
import { align, compileMatches, concat, evaluate, explain, ExpressionError, normalize } from '../../../kanonak-expression/typescript/dist/index.js';

const text = (token) => Buffer.from(token.slice(1), 'hex').toString('utf8');
const encode = (value) => '=' + Buffer.from(value, 'utf8').toString('hex');

class Reader {
  constructor(tokens) { this.tokens = tokens; this.at = 0; }
  token() { return this.tokens[this.at++]; }
  many(read) { return Array.from({ length: Number(this.token()) }, read); }
  statements() { return this.many(() => ({ predicate: text(this.token()), value: this.value() })); }
  term() {
    const token = this.token();
    switch (token[0]) {
      case 'x': return text(token);
      case 'd': return Buffer.from(token.slice(1), 'hex').readDoubleBE();
      case 't': return true;
      case 'f': return false;
      case 'l': return this.many(() => this.term());
      case 'r': return { ref: text(this.token()) };
      case 'n': return { type: text(this.token()), ...Object.fromEntries(this.many(() => [text(this.token()), this.term()])) };
      default: throw new TypeError(`no term starts with ${token}`);
    }
  }
  value() {
    switch (this.token()) {
      case 'l': return { datatype: text(this.token()), lit: text(this.token()) };
      case 'w': return { raw: text(this.token()) };
      case 'r': return { ref: text(this.token()) };
      case 'e': {
        const name = this.token();
        return { embed: { ...(name === '-' ? {} : { name: text(name) }), statements: this.statements() } };
      }
      case 'i': return { list: this.many(() => this.value()) };
      default: throw new TypeError(`no value starts at token ${this.at - 1}`);
    }
  }
}

const hex = (value) => 'x' + Buffer.from(value, 'utf8').toString('hex');

function number(value) {
  if (Number.isNaN(value)) return 'nan';
  const bits = Buffer.alloc(8);
  bits.writeDoubleBE(value);
  return 'd' + bits.toString('hex');
}

function written(value) {
  if (typeof value === 'number') return number(value);
  if (typeof value === 'string') return hex(value);
  if (Array.isArray(value)) return ['l', value.length, ...value.map(written)].join(' ');
  return `r ${hex(value.ref)}`;
}

const reference = (uri) => (uri === undefined ? '-' : hex(uri));
const traced = ({ type, value, leftRef, rightRef, children }) =>
  [hex(type), written(value), reference(leftRef), reference(rightRef), children.length, ...children.map(traced)].join(' ');

const VARIABLE = 'kanonak.org/transformations/VarRef';
const SAME = 'example.org/host/Same';

class Disagreement extends Error {}

function attempt(run) {
  try {
    return run();
  } catch (error) {
    if (error instanceof ExpressionError) return undefined;
    throw error;
  }
}

function evaluated(reader) {
  const bound = new Map(reader.many(() => [text(reader.token()), reader.term()]));
  const closures = Object.fromEntries(
    reader.many(() => [text(reader.token()), Object.fromEntries(reader.many(() => [text(reader.token()), reader.many(() => text(reader.token()))]))]),
  );
  const tree = reader.term();
  const variable = (node) => {
    if (node.type !== VARIABLE || !bound.has(node.varName)) throw new ExpressionError('the host has no such leaf');
    return bound.get(node.varName);
  };
  const resolve = (node, context, again) => {
    if (node.type !== SAME) return variable(node);
    if (typeof node.of !== 'object') throw new ExpressionError('Same is missing of');
    return again(node.of, context);
  };
  const resolveRef = (node) => {
    const { ref } = variable(node);
    if (ref === undefined) throw new ExpressionError('the variable is no reference');
    return ref;
  };
  const value = attempt(() => evaluate(tree, null, resolve, { closures, resolveRef }));
  const trace = attempt(() => explain(tree, null, resolve, { closures, resolveRef }));
  if ((value === undefined) !== (trace === undefined)) throw new Disagreement();
  if (trace === undefined) return '!';
  if (written(value) !== written(trace.value) || attempt(() => align(tree, trace)) === undefined) throw new Disagreement();
  return encode(traced(trace));
}

function result(line) {
  const reader = new Reader(line.split(' '));
  const what = reader.token();
  if (what === 'lexical') return encode(canonicalScalarLexical(reader.token(), text(reader.token())));
  if (what === 'matches') {
    const test = compileMatches(text(reader.token()));
    return encode(reader.many(() => (test(text(reader.token())) ? '1' : '0')).join(''));
  }
  if (what === 'evaluate' || what === 'near') return evaluated(reader);
  if (what === 'concat') return encode(written(concat(reader.many(() => ({ type: text(reader.token()), value: reader.term() })))));
  if (what === 'normalize') {
    const kind = text(reader.token());
    return encode(normalize(text(reader.token()), kind));
  }
  const input = { subjects: reader.many(() => ({ uri: text(reader.token()), statements: reader.statements() })) };
  return `${encode(canonicalForm(input))} ${canonicalHash(input)}`;
}

const [input, output] = process.argv.slice(2);
const lines = readFileSync(input, 'utf8').trimEnd().split('\n').map((line) => {
  try {
    return result(line);
  } catch (error) {
    const refused = /^(lexical|form) /.test(line) ? error.constructor === Error : error instanceof ExpressionError;
    return refused ? '!' : `?${error.constructor.name}`;
  }
});
writeFileSync(output, lines.join('\n') + '\n');
