import { FOLDING } from './folding.js';

/**
 * The pattern language of `Matches`, compiled here rather than by the host's own engine, so that every port reads a
 * pattern the same way and tests it in time proportional to the text's length times the pattern's steps.
 *
 * A compiled pattern is a list of steps, each naming the steps that may follow it by their distance. A test keeps
 * every step it could be at, and moves them all on by one character at a time, so it never goes back over the text.
 * Where a set of steps leads is kept, so that the same characters again cost one look-up each.
 */
type Assertion = 'start' | 'end' | 'lineStart' | 'lineEnd' | 'boundary' | 'notBoundary';
type Range = readonly [low: number, high: number];
type Take = { readonly kind: 'take'; readonly ranges: readonly Range[]; readonly negated: boolean };
type Step =
  | Take
  | { readonly kind: 'assert'; readonly assertion: Assertion }
  | { readonly kind: 'orSkip'; readonly distance: number }
  | { readonly kind: 'skip'; readonly distance: number };

const assert = (assertion: Assertion): Step => ({ kind: 'assert', assertion });
const orSkip = (distance: number): Step => ({ kind: 'orSkip', distance });
const skip = (distance: number): Step => ({ kind: 'skip', distance });

/** A pattern's steps once its counts are written out: `a{3}` is three. A larger one is refused. */
const MAX_STEPS = 10_000;
/** A pattern's own length, which bounds the work of compiling it. A longer one is refused. */
const MAX_LENGTH = 10_000;
/** How much a pattern keeps of where its steps lead, counted in steps and characters. Past it, it starts afresh. */
const MAX_KEPT = 100_000;

const point = (character: string): number => character.codePointAt(0)!;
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

/** A whole text of one repeated character, such as a length limit, `^.{0,4000}$`: its count has no limit. */
type Whole = { readonly take: Take; readonly least: number; readonly most: number | undefined };

class Compiler {
  /** Where one of the pattern's ranges starts, or the character after one ends. */
  readonly edges = new Set([0, LINE_FEED, LINE_FEED + 1]);
  private readonly characters: string[];
  private at = 0;
  private flags = '';
  private classHeldBracket = false;

  constructor(pattern: string, private readonly refuse: (what: string) => never) {
    this.characters = [...pattern];
  }

  compile(): Whole | Step[] {
    if (this.characters.length > MAX_LENGTH) this.refuse(`more than ${MAX_LENGTH} characters`);
    this.readFlags();
    for (const [low, high] of WORD_RANGES) this.edges.add(low).add(high + 1);
    return this.readWhole() ?? this.readAlternatives();
  }

  private readWhole(): Whole | undefined {
    const start = this.at;
    if (!this.flags.includes('m') && this.take('^') && this.next !== undefined && !'*+?{(|)'.includes(this.next)) {
      const step = this.readOne();
      if (step.kind === 'take' && this.next !== undefined && '*+?{'.includes(this.next)) {
        const [least, most] = this.readCount();
        if (this.take('$') && this.next === undefined) return { take: step, least, most };
      }
    }
    this.at = start;
    this.classHeldBracket = false;
    return undefined;
  }

  private takeOf(ranges: readonly Range[], negated = false): Take {
    const all = this.flags.includes('i') ? inEveryCase(ranges) : ranges;
    for (const [low, high] of all) this.edges.add(low).add(high + 1);
    return { kind: 'take', ranges: all, negated };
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
    if (alternatives.length === 1) return alternatives[0]!;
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
      case '.': return this.takeOf(this.flags.includes('s') ? [] : [[LINE_FEED, LINE_FEED]], true);
      case '[': return this.readClass();
      case '\\': return this.readEscape();
      case ']':
        if (this.classHeldBracket) this.refuse("']' after a character class that holds '[' (write \\[ and \\])");
        break;
    }
    return this.takeOf([[point(c), point(c)]]);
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
      return this.takeOf(this.ranges(members(shorthand)), c !== c.toLowerCase());
    }
    const escaped = this.readEscaped();
    return this.takeOf([[escaped, escaped]]);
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
    return this.takeOf(this.ranges(written), negated);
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

/** Every character that has other cases, with all of them, by Unicode's simple case folding. */
let cases: Map<number, number[]> | undefined;
function readCases(): Map<number, number[]> {
  const read = new Map<number, number[]>();
  for (const [first, count, step, distance] of FOLDING) {
    for (let i = 0; i < count; i++) {
      const letter = first + i * step;
      const folded = letter - distance;
      const same = read.get(folded) ?? [folded];
      same.push(letter);
      read.set(folded, same).set(letter, same);
    }
  }
  return read;
}

function inEveryCase(ranges: readonly Range[]): Range[] {
  cases ??= readCases();
  const result = [...ranges];
  const add = (letters: readonly number[] = []): void => { for (const c of letters) result.push([c, c]); };
  for (const [low, high] of ranges) {
    if (high - low < cases.size) for (let c = low; c <= high; c++) add(cases.get(c));
    else for (const [c, same] of cases) if (low <= c && c <= high) add(same);
  }
  return merged(result);
}

const WORD_RANGES: readonly Range[] = [[48, 57], [65, 90], [95, 95], [97, 122]];

/** What an assertion asks of the character beside it, or `edge` where there is none. */
type Neighbour = 'edge' | 'lineFeed' | 'word' | 'other';
const neighbour = (c: number | undefined): Neighbour =>
  c === undefined ? 'edge' : c === LINE_FEED ? 'lineFeed' : holds(WORD_RANGES, c) ? 'word' : 'other';

function isTrue(assertion: Assertion, before: Neighbour, after: Neighbour): boolean {
  switch (assertion) {
    case 'start': return before === 'edge';
    case 'end': return after === 'edge';
    case 'lineStart': return before === 'edge' || before === 'lineFeed';
    case 'lineEnd': return after === 'edge' || after === 'lineFeed';
    case 'boundary': return (before === 'word') !== (after === 'word');
    case 'notBoundary': return (before === 'word') === (after === 'word');
  }
}

const takes = (step: Take, c: number): boolean => holds(step.ranges, c) !== step.negated;

/** Every step a test could be at between two characters, and where each kind of character leads from there. */
type State = { readonly steps: readonly number[]; readonly before: Neighbour; readonly next: (State | undefined)[] };
const MATCHED: State = { steps: [], before: 'edge', next: [] };

class Matcher {
  /** The lowest character of each kind: the pattern tells no two characters of one kind apart. */
  private readonly lowest: readonly number[];
  private readonly ascii: Uint16Array;
  private readonly states = new Map<string, State>();
  private kept = 0;

  constructor(private readonly steps: readonly Step[], edges: Set<number>) {
    this.lowest = [...edges].sort((a, b) => a - b);
    this.ascii = Uint16Array.from({ length: 128 }, (_, c) => this.kindOf(c));
  }

  matches(input: string): boolean {
    let state = this.stateOf([0], 'edge');
    for (let i = 0; i < input.length; i++) {
      let c = input.charCodeAt(i);
      if (c >= 0xd800 && (c = input.codePointAt(i)!) > 0xffff) i++;
      const kind = c < 128 ? this.ascii[c]! : this.kindOf(c);
      state = state.next[kind] ?? this.advance(state, kind);
      if (state === MATCHED) return true;
    }
    const end = this.lowest.length;
    return (state.next[end] ?? this.advance(state, end)) === MATCHED;
  }

  private kindOf(c: number): number {
    let low = 0;
    let high = this.lowest.length;
    while (high - low > 1) {
      const middle = (low + high) >> 1;
      if (this.lowest[middle]! <= c) low = middle;
      else high = middle;
    }
    return low;
  }

  private stateOf(steps: readonly number[], before: Neighbour): State {
    const key = `${before}${steps.join()}`;
    let state = this.states.get(key);
    if (!state) {
      state = { steps, before, next: new Array(this.lowest.length + 1).fill(undefined) };
      this.states.set(key, state);
      this.kept += steps.length + state.next.length;
    }
    return state;
  }

  private advance(state: State, kind: number): State {
    const c = this.lowest[kind];
    const after = neighbour(c);
    const reached = this.reach(state, after);
    if (reached === undefined) return (state.next[kind] = MATCHED);
    const following = c === undefined ? [] : reached.filter((i) => takes(this.steps[i] as Take, c)).map((i) => i + 1);
    const steps = [0, ...following.sort((a, b) => a - b)];
    if (this.kept <= MAX_KEPT) return (state.next[kind] = this.stateOf(steps, after));
    this.states.clear();
    this.kept = 0;
    return this.stateOf(steps, after);
  }

  /** Each step that takes a character and is reached from a state, or undefined where the pattern's end is. */
  private reach({ steps, before }: State, after: Neighbour): number[] | undefined {
    const reached: number[] = [];
    const seen = new Uint8Array(this.steps.length + 1);
    const pending = [...steps];
    while (pending.length > 0) {
      const i = pending.pop()!;
      if (seen[i]) continue;
      seen[i] = 1;
      if (i === this.steps.length) return undefined;
      const step = this.steps[i]!;
      switch (step.kind) {
        case 'take': reached.push(i); break;
        case 'skip': pending.push(i + step.distance); break;
        case 'orSkip': pending.push(i + step.distance, i + 1); break;
        case 'assert': if (isTrue(step.assertion, before, after)) pending.push(i + 1);
      }
    }
    return reached;
  }
}

function isWhole({ take, least, most = Infinity }: Whole, input: string): boolean {
  let count = 0;
  for (let i = 0; i < input.length && count <= most; i++, count++) {
    const c = input.codePointAt(i)!;
    if (c > 0xffff) i++;
    if (!takes(take, c)) return false;
  }
  return least <= count && count <= most;
}

/** Compiles a pattern to its test, or calls `refuse` with what puts it outside the subset. */
export function compilePattern(pattern: string, refuse: (what: string) => never): (input: string) => boolean {
  const compiler = new Compiler(pattern, refuse);
  const compiled = compiler.compile();
  if ('take' in compiled) return (input) => isWhole(compiled, input);
  const matcher = new Matcher(compiled, compiler.edges);
  return (input) => matcher.matches(input);
}
