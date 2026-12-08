/**
 * `@kanonak-protocol/expression` — the Kanonak expression RUNTIME.
 *
 * A small, deterministic tree-walker that folds a `kanonak.org/transformations`
 * (`tx`) + `kanonak.org/math` expression tree to a value. Generated SDKs
 * reference it so a typed expression can be *run*, not just *represented*.
 *
 * Three layers, exactly as the six-language proof established:
 *
 *   1. DISPATCH — derived from the ontology. An operator's shape falls out of
 *      its `tx` superclass: UnaryNumericOp -> unary `value`; BinaryArithmetic /
 *      BinaryComparison -> binary; BooleanLogic -> n-ary `operands`;
 *      ListSourcedExpression / ListAggregate -> `source`; IteratingExpression
 *      -> `source` + `loopVar` + a body; plus the structural shapes the
 *      hierarchy can't imply (`Not`'s `operand`, `Clip`'s ternary, `Contains`'
 *      haystack/needle, `Matches`' matchSource/pattern). The tables below are
 *      that derivation, frozen.
 *
 *   2. PRIMITIVES — the authored, determinism-bearing artifact. Tables map
 *      each operator URI to its fold. Determinism traps live here and are
 *      matched in every language port (Round half-away-from-zero, floored
 *      Modulo, Sign(0)=0, comparisons as 1/0, RFC 8785-style number
 *      stringification in Join, the pinned Matches regex subset).
 *
 *   3. THE FOLD — `evaluate`, a fixed shape: operators recurse + apply a
 *      primitive; literals return their value; EVERYTHING ELSE (a typed
 *      VarRef, a domain `Step`/`Time`/`Smooth`, a host graph read, any future
 *      leaf) is handed to the caller's `resolve(node, ctx, evaluate)`. The
 *      runtime is a pure operator engine; binding, graph access, and
 *      domain-leaf semantics are the caller's business. A property read is
 *      just a caller leaf that returns a list — the kernel NEVER touches a
 *      graph.
 *
 * VALUE DOMAIN (expressionRuntimeVersion "2"): `number | string | ref | list`.
 *
 *   - Booleans and comparison results remain `1`/`0` numbers (the v1 rule).
 *   - A `ref` is a canonical versionless URI identity (`{ ref: string }`),
 *     compared by URI-key equality — the same identity rule the ordered
 *     comparisons and `tx.Equals` share.
 *   - A `list` is an ordered sequence of values.
 *   - There is NO null/undefined: ABSENCE IS THE EMPTY LIST. A caller leaf
 *     for a property with no values returns `[]`; `IsSet` distinguishes.
 *
 * ERROR CONTRACT (v2 extension of the v1 fail-loud discipline):
 *
 *   - COMPUTATIONS FAIL LOUD: an arithmetic/unary-numeric/boolean-logic
 *     operator whose operand is not a number, an aggregate over a non-numeric
 *     element, `Min`/`Max`/`Average`/`Median` on an empty list, a nested list in
 *     `Join`, a non-string `Matches` source, an out-of-subset `Matches`
 *     pattern, an `EpochMilliseconds`/`EpochDays` source that isn't a date-time
 *     or a date in its lexical form, a `UriPublisher`/`UriPackage`/`UriName`
 *     ref that isn't `publisher/package/name`, a part given to `concat` that
 *     is a URI segment with no value — all raise `ExpressionError`,
 *     never coerce.
 *   - `UriPublisher`, `UriPackage` and `UriName` of anything but a ref fold to
 *     absence, the empty list: the spec's "undefined" for a source with no URI.
 *   - PREDICATES FAIL CLOSED: `Equals` and the ordering comparisons on
 *     cross-kind or non-numeric operands, and `StartsWith` on any operand but
 *     a string, return `0`, never error (the SHACL
 *     and reference-engine rule: a non-comparable value is a falsified
 *     constraint, not a crash).
 *
 * v1 COMPATIBILITY: the value domain is a strict superset and no numeric
 * primitive changed — every v1 parity vector passes unchanged under v2. The
 * conformance harness runs the v1 vector file through this kernel as the
 * regression gate.
 *
 * LAMBDA BINDING (the one genuinely-new dispatch shape): the iterating
 * operators (`Filter`, `ListMap`, `ForEach`) bind their `loopVar` per element.
 * Within an iterating operator's body — and ONLY there — a `tx.VarRef` whose
 * `varName` names a lexically-enclosing `loopVar` is resolved by the kernel to
 * the bound element (innermost binder wins). Every other leaf, including a
 * `VarRef` naming anything else, still goes to the caller's `resolve`. This is
 * the scoped exception to "the kernel never privileges VarRef": VarRef is the
 * bound-variable mechanism of the kernel's own binders, nothing more. The
 * `evaluate` handed back to `resolve` carries the frames in force at the leaf,
 * so a caller subtree keeps the lexical scope it was written in — a caller's
 * `PropertyRead(it, …)` inside a Filter body sees the element bound to `it`
 * (runtime#25). Inside a body the kernel's binding wins over any caller
 * binding of the same name; outside it the caller's is untouched. The
 * remaining iterating family (WindowedMap, PairwiseMap, Scan, DistinctBy,
 * PartitionBy) is additive within v2 under this same reserved shape.
 *
 * `EXPRESSION_RUNTIME_VERSION` freezes the determinism contract; a change to
 * any primitive, value rule, or dispatch entry requires a NEW version, never
 * an edit in place. Adding an operator, or widening the Matches subset (an
 * error becoming a defined result), is additive WITHIN a version.
 */

/** The frozen expression-runtime version (determinism contract). Not hashed. */
export const EXPRESSION_RUNTIME_VERSION = '2';

const TX = 'kanonak.org/transformations';
const MATH = 'kanonak.org/math';

/**
 * A reference value — a member's canonical versionless URI identity
 * (`publisher/package/name`). Distinct from a string so `Equals` can hold the
 * cross-kind-is-false rule: a URI is never equal to the string spelling of it.
 */
export interface RefValue {
  ref: string;
}

/**
 * The v2 value domain. Booleans are `1`/`0` numbers; absence is the empty
 * list; there is no null.
 */
export type Value = number | string | RefValue | Value[];

/** Discriminate a `RefValue` from the other object shape (arrays). */
export function isRef(v: Value): v is RefValue {
  return typeof v === 'object' && !Array.isArray(v);
}

/** A node in the expression tree. `type` is the operator/literal/leaf canonical
 * URI (versionless: `publisher/package/name`); operand keys are the frozen `tx`
 * operand property local names. Unknown fields are ignored by the kernel and are
 * available to `resolve` for domain leaves. */
export interface ExprNode {
  type: string;
  [operandOrValue: string]: unknown;
}

/** Resolve any node the kernel does not recognise as an operator or literal — a
 * binding (`tx.VarRef`, a domain's typed `refersTo` VarRef), a host graph read
 * (a property-read leaf returning a list), or a domain leaf (`Step`, `Time`,
 * `Smooth`…) — to a value. `ctx` is opaque caller state (the binding env, a
 * graph handle, a sim clock, integration state). `evaluate` is handed back so a
 * domain leaf containing sub-expressions can recurse into the kernel; it
 * carries the lambda frames in force at the leaf. */
export type Resolve<C> = (node: ExprNode, ctx: C, evaluate: (n: ExprNode, ctx: C) => Value) => Value;

/**
 * The transitive closures ordered comparisons consult, keyed by the ordering
 * property's canonical URI, then by member: `closures[property][from]` is the
 * set of members `from` reaches. Flat, already-closed data — typically the
 * SDK reasoner's `prp-trp` saturation emitted at code-generation time. The
 * kernel does set membership only; it NEVER computes a closure, resolves a
 * package, or reasons. Supplying the closure is the caller's business, the
 * same division that keeps variable binding out of the kernel.
 */
export type ClosureTable = Record<string, Record<string, readonly string[]>>;

/** Resolve an identity leaf inside an ordered comparison — any operand node
 * that is not a `tx.UriLiteral` — to a member's canonical versionless URI
 * (`publisher/package/name`). The identity-domain mirror of {@link Resolve}:
 * the kernel owns the constant leaf, the caller owns bindings. */
export type ResolveRef<C> = (node: ExprNode, ctx: C) => string;

/** Optional evaluation context for the ordered comparisons (`IsAtLeast`,
 * `Dominates`). Absent (or missing a needed entry), an ordered comparison
 * fails loudly — never a silent false from a missing table. */
export interface EvalOptions<C> {
  closures?: ClosureTable;
  resolveRef?: ResolveRef<C>;
}

export class ExpressionError extends Error {}

/** Operand shape per operator, derived from the `tx` superclass hierarchy. */
type Arity =
  | { kind: 'unary'; operand: string }
  | { kind: 'binary'; left: string; right: string }
  | { kind: 'nary'; operands: string }
  | { kind: 'ternary'; a: string; b: string; c: string };

const UN = (operand: string): Arity => ({ kind: 'unary', operand });
const BIN = (left: string, right: string): Arity => ({ kind: 'binary', left, right });

// UnaryNumericOp + Not -> `value` / `operand`; BinaryArithmetic -> arithLeft/Right;
// BinaryComparison -> compareLeft/Right; BooleanLogic -> operands list; Clip ternary.
const ARITH = BIN('arithLeft', 'arithRight');
const COMPARE = BIN('compareLeft', 'compareRight');
const VALUE = UN('value');

const OPERATOR_ARITY: Record<string, Arity> = {
  [`${TX}/Add`]: ARITH,
  [`${TX}/Subtract`]: ARITH,
  [`${TX}/Multiply`]: ARITH,
  [`${TX}/Divide`]: ARITH,
  [`${MATH}/Power`]: ARITH,
  [`${MATH}/Modulo`]: ARITH,
  [`${MATH}/Minimum`]: ARITH,
  [`${MATH}/Maximum`]: ARITH,

  [`${TX}/Abs`]: VALUE,
  [`${TX}/Negate`]: VALUE,
  [`${MATH}/Exp`]: VALUE,
  [`${MATH}/Ln`]: VALUE,
  [`${MATH}/Log10`]: VALUE,
  [`${MATH}/Sqrt`]: VALUE,
  [`${MATH}/Floor`]: VALUE,
  [`${MATH}/Ceil`]: VALUE,
  [`${MATH}/Round`]: VALUE,
  [`${MATH}/Sign`]: VALUE,

  [`${TX}/Equals`]: COMPARE,
  [`${TX}/GreaterThan`]: COMPARE,
  [`${TX}/LessThan`]: COMPARE,
  [`${TX}/GreaterThanOrEqual`]: COMPARE,
  [`${TX}/LessThanOrEqual`]: COMPARE,
  [`${TX}/StartsWith`]: COMPARE,

  [`${TX}/And`]: { kind: 'nary', operands: 'operands' },
  [`${TX}/Or`]: { kind: 'nary', operands: 'operands' },
  // `Not` is a direct Expression subclass with boolean (not numeric-unary)
  // semantics — handled explicitly in `evaluate`, not via the numeric tables.

  [`${MATH}/Clip`]: { kind: 'ternary', a: 'clipValue', b: 'clipLower', c: 'clipUpper' },
};

/**
 * ListSourcedExpression / ListAggregate operators: one `source` operand,
 * evaluated as a list. A scalar source promotes to a one-element list (the
 * reference-engine rule); an empty list is absence. Each entry names the fold.
 */
type ListFold = (list: Value[], node: ExprNode) => Value;

/** The operators the fold dispatches by name, beside its tables. */
const NOT = `${TX}/Not`;
const IS_AT_LEAST = `${TX}/IsAtLeast`;
const DOMINATES = `${TX}/Dominates`;
const CONTAINS = `${TX}/Contains`;
const IS_SET = `${TX}/IsSet`;
const LIST_ITEM_AT = `${TX}/ListItemAt`;
const MATCHES = `${TX}/Matches`;
const NAME_BASED_UUID = `${TX}/NameBasedUuid`;
const EPOCH_MILLISECONDS = `${TX}/EpochMilliseconds`;
const EPOCH_DAYS = `${TX}/EpochDays`;
const URI_PUBLISHER = `${TX}/UriPublisher`;
const URI_PACKAGE = `${TX}/UriPackage`;
const URI_NAME = `${TX}/UriName`;
const STARTS_WITH = `${TX}/StartsWith`;

/** The literal classes the kernel answers itself (see `literalValue`). */
const INTEGER_LITERAL = `${TX}/IntegerLiteral`;
const DECIMAL_LITERAL = `${TX}/DecimalLiteral`;
const BOOLEAN_LITERAL = `${TX}/BooleanLiteral`;
const STRING_LITERAL = `${TX}/StringLiteral`;
const URI_LITERAL = `${TX}/UriLiteral`;

/** IteratingExpression operators: `source` + `loopVar` + the body operand. */
const ITERATOR_BODY: Record<string, string> = {
  [`${TX}/ForEach`]: 'emit',
  [`${TX}/ListMap`]: 'mapBody',
  [`${TX}/Filter`]: 'predicate',
};

/** KindPredicate operators the kernel can answer over ITS value domain.
 * `IsBoolean` and `IsEmbedded` name kinds that exist only in a host object
 * model (booleans are 1/0 numbers here; embedded nodes never enter the
 * kernel), so they are NOT dispatch entries — they fall through to the
 * caller's `resolve`, where the host answers with full fidelity. */
const KIND_PREDICATES: Record<string, (v: Value) => boolean> = {
  [`${TX}/IsString`]: (v) => typeof v === 'string',
  [`${TX}/IsNumber`]: (v) => typeof v === 'number',
  [`${TX}/IsReference`]: (v) => typeof v === 'object' && !Array.isArray(v),
  [`${TX}/IsList`]: (v) => Array.isArray(v),
};

/** Floored modulo (the host `%` truncates toward zero): Modulo(-7,3) = 2. */
function flooredMod(a: number, b: number): number {
  if (b === 0) throw new ExpressionError('Modulo by zero');
  return a - b * Math.floor(a / b);
}

/** Round half away from zero: Round(-2.5) = -3, Round(2.5) = 3. */
function roundHalfAway(a: number): number {
  return a < 0 ? -Math.round(-a) : Math.round(a);
}

const truthy = (n: number): boolean => n !== 0;
const bool = (b: boolean): number => (b ? 1 : 0);

/** A BooleanLiteral's value, read as xsd:boolean reads it: the booleans, or the lexical forms true, false, 1 and 0.
 * Anything else is refused, since it was once read as false without a word (kanonak-protocol/runtime#103). */
function booleanLiteralValue(b: unknown): boolean {
  if (b === true || b === 'true' || b === '1') return true;
  if (b === false || b === 'false' || b === '0') return false;
  if (b === undefined) throw new ExpressionError('BooleanLiteral is missing booleanLiteral');
  throw new ExpressionError(
    `BooleanLiteral's booleanLiteral must be an xsd:boolean (true, false, "1" or "0"), got ${JSON.stringify(b)}`,
  );
}

function requireDomain(ok: boolean, msg: string): void {
  if (!ok) throw new ExpressionError(msg);
}

/** A computation operand must be a number — fail loud, never coerce. */
function requireNumber(v: Value, op: string): number {
  if (typeof v !== 'number') {
    throw new ExpressionError(`${op} requires a numeric operand, got ${kindOf(v)}`);
  }
  return v;
}

function kindOf(v: Value): string {
  if (typeof v === 'number') return 'number';
  if (typeof v === 'string') return 'string';
  return Array.isArray(v) ? 'list' : 'ref';
}

/** Unary/binary numeric primitives, keyed by operator URI. The authored,
 * determinism-bearing table — matched per language. */
const UNARY: Record<string, (x: number) => number> = {
  [`${TX}/Abs`]: (x) => Math.abs(x),
  [`${TX}/Negate`]: (x) => -x,
  [`${MATH}/Exp`]: (x) => Math.exp(x),
  [`${MATH}/Ln`]: (x) => (requireDomain(x > 0, 'Ln of a non-positive number'), Math.log(x)),
  [`${MATH}/Log10`]: (x) => (requireDomain(x > 0, 'Log10 of a non-positive number'), Math.log10(x)),
  [`${MATH}/Sqrt`]: (x) => (requireDomain(x >= 0, 'Sqrt of a negative number'), Math.sqrt(x)),
  [`${MATH}/Floor`]: (x) => Math.floor(x),
  [`${MATH}/Ceil`]: (x) => Math.ceil(x),
  [`${MATH}/Round`]: roundHalfAway,
  [`${MATH}/Sign`]: (x) => Math.sign(x),
};

const BINARY_ARITH: Record<string, (a: number, b: number) => number> = {
  [`${TX}/Add`]: (a, b) => a + b,
  [`${TX}/Subtract`]: (a, b) => a - b,
  [`${TX}/Multiply`]: (a, b) => a * b,
  [`${TX}/Divide`]: (a, b) => (requireDomain(b !== 0, 'Divide by zero'), a / b),
  [`${MATH}/Power`]: (a, b) => Math.pow(a, b),
  [`${MATH}/Modulo`]: flooredMod,
  [`${MATH}/Minimum`]: (a, b) => Math.min(a, b),
  [`${MATH}/Maximum`]: (a, b) => Math.max(a, b),
};

/**
 * Ordering comparisons are PREDICATES: on non-numeric operands they fail
 * CLOSED (`0`), matching the reference engine and the SHACL rule that a
 * non-comparable value falsifies a constraint. (Contrast the arithmetic
 * table above, which fails loud.)
 */
const BINARY_ORDER: Record<string, (a: number, b: number) => number> = {
  [`${TX}/GreaterThan`]: (a, b) => bool(a > b),
  [`${TX}/LessThan`]: (a, b) => bool(a < b),
  [`${TX}/GreaterThanOrEqual`]: (a, b) => bool(a >= b),
  [`${TX}/LessThanOrEqual`]: (a, b) => bool(a <= b),
};

/**
 * Polymorphic value equality — the full `tx.Equals` ontology contract
 * (v1 implemented its numeric half):
 *
 *   - number/number, string/string: value equality.
 *   - ref/ref: canonical versionless URI-key equality — identity-by-name,
 *     the same rule as the ordered comparisons.
 *   - lists: never equal (a list is a container, not a comparable value).
 *   - any cross-kind pair: false. Never errors.
 */
function valuesEqual(a: Value, b: Value): boolean {
  if (typeof a === 'number' && typeof b === 'number') return a === b;
  if (typeof a === 'string' && typeof b === 'string') return a === b;
  if (typeof a === 'object' && typeof b === 'object' && !Array.isArray(a) && !Array.isArray(b)) {
    return a.ref === b.ref;
  }
  return false;
}

/** Value of a literal node, or `undefined` if it is not a literal. In v2 the
 * string and URI literals are kernel-known: `StringLiteral` yields its string,
 * `UriLiteral` yields a ref value (its `refTo` IS its identity, the way an
 * IntegerLiteral's number is its value). */
function literalValue(node: ExprNode): Value | undefined {
  switch (node.type) {
    case INTEGER_LITERAL: return Number(node.integerLiteral);
    case DECIMAL_LITERAL: return Number(node.decimalLiteral);
    case BOOLEAN_LITERAL: return bool(booleanLiteralValue(node.booleanLiteral));
    case STRING_LITERAL: {
      const s = node.stringLiteral;
      if (typeof s !== 'string') throw new ExpressionError('StringLiteral is missing stringLiteral');
      return s;
    }
    case URI_LITERAL: {
      const ref = node.refTo;
      if (typeof ref !== 'string' || ref.length === 0) {
        throw new ExpressionError('UriLiteral is missing refTo');
      }
      return { ref };
    }
    default: return undefined;
  }
}

/**
 * Stringify one Join element. Numbers follow the ECMAScript number-to-string
 * rule — the same serialization RFC 8785 (JCS) pins and the canonical layer
 * already implements in every port, so Join output is deterministic across
 * languages. Refs stringify to their LOCAL name (the reference-engine rule for
 * display joins). A nested list is a computation type error — loud.
 */
function joinElement(v: Value): string {
  if (typeof v === 'string') return v;
  if (typeof v === 'number') return String(v);
  if (Array.isArray(v)) throw new ExpressionError('Join cannot stringify a nested list');
  return v.ref.slice(v.ref.lastIndexOf('/') + 1);
}

/** `IsSet`: absence is the empty list; the empty string is also unset (the
 * reference-engine rule). Everything else — including `0` — is set. */
function isSet(v: Value): boolean {
  if (typeof v === 'string') return v.length > 0;
  if (Array.isArray(v)) return v.length > 0;
  return true;
}

/** The `source`-operand fold table for the non-iterating list family. */
const LIST_FOLDS: Record<string, ListFold> = {
  [`${TX}/Count`]: (list) => list.length,
  [`${TX}/Sum`]: (list) => {
    let total = 0;
    for (const el of list) total += requireNumber(el, 'Sum');
    return total;
  },
  [`${TX}/Min`]: (list) => {
    if (list.length === 0) throw new ExpressionError('Min on an empty list is undefined; guard with IsSet');
    let best = requireNumber(list[0], 'Min');
    for (let i = 1; i < list.length; i++) {
      const n = requireNumber(list[i], 'Min');
      if (n < best) best = n;
    }
    return best;
  },
  [`${TX}/Max`]: (list) => {
    if (list.length === 0) throw new ExpressionError('Max on an empty list is undefined; guard with IsSet');
    let best = requireNumber(list[0], 'Max');
    for (let i = 1; i < list.length; i++) {
      const n = requireNumber(list[i], 'Max');
      if (n > best) best = n;
    }
    return best;
  },
  [`${TX}/Average`]: (list) => {
    if (list.length === 0) throw new ExpressionError('Average on an empty list is undefined; guard with IsSet');
    let total = 0;
    for (const el of list) total += requireNumber(el, 'Average');
    return total / list.length;
  },
  [`${TX}/Median`]: (list) => {
    if (list.length === 0) throw new ExpressionError('Median on an empty list is undefined; guard with IsSet');
    const sorted = list.map((el) => requireNumber(el, 'Median')).sort((a, b) => a - b);
    const middle = Math.floor(sorted.length / 2);
    return sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
  },
  [`${TX}/Join`]: (list, node) => {
    const sep = typeof node.separator === 'string' ? node.separator : '';
    return list.map(joinElement).join(sep);
  },
  [`${TX}/Reverse`]: (list) => [...list].reverse(),
};

// ---------------------------------------------------------------------------
// Matches — the pinned RE2-compatible XSD-regex subset.
// ---------------------------------------------------------------------------

/**
 * Validate a `Matches` pattern against the pinned subset — the intersection of
 * RE2 and the host regex engines, chosen so every port compiles the same
 * pattern to the same language. RE2 is both the restrictive common denominator
 * and ReDoS-safe (no catastrophic backtracking), which is a REQUIREMENT for a
 * predicate that may gate on adversarial input. Out-of-subset constructs are a
 * LOUD error, the same discipline as Round/Modulo; WIDENING the subset later
 * (an error becoming a defined result) is additive within v2.
 *
 * COUNTING UNIT — pinned: `.` and quantifiers count Unicode CODE POINTS, in
 * every port. An astral-plane character (a surrogate pair in UTF-16 hosts)
 * is ONE `.`, and `.{3}` matches exactly three code points — matching RE2's
 * rune model and Python's, and what SHACL/SPARQL string length means. The
 * UTF-16 engines must opt in (this port compiles with the `u` flag; Java
 * and C# ports normalize equivalently) — without the pin, `.{m,n}` counts
 * different units across exactly these seven targets, and the length
 * lowering (`(?s)^.{m,}$`) would judge astral input differently per
 * language. The astral vectors gate this: a port that counts code units
 * fails conformance, not the tenant.
 *
 * Allowed: literals; `.`; anchors `^` `$`; alternation `|`; groups `(...)`,
 * `(?:...)`; a WHOLE-PATTERN flag prefix over `i`/`m`/`s` (`(?i)` at position
 * 0 only, each flag at most once — each port translates it to its host flag
 * mechanism); quantifiers
 * `*` `+` `?` `{m}` `{m,}` `{m,n}`; character classes with ranges and
 * negation; escapes `\d \D \w \W \s \S \b \B \n \r \t \f \v \xHH`, escaped
 * syntax punctuation (`\.` `\*` `\+` `\?` `\(` `\)` `\[` `\]` `\{` `\}`
 * `\|` `\^` `\$` `\\` `\/`), and `\-` inside character classes.
 *
 * Rejected (divergent or unsafe across engines): lookahead/lookbehind, named
 * groups, backreferences (`\1`…, `\k`), MID-pattern flag groups (`(?i:…)` —
 * not portable to the JS and Python engines), a REPEATED flag in the prefix
 * (`(?ii)` — the JS engine rejects it while the Go, Python and Rust engines
 * accept it), `\p{…}`/`\P{…}` unicode
 * property classes, POSIX classes (`[[:alpha:]]`), class intersection
 * (`&&`), atomic groups, conditionals, comments, octal/`\u`/`\x{…}` escapes,
 * escaped space (`\ `), `\-` outside a class, and a bare unescaped `{` that
 * is not a quantifier (literal braces must be escaped — engines disagree on
 * the lenient reading, so the subset requires the explicit form).
 */
export function validateMatchesPattern(pattern: string): void {
  parseMatchesPattern(pattern);
}

/**
 * THE definition of a valid `Matches` pattern: the single place that decides
 * what the pinned subset accepts AND how a whole pattern decomposes into its
 * flag prefix and body. {@link validateMatchesPattern} and `matchesPattern`
 * both route through this, so a pattern the runtime evaluates is exactly a
 * pattern the exported checker accepts — the two cannot drift apart, and a
 * caller can pre-flight an authored pattern without reimplementing any part
 * of the dialect.
 *
 * Every diagnostic quotes the WHOLE pattern the caller passed, never the
 * flag-stripped body — an author must not be told about a pattern they did
 * not write.
 */
function parseMatchesPattern(pattern: string): { flags: string; body: string } {
  const fail = (what: string): never => {
    throw new ExpressionError(`Matches pattern is outside the pinned regex subset (${what}): ${pattern}`);
  };

  // Whole-pattern flag prefix - position 0 only, over i/m/s, EACH AT MOST
  // ONCE. The repeat rule is the subset's, not the host engine's: the JS
  // engine rejects (?ii) at compile time while the Go, Python and Rust
  // engines accept it, so the subset decides rather than the host.
  let flags = '';
  let body = pattern;
  const prefix = /^\(\?([ims]+)\)/.exec(pattern);
  if (prefix) {
    flags = prefix[1]!;
    if (new Set(flags).size !== flags.length) fail(`repeated flag in prefix (?${flags})`);
    body = pattern.slice(prefix[0].length);
  }

  // The u-legal intersection: character-class escapes, control escapes,
  // \xHH, and escaped SYNTAX punctuation. `\-` is legal only INSIDE a class;
  // `\ ` (escaped space) is not legal at all — both are Annex-B leniencies
  // the code-point mode (and other engines) reject.
  const ALLOWED_ESCAPES = new Set([
    'd', 'D', 'w', 'W', 's', 'S', 'b', 'B', 'n', 'r', 't', 'f', 'v',
    '.', '*', '+', '?', '(', ')', '[', ']', '{', '}', '|', '^', '$', '\\', '/',
  ]);
  let inClass = false;
  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    if (c === '\\') {
      const e = body[i + 1];
      if (e === undefined) fail('trailing backslash');
      if (e === 'x') {
        // \xHH only — \x{…} (RE2 long form) is not portable to the JS engine.
        const hex = body.slice(i + 2, i + 4);
        if (!/^[0-9a-fA-F]{2}$/.test(hex)) fail('\\x escape must be \\xHH');
        if (body[i + 2] === '{') fail('\\x{…} escape');
        i += 3;
        continue;
      }
      if (e >= '0' && e <= '9') fail(`backreference or octal escape \\${e}`);
      if (e === 'p' || e === 'P') fail(`unicode property class \\${e}{…}`);
      if (e === 'k') fail('named backreference \\k');
      if (e === 'u') fail('\\u escape');
      if (e === '-') {
        if (!inClass) fail('\\- outside a character class');
        i++;
        continue;
      }
      if ((e === 'b' || e === 'B') && inClass) {
        // In-class \b is backspace in JS but an error in RE2-family engines —
        // reject the divergent reading; word boundaries are outside-class only.
        fail(`\\${e} inside a character class`);
      }
      if ((e === 'D' || e === 'W' || e === 'S') && inClass) {
        // A negated shorthand inside a class is inexpressible as a textual
        // fragment under the pinned ASCII expansion — reject rather than
        // inherit each engine's own reading.
        fail(`\\${e} inside a character class`);
      }
      if (!ALLOWED_ESCAPES.has(e!)) fail(`escape \\${e}`);
      i++;
      continue;
    }
    if (inClass) {
      if (c === ']') { inClass = false; continue; }
      if (c === '&' && body[i + 1] === '&') fail('character-class intersection &&');
      if (c === '[' && body[i + 1] === ':') fail('POSIX class [[:…:]]');
      continue;
    }
    if (c === '[') { inClass = true; continue; }
    if (c === '(' && body[i + 1] === '?') {
      // Only (?: survives mid-pattern; the flag prefix (?ims) is legal at
      // position 0 ONLY, and was already split off above — so any (? the
      // scanner still sees is mid-pattern, including a SECOND prefix.
      if (body[i + 2] !== ':') fail(`group construct (?${body[i + 2] ?? ''}`);
      i += 2; // resume after '?:'
      continue;
    }
    if (c === '{') {
      // A bare `{` must start a valid quantifier — engines disagree on the
      // lenient literal reading, so the SCANNER enforces the rule uniformly
      // (a literal brace is written \{), not each host's compile behavior.
      if (!/^\{\d+(,\d*)?\}/.test(body.slice(i))) {
        fail("bare '{' that is not a quantifier (write \\{)");
      }
    }
  }
  if (inClass) fail('unterminated character class');
  return { flags, body };
}

/**
 * The pinned ASCII expansions of the shorthand classes — the dialect defines
 * `\d` `\w` `\s` BY these expansions, and every port applies them textually
 * before compiling, because the native shorthands diverge across exactly our
 * targets (Rust/Python `\d` matches Arabic-Indic digits; JS `\s` matches
 * NBSP; `\b` is Unicode in Rust/Python, ASCII in JS/RE2). Outside a class
 * the shorthand becomes a bracketed class; inside a class it splices as a
 * fragment. `\b`/`\B` stay as-written — ASCII word boundaries, native in
 * this engine (Rust: `(?-u:\b)`; Python: `re.ASCII`).
 */
const CLASS_EXPANSION_OUT: Record<string, string> = {
  d: '[0-9]', D: '[^0-9]',
  w: '[0-9A-Za-z_]', W: '[^0-9A-Za-z_]',
  s: '[ \\t\\n\\r\\f\\x0B]', S: '[^ \\t\\n\\r\\f\\x0B]',
};
const CLASS_EXPANSION_IN: Record<string, string> = {
  d: '0-9',
  w: '0-9A-Za-z_',
  s: ' \\t\\n\\r\\f\\x0B',
};

/** Apply the pinned ASCII expansions (subset-validated input, so every `\X`
 * is a known escape and class boundaries are well-formed). Also pins the
 * non-dotAll `.`: the dialect defines it as "any code point except \n" (the
 * RE2/Python/Go norm) — THIS engine natively excludes \r/U+2028/U+2029 as
 * well, so a non-dotAll `.` translates to `[^\n]`. Under `s`, every engine's
 * dotAll means "everything" and `.` passes through. */
function expandShorthandClasses(body: string, dotAll: boolean): string {
  let out = '';
  let inClass = false;
  for (let i = 0; i < body.length; i++) {
    const c = body[i]!;
    if (c === '\\') {
      const e = body[i + 1]!;
      const table = inClass ? CLASS_EXPANSION_IN : CLASS_EXPANSION_OUT;
      const expansion = table[e];
      if (expansion !== undefined) {
        out += expansion;
      } else {
        out += c + e;
      }
      i++;
      continue;
    }
    if (!inClass && c === '.' && !dotAll) {
      out += '[^\\n]';
      continue;
    }
    if (!inClass && c === '[') inClass = true;
    else if (inClass && c === ']') inClass = false;
    out += c;
  }
  return out;
}

/** Compile + test under fn:matches semantics: UNANCHORED (substring) — authors
 * write `^…$` for a whole-string match. The flag prefix splits off first
 * (translated to host RegExp flags), then the body is subset-validated, so
 * the host engine only ever sees portable constructs. Always compiled with
 * `u` — the pinned CODE-POINT counting unit (an astral character is one `.`;
 * `.{m,n}` counts code points, matching RE2/Python and SHACL string length).
 * `u` also rejects a bare literal `{`, turning an engine-divergent lenient
 * reading into the subset's loud error. */
function matchesPattern(input: string, pattern: string): boolean {
  return compileMatches(pattern)(input);
}

/**
 * Compile a `Matches` pattern once, for testing many inputs against it: the
 * returned test gives exactly what `matches(input, pattern)` gives. Compiling
 * refuses exactly what `matches` refuses, with the same `ExpressionError`, so a
 * pattern outside the pinned subset fails here, never later at a test. The
 * test holds no state between calls.
 */
export function compileMatches(pattern: string): (input: string) => boolean {
  const { flags, body } = parseMatchesPattern(pattern);
  let re: RegExp;
  try {
    re = new RegExp(expandShorthandClasses(body, flags.includes('s')), flags + 'u');
  } catch {
    throw new ExpressionError(`Matches pattern does not compile: ${pattern}`);
  }
  return (input) => re.test(input);
}

/**
 * Test `input` against `pattern` exactly as `tx.Matches` evaluates it: the
 * pinned RE2-compatible XSD-regex subset under fn:matches semantics —
 * UNANCHORED, counting code points, with a whole-pattern flag prefix. A
 * pattern outside the subset is an `ExpressionError`, never a silent false.
 *
 * For a host engine that evaluates `Matches` over its own value domain: it
 * calls this rather than re-implement the dialect, and pre-flights an authored
 * pattern with {@link validateMatchesPattern}, which applies the same rules.
 * A host testing one pattern many times compiles it once with
 * {@link compileMatches}.
 */
export function matches(input: string, pattern: string): boolean {
  return matchesPattern(input, pattern);
}

// ---------------------------------------------------------------------------
// StartsWith — a prefix test of one string by another (1.3.0).
// ---------------------------------------------------------------------------

/**
 * True when `input` begins with `prefix`, code point by code point, with no
 * case folding and no Unicode normalization, exactly as `tx.StartsWith`
 * evaluates two strings. A string holding a lone surrogate isn't well-formed
 * Unicode, and gives false, since the ports' strings can't all hold one.
 *
 * For a host engine that evaluates `StartsWith` over its own value domain: it
 * calls this rather than compare the strings itself.
 */
export function startsWith(input: string, prefix: string): boolean {
  // On well-formed strings a prefix of UTF-16 code units is a prefix of code points.
  return isWellFormedUnicode(input) && isWellFormedUnicode(prefix) && input.startsWith(prefix);
}

/** `StartsWith` over the value domain: a predicate, so any operand but a string fails closed. */
function startsWithValue(a: Value, b: Value): boolean {
  return typeof a === 'string' && typeof b === 'string' && startsWith(a, b);
}

// ---------------------------------------------------------------------------
// NameBasedUuid — the RFC 9562 version 5 UUID of a name under a namespace (1.2.0).
// ---------------------------------------------------------------------------

/** The text forms `tx.UuidFormat` names: `canonical-uuid` and `hex-uuid`. */
export type UuidFormat = 'canonical' | 'hex';

// A Map, never an object literal: a uuidFormat of `valueOf` or `__proto__` must miss, not read an inherited member.
const UUID_FORMATS: ReadonlyMap<string, UuidFormat> = new Map([
  [`${TX}/canonical-uuid`, 'canonical'],
  [`${TX}/hex-uuid`, 'hex'],
]);

const CANONICAL_UUID_TEXT = /^[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}$/;

/**
 * The RFC 9562 version 5 UUID of `name` under `namespace`: SHA-1 over the
 * namespace's 16 bytes and the name's UTF-8 bytes, with the version and variant
 * bits set (section 5.5), as lower-case text in `format`. The namespace is a
 * UUID in canonical text, in either case; anything else is an
 * `ExpressionError`, as is a name holding a lone surrogate, which has no UTF-8
 * form every port would agree on.
 *
 * For a host engine that evaluates `NameBasedUuid` over its own value domain:
 * it calls this rather than hash a name itself.
 */
export function nameBasedUuid(namespace: string, name: string, format: UuidFormat = 'canonical'): string {
  if (!CANONICAL_UUID_TEXT.test(namespace)) {
    throw new ExpressionError(`NameBasedUuid requires uuidNamespace to be a UUID in canonical text, got ${JSON.stringify(namespace)}`);
  }
  if (!isWellFormedUnicode(name)) {
    throw new ExpressionError('NameBasedUuid requires uuidName to be well-formed Unicode, and it holds a lone surrogate');
  }
  const namespaceHex = namespace.replace(/-/g, '');
  const nameBytes = new TextEncoder().encode(name);
  const input = new Uint8Array(16 + nameBytes.length);
  for (let i = 0; i < 16; i++) input[i] = parseInt(namespaceHex.slice(i * 2, i * 2 + 2), 16);
  input.set(nameBytes, 16);
  const uuid = sha1(input).subarray(0, 16);
  uuid[6] = (uuid[6]! & 0x0f) | 0x50;
  uuid[8] = (uuid[8]! & 0x3f) | 0x80;
  const hex = Array.from(uuid, b => b.toString(16).padStart(2, '0')).join('');
  if (format === 'hex') return hex;
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function isWellFormedUnicode(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const unit = s.charCodeAt(i);
    if (unit >= 0xdc00 && unit <= 0xdfff) return false;
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = s.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
      i++;
    }
  }
  return true;
}

// Its own SHA-1, since `evaluate` is synchronous with no dependencies, and Web Crypto's digest is asynchronous.
function sha1(message: Uint8Array): Uint8Array {
  const paddedLength = Math.ceil((message.length + 9) / 64) * 64;
  const block = new Uint8Array(paddedLength);
  block.set(message);
  block[message.length] = 0x80;
  const view = new DataView(block.buffer);
  const bits = message.length * 8;
  view.setUint32(paddedLength - 8, Math.floor(bits / 0x100000000));
  view.setUint32(paddedLength - 4, bits >>> 0);

  const h = [0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476, 0xc3d2e1f0];
  const w = new Uint32Array(80);
  for (let offset = 0; offset < paddedLength; offset += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(offset + i * 4);
    for (let i = 16; i < 80; i++) {
      const x = w[i - 3]! ^ w[i - 8]! ^ w[i - 14]! ^ w[i - 16]!;
      w[i] = (x << 1) | (x >>> 31);
    }
    let [a, b, c, d, e] = h as [number, number, number, number, number];
    for (let i = 0; i < 80; i++) {
      const [f, k] =
        i < 20 ? [(b & c) | (~b & d), 0x5a827999]
        : i < 40 ? [b ^ c ^ d, 0x6ed9eba1]
        : i < 60 ? [(b & c) | (b & d) | (c & d), 0x8f1bbcdc]
        : [b ^ c ^ d, 0xca62c1d6];
      const t = (((a << 5) | (a >>> 27)) + f + e + k + w[i]!) >>> 0;
      e = d;
      d = c;
      c = ((b << 30) | (b >>> 2)) >>> 0;
      b = a;
      a = t;
    }
    h[0] = (h[0]! + a) >>> 0;
    h[1] = (h[1]! + b) >>> 0;
    h[2] = (h[2]! + c) >>> 0;
    h[3] = (h[3]! + d) >>> 0;
    h[4] = (h[4]! + e) >>> 0;
  }
  const digest = new Uint8Array(20);
  const out = new DataView(digest.buffer);
  h.forEach((word, i) => out.setUint32(i * 4, word));
  return digest;
}

/** The form a `NameBasedUuid` node's `uuidFormat` names: canonical where it's absent. */
function uuidFormatOf(node: ExprNode): UuidFormat {
  const named = node.uuidFormat;
  if (named === undefined) return 'canonical';
  const format = typeof named === 'string' ? UUID_FORMATS.get(named) : undefined;
  if (format === undefined) {
    throw new ExpressionError(
      `NameBasedUuid uuidFormat must be ${TX}/canonical-uuid or ${TX}/hex-uuid, got ${JSON.stringify(named)}`,
    );
  }
  return format;
}

function foldNameBasedUuid(node: ExprNode, namespace: Value, name: Value): string {
  if (typeof namespace !== 'string') {
    throw new ExpressionError(`NameBasedUuid requires a string uuidNamespace, got ${kindOf(namespace)}`);
  }
  if (typeof name !== 'string') {
    throw new ExpressionError(`NameBasedUuid requires a string uuidName, got ${kindOf(name)}`);
  }
  return nameBasedUuid(namespace, name, uuidFormatOf(node));
}

// ---------------------------------------------------------------------------
// EpochMilliseconds and EpochDays — a date-time or a date read as a whole count
// since 1970-01-01, so the numeric comparisons order it (1.4.0).
// ---------------------------------------------------------------------------

// XSD 1.1 Part 2's own expressions for the lexical forms (3.3.7, 3.3.9), with the fields captured.
const XSD_DATE_TIME =
  /^(-?)([1-9][0-9]{3,}|0[0-9]{3})-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])T(?:([01][0-9]|2[0-3]):([0-5][0-9]):([0-5][0-9])(?:\.([0-9]+))?|24:00:00(?:\.0+)?)(Z|[+-](?:(?:0[0-9]|1[0-3]):[0-5][0-9]|14:00))?$/;
const XSD_DATE =
  /^(-?)([1-9][0-9]{3,}|0[0-9]{3})-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])(Z|[+-](?:(?:0[0-9]|1[0-3]):[0-5][0-9]|14:00))?$/;

/** The largest count every port's number holds exactly, with every whole value below it. */
const MAX_EXACT_COUNT = 2n ** 53n - 1n;
// A year of more digits names a count past MAX_EXACT_COUNT, so it's refused before any arithmetic, which keeps
// every port's 64-bit day count from overflowing.
const MAX_YEAR_DIGITS = 15;
const MILLISECONDS_PER_DAY = 86_400_000n;
// No instant within MAX_EXACT_COUNT milliseconds, at any zone, has a day count further from zero, so one that is is
// refused before it's multiplied: in 64 bits, 10522000000-01-01 would otherwise wrap to a count in range.
const MAX_MILLISECOND_DAYS = MAX_EXACT_COUNT / MILLISECONDS_PER_DAY + 1n;

/**
 * The instant an `xsd:dateTime` names, as the whole milliseconds since
 * 1970-01-01T00:00:00Z, exactly as `tx.EpochMilliseconds` evaluates one. It
 * must carry a time zone; a fraction of a second finer than a millisecond is
 * floored; `24:00:00` is the next day's first instant. Anything outside the
 * lexical form, a day its month lacks, or a count past 2^53 - 1 is an
 * `ExpressionError`.
 *
 * For a host engine that evaluates `EpochMilliseconds` over its own value
 * domain: it calls this rather than parse a date-time itself.
 */
export function epochMilliseconds(text: string): number {
  const op = 'EpochMilliseconds';
  const m = XSD_DATE_TIME.exec(text);
  if (m === null) {
    throw new ExpressionError(`${op} requires an xsd:dateTime in its lexical form, got ${JSON.stringify(text)}`);
  }
  const [, sign, yearDigits, month, day, hour, minute, second, fraction, zone] = m as unknown as (string | undefined)[];
  if (zone === undefined) {
    throw new ExpressionError(
      `${op} requires an xsd:dateTime with a time zone, since the instant of one without is indeterminate, got ${JSON.stringify(text)}`,
    );
  }
  const days = civilDays(op, text, sign!, yearDigits!, month!, day!);
  if (days > MAX_MILLISECOND_DAYS || days < -MAX_MILLISECOND_DAYS) throw countOutOfRange(op, text);
  const secondOfDay = hour === undefined ? 86_400 : Number(hour) * 3_600 + Number(minute) * 60 + Number(second);
  const millisecond = fraction === undefined ? 0 : Number(fraction.slice(0, 3).padEnd(3, '0'));
  const count = days * MILLISECONDS_PER_DAY + BigInt(secondOfDay * 1_000 + millisecond) - BigInt(zoneMinutes(zone) * 60_000);
  return exactCount(op, text, count);
}

/**
 * The calendar day an `xsd:date` names, as the whole days since 1970-01-01,
 * exactly as `tx.EpochDays` evaluates one. A time zone it carries is read and
 * ignored. Anything outside the lexical form, a day its month lacks, or a
 * count past 2^53 - 1 is an `ExpressionError`.
 *
 * For a host engine that evaluates `EpochDays` over its own value domain: it
 * calls this rather than parse a date itself.
 */
export function epochDays(text: string): number {
  const op = 'EpochDays';
  const m = XSD_DATE.exec(text);
  if (m === null) {
    throw new ExpressionError(`${op} requires an xsd:date in its lexical form, got ${JSON.stringify(text)}`);
  }
  const [, sign, yearDigits, month, day] = m as unknown as string[];
  return exactCount(op, text, civilDays(op, text, sign!, yearDigits!, month!, day!));
}

/** Days since 1970-01-01 of a proleptic Gregorian date, year 0 being 1 BCE, once its day is one its month has. */
function civilDays(op: string, text: string, sign: string, yearDigits: string, month: string, day: string): bigint {
  if (yearDigits.length > MAX_YEAR_DIGITS) throw countOutOfRange(op, text);
  const year = sign === '-' ? -BigInt(yearDigits) : BigInt(yearDigits);
  const m = Number(month);
  const d = Number(day);
  if (d > daysInMonth(year, m)) {
    throw new ExpressionError(`${op} requires a day its month has, got ${JSON.stringify(text)}`);
  }
  // Howard Hinnant's days_from_civil: a year counted from March, in 400-year eras of 146097 days.
  const y = m <= 2 ? year - 1n : year;
  const era = (y >= 0n ? y : y - 399n) / 400n;
  const yearOfEra = y - era * 400n;
  const dayOfYear = (153n * BigInt((m + 9) % 12) + 2n) / 5n + BigInt(d - 1);
  const dayOfEra = yearOfEra * 365n + yearOfEra / 4n - yearOfEra / 100n + dayOfYear;
  return era * 146_097n + dayOfEra - 719_468n;
}

function daysInMonth(year: bigint, month: number): number {
  if (month === 2) return year % 4n === 0n && (year % 100n !== 0n || year % 400n === 0n) ? 29 : 28;
  return month === 4 || month === 6 || month === 9 || month === 11 ? 30 : 31;
}

/** A time zone's offset from UTC in minutes: the local time is UTC plus it. */
function zoneMinutes(zone: string): number {
  if (zone === 'Z') return 0;
  const minutes = Number(zone.slice(1, 3)) * 60 + Number(zone.slice(4, 6));
  return zone[0] === '-' ? -minutes : minutes;
}

function exactCount(op: string, text: string, count: bigint): number {
  if (count > MAX_EXACT_COUNT || count < -MAX_EXACT_COUNT) throw countOutOfRange(op, text);
  return Number(count);
}

function countOutOfRange(op: string, text: string): ExpressionError {
  return new ExpressionError(
    `${op} counts ${JSON.stringify(text)} past 2^53 - 1 from 1970, beyond which a number no longer holds every whole value`,
  );
}

function foldEpochCount(type: string, source: Value): number {
  const op = type === EPOCH_MILLISECONDS ? 'EpochMilliseconds' : 'EpochDays';
  if (typeof source !== 'string') {
    throw new ExpressionError(`${op} requires a string temporalSource, got ${kindOf(source)}`);
  }
  return type === EPOCH_MILLISECONDS ? epochMilliseconds(source) : epochDays(source);
}

// ---------------------------------------------------------------------------
// UriPublisher, UriPackage and UriName — a reference's three segments (1.5.0).
// UriVersion is left to a host engine: a kernel ref is versionless, so it could
// only ever answer the empty string, and an expression using it would look
// checked and pass every value.
// ---------------------------------------------------------------------------

/** The segments of a ref, by the operator that reads each. */
const URI_SEGMENTS: ReadonlyMap<string, { op: string; index: 0 | 1 | 2 }> = new Map([
  [URI_PUBLISHER, { op: 'UriPublisher', index: 0 }],
  [URI_PACKAGE, { op: 'UriPackage', index: 1 }],
  [URI_NAME, { op: 'UriName', index: 2 }],
]);

/** The operand each reads its source from, as `transformations` names it. */
const URI_SEGMENT_OPERAND: ReadonlyMap<string, string> = new Map([
  [URI_PUBLISHER, 'uriPublisherOf'],
  [URI_PACKAGE, 'uriPackageOf'],
  [URI_NAME, 'uriNameOf'],
]);

/** A reference's three segments. */
export interface UriSegments {
  publisher: string;
  package: string;
  name: string;
}

/**
 * A reference's publisher, package and local name, exactly as
 * `tx.UriPublisher`, `tx.UriPackage` and `tx.UriName` read a ref: its
 * canonical versionless URI split at its two `/`. A URI that isn't
 * `publisher/package/name`, with three non-empty segments and no version on
 * its package, is an `ExpressionError`.
 *
 * For a host engine that evaluates the three over its own value domain: it
 * calls this rather than split a URI itself.
 */
export function uriSegments(uri: string): UriSegments {
  return segmentsOf('uriSegments', uri);
}

function segmentsOf(op: string, uri: string): UriSegments {
  const segments = uri.split('/');
  if (segments.length !== 3 || segments.some((s) => s.length === 0) || segments[1]!.includes('@')) {
    throw new ExpressionError(
      `${op} requires a reference of the form publisher/package/name, with no version, got ${JSON.stringify(uri)}`,
    );
  }
  return { publisher: segments[0]!, package: segments[1]!, name: segments[2]! };
}

function foldUriSegment(type: string, source: Value): Value {
  const { op, index } = URI_SEGMENTS.get(type)!;
  if (!isRef(source)) return [];
  const segments = segmentsOf(op, source.ref);
  return index === 0 ? segments.publisher : index === 1 ? segments.package : segments.name;
}

// ---------------------------------------------------------------------------
// Concat (1.6.0), for a host engine: the kernel leaves `Concat` to the host,
// whose binding evaluates each part and hands the values here.
// ---------------------------------------------------------------------------

/** One part of a `Concat`, as a host evaluated it: the part's node type, and its value. */
export interface ConcatPart {
  readonly type: string;
  readonly value: Value;
}

/**
 * `Concat`'s parts' values, in order, as one list. A list part adds its
 * elements, one level, and any other value adds itself. A URI segment of a
 * source that isn't a ref has no value, and a part with no value is an error;
 * every other empty list adds nothing, as a `When` with no `elseBuild` does by
 * design.
 */
export function concat(parts: readonly ConcatPart[]): Value[] {
  const out: Value[] = [];
  parts.forEach(({ type, value }, index) => {
    if (URI_SEGMENTS.has(type) && Array.isArray(value) && value.length === 0) {
      throw new ExpressionError(
        `Concat: part ${index} (${type}) has no value: its source isn't a reference. ` +
        'A part that may be absent must say so: wrap it in a When, or give it a Fallback.',
      );
    }
    if (Array.isArray(value)) out.push(...value);
    else out.push(value);
  });
  return out;
}

// ---------------------------------------------------------------------------
// Normalize (1.9.0), for a host engine: the kernel leaves `Normalize` to the
// host, whose binding evaluates its source and hands the text here.
// ---------------------------------------------------------------------------

/** The four kinds `tx.NormalizeKind` names, by their local names. */
export type NormalizeKind = 'trim-end' | 'to-upper' | 'to-lower' | 'first-char';

const NORMALIZE_KINDS: ReadonlySet<string> = new Set<NormalizeKind>(['trim-end', 'to-upper', 'to-lower', 'first-char']);

/**
 * The code points with Unicode's `White_Space` property, every one in the BMP.
 * Never a language's own trim: JavaScript's `\s` holds U+FEFF and not U+0085.
 */
const WHITE_SPACE: ReadonlySet<number> = new Set([
  0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x20, 0x85, 0xa0, 0x1680,
  0x2000, 0x2001, 0x2002, 0x2003, 0x2004, 0x2005, 0x2006, 0x2007, 0x2008, 0x2009, 0x200a,
  0x2028, 0x2029, 0x202f, 0x205f, 0x3000,
]);

/**
 * `Normalize`'s value for `text`, as every port gives it:
 * - `trim-end` strips trailing code points with Unicode's `White_Space` property;
 * - `to-upper` and `to-lower` are Unicode's full default case mappings, with no
 *   locale, `to-lower` with `Final_Sigma`, so `ß` uppercases to `SS` and a
 *   word-final `Σ` lowercases to `ς`;
 * - `first-char` is the first code point, or the empty text.
 *
 * Text holding a lone surrogate isn't well-formed Unicode and raises, as does a
 * kind that isn't one of the four. For a host engine that evaluates `Normalize`
 * over its own value domain: it calls this rather than a language's own string
 * functions, which each read a character, a case and whitespace their own way.
 */
export function normalize(text: string, kind: NormalizeKind): string {
  if (!NORMALIZE_KINDS.has(kind)) {
    throw new ExpressionError(`Normalize: unknown kind ${JSON.stringify(kind)}, which is one of trim-end, to-upper, to-lower or first-char`);
  }
  if (!isWellFormedUnicode(text)) {
    throw new ExpressionError('Normalize requires well-formed Unicode text, and it holds a lone surrogate');
  }
  switch (kind) {
    case 'trim-end': {
      // Every White_Space code point is in the BMP, so one code unit is one code point here.
      let end = text.length;
      while (end > 0 && WHITE_SPACE.has(text.charCodeAt(end - 1))) end--;
      return text.slice(0, end);
    }
    // JavaScript's own case mappings are Unicode's full defaults with no locale, `Final_Sigma` included.
    case 'to-upper': return text.toUpperCase();
    case 'to-lower': return text.toLowerCase();
    case 'first-char': return text.length === 0 ? '' : String.fromCodePoint(text.codePointAt(0)!);
  }
}

// ---------------------------------------------------------------------------
// Ordered comparisons (unchanged from v1).
// ---------------------------------------------------------------------------

/**
 * The identity an ordered comparison compares — a member's canonical
 * versionless URI. `tx.UriLiteral` is the kernel-known constant leaf (its
 * `refTo` IS the identity, the way a literal's value is its number); every
 * other node is the caller's, through `resolveRef` — the same division as the
 * numeric domain's literals-vs-`resolve`.
 */
function identityOf<C>(node: ExprNode, ctx: C, options: EvalOptions<C> | undefined): string {
  if (node.type === URI_LITERAL) {
    const ref = node.refTo;
    if (typeof ref !== 'string' || ref.length === 0) {
      throw new ExpressionError('UriLiteral is missing refTo');
    }
    return ref;
  }
  if (!options?.resolveRef) {
    throw new ExpressionError(`No resolveRef supplied for identity leaf '${node.type}'`);
  }
  return options.resolveRef(node, ctx);
}

/**
 * Fold an ordered comparison (`IsAtLeast` / `Dominates`) to `1`/`0`.
 *
 * The ordering is the supplied closure for the node's `viaProperty` —
 * membership in already-closed data, nothing more. Identity is canonical
 * versionless URI string equality, matching `tx.Equals`' identity rule.
 * `IsAtLeast` folds reflexivity into the operator (same member → 1) so a
 * strictly-ordered vocabulary need not declare itself reflexive; `Dominates`
 * is strict (same member → 0). Two members with no path yield 0 — the
 * fail-closed direction for a predicate — but a MISSING closure table is a
 * configuration failure and errors loudly.
 */
function foldOrdered<C>(
  node: ExprNode,
  ctx: C,
  options: EvalOptions<C> | undefined,
): { value: number; left: string; right: string } {
  const via = node.viaProperty;
  if (typeof via !== 'string' || via.length === 0) {
    throw new ExpressionError(`${node.type} is missing viaProperty`);
  }
  const left = identityOf(operand(node, 'compareLeft'), ctx, options);
  const right = identityOf(operand(node, 'compareRight'), ctx, options);
  const closure = options?.closures?.[via];
  if (!closure) {
    throw new ExpressionError(`No closure supplied for ordering property '${via}'`);
  }
  const value = left === right
    ? bool(node.type === IS_AT_LEAST)
    : bool((closure[left] ?? []).includes(right));
  return { value, left, right };
}

// ---------------------------------------------------------------------------
// The kernel's node classes.
// ---------------------------------------------------------------------------

/** Every node class the fold answers itself: its tables, the operators it
 * dispatches by name, and its literals. */
const KERNEL_NODE_CLASSES: ReadonlySet<string> = new Set<string>([
  ...Object.keys(OPERATOR_ARITY),
  ...Object.keys(LIST_FOLDS),
  ...Object.keys(ITERATOR_BODY),
  ...Object.keys(KIND_PREDICATES),
  NOT, IS_AT_LEAST, DOMINATES, CONTAINS, IS_SET, LIST_ITEM_AT, MATCHES, NAME_BASED_UUID,
  EPOCH_MILLISECONDS, EPOCH_DAYS, URI_PUBLISHER, URI_PACKAGE, URI_NAME,
  INTEGER_LITERAL, DECIMAL_LITERAL, BOOLEAN_LITERAL, STRING_LITERAL, URI_LITERAL,
]);

/**
 * True when the kernel folds a node of class `typeUri` (a canonical
 * versionless URI) itself — an operator or a literal. False for everything
 * {@link evaluate} hands to the caller's `resolve`: a binding (`tx.VarRef`;
 * the kernel binds only its own iterators' loop variables), a graph read
 * (`tx.PropertyRead`), a domain leaf, and any expression class only a host
 * engine implements.
 *
 * A host that compiles authored expressions checks a tree against this —
 * every node either `evaluates`, or is a leaf the host resolves — instead of
 * probing `evaluate` class by class. Pinned across ports by
 * `expression-surface-vectors.json`.
 */
export function evaluates(typeUri: string): boolean {
  return KERNEL_NODE_CLASSES.has(typeUri);
}

// ---------------------------------------------------------------------------
// The fold.
// ---------------------------------------------------------------------------

/** Lexical binding frames for the iterating operators' loopVars. */
type Frame = { name: string; value: Value };

/** Innermost-wins lookup of a lambda-bound variable. */
function boundValue(frames: readonly Frame[], name: string): Value | undefined {
  for (let i = frames.length - 1; i >= 0; i--) {
    if (frames[i]!.name === name) return frames[i]!.value;
  }
  return undefined;
}

/**
 * Evaluate an expression tree to a value. Operators fold via the frozen
 * dispatch + primitive tables; literals yield their value; any other node is
 * delegated to `resolve`. `options` carries the ordered-comparison context
 * (closures + identity-leaf resolution) and is only consulted when an
 * `IsAtLeast` / `Dominates` node is reached.
 */
export function evaluate<C = unknown>(
  node: ExprNode,
  ctx: C,
  resolve: Resolve<C>,
  options?: EvalOptions<C>,
): Value {
  return evalNode(node, ctx, resolve, options, []);
}

/** `source` operand evaluated as a list: a scalar promotes to a one-element
 * list (the reference-engine rule); an empty list is absence. */
function evalSourceList<C>(
  node: ExprNode,
  ctx: C,
  resolve: Resolve<C>,
  options: EvalOptions<C> | undefined,
  frames: readonly Frame[],
): Value[] {
  const v = evalNode(operand(node, 'source'), ctx, resolve, options, frames);
  return Array.isArray(v) ? v : [v];
}

function evalNode<C>(
  node: ExprNode,
  ctx: C,
  resolve: Resolve<C>,
  options: EvalOptions<C> | undefined,
  frames: readonly Frame[],
): Value {
  const recurse = (n: ExprNode, c: C): Value => evalNode(n, c, resolve, options, frames);
  const recurseNumber = (n: ExprNode, c: C, op: string): number => requireNumber(recurse(n, c), op);

  const arity = OPERATOR_ARITY[node.type];
  if (arity) {
    switch (arity.kind) {
      case 'unary': {
        const x = recurseNumber(operand(node, arity.operand), ctx, node.type);
        return UNARY[node.type]!(x);
      }
      case 'binary': {
        const a = recurse(operand(node, arity.left), ctx);
        const b = recurse(operand(node, arity.right), ctx);
        if (node.type === `${TX}/Equals`) return bool(valuesEqual(a, b));
        if (node.type === STARTS_WITH) return bool(startsWithValue(a, b));
        const order = BINARY_ORDER[node.type];
        if (order) {
          // Predicate: non-numeric operands fail CLOSED.
          if (typeof a !== 'number' || typeof b !== 'number') return 0;
          return order(a, b);
        }
        // Arithmetic: computation — fail LOUD on non-numbers.
        return BINARY_ARITH[node.type]!(
          requireNumber(a, node.type),
          requireNumber(b, node.type),
        );
      }
      case 'nary': {
        const items = node[arity.operands];
        if (!Array.isArray(items)) throw new ExpressionError(`${node.type} expects an '${arity.operands}' list`);
        const isAnd = node.type === `${TX}/And`;
        // Short-circuit; empty And is vacuously true, empty Or vacuously false.
        for (const item of items) {
          const v = truthy(requireNumber(recurse(item as ExprNode, ctx), node.type));
          if (isAnd && !v) return 0;
          if (!isAnd && v) return 1;
        }
        return bool(isAnd);
      }
      case 'ternary': {
        // Only Clip today: clamp clipValue into [clipLower, clipUpper].
        const v = recurseNumber(operand(node, arity.a), ctx, node.type);
        const lo = recurseNumber(operand(node, arity.b), ctx, node.type);
        const hi = recurseNumber(operand(node, arity.c), ctx, node.type);
        return Math.min(Math.max(v, lo), hi);
      }
    }
  }

  if (node.type === NOT) {
    return bool(!truthy(requireNumber(recurse(operand(node, 'operand'), ctx), node.type)));
  }

  if (node.type === IS_AT_LEAST || node.type === DOMINATES) {
    return foldOrdered(node, ctx, options).value;
  }

  const listFold = LIST_FOLDS[node.type];
  if (listFold) {
    return listFold(evalSourceList(node, ctx, resolve, options, frames), node);
  }

  const body = ITERATOR_BODY[node.type];
  if (body) {
    const loopVar = node.loopVar;
    if (typeof loopVar !== 'string' || loopVar.length === 0) {
      throw new ExpressionError(`${node.type} is missing loopVar`);
    }
    const list = evalSourceList(node, ctx, resolve, options, frames);
    const bodyNode = operand(node, body);
    const out: Value[] = [];
    for (const el of list) {
      const inner = [...frames, { name: loopVar, value: el }];
      const v = evalNode(bodyNode, ctx, resolve, options, inner);
      if (node.type === `${TX}/Filter`) {
        if (truthy(requireNumber(v, 'Filter predicate'))) out.push(el);
      } else if (node.type === `${TX}/ForEach`) {
        // Flatten one level; an empty list contributes nothing — which is
        // exactly the absence rule doing the reference engine's skip.
        if (Array.isArray(v)) out.push(...v);
        else out.push(v);
      } else {
        out.push(v);
      }
    }
    return out;
  }

  if (node.type === CONTAINS) {
    const haystack = evalNode(operand(node, 'haystack'), ctx, resolve, options, frames);
    const needle = evalNode(operand(node, 'needle'), ctx, resolve, options, frames);
    const list = Array.isArray(haystack) ? haystack : [haystack];
    return bool(list.some((el) => valuesEqual(el, needle)));
  }

  if (node.type === IS_SET) {
    return bool(isSet(evalNode(operand(node, 'checkExpr'), ctx, resolve, options, frames)));
  }

  if (node.type === LIST_ITEM_AT) {
    const list = evalSourceList(node, ctx, resolve, options, frames);
    const idx = evalNode(operand(node, 'itemIndex'), ctx, resolve, options, frames);
    if (typeof idx !== 'number' || !Number.isInteger(idx) || idx < 0) {
      throw new ExpressionError('ListItemAt itemIndex must be a non-negative integer');
    }
    // Past the end is ABSENCE, not an error — the empty list; guard with IsSet.
    return idx < list.length ? list[idx]! : [];
  }

  if (node.type === MATCHES) {
    const src = evalNode(operand(node, 'matchSource'), ctx, resolve, options, frames);
    if (typeof src !== 'string') {
      throw new ExpressionError(`Matches requires a string matchSource, got ${kindOf(src)}`);
    }
    const pattern = node.pattern;
    if (typeof pattern !== 'string') throw new ExpressionError('Matches is missing pattern');
    return bool(matchesPattern(src, pattern));
  }

  if (node.type === NAME_BASED_UUID) {
    const namespace = evalNode(operand(node, 'uuidNamespace'), ctx, resolve, options, frames);
    const name = evalNode(operand(node, 'uuidName'), ctx, resolve, options, frames);
    return foldNameBasedUuid(node, namespace, name);
  }

  if (node.type === EPOCH_MILLISECONDS || node.type === EPOCH_DAYS) {
    return foldEpochCount(node.type, evalNode(operand(node, 'temporalSource'), ctx, resolve, options, frames));
  }

  const segmentOperand = URI_SEGMENT_OPERAND.get(node.type);
  if (segmentOperand !== undefined) {
    return foldUriSegment(node.type, evalNode(operand(node, segmentOperand), ctx, resolve, options, frames));
  }

  const kind = KIND_PREDICATES[node.type];
  if (kind) {
    return bool(kind(evalNode(operand(node, 'kindCheck'), ctx, resolve, options, frames)));
  }

  const lit = literalValue(node);
  if (lit !== undefined) return lit;

  // A VarRef naming a lexically-enclosing loopVar is the kernel's own bound
  // variable — the ONLY leaf the kernel answers (see the header). Any other
  // VarRef, and every other leaf, is the caller's.
  if (node.type === `${TX}/VarRef` && typeof node.varName === 'string') {
    const bound = boundValue(frames, node.varName);
    if (bound !== undefined) return bound;
  }

  // Not an operator or literal — a binding, graph read, or domain leaf. The
  // caller owns it. The hand-back `evaluate` carries the CURRENT frames: a
  // caller subtree keeps the lexical scope it was written in, so a caller leaf
  // inside an iterating operator's body (`PropertyRead(it, size)`) can read the
  // element the kernel bound to `it` (runtime#25).
  return resolve(node, ctx, (n, c) => evalNode(n, c, resolve, options, frames));
}

function operand(node: ExprNode, key: string): ExprNode {
  const v = node[key];
  if (v === null || v === undefined || typeof v !== 'object' || Array.isArray(v)) {
    throw new ExpressionError(`${node.type} is missing operand '${key}'`);
  }
  return v as ExprNode;
}

// ---------------------------------------------------------------------------
// explain — the verdict tree.
// ---------------------------------------------------------------------------

/**
 * One node of an evaluation trace — the verdict tree {@link explain} returns.
 *
 * Mirrors the expression: `type` is the node's type URI, `value` its result
 * (`1`/`0` for booleans), `children` the operand traces in evaluation order.
 * A short-circuited operand is simply ABSENT from `children` — the trace is
 * truthful about what ran. An iterating operator's children are its source
 * trace followed by one body trace per visited element. Ordered comparisons
 * carry their resolved operand identities as `leftRef`/`rightRef` instead of
 * children, since their operands are identities rather than value folds.
 *
 * This is a runtime return shape, not an ontology class: nothing authors a
 * trace, so nothing about it is modelled or serialized as vocabulary. (A host
 * assembling an AUTHORED report — e.g. a SHACL ValidationReport — builds it
 * FROM these traces; the vocabulary lives with the host's ontology.)
 */
export interface TraceNode {
  type: string;
  value: Value;
  children: TraceNode[];
  leftRef?: string;
  rightRef?: string;
}

/**
 * Evaluate an expression tree and return the verdict tree — the regex-debugger
 * view: every evaluated node, its own result, and (for ordered comparisons)
 * the identities it compared. The root's `value` is exactly what
 * {@link evaluate} returns for the same inputs; the conformance suite runs
 * every vector through both and requires agreement, so the two entry points
 * cannot drift. Kept separate from `evaluate` so the hot path never pays for
 * trace allocation.
 *
 * Errors propagate exactly as in `evaluate` — a failed evaluation yields an
 * error, not a partial trace.
 */
export function explain<C = unknown>(
  node: ExprNode,
  ctx: C,
  resolve: Resolve<C>,
  options?: EvalOptions<C>,
): TraceNode {
  // Subtrees the caller's `resolve` re-enters fold inside the caller and are
  // invisible to the trace, exactly like the caller's own computation: only
  // kernel-visited nodes appear. The hand-back carries the current frames, as
  // in `evaluate`, so a traced value never differs from an evaluated one.
  const trace = (n: ExprNode, c: C, frames: readonly Frame[]): TraceNode => {
    const leaf = (value: Value): TraceNode => ({ type: n.type, value, children: [] });

    const arity = OPERATOR_ARITY[n.type];
    if (arity) {
      switch (arity.kind) {
        case 'unary': {
          const x = trace(operand(n, arity.operand), c, frames);
          return { type: n.type, value: UNARY[n.type]!(requireNumber(x.value, n.type)), children: [x] };
        }
        case 'binary': {
          const a = trace(operand(n, arity.left), c, frames);
          const b = trace(operand(n, arity.right), c, frames);
          let value: Value;
          if (n.type === `${TX}/Equals`) {
            value = bool(valuesEqual(a.value, b.value));
          } else if (n.type === STARTS_WITH) {
            value = bool(startsWithValue(a.value, b.value));
          } else {
            const order = BINARY_ORDER[n.type];
            if (order) {
              value = typeof a.value !== 'number' || typeof b.value !== 'number'
                ? 0
                : order(a.value, b.value);
            } else {
              value = BINARY_ARITH[n.type]!(
                requireNumber(a.value, n.type),
                requireNumber(b.value, n.type),
              );
            }
          }
          return { type: n.type, value, children: [a, b] };
        }
        case 'nary': {
          const items = n[arity.operands];
          if (!Array.isArray(items)) throw new ExpressionError(`${n.type} expects an '${arity.operands}' list`);
          const isAnd = n.type === `${TX}/And`;
          const children: TraceNode[] = [];
          for (const item of items) {
            const child = trace(item as ExprNode, c, frames);
            children.push(child);
            const v = truthy(requireNumber(child.value, n.type));
            // Same short-circuit as `evaluate`: operands after the deciding
            // one are never evaluated and never appear in the trace.
            if (isAnd && !v) return { type: n.type, value: 0, children };
            if (!isAnd && v) return { type: n.type, value: 1, children };
          }
          return { type: n.type, value: bool(isAnd), children };
        }
        case 'ternary': {
          const v = trace(operand(n, arity.a), c, frames);
          const lo = trace(operand(n, arity.b), c, frames);
          const hi = trace(operand(n, arity.c), c, frames);
          return {
            type: n.type,
            value: Math.min(
              Math.max(requireNumber(v.value, n.type), requireNumber(lo.value, n.type)),
              requireNumber(hi.value, n.type),
            ),
            children: [v, lo, hi],
          };
        }
      }
    }

    if (n.type === NOT) {
      const x = trace(operand(n, 'operand'), c, frames);
      return { type: n.type, value: bool(!truthy(requireNumber(x.value, n.type))), children: [x] };
    }

    if (n.type === IS_AT_LEAST || n.type === DOMINATES) {
      const r = foldOrdered(n, c, options);
      return { type: n.type, value: r.value, children: [], leftRef: r.left, rightRef: r.right };
    }

    const listFold = LIST_FOLDS[n.type];
    if (listFold) {
      const src = trace(operand(n, 'source'), c, frames);
      const list = Array.isArray(src.value) ? src.value : [src.value];
      return { type: n.type, value: listFold(list, n), children: [src] };
    }

    const body = ITERATOR_BODY[n.type];
    if (body) {
      const loopVar = n.loopVar;
      if (typeof loopVar !== 'string' || loopVar.length === 0) {
        throw new ExpressionError(`${n.type} is missing loopVar`);
      }
      const src = trace(operand(n, 'source'), c, frames);
      const list = Array.isArray(src.value) ? src.value : [src.value];
      const bodyNode = operand(n, body);
      const children: TraceNode[] = [src];
      const out: Value[] = [];
      for (const el of list) {
        const inner = [...frames, { name: loopVar, value: el }];
        const bodyTrace = trace(bodyNode, c, inner);
        children.push(bodyTrace);
        const v = bodyTrace.value;
        if (n.type === `${TX}/Filter`) {
          if (truthy(requireNumber(v, 'Filter predicate'))) out.push(el);
        } else if (n.type === `${TX}/ForEach`) {
          if (Array.isArray(v)) out.push(...v);
          else out.push(v);
        } else {
          out.push(v);
        }
      }
      return { type: n.type, value: out, children };
    }

    if (n.type === CONTAINS) {
      const hay = trace(operand(n, 'haystack'), c, frames);
      const needle = trace(operand(n, 'needle'), c, frames);
      const list = Array.isArray(hay.value) ? hay.value : [hay.value];
      return {
        type: n.type,
        value: bool(list.some((el) => valuesEqual(el, needle.value))),
        children: [hay, needle],
      };
    }

    if (n.type === IS_SET) {
      const x = trace(operand(n, 'checkExpr'), c, frames);
      return { type: n.type, value: bool(isSet(x.value)), children: [x] };
    }

    if (n.type === LIST_ITEM_AT) {
      const src = trace(operand(n, 'source'), c, frames);
      const idx = trace(operand(n, 'itemIndex'), c, frames);
      const list = Array.isArray(src.value) ? src.value : [src.value];
      if (typeof idx.value !== 'number' || !Number.isInteger(idx.value) || idx.value < 0) {
        throw new ExpressionError('ListItemAt itemIndex must be a non-negative integer');
      }
      const value = idx.value < list.length ? list[idx.value]! : [];
      return { type: n.type, value, children: [src, idx] };
    }

    if (n.type === MATCHES) {
      const src = trace(operand(n, 'matchSource'), c, frames);
      if (typeof src.value !== 'string') {
        throw new ExpressionError(`Matches requires a string matchSource, got ${kindOf(src.value)}`);
      }
      const pattern = n.pattern;
      if (typeof pattern !== 'string') throw new ExpressionError('Matches is missing pattern');
      return { type: n.type, value: bool(matchesPattern(src.value, pattern)), children: [src] };
    }

    if (n.type === NAME_BASED_UUID) {
      const namespace = trace(operand(n, 'uuidNamespace'), c, frames);
      const name = trace(operand(n, 'uuidName'), c, frames);
      return { type: n.type, value: foldNameBasedUuid(n, namespace.value, name.value), children: [namespace, name] };
    }

    if (n.type === EPOCH_MILLISECONDS || n.type === EPOCH_DAYS) {
      const source = trace(operand(n, 'temporalSource'), c, frames);
      return { type: n.type, value: foldEpochCount(n.type, source.value), children: [source] };
    }

    const segmentOperand = URI_SEGMENT_OPERAND.get(n.type);
    if (segmentOperand !== undefined) {
      const source = trace(operand(n, segmentOperand), c, frames);
      return { type: n.type, value: foldUriSegment(n.type, source.value), children: [source] };
    }

    const kind = KIND_PREDICATES[n.type];
    if (kind) {
      const x = trace(operand(n, 'kindCheck'), c, frames);
      return { type: n.type, value: bool(kind(x.value)), children: [x] };
    }

    const lit = literalValue(n);
    if (lit !== undefined) return leaf(lit);

    if (n.type === `${TX}/VarRef` && typeof n.varName === 'string') {
      const bound = boundValue(frames, n.varName);
      if (bound !== undefined) return leaf(bound);
    }

    return leaf(resolve(n, c, (nn, cc) => evalNode(nn, cc, resolve, options, frames)));
  };

  return trace(node, ctx, []);
}

// ---------------------------------------------------------------------------
// align — the trace↔expression walk (runtime#26)
//
// A trace carries verdicts, not labels, and it does not mirror the expression
// node-for-node: its shape follows the operator's DISPATCH GROUP (README, "The
// trace↔expression contract"). Every consumer that wants to label a verdict —
// "which property was read, on which element" — must walk both trees under
// that contract, and there are seven generated emitters that would each
// hand-write the walk. This is the walk, once per port, pinned by
// vectors/expression-alignment-vectors.json so all seven agree. It PAIRS; it
// never renders — no strings, no display choices — so it stays portable.
// ---------------------------------------------------------------------------

/** One node of the expression paired with its verdict. */
export interface AlignedNode {
  /** The expression node — where the labels live (`readProp`, `varName`, …). */
  expr: ExprNode;
  /** Its verdict. `trace.value` is the value; ordered comparisons also carry `leftRef`/`rightRef`. */
  trace: TraceNode;
  /** The operand key on the PARENT expression through which this node was reached; absent at the root. */
  operand?: string;
  /** Position within a list operand (`operands[i]`), or the element index of an iterating body. */
  index?: number;
  /** For an iterating body: the binding in force — `loopVar` and element `index` of the source value coerced to a list. */
  element?: { loopVar: string; value: Value };
  children: AlignedNode[];
}

/** Operators whose trace has NO children: the verdict and the resolved identities are on the node. */
const ORDERED_COMPARISON: ReadonlySet<string> = new Set([IS_AT_LEAST, DOMINATES]);

/**
 * Trace-child order for the direct and list operators — the order `explain`
 * visits them, which is the order the arity-less branches of `trace` evaluate.
 * (Data operands — Join's `separator`, Matches' `pattern`, NameBasedUuid's `uuidFormat` — are not children.)
 */
const DIRECT_CHILDREN: Record<string, readonly string[]> = {
  [NOT]: ['operand'],
  [LIST_ITEM_AT]: ['source', 'itemIndex'],
  [CONTAINS]: ['haystack', 'needle'],
  [IS_SET]: ['checkExpr'],
  [MATCHES]: ['matchSource'],
  [NAME_BASED_UUID]: ['uuidNamespace', 'uuidName'],
  [EPOCH_MILLISECONDS]: ['temporalSource'],
  [EPOCH_DAYS]: ['temporalSource'],
  [URI_PUBLISHER]: ['uriPublisherOf'],
  [URI_PACKAGE]: ['uriPackageOf'],
  [URI_NAME]: ['uriNameOf'],
  [`${TX}/Count`]: ['source'],
  [`${TX}/Sum`]: ['source'],
  [`${TX}/Min`]: ['source'],
  [`${TX}/Max`]: ['source'],
  [`${TX}/Average`]: ['source'],
  [`${TX}/Median`]: ['source'],
  [`${TX}/Join`]: ['source'],
  [`${TX}/Reverse`]: ['source'],
  [`${TX}/IsString`]: ['kindCheck'],
  [`${TX}/IsNumber`]: ['kindCheck'],
  [`${TX}/IsReference`]: ['kindCheck'],
  [`${TX}/IsList`]: ['kindCheck'],
};

/**
 * Pair an expression with the trace `explain` produced for it. Throws an
 * `ExpressionError` when the trace does not fit the expression — a node type
 * that differs, a child count the group's shape does not allow — rather than
 * ever returning a best-effort pairing that would label the wrong node.
 */
export function align(expr: ExprNode, trace: TraceNode): AlignedNode {
  return alignNode(expr, trace, undefined, undefined, undefined);
}

function alignNode(
  expr: ExprNode,
  trace: TraceNode,
  operandKey: string | undefined,
  index: number | undefined,
  element: { loopVar: string; value: Value } | undefined,
): AlignedNode {
  const where = operandKey === undefined ? 'at the root' : `at operand '${operandKey}'${index === undefined ? '' : `[${index}]`}`;
  if (expr.type !== trace.type) {
    throw new ExpressionError(`align: expression node ${expr.type} does not match trace node ${trace.type} ${where}`);
  }
  const node: AlignedNode = { expr, trace, children: [] };
  if (operandKey !== undefined) node.operand = operandKey;
  if (index !== undefined) node.index = index;
  if (element !== undefined) node.element = element;

  // IteratingExpression: [source, body×N], N = |source value coerced to a list|.
  const body = ITERATOR_BODY[expr.type];
  if (body) {
    if (trace.children.length < 1) throw new ExpressionError(`align: ${expr.type} trace has no source child ${where}`);
    node.children.push(alignNode(operand(expr, 'source'), trace.children[0]!, 'source', undefined, undefined));
    const src = trace.children[0]!.value;
    const elements = Array.isArray(src) ? src : [src];
    if (trace.children.length !== 1 + elements.length) {
      throw new ExpressionError(`align: ${expr.type} trace has ${trace.children.length - 1} body traces for ${elements.length} source elements ${where}`);
    }
    const loopVar = typeof expr.loopVar === 'string' ? expr.loopVar : '';
    const bodyNode = operand(expr, body);
    elements.forEach((el, k) => {
      node.children.push(alignNode(bodyNode, trace.children[k + 1]!, body, k, { loopVar, value: el }));
    });
    return node;
  }

  const arity = OPERATOR_ARITY[expr.type];
  // BooleanLogic: a PREFIX of `operands` — the tail was never evaluated.
  if (arity && arity.kind === 'nary') {
    const operands = expr[arity.operands];
    if (!Array.isArray(operands)) throw new ExpressionError(`align: ${expr.type} is missing list operand '${arity.operands}'`);
    if (trace.children.length > operands.length) {
      throw new ExpressionError(`align: ${expr.type} trace has ${trace.children.length} children for ${operands.length} operands ${where}`);
    }
    trace.children.forEach((child, i) => {
      node.children.push(alignNode(operands[i] as ExprNode, child, arity.operands, i, undefined));
    });
    return node;
  }
  // OrderedComparison: nothing beneath is traced.
  if (ORDERED_COMPARISON.has(expr.type)) {
    if (trace.children.length !== 0) throw new ExpressionError(`align: ${expr.type} trace must have no children ${where}`);
    return node;
  }
  // Everything else with operands: positional, in the group's operand order.
  const keys: readonly string[] | undefined = arity
    ? arity.kind === 'unary' ? [arity.operand]
      : arity.kind === 'binary' ? [arity.left, arity.right]
      : [arity.a, arity.b, arity.c]
    : DIRECT_CHILDREN[expr.type];
  if (keys) {
    if (trace.children.length !== keys.length) {
      throw new ExpressionError(`align: ${expr.type} trace has ${trace.children.length} children, expected ${keys.length} ${where}`);
    }
    keys.forEach((key, i) => {
      node.children.push(alignNode(operand(expr, key), trace.children[i]!, key, undefined, undefined));
    });
    return node;
  }
  // A leaf — literal, binding, caller leaf: the trace carries its value and nothing beneath.
  if (trace.children.length !== 0) throw new ExpressionError(`align: ${expr.type} is a leaf but its trace has children ${where}`);
  return node;
}
