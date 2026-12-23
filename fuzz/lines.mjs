import { createHash } from 'node:crypto';

/** The line format every driver reads and writes: README.md's "What a driver does". */
const decoded = (token) => Buffer.from(token.slice(1), 'hex').toString('utf8');
const isText = (token) => /^x([0-9a-f]{2})*$/.test(token);

export function readInput(line) {
  const [what, ...tokens] = line.split(' ');
  return {
    kind: what === 'lexical' ? tokens[0] : what,
    field: what === 'bind' ? tokens[0] : undefined,
    text: tokens.filter(isText).map(decoded).join('\n'),
    json: isNode(what) ? new Terms(tokens.slice(what === 'package' || what === 'is' ? 1 : 0)).json() : undefined,
    shown: shownInput(what, tokens),
  };
}

function shownInput(what, tokens) {
  if (isNode(what)) return shownNode(what, new Terms(tokens));
  if (isTree(what)) return `${what} ${shownExpression(new Terms(tokens))}`;
  if (what === 'concat') return `concat ${shownParts(new Terms(tokens))}`;
  if (isBytes(what)) return [what, ...tokens.map(shownStep)].join(' ');
  return [what, ...tokens.map((token) => (isText(token) ? visible(decoded(token)) : token))].join(' ');
}

function shownAnswer(kind, text) {
  if (isTree(kind)) return shownTrace(new Terms(text.split(' ')));
  if (isWire(kind)) return shownWire(new Terms(text.split(' ')));
  if (kind === 'concat') return new Terms(text.split(' ')).term();
  if (isBytes(kind)) return text.split(' ').map(shownStep).join(' ');
  return visible(text);
}

const isNode = (kind) => ['package', 'write', 'read', 'is'].includes(kind);

/** `wire`'s reads and writes, each a step with its own answer. */
const isBytes = (kind) => kind === 'wire-read' || kind === 'wire-write';
const shownStep = (step) => step.replace(/(^|:)(x([0-9a-f]{2})*)$/, (_, before, token) => before + visible(decoded(token)));

export const isTree = (kind) => kind === 'evaluate' || kind === 'near';

export function readOutcome(outcome, kind) {
  if (outcome === '!') return { refused: true, shown: 'refused' };
  if (outcome.startsWith('?')) return { crash: outcome.slice(1), shown: `crashed: ${outcome.slice(1)}` };
  const [value, hash] = outcome.split(' ');
  const text = decoded(value);
  const wrongHash = hash !== undefined && hash !== `sha256:${createHash('sha256').update(text, 'utf8').digest('hex')}`;
  const shown = shownAnswer(kind, text);
  const held = isWire(kind) ? text.split(' ').map((token) => (token[0] === 'x' ? decoded(token) : token)).join('\n') : text;
  return { text: held, wrongHash, shown: hash ? `${shown} ${hash}` : shown };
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
  /** A text, or `-` where there's none; and nothing read where neither is next. */
  name() {
    const token = this.tokens[this.at];
    if (token === '-' || token[0] === 'x') this.at++;
    return token === '-' ? '-' : token[0] === 'x' ? visible(decoded(token)) : undefined;
  }
  many(read) { return Array.from({ length: Number(this.token()) }, read); }
  /** A JSON value: a map as a Map, and a number as `{ number }`, its own text. */
  json() {
    const token = this.token();
    switch (token[0]) {
      case 'x': return decoded(token);
      case 'j': return { number: decoded(token) };
      case 'z': return null;
      case 'l': return this.many(() => this.json());
      case 'o': return new Map(this.many(() => [this.text(), this.json()]));
      default: return token === 't';
    }
  }
  term() {
    const token = this.token();
    switch (token[0]) {
      case 'x': return visible(decoded(token));
      case 'd': return shownNumber(double(token));
      case 'j': return decoded(token);
      case 'z': return 'null';
      case 'o': return `{${this.many(() => `${fieldName(this.text())}: ${this.term()}`).join(', ')}}`;
      case 't': return 'true';
      case 'f': return 'false';
      case 'l': return `[${this.many(() => this.term()).join(', ')}]`;
      case 'r': return `<${this.text()}>`;
      case 'n': return token === 'nan' ? 'NaN' : `${localName(this.text())}(${this.many(() => `${this.text()}: ${this.term()}`).join(', ')})`;
      default: throw new Error(`no term starts with ${token}`);
    }
  }
}

/**
 * `write` gives one JSON value, `read` the extras' names, the node written again and its canonical form, and `bind` a
 * field's value as its canonical text and the JSON it's written as.
 */
const isWire = (kind) => ['write', 'read', 'bind'].includes(kind);

/** A JSON number's value, however it's written: `5`, `5.0` and `5e0` are one number, and so are `0` and `-0`. */
function numberValue(token) {
  const [, sign, whole, fraction = '', exponent = '0'] = /^(-?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(decoded(token));
  const digits = (whole + fraction).replace(/^0+/, '');
  const short = digits.replace(/0+$/, '');
  return short === '' ? '0' : `${sign}${short}e${Number(exponent) - fraction.length + digits.length - short.length}`;
}

/** An outcome with each JSON number it holds as its value, so ports that write one number two ways agree. */
export function sameNumbers(outcome, kind) {
  if (!isWire(kind) || !outcome.startsWith('=')) return outcome;
  const tokens = decoded(outcome).split(' ').map((token) => (/^j/.test(token) ? 'j' + Buffer.from(numberValue(token)).toString('hex') : token));
  return '=' + Buffer.from(tokens.join(' ')).toString('hex');
}

const shownNode = (what, terms) => (what === 'package' || what === 'is' ? `${what} ${terms.name()} ${terms.term()}` : `${what} ${terms.term()}`);
const shownWire = (terms) => {
  const parts = [];
  while (terms.at < terms.tokens.length) parts.push(terms.name() ?? terms.term());
  return parts.join(' | ');
};

const fieldName = (name) => (/^[\w$@./-]+$/.test(name) ? name : visible(name));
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
