import { Random } from './random.mjs';

const PLAIN = [...'aabbcksiABKSZz0159_ ,-:/#~&é', '\u017f', '\u212a', '\u0130', '\u0131', '\u03c2', '\u03a3', '\u{10428}', '\u{1f9ec}', '\n', '\r', '\u2028', '\u0085'];
const PUNCTUATION = [...'.*+?()[]{}|^$\\/'];
const CLASS_MEMBERS = [...'aabkszAKZ059_ .,:/^$|()*+?{}é', '\u017f', '\u03c3', '\u{1f9ec}'];
const CONTROLS = { '\\n': '\n', '\\r': '\r', '\\t': '\t', '\\f': '\f', '\\v': '\v' };

/** Random patterns of `Matches`, each with texts made to match it, or nearly. A piece is how it's written, and a text for it. */
class Patterns {
  constructor(seed) {
    this.random = new Random(seed);
  }

  character() {
    return this.random.pick(PLAIN);
  }

  escape(inClass) {
    const r = this.random;
    return r.pick([
      () => { const c = r.pick(PUNCTUATION); return ['\\' + c, () => c]; },
      () => { const [written, c] = r.pick(Object.entries(CONTROLS)); return [written, () => c]; },
      () => { const c = r.int(0, 0xff); return ['\\x' + c.toString(16).padStart(2, '0'), () => String.fromCodePoint(c)]; },
      () => ['\\d', () => String(r.int(0, 9))],
      () => ['\\w', () => r.pick([...'azAZ09_'])],
      () => ['\\s', () => r.pick([...' \t\n\r\f\v'])],
      () => inClass ? ['\\-', () => '-'] : [r.pick(['\\D', '\\W', '\\S']), () => this.character()],
    ])();
  }

  classMember() {
    const r = this.random;
    if (r.chance(0.2)) return this.escape(true);
    if (r.chance(0.35)) {
      const [low, high] = r.pick([['a', 'z'], ['A', 'Z'], ['0', '9'], ['a', 'c'], ['+', '/'], ['!', '~'], ['\u0100', '\u0250'], [' ', '\u{1ffff}'], ['z', 'a']]);
      return [`${low}-${high}`, () => r.pick([low, high])];
    }
    if (r.chance(0.12)) {
      const odd = r.pick(['-', '-', '[', ']', '&&', '--', '~~', '&', '[:']);
      return [odd, () => odd[0]];
    }
    const c = r.pick(CLASS_MEMBERS);
    return [c, () => c];
  }

  characterClass() {
    const r = this.random;
    const all = r.many(1, 4, () => this.classMember());
    const start = r.chance(0.04) ? ']' : '';
    const negated = r.chance(0.25);
    return [`[${negated ? '^' : ''}${start}${all.map(([written]) => written).join('')}]`, () => (negated ? this.character() : r.pick(all)[1]())];
  }

  atom(depth) {
    const r = this.random;
    const kind = r.next();
    if (kind < 0.4) { const c = r.pick(PLAIN.slice(0, -4)); return [c, () => c]; }
    if (kind < 0.55) return this.characterClass();
    if (kind < 0.67) return this.escape(false);
    if (kind < 0.74) return ['.', () => this.character()];
    if (kind < 0.84) return [r.pick(['^', '$', '\\b', '\\B']), () => ''];
    if (kind < 0.86) { const c = r.pick([']', '}', '{', ')', '(?=a)', '\\1', '\\p{L}', '\\_', '\\-']); return [c, () => c]; }
    if (depth === 0) return ['b', () => 'b'];
    const [written, sample] = this.alternatives(depth - 1);
    return [`(${r.pick(['', '?:'])}${written})`, sample];
  }

  quantified([written, sample]) {
    const r = this.random;
    const least = r.int(0, 3);
    const most = least + r.int(0, 2);
    const [quantifier, low, high] = r.pick([
      ['*', 0, 3], ['+', 1, 3], ['?', 0, 1], [`{${least}}`, least, least], [`{${least},}`, least, least + 2], [`{${least},${most}}`, least, most],
    ]);
    const lazy = r.chance(0.15) ? '?' : '';
    return [written + quantifier + lazy, () => r.many(low, high, sample).join('')];
  }

  sequence(depth) {
    const r = this.random;
    const all = r.many(0, 4, () => {
      let piece = this.atom(depth);
      while (r.chance(piece[0].length > 12 ? 0.1 : 0.3)) piece = this.quantified(piece);
      return piece;
    });
    return [all.map(([written]) => written).join(''), () => all.map(([, sample]) => sample()).join('')];
  }

  alternatives(depth) {
    const all = this.random.many(1, this.random.pick([1, 1, 1, 3]), () => this.sequence(depth));
    return [all.map(([written]) => written).join('|'), () => this.random.pick(all)[1]()];
  }

  /** A text as it is, in another case, with one character changed, or with others around it. */
  near(text) {
    const r = this.random;
    const all = [...text];
    return r.pick([
      () => text, () => text, () => text.toUpperCase(), () => text.toLowerCase(),
      () => { all[r.int(0, all.length)] = this.character(); return all.join(''); },
      () => text + this.character(), () => this.character() + text, () => text + r.pick(['\n', '\r', '\r\n']) + text,
    ])();
  }

  lengthLimit(flags) {
    const r = this.random;
    const [written, sample] = r.pick([() => ['.', () => this.character()], () => this.characterClass(), () => this.escape(false)])();
    const least = r.pick([0, 0, 1, 3]);
    const [quantifier, high] = r.pick([[`{${least},${r.pick([4, 1001, 70_000, 5_592_408])}}`, 6], [`{${least},}`, 6], [`{${least}}`, least + 1], ['*', 3], ['+', 3]]);
    return this.lineOf(`${flags}^${written}${quantifier}$`, () => r.many(0, high, sample).join(''));
  }

  line() {
    const r = this.random;
    const flags = r.pick(['', '', '', '(?i)', '(?m)', '(?s)', '(?im)', '(?ims)']);
    const [written, sample] = this.alternatives(2);
    const whole = r.chance(0.5) ? `^(?:${written})$` : written;
    if (r.chance(0.1)) return this.lengthLimit(flags);
    return this.lineOf(flags + whole, sample);
  }

  lineOf(pattern, sample) {
    const texts = ['', ...Array.from({ length: 7 }, () => [...this.near(sample())].slice(0, 16).join(''))];
    return ['matches', encode(pattern), texts.length, ...texts.map(encode)].join(' ');
  }
}

const encode = (text) => 'x' + Buffer.from(text, 'utf8').toString('hex');

export function generate(seed, count) {
  const patterns = new Patterns(seed);
  return Array.from({ length: count }, () => patterns.line());
}
