import { Random } from './random.mjs';

export const tx = (name) => `kanonak.org/transformations/${name}`;
const math = (name) => `kanonak.org/math/${name}`;
const ORDERING = 'example.org/order/above';
const SAME = 'example.org/host/Same';
const REFS = ['a', 'b', 'c', 'd'].map((name) => `example.org/order/${name}`);
const ODD_REFS = ['example.org/order@1.0.0/a', 'example.org/order', 'example.org//a', 'example.org/order/a/b', 'é.org/ü/\u{1f9ec}', 'example.org/order/é', 'example.org/order/e\u0301'];
const NUMBERS = [
  0, -0, 1, -1, 2, 3, 10, 0.5, -0.5, 1.5, 2.5, -2.5, 0.1, 0.2, 0.3, 1e-5, 1e-7, 123456789.125, 0.49999999999999994, 4503599627370497,
  9007199254740991, 1e19, 1e20, 1e21, 1e22, 123456789012345680000, 5e-324, 2.2250738585072014e-308, 1.7976931348623157e308, 1e200, -1e200, 3000000000,
];
const TEXTS = ['', 'a', 'ab', 'abc', 'Straße', 'é', 'e\u0301', '\u{1f9ec}', '\u{1f9ec}\u{1f9ec}', '\ufffd', '0', '1', 'a\nb', 'example.org/order/a'];
const PATTERNS = ['^[a-z]+$', 'a', '^$', '(?i)STR', '^\\d{1,3}$', '.', '\u{1f9ec}', '(?=a)', 'a**', '[a'];
const NAMESPACES = ['6ba7b810-9dad-11d1-80b4-00c04fd430c8', '6BA7B810-9DAD-11D1-80B4-00C04FD430C8', '6ba7b8109dad11d180b400c04fd430c8', '6ba7b810-9dad-11d1-80b4-00c04fd430cg', ''];
const DECIMALS = ['1.0', '-0', '+5', '.5', '5.', '007', '0.49729603715008125', '1e5', '1E400', '1e-400', '', ' 1', '1 ', '0x10', '1_000', 'INF', 'Infinity', 'NaN', 'nan', '1d', '1e', '.', '.e5', '1.e5', '1e+5', '1e5.5', '+-1', '\t1\r\n', '\f1', '1\u0000', '1,5', 'abc', '--1', '\u0661', '\u00a01'];

/** A binding the host makes: each name always holds the same kind, so a tree can ask for the kind it needs. */
const BOUND = { n: 'number', s: 'string', r: 'ref', ns: 'numbers', ss: 'strings', rs: 'refs', mixed: 'mixed', none: 'none' };

/** Random expression trees, most of whose operands are of the kind their operator needs. A term is written by `encode`. */
export class Expressions {
  constructor(seed) {
    this.random = new Random(seed);
  }

  number() {
    const r = this.random;
    return r.pick([
      () => r.pick(NUMBERS), () => r.pick(NUMBERS), () => r.int(-5, 5), () => r.int(-1000, 1000) / r.pick([2, 4, 10, 100]), () => r.next(),
      () => (r.next() - 0.5) * 10 ** r.int(-30, 30),
    ])();
  }

  decimalText() {
    const r = this.random;
    return r.chance(0.3) ? r.pick(DECIMALS) : String(this.number());
  }

  text() {
    return this.random.many(1, 2, () => this.random.pick(TEXTS)).join('');
  }

  temporal() {
    const r = this.random;
    const digits = (n, width) => String(n).padStart(width, '0');
    const year = r.pick([() => digits(r.int(1, 9999), 4), () => r.pick(['0000', '-0001', '-0004', '1970', '2000', '1900', '10000', '275760', '-283457', '02000', '99', '285428681', '10522000000'])])();
    const date = `${year}-${digits(r.pick([1, 2, 2, 12, r.int(0, 13)]), 2)}-${digits(r.pick([1, 28, 29, 30, 31, r.int(0, 32)]), 2)}`;
    const zone = r.pick(['', '', 'Z', '+00:00', '-00:00', '+14:00', '-14:00', '+14:01', '+05:30', 'z', '+24:00']);
    const time = r.pick(['00:00:00', '24:00:00', '24:00:01', '23:59:59', '23:59:60', '12:30:15.5', '12:30:15.9999', '12:30:15.0004', '12:30', '12:30:15.', '01:02:03.123456789012345678901']);
    return r.pick([() => `${date}${zone}`, () => `${date}T${time}${zone}`, () => `${date}T${time}${zone}`, () => ` ${date}${zone}`])();
  }

  ref() {
    return this.random.chance(0.1) ? this.random.pick(ODD_REFS) : this.random.pick(REFS);
  }

  value(kind) {
    const r = this.random;
    const item = { numbers: 'number', strings: 'string', refs: 'ref' }[kind];
    if (item !== undefined) return r.many(0, 4, () => this.value(item));
    return {
      number: () => this.number(),
      string: () => this.text(),
      ref: () => ({ ref: this.ref() }),
      mixed: () => r.many(0, 4, () => this.value(r.pick(['number', 'string', 'ref', 'numbers']))),
      none: () => [],
    }[kind]();
  }

  bound(kind, scope) {
    const names = Object.keys(scope).filter((name) => scope[name] === kind);
    return names.length === 0 ? undefined : node(tx('VarRef'), { varName: this.random.pick(names) });
  }

  /** A literal or a variable of the kind, or a mistake: another kind, a name nothing binds, or no node where one is needed. */
  leaf(kind, scope) {
    const r = this.random;
    const variable = r.chance(0.5) ? this.bound(kind, scope) : undefined;
    if (variable !== undefined) return variable;
    if (kind === 'boolean') return node(tx('BooleanLiteral'), { booleanLiteral: r.chance(0.05) ? r.pick(['TRUE', '', 'yes', 1, 0]) : r.pick([true, false, 'true', 'false', '1', '0']) });
    if (kind === 'number') {
      return r.pick([
        () => node(tx('IntegerLiteral'), { integerLiteral: r.chance(0.05) ? r.pick(DECIMALS) : r.pick([r.int(-10, 10), r.int(0, 4), String(r.int(-1000, 1000))]) }),
        () => node(tx('DecimalLiteral'), { decimalLiteral: this.number() }),
        () => node(tx('DecimalLiteral'), { decimalLiteral: r.chance(0.02) ? r.pick([undefined, true, [1]]) : this.decimalText() }),
      ])();
    }
    if (kind === 'string') return node(tx('StringLiteral'), { stringLiteral: this.text() });
    if (kind === 'ref') return node(tx('UriLiteral'), { refTo: this.ref() });
    return this.bound(kind, BOUND);
  }

  /** Infinity, -Infinity or NaN, which only arithmetic past a double's range gives. */
  beyondDouble() {
    const r = this.random;
    const number = (value) => node(tx('DecimalLiteral'), { decimalLiteral: value });
    const infinite = () => node(tx('Multiply'), { arithLeft: number(1e200), arithRight: number(r.pick([1e200, -1e200])) });
    return r.chance(0.6) ? infinite() : node(tx('Subtract'), { arithLeft: infinite(), arithRight: infinite() });
  }

  tree(kind, depth, scope) {
    const r = this.random;
    if (r.chance(0.02)) return r.pick([() => this.leaf(r.pick(Object.values(BOUND)), scope), () => node(tx('VarRef'), { varName: 'unbound' }), () => undefined, () => 'text'])();
    if (depth === 0 || r.chance(0.15)) return this.leaf(kind, scope);
    if (kind === 'number' && r.chance(0.02)) return this.beyondDouble();
    if (r.chance(0.04)) return node(SAME, { of: this.tree(kind, depth - 1, scope) });
    const of = (k) => this.tree(k, depth - 1, scope);
    const numbers = () => node(r.pick([tx('Add'), tx('Subtract'), tx('Multiply'), tx('Divide'), math('Modulo'), math('Minimum'), math('Maximum')]), { arithLeft: of('number'), arithRight: of('number') });
    const list = () => r.pick(['numbers', 'strings', 'refs', 'mixed', 'none']);
    const any = () => r.pick(['number', 'string', 'ref', 'boolean', list()]);
    const itemAt = (items) => () => node(tx('ListItemAt'), { source: of(items), itemIndex: of('number') });
    const iterated = (items, item) => [
      () => this.iterator('Filter', items, item, 'predicate', 'boolean', depth, scope),
      () => { const from = r.pick(['number', 'string', 'ref']); return this.iterator('ListMap', { number: 'numbers', string: 'strings', ref: 'refs' }[from], from, 'mapBody', item, depth, scope); },
      () => this.iterator('ForEach', 'numbers', 'number', 'emit', r.pick([item, items]), depth, scope),
      () => node(tx('Reverse'), { source: of(items) }),
    ];
    const ways = {
      number: [
        numbers, numbers,
        () => node(r.pick([tx('Abs'), tx('Negate'), math('Sqrt'), math('Floor'), math('Ceil'), math('Round'), math('Sign')]), { value: of('number') }),
        () => node(math('Clip'), { clipValue: of('number'), clipLower: of('number'), clipUpper: of('number') }),
        () => node(tx(r.pick(['Sum', 'Min', 'Max', 'Average', 'Median'])), { source: of('numbers') }),
        () => node(tx('Count'), { source: of(any()) }),
        () => node(tx('EpochDays'), { temporalSource: node(tx('StringLiteral'), { stringLiteral: this.temporal() }) }),
        () => node(tx('EpochMilliseconds'), { temporalSource: node(tx('StringLiteral'), { stringLiteral: this.temporal() }) }),
        itemAt('numbers'),
      ],
      boolean: [
        () => node(tx('Equals'), { compareLeft: of(any()), compareRight: of(any()) }),
        () => { const k = r.pick(['number', 'string', 'ref']); return node(tx('Equals'), { compareLeft: of(k), compareRight: of(k) }); },
        () => { const k = r.pick(['number', 'number', 'number', any()]); return node(tx(r.pick(['GreaterThan', 'LessThan', 'GreaterThanOrEqual', 'LessThanOrEqual'])), { compareLeft: of(k), compareRight: of(k) }); },
        () => node(tx('StartsWith'), { compareLeft: of('string'), compareRight: of('string') }),
        () => node(tx(r.pick(['And', 'Or'])), { operands: r.chance(0.02) ? undefined : r.many(0, 3, () => of('boolean') ?? node(tx('VarRef'), { varName: 'unbound' })) }),
        () => node(tx('Not'), { operand: of('boolean') }),
        () => node(tx(r.pick(['IsAtLeast', 'Dominates'])), { compareLeft: of('ref'), compareRight: this.leaf('ref', scope), viaProperty: r.chance(0.05) ? 'example.org/order/none' : ORDERING }),
        () => node(tx('Contains'), { haystack: of(list()), needle: of(any()) }),
        () => node(tx('IsSet'), { checkExpr: of(any()) }),
        () => node(tx('Matches'), { matchSource: of('string'), pattern: r.pick(PATTERNS) }),
        () => node(tx(r.pick(['IsString', 'IsNumber', 'IsReference', 'IsList'])), { kindCheck: of(any()) }),
      ],
      string: [
        () => node(tx('Join'), { source: of(r.pick(['numbers', 'numbers', 'strings', 'refs', 'mixed'])), separator: r.pick([undefined, '', ', ', '\u{1f9ec}']) }),
        () => node(tx('Join'), { source: of('number') }),
        () => node(tx('NameBasedUuid'), {
          uuidNamespace: node(tx('StringLiteral'), { stringLiteral: r.pick(NAMESPACES.slice(0, r.pick([1, 1, 2, NAMESPACES.length]))) }), uuidName: of('string'),
          uuidFormat: r.pick([undefined, undefined, tx('canonical-uuid'), tx('hex-uuid'), 'other']),
        }),
        () => { const part = r.pick(['Publisher', 'Package', 'Name']); return node(tx(`Uri${part}`), { [`uri${part}Of`]: of(r.chance(0.9) ? 'ref' : any()) }); },
        itemAt('strings'),
      ],
      ref: [itemAt('refs')],
      numbers: iterated('numbers', 'number'),
      strings: iterated('strings', 'string'),
      refs: iterated('refs', 'ref'),
      mixed: iterated('mixed', 'number'),
      none: [() => this.leaf('none', scope)],
    };
    return r.pick(ways[kind])();
  }

  iterator(name, items, item, bodyField, body, depth, scope) {
    const r = this.random;
    const loopVar = r.pick(['it', 'other', 'n', 'é', 'e\u0301']);
    const source = this.tree(items, depth - 1, scope);
    return node(tx(name), { source, loopVar: r.chance(0.02) ? '' : loopVar, [bodyField]: this.tree(body, depth - 1, { ...scope, [loopVar]: item }) });
  }

  /** A function whose last digit is each language's own: a line of its own, compared by closeness. */
  inexact() {
    const r = this.random;
    const number = () => node(tx('DecimalLiteral'), { decimalLiteral: r.pick([() => r.int(-20, 20) / r.pick([1, 1, 2]), () => this.number(), () => r.next() * 10 ** r.int(-323, 308)])() });
    return r.chance(0.5)
      ? node(math('Power'), { arithLeft: number(), arithRight: number() })
      : node(math(r.pick(['Exp', 'Ln', 'Log10'])), { value: number() });
  }

  line() {
    const r = this.random;
    if (r.chance(0.1)) return ['near', '0', '0', ...encode(this.inexact())].join(' ');
    const kind = r.pick(['number', 'number', 'boolean', 'boolean', 'string', 'string', 'ref', 'numbers', 'strings', 'refs', 'mixed']);
    let tree;
    while (typeof tree !== 'object') tree = this.tree(kind, r.int(1, 4), BOUND);
    const used = Object.keys(BOUND).filter((name) => JSON.stringify(tree).includes(`"varName":"${name}"`));
    const bindings = used.flatMap((name) => [text(name), ...encode(this.value(BOUND[name]))]);
    const above = REFS.flatMap((from) => [text(from), ...counted(REFS.filter(() => r.chance(0.4)).map((to) => [text(to)]))]);
    const closures = JSON.stringify(tree).includes('viaProperty') ? ['1', text(ORDERING), String(REFS.length), ...above] : ['0'];
    return ['evaluate', String(used.length), ...bindings, ...closures, ...encode(tree)].join(' ');
  }
}

export const node = (type, fields) => ({ type, fields: Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)) });
export const text = (value) => 'x' + Buffer.from(value, 'utf8').toString('hex');
const counted = (items) => [String(items.length), ...items.flat()];

/** README.md's `{term}`. */
export function encode(term) {
  if (typeof term === 'string') return [text(term)];
  if (typeof term === 'boolean') return [term ? 't' : 'f'];
  if (typeof term === 'number') {
    const bits = Buffer.alloc(8);
    bits.writeDoubleBE(term);
    return ['d' + bits.toString('hex')];
  }
  if (Array.isArray(term)) return ['l', ...counted(term.map(encode))];
  if ('ref' in term) return ['r', text(term.ref)];
  return ['n', text(term.type), ...counted(Object.entries(term.fields).map(([field, value]) => [text(field), ...encode(value)]))];
}

export function generate(seed, count) {
  const expressions = new Expressions(seed);
  return Array.from({ length: count }, () => expressions.line());
}
