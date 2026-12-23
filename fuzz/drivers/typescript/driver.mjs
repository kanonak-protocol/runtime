import { readFileSync, writeFileSync } from 'node:fs';
import { canonicalForm, canonicalHash } from '../../../kanonak-canonical/typescript/dist/CanonicalForm.js';
import { canonicalScalarLexical } from '../../../kanonak-canonical/typescript/dist/Datatypes.js';
import { deserialize, enumMember, packageCanonicalForm, packageContentHash, serialize, typeMatches } from '../../../kanonak-codec/typescript/dist/index.js';
import { bound } from './bindings.mjs';
import { wired } from './wire.mjs';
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
  json() {
    const token = this.token();
    switch (token[0]) {
      case 'x': return text(token);
      case 'j': return JSON.parse(text(token));
      case 't': return true;
      case 'f': return false;
      case 'z': return null;
      case 'l': return this.many(() => this.json());
      case 'o': return Object.fromEntries(this.many(() => [text(this.token()), this.json()]));
      default: throw new TypeError(`no JSON starts with ${token}`);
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

function attempt(run, refusal = ExpressionError) {
  try {
    return run();
  } catch (error) {
    if (error.constructor === refusal) return undefined;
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

function wire(value) {
  if (value === null) return 'z';
  if (typeof value === 'boolean') return value ? 't' : 'f';
  if (typeof value === 'string') return hex(value);
  if (typeof value === 'number') return 'j' + hex(JSON.stringify(value)).slice(1);
  if (Array.isArray(value)) return ['l', value.length, ...value.map(wire)].join(' ');
  if (Object.getPrototypeOf(value) !== Object.prototype) throw new TypeError(`${value} is no JSON`);
  const fields = Object.entries(value).map(([name, held]) => `${hex(name)} ${wire(held)}`).sort();
  return ['o', fields.length, ...fields].join(' ');
}

const PACKAGE = { publisher: 'example.com', packageName: 'data', version: '1.0.0' };
const codec = {
  package(reader) {
    const label = reader.token();
    const pkg = label === '-' ? PACKAGE : { ...PACKAGE, label: text(label) };
    const nodes = reader.json();
    return `${encode(packageCanonicalForm(nodes, schema, pkg))} ${packageContentHash(nodes, schema, pkg)}`;
  },
  write: (reader) => encode(wire(serialize(reader.json(), schema))),
  read(reader) {
    const node = deserialize(reader.json(), schema);
    const hashed = attempt(() => packageCanonicalForm([node], schema, PACKAGE), Error);
    return encode([wire(Object.keys(node.$extra ?? {}).sort(byBytes)), wire(serialize(node, schema)), hashed === undefined ? '-' : hex(hashed)].join(' '));
  },
  is: (reader) => {
    const type = text(reader.token());
    return encode(typeMatches(reader.json(), type, schema) ? '1' : '0');
  },
  member(reader) {
    const found = enumMember(schema, text(reader.token()));
    return encode(found === undefined ? '-' : wire([found.enumType, found.uri, found.member.label ?? null]));
  },
};
const byBytes = (a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b));

function result(line) {
  const reader = new Reader(line.split(' '));
  const what = reader.token();
  if (what === 'lexical') return encode(canonicalScalarLexical(reader.token(), text(reader.token())));
  if (what.startsWith('wire-')) return encode(wired(what, line.split(' ').slice(1)));
  if (what === 'matches') {
    const test = compileMatches(text(reader.token()));
    return encode(reader.many(() => (test(text(reader.token())) ? '1' : '0')).join(''));
  }
  if (what === 'bind') return bound(reader.token(), text(reader.token()), (parts) => encode(parts.map(wire).join(' ')));
  if (what in codec) return codec[what](reader);
  if (what === 'evaluate' || what === 'near') return evaluated(reader);
  if (what === 'concat') return encode(written(concat(reader.many(() => ({ type: text(reader.token()), value: reader.term() })))));
  if (what === 'normalize') {
    const kind = text(reader.token());
    return encode(normalize(text(reader.token()), kind));
  }
  const input = { subjects: reader.many(() => ({ uri: text(reader.token()), statements: reader.statements() })) };
  return `${encode(canonicalForm(input))} ${canonicalHash(input)}`;
}

const [input, output, schemaFile] = process.argv.slice(2);
const schema = JSON.parse(readFileSync(schemaFile, 'utf8'));
const lines = readFileSync(input, 'utf8').trimEnd().split('\n').map((line) => {
  try {
    return result(line);
  } catch (error) {
    const refused = error.constructor === (/^(matches|evaluate|near|normalize|concat) /.test(line) ? ExpressionError : Error);
    return refused ? '!' : `?${error.constructor.name}`;
  }
});
writeFileSync(output, lines.join('\n') + '\n');
