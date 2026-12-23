/**
 * The differences that have an open issue. Each says whether it explains why `port` gave `answer` to `input` where
 * most ports gave `most`. A run fails on a difference none explains, and on an entry that explains nothing any more,
 * so the change that fixes an issue deletes its entry.
 */
const ODD_SPACE = /(?![\t\n\r ])[\p{Z}\p{Cc}\u200b\ufeff]/u;
const TEXT_CARRIERS = ['string', 'anyURI', 'langString'];
const FINAL_CONSONANT = /[\u11a8-\u11c2]/;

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
    issue: 108,
    explains: ({ port, input, answer }) =>
      port === 'python' && ['float', 'form'].includes(input.kind) && answer.crash === 'OverflowError',
  },
  {
    issue: 109,
    explains: ({ port, input, answer, most }) => port === 'swift' && FINAL_CONSONANT.test(input.text) && sameOnceComposed(answer, most),
  },
  {
    issue: 110,
    explains: ({ port, input, answer }) => port === 'csharp' && input.text.includes('\ufffe') && answer.crash === 'ArgumentException',
  },
  {
    issue: 111,
    explains: ({ input, answer, most }) => /\p{M}/u.test(input.text) && sameOnceComposed(answer, most),
  },
];
