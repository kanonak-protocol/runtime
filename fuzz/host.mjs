import { encode, Expressions, node, text, tx } from './expressions.mjs';

const KINDS = ['to-lower', 'to-lower', 'to-lower', 'to-upper', 'to-upper', 'trim-end', 'trim-end', 'first-char'];
const NO_KINDS = ['', 'trim', 'to-Upper', 'to-title', 'trim-end ', 'first-char\u0301', 'toLower'];

/** Letters and marks that every port's Unicode version reads alike, from Java 17's 13 on. A range holding any other fails the run. */
const ALIKE = [
  [0x41, 0x19a], [0x19c, 0x24f], [0x2b0, 0x557], [0x10a0, 0x10ff], [0x13a0, 0x13fd], [0x1c90, 0x1cbf], [0x1d00, 0x1dbf], [0x1e00, 0x1fff],
  [0x2100, 0x218b], [0x24b6, 0x24e9], [0x2c00, 0x2c2e], [0x2c60, 0x2d2d], [0xa640, 0xa69f], [0xab70, 0xabbf], [0xfb00, 0xfb17], [0xff21, 0xff5a],
  [0x10400, 0x104ff], [0x118a0, 0x118df], [0x16e40, 0x16e7f], [0x1d400, 0x1d6a5], [0x1e900, 0x1e94b],
];
/** What decides a final sigma beside it: marks and punctuation it's read past, and what ends its word. */
const BESIDE_A_SIGMA = ['\u0301', '\u0345', '\u02b0', '\u00ad', '\u200d', "'", '.', ':', '\u00b7', '\u2019', '\u{1f3fb}', '1', ' ', '-', '_', '\u05d0', '\u4e00', '\u{1f9ec}'];
/** What maps to several characters, or to none a simple mapping gives. */
const SEVERAL = ['\u00df', '\u0130', '\u0131', '\u0149', '\u017f', '\u01c5', '\u01f0', '\u0390', '\u0587', '\u1e9e', '\u1f80', '\u1fb7', '\u1ffc', '\ufb03', '\u212a'];
/** Every White_Space character, and others that one language's own trim takes for it. */
const SPACES = [
  ...'\t\n\v\f\r \u0085\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000',
  ...'\0\b\u001c\u001d\u001e\u001f\u007f\u180e\u200b\u200c\u2060\u2800\ufeff',
];

/** The functions a host calls itself, since the kernel folds no node by them: `normalize` and `concat`. */
class Host extends Expressions {
  character() {
    const r = this.random;
    return r.pick([
      () => r.pick(['\u03a3', '\u03a3', '\u03c3', '\u03c2']),
      () => r.pick(BESIDE_A_SIGMA),
      () => r.pick(['a', 'B', '\u0391', '\u03b2']),
      () => r.pick(SEVERAL),
      () => String.fromCodePoint(r.int(...r.pick(ALIKE))),
      () => r.pick(SPACES),
    ])();
  }

  characters(low, high) {
    return this.random.many(low, high, () => this.character()).join('');
  }

  /** A capital sigma between two letters or none, past anything a port may or may not read it past. */
  sigma() {
    const r = this.random;
    const letter = () => (r.chance(0.6) ? String.fromCodePoint(r.int(...r.pick(ALIKE))) : '');
    const between = () => r.many(0, 3, () => r.pick(BESIDE_A_SIGMA)).join('');
    return `${letter()}${between()}\u03a3${between()}${letter()}`;
  }

  normalize() {
    const r = this.random;
    const kind = r.pick(r.chance(0.03) ? NO_KINDS : KINDS);
    const written = {
      'to-lower': () => (r.chance(0.6) ? r.many(1, 2, () => this.sigma()).join('') : this.characters(0, 8)),
      'trim-end': () => this.characters(0, 3) + r.many(0, 4, () => r.pick(SPACES)).join(''),
    }[kind] ?? (() => this.characters(0, 8));
    return ['normalize', text(kind), text(written())].join(' ');
  }

  concat() {
    const r = this.random;
    const parts = r.many(0, 5, () => {
      const type = r.pick(['VarRef', 'VarRef', 'StringLiteral', 'Join', 'UriPublisher', 'UriPackage', 'UriName', 'uriName']);
      const kind = r.pick(['number', 'string', 'string', 'ref', 'numbers', 'strings', 'refs', 'mixed', ...(r.chance(0.3) ? ['none'] : [])]);
      return [text(tx(type)), ...encode(this.value(kind))];
    });
    return ['concat', String(parts.length), ...parts.flat()].join(' ');
  }

  line() {
    return this.random.chance(0.7) ? this.normalize() : this.concat();
  }
}

/** Lists and texts far longer than a random one, since length alone can crash a language or take it a minute. */
const LENGTH = 400_000;
const LIST = encode(Array(LENGTH).fill('a'));
const LONG = [
  ['concat', '1', text(tx('VarRef')), ...LIST],
  ['evaluate', '2', text('ss'), ...LIST, text('n'), ...encode([1]), '0', ...encode(node(tx('ForEach'), {
    source: node(tx('VarRef'), { varName: 'n' }), loopVar: 'it', emit: node(tx('VarRef'), { varName: 'ss' }),
  }))],
  ['normalize', text('to-upper'), text('\u00df'.repeat(LENGTH))],
  ['normalize', text('to-lower'), text('\u0130'.repeat(LENGTH))],
  ['normalize', text('to-lower'), text('A\u03a3' + '\u0301'.repeat(LENGTH) + '\u03a3'.repeat(LENGTH))],
  ['normalize', text('trim-end'), text('a' + '\u3000'.repeat(LENGTH))],
].map((tokens) => tokens.join(' '));

export function generate(seed, count) {
  const host = new Host(seed);
  return [...LONG, ...Array.from({ length: count }, () => host.line())];
}
