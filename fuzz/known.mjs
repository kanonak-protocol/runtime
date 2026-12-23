/**
 * The differences that have an open issue. Each says whether it explains why `port` gave `answer` to `input` where
 * most ports gave `most`. A run fails on a difference none explains, and on an entry that explains nothing any more,
 * so the change that fixes an issue deletes its entry.
 */
const ODD_SPACE = /(?![\t\n\r ])[\p{Z}\p{Cc}\u200b\ufeff]/u;
const TEXT_CARRIERS = ['string', 'anyURI', 'langString'];

/** The characters of a text once decomposed, in any order, each by its low 16 bits. */
const lowBits = (text) =>
  [...text.normalize('NFD')].flatMap((c) => [...String.fromCharCode(c.codePointAt(0) & 0xffff).normalize('NFD')]).sort().join('');
const sameOnceComposed = (answer, most) =>
  answer.text !== undefined && most.text !== undefined && answer.text.normalize('NFC') === most.text.normalize('NFC');

export const KNOWN = [
  {
    issue: 107,
    explains: ({ input, answer, most }) =>
      input.kind !== 'form' && !TEXT_CARRIERS.includes(input.kind) && ODD_SPACE.test(input.text) &&
      Boolean(answer.refused) !== Boolean(most.refused) && !answer.crash,
  },
  {
    issue: 111,
    explains: ({ input, answer, most }) => /\p{M}/u.test(input.text) && sameOnceComposed(answer, most),
  },
  {
    issue: 115,
    explains: ({ port, input, answer, most }) =>
      port === 'go' && /[\u{10000}-\u{10ffff}]\p{M}/u.test(input.text) && answer.text !== undefined && most.text !== undefined &&
      lowBits(answer.text) === lowBits(most.text),
  },
];
