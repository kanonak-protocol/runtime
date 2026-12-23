import { SCHEMA } from './codec.mjs';

/**
 * The differences that have an open issue. Each says whether it explains why `port` gave `answer` to `input` where
 * most ports gave `most`. A run fails on a difference none explains, and on an entry that explains nothing any more,
 * so the change that fixes an issue deletes its entry.
 */
const sameOnceComposed = (answer, most) =>
  answer.text !== undefined && most.text !== undefined && answer.text.normalize('NFC') === most.text.normalize('NFC');

const SCALAR_FIELDS = new Set(
  Object.values(SCHEMA.classes).flatMap(({ props }) => Object.entries(props).filter(([, { kind }]) => kind === 'datatype').map(([name]) => name)),
);

/** Whether some field a JSON value holds, at any depth, passes `test`, given its value and its name. */
function anyField(value, test) {
  if (Array.isArray(value)) return value.some((item) => anyField(item, test));
  if (!(value instanceof Map)) return false;
  return [...value].some(([name, held]) => test(held, name) || anyField(held, test));
}

const items = (held) => (Array.isArray(held) ? held : [held]);
const isNumber = (value) => typeof value?.number === 'string';
const isPlain = ({ number }) => /^(0|-?[1-9]\d*)$/.test(number);

/** A value no datatype has: a map or a list in a scalar field, a `null` in a list, or a `$ref` that isn't a text. */
const unscalar = (held, name) =>
  (name === '$ref' && typeof held !== 'string') ||
  (Array.isArray(held) && name !== '$types' && held.some((item) => item === null || Array.isArray(item))) ||
  (SCALAR_FIELDS.has(name) && items(held).some((item) => item instanceof Map));

const hashes = ({ kind }) => kind === 'package' || kind === 'read';
const writes = ({ kind }) => kind === 'write' || kind === 'read';

export const KNOWN = [
  {
    issue: 111,
    explains: ({ input, answer, most }) => /\p{M}/u.test(input.text) && sameOnceComposed(answer, most),
  },
  {
    issue: 102,
    explains: ({ input }) => hashes(input) && anyField(input.json, unscalar),
  },
  {
    issue: 136,
    explains: ({ input, answer }) => hashes(input) && !answer.crash && anyField(input.json, (held) => items(held).some((item) => isNumber(item) && !isPlain(item))),
  },
  {
    issue: 137,
    explains: ({ port, input, answer }) => port === 'typescript' && writes(input) && !answer.crash && anyField(input.json, (held) => held === null),
  },
  {
    issue: 138,
    explains: ({ port, input, answer }) =>
      !answer.crash &&
      (input.kind === 'is'
        ? (port === 'rust' || port === 'swift') && (input.json.get('$types') ?? []).includes(null)
        : (port === 'go' || port === 'swift') && anyField(input.json, (held, name) => name === '$type' && held === '')),
  },
];
