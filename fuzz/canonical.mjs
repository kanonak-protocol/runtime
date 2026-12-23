import { Random } from './random.mjs';

const CARRIERS = [
  'integer', 'decimal', 'double', 'float', 'boolean', 'string', 'anyURI', 'langString', 'dateTime', 'date', 'time',
  'hexBinary', 'base64Binary',
];
export const DATATYPES = [
  'integer', 'long', 'int', 'short', 'byte', 'unsignedLong', 'unsignedInt', 'unsignedShort', 'unsignedByte',
  'nonNegativeInteger', 'positiveInteger', 'nonPositiveInteger', 'negativeInteger', 'decimal', 'double', 'float',
  'boolean', 'string', 'normalizedString', 'token', 'anyURI', 'dateTime', 'date', 'time', 'hexBinary', 'base64Binary',
];

const inCategory = (category) => {
  const matches = new RegExp(`^\\p{${category}}$`, 'u');
  const found = [];
  for (let point = 0; point <= 0x10ffff; point++) {
    if (point >= 0xd800 && point <= 0xdfff) continue;
    const character = String.fromCodePoint(point);
    if (matches.test(character)) found.push(character);
  }
  return found;
};
const DECIMAL_DIGITS = inCategory('Nd');
const SPACES = [...inCategory('Z'), '\t', '\n', '\r', '\v', '\f', '\u0085', '\ufeff'];
const MARKS = inCategory('M');

/** Every character NFC composes from two others, as those two; and every mark that decomposes into several. */
const COMPOSED = Array.from({ length: 0x3100 }, (_, point) => String.fromCodePoint(point))
  .map((c) => [...c.normalize('NFD')])
  .filter((parts) => parts.length > 1 && parts.join('').normalize('NFC').length === 1);
const SPLITTING_MARKS = MARKS.filter((c) => [...c.normalize('NFD')].length > 1);

export class Canonical {
  constructor(seed) {
    this.random = new Random(seed);
  }

  digits(low, high) {
    const r = this.random;
    if (r.chance(0.15)) return r.pick(['0', '9', '1']).repeat(r.int(Math.max(low, 1), high));
    return r.many(low, high, () => String(r.int(0, 9))).join('');
  }

  sign() {
    return this.random.pick(['', '', '', '-', '-', '+']);
  }

  integer() {
    return this.sign() + this.digits(1, this.random.pick([1, 3, 20, 40]));
  }

  decimal() {
    const r = this.random;
    const whole = this.digits(0, r.pick([1, 3, 25]));
    return this.sign() + whole + (r.chance(0.8) ? '.' + this.digits(0, r.pick([1, 4, 25])) : '');
  }

  /** Any value of the width, evenly over its bit patterns, or a short decimal at a scale the width reaches. */
  ieee(single) {
    const r = this.random;
    if (r.chance(0.03)) return r.pick(['INF', '-INF', '+INF', 'NaN', '-0', '0', 'Infinity', 'nan', '-0.0']);
    if (r.chance(0.5)) {
      const view = new DataView(new ArrayBuffer(8));
      view.setUint32(0, r.int(0, 0xffffffff));
      view.setUint32(4, r.int(0, 0xffffffff));
      const value = single ? view.getFloat32(0) : view.getFloat64(0);
      if (Number.isFinite(value)) return r.pick([String(value), value.toExponential(), value.toExponential(20)]);
    }
    const reach = r.pick([3, 25, single ? 48 : 330]);
    const exponent = r.chance(0.7) ? r.pick(['e', 'E']) + r.pick(['', '', '+']) + r.int(-reach, reach) : '';
    return (this.decimal() + exponent).replace(/([eE])\+-/, '$1-');
  }

  field(low, high, width) {
    const r = this.random;
    const value = r.chance(0.94) ? (r.chance(0.3) ? r.pick([low, high]) : r.int(low, high)) : r.pick([low - 1, high + 1, 99]);
    return String(Math.max(value, 0)).padStart(width, '0');
  }

  zone() {
    const r = this.random;
    return r.pick([() => '', () => 'Z', () => r.pick(['+', '-']) + this.field(0, 14, 2) + ':' + this.field(0, 59, 2)])();
  }

  calendarDay() {
    const r = this.random;
    const year = r.pick([
      () => String(r.int(1, 9999)).padStart(4, '0'), () => String(r.int(1900, 2100)), () => String(r.int(0, 2)).padStart(4, '0'),
      () => String(r.int(9998, 10001)), () => this.digits(4, 24),
    ])();
    return `${r.chance(0.15) ? '-' : ''}${year}-${this.field(1, 12, 2)}-${this.field(1, r.pick([28, 29, 30, 31]), 2)}`;
  }

  clock() {
    const r = this.random;
    const fraction = r.chance(0.4) ? '.' + this.digits(1, r.pick([1, 3, 12])) : '';
    if (r.chance(0.08)) return `24:00:00${r.pick(['', '', '.0', '.000', fraction])}`;
    return `${this.field(0, 23, 2)}:${this.field(0, 59, 2)}:${this.field(0, 59, 2)}${fraction}`;
  }

  character() {
    const r = this.random;
    return r.pick([
      () => String.fromCodePoint(r.int(0x20, 0x7e)),
      () => String.fromCodePoint(r.int(0x20, 0x7e)),
      () => String.fromCodePoint(r.int(0, 0x1f)),
      () => String.fromCodePoint(r.int(0x7f, 0x24f)),
      () => r.pick(MARKS),
      () => String.fromCodePoint(r.int(0xac00, 0xd7a3)),
      () => String.fromCodePoint(r.pick([r.int(0x1100, 0x1112), r.int(0x1161, 0x1175), r.int(0x11a8, 0x11c2)])),
      () => String.fromCodePoint(r.int(0xe000, 0xffff)),
      () => String.fromCodePoint(r.int(0, 0xd7ff)),
      () => String.fromCodePoint(r.int(0x10000, 0x10ffff)),
      () => r.pick(['"', '\\', '/', '<', '>', '&', "'", '\u2028', '\u2029']),
    ])();
  }

  /** Characters that compose, or nearly do: another plane's in place of the first, or a mark between them. */
  composing() {
    const r = this.random;
    if (r.chance(0.2)) {
      const syllable = String.fromCodePoint(0xac00 + 28 * r.int(0, 398));
      return r.pick([syllable, syllable.normalize('NFD')]) + String.fromCodePoint(r.int(0x11a7, 0x11c3));
    }
    const [first, ...marks] = r.pick(COMPOSED);
    const between = r.chance(0.3) ? r.pick([...SPLITTING_MARKS, r.pick(MARKS)]) : '';
    const start = r.chance(0.3) ? String.fromCodePoint(first.codePointAt(0) + 0x10000 * r.int(1, 16)) : first;
    return start + between + marks.join('');
  }

  text(low = 0, high = 8) {
    return this.random.many(low, high, () => (this.random.chance(0.15) ? this.composing() : this.character())).join('');
  }

  hexBinary() {
    return this.random.many(0, 8, () => this.random.pick([...'0123456789abcdefABCDEF'])).join('');
  }

  base64Binary() {
    const r = this.random;
    const bytes = Buffer.from(r.many(0, 12, () => r.int(0, 255)));
    let text = bytes.toString('base64');
    if (r.chance(0.3)) text = [...text].map((c) => (r.chance(0.1) ? c + ' ' : c)).join('');
    if (r.chance(0.1)) text = text.replace(/=+$/, '');
    return text;
  }

  valid(carrier) {
    const r = this.random;
    switch (carrier) {
      case 'integer': return this.integer();
      case 'decimal': return this.decimal();
      case 'double': return this.ieee(false);
      case 'float': return this.ieee(true);
      case 'boolean': return r.pick(['true', 'false', '1', '0', 'True', 'TRUE', '']);
      case 'dateTime': return `${this.calendarDay()}T${this.clock()}${this.zone()}`;
      case 'date': return this.calendarDay() + this.zone();
      case 'time': return this.clock() + this.zone();
      case 'hexBinary': return this.hexBinary();
      case 'base64Binary': return this.base64Binary();
      default: return this.text();
    }
  }

  /** One character changed, added, dropped, doubled, or swapped for another of its own Unicode category. */
  mutate(lexical) {
    const r = this.random;
    const characters = [...lexical];
    const at = r.int(0, Math.max(characters.length - 1, 0));
    const kin = (c) =>
      /\p{Nd}/u.test(c) ? r.pick(DECIMAL_DIGITS)
        : /\s/u.test(c) ? r.pick(SPACES)
          : /[!-~]/.test(c) && r.chance(0.5) ? String.fromCodePoint(c.codePointAt(0) + 0xfee0)
            : c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase();
    r.pick([
      () => { if (characters.length) characters[at] = kin(characters[at]); },
      () => { if (characters.length) characters[at] = kin(characters[at]); },
      () => { if (characters.length) characters[at] = this.character(); },
      () => characters.splice(at, 0, this.character()),
      () => characters.splice(at, 1),
      () => characters.splice(at, 0, characters[at] ?? '0'),
      () => characters.push(r.pick(SPACES)),
      () => characters.unshift(r.pick(SPACES)),
    ])();
    return characters.join('');
  }

  lexical(carrier) {
    const lexical = this.valid(carrier);
    return this.random.chance(0.25) ? this.mutate(lexical) : lexical;
  }

  uri() {
    const r = this.random;
    const name = r.chance(0.3) ? this.text(1, 3) : r.pick(['a', 'b', 'B', 'ab', 'z']);
    return `example.org/${r.pick(['p', 'q'])}${r.pick(['', '@1.0.0', '@1.10.0', '@1.9.0'])}/${name}`;
  }

  datatype() {
    const r = this.random;
    if (r.chance(0.1)) return r.pick(['kanonak.org/core-rdf/langString', 'example.org/units/metre', this.text(0, 5), 'integer']);
    return `kanonak.org/core-xsd${r.pick(['', '@1.0.0', '@1.3.0'])}/${r.pick(DATATYPES)}`;
  }

  value(depth) {
    const r = this.random;
    const kind = r.pick(depth > 0 ? ['typed', 'typed', 'typed', 'raw', 'reference', 'embedded', 'list'] : ['typed', 'raw', 'reference']);
    switch (kind) {
      case 'typed': {
        const datatype = this.datatype();
        const name = datatype.split('/').pop();
        const carrier = CARRIERS.includes(name) ? name : 'integer';
        return ['l', encode(datatype), encode(this.valid(carrier))];
      }
      case 'raw': return ['w', encode(this.text())];
      case 'reference': return ['r', encode(this.uri())];
      case 'embedded': return ['e', r.chance(0.5) ? '-' : encode(this.text(1, 3)), ...this.statements(depth - 1)];
      case 'list': {
        const items = r.many(0, 3, () => this.value(depth - 1));
        return ['i', items.length, ...items.flat()];
      }
    }
  }

  statements(depth) {
    const predicates = this.random.many(1, 3, () => this.uri());
    const statements = this.random.many(0, 4, () => [encode(this.random.pick(predicates)), ...this.value(depth)]);
    return [statements.length, ...statements.flat()];
  }

  /** A package names each subject once: the YAML it is written in has no repeated key. */
  form() {
    const uris = [...new Set(this.random.many(0, 4, () => this.uri()))];
    return ['form', uris.length, ...uris.flatMap((uri) => [encode(uri), ...this.statements(3)])].join(' ');
  }
}

export const encode = (text) => 'x' + Buffer.from(text, 'utf8').toString('hex');

export function generate(seed, count) {
  const canonical = new Canonical(seed);
  const lines = [];
  for (const carrier of CARRIERS) {
    for (let i = 0; i < count; i++) lines.push(`lexical ${carrier} ${encode(canonical.lexical(carrier))}`);
  }
  for (let i = 0; i < count; i++) lines.push(canonical.form());
  return lines;
}
