package org.kanonak.expression;

import java.math.BigDecimal;
import java.math.MathContext;
import java.math.RoundingMode;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.HexFormat;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.function.Predicate;
import java.util.regex.Pattern;
import java.util.regex.PatternSyntaxException;

/**
 * Kanonak expression runtime (expressionRuntimeVersion "2") — a small, deterministic
 * tree-walker that folds a {@code kanonak.org/transformations} (tx) + {@code kanonak.org/math}
 * expression tree to a VALUE. An independent conformant Java port of the reference kernel,
 * verified against the shared parity vectors. Standard library only.
 *
 * <p>VALUE DOMAIN (v2): {@code number | string | ref | list} — represented as
 * {@code Double | String | Ref | List<Object>}. Booleans and comparison results remain
 * {@code 1.0}/{@code 0.0}; a {@link Ref} is a canonical versionless URI identity (distinct
 * from String so Equals holds the cross-kind-is-false rule); ABSENCE IS THE EMPTY LIST —
 * there is no null value. The caller's resolve may return any value: a property read is just
 * a caller leaf that returns a list. The kernel NEVER touches a graph.
 *
 * <p>ERROR CONTRACT: computations fail LOUD (arithmetic on a non-number, an aggregate over
 * non-numeric elements, Min/Max/Average/Median on empty, a nested list in Join, an out-of-subset
 * Matches pattern, an EpochMilliseconds/EpochDays source that isn't a date-time or a date in
 * its lexical form, a UriPublisher/UriPackage/UriName ref that isn't publisher/package/name, a
 * part given to {@code concat} that is a URI segment with no value, text given to
 * {@code normalize} that holds a lone surrogate);
 * UriPublisher, UriPackage and UriName of anything but a ref fold to absence, the empty list,
 * the spec's "undefined" for a source with no URI; predicates fail CLOSED (Equals cross-kind,
 * the ordering comparisons on non-numbers, and StartsWith on any operand but a string yield 0).
 *
 * <p>LAMBDA BINDING: Filter/ListMap/ForEach bind their loopVar per element; within their
 * bodies — and only there — a tx.VarRef naming a lexically-enclosing loopVar is resolved by
 * the kernel (innermost binder wins). Recursion re-entered from inside resolve carries no
 * frames.
 *
 * <p>MATCHES: the pinned RE2-compatible XSD-regex subset. Java's Pattern counts code points
 * for quantifiers and {@code .} natively; the dialect translations THIS engine owes:
 * {@code \v} (a vertical-whitespace CLASS here) becomes {@code \x0B}; non-dotAll {@code .}
 * (which natively excludes more line terminators than the pinned {@code [^\n]}) translates
 * to {@code [^\n]}; case folding adds {@code UNICODE_CASE} (the pin is Unicode simple
 * folding; Java's default is ASCII). {@code \b}/{@code \d}/{@code \w}/{@code \s} are ASCII
 * natively, and the shorthand expansions apply uniformly anyway.
 *
 * <p>A change to any primitive, value rule, or dispatch entry requires a NEW
 * EXPRESSION_RUNTIME_VERSION, never an edit in place.
 */
public final class Expression {
    private Expression() {}

    /** The frozen expression-runtime version (determinism contract). Not hashed. */
    public static final String EXPRESSION_RUNTIME_VERSION = "2";

    private static final String TX = "kanonak.org/transformations";
    private static final String MATH = "kanonak.org/math";

    /** The operators the fold dispatches by name, beside its tables. */
    private static final String NOT = TX + "/Not";
    private static final String IS_AT_LEAST = TX + "/IsAtLeast";
    private static final String DOMINATES = TX + "/Dominates";
    private static final String CONTAINS = TX + "/Contains";
    private static final String IS_SET = TX + "/IsSet";
    private static final String LIST_ITEM_AT = TX + "/ListItemAt";
    private static final String MATCHES = TX + "/Matches";
    private static final String NAME_BASED_UUID = TX + "/NameBasedUuid";
    private static final String EPOCH_MILLISECONDS = TX + "/EpochMilliseconds";
    private static final String EPOCH_DAYS = TX + "/EpochDays";
    private static final String URI_PUBLISHER = TX + "/UriPublisher";
    private static final String URI_PACKAGE = TX + "/UriPackage";
    private static final String URI_NAME = TX + "/UriName";
    private static final String STARTS_WITH = TX + "/StartsWith";

    /** The literal classes the kernel answers itself (see {@code literalValue}). */
    private static final String INTEGER_LITERAL = TX + "/IntegerLiteral";
    private static final String DECIMAL_LITERAL = TX + "/DecimalLiteral";
    private static final String BOOLEAN_LITERAL = TX + "/BooleanLiteral";
    private static final String STRING_LITERAL = TX + "/StringLiteral";
    private static final String URI_LITERAL = TX + "/UriLiteral";

    /** A reference value — a member's canonical versionless URI identity. */
    public static final class Ref {
        public final String uri;
        public Ref(String uri) { this.uri = uri; }
        @Override public boolean equals(Object o) { return o instanceof Ref && ((Ref) o).uri.equals(uri); }
        @Override public int hashCode() { return uri.hashCode(); }
        @Override public String toString() { return "Ref(" + uri + ")"; }
    }

    /** Resolve any node the kernel does not recognise — a binding, a host graph read
     * (a property-read leaf returning a list), or a domain leaf — to a value. */
    @FunctionalInterface
    public interface Resolve<C> {
        Object resolve(Map<String, Object> node, C ctx, Recurse<C> evaluate);
    }

    /** The kernel's evaluate handed back to a {@link Resolve} so domain leaves can recurse
     * (WITH the lambda frames in force at the leaf, so a caller subtree keeps the
     * lexical scope it was written in — runtime#25). */
    @FunctionalInterface
    public interface Recurse<C> {
        Object apply(Map<String, Object> node, C ctx);
    }

    /** Resolve an identity leaf inside an ordered comparison. */
    @FunctionalInterface
    public interface ResolveRef<C> {
        String resolve(Map<String, Object> node, C ctx);
    }

    /** Optional evaluation context for the ordered comparisons. */
    public static final class EvalOptions<C> {
        final Map<String, Map<String, List<String>>> closures;
        final ResolveRef<C> resolveRef;
        public EvalOptions(Map<String, Map<String, List<String>>> closures, ResolveRef<C> resolveRef) {
            this.closures = closures;
            this.resolveRef = resolveRef;
        }
    }

    /** One node of an evaluation trace — the verdict tree {@link #explain} returns.
     * A runtime return shape, not an ontology class. */
    public static final class TraceNode {
        public final String type;
        public final Object value;
        public final List<TraceNode> children;
        public final String leftRef;
        public final String rightRef;
        TraceNode(String type, Object value, List<TraceNode> children, String leftRef, String rightRef) {
            this.type = type;
            this.value = value;
            this.children = children;
            this.leftRef = leftRef;
            this.rightRef = rightRef;
        }
    }

    /** The runtime error type. */
    public static final class ExpressionError extends RuntimeException {
        public ExpressionError(String msg) { super(msg); }
    }

    private static ExpressionError err(String msg) { return new ExpressionError(msg); }

    // -- helpers --------------------------------------------------------------

    private static String kindOf(Object v) {
        if (v instanceof Double) return "number";
        if (v instanceof String) return "string";
        if (v instanceof Ref) return "ref";
        if (v instanceof List) return "list";
        return "unknown";
    }

    private static double requireNum(Object v, String op) {
        if (!(v instanceof Double)) throw err(op + " requires a numeric operand, got " + kindOf(v));
        return (Double) v;
    }

    private static boolean truthy(double n) { return n != 0.0; }
    private static double bool(boolean b) { return b ? 1.0 : 0.0; }

    /** A BooleanLiteral's value, read as xsd:boolean reads it: the booleans, or the lexical forms true, false, 1 and 0.
     * Anything else is refused, since it was once read as false without a word (kanonak-protocol/runtime#103). */
    private static boolean booleanLiteralValue(Map<String, Object> node) {
        if (!node.containsKey("booleanLiteral")) throw err("BooleanLiteral is missing booleanLiteral");
        Object b = node.get("booleanLiteral");
        if (b instanceof Boolean) return (Boolean) b;
        if ("true".equals(b) || "1".equals(b)) return true;
        if ("false".equals(b) || "0".equals(b)) return false;
        String held = b instanceof String ? "\"" + b + "\"" : b == null ? "null" : kindOf(b);
        throw err("BooleanLiteral's booleanLiteral must be an xsd:boolean (true, false, \"1\" or \"0\"), got " + held);
    }

    private static void requireDomain(boolean ok, String msg) { if (!ok) throw err(msg); }

    private static double flooredMod(double a, double b) {
        requireDomain(b != 0.0, "Modulo by zero");
        return a - b * Math.floor(a / b);
    }

    private static double roundHalfAway(double a) {
        // Never by adding a half: that sum is itself rounded, to the next whole number for some values (runtime#121).
        double below = Math.floor(Math.abs(a));
        return Math.copySign(Math.abs(a) - below >= 0.5 ? below + 1 : below, a);
    }

    /** Polymorphic tx.Equals: scalars by value, refs by URI identity, lists never equal,
     * cross-kind false. Never errors. */
    private static boolean valuesEqual(Object a, Object b) {
        if (a instanceof Double && b instanceof Double) return a.equals(b);
        if (a instanceof String && b instanceof String) return a.equals(b);
        if (a instanceof Ref && b instanceof Ref) return a.equals(b);
        return false;
    }

    private static String typeOf(Map<String, Object> node) {
        Object t = node.get("type");
        if (!(t instanceof String)) throw err("Expression node has no 'type'");
        return (String) t;
    }

    @SuppressWarnings("unchecked")
    private static Map<String, Object> operand(Map<String, Object> node, String typ, String key) {
        Object v = node.get(key);
        if (!(v instanceof Map)) throw err(typ + " is missing operand '" + key + "'");
        return (Map<String, Object>) v;
    }

    private static double toNumber(Object v) {
        if (v instanceof Number) return ((Number) v).doubleValue();
        if (v instanceof String) {
            try { return Double.parseDouble((String) v); } catch (NumberFormatException e) { throw err("not a number: " + v); }
        }
        throw err("not a number: " + v);
    }

    /** A literal node's value, or null when not a literal (the domain has no null values,
     * so null is safe as the not-a-literal sentinel). */
    private static Object literalValue(Map<String, Object> node, String typ) {
        switch (typ) {
            case INTEGER_LITERAL: return toNumber(node.get("integerLiteral"));
            case DECIMAL_LITERAL: return toNumber(node.get("decimalLiteral"));
            case BOOLEAN_LITERAL: return bool(booleanLiteralValue(node));
            case STRING_LITERAL: {
                Object s = node.get("stringLiteral");
                if (!(s instanceof String)) throw err("StringLiteral is missing stringLiteral");
                return s;
            }
            case URI_LITERAL: {
                Object s = node.get("refTo");
                if (!(s instanceof String) || ((String) s).isEmpty()) throw err("UriLiteral is missing refTo");
                return new Ref((String) s);
            }
            default: return null;
        }
    }

    /**
     * ECMAScript's Number::toString of a finite, non-zero double: RFC 8785's number notation, plain while
     * -6 &lt; n &lt;= 21. The digits are searched for here, since Double.toString is not the shortest
     * round-tripping decimal before JDK 19.
     */
    private static String ecmaScriptDoubleToken(double d) {
        String sign = d < 0 ? "-" : "";
        BigDecimal shortest = shortestRoundTrip(Math.abs(d));
        String digits = shortest.unscaledValue().toString();
        int k = digits.length();
        int n = k - shortest.scale();
        String body;
        if (k <= n && n <= 21) {
            body = digits + "0".repeat(n - k);
        } else if (0 < n && n <= 21) {
            body = digits.substring(0, n) + "." + digits.substring(n);
        } else if (-6 < n && n <= 0) {
            body = "0." + "0".repeat(-n) + digits;
        } else {
            int e = n - 1;
            String head = k == 1 ? digits : digits.charAt(0) + "." + digits.substring(1);
            body = head + "e" + (e >= 0 ? "+" : "-") + Math.abs(e);
        }
        return sign + body;
    }

    /**
     * The fewest significant digits that read back as {@code d}, and of those the closest to its exact value,
     * the even one on a tie: ECMAScript's choice. The rounded value's neighbours are tried too, since a power of
     * two has a narrower gap below it than above.
     */
    private static BigDecimal shortestRoundTrip(double d) {
        BigDecimal exact = new BigDecimal(d);
        for (int precision = 1; precision <= 17; precision++) {
            BigDecimal rounded = exact.round(new MathContext(precision, RoundingMode.HALF_EVEN));
            BigDecimal ulp = rounded.ulp();
            BigDecimal best = null;
            for (BigDecimal candidate : new BigDecimal[] { rounded.subtract(ulp), rounded, rounded.add(ulp) }) {
                if (candidate.signum() <= 0 || Double.parseDouble(candidate.toString()) != d) continue;
                if (best == null) { best = candidate; continue; }
                int closer = candidate.subtract(exact).abs().compareTo(best.subtract(exact).abs());
                if (closer < 0 || (closer == 0 && !candidate.unscaledValue().testBit(0))) best = candidate;
            }
            if (best != null) return best.stripTrailingZeros();
        }
        throw new IllegalStateException("no decimal of at most 17 significant digits reads back as " + d);
    }

    /** ECMAScript's number-to-string. */
    private static String formatNumber(double n) {
        if (n == 0) return "0";
        if (Double.isNaN(n) || Double.isInfinite(n)) return Double.toString(n);
        return ecmaScriptDoubleToken(n);
    }

    private static String joinElement(Object v) {
        if (v instanceof String) return (String) v;
        if (v instanceof Double) return formatNumber((Double) v);
        if (v instanceof Ref) {
            String uri = ((Ref) v).uri;
            int i = uri.lastIndexOf('/');
            return i >= 0 ? uri.substring(i + 1) : uri;
        }
        throw err("Join cannot stringify a nested list");
    }

    private static boolean isSet(Object v) {
        if (v instanceof String) return !((String) v).isEmpty();
        if (v instanceof List) return !((List<?>) v).isEmpty();
        return true;
    }

    // -- Matches: the pinned RE2-compatible XSD-regex subset ------------------

    private static final Pattern FLAG_PREFIX = Pattern.compile("^\\(\\?([ims]+)\\)");
    private static final Pattern QUANTIFIER = Pattern.compile("^\\{\\d+(,\\d*)?\\}");
    private static final String ALLOWED_ESCAPES = "dDwWsSbBnrtfv.*+?()[]{}|^$\\/";

    /**
     * Validate a {@code Matches} pattern against the pinned subset — the intersection of RE2 and
     * the host regex engines, chosen so every port compiles the same pattern to the same language.
     * RE2 is both the restrictive common denominator and ReDoS-safe (no catastrophic
     * backtracking), which is a REQUIREMENT for a predicate that may gate on adversarial input.
     * Out-of-subset constructs are a LOUD {@link ExpressionError}, the same discipline as
     * Round/Modulo; WIDENING the subset later (an error becoming a defined result) is additive
     * within v2.
     *
     * <p>COUNTING UNIT — pinned: {@code .} and quantifiers count Unicode CODE POINTS, in every
     * port. An astral-plane character (a surrogate pair in UTF-16 hosts) is ONE {@code .}, and
     * {@code .{3}} matches exactly three code points.
     *
     * <p>Allowed: literals; {@code .}; anchors {@code ^} {@code $}; alternation {@code |}; groups
     * {@code (...)}, {@code (?:...)}; a WHOLE-PATTERN flag prefix over {@code i}/{@code m}/{@code s}
     * ({@code (?i)} at position 0 only, each flag at most once); quantifiers {@code *} {@code +}
     * {@code ?} {@code {m}} {@code {m,}} {@code {m,n}}; character classes with ranges and
     * negation; escapes {@code \d \D \w \W \s \S \b \B \n \r \t \f \v \xHH}, escaped syntax
     * punctuation (the regex metacharacters, both braces, {@code \\} and {@code \/}), and
     * {@code \-} inside character classes.
     *
     * <p>Rejected (divergent or unsafe across engines): lookahead/lookbehind, named groups,
     * backreferences ({@code \1}…, {@code \k}), MID-pattern flag groups ({@code (?i:…)}), a
     * REPEATED flag in the prefix ({@code (?ii)}), {@code \p{…}}/{@code \P{…}} unicode property
     * classes, POSIX classes ({@code [[:alpha:]]}), class intersection ({@code &&}), atomic
     * groups, conditionals, comments, octal, backslash-u and {@code \x{…}} escapes, escaped space,
     * {@code \-} outside a class, and a bare unescaped brace that is not a quantifier (literal
     * braces must be escaped — engines disagree on the lenient reading, so the subset requires
     * the explicit form).
     *
     * <p>Checks the WHOLE pattern, flag prefix included. A thin wrapper over the same parse
     * {@link #matches} runs, so this checker and the evaluator can never disagree about what is a
     * valid pattern.
     *
     * @throws ExpressionError when the pattern is outside the pinned subset
     */
    public static void validateMatchesPattern(String pattern) {
        parseMatchesPattern(pattern);
    }

    /** A whole pattern decomposed into its flag prefix and body. */
    private record MatchesPattern(String flags, String body) {}

    /**
     * THE definition of a valid {@code Matches} pattern: the single place that
     * decides what the pinned subset accepts AND how a whole pattern decomposes
     * into its flag prefix and body. Every diagnostic quotes the WHOLE pattern
     * the caller passed, never the flag-stripped body.
     */
    private static MatchesPattern parseMatchesPattern(String pattern) {
        // Whole-pattern flag prefix - position 0 only, over i/m/s, EACH AT MOST
        // ONCE. The repeat rule is the subset's, not the host engine's: the JS
        // engine rejects (?ii) at compile time while the Go, Python and Rust
        // engines accept it, so the subset decides rather than the host.
        String flags = "";
        String body = pattern;
        java.util.regex.Matcher prefix = FLAG_PREFIX.matcher(pattern);
        if (prefix.find()) {
            flags = prefix.group(1);
            java.util.Set<Character> seen = new java.util.HashSet<>();
            for (char f : flags.toCharArray()) {
                if (!seen.add(f)) throw subsetErr("repeated flag in prefix (?" + flags + ")", pattern);
            }
            body = pattern.substring(prefix.end());
        }
        boolean inClass = false;
        int n = body.length();
        for (int i = 0; i < n; i++) {
            char c = body.charAt(i);
            if (c == '\\') {
                if (i + 1 >= n) throw subsetErr("trailing backslash", pattern);
                char e = body.charAt(i + 1);
                if (e == 'x') {
                    if (i + 2 < n && body.charAt(i + 2) == '{') throw subsetErr("\\x{…} escape", pattern);
                    if (i + 3 >= n || !isHex(body.charAt(i + 2)) || !isHex(body.charAt(i + 3))) {
                        throw subsetErr("\\x escape must be \\xHH", pattern);
                    }
                    i += 3;
                    continue;
                }
                if (e >= '0' && e <= '9') throw subsetErr("backreference or octal escape \\" + e, pattern);
                if (e == 'p' || e == 'P') throw subsetErr("unicode property class \\" + e + "{…}", pattern);
                if (e == 'k') throw subsetErr("named backreference \\k", pattern);
                if (e == 'u') throw subsetErr("\\u escape", pattern);
                if (e == '-') {
                    if (!inClass) throw subsetErr("\\- outside a character class", pattern);
                    i++;
                    continue;
                }
                if ((e == 'b' || e == 'B' || e == 'D' || e == 'W' || e == 'S') && inClass) {
                    throw subsetErr("\\" + e + " inside a character class", pattern);
                }
                if (ALLOWED_ESCAPES.indexOf(e) < 0) throw subsetErr("escape \\" + e, pattern);
                i++;
                continue;
            }
            if (inClass) {
                if (c == ']') inClass = false;
                else if (c == '&' && i + 1 < n && body.charAt(i + 1) == '&') throw subsetErr("character-class intersection &&", pattern);
                else if (c == '[' && i + 1 < n && body.charAt(i + 1) == ':') throw subsetErr("POSIX class [[:…:]]", pattern);
                continue;
            }
            if (c == '[') { inClass = true; continue; }
            if (c == '(' && i + 1 < n && body.charAt(i + 1) == '?') {
                if (i + 2 >= n || body.charAt(i + 2) != ':') throw subsetErr("group construct (?", pattern);
                i += 2;
                continue;
            }
            if (c == '{') {
                // A bare `{` must start a valid quantifier — the SCANNER enforces
                // this uniformly (a literal brace is written \{).
                if (!QUANTIFIER.matcher(body.substring(i)).find()) {
                    throw subsetErr("bare '{' that is not a quantifier (write \\{)", pattern);
                }
            }
        }
        if (inClass) throw subsetErr("unterminated character class", pattern);
        return new MatchesPattern(flags, body);
    }

    private static ExpressionError subsetErr(String what, String pattern) {
        return err("Matches pattern is outside the pinned regex subset (" + what + "): " + pattern);
    }

    private static boolean isHex(char c) {
        return (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F');
    }

    // The ASCII word-boundary lookarounds. Java's native \b uses a UNICODE
    // word definition on some JDKs (temurin-17 matched é as a word char while
    // JDK 22 did not — the conformance vectors caught the JDK-version
    // divergence), so \b/\B expand to explicit ASCII-word-class lookarounds,
    // which are JDK-independent. Host lookaround in a port's COMPILED form is
    // fine — the subset restriction is on what authors write.
    private static final String WORD = "[0-9A-Za-z_]";
    private static final String B_BOUNDARY =
        "(?:(?<=" + WORD + ")(?!" + WORD + ")|(?<!" + WORD + ")(?=" + WORD + "))";
    private static final String B_NON_BOUNDARY =
        "(?:(?<=" + WORD + ")(?=" + WORD + ")|(?<!" + WORD + ")(?!" + WORD + "))";

    /** The pinned ASCII expansions, plus THIS engine's owed translations:
     * {@code \v} → {@code \x0B} (Java's \v is a class), non-dotAll {@code .} →
     * {@code [^\n]} (Java's . excludes more line terminators than the pin), and
     * {@code \b}/{@code \B} → the ASCII-boundary lookarounds above. */
    private static String expandShorthandClasses(String body, boolean dotAll, boolean multiline) {
        StringBuilder out = new StringBuilder(body.length() + 16);
        boolean inClass = false;
        int n = body.length();
        for (int i = 0; i < n; i++) {
            char c = body.charAt(i);
            if (c == '\\') {
                char e = body.charAt(i + 1); // subset-validated: never trailing
                String expansion = null;
                if (inClass) {
                    switch (e) {
                        case 'd': expansion = "0-9"; break;
                        case 'w': expansion = "0-9A-Za-z_"; break;
                        case 's': expansion = " \\t\\n\\r\\f\\x0B"; break;
                        case 'v': expansion = "\\x0B"; break;
                        default: break;
                    }
                } else {
                    switch (e) {
                        case 'd': expansion = "[0-9]"; break;
                        case 'D': expansion = "[^0-9]"; break;
                        case 'w': expansion = "[0-9A-Za-z_]"; break;
                        case 'W': expansion = "[^0-9A-Za-z_]"; break;
                        case 's': expansion = "[ \\t\\n\\r\\f\\x0B]"; break;
                        case 'S': expansion = "[^ \\t\\n\\r\\f\\x0B]"; break;
                        case 'v': expansion = "\\x0B"; break;
                        case 'b': expansion = B_BOUNDARY; break;
                        case 'B': expansion = B_NON_BOUNDARY; break;
                        default: break;
                    }
                }
                if (expansion != null) out.append(expansion);
                else out.append(c).append(e);
                i++;
                continue;
            }
            if (!inClass && c == '.' && !dotAll) {
                out.append("[^\\n]");
                continue;
            }
            if (!inClass && c == '$' && !multiline) {
                out.append("\\z"); // this engine's own $ also matches before a final line break (runtime#118)
                continue;
            }
            if (!inClass && c == '[') {
                inClass = true;
                out.append(c);
                if (i + 1 < n && body.charAt(i + 1) == '^') out.append(body.charAt(++i));
                // A ] first in a class is one of its characters to this engine, never its end.
                if (i + 1 < n && body.charAt(i + 1) == ']') out.append(body.charAt(++i));
                continue;
            }
            if (inClass && c == ']') inClass = false;
            out.append(c);
        }
        return out.toString();
    }

    /** fn:matches semantics: UNANCHORED. Java's Pattern counts code points natively;
     * case folding adds UNICODE_CASE per the pinned Unicode simple folding. */
    private static boolean matchesPattern(String input, String pattern) {
        return compileMatches(pattern).test(input);
    }

    /**
     * Compile a {@code Matches} pattern once, for testing many inputs against it: the returned
     * test gives exactly what {@link #matches matches(input, pattern)} gives. Compiling refuses
     * exactly what {@code matches} refuses, with the same {@link ExpressionError}, so a pattern
     * outside the pinned subset fails here, never later at a test. The test holds no state
     * between calls, and is safe to share between threads.
     *
     * @throws ExpressionError when the pattern is outside the pinned subset
     */
    public static Predicate<String> compileMatches(String pattern) {
        MatchesPattern parsed = parseMatchesPattern(pattern);
        String flags = parsed.flags();
        String body = parsed.body();
        boolean dotAll = flags.indexOf('s') >= 0;
        int f = 0;
        if (flags.indexOf('i') >= 0) f |= Pattern.CASE_INSENSITIVE | Pattern.UNICODE_CASE;
        if (flags.indexOf('m') >= 0) f |= Pattern.MULTILINE;
        if (dotAll) f |= Pattern.DOTALL;
        Pattern compiled;
        try {
            compiled = Pattern.compile(expandShorthandClasses(body, dotAll, (f & Pattern.MULTILINE) != 0), f);
        } catch (PatternSyntaxException e) {
            throw err("Matches pattern does not compile: " + pattern);
        }
        return input -> compiled.matcher(input).find();
    }

    /**
     * Test {@code input} against {@code pattern} exactly as {@code tx.Matches} evaluates it: the
     * pinned RE2-compatible XSD-regex subset under fn:matches semantics — UNANCHORED, counting
     * code points, with a whole-pattern flag prefix. A pattern outside the subset is an
     * {@link ExpressionError}, never a silent false.
     *
     * <p>For a host engine that evaluates {@code Matches} over its own value domain: it calls
     * this rather than re-implement the dialect, and pre-flights an authored pattern with
     * {@link #validateMatchesPattern}, which applies the same rules. A host testing one pattern
     * many times compiles it once with {@link #compileMatches}.
     *
     * @throws ExpressionError when the pattern is outside the pinned subset
     */
    public static boolean matches(String input, String pattern) {
        return matchesPattern(input, pattern);
    }

    // -- StartsWith: a prefix test of one string by another --------------------

    /**
     * True when {@code input} begins with {@code prefix}, code point by code point, with no case
     * folding and no Unicode normalization, exactly as {@code tx.StartsWith} evaluates two
     * strings. A string holding a lone surrogate isn't well-formed Unicode, and gives false,
     * since the ports' strings can't all hold one.
     *
     * <p>For a host engine that evaluates {@code StartsWith} over its own value domain: it calls
     * this rather than compare the strings itself.
     */
    public static boolean startsWith(String input, String prefix) {
        // On well-formed strings a prefix of UTF-16 code units is a prefix of code points.
        return isWellFormedUnicode(input) && isWellFormedUnicode(prefix) && input.startsWith(prefix);
    }

    /** {@code StartsWith} over the value domain: a predicate, so any operand but a string fails closed. */
    private static boolean startsWithValue(Object a, Object b) {
        return a instanceof String input && b instanceof String prefix && startsWith(input, prefix);
    }

    // -- NameBasedUuid: the RFC 9562 version 5 UUID of a name under a namespace --

    /** The text forms {@code tx.UuidFormat} names: {@code canonical-uuid} and {@code hex-uuid}. */
    public enum UuidFormat { CANONICAL, HEX }

    private static final Map<String, UuidFormat> UUID_FORMATS = Map.of(
        TX + "/canonical-uuid", UuidFormat.CANONICAL,
        TX + "/hex-uuid", UuidFormat.HEX);

    private static final Pattern CANONICAL_UUID_TEXT =
        Pattern.compile("[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}");

    /**
     * The RFC 9562 version 5 UUID of {@code name} under {@code namespace}: SHA-1 over the
     * namespace's 16 bytes and the name's UTF-8 bytes, with the version and variant bits set
     * (section 5.5), as lower-case text in {@code format}. The namespace is a UUID in canonical
     * text, in either case; anything else is an {@link ExpressionError}, as is a name holding a
     * lone surrogate, which has no UTF-8 form every port would agree on.
     *
     * <p>For a host engine that evaluates {@code NameBasedUuid} over its own value domain: it
     * calls this rather than hash a name itself.
     *
     * @throws ExpressionError when the namespace is not a UUID in canonical text, or the name
     *     holds a lone surrogate
     */
    public static String nameBasedUuid(String namespace, String name, UuidFormat format) {
        if (!CANONICAL_UUID_TEXT.matcher(namespace).matches()) {
            throw err("NameBasedUuid requires uuidNamespace to be a UUID in canonical text, got \"" + namespace + "\"");
        }
        if (!isWellFormedUnicode(name)) {
            throw err("NameBasedUuid requires uuidName to be well-formed Unicode, and it holds a lone surrogate");
        }
        MessageDigest sha1;
        try {
            sha1 = MessageDigest.getInstance("SHA-1");
        } catch (NoSuchAlgorithmException e) {
            throw new IllegalStateException("every Java platform must provide the SHA-1 MessageDigest", e);
        }
        sha1.update(HexFormat.of().parseHex(namespace.replace("-", "")));
        sha1.update(name.getBytes(StandardCharsets.UTF_8));
        byte[] uuid = Arrays.copyOf(sha1.digest(), 16);
        uuid[6] = (byte) ((uuid[6] & 0x0f) | 0x50);
        uuid[8] = (byte) ((uuid[8] & 0x3f) | 0x80);
        String hex = HexFormat.of().formatHex(uuid);
        return switch (format) {
            case HEX -> hex;
            case CANONICAL -> hex.substring(0, 8) + "-" + hex.substring(8, 12) + "-" + hex.substring(12, 16)
                + "-" + hex.substring(16, 20) + "-" + hex.substring(20);
        };
    }

    private static boolean isWellFormedUnicode(String s) {
        for (int i = 0; i < s.length(); i++) {
            char unit = s.charAt(i);
            if (Character.isLowSurrogate(unit)) return false;
            if (Character.isHighSurrogate(unit)) {
                if (i + 1 >= s.length() || !Character.isLowSurrogate(s.charAt(i + 1))) return false;
                i++;
            }
        }
        return true;
    }

    /** The form a {@code NameBasedUuid} node's {@code uuidFormat} names: canonical where it's absent. */
    private static UuidFormat uuidFormatOf(Map<String, Object> node) {
        if (!node.containsKey("uuidFormat")) return UuidFormat.CANONICAL;
        Object named = node.get("uuidFormat");
        UuidFormat format = named instanceof String ? UUID_FORMATS.get(named) : null;
        if (format == null) {
            throw err("NameBasedUuid uuidFormat must be " + TX + "/canonical-uuid or " + TX + "/hex-uuid, got "
                + (named instanceof String ? "\"" + named + "\"" : String.valueOf(named)));
        }
        return format;
    }

    private static String foldNameBasedUuid(Map<String, Object> node, Object uuidNamespace, Object uuidName) {
        if (!(uuidNamespace instanceof String)) {
            throw err("NameBasedUuid requires a string uuidNamespace, got " + kindOf(uuidNamespace));
        }
        if (!(uuidName instanceof String)) {
            throw err("NameBasedUuid requires a string uuidName, got " + kindOf(uuidName));
        }
        return nameBasedUuid((String) uuidNamespace, (String) uuidName, uuidFormatOf(node));
    }

    // -- EpochMilliseconds and EpochDays: a date-time or a date read as a whole count since
    //    1970-01-01, so the numeric comparisons order it (1.4.0) ----------------

    // XSD 1.1 Part 2's own expressions for the lexical forms (3.3.7, 3.3.9), with the fields captured.
    // Matched by matches(), whole: a find() would let a $ stop before a final newline.
    private static final Pattern XSD_DATE_TIME = Pattern.compile(
        "(-?)([1-9][0-9]{3,}|0[0-9]{3})-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])"
            + "T(?:([01][0-9]|2[0-3]):([0-5][0-9]):([0-5][0-9])(?:\\.([0-9]+))?|24:00:00(?:\\.0+)?)"
            + "(Z|[+-](?:(?:0[0-9]|1[0-3]):[0-5][0-9]|14:00))?");
    private static final Pattern XSD_DATE = Pattern.compile(
        "(-?)([1-9][0-9]{3,}|0[0-9]{3})-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])"
            + "(Z|[+-](?:(?:0[0-9]|1[0-3]):[0-5][0-9]|14:00))?");

    /** The largest count every port's number holds exactly, with every whole value below it. */
    private static final long MAX_EXACT_COUNT = (1L << 53) - 1;
    // A year of more digits names a count past MAX_EXACT_COUNT, so it's refused before any arithmetic, which keeps
    // civilDays' 64-bit integers from overflowing.
    private static final int MAX_YEAR_DIGITS = 15;
    private static final long MILLISECONDS_PER_DAY = 86_400_000L;
    // No instant within MAX_EXACT_COUNT milliseconds, at any zone, has a day count further from zero, so one that is
    // is refused before it's multiplied: in 64 bits, 10522000000-01-01 would otherwise wrap to a count in range.
    private static final long MAX_MILLISECOND_DAYS = MAX_EXACT_COUNT / MILLISECONDS_PER_DAY + 1;

    /**
     * The instant an {@code xsd:dateTime} names, as the whole milliseconds since
     * 1970-01-01T00:00:00Z, exactly as {@code tx.EpochMilliseconds} evaluates one. It must carry
     * a time zone; a fraction of a second finer than a millisecond is floored; {@code 24:00:00}
     * is the next day's first instant. Anything outside the lexical form, a day its month lacks,
     * or a count past 2^53 - 1 is an {@link ExpressionError}.
     *
     * <p>For a host engine that evaluates {@code EpochMilliseconds} over its own value domain: it
     * calls this rather than parse a date-time itself.
     *
     * @throws ExpressionError when the text is outside the lexical form, carries no time zone,
     *     names a day its month lacks, or counts past 2^53 - 1
     */
    public static double epochMilliseconds(String text) {
        String op = "EpochMilliseconds";
        java.util.regex.Matcher m = XSD_DATE_TIME.matcher(text);
        if (!m.matches()) throw err(op + " requires an xsd:dateTime in its lexical form, got \"" + text + "\"");
        String zone = m.group(9);
        if (zone == null) {
            throw err(op + " requires an xsd:dateTime with a time zone, since the instant of one without is"
                + " indeterminate, got \"" + text + "\"");
        }
        long days = civilDays(op, text, m.group(1), m.group(2), m.group(3), m.group(4));
        if (days > MAX_MILLISECOND_DAYS || days < -MAX_MILLISECOND_DAYS) throw countOutOfRange(op, text);
        String hour = m.group(5);
        long secondOfDay = hour == null ? 86_400
            : Long.parseLong(hour) * 3_600 + Long.parseLong(m.group(6)) * 60 + Long.parseLong(m.group(7));
        String fraction = m.group(8);
        long millisecond = fraction == null ? 0 : Long.parseLong((fraction + "00").substring(0, 3));
        long count = days * MILLISECONDS_PER_DAY + secondOfDay * 1_000 + millisecond - zoneMinutes(zone) * 60_000;
        return exactCount(op, text, count);
    }

    /**
     * The calendar day an {@code xsd:date} names, as the whole days since 1970-01-01, exactly as
     * {@code tx.EpochDays} evaluates one. A time zone it carries is read and ignored. Anything
     * outside the lexical form, a day its month lacks, or a count past 2^53 - 1 is an
     * {@link ExpressionError}.
     *
     * <p>For a host engine that evaluates {@code EpochDays} over its own value domain: it calls
     * this rather than parse a date itself.
     *
     * @throws ExpressionError when the text is outside the lexical form, names a day its month
     *     lacks, or counts past 2^53 - 1
     */
    public static double epochDays(String text) {
        String op = "EpochDays";
        java.util.regex.Matcher m = XSD_DATE.matcher(text);
        if (!m.matches()) throw err(op + " requires an xsd:date in its lexical form, got \"" + text + "\"");
        return exactCount(op, text, civilDays(op, text, m.group(1), m.group(2), m.group(3), m.group(4)));
    }

    /** Days since 1970-01-01 of a proleptic Gregorian date, year 0 being 1 BCE, once its day is one its month has. */
    private static long civilDays(String op, String text, String sign, String yearDigits, String month, String day) {
        if (yearDigits.length() > MAX_YEAR_DIGITS) throw countOutOfRange(op, text);
        long year = sign.equals("-") ? -Long.parseLong(yearDigits) : Long.parseLong(yearDigits);
        int mo = Integer.parseInt(month);
        int d = Integer.parseInt(day);
        if (d > daysInMonth(year, mo)) throw err(op + " requires a day its month has, got \"" + text + "\"");
        // Howard Hinnant's days_from_civil: a year counted from March, in 400-year eras of 146097 days.
        // Java's / truncates toward zero, so a negative year steps back 399 to floor its era.
        long y = mo <= 2 ? year - 1 : year;
        long era = (y >= 0 ? y : y - 399) / 400;
        long yearOfEra = y - era * 400;
        long dayOfYear = (153 * ((mo + 9) % 12) + 2) / 5 + d - 1;
        long dayOfEra = yearOfEra * 365 + yearOfEra / 4 - yearOfEra / 100 + dayOfYear;
        return era * 146_097 + dayOfEra - 719_468;
    }

    private static int daysInMonth(long year, int month) {
        if (month == 2) return year % 4 == 0 && (year % 100 != 0 || year % 400 == 0) ? 29 : 28;
        return month == 4 || month == 6 || month == 9 || month == 11 ? 30 : 31;
    }

    /** A time zone's offset from UTC in minutes: the local time is UTC plus it. */
    private static long zoneMinutes(String zone) {
        if (zone.equals("Z")) return 0;
        long minutes = Long.parseLong(zone.substring(1, 3)) * 60 + Long.parseLong(zone.substring(4, 6));
        return zone.charAt(0) == '-' ? -minutes : minutes;
    }

    private static double exactCount(String op, String text, long count) {
        if (count > MAX_EXACT_COUNT || count < -MAX_EXACT_COUNT) throw countOutOfRange(op, text);
        return (double) count;
    }

    private static ExpressionError countOutOfRange(String op, String text) {
        return err(op + " counts \"" + text + "\" past 2^53 - 1 from 1970, beyond which a number no longer holds"
            + " every whole value");
    }

    private static double foldEpochCount(String typ, Object source) {
        String op = typ.equals(EPOCH_MILLISECONDS) ? "EpochMilliseconds" : "EpochDays";
        if (!(source instanceof String text)) {
            throw err(op + " requires a string temporalSource, got " + kindOf(source));
        }
        return typ.equals(EPOCH_MILLISECONDS) ? epochMilliseconds(text) : epochDays(text);
    }

    // -- UriPublisher, UriPackage and UriName: a reference's three segments (1.5.0). UriVersion
    //    is left to a host engine: a kernel ref is versionless, so it could only ever answer the
    //    empty string, and an expression using it would look checked and pass every value ----

    /** The operand each reads its source from, as {@code transformations} names it. */
    private static final Map<String, String> URI_SEGMENT_OPERAND = Map.of(
        URI_PUBLISHER, "uriPublisherOf",
        URI_PACKAGE, "uriPackageOf",
        URI_NAME, "uriNameOf");

    /** A reference's three segments. {@code package} is a Java keyword, so the package's is {@code packageName}. */
    public record UriSegments(String publisher, String packageName, String name) {}

    /**
     * A reference's publisher, package and local name, exactly as {@code tx.UriPublisher},
     * {@code tx.UriPackage} and {@code tx.UriName} read a ref: its canonical versionless URI split
     * at its two {@code /}. A URI that isn't {@code publisher/package/name}, with three non-empty
     * segments and no version on its package, is an {@link ExpressionError}.
     *
     * <p>For a host engine that evaluates the three over its own value domain: it calls this
     * rather than split a URI itself.
     *
     * @throws ExpressionError when the URI isn't {@code publisher/package/name}, with three
     *     non-empty segments and no version on its package
     */
    public static UriSegments uriSegments(String uri) {
        return segmentsOf("uriSegments", uri);
    }

    private static UriSegments segmentsOf(String op, String uri) {
        // A limit of -1, since split otherwise drops trailing empty segments, and "a/b/" would pass as "a/b".
        String[] segments = uri.split("/", -1);
        if (segments.length != 3 || segments[0].isEmpty() || segments[1].isEmpty() || segments[2].isEmpty()
            || segments[1].contains("@")) {
            throw err(op + " requires a reference of the form publisher/package/name, with no version, got \""
                + uri + "\"");
        }
        return new UriSegments(segments[0], segments[1], segments[2]);
    }

    private static Object foldUriSegment(String typ, Object source) {
        if (!(source instanceof Ref ref)) return new ArrayList<>();
        switch (typ) {
            case URI_PUBLISHER: return segmentsOf("UriPublisher", ref.uri).publisher();
            case URI_PACKAGE: return segmentsOf("UriPackage", ref.uri).packageName();
            default: return segmentsOf("UriName", ref.uri).name();
        }
    }

    // -- Concat (1.6.0), for a host engine: the kernel leaves Concat to the host, whose binding
    //    evaluates each part and hands the values here ---------------------------------------

    /** One part of a {@code Concat}, as a host evaluated it: the part's node type, and its value. */
    public record ConcatPart(String type, Object value) {}

    /**
     * {@code Concat}'s parts' values, in order, as one list. A list part adds its elements, one
     * level, and any other value adds itself. A URI segment of a source that isn't a ref has no
     * value, and a part with no value is an error; every other empty list adds nothing, as a
     * {@code When} with no {@code elseBuild} does by design.
     *
     * @throws ExpressionError when a UriPublisher, UriPackage or UriName part's value is the empty list
     */
    public static List<Object> concat(List<ConcatPart> parts) {
        List<Object> out = new ArrayList<>();
        for (int index = 0; index < parts.size(); index++) {
            ConcatPart part = parts.get(index);
            if (URI_SEGMENT_OPERAND.containsKey(part.type()) && part.value() instanceof List<?> none && none.isEmpty()) {
                throw err("Concat: part " + index + " (" + part.type() + ") has no value: its source isn't a reference. "
                    + "A part that may be absent must say so: wrap it in a When, or give it a Fallback.");
            }
            if (part.value() instanceof List<?> items) out.addAll(items);
            else out.add(part.value());
        }
        return out;
    }

    // -- Normalize (1.9.0), for a host engine: the kernel leaves Normalize to the host, whose
    //    binding evaluates its source and hands the text here --------------------------------

    /** The four kinds {@code tx.NormalizeKind} names. */
    public enum NormalizeKind {
        TRIM_END("trim-end"), TO_UPPER("to-upper"), TO_LOWER("to-lower"), FIRST_CHAR("first-char");

        private final String localName;

        NormalizeKind(String localName) { this.localName = localName; }

        /** The kind's local name in {@code tx.NormalizeKind}, such as {@code trim-end}. */
        public String localName() { return localName; }

        /**
         * The kind whose local name in {@code tx.NormalizeKind} is {@code localName}.
         *
         * @throws ExpressionError when it is none of {@code trim-end}, {@code to-upper},
         *     {@code to-lower} or {@code first-char}
         */
        public static NormalizeKind of(String localName) {
            for (NormalizeKind kind : values()) if (kind.localName.equals(localName)) return kind;
            throw err("Normalize: unknown kind " + (localName == null ? "null" : "\"" + localName + "\"")
                + ", which is one of trim-end, to-upper, to-lower or first-char");
        }
    }

    /**
     * The code points with Unicode's {@code White_Space} property, every one in the BMP. Never
     * Java's own trim: {@code String.strip} reads {@code Character.isWhitespace}, which leaves
     * U+0085, U+00A0, U+2007 and U+202F, and strips U+001C to U+001F.
     */
    private static final Set<Character> WHITE_SPACE = Set.of(
        '\u0009', '\n', '\u000B', '\u000C', '\r', '\u0020', '\u0085', '\u00A0', '\u1680',
        '\u2000', '\u2001', '\u2002', '\u2003', '\u2004', '\u2005', '\u2006', '\u2007', '\u2008', '\u2009', '\u200A',
        '\u2028', '\u2029', '\u202F', '\u205F', '\u3000');

    /** The Word_Break MidLetter, MidNumLet and Single_Quote code points, which are Case_Ignorable whatever their category. */
    private static final Set<Integer> WORD_BREAK_CASE_IGNORABLE = Set.of(
        0x0027, 0x002E, 0x003A, 0x00B7, 0x0387, 0x055F, 0x05F4, 0x2018, 0x2019, 0x2024, 0x2027,
        0xFE13, 0xFE52, 0xFE55, 0xFF07, 0xFF0E, 0xFF1A);

    private static final char CAPITAL_SIGMA = '\u03A3';

    /**
     * {@code Normalize}'s value for {@code text}, as every port gives it:
     * <ul>
     *   <li>{@code TRIM_END} strips trailing code points with Unicode's {@code White_Space} property;</li>
     *   <li>{@code TO_UPPER} and {@code TO_LOWER} are Unicode's full default case mappings, with no
     *       locale, {@code TO_LOWER} with {@code Final_Sigma}, so {@code ß} uppercases to {@code SS}
     *       and a word-final {@code Σ} lowercases to {@code ς};</li>
     *   <li>{@code FIRST_CHAR} is the first code point, or the empty text.</li>
     * </ul>
     *
     * <p>For a host engine that evaluates {@code Normalize} over its own value domain: it calls
     * this rather than a language's own string functions, which each read a character, a case
     * and whitespace their own way.
     *
     * @throws ExpressionError when {@code text} holds a lone surrogate, which isn't well-formed Unicode
     */
    public static String normalize(String text, NormalizeKind kind) {
        if (!isWellFormedUnicode(text)) {
            throw err("Normalize requires well-formed Unicode text, and it holds a lone surrogate");
        }
        return switch (kind) {
            case TRIM_END -> trimEnd(text);
            case TO_UPPER -> text.toUpperCase(Locale.ROOT);
            case TO_LOWER -> toLowerWithFinalSigma(text);
            case FIRST_CHAR -> text.isEmpty() ? "" : text.substring(0, Character.charCount(text.codePointAt(0)));
        };
    }

    private static String trimEnd(String text) {
        // Every White_Space code point is in the BMP, so one code unit is one code point here.
        int end = text.length();
        while (end > 0 && WHITE_SPACE.contains(text.charAt(end - 1))) end--;
        return text.substring(0, end);
    }

    /**
     * Java's own Final_Sigma reads word boundaries rather than Case_Ignorable, so {@code "Α1Σ"}
     * gives {@code ς} there. So each {@code Σ} is decided here, and the text between lowercases
     * with {@code Locale.ROOT}, where no other condition of SpecialCasing applies.
     */
    private static String toLowerWithFinalSigma(String text) {
        StringBuilder out = new StringBuilder(text.length());
        int from = 0;
        for (int sigma = text.indexOf(CAPITAL_SIGMA); sigma >= 0; sigma = text.indexOf(CAPITAL_SIGMA, from)) {
            out.append(text.substring(from, sigma).toLowerCase(Locale.ROOT));
            out.append(casedBefore(text, sigma) && !casedAfter(text, sigma + 1) ? '\u03C2' : '\u03C3');
            from = sigma + 1;
        }
        return out.append(text.substring(from).toLowerCase(Locale.ROOT)).toString();
    }

    // A code point both cased and case-ignorable, such as U+02B0, is skipped as case-ignorable, as
    // ICU, CPython and every other port read it, so the first code point that isn't decides.
    private static boolean casedBefore(String text, int end) {
        for (int i = end; i > 0; ) {
            int c = text.codePointBefore(i);
            if (!isCaseIgnorable(c)) return isCased(c);
            i -= Character.charCount(c);
        }
        return false;
    }

    private static boolean casedAfter(String text, int start) {
        for (int i = start; i < text.length(); ) {
            int c = text.codePointAt(i);
            if (!isCaseIgnorable(c)) return isCased(c);
            i += Character.charCount(c);
        }
        return false;
    }

    /** Java's isLowerCase and isUpperCase read Other_Lowercase and Other_Uppercase too, as Cased does. */
    private static boolean isCased(int c) {
        return Character.isLowerCase(c) || Character.isUpperCase(c) || Character.isTitleCase(c);
    }

    private static boolean isCaseIgnorable(int c) {
        return switch (Character.getType(c)) {
            case Character.NON_SPACING_MARK, Character.ENCLOSING_MARK, Character.FORMAT,
                Character.MODIFIER_LETTER, Character.MODIFIER_SYMBOL -> true;
            default -> WORD_BREAK_CASE_IGNORABLE.contains(c);
        };
    }

    // -- ordered comparisons (unchanged from v1) ------------------------------

    private static <C> String identityOf(Map<String, Object> node, C ctx, EvalOptions<C> opts) {
        String typ = typeOf(node);
        if (typ.equals(URI_LITERAL)) {
            Object s = node.get("refTo");
            if (!(s instanceof String) || ((String) s).isEmpty()) throw err("UriLiteral is missing refTo");
            return (String) s;
        }
        if (opts == null || opts.resolveRef == null) {
            throw err("No resolveRef supplied for identity leaf '" + typ + "'");
        }
        return opts.resolveRef.resolve(node, ctx);
    }

    private static <C> Object[] foldOrdered(Map<String, Object> node, String typ, C ctx, EvalOptions<C> opts) {
        Object viaRaw = node.get("viaProperty");
        if (!(viaRaw instanceof String) || ((String) viaRaw).isEmpty()) throw err(typ + " is missing viaProperty");
        String via = (String) viaRaw;
        String left = identityOf(operand(node, typ, "compareLeft"), ctx, opts);
        String right = identityOf(operand(node, typ, "compareRight"), ctx, opts);
        Map<String, List<String>> closure = (opts == null || opts.closures == null) ? null : opts.closures.get(via);
        if (closure == null) throw err("No closure supplied for ordering property '" + via + "'");
        double value;
        if (left.equals(right)) {
            value = bool(typ.equals(IS_AT_LEAST));
        } else {
            List<String> reach = closure.get(left);
            value = bool(reach != null && reach.contains(right));
        }
        return new Object[] { value, left, right };
    }

    // -- dispatch -------------------------------------------------------------

    private static final class Arity {
        final String kind; final String a; final String b; final String c;
        Arity(String kind, String a, String b, String c) { this.kind = kind; this.a = a; this.b = b; this.c = c; }
    }

    private static final Arity ARITH = new Arity("binary", "arithLeft", "arithRight", null);
    private static final Arity COMPARE = new Arity("binary", "compareLeft", "compareRight", null);
    private static final Arity VALUE = new Arity("unary", "value", null, null);
    private static final Arity OPERANDS = new Arity("nary", "operands", null, null);
    private static final Arity CLIP = new Arity("ternary", "clipValue", "clipLower", "clipUpper");

    /** Operand shape per operator, derived from the tx superclass hierarchy: BinaryArithmetic →
     * arithLeft/Right; UnaryNumericOp → value; BinaryComparison → compareLeft/Right; BooleanLogic →
     * the operands list; Clip ternary. ({@code Not} is a direct Expression subclass with boolean,
     * not numeric-unary, semantics — dispatched by name, not via this table.) */
    private static final Map<String, Arity> OPERATOR_ARITY = Map.ofEntries(
        Map.entry(TX + "/Add", ARITH), Map.entry(TX + "/Subtract", ARITH),
        Map.entry(TX + "/Multiply", ARITH), Map.entry(TX + "/Divide", ARITH),
        Map.entry(MATH + "/Power", ARITH), Map.entry(MATH + "/Modulo", ARITH),
        Map.entry(MATH + "/Minimum", ARITH), Map.entry(MATH + "/Maximum", ARITH),
        Map.entry(TX + "/Abs", VALUE), Map.entry(TX + "/Negate", VALUE),
        Map.entry(MATH + "/Exp", VALUE), Map.entry(MATH + "/Ln", VALUE),
        Map.entry(MATH + "/Log10", VALUE), Map.entry(MATH + "/Sqrt", VALUE),
        Map.entry(MATH + "/Floor", VALUE), Map.entry(MATH + "/Ceil", VALUE),
        Map.entry(MATH + "/Round", VALUE), Map.entry(MATH + "/Sign", VALUE),
        Map.entry(TX + "/Equals", COMPARE), Map.entry(TX + "/GreaterThan", COMPARE),
        Map.entry(TX + "/LessThan", COMPARE), Map.entry(TX + "/GreaterThanOrEqual", COMPARE),
        Map.entry(TX + "/LessThanOrEqual", COMPARE), Map.entry(STARTS_WITH, COMPARE),
        Map.entry(TX + "/And", OPERANDS), Map.entry(TX + "/Or", OPERANDS),
        Map.entry(MATH + "/Clip", CLIP));

    private static Arity operatorArity(String typ) {
        return OPERATOR_ARITY.get(typ);
    }

    private static double unary(String typ, double x) {
        switch (typ) {
            case TX + "/Abs": return Math.abs(x);
            case TX + "/Negate": return -x;
            case MATH + "/Exp": return Math.exp(x);
            case MATH + "/Ln": requireDomain(x > 0, "Ln of a non-positive number"); return Math.log(x);
            case MATH + "/Log10": requireDomain(x > 0, "Log10 of a non-positive number"); return Math.log10(x);
            case MATH + "/Sqrt": requireDomain(x >= 0, "Sqrt of a negative number"); return Math.sqrt(x);
            case MATH + "/Floor": return Math.floor(x);
            case MATH + "/Ceil": return Math.ceil(x);
            case MATH + "/Round": return roundHalfAway(x);
            case MATH + "/Sign": return Math.signum(x);
            default: throw err("No unary primitive for " + typ);
        }
    }

    private static double binaryArith(String typ, double a, double b) {
        switch (typ) {
            case TX + "/Add": return a + b;
            case TX + "/Subtract": return a - b;
            case TX + "/Multiply": return a * b;
            case TX + "/Divide": requireDomain(b != 0, "Divide by zero"); return a / b;
            case MATH + "/Power": return Math.pow(a, b);
            case MATH + "/Modulo": return flooredMod(a, b);
            case MATH + "/Minimum": return Math.min(a, b);
            case MATH + "/Maximum": return Math.max(a, b);
            default: throw err("No arithmetic primitive for " + typ);
        }
    }

    private static boolean isOrderComparison(String typ) {
        return typ.equals(TX + "/GreaterThan") || typ.equals(TX + "/LessThan")
            || typ.equals(TX + "/GreaterThanOrEqual") || typ.equals(TX + "/LessThanOrEqual");
    }

    private static double binaryOrder(String typ, double a, double b) {
        switch (typ) {
            case TX + "/GreaterThan": return bool(a > b);
            case TX + "/LessThan": return bool(a < b);
            case TX + "/GreaterThanOrEqual": return bool(a >= b);
            case TX + "/LessThanOrEqual": return bool(a <= b);
            default: throw err("No ordering primitive for " + typ);
        }
    }

    /** IteratingExpression operators: {@code source} + {@code loopVar} + the body operand. */
    private static final Map<String, String> ITERATOR_BODY = Map.of(
        TX + "/ForEach", "emit",
        TX + "/ListMap", "mapBody",
        TX + "/Filter", "predicate");

    private static String iteratorBody(String typ) {
        return ITERATOR_BODY.get(typ);
    }

    /** ListSourcedExpression / ListAggregate operators: one {@code source} operand, evaluated as a
     * list (a scalar source promotes to a one-element list; an empty list is absence). Each is
     * folded by {@code listFold}. */
    private static final Set<String> LIST_FOLDS = Set.of(
        TX + "/Count", TX + "/Sum", TX + "/Min", TX + "/Max",
        TX + "/Average", TX + "/Median", TX + "/Join", TX + "/Reverse");

    private static boolean isListFold(String typ) {
        return LIST_FOLDS.contains(typ);
    }

    @SuppressWarnings("unchecked")
    private static Object listFold(String typ, List<Object> items, Map<String, Object> node) {
        String name = typ.substring(typ.lastIndexOf('/') + 1);
        switch (typ) {
            case TX + "/Count": return (double) items.size();
            case TX + "/Sum": {
                double total = 0;
                for (Object el : items) total += requireNum(el, "Sum");
                return total;
            }
            case TX + "/Min": case TX + "/Max": {
                if (items.isEmpty()) throw err(name + " on an empty list is undefined; guard with IsSet");
                double best = requireNum(items.get(0), name);
                for (Object el : items.subList(1, items.size())) {
                    double v = requireNum(el, name);
                    if ((name.equals("Min") && v < best) || (name.equals("Max") && v > best)) best = v;
                }
                return best;
            }
            case TX + "/Average": {
                if (items.isEmpty()) throw err("Average on an empty list is undefined; guard with IsSet");
                double total = 0;
                for (Object el : items) total += requireNum(el, "Average");
                return total / items.size();
            }
            case TX + "/Median": {
                if (items.isEmpty()) throw err("Median on an empty list is undefined; guard with IsSet");
                double[] nums = new double[items.size()];
                for (int i = 0; i < nums.length; i++) nums[i] = requireNum(items.get(i), "Median");
                java.util.Arrays.sort(nums);
                int middle = nums.length / 2;
                return nums.length % 2 == 1 ? nums[middle] : (nums[middle - 1] + nums[middle]) / 2;
            }
            case TX + "/Join": {
                Object sepRaw = node.get("separator");
                String sep = sepRaw instanceof String ? (String) sepRaw : "";
                StringBuilder sb = new StringBuilder();
                for (int i = 0; i < items.size(); i++) {
                    if (i > 0) sb.append(sep);
                    sb.append(joinElement(items.get(i)));
                }
                return sb.toString();
            }
            case TX + "/Reverse": {
                List<Object> out = new ArrayList<>(items);
                java.util.Collections.reverse(out);
                return out;
            }
            default: throw err("No list fold for " + typ);
        }
    }

    private static Boolean kindPredicate(String typ, Object v) {
        switch (typ) {
            case TX + "/IsString": return v instanceof String;
            case TX + "/IsNumber": return v instanceof Double;
            case TX + "/IsReference": return v instanceof Ref;
            case TX + "/IsList": return v instanceof List;
            default: return null;
        }
    }

    /** KindPredicate operators the kernel can answer over ITS value domain (each answered by
     * {@code kindPredicate}). {@code IsBoolean} and {@code IsEmbedded} name kinds that exist only in
     * a host object model (booleans are 1/0 numbers here; embedded nodes never enter the kernel),
     * so they are NOT dispatch entries — they fall through to the caller's resolve, where the host
     * answers with full fidelity. */
    private static final Set<String> KIND_PREDICATES = Set.of(
        TX + "/IsString", TX + "/IsNumber", TX + "/IsReference", TX + "/IsList");

    private static boolean isKindPredicate(String typ) {
        return KIND_PREDICATES.contains(typ);
    }

    // -- the kernel's node classes --------------------------------------------

    /** Every node class the fold answers itself: its tables, the operators it dispatches by
     * name, and its literals. Built once, from the tables above. */
    private static final Set<String> KERNEL_NODE_CLASSES;
    static {
        Set<String> classes = new LinkedHashSet<>();
        classes.addAll(OPERATOR_ARITY.keySet());
        classes.addAll(LIST_FOLDS);
        classes.addAll(ITERATOR_BODY.keySet());
        classes.addAll(KIND_PREDICATES);
        Collections.addAll(classes,
            NOT, IS_AT_LEAST, DOMINATES, CONTAINS, IS_SET, LIST_ITEM_AT, MATCHES, NAME_BASED_UUID,
            EPOCH_MILLISECONDS, EPOCH_DAYS, URI_PUBLISHER, URI_PACKAGE, URI_NAME,
            INTEGER_LITERAL, DECIMAL_LITERAL, BOOLEAN_LITERAL, STRING_LITERAL, URI_LITERAL);
        KERNEL_NODE_CLASSES = Collections.unmodifiableSet(classes);
    }

    /**
     * True when the kernel folds a node of class {@code typeUri} (a canonical versionless URI)
     * itself — an operator or a literal. False for everything {@link #evaluate} hands to the
     * caller's {@code resolve}: a binding ({@code tx.VarRef}; the kernel binds only its own
     * iterators' loop variables), a graph read ({@code tx.PropertyRead}), a domain leaf, and any
     * expression class only a host engine implements.
     *
     * <p>A host that compiles authored expressions checks a tree against this — every node
     * either {@code evaluates}, or is a leaf the host resolves — instead of probing
     * {@code evaluate} class by class. Pinned across ports by
     * {@code expression-surface-vectors.json}.
     */
    public static boolean evaluates(String typeUri) {
        return KERNEL_NODE_CLASSES.contains(typeUri);
    }

    // -- the fold -------------------------------------------------------------

    private static final class Frame {
        final String name; final Object value;
        Frame(String name, Object value) { this.name = name; this.value = value; }
    }

    private static Object boundValue(List<Frame> frames, String name) {
        for (int i = frames.size() - 1; i >= 0; i--) {
            if (frames.get(i).name.equals(name)) return frames.get(i).value;
        }
        return null;
    }

    /** Evaluate an expression tree to a value (no ordered-comparison context). */
    public static <C> Object evaluate(Map<String, Object> node, C ctx, Resolve<C> resolve) {
        return evaluate(node, ctx, resolve, null);
    }

    /** Evaluate with ordered-comparison context. */
    public static <C> Object evaluate(Map<String, Object> node, C ctx, Resolve<C> resolve, EvalOptions<C> options) {
        return go(node, ctx, resolve, options, new ArrayList<>());
    }

    @SuppressWarnings("unchecked")
    private static <C> List<Object> sourceList(Map<String, Object> node, String typ, C ctx, Resolve<C> resolve,
                                               EvalOptions<C> options, List<Frame> frames) {
        Object v = go(operand(node, typ, "source"), ctx, resolve, options, frames);
        if (v instanceof List) return (List<Object>) v;
        List<Object> one = new ArrayList<>(1);
        one.add(v);
        return one;
    }

    @SuppressWarnings("unchecked")
    private static <C> Object go(Map<String, Object> node, C ctx, Resolve<C> resolve,
                                 EvalOptions<C> options, List<Frame> frames) {
        String typ = typeOf(node);

        Arity ar = operatorArity(typ);
        if (ar != null) {
            switch (ar.kind) {
                case "unary": {
                    Object x = go(operand(node, typ, ar.a), ctx, resolve, options, frames);
                    return unary(typ, requireNum(x, typ));
                }
                case "binary": {
                    Object a = go(operand(node, typ, ar.a), ctx, resolve, options, frames);
                    Object b = go(operand(node, typ, ar.b), ctx, resolve, options, frames);
                    if (typ.equals(TX + "/Equals")) return bool(valuesEqual(a, b));
                    if (typ.equals(STARTS_WITH)) return bool(startsWithValue(a, b));
                    if (isOrderComparison(typ)) {
                        // Predicate: non-numeric operands fail CLOSED.
                        if (!(a instanceof Double) || !(b instanceof Double)) return 0.0;
                        return binaryOrder(typ, (Double) a, (Double) b);
                    }
                    return binaryArith(typ, requireNum(a, typ), requireNum(b, typ));
                }
                case "nary": {
                    Object itemsRaw = node.get(ar.a);
                    if (!(itemsRaw instanceof List)) throw err(typ + " expects an '" + ar.a + "' list");
                    boolean isAnd = typ.equals(TX + "/And");
                    for (Object item : (List<Object>) itemsRaw) {
                        boolean v = truthy(requireNum(go((Map<String, Object>) item, ctx, resolve, options, frames), typ));
                        if (isAnd && !v) return 0.0;
                        if (!isAnd && v) return 1.0;
                    }
                    return bool(isAnd);
                }
                default: { // ternary — only Clip today.
                    double v = requireNum(go(operand(node, typ, ar.a), ctx, resolve, options, frames), typ);
                    double lo = requireNum(go(operand(node, typ, ar.b), ctx, resolve, options, frames), typ);
                    double hi = requireNum(go(operand(node, typ, ar.c), ctx, resolve, options, frames), typ);
                    return Math.min(Math.max(v, lo), hi);
                }
            }
        }

        if (typ.equals(NOT)) {
            Object x = go(operand(node, typ, "operand"), ctx, resolve, options, frames);
            return bool(!truthy(requireNum(x, typ)));
        }

        if (typ.equals(IS_AT_LEAST) || typ.equals(DOMINATES)) {
            return foldOrdered(node, typ, ctx, options)[0];
        }

        if (isListFold(typ)) {
            return listFold(typ, sourceList(node, typ, ctx, resolve, options, frames), node);
        }

        String bodyKey = iteratorBody(typ);
        if (bodyKey != null) {
            Object loopVarRaw = node.get("loopVar");
            if (!(loopVarRaw instanceof String) || ((String) loopVarRaw).isEmpty()) throw err(typ + " is missing loopVar");
            String loopVar = (String) loopVarRaw;
            List<Object> items = sourceList(node, typ, ctx, resolve, options, frames);
            Map<String, Object> body = operand(node, typ, bodyKey);
            List<Object> out = new ArrayList<>();
            for (Object el : items) {
                frames.add(new Frame(loopVar, el));
                Object v;
                try {
                    v = go(body, ctx, resolve, options, frames);
                } finally {
                    frames.remove(frames.size() - 1);
                }
                if (typ.equals(TX + "/Filter")) {
                    if (truthy(requireNum(v, "Filter predicate"))) out.add(el);
                } else if (typ.equals(TX + "/ForEach")) {
                    // Flatten one level; an empty list contributes nothing.
                    if (v instanceof List) out.addAll((List<Object>) v);
                    else out.add(v);
                } else {
                    out.add(v);
                }
            }
            return out;
        }

        if (typ.equals(CONTAINS)) {
            Object hay = go(operand(node, typ, "haystack"), ctx, resolve, options, frames);
            Object needle = go(operand(node, typ, "needle"), ctx, resolve, options, frames);
            List<Object> items = hay instanceof List ? (List<Object>) hay : java.util.Collections.singletonList(hay);
            for (Object el : items) {
                if (valuesEqual(el, needle)) return 1.0;
            }
            return 0.0;
        }

        if (typ.equals(IS_SET)) {
            return bool(isSet(go(operand(node, typ, "checkExpr"), ctx, resolve, options, frames)));
        }

        if (typ.equals(LIST_ITEM_AT)) {
            List<Object> items = sourceList(node, typ, ctx, resolve, options, frames);
            Object idx = go(operand(node, typ, "itemIndex"), ctx, resolve, options, frames);
            if (!(idx instanceof Double) || ((Double) idx).isInfinite() || (Double) idx != Math.floor((Double) idx) || (Double) idx < 0) {
                throw err("ListItemAt itemIndex must be a non-negative integer");
            }
            int i = (int) (double) (Double) idx;
            // Past the end is ABSENCE (the empty list); guard with IsSet.
            return i < items.size() ? items.get(i) : new ArrayList<>();
        }

        if (typ.equals(MATCHES)) {
            Object src = go(operand(node, typ, "matchSource"), ctx, resolve, options, frames);
            if (!(src instanceof String)) throw err("Matches requires a string matchSource, got " + kindOf(src));
            Object pattern = node.get("pattern");
            if (!(pattern instanceof String)) throw err("Matches is missing pattern");
            return bool(matchesPattern((String) src, (String) pattern));
        }

        if (typ.equals(NAME_BASED_UUID)) {
            Object uuidNamespace = go(operand(node, typ, "uuidNamespace"), ctx, resolve, options, frames);
            Object uuidName = go(operand(node, typ, "uuidName"), ctx, resolve, options, frames);
            return foldNameBasedUuid(node, uuidNamespace, uuidName);
        }

        if (typ.equals(EPOCH_MILLISECONDS) || typ.equals(EPOCH_DAYS)) {
            return foldEpochCount(typ, go(operand(node, typ, "temporalSource"), ctx, resolve, options, frames));
        }

        String segmentOperand = URI_SEGMENT_OPERAND.get(typ);
        if (segmentOperand != null) {
            return foldUriSegment(typ, go(operand(node, typ, segmentOperand), ctx, resolve, options, frames));
        }

        if (isKindPredicate(typ)) {
            Object x = go(operand(node, typ, "kindCheck"), ctx, resolve, options, frames);
            return bool(kindPredicate(typ, x));
        }

        Object lit = literalValue(node, typ);
        if (lit != null) return lit;

        // A VarRef naming a lexically-enclosing loopVar is the kernel's own bound
        // variable — the ONLY leaf the kernel answers. Everything else is the
        // caller's; recursion from inside resolve re-enters WITHOUT frames.
        if (typ.equals(TX + "/VarRef")) {
            Object name = node.get("varName");
            if (name instanceof String) {
                Object bound = boundValue(frames, (String) name);
                if (bound != null) return bound;
            }
        }

        return resolve.resolve(node, ctx, (n, c) -> go(n, c, resolve, options, frames));
    }

    // -- explain --------------------------------------------------------------

    /** Evaluate and return the verdict tree. The root's value is exactly what
     * {@link #evaluate} returns for the same inputs; the conformance suite runs
     * every vector through both and requires agreement. */
    public static <C> TraceNode explain(Map<String, Object> node, C ctx, Resolve<C> resolve, EvalOptions<C> options) {
        return trace(node, ctx, resolve, options, new ArrayList<>());
    }

    private static TraceNode leaf(String typ, Object value) {
        return new TraceNode(typ, value, new ArrayList<>(), null, null);
    }

    private static TraceNode parent(String typ, Object value, List<TraceNode> children) {
        return new TraceNode(typ, value, children, null, null);
    }

    @SuppressWarnings("unchecked")
    private static <C> TraceNode trace(Map<String, Object> node, C ctx, Resolve<C> resolve,
                                       EvalOptions<C> options, List<Frame> frames) {
        String typ = typeOf(node);

        Arity ar = operatorArity(typ);
        if (ar != null) {
            switch (ar.kind) {
                case "unary": {
                    TraceNode x = trace(operand(node, typ, ar.a), ctx, resolve, options, frames);
                    return parent(typ, unary(typ, requireNum(x.value, typ)), listOf(x));
                }
                case "binary": {
                    TraceNode a = trace(operand(node, typ, ar.a), ctx, resolve, options, frames);
                    TraceNode b = trace(operand(node, typ, ar.b), ctx, resolve, options, frames);
                    Object value;
                    if (typ.equals(TX + "/Equals")) {
                        value = bool(valuesEqual(a.value, b.value));
                    } else if (typ.equals(STARTS_WITH)) {
                        value = bool(startsWithValue(a.value, b.value));
                    } else if (isOrderComparison(typ)) {
                        if (!(a.value instanceof Double) || !(b.value instanceof Double)) value = 0.0;
                        else value = binaryOrder(typ, (Double) a.value, (Double) b.value);
                    } else {
                        value = binaryArith(typ, requireNum(a.value, typ), requireNum(b.value, typ));
                    }
                    return parent(typ, value, listOf(a, b));
                }
                case "nary": {
                    Object itemsRaw = node.get(ar.a);
                    if (!(itemsRaw instanceof List)) throw err(typ + " expects an '" + ar.a + "' list");
                    boolean isAnd = typ.equals(TX + "/And");
                    List<TraceNode> children = new ArrayList<>();
                    for (Object item : (List<Object>) itemsRaw) {
                        TraceNode child = trace((Map<String, Object>) item, ctx, resolve, options, frames);
                        children.add(child);
                        boolean v = truthy(requireNum(child.value, typ));
                        if (isAnd && !v) return parent(typ, 0.0, children);
                        if (!isAnd && v) return parent(typ, 1.0, children);
                    }
                    return parent(typ, bool(isAnd), children);
                }
                default: {
                    TraceNode tv = trace(operand(node, typ, ar.a), ctx, resolve, options, frames);
                    TraceNode tlo = trace(operand(node, typ, ar.b), ctx, resolve, options, frames);
                    TraceNode thi = trace(operand(node, typ, ar.c), ctx, resolve, options, frames);
                    double v = requireNum(tv.value, typ);
                    double lo = requireNum(tlo.value, typ);
                    double hi = requireNum(thi.value, typ);
                    return parent(typ, Math.min(Math.max(v, lo), hi), listOf(tv, tlo, thi));
                }
            }
        }

        if (typ.equals(NOT)) {
            TraceNode x = trace(operand(node, typ, "operand"), ctx, resolve, options, frames);
            return parent(typ, bool(!truthy(requireNum(x.value, typ))), listOf(x));
        }

        if (typ.equals(IS_AT_LEAST) || typ.equals(DOMINATES)) {
            Object[] r = foldOrdered(node, typ, ctx, options);
            return new TraceNode(typ, r[0], new ArrayList<>(), (String) r[1], (String) r[2]);
        }

        if (isListFold(typ)) {
            TraceNode src = trace(operand(node, typ, "source"), ctx, resolve, options, frames);
            List<Object> items = src.value instanceof List ? (List<Object>) src.value
                : java.util.Collections.singletonList(src.value);
            return parent(typ, listFold(typ, items, node), listOf(src));
        }

        String bodyKey = iteratorBody(typ);
        if (bodyKey != null) {
            Object loopVarRaw = node.get("loopVar");
            if (!(loopVarRaw instanceof String) || ((String) loopVarRaw).isEmpty()) throw err(typ + " is missing loopVar");
            String loopVar = (String) loopVarRaw;
            TraceNode src = trace(operand(node, typ, "source"), ctx, resolve, options, frames);
            List<Object> items = src.value instanceof List ? (List<Object>) src.value
                : java.util.Collections.singletonList(src.value);
            Map<String, Object> body = operand(node, typ, bodyKey);
            List<TraceNode> children = new ArrayList<>();
            children.add(src);
            List<Object> out = new ArrayList<>();
            for (Object el : items) {
                frames.add(new Frame(loopVar, el));
                TraceNode bt;
                try {
                    bt = trace(body, ctx, resolve, options, frames);
                } finally {
                    frames.remove(frames.size() - 1);
                }
                children.add(bt);
                Object v = bt.value;
                if (typ.equals(TX + "/Filter")) {
                    if (truthy(requireNum(v, "Filter predicate"))) out.add(el);
                } else if (typ.equals(TX + "/ForEach")) {
                    if (v instanceof List) out.addAll((List<Object>) v);
                    else out.add(v);
                } else {
                    out.add(v);
                }
            }
            return parent(typ, out, children);
        }

        if (typ.equals(CONTAINS)) {
            TraceNode hay = trace(operand(node, typ, "haystack"), ctx, resolve, options, frames);
            TraceNode needle = trace(operand(node, typ, "needle"), ctx, resolve, options, frames);
            List<Object> items = hay.value instanceof List ? (List<Object>) hay.value
                : java.util.Collections.singletonList(hay.value);
            double v = 0.0;
            for (Object el : items) {
                if (valuesEqual(el, needle.value)) { v = 1.0; break; }
            }
            return parent(typ, v, listOf(hay, needle));
        }

        if (typ.equals(IS_SET)) {
            TraceNode x = trace(operand(node, typ, "checkExpr"), ctx, resolve, options, frames);
            return parent(typ, bool(isSet(x.value)), listOf(x));
        }

        if (typ.equals(LIST_ITEM_AT)) {
            TraceNode src = trace(operand(node, typ, "source"), ctx, resolve, options, frames);
            TraceNode idx = trace(operand(node, typ, "itemIndex"), ctx, resolve, options, frames);
            List<Object> items = src.value instanceof List ? (List<Object>) src.value
                : java.util.Collections.singletonList(src.value);
            Object iv = idx.value;
            if (!(iv instanceof Double) || ((Double) iv).isInfinite() || (Double) iv != Math.floor((Double) iv) || (Double) iv < 0) {
                throw err("ListItemAt itemIndex must be a non-negative integer");
            }
            int i = (int) (double) (Double) iv;
            Object value = i < items.size() ? items.get(i) : new ArrayList<>();
            return parent(typ, value, listOf(src, idx));
        }

        if (typ.equals(MATCHES)) {
            TraceNode src = trace(operand(node, typ, "matchSource"), ctx, resolve, options, frames);
            if (!(src.value instanceof String)) throw err("Matches requires a string matchSource, got " + kindOf(src.value));
            Object pattern = node.get("pattern");
            if (!(pattern instanceof String)) throw err("Matches is missing pattern");
            return parent(typ, bool(matchesPattern((String) src.value, (String) pattern)), listOf(src));
        }

        if (typ.equals(NAME_BASED_UUID)) {
            TraceNode uuidNamespace = trace(operand(node, typ, "uuidNamespace"), ctx, resolve, options, frames);
            TraceNode uuidName = trace(operand(node, typ, "uuidName"), ctx, resolve, options, frames);
            return parent(typ, foldNameBasedUuid(node, uuidNamespace.value, uuidName.value), listOf(uuidNamespace, uuidName));
        }

        if (typ.equals(EPOCH_MILLISECONDS) || typ.equals(EPOCH_DAYS)) {
            TraceNode source = trace(operand(node, typ, "temporalSource"), ctx, resolve, options, frames);
            return parent(typ, foldEpochCount(typ, source.value), listOf(source));
        }

        String segmentOperand = URI_SEGMENT_OPERAND.get(typ);
        if (segmentOperand != null) {
            TraceNode source = trace(operand(node, typ, segmentOperand), ctx, resolve, options, frames);
            return parent(typ, foldUriSegment(typ, source.value), listOf(source));
        }

        if (isKindPredicate(typ)) {
            TraceNode x = trace(operand(node, typ, "kindCheck"), ctx, resolve, options, frames);
            return parent(typ, bool(kindPredicate(typ, x.value)), listOf(x));
        }

        Object lit = literalValue(node, typ);
        if (lit != null) return leaf(typ, lit);

        if (typ.equals(TX + "/VarRef")) {
            Object name = node.get("varName");
            if (name instanceof String) {
                Object bound = boundValue(frames, (String) name);
                if (bound != null) return leaf(typ, bound);
            }
        }

        Object v = resolve.resolve(node, ctx, (n, c) -> go(n, c, resolve, options, frames));
        return leaf(typ, v);
    }

    private static List<TraceNode> listOf(TraceNode... nodes) {
        List<TraceNode> out = new ArrayList<>(nodes.length);
        for (TraceNode n : nodes) out.add(n);
        return out;
    }

    // -----------------------------------------------------------------------
    // align — the trace↔expression walk (runtime#26). A trace carries verdicts,
    // not labels, and it does not mirror the expression node-for-node: its shape
    // follows the operator's DISPATCH GROUP (README, "The trace↔expression
    // contract"). Every consumer that wants to label a verdict — "which property was
    // read, on which element" — must walk both trees under that contract; this is
    // that walk, once per port, pinned by vectors/expression-alignment-vectors.json
    // so all seven agree. It PAIRS; it never renders. A trace that does not fit the
    // expression is an error, never a best-effort pairing that would label the wrong
    // node.
    // -----------------------------------------------------------------------

    /** The binding in force for an iterating body: the loopVar and element index of the source value coerced to a list. */
    public static final class AlignedElement {
        public final String loopVar;
        public final Object value;
        AlignedElement(String loopVar, Object value) { this.loopVar = loopVar; this.value = value; }
    }

    /** One node of the expression paired with its verdict. {@code operand} is the key on the PARENT expression
     *  through which the node was reached (null at the root); {@code index} the position within a list operand or
     *  the element index of an iterating body; {@code element} is set for an iterating body only. */
    public static final class AlignedNode {
        public final Map<String, Object> expr;
        public final TraceNode trace;
        public final String operand;
        public final Integer index;
        public final AlignedElement element;
        public final List<AlignedNode> children = new ArrayList<>();
        AlignedNode(Map<String, Object> expr, TraceNode trace, String operand, Integer index, AlignedElement element) {
            this.expr = expr; this.trace = trace; this.operand = operand; this.index = index; this.element = element;
        }
    }

    private static boolean isOrderedComparison(String typ) {
        return IS_AT_LEAST.equals(typ) || DOMINATES.equals(typ);
    }

    /** Trace-child order for the direct and list operators — the order explain visits them. */
    private static String[] directChildren(String typ) {
        switch (typ) {
            case NOT: return new String[] {"operand"};
            case LIST_ITEM_AT: return new String[] {"source", "itemIndex"};
            case CONTAINS: return new String[] {"haystack", "needle"};
            case IS_SET: return new String[] {"checkExpr"};
            case MATCHES: return new String[] {"matchSource"};
            case NAME_BASED_UUID: return new String[] {"uuidNamespace", "uuidName"};
            case EPOCH_MILLISECONDS: return new String[] {"temporalSource"};
            case EPOCH_DAYS: return new String[] {"temporalSource"};
            case URI_PUBLISHER: return new String[] {"uriPublisherOf"};
            case URI_PACKAGE: return new String[] {"uriPackageOf"};
            case URI_NAME: return new String[] {"uriNameOf"};
            case TX + "/Count": case TX + "/Sum": case TX + "/Min": case TX + "/Max": case TX + "/Average":
            case TX + "/Median": case TX + "/Join": case TX + "/Reverse":
                return new String[] {"source"};
            case TX + "/IsString": case TX + "/IsNumber": case TX + "/IsReference": case TX + "/IsList":
                return new String[] {"kindCheck"};
            default: return null;
        }
    }

    /** Pair an expression with the trace {@link #explain} produced for it. */
    public static AlignedNode align(Map<String, Object> expr, TraceNode trace) {
        return alignNode(expr, trace, null, null, null);
    }

    @SuppressWarnings("unchecked")
    private static AlignedNode alignNode(Map<String, Object> expr, TraceNode trace, String operandKey, Integer index,
                                         AlignedElement element) {
        String typ = expr.get("type") instanceof String s ? s : "";
        String at = operandKey == null ? "at the root"
            : "at operand '" + operandKey + "'" + (index == null ? "" : "[" + index + "]");
        if (!typ.equals(trace.type)) {
            throw err("align: expression node " + typ + " does not match trace node " + trace.type + " " + at);
        }
        AlignedNode node = new AlignedNode(expr, trace, operandKey, index, element);
        // IteratingExpression: [source, body×N], N = |source value coerced to a list|.
        String body = iteratorBody(typ);
        if (body != null) {
            if (trace.children.isEmpty()) throw err("align: " + typ + " trace has no source child " + at);
            node.children.add(alignNode(operand(expr, typ, "source"), trace.children.get(0), "source", null, null));
            Object src = trace.children.get(0).value;
            List<Object> elements = src instanceof List<?> l ? (List<Object>) l : List.of(src);
            if (trace.children.size() != 1 + elements.size()) {
                throw err("align: " + typ + " trace has " + (trace.children.size() - 1) + " body traces for "
                    + elements.size() + " source elements " + at);
            }
            String loopVar = expr.get("loopVar") instanceof String lv ? lv : "";
            Map<String, Object> bodyNode = operand(expr, typ, body);
            for (int k = 0; k < elements.size(); k++) {
                node.children.add(alignNode(bodyNode, trace.children.get(k + 1), body, k,
                    new AlignedElement(loopVar, elements.get(k))));
            }
            return node;
        }
        Arity a = operatorArity(typ);
        // BooleanLogic: a PREFIX of `operands` — the tail was never evaluated.
        if (a != null && "nary".equals(a.kind)) {
            if (!(expr.get(a.a) instanceof List<?> raw)) throw err("align: " + typ + " is missing list operand '" + a.a + "'");
            if (trace.children.size() > raw.size()) {
                throw err("align: " + typ + " trace has " + trace.children.size() + " children for " + raw.size()
                    + " operands " + at);
            }
            for (int i = 0; i < trace.children.size(); i++) {
                node.children.add(alignNode((Map<String, Object>) raw.get(i), trace.children.get(i), a.a, i, null));
            }
            return node;
        }
        // OrderedComparison: nothing beneath is traced.
        if (isOrderedComparison(typ)) {
            if (!trace.children.isEmpty()) throw err("align: " + typ + " trace must have no children " + at);
            return node;
        }
        // Everything else with operands: positional, in the group's operand order.
        String[] keys = a != null
            ? ("unary".equals(a.kind) ? new String[] {a.a}
                : "binary".equals(a.kind) ? new String[] {a.a, a.b}
                : new String[] {a.a, a.b, a.c})
            : directChildren(typ);
        if (keys != null) {
            if (trace.children.size() != keys.length) {
                throw err("align: " + typ + " trace has " + trace.children.size() + " children, expected " + keys.length + " " + at);
            }
            for (int i = 0; i < keys.length; i++) {
                node.children.add(alignNode(operand(expr, typ, keys[i]), trace.children.get(i), keys[i], null, null));
            }
            return node;
        }
        // A leaf — literal, binding, caller leaf: the trace carries its value and nothing beneath.
        if (!trace.children.isEmpty()) throw err("align: " + typ + " is a leaf but its trace has children " + at);
        return node;
    }
}
