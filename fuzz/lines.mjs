import { createHash } from 'node:crypto';

/** The line format every driver reads and writes: README.md's "What a driver does". */
const decoded = (token) => Buffer.from(token.slice(1), 'hex').toString('utf8');

export function readInput(line) {
  const [what, ...tokens] = line.split(' ');
  const isText = (token) => /^x([0-9a-f]{2})*$/.test(token);
  return {
    kind: what === 'lexical' ? tokens[0] : what,
    text: tokens.filter(isText).map(decoded).join('\n'),
    shown: [what, ...tokens.map((token) => (isText(token) ? visible(decoded(token)) : token))].join(' '),
  };
}

export function readOutcome(outcome) {
  if (outcome === '!') return { refused: true, shown: 'refused' };
  if (outcome.startsWith('?')) return { crash: outcome.slice(1), shown: `crashed: ${outcome.slice(1)}` };
  const [value, hash] = outcome.split(' ');
  const text = decoded(value);
  const wrongHash = hash !== undefined && hash !== `sha256:${createHash('sha256').update(text, 'utf8').digest('hex')}`;
  return { text, wrongHash, shown: hash ? `${visible(text)} ${hash}` : visible(text) };
}

/** Printable ASCII as it is, and anything else by its code point, since what parts the ports is often invisible. */
const visible = (text) => JSON.stringify(text).replace(/[^ -~]/gu, (c) => `\\u{${c.codePointAt(0).toString(16)}}`);
