import { encode } from './canonical.mjs';
import { Codec } from './codec.mjs';

const WIDE = ['integer', 'nonNegativeInteger', 'positiveInteger', 'nonPositiveInteger', 'negativeInteger', 'long', 'unsignedLong'];
export const NARROW = ['int', 'short', 'byte', 'unsignedInt', 'unsignedShort', 'unsignedByte'];

/** A generated class's fields: one of each number datatype, a list, and an embedded value, as `codec-vectors-json-numbers.json` has them. */
export const FIELDS = [...WIDE, 'decimal', ...NARROW, 'counts', 'amount'];

/**
 * What isn't a number's JSON, or isn't JSON. Never `null`, which each language's own optional fields take, nor a comma
 * before a closing bracket, which Swift's JSONDecoder takes on Linux before any type of ours is asked.
 */
export const OTHERS = [
  'true', 'false', '""', '" "', '[]', '{}', '["1"]', '{"value":"1"}', '01', '-01', '+1', '1.', '.5', '-', '- 1', '1 2', "'1'", '1_000', '0x1', '1n',
  'NaN', 'Infinity', '-Infinity', '"NaN"', '"1', '1"', 'True', '1e', '1e+', '1e999', '-1E400', '\uff11', '"\\u0031"', '"\\u002d1"', '"\\uff11"', '"1\\n"',
  '"1\\u0301"', '"\\t1"', '"+1"', '"1.0"', '"1e3"', '"0x1"', '"1_000"', '"-"', '"."', '"-0"', '"00"', '"-007"',
];
const AROUND = [' ', '\t', '\n', '\r', '  ', '\u00a0', '\f', '\ufeff'];

class Bindings {
  constructor(seed) {
    this.codec = new Codec(seed);
    this.random = this.codec.random;
  }

  /** A JSON number whose value a double holds, since that's all some languages' JSON readers keep of it. */
  number() {
    const r = this.random;
    if (r.chance(0.5)) return this.codec.number().text;
    const whole = this.codec.integer();
    const held = /^-?(0|[1-9]\d*)$/.test(whole) && BigInt(Number(whole)) === BigInt(whole) ? whole : String(r.int(-300, 300));
    return held + r.pick(['', '', '', '.0', '.00', 'e0', 'E+0', 'e1']);
  }

  quoted(field) {
    const carrier = field === 'decimal' ? 'decimal' : 'integer';
    const text = carrier === 'integer' ? this.codec.integer() : this.codec.canonical.valid('decimal');
    return JSON.stringify(this.random.chance(0.85) ? text : this.codec.canonical.mutate(text));
  }

  single(field) {
    const r = this.random;
    if (r.chance(0.08)) return r.pick(OTHERS);
    const quoted = NARROW.includes(field) ? 0.15 : field === 'decimal' ? 0.85 : 0.6;
    const json = r.chance(quoted) ? this.quoted(field) : this.number();
    return r.chance(0.95) ? json : r.pick([r.pick(AROUND) + json, json + r.pick(AROUND)]);
  }

  json(field) {
    const r = this.random;
    if (field === 'counts') return r.chance(0.04) ? this.single('integer') : `[${r.many(0, 3, () => this.single('integer')).join(',')}]`;
    if (field === 'amount') return r.chance(0.04) ? this.single('decimal') : `{"value":${this.single('decimal')}}`;
    return this.single(field);
  }

  bind() {
    const field = this.random.pick(FIELDS);
    return ['bind', field, encode(this.json(field))];
  }
}

export function generate(seed, count) {
  const bindings = new Bindings(seed);
  return Array.from({ length: count }, () => bindings.bind().join(' '));
}
