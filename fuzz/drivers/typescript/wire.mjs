import { WireError, WireReader, WireWriter } from '../../../kanonak-wire/typescript/dist/index.js';

const bytes = (held) => `b${Buffer.from(held).toString('hex')}`;
const text = (held) => `x${Buffer.from(held, 'utf8').toString('hex')}`;
const taken = (argument) => Buffer.from(argument.slice(1), 'hex');

const READS = {
  u8: (r) => r.u8(),
  u16: (r) => r.u16be(),
  u32: (r) => r.u32be(),
  uuid: (r) => text(r.uuid()),
  bytes: (r, n) => bytes(r.bytes(Number(n))),
  utf8: (r, n) => text(r.utf8(Number(n))),
  sized: (r) => bytes(r.lenPrefixedBytes16()),
  rest: (r) => bytes(r.rest()),
  remaining: (r) => r.remaining(),
  end: (r) => (r.expectEnd(), '.'),
};
const WRITES = {
  u8: (w, n) => w.u8(Number(n)),
  u16: (w, n) => w.u16be(Number(n)),
  u32: (w, n) => w.u32be(Number(n)),
  uuid: (w, held) => w.uuid(taken(held).toString('utf8')),
  bytes: (w, held) => w.bytes(taken(held)),
  utf8: (w, held) => w.utf8(taken(held).toString('utf8')),
  sized: (w, held) => w.lenPrefixedBytes16(taken(held)),
  zeros: (w, n) => w.lenPrefixedBytes16(new Uint8Array(Number(n))),
};

function step(run) {
  try {
    return run();
  } catch (error) {
    if (error instanceof WireError) return `!${error.kind}@${error.offset ?? '-'}`;
    throw error;
  }
}

/** Each step's value, or its error's kind and offset, and what a writer holds at the end. */
export function wired(what, tokens) {
  if (what === 'wire-read') {
    const reader = new WireReader(taken(tokens[0]));
    return tokens.slice(1).map((op) => op.split(':')).map(([name, argument]) => step(() => READS[name](reader, argument))).join(' ');
  }
  const writer = new WireWriter();
  const steps = tokens.map((op) => op.split(':')).map(([name, argument]) => step(() => (WRITES[name](writer, argument), '.')));
  return [...steps, bytes(writer.toBytes())].join(' ');
}
