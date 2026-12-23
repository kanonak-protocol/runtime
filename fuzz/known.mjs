/**
 * The differences that have an open issue. Each says whether it explains why `port` gave `answer` to `input` where
 * most ports gave `most`. A run fails on a difference none explains, and on an entry that explains nothing any more,
 * so the change that fixes an issue deletes its entry.
 */
const sameOnceComposed = (answer, most) =>
  answer.text !== undefined && most.text !== undefined && answer.text.normalize('NFC') === most.text.normalize('NFC');

export const KNOWN = [
  {
    issue: 111,
    explains: ({ input, answer, most }) => input.kind !== 'normalize' && /\p{M}/u.test(input.text) && sameOnceComposed(answer, most),
  },
];
