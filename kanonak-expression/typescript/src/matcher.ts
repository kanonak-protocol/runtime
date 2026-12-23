import { FOLDING } from './folding.js';

/**
 * The pattern language of `Matches`, compiled here rather than by the host's own engine, so that every port reads a
 * pattern the same way and tests it in time proportional to the text's length times the pattern's steps.
 *
 * A compiled pattern is a list of steps, each naming the steps that may follow it by their distance. A test keeps
 * every step it could be at, and moves them all on by one character at a time, so it never goes back over the text.
 */
type Assertion = 'start' | 'end' | 'lineStart' | 'lineEnd' | 'boundary' | 'notBoundary';
type Range = readonly [low: number, high: number];
type Take = { readonly kind: 'take'; readonly ranges: readonly Range[]; readonly negated: boolean };
type Step =
  | Take
  | { readonly kind: 'assert'; readonly assertion: Assertion }
  | { readonly kind: 'orSkip'; readonly distance: number }
  | { readonly kind: 'skip'; readonly distance: number };

const take = (ranges: readonly Range[], negated = false): Take => ({ kind: 'take', ranges, negated });
const one = (c: number): Take => take([[c, c]]);
const assert = (assertion: Assertion): Step => ({ kind: 'assert', assertion });
const orSkip = (distance: number): Step => ({ kind: 'orSkip', distance });
const skip = (distance: number): Step => ({ kind: 'skip', distance });

/** A pattern's steps once its counts are written out: `a{3}` is three. A larger one is refused. */
export const MAX_STEPS = 10_000;

const point = (character: string): number => character.codePointAt(0)!;
const points = (text: string): number[] => {
  const result: number[] = [];
  for (let i = 0; i < text.length; i++) {
    const c = text.codePointAt(i)!;
    if (c > 0xffff) i++;
    result.push(c);
  }
  return result;
};
const LINE_FEED = point('\n');
const DIGITS = '0-9';
const WORD = '0-9A-Za-z_';
const SPACE = ' \t\n\r\f\v';
const SHORTHANDS: Readonly<Record<string, string>> = { d: DIGITS, w: WORD, s: SPACE };
const CONTROLS: Readonly<Record<string, string>> = { n: '\n', r: '\r', t: '\t', f: '\f', v: '\v' };
const PUNCTUATION = '.*+?()[]{}|^$\\/';

/** One character of a class as written: a bare `-` may make a range, and a first `]` or a `\-` may not start one. */
type Member = { readonly point: number; readonly role: 'plain' | 'dash' | 'neverFirst' };
const members = (written: string): Member[] => [...written].map((c) => ({ point: point(c), role: c === '-' ? 'dash' : 'plain' }));

function merged(ranges: Range[]): Range[] {
  const result: [number, number][] = [];
  for (const [low, high] of ranges.sort((a, b) => a[0] - b[0])) {
    const last = result.at(-1);
    if (last && low <= last[1] + 1) last[1] = Math.max(last[1], high);
    else result.push([low, high]);
  }
  return result;
}

function holds(ranges: readonly Range[], c: number): boolean {
  let low = 0;
  let high = ranges.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (ranges[middle]![1] < c) low = middle + 1;
    else high = middle;
  }
  return low < ranges.length && ranges[low]![0] <= c;
}

class Compiler {
  private readonly characters: string[];
  private at = 0;
  private flags = '';
  private classHeldBracket = false;

  constructor(pattern: string, private readonly refuse: (what: string) => never) {
    this.characters = [...pattern];
  }

  compile(): { steps: Step[]; ignoresCase: boolean } {
    this.readFlags();
    return { steps: this.readAlternatives(), ignoresCase: this.flags.includes('i') };
  }

  private get next(): string | undefined {
    return this.characters[this.at];
  }

  private take(character: string): boolean {
    if (this.next !== character) return false;
    this.at++;
    return true;
  }

  private readFlags(): void {
    if (this.next !== '(' || this.characters[1] !== '?') return;
    let end = 2;
    while (['i', 'm', 's'].includes(this.characters[end]!)) end++;
    if (end === 2 || this.characters[end] !== ')') return;
    this.flags = this.characters.slice(2, end).join('');
    if (new Set(this.flags).size !== this.flags.length) this.refuse(`repeated flag in prefix (?${this.flags})`);
    this.at = end + 1;
  }

  /** Reads to the end with a list of the groups still open, never by recursion, so no nesting is too deep. */
  private readAlternatives(): Step[] {
    const open: { alternatives: Step[][]; sequence: Step[] }[] = [];
    let alternatives: Step[][] = [];
    let sequence: Step[] = [];
    let last: Step[] | undefined;
    let repeated = false;
    const finish = (): void => {
      if (last) sequence = sequence.length === 0 ? last : this.joined(sequence, last);
      last = undefined;
    };
    while (this.next !== undefined) {
      const c = this.next;
      if ('*+?{'.includes(c)) {
        const [least, most] = this.readCount();
        if (last === undefined) this.refuse('nothing to repeat');
        if (repeated && (c === '+' || c === '{')) this.refuse(`'${c}' after a quantifier`);
        last = this.repeat(last!, least, most);
        repeated = true;
        continue;
      }
      finish();
      repeated = false;
      if (this.take('(')) {
        if (this.take('?') && !this.take(':')) this.refuse(`group construct (?${this.next ?? ''}`);
        open.push({ alternatives, sequence });
        alternatives = [];
        sequence = [];
      } else if (this.take('|')) {
        alternatives.push(sequence);
        sequence = [];
      } else if (this.take(')')) {
        const outer = open.pop() ?? this.refuse("')' without a '('");
        last = this.either([...alternatives, sequence]);
        ({ alternatives, sequence } = outer);
      } else {
        last = [this.readOne()];
      }
    }
    finish();
    if (open.length > 0) this.refuse("'(' without a ')'");
    return this.either([...alternatives, sequence]);
  }

  private bounded(steps: number): void {
    if (steps > MAX_STEPS) this.refuse(`more than ${MAX_STEPS} steps once its counts are written out`);
  }

  private joined(first: Step[], second: Step[]): Step[] {
    this.bounded(first.length + second.length);
    return first.concat(second);
  }

  private either(alternatives: Step[][]): Step[] {
    const size = alternatives.reduce((sum, steps) => sum + steps.length + 2, -2);
    this.bounded(size);
    const result: Step[] = [];
    alternatives.forEach((steps, i) => {
      const isLast = i === alternatives.length - 1;
      if (!isLast) result.push(orSkip(steps.length + 2));
      for (const step of steps) result.push(step);
      if (!isLast) result.push(skip(size - result.length));
    });
    return result;
  }

  private repeat(steps: Step[], least: number, most: number | undefined): Step[] {
    const optional = most === undefined ? steps.length + 2 : (most - least) * (steps.length + 1);
    this.bounded(least * steps.length + optional);
    const result: Step[] = [];
    const add = (): void => { for (const step of steps) result.push(step); };
    if (steps.length > 0) for (let i = 0; i < least; i++) add();
    if (most === undefined) {
      result.push(orSkip(steps.length + 2));
      add();
      result.push(skip(-(steps.length + 1)));
    } else {
      for (let left = most - least; left > 0; left--) {
        result.push(orSkip(left * (steps.length + 1)));
        add();
      }
    }
    return result;
  }

  /** A quantifier's bounds. A lazy one's `?` changes which match is found, never whether there is one. */
  private readCount(): [least: number, most: number | undefined] {
    const bounds: [number, number | undefined] =
      this.take('*') ? [0, undefined] : this.take('+') ? [1, undefined] : this.take('?') ? [0, 1] : this.readBraces();
    this.take('?');
    return bounds;
  }

  private readBraces(): [number, number | undefined] {
    const bare = (): never => this.refuse("bare '{' that is not a quantifier (write \\{)");
    this.take('{');
    const least = this.readNumber() ?? bare();
    const most = this.take(',') ? this.readNumber() : least;
    if (!this.take('}')) bare();
    if (most !== undefined && most < least) this.refuse('a count whose most is under its least');
    return [least, most];
  }

  private readNumber(): number | undefined {
    let digits = '';
    while (this.next !== undefined && this.next >= '0' && this.next <= '9') digits += this.characters[this.at++];
    if (digits.length > 1 && digits[0] === '0') this.refuse('a count that starts with 0');
    return digits === '' ? undefined : Math.min(Number(digits), 1_000_000_000);
  }

  private readOne(): Step {
    const c = this.characters[this.at++]!;
    const lines = this.flags.includes('m');
    switch (c) {
      case '^': return assert(lines ? 'lineStart' : 'start');
      case '$': return assert(lines ? 'lineEnd' : 'end');
      case '.': return take(this.flags.includes('s') ? [] : [[LINE_FEED, LINE_FEED]], true);
      case '[': return this.readClass();
      case '\\': return this.readEscape();
      case ']':
        if (this.classHeldBracket) this.refuse("']' after a character class that holds '[' (write \\[ and \\])");
        break;
    }
    return one(point(c));
  }

  private readEscape(): Step {
    const c = this.next;
    if (c === 'b' || c === 'B') {
      this.at++;
      return assert(c === 'b' ? 'boundary' : 'notBoundary');
    }
    if (c === '-') this.refuse('\\- outside a character class');
    const shorthand = c !== undefined && SHORTHANDS[c.toLowerCase()];
    if (shorthand) {
      this.at++;
      return take(this.ranges(members(shorthand)), c !== c.toLowerCase());
    }
    return one(this.readEscaped());
  }

  /** The character an escape stands for, after its backslash: a control, `\xHH`, or punctuation. */
  private readEscaped(): number {
    const c = this.characters[this.at++] ?? this.refuse('trailing backslash');
    if (c in CONTROLS) return point(CONTROLS[c]!);
    if (c === 'x') {
      const digits = this.characters.slice(this.at, this.at + 2).join('');
      if (!/^[0-9a-fA-F]{2}$/.test(digits)) this.refuse('\\x escape must be \\xHH');
      this.at += 2;
      return parseInt(digits, 16);
    }
    if (!PUNCTUATION.includes(c)) this.refuse(`escape \\${c}`);
    return point(c);
  }

  private readClass(): Step {
    const negated = this.take('^');
    const start = this.at;
    const written: Member[] = [];
    let holdsBracket = false;
    while (this.next !== ']' || this.at === start) {
      const c = this.characters[this.at++] ?? this.refuse('unterminated character class');
      if (c === '\\') {
        written.push(...this.readClassEscape());
        continue;
      }
      if ('&-~'.includes(c) && this.next === c) this.refuse(`${c}${c} inside a character class`);
      if (c === '[' && this.next === ':') this.refuse('POSIX class [[:…:]]');
      holdsBracket ||= c === '[';
      written.push({ point: point(c), role: c === '-' ? 'dash' : c === ']' ? 'neverFirst' : 'plain' });
    }
    if (holdsBracket && this.characters[start] === ']') this.refuse("a character class that starts with ']' and holds '['");
    this.classHeldBracket ||= holdsBracket;
    this.at++;
    return take(this.ranges(written), negated);
  }

  private readClassEscape(): Member[] {
    const c = this.next;
    if (c !== undefined && c in SHORTHANDS) {
      this.at++;
      return members(SHORTHANDS[c]!);
    }
    if (this.take('-')) return [{ point: point('-'), role: 'neverFirst' }];
    return [{ point: this.readEscaped(), role: 'plain' }];
  }

  private ranges(written: Member[]): Range[] {
    const result: Range[] = [];
    for (let i = 0; i < written.length; i++) {
      const { point: low, role } = written[i]!;
      if (written[i + 1]?.role === 'dash' && i + 2 < written.length) {
        if (role === 'neverFirst') this.refuse("a character range that starts with a first ']' or with \\-");
        i += 2;
      }
      const high = written[i]!.point;
      if (high < low) this.refuse('a character range out of order');
      result.push([low, high]);
    }
    return merged(result);
  }
}

/** Every character's letters of the other cases, itself among them, by Unicode's simple case folding. */
let cases: Map<number, number[]> | undefined;
function casesOf(c: number): readonly number[] {
  if (!cases) {
    cases = new Map();
    for (const [first, count, step, distance] of FOLDING) {
      for (let i = 0; i < count; i++) {
        const letter = first + i * step;
        const folded = letter - distance;
        const same = cases.get(folded) ?? [folded];
        same.push(letter);
        cases.set(folded, same).set(letter, same);
      }
    }
  }
  return cases.get(c) ?? [c];
}

const WORD_RANGES: readonly Range[] = [[48, 57], [65, 90], [95, 95], [97, 122]];
const isWord = (c: number | undefined): boolean => c !== undefined && holds(WORD_RANGES, c);

function isTrue(assertion: Assertion, text: readonly number[], at: number): boolean {
  switch (assertion) {
    case 'start': return at === 0;
    case 'end': return at === text.length;
    case 'lineStart': return at === 0 || text[at - 1] === LINE_FEED;
    case 'lineEnd': return at === text.length || text[at] === LINE_FEED;
    case 'boundary': return isWord(text[at - 1]) !== isWord(text[at]);
    case 'notBoundary': return isWord(text[at - 1]) === isWord(text[at]);
  }
}

/** Compiles a pattern to its test, or calls `refuse` with what puts it outside the subset. */
export function compilePattern(pattern: string, refuse: (what: string) => never): (input: string) => boolean {
  const { steps, ignoresCase } = new Compiler(pattern, refuse).compile();
  const takes = (step: Take, c: number): boolean =>
    (ignoresCase ? casesOf(c).some((letter) => holds(step.ranges, letter)) : holds(step.ranges, c)) !== step.negated;
  return (input) => {
    const text = points(input);
    const reachedAt = new Int32Array(steps.length + 1).fill(-1);
    const pending: number[] = [];
    /** Adds each step that takes a character and is reached from `from`; true where the pattern's end is. */
    const reach = (from: number, at: number, into: number[]): boolean => {
      pending.length = 0;
      pending.push(from);
      while (pending.length > 0) {
        const i = pending.pop()!;
        if (reachedAt[i] === at) continue;
        reachedAt[i] = at;
        if (i === steps.length) return true;
        const step = steps[i]!;
        switch (step.kind) {
          case 'take': into.push(i); break;
          case 'skip': pending.push(i + step.distance); break;
          case 'orSkip': pending.push(i + step.distance, i + 1); break;
          case 'assert': if (isTrue(step.assertion, text, at)) pending.push(i + 1);
        }
      }
      return false;
    };
    let current: number[] = [];
    let following: number[] = [];
    for (let at = 0; ; at++) {
      if (reach(0, at, current)) return true;
      if (at === text.length) return false;
      const c = text[at]!;
      for (const i of current) if (takes(steps[i] as Take, c) && reach(i + 1, at + 1, following)) return true;
      [current, following] = [following, current];
      following.length = 0;
    }
  };
}
