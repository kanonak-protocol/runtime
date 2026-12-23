import { Canonical } from './canonical.mjs';

const FIXED = { u8: 1, u16: 2, u32: 4, uuid: 16 };
export const READS = [...Object.keys(FIXED), 'bytes', 'utf8', 'sized', 'rest', 'remaining', 'end'];
export const WRITES = [...Object.keys(FIXED), 'bytes', 'utf8', 'sized', 'zeros'];

/** Bytes at each edge of UTF-8: overlong, a surrogate, past U+10FFFF, cut short, a byte order mark and the last code points. */
const EDGES = [
  '80', 'bf', 'c0af', 'c180', 'c280', 'dfbf', 'c3', 'e08080', 'e09fbf', 'e0a080', 'ed9fbf', 'eda080', 'edbfbf', 'ee8080', 'efbbbf', 'efbfbd', 'efbfbf',
  'e282', 'f0808080', 'f08fbfbf', 'f0908080', 'f48fbfbf', 'f4908080', 'f5808080', 'f09f8e', 'fe', 'ff', '00',
];
const HEX = [...'0123456789abcdefABCDEF'];
const NO_HEX = ['-', '-', 'g', ' ', '\n', '_', '+', 'x', '\uff11', '\u0661', '\uff0d', '\u0131', '\ufeff'];
const EDGE_NUMBERS = { u8: [0, 127, 128, 255], u16: [0, 255, 256, 32768, 65535], u32: [0, 65535, 65536, 2 ** 31 - 1, 2 ** 31, 2 ** 32 - 1] };

const hex = (bytes) => Buffer.from(bytes).toString('hex');
const number = (value, width) => value.toString(16).padStart(width * 2, '0');

class Wire {
  constructor(seed) {
    this.canonical = new Canonical(seed);
    this.random = this.canonical.random;
  }

  bytes(low = 0, high = 6) {
    return hex(this.random.many(low, high, () => this.random.int(0, 255)));
  }

  text() {
    const r = this.random;
    return (r.chance(0.08) ? '\ufeff' : '') + this.canonical.text(0, 6);
  }

  utf8() {
    const r = this.random;
    if (r.chance(0.6)) return hex(Buffer.from(this.text(), 'utf8'));
    return r.many(0, 3, () => r.pick([() => r.pick(EDGES), () => hex(Buffer.from(this.text(), 'utf8')), () => this.bytes(0, 2)])()).join('');
  }

  /** One read, and the bytes it was written for. */
  piece() {
    const r = this.random;
    const op = r.pick(READS);
    if (op in FIXED) return [op, this.bytes(FIXED[op], FIXED[op])];
    if (op === 'bytes' || op === 'utf8') {
      const held = op === 'utf8' ? this.utf8() : this.bytes();
      return [`${op}:${r.chance(0.93) ? held.length / 2 : r.pick([0, 1, held.length / 2 + 1, 70000, 2 ** 31 - 1])}`, held];
    }
    if (op === 'sized') {
      const held = this.bytes();
      return [op, number(r.chance(0.9) ? held.length / 2 : r.int(0, 65535), 2) + held];
    }
    return [op, op === 'rest' ? this.bytes() : ''];
  }

  read() {
    const r = this.random;
    const pieces = r.many(1, 6, () => this.piece());
    let bytes = pieces.map(([, held]) => held).join('');
    if (r.chance(0.15)) bytes = bytes.slice(0, 2 * r.int(0, bytes.length / 2));
    const ops = pieces.map(([op]) => op);
    if (r.chance(0.1)) ops.splice(r.int(0, ops.length), 0, this.piece()[0]);
    return ['wire-read', `b${bytes}`, ...ops].join(' ');
  }

  uuid() {
    const r = this.random;
    const digits = [8, 4, 4, 4, 12].map((width) => r.many(width, width, () => r.pick(HEX)).join('')).join('-');
    if (r.chance(0.4)) return digits;
    const text = [...digits];
    for (const change of r.many(1, 2, () => r.int(0, 3))) {
      const at = r.int(0, text.length - 1);
      if (change === 0) text[at] = r.pick(NO_HEX);
      if (change === 1) text.splice(at, 2, ...r.many(2, 2, () => r.pick(NO_HEX)));
      if (change === 2) text.splice(r.pick([0, at, text.length]), 0, r.pick(NO_HEX));
      if (change === 3) text.splice(at, 1);
    }
    return text.join('');
  }

  write() {
    const r = this.random;
    const op = r.pick(WRITES.filter((name) => name !== 'zeros'));
    if (r.chance(0.0015)) return `zeros:${r.int(65534, 65537)}`;
    if (op in EDGE_NUMBERS) return `${op}:${r.chance(0.4) ? r.pick(EDGE_NUMBERS[op]) : r.int(0, 256 ** FIXED[op] - 1)}`;
    if (op === 'uuid') return `uuid:x${hex(this.uuid())}`;
    if (op === 'utf8') return `utf8:x${hex(this.text())}`;
    return `${op}:b${this.bytes()}`;
  }
}

export function generate(seed, count) {
  const wire = new Wire(seed);
  const lines = (make) => Array.from({ length: count }, make);
  return [...lines(() => wire.read()), ...lines(() => ['wire-write', ...wire.random.many(1, 6, () => wire.write())].join(' '))];
}
