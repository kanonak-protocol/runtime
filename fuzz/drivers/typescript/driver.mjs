import { readFileSync, writeFileSync } from 'node:fs';
import { canonicalForm, canonicalHash } from '../../../kanonak-canonical/typescript/dist/CanonicalForm.js';
import { canonicalScalarLexical } from '../../../kanonak-canonical/typescript/dist/Datatypes.js';
import { compileMatches, ExpressionError } from '../../../kanonak-expression/typescript/dist/index.js';

const text = (token) => Buffer.from(token.slice(1), 'hex').toString('utf8');
const encode = (value) => '=' + Buffer.from(value, 'utf8').toString('hex');

class Reader {
  constructor(tokens) { this.tokens = tokens; this.at = 0; }
  token() { return this.tokens[this.at++]; }
  many(read) { return Array.from({ length: Number(this.token()) }, read); }
  statements() { return this.many(() => ({ predicate: text(this.token()), value: this.value() })); }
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

function result(line) {
  const reader = new Reader(line.split(' '));
  const what = reader.token();
  if (what === 'lexical') return encode(canonicalScalarLexical(reader.token(), text(reader.token())));
  if (what === 'matches') {
    const test = compileMatches(text(reader.token()));
    return encode(reader.many(() => (test(text(reader.token())) ? '1' : '0')).join(''));
  }
  const input = { subjects: reader.many(() => ({ uri: text(reader.token()), statements: reader.statements() })) };
  return `${encode(canonicalForm(input))} ${canonicalHash(input)}`;
}

const [input, output] = process.argv.slice(2);
const lines = readFileSync(input, 'utf8').trimEnd().split('\n').map((line) => {
  try {
    return result(line);
  } catch (error) {
    return error.constructor === Error || error instanceof ExpressionError ? '!' : `?${error.constructor.name}`;
  }
});
writeFileSync(output, lines.join('\n') + '\n');
