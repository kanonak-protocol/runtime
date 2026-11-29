/**
 * Drives the shared expression parity vectors through this port — BOTH files:
 *
 *   - `expression-vectors.json` (v1): every vector must pass UNCHANGED under
 *     the v2 kernel. The value domain is a strict superset and no numeric
 *     primitive changed; this file is the regression gate that proves it.
 *   - `expression-vectors-2.json` (v2): the value-domain extension — lists,
 *     strings, refs, the list/aggregate/membership family, lambda binding,
 *     polymorphic Equals, Matches over the pinned regex subset.
 *
 * Each vector's `expr` is evaluated with a `resolve` hook that binds
 * `tx.VarRef` names from the vector's `env` — the demonstration that variable
 * binding lives in the caller, not the runtime (`env` values are Values:
 * numbers, strings, arrays, `{ref: …}` objects). Ordered-comparison vectors
 * additionally supply `closures` (the ClosureTable) and `refEnv` (identity
 * bindings for the `resolveRef` hook). Every vector also runs through
 * `explain` and its root value must agree with `evaluate` — the guarantee
 * that the two entry points cannot drift; vectors with a `trace` assert the
 * verdict tree structurally. Run: `npm run conformance`.
 */
import { readFileSync } from 'node:fs';
import {
  align,
  concat,
  type ConcatPart,
  normalize,
  type NormalizeKind,
  evaluate,
  evaluates,
  explain,
  compileMatches,
  matches,
  type AlignedNode,
  ExpressionError,
  type ClosureTable,
  type EvalOptions,
  type ExprNode,
  type TraceNode,
  isRef,
  type Value,
} from './index.js';

const VARREF = 'kanonak.org/transformations/VarRef';
const PROPERTY_READ = 'kanonak.org/transformations/PropertyRead';

interface Vector {
  id: string;
  expr: ExprNode;
  env?: Record<string, Value>;
  refEnv?: Record<string, string>;
  /** A host graph for the caller's `tx.PropertyRead` leaf: ref URI → property → Value. */
  graph?: Record<string, Record<string, Value>>;
  /** Alignment vectors: align THIS expression against the trace of `expr` (an error is expected). */
  alignExpr?: ExprNode;
  closures?: ClosureTable;
  expected?: Value;
  tolerance?: number;
  expectError?: boolean;
  trace?: TraceNode;
}

interface Ctx {
  env: Record<string, Value>;
  refEnv: Record<string, string>;
  graph: Record<string, Record<string, Value>>;
}

// The caller's resolve: tx.VarRef -> env binding; tx.PropertyRead -> a host
// graph read (the documented caller-leaf shape — the kernel never touches a
// graph); any other leaf is unbound here.
//
// PropertyRead is the reference engine's convention, pinned by the vectors so
// every port's harness agrees: `readSource` is evaluated through the
// handed-back `evaluate` (so a loopVar bound by an enclosing iterator is
// visible — runtime#25) and MUST yield a ref; then graph[ref][readProp] is
// absent → the empty list, several values → a list, one value → itself.
const resolve = (node: ExprNode, ctx: Ctx, evaluate: (n: ExprNode, c: Ctx) => Value): Value => {
  if (node.type === VARREF) {
    const name = node.varName as string;
    if (!Object.hasOwn(ctx.env, name)) throw new ExpressionError(`Unbound variable "${name}"`);
    return ctx.env[name]!;
  }
  if (node.type === PROPERTY_READ) {
    const source = evaluate(node.readSource as ExprNode, ctx);
    if (!isRef(source)) throw new ExpressionError(`PropertyRead over a non-ref: ${JSON.stringify(source)}`);
    const prop = node.readProp as string;
    // Own fields only: a property named `valueOf`, as transformations declares, is otherwise every object's (runtime#61).
    const subject = Object.hasOwn(ctx.graph, source.ref) ? ctx.graph[source.ref] : undefined;
    const values = subject !== undefined && Object.hasOwn(subject, prop) ? subject[prop] : undefined;
    return values === undefined ? [] : values;
  }
  throw new ExpressionError(`No resolver for leaf '${node.type}'`);
};

// The caller's resolveRef: tx.VarRef -> refEnv member URI. Same division as
// resolve — the kernel owns UriLiteral, the caller owns bindings.
const resolveRef = (node: ExprNode, ctx: Ctx): string => {
  if (node.type === VARREF) {
    const name = node.varName as string;
    if (!Object.hasOwn(ctx.refEnv, name)) throw new ExpressionError(`Unbound reference "${name}"`);
    return ctx.refEnv[name]!;
  }
  throw new ExpressionError(`No reference resolver for leaf '${node.type}'`);
};

/** Deep Value equality — the vector-comparison rule (NOT the runtime's
 * `Equals` primitive: vectors compare lists structurally so a list-valued
 * `expected` can be asserted). */
function valueEqual(a: Value, b: Value): boolean {
  if (typeof a === 'number' && typeof b === 'number') return a === b;
  if (typeof a === 'string' && typeof b === 'string') return a === b;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((x, i) => valueEqual(x, b[i]!));
  }
  if (typeof a === 'object' && typeof b === 'object' && !Array.isArray(a) && !Array.isArray(b)) {
    return a.ref === b.ref;
  }
  return false;
}

/** Structural equality of verdict trees, including absent-vs-present refs. */
function traceEqual(a: TraceNode, b: TraceNode): boolean {
  if (a.type !== b.type || !valueEqual(a.value, b.value)) return false;
  if ((a.leftRef ?? null) !== (b.leftRef ?? null)) return false;
  if ((a.rightRef ?? null) !== (b.rightRef ?? null)) return false;
  if (a.children.length !== b.children.length) return false;
  return a.children.every((c, i) => traceEqual(c, b.children[i]!));
}

function runFile(relPath: string, label: string): { pass: number; fail: number; total: number } {
  const vfile = new URL(relPath, import.meta.url);
  const data = JSON.parse(readFileSync(vfile, 'utf8')) as { vectors: Vector[] };

  let pass = 0;
  let fail = 0;
  for (const v of data.vectors) {
    const ctx: Ctx = { env: v.env ?? {}, refEnv: v.refEnv ?? {}, graph: v.graph ?? {} };
    const options: EvalOptions<Ctx> = { closures: v.closures, resolveRef };
    if (v.expectError) {
      let evalThrew = false;
      let explainThrew = false;
      try { evaluate(v.expr, ctx, resolve, options); } catch { evalThrew = true; }
      try { explain(v.expr, ctx, resolve, options); } catch { explainThrew = true; }
      if (evalThrew && explainThrew) pass++;
      else { fail++; console.error(`${label}/${v.id}: expected an error from evaluate AND explain`); }
      continue;
    }
    let got: Value;
    let trace: TraceNode;
    try {
      got = evaluate(v.expr, ctx, resolve, options);
      trace = explain(v.expr, ctx, resolve, options);
    } catch (e) {
      fail++; console.error(`${label}/${v.id}: threw ${(e as Error).message}`); continue;
    }
    const ok = v.tolerance !== undefined
      ? typeof got === 'number' && Math.abs(got - (v.expected as number)) <= v.tolerance
      : valueEqual(got, v.expected as Value);
    if (!ok) {
      fail++; console.error(`${label}/${v.id}: expected ${JSON.stringify(v.expected)} got ${JSON.stringify(got)}`); continue;
    }
    if (!valueEqual(trace.value, got)) {
      fail++; console.error(`${label}/${v.id}: explain value ${JSON.stringify(trace.value)} != evaluate value ${JSON.stringify(got)}`); continue;
    }
    if (v.trace && !traceEqual(trace, v.trace)) {
      fail++; console.error(`${label}/${v.id}: trace mismatch\n  expected ${JSON.stringify(v.trace)}\n  got      ${JSON.stringify(trace)}`); continue;
    }
    pass++;
  }

  console.log(`${label}: ${pass}/${data.vectors.length} pass`);
  return { pass, fail, total: data.vectors.length };
}

/** Structural equality of an aligned tree against the vector's expected JSON tree. */
function alignedEqual(got: AlignedNode, want: Record<string, unknown>): boolean {
  if (got.expr.type !== want.type || got.trace.type !== want.type) return false;
  if ((got.operand ?? null) !== (want.operand ?? null)) return false;
  if ((got.index ?? null) !== (want.index ?? null)) return false;
  const wantEl = want.element as { loopVar: string; value: Value } | undefined;
  if ((got.element === undefined) !== (wantEl === undefined)) return false;
  if (got.element && wantEl && (got.element.loopVar !== wantEl.loopVar || !valueEqual(got.element.value, wantEl.value))) return false;
  if (!valueEqual(got.trace.value, want.value as Value)) return false;
  const wantChildren = (want.children ?? []) as Record<string, unknown>[];
  if (got.children.length !== wantChildren.length) return false;
  return got.children.every((c, i) => alignedEqual(c, wantChildren[i]!));
}

/** The alignment vectors: explain `expr`, then `align` — the pairing must be exactly the expected tree, or an error where one is expected. */
function runAlignFile(relPath: string, label: string): { pass: number; fail: number; total: number } {
  const data = JSON.parse(readFileSync(new URL(relPath, import.meta.url), 'utf8')) as { vectors: Vector[] };
  let pass = 0, fail = 0;
  for (const v of data.vectors) {
    const ctx: Ctx = { env: v.env ?? {}, refEnv: v.refEnv ?? {}, graph: v.graph ?? {} };
    const options: EvalOptions<Ctx> = { closures: v.closures, resolveRef };
    let trace: TraceNode;
    try { trace = explain(v.expr, ctx, resolve, options); }
    catch (e) { fail++; console.error(`${label}/${v.id}: explain threw ${(e as Error).message}`); continue; }
    if (v.expectError) {
      try { align(v.alignExpr ?? v.expr, trace); fail++; console.error(`${label}/${v.id}: expected align to reject the trace`); }
      catch { pass++; }
      continue;
    }
    let got: AlignedNode;
    try { got = align(v.expr, trace); }
    catch (e) { fail++; console.error(`${label}/${v.id}: align threw ${(e as Error).message}`); continue; }
    if (!alignedEqual(got, v.expected as unknown as Record<string, unknown>)) {
      fail++; console.error(`${label}/${v.id}: alignment mismatch`); continue;
    }
    pass++;
  }
  console.log(`${label}: ${pass}/${data.vectors.length} pass`);
  return { pass, fail, total: data.vectors.length };
}

interface SurfaceVectors {
  evaluates: { id: string; type: string; expected: boolean }[];
  matches: { id: string; input: string; pattern: string; expected?: boolean; expectError?: boolean }[];
  concat: { id: string; parts: ConcatPart[]; expected?: Value; expectError?: boolean }[];
  normalize: { id: string; text: string; kind: NormalizeKind; expected: string }[];
}

/**
 * The public surface beside `evaluate`: `evaluates(typeUri)`,
 * `matches(input, pattern)`, `compileMatches(pattern)` and `concat(parts)`. Then a cross-check of `evaluates` against the
 * evaluate vectors themselves: every node class they exercise is either one
 * the kernel folds, or a leaf this harness's `resolve` answers — so a class
 * the fold handles cannot be missing from `evaluates`.
 */
function runSurfaceFile(relPath: string, label: string, exercised: string[]): { pass: number; fail: number; total: number } {
  const data = JSON.parse(readFileSync(new URL(relPath, import.meta.url), 'utf8')) as SurfaceVectors;
  let pass = 0, fail = 0;
  for (const v of data.evaluates) {
    if (evaluates(v.type) === v.expected) pass++;
    else { fail++; console.error(`${label}/${v.id}: evaluates(${v.type}) should be ${v.expected}`); }
  }
  for (const v of data.matches) {
    let got: boolean | undefined;
    let threw = false;
    try { got = matches(v.input, v.pattern); } catch { threw = true; }
    if (v.expectError ? threw : !threw && got === v.expected) pass++;
    else { fail++; console.error(`${label}/${v.id}: matches gave ${threw ? 'an error' : got}`); }
    const disagreement = compiledMatchesDisagreement(v);
    if (disagreement === undefined) pass++;
    else { fail++; console.error(`${label}/${v.id}: compileMatches ${disagreement}`); }
  }
  for (const v of data.concat) {
    let got: Value | undefined;
    let error: string | undefined;
    try { got = concat(v.parts); } catch (e) {
      if (!(e instanceof ExpressionError)) throw e;
      error = e.message;
    }
    if (v.expectError ? error !== undefined : error === undefined && valueEqual(got as Value, v.expected as Value)) pass++;
    else { fail++; console.error(`${label}/${v.id}: concat gave ${error ?? JSON.stringify(got)}`); }
  }
  for (const v of data.normalize) {
    const got = normalize(v.text, v.kind);
    if (got === v.expected) pass++;
    else { fail++; console.error(`${label}/${v.id}: normalize gave ${JSON.stringify(got)}`); }
  }
  // A lone surrogate can't be written in JSON that every port's parser reads alike, so it is pinned here.
  for (const [id, text] of [['a-lone-high-surrogate', 'a\ud800'], ['a-lone-low-surrogate', '\udc00b']] as const) {
    let refused = false;
    try { normalize(text, 'to-upper'); } catch (e) {
      if (!(e instanceof ExpressionError)) throw e;
      refused = true;
    }
    if (refused) pass++;
    else { fail++; console.error(`${label}/normalize-refuses-${id}: normalize took text holding a lone surrogate`); }
  }
  for (const type of new Set(exercised)) {
    if (type === VARREF || type === PROPERTY_READ || evaluates(type)) pass++;
    else { fail++; console.error(`${label}/exercised: the vectors fold ${type}, but evaluates() says the kernel does not`); }
  }
  const total = pass + fail;
  console.log(`${label}: ${pass}/${total} pass`);
  return { pass, fail, total };
}

/**
 * Where `compileMatches` disagrees with a `matches` vector, how; undefined where
 * it agrees. A pattern `matches` refuses is refused when compiled, with the same
 * message. Any other gives the vector's answer, twice in a row, so a test that
 * kept state between calls would show.
 */
function compiledMatchesDisagreement(v: SurfaceVectors['matches'][number]): string | undefined {
  let test: ((input: string) => boolean) | undefined;
  let compileError: string | undefined;
  try { test = compileMatches(v.pattern); } catch (e) {
    if (!(e instanceof ExpressionError)) throw e;
    compileError = e.message;
  }
  if (v.expectError) {
    if (compileError === undefined) return 'compiled a pattern matches refuses';
    let matchesError: string | undefined;
    try { matches(v.input, v.pattern); } catch (e) { matchesError = (e as Error).message; }
    return compileError === matchesError ? undefined : `refused with "${compileError}", where matches refused with "${matchesError}"`;
  }
  if (test === undefined) return `refused a pattern matches accepts: ${compileError}`;
  const first = test(v.input);
  const second = test(v.input);
  return first === v.expected && second === v.expected ? undefined : `gave ${first}, then ${second}`;
}

/** Every node `type` in a vector file's expression trees. */
function nodeTypes(relPath: string): string[] {
  const data = JSON.parse(readFileSync(new URL(relPath, import.meta.url), 'utf8')) as { vectors: Vector[] };
  const out: string[] = [];
  const walk = (x: unknown): void => {
    if (Array.isArray(x)) { x.forEach(walk); return; }
    if (x && typeof x === 'object') {
      const t = (x as { type?: unknown }).type;
      if (typeof t === 'string') out.push(t);
      Object.values(x).forEach(walk);
    }
  };
  for (const v of data.vectors) walk(v.expr);
  return out;
}

// v1 vectors are the regression gate: every one passes unchanged under v2.
const v1 = runFile('../../vectors/expression-vectors.json', 'expression-vectors(v1)');
const v2 = runFile('../../vectors/expression-vectors-2.json', 'expression-vectors-2');
const va = runAlignFile('../../vectors/expression-alignment-vectors.json', 'expression-alignment-vectors');
const vs = runSurfaceFile('../../vectors/expression-surface-vectors.json', 'expression-surface-vectors', [
  ...nodeTypes('../../vectors/expression-vectors.json'),
  ...nodeTypes('../../vectors/expression-vectors-2.json'),
]);

const fail = v1.fail + v2.fail + va.fail + vs.fail;
if (fail > 0) { console.error(`\n${fail} FAILURES`); process.exit(1); }
console.log('ALL VECTORS PASS');
