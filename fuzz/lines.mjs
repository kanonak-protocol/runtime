import { createHash } from 'node:crypto';

/** The line format every driver reads and writes: README.md's "What a driver does". */
const decoded = (token) => Buffer.from(token.slice(1), 'hex').toString('utf8');

export function readInput(line) {
  const [what, ...tokens] = line.split(' ');
  const isText = (token) => /^x([0-9a-f]{2})*$/.test(token);
  return {
    kind: what === 'lexical' ? tokens[0] : what,
    text: tokens.filter(isText).map(decoded).join('\n'),
    shown: isTree(what) ? `${what} ${shownExpression(new Terms(tokens))}` : what === 'concat' ? `concat ${shownParts(new Terms(tokens))}` : [what, ...tokens.map((token) => (isText(token) ? visible(decoded(token)) : token))].join(' '),
  };
}

export const isTree = (kind) => kind === 'evaluate' || kind === 'near';

export function readOutcome(outcome, kind) {
  if (outcome === '!') return { refused: true, shown: 'refused' };
  if (outcome.startsWith('?')) return { crash: outcome.slice(1), shown: `crashed: ${outcome.slice(1)}` };
  const [value, hash] = outcome.split(' ');
  const text = decoded(value);
  const wrongHash = hash !== undefined && hash !== `sha256:${createHash('sha256').update(text, 'utf8').digest('hex')}`;
  const shown = isTree(kind) ? shownTrace(new Terms(text.split(' '))) : kind === 'concat' ? new Terms(text.split(' ')).term() : visible(text);
  return { text, wrongHash, shown: hash ? `${shown} ${hash}` : shown };
}

const NEAR = 1e-12;

/** Whether two outcomes of a `near` input differ by no more than each language's own Exp, Ln, Log10 and Power may. */
export function isNear(one, other) {
  if (!one.startsWith('=') || !other.startsWith('=')) return false;
  const [a, b] = [one, other].map((outcome) => decoded(outcome).split(' '));
  return a.length === b.length && a.every((token, at) => token === b[at] || (isNumber(token) && isNumber(b[at]) && close(double(token), double(b[at]))));
}

const isNumber = (token) => /^d[0-9a-f]{16}$/.test(token);
const double = (token) => Buffer.from(token.slice(1), 'hex').readDoubleBE();
const close = (a, b) => Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) <= NEAR * Math.max(Math.abs(a), Math.abs(b));

/** A line's terms and an outcome's trace, as a person reads them. */
class Terms {
  constructor(tokens) {
    this.tokens = tokens;
    this.at = 0;
  }
  token() { return this.tokens[this.at++]; }
  text() { return decoded(this.token()); }
  many(read) { return Array.from({ length: Number(this.token()) }, read); }
  term() {
    const token = this.token();
    switch (token[0]) {
      case 'x': return visible(decoded(token));
      case 'd': return shownNumber(double(token));
      case 't': return 'true';
      case 'f': return 'false';
      case 'l': return `[${this.many(() => this.term()).join(', ')}]`;
      case 'r': return `<${this.text()}>`;
      case 'n': return token === 'nan' ? 'NaN' : `${localName(this.text())}(${this.many(() => `${this.text()}: ${this.term()}`).join(', ')})`;
      default: throw new Error(`no term starts with ${token}`);
    }
  }
}

const localName = (uri) => uri.slice(uri.lastIndexOf('/') + 1);
const shownNumber = (value) => (Object.is(value, -0) ? '-0' : String(value));

function shownExpression(terms) {
  const bindings = terms.many(() => `${terms.text()} = ${terms.term()}`);
  const closures = terms.many(() => `${terms.text()} = {${terms.many(() => `${localName(terms.text())}: ${terms.many(() => localName(terms.text())).join('+')}`).join(', ')}}`);
  return [terms.term(), ...bindings, ...closures].join('\n    where ');
}

const shownParts = (terms) => terms.many(() => `${localName(terms.text())} = ${terms.term()}`).join(', ');

function shownTrace(terms) {
  const type = localName(terms.text());
  const value = terms.term();
  const refs = [terms.token(), terms.token()].filter((token) => token !== '-').map(decoded);
  const children = terms.many(() => shownTrace(terms));
  return `${[type, ...refs].join(' ')} = ${value}${children.length === 0 ? '' : ` {${children.join('; ')}}`}`;
}

/** Printable ASCII as it is, and anything else by its code point, since what parts the ports is often invisible. */
const visible = (text) => JSON.stringify(text).replace(/[^ -~]/gu, (c) => `\\u{${c.codePointAt(0).toString(16)}}`);
