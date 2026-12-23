import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.Paths;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.function.Predicate;

import org.kanonak.expression.Expression;
import org.kanonak.expression.Expression.ExpressionError;
import org.kanonak.expression.Expression.Ref;

/**
 * Drives the shared parity vectors through the Java kanonak-expression port - BOTH files:
 * expression-vectors.json (v1 - passes UNCHANGED under the v2 kernel; the numeric-regression
 * gate) and expression-vectors-2.json (the value-domain extension). Every vector runs through
 * evaluate AND explain and their values must agree; env bindings and expected are Values
 * (numbers, strings, arrays, {"ref": ...} objects); vectors with a trace assert the verdict
 * tree structurally. Then the alignment vectors, and the public surface beside evaluate
 * (expression-surface-vectors.json: evaluates + matches + concat + normalize, cross-checked
 * against the node classes the evaluate vectors exercise).
 */
public final class Conformance {
    /** The harness's own leaves: the node classes {@link #resolve} answers. */
    static final String VARREF = "kanonak.org/transformations/VarRef";
    static final String PROPERTY_READ = "kanonak.org/transformations/PropertyRead";

    public static void main(String[] args) throws Exception {
        String vdir = args.length > 0 ? args[0] : "../vectors";
        int fails = run(Paths.get(vdir, "expression-vectors.json"));
        fails += run(Paths.get(vdir, "expression-vectors-2.json"));
        fails += runAlign(Paths.get(vdir, "expression-alignment-vectors.json"));
        List<String> exercised = new ArrayList<>(nodeTypes(Paths.get(vdir, "expression-vectors.json")));
        exercised.addAll(nodeTypes(Paths.get(vdir, "expression-vectors-2.json")));
        fails += runSurface(Paths.get(vdir, "expression-surface-vectors.json"), exercised);
        fails += runShared();
        if (fails == 0) System.out.println("ALL VECTORS PASS");
        System.exit(fails == 0 ? 0 : 1);
    }

    /** One compiled pattern gives each thread its own answers, though it keeps where its steps lead between tests. */
    static int runShared() {
        var test = Expression.compileMatches("^[ab]*a[ab]{10}$");
        long wrong = java.util.stream.IntStream.range(1 << 16, 1 << 17).parallel().filter(i -> {
            String text = Integer.toBinaryString(i).substring(1).replace('0', 'a').replace('1', 'b');
            return test.test(text) != (text.charAt(5) == 'a');
        }).count();
        if (wrong > 0) System.out.println("  FAIL a compiled pattern shared between threads: " + wrong + " wrong");
        return (int) wrong;
    }

    /** JSON -> Value, the vector-file encoding. Booleans normalize to 1/0. */
    static Object valueOf(Object v) {
        if (v instanceof Boolean b) return b ? 1.0 : 0.0;
        if (v instanceof Number n) return n.doubleValue();
        if (v instanceof String) return v;
        if (v instanceof List<?> l) {
            List<Object> out = new ArrayList<>(l.size());
            for (Object x : l) out.add(valueOf(x));
            return out;
        }
        if (v instanceof Map<?, ?> m && m.get("ref") instanceof String r) return new Ref(r);
        throw new IllegalArgumentException("unrepresentable vector value: " + v);
    }

    /** Deep Value equality - the vector-comparison rule (lists structural). */
    static boolean deepEqual(Object a, Object b) {
        if (a instanceof List<?> al && b instanceof List<?> bl) {
            if (al.size() != bl.size()) return false;
            for (int i = 0; i < al.size(); i++) {
                if (!deepEqual(al.get(i), bl.get(i))) return false;
            }
            return true;
        }
        if (a instanceof List<?> || b instanceof List<?>) return false;
        if (a instanceof Double x && b instanceof Double y) return x.doubleValue() == y.doubleValue();
        if (a instanceof String && b instanceof String) return a.equals(b);
        if (a instanceof Ref && b instanceof Ref) return a.equals(b);
        return false;
    }

    /** The conformance context: value bindings (env), identity bindings (refEnv),
     *  and a host graph for the caller's tx.PropertyRead leaf (ref URI -> property -> value). */
    static final class Ctx {
        final Map<String, Object> env;
        final Map<String, Object> refEnv;
        final Map<String, Object> graph;
        Ctx(Map<String, Object> env, Map<String, Object> refEnv, Map<String, Object> graph) {
            this.env = env; this.refEnv = refEnv; this.graph = graph;
        }
    }

    /** The conformance resolve hook: tx.VarRef -> env[varName]; tx.PropertyRead -> a host
     *  graph read (the documented caller-leaf shape — the kernel never touches a graph);
     *  any other leaf -> raise. PropertyRead is the reference engine's convention, pinned
     *  by the vectors so every port's harness agrees: readSource is evaluated through the
     *  handed-back evaluate (so a loopVar bound by an enclosing iterator is visible —
     *  runtime#25) and MUST yield a ref; then graph[ref][readProp] is absent -> the empty
     *  list, several values -> a list, one value -> itself. */
    @SuppressWarnings("unchecked")
    static Object resolve(Map<String, Object> node, Ctx ctx, Expression.Recurse<Ctx> evaluate) {
        if (VARREF.equals(node.get("type"))) {
            String name = (String) node.get("varName");
            if (ctx.env == null || !ctx.env.containsKey(name)) {
                throw new ExpressionError("unbound variable: " + name);
            }
            return valueOf(ctx.env.get(name));
        }
        if (PROPERTY_READ.equals(node.get("type"))) {
            Object source = evaluate.apply((Map<String, Object>) node.get("readSource"), ctx);
            if (!(source instanceof Ref ref)) {
                throw new ExpressionError("PropertyRead over a non-ref: " + source);
            }
            Object props = ctx.graph == null ? null : ctx.graph.get(ref.uri);
            Object raw = props instanceof Map<?, ?> m ? m.get(node.get("readProp")) : null;
            return raw == null ? new ArrayList<>() : valueOf(raw);
        }
        throw new ExpressionError("unknown leaf node type: " + node.get("type"));
    }

    /** The identity-domain mirror: tx.VarRef -> refEnv[varName] member URI. */
    static String resolveRef(Map<String, Object> node, Ctx ctx) {
        if (VARREF.equals(node.get("type"))) {
            String name = (String) node.get("varName");
            if (ctx.refEnv == null || !ctx.refEnv.containsKey(name)) {
                throw new ExpressionError("unbound reference: " + name);
            }
            return (String) ctx.refEnv.get(name);
        }
        throw new ExpressionError("no reference resolver for leaf: " + node.get("type"));
    }

    /** The vector closures JSON as the typed ClosureTable shape. */
    @SuppressWarnings("unchecked")
    static Map<String, Map<String, List<String>>> closuresOf(Map<String, Object> v) {
        Object raw = v.get("closures");
        if (!(raw instanceof Map<?, ?>)) return null;
        Map<String, Map<String, List<String>>> table = new java.util.LinkedHashMap<>();
        for (Map.Entry<String, Object> prop : ((Map<String, Object>) raw).entrySet()) {
            Map<String, List<String>> inner = new java.util.LinkedHashMap<>();
            for (Map.Entry<String, Object> member : ((Map<String, Object>) prop.getValue()).entrySet()) {
                List<String> reachable = new ArrayList<>();
                for (Object m : (List<Object>) member.getValue()) reachable.add((String) m);
                inner.put(member.getKey(), reachable);
            }
            table.put(prop.getKey(), inner);
        }
        return table;
    }

    /** Structural equality of a verdict tree against the vector expected JSON tree. */
    @SuppressWarnings("unchecked")
    static boolean traceMatches(Expression.TraceNode got, Map<String, Object> want) {
        if (!got.type.equals(want.get("type"))) return false;
        if (!want.containsKey("value") || !deepEqual(got.value, valueOf(want.get("value")))) return false;
        Object wantLeft = want.get("leftRef");
        Object wantRight = want.get("rightRef");
        if (wantLeft == null ? got.leftRef != null : !wantLeft.equals(got.leftRef)) return false;
        if (wantRight == null ? got.rightRef != null : !wantRight.equals(got.rightRef)) return false;
        List<Object> wantChildren = (List<Object>) want.getOrDefault("children", List.of());
        if (wantChildren.size() != got.children.size()) return false;
        for (int i = 0; i < wantChildren.size(); i++) {
            if (!traceMatches(got.children.get(i), (Map<String, Object>) wantChildren.get(i))) return false;
        }
        return true;
    }

    @SuppressWarnings("unchecked")
    static int run(Path path) throws Exception {
        Map<String, Object> doc = (Map<String, Object>) Json.parse(Files.readString(path, StandardCharsets.UTF_8));
        List<Object> vectors = (List<Object>) doc.get("vectors");
        String name = path.getFileName().toString();
        int total = 0, pass = 0, fail = 0;
        for (Object o : vectors) {
            Map<String, Object> v = (Map<String, Object>) o;
            total++;
            String id = (String) v.get("id");
            Map<String, Object> expr = (Map<String, Object>) v.get("expr");
            Ctx ctx = new Ctx(
                (Map<String, Object>) v.getOrDefault("env", Map.of()),
                (Map<String, Object>) v.getOrDefault("refEnv", Map.of()),
                (Map<String, Object>) v.getOrDefault("graph", Map.of()));
            boolean expectError = Boolean.TRUE.equals(v.get("expectError"));
            Expression.EvalOptions<Ctx> options =
                new Expression.EvalOptions<>(closuresOf(v), Conformance::resolveRef);

            if (expectError) {
                boolean evalThrew = false, explainThrew = false;
                try { Expression.evaluate(expr, ctx, Conformance::resolve, options); } catch (RuntimeException e) { evalThrew = true; }
                try { Expression.explain(expr, ctx, Conformance::resolve, options); } catch (RuntimeException e) { explainThrew = true; }
                if (evalThrew && explainThrew) pass++;
                else { fail++; System.out.println("  FAIL [" + name + "/" + id + "] expected an error from evaluate AND explain"); }
                continue;
            }

            Object got;
            Expression.TraceNode trace;
            try {
                got = Expression.evaluate(expr, ctx, Conformance::resolve, options);
                trace = Expression.explain(expr, ctx, Conformance::resolve, options);
            } catch (RuntimeException e) {
                fail++; System.out.println("  FAIL [" + name + "/" + id + "] threw: " + e.getMessage());
                continue;
            }
            Object expected = valueOf(v.get("expected"));
            Object tol = v.get("tolerance");
            boolean ok;
            if (tol != null) {
                ok = got instanceof Double g && expected instanceof Double e
                    && Math.abs(g - e) <= ((Number) tol).doubleValue();
            } else {
                ok = deepEqual(got, expected);
            }
            if (!ok) {
                fail++; System.out.println("  FAIL [" + name + "/" + id + "] expected " + expected + ", got " + got);
                continue;
            }
            if (!deepEqual(trace.value, got)) {
                fail++; System.out.println("  FAIL [" + name + "/" + id + "] explain value " + trace.value + " != evaluate value " + got);
                continue;
            }
            Object wantTrace = v.get("trace");
            if (wantTrace != null && !traceMatches(trace, (Map<String, Object>) wantTrace)) {
                fail++; System.out.println("  FAIL [" + name + "/" + id + "] trace mismatch");
                continue;
            }
            pass++;
        }
        System.out.println(name + ": " + pass + "/" + total + " pass" + (fail == 0 ? "" : ", " + fail + " fail"));
        return fail;
    }

    // -- Minimal JSON parser (objects/arrays/strings/numbers/booleans/null) ----

    static final class Json {
        private final String s;
        private int i;

        private Json(String s) { this.s = s; }

        static Object parse(String s) {
            Json j = new Json(s);
            j.ws();
            Object v = j.value();
            j.ws();
            return v;
        }

        private Object value() {
            char c = s.charAt(i);
            switch (c) {
                case '{': return object();
                case '[': return array();
                case '"': return string();
                case 't': i += 4; return Boolean.TRUE;
                case 'f': i += 5; return Boolean.FALSE;
                case 'n': i += 4; return null;
                default: return number();
            }
        }

        private Map<String, Object> object() {
            Map<String, Object> m = new java.util.LinkedHashMap<>();
            i++; ws();
            if (s.charAt(i) == '}') { i++; return m; }
            while (true) {
                ws();
                String key = string();
                ws(); i++; // ':'
                ws();
                m.put(key, value());
                ws();
                char c = s.charAt(i++);
                if (c == '}') return m;
            }
        }

        private List<Object> array() {
            List<Object> a = new ArrayList<>();
            i++; ws();
            if (s.charAt(i) == ']') { i++; return a; }
            while (true) {
                ws();
                a.add(value());
                ws();
                char c = s.charAt(i++);
                if (c == ']') return a;
            }
        }

        private String string() {
            i++; // opening quote
            StringBuilder sb = new StringBuilder();
            while (true) {
                char c = s.charAt(i++);
                if (c == '"') return sb.toString();
                if (c == '\\') {
                    char e = s.charAt(i++);
                    switch (e) {
                        case '"': sb.append('"'); break;
                        case '\\': sb.append('\\'); break;
                        case '/': sb.append('/'); break;
                        case 'b': sb.append('\b'); break;
                        case 'f': sb.append('\f'); break;
                        case 'n': sb.append('\n'); break;
                        case 'r': sb.append('\r'); break;
                        case 't': sb.append('\t'); break;
                        case 'u':
                            sb.append((char) Integer.parseInt(s.substring(i, i + 4), 16));
                            i += 4;
                            break;
                        default: sb.append(e);
                    }
                } else {
                    sb.append(c);
                }
            }
        }

        private Double number() {
            int start = i;
            while (i < s.length() && "+-0123456789.eE".indexOf(s.charAt(i)) >= 0) i++;
            return Double.parseDouble(s.substring(start, i));
        }

        private void ws() {
            while (i < s.length() && Character.isWhitespace(s.charAt(i))) i++;
        }
    }

    /** Structural equality of an aligned tree against the vector's expected JSON tree. */
    @SuppressWarnings("unchecked")
    static boolean alignedMatches(Expression.AlignedNode got, Map<String, Object> want) {
        Object typ = want.get("type");
        if (!got.expr.get("type").equals(typ) || !got.trace.type.equals(typ)) return false;
        if (!java.util.Objects.equals(got.operand, want.get("operand"))) return false;
        Integer wantIndex = want.get("index") instanceof Number n ? n.intValue() : null;
        if (!java.util.Objects.equals(got.index, wantIndex)) return false;
        Map<String, Object> wel = want.get("element") instanceof Map<?, ?> m ? (Map<String, Object>) m : null;
        if ((got.element == null) != (wel == null)) return false;
        if (got.element != null && (!got.element.loopVar.equals(wel.get("loopVar"))
            || !deepEqual(got.element.value, valueOf(wel.get("value"))))) return false;
        if (!want.containsKey("value") || !deepEqual(got.trace.value, valueOf(want.get("value")))) return false;
        List<Object> wantChildren = want.get("children") instanceof List<?> l ? (List<Object>) l : List.of();
        if (wantChildren.size() != got.children.size()) return false;
        for (int i = 0; i < wantChildren.size(); i++) {
            if (!alignedMatches(got.children.get(i), (Map<String, Object>) wantChildren.get(i))) return false;
        }
        return true;
    }

    /** The alignment vectors: explain expr, then align — the pairing must be exactly the expected tree,
     *  or an error where one is expected. Returns the failure count. */
    @SuppressWarnings("unchecked")
    static int runAlign(Path path) throws Exception {
        Map<String, Object> doc = (Map<String, Object>) Json.parse(Files.readString(path, StandardCharsets.UTF_8));
        List<Object> vectors = (List<Object>) doc.get("vectors");
        String name = path.getFileName().toString();
        int pass = 0, fail = 0;
        for (Object o : vectors) {
            Map<String, Object> v = (Map<String, Object>) o;
            String id = (String) v.get("id");
            Map<String, Object> expr = (Map<String, Object>) v.get("expr");
            Ctx ctx = new Ctx(
                (Map<String, Object>) v.getOrDefault("env", Map.of()),
                (Map<String, Object>) v.getOrDefault("refEnv", Map.of()),
                (Map<String, Object>) v.getOrDefault("graph", Map.of()));
            Expression.EvalOptions<Ctx> options = new Expression.EvalOptions<>(closuresOf(v), Conformance::resolveRef);
            Expression.TraceNode trace;
            try { trace = Expression.explain(expr, ctx, Conformance::resolve, options); }
            catch (RuntimeException e) { fail++; System.out.println("  FAIL [" + name + "/" + id + "] explain: " + e.getMessage()); continue; }
            if (Boolean.TRUE.equals(v.get("expectError"))) {
                Map<String, Object> target = v.get("alignExpr") instanceof Map<?, ?> m ? (Map<String, Object>) m : expr;
                try { Expression.align(target, trace); fail++; System.out.println("  FAIL [" + name + "/" + id + "] expected align to reject the trace"); }
                catch (RuntimeException e) { pass++; }
                continue;
            }
            Expression.AlignedNode got;
            try { got = Expression.align(expr, trace); }
            catch (RuntimeException e) { fail++; System.out.println("  FAIL [" + name + "/" + id + "] align: " + e.getMessage()); continue; }
            if (!alignedMatches(got, (Map<String, Object>) v.get("expected"))) {
                fail++; System.out.println("  FAIL [" + name + "/" + id + "] alignment mismatch"); continue;
            }
            pass++;
        }
        System.out.println(name + ": " + pass + "/" + vectors.size() + " pass");
        return fail;
    }

    /** Every node {@code type} in a vector file's expression trees. */
    @SuppressWarnings("unchecked")
    static List<String> nodeTypes(Path path) throws Exception {
        Map<String, Object> doc = (Map<String, Object>) Json.parse(Files.readString(path, StandardCharsets.UTF_8));
        List<String> out = new ArrayList<>();
        for (Object o : (List<Object>) doc.get("vectors")) collectTypes(((Map<String, Object>) o).get("expr"), out);
        return out;
    }

    static void collectTypes(Object x, List<String> out) {
        if (x instanceof List<?> l) { for (Object e : l) collectTypes(e, out); return; }
        if (x instanceof Map<?, ?> m) {
            if (m.get("type") instanceof String t) out.add(t);
            for (Object e : m.values()) collectTypes(e, out);
        }
    }

    /** The public surface beside evaluate: {@code evaluates(typeUri)}, {@code matches(input, pattern)},
     *  {@code compileMatches(pattern)}, {@code concat(parts)} and {@code normalize(text, kind)}.
     *  Then a cross-check of evaluates against the evaluate vectors themselves: every node class they
     *  exercise is either one the kernel folds, or a leaf this harness's resolve answers — so a class
     *  the fold handles cannot be missing from evaluates. Returns the failure count. */
    @SuppressWarnings("unchecked")
    static int runSurface(Path path, List<String> exercised) throws Exception {
        Map<String, Object> doc = (Map<String, Object>) Json.parse(Files.readString(path, StandardCharsets.UTF_8));
        String name = path.getFileName().toString();
        int pass = 0, fail = 0;
        for (Object o : (List<Object>) doc.get("evaluates")) {
            Map<String, Object> v = (Map<String, Object>) o;
            String type = (String) v.get("type");
            boolean expected = Boolean.TRUE.equals(v.get("expected"));
            if (Expression.evaluates(type) == expected) pass++;
            else { fail++; System.out.println("  FAIL [" + name + "/" + v.get("id") + "] evaluates(" + type + ") should be " + expected); }
        }
        for (Object o : (List<Object>) doc.get("matches")) {
            Map<String, Object> v = (Map<String, Object>) o;
            Boolean got = null;
            String error = null;
            try { got = Expression.matches((String) v.get("input"), (String) v.get("pattern")); }
            catch (ExpressionError e) { error = "ExpressionError"; }
            catch (RuntimeException e) { error = e.getClass().getSimpleName() + ": " + e.getMessage(); }
            boolean ok = Boolean.TRUE.equals(v.get("expectError"))
                ? "ExpressionError".equals(error)
                : error == null && v.get("expected") instanceof Boolean want && got.booleanValue() == want;
            if (ok) pass++;
            else { fail++; System.out.println("  FAIL [" + name + "/" + v.get("id") + "] matches gave " + (error != null ? error : got)); }
            String disagreement = compiledMatchesDisagreement(v);
            if (disagreement == null) pass++;
            else { fail++; System.out.println("  FAIL [" + name + "/" + v.get("id") + "] compileMatches " + disagreement); }
        }
        for (Object o : (List<Object>) doc.get("concat")) {
            Map<String, Object> v = (Map<String, Object>) o;
            List<Expression.ConcatPart> parts = new ArrayList<>();
            for (Object p : (List<Object>) v.get("parts")) {
                Map<String, Object> part = (Map<String, Object>) p;
                parts.add(new Expression.ConcatPart((String) part.get("type"), valueOf(part.get("value"))));
            }
            List<Object> got = null;
            String error = null;
            try { got = Expression.concat(parts); }
            catch (ExpressionError e) { error = "ExpressionError"; }
            catch (RuntimeException e) { error = e.getClass().getSimpleName() + ": " + e.getMessage(); }
            boolean ok = Boolean.TRUE.equals(v.get("expectError"))
                ? "ExpressionError".equals(error)
                : error == null && deepEqual(got, valueOf(v.get("expected")));
            if (ok) pass++;
            else { fail++; System.out.println("  FAIL [" + name + "/" + v.get("id") + "] concat gave " + (error != null ? error : got)); }
        }
        for (Object o : (List<Object>) doc.get("normalize")) {
            Map<String, Object> v = (Map<String, Object>) o;
            String got;
            try { got = Expression.normalize((String) v.get("text"), Expression.NormalizeKind.of((String) v.get("kind"))); }
            catch (RuntimeException e) { got = e.getClass().getSimpleName() + ": " + e.getMessage(); }
            if (v.get("expected").equals(got)) pass++;
            else { fail++; System.out.println("  FAIL [" + name + "/" + v.get("id") + "] normalize gave " + got); }
        }
        // A lone surrogate can't be written in JSON that every port's parser reads alike, so it is pinned here.
        for (String[] lone : new String[][] {{"a-lone-high-surrogate", "a\uD800"}, {"a-lone-low-surrogate", "\uDC00b"}}) {
            boolean refused = false;
            try { Expression.normalize(lone[1], Expression.NormalizeKind.TO_UPPER); }
            catch (ExpressionError e) { refused = true; }
            if (refused) pass++;
            else { fail++; System.out.println("  FAIL [" + name + "/normalize-refuses-" + lone[0] + "] normalize took text holding a lone surrogate"); }
        }
        for (String kind : new String[] {"trim-start", "TRIM_END"}) {
            boolean refused = false;
            try { Expression.NormalizeKind.of(kind); }
            catch (ExpressionError e) { refused = true; }
            if (refused) pass++;
            else { fail++; System.out.println("  FAIL [" + name + "/normalize-refuses-kind-" + kind + "] NormalizeKind.of took a kind tx.NormalizeKind doesn't name"); }
        }
        for (String type : new java.util.LinkedHashSet<>(exercised)) {
            if (VARREF.equals(type) || PROPERTY_READ.equals(type) || Expression.evaluates(type)) pass++;
            else { fail++; System.out.println("  FAIL [" + name + "/exercised] the vectors fold " + type + ", but evaluates() says the kernel does not"); }
        }
        System.out.println(name + ": " + pass + "/" + (pass + fail) + " pass" + (fail == 0 ? "" : ", " + fail + " fail"));
        return fail;
    }

    /** Where {@code compileMatches} disagrees with a {@code matches} vector, how; null where it agrees.
     *  A pattern {@code matches} refuses is refused when compiled, with the same message. Any other
     *  gives the vector's answer, twice in a row, so a test that kept state between calls would show. */
    static String compiledMatchesDisagreement(Map<String, Object> v) {
        String input = (String) v.get("input");
        String pattern = (String) v.get("pattern");
        Predicate<String> test = null;
        String compileError = null;
        try { test = Expression.compileMatches(pattern); }
        catch (ExpressionError e) { compileError = e.getMessage(); }
        if (Boolean.TRUE.equals(v.get("expectError"))) {
            if (compileError == null) return "compiled a pattern matches refuses";
            String matchesError = null;
            try { Expression.matches(input, pattern); }
            catch (RuntimeException e) { matchesError = e.getMessage(); }
            return compileError.equals(matchesError)
                ? null
                : "refused with \"" + compileError + "\", where matches refused with \"" + matchesError + "\"";
        }
        if (test == null) return "refused a pattern matches accepts: " + compileError;
        boolean first = test.test(input);
        boolean second = test.test(input);
        return v.get("expected") instanceof Boolean want && first == want && second == want
            ? null
            : "gave " + first + ", then " + second;
    }
}
