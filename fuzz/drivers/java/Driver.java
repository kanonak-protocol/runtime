import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.HexFormat;
import java.util.List;
import java.util.Map;
import java.util.function.Predicate;
import java.util.function.Supplier;

import org.kanonak.canonical.CanonicalForm;
import org.kanonak.canonical.CanonicalForm.Package;
import org.kanonak.canonical.CanonicalForm.Statement;
import org.kanonak.canonical.CanonicalForm.Subject;
import org.kanonak.canonical.CanonicalForm.Value;
import org.kanonak.canonical.Carrier;
import org.kanonak.canonical.Datatypes;
import org.kanonak.expression.Expression;
import org.kanonak.expression.Expression.ConcatPart;
import org.kanonak.expression.Expression.ExpressionError;
import org.kanonak.expression.Expression.NormalizeKind;
import org.kanonak.expression.Expression.Ref;
import org.kanonak.expression.Expression.TraceNode;

public final class Driver {
    private final String[] tokens;
    private int at = 0;

    private Driver(String line) { tokens = line.split(" "); }

    private String token() { return tokens[at++]; }

    private String text() { return decode(token()); }

    private static String decode(String token) {
        return new String(HexFormat.of().parseHex(token.substring(1)), StandardCharsets.UTF_8);
    }

    private static String encode(String value) {
        return "=" + HexFormat.of().formatHex(value.getBytes(StandardCharsets.UTF_8));
    }

    private <T> List<T> many(Supplier<T> read) {
        int count = Integer.parseInt(token());
        List<T> items = new ArrayList<>(count);
        for (int i = 0; i < count; i++) items.add(read.get());
        return items;
    }

    private List<Statement> statements() { return many(() -> new Statement(text(), value())); }

    private Value value() {
        String kind = token();
        switch (kind) {
            case "l": {
                Carrier carrier = Carrier.of(text());
                String lexical = text();
                return carrier == null ? new Value.Raw(lexical) : new Value.Typed(carrier, lexical);
            }
            case "w": return new Value.Raw(text());
            case "r": return new Value.Ref(text());
            case "e": {
                String name = token();
                return new Value.Embed(name.equals("-") ? null : decode(name), statements());
            }
            case "i": return new Value.KList(many(this::value));
            default: throw new IllegalStateException("no value starts with " + kind);
        }
    }

    /** A bound value, or a node or what a node's field holds. */
    private Object term() {
        String token = token();
        switch (token.charAt(0)) {
            case 'x': return decode(token);
            case 'd': return Double.longBitsToDouble(Long.parseUnsignedLong(token.substring(1), 16));
            case 't': return true;
            case 'f': return false;
            case 'l': return many(this::term);
            case 'r': return new Ref(text());
            case 'n': {
                String type = text();
                Map<String, Object> node = named(this::term);
                node.put("type", type);
                return node;
            }
            default: throw new IllegalStateException("no term starts with " + token);
        }
    }

    private <T> Map<String, T> named(Supplier<T> read) {
        Map<String, T> all = new HashMap<>();
        many(() -> { String name = text(); return all.put(name, read.get()); });
        return all;
    }

    private static String hexed(String value) { return value == null ? "-" : "x" + encode(value).substring(1); }

    private static String written(Object value) {
        if (value instanceof String string) return hexed(string);
        if (value instanceof Ref ref) return "r " + hexed(ref.uri);
        if (value instanceof Double number) return number.isNaN() ? "nan" : String.format("d%016x", Double.doubleToRawLongBits(number));
        StringBuilder all = new StringBuilder("l " + ((List<?>) value).size());
        for (Object item : (List<?>) value) all.append(' ').append(written(item));
        return all.toString();
    }

    private static String traced(TraceNode trace) {
        List<String> all = new ArrayList<>(List.of(
            hexed(trace.type), written(trace.value), hexed(trace.leftRef), hexed(trace.rightRef), String.valueOf(trace.children.size())));
        for (TraceNode child : trace.children) all.add(traced(child));
        return String.join(" ", all);
    }

    private static final class Disagreement extends RuntimeException {}

    private static <T> T attempt(Supplier<T> run) {
        try { return run.get(); } catch (ExpressionError e) { return null; }
    }

    private static Object variable(Map<String, Object> node, Map<String, Object> bound) {
        Object name = node.get("varName");
        if (!"kanonak.org/transformations/VarRef".equals(node.get("type")) || !bound.containsKey(name)) {
            throw new ExpressionError("the host has no such leaf");
        }
        return bound.get(name);
    }

    @SuppressWarnings("unchecked")
    private static Object resolve(Map<String, Object> node, Map<String, Object> bound, Expression.Recurse<Map<String, Object>> again) {
        if (!"example.org/host/Same".equals(node.get("type"))) return variable(node, bound);
        if (!(node.get("of") instanceof Map<?, ?> of)) throw new ExpressionError("Same is missing of");
        return again.apply((Map<String, Object>) of, bound);
    }

    private static String resolveRef(Map<String, Object> node, Map<String, Object> bound) {
        if (variable(node, bound) instanceof Ref ref) return ref.uri;
        throw new ExpressionError("the variable is no reference");
    }

    @SuppressWarnings("unchecked")
    private String evaluated() {
        Map<String, Object> bound = named(this::term);
        var options = new Expression.EvalOptions<Map<String, Object>>(named(() -> named(() -> many(this::text))), Driver::resolveRef);
        Map<String, Object> tree = (Map<String, Object>) term();
        Object value = attempt(() -> Expression.evaluate(tree, bound, Driver::resolve, options));
        TraceNode trace = attempt(() -> Expression.explain(tree, bound, Driver::resolve, options));
        if ((value == null) != (trace == null)) throw new Disagreement();
        if (trace == null) return "!";
        if (!written(value).equals(written(trace.value)) || attempt(() -> Expression.align(tree, trace)) == null) throw new Disagreement();
        return encode(traced(trace));
    }

    private String result() {
        String what = token();
        if (what.equals("matches")) {
            Predicate<String> test = Expression.compileMatches(text());
            return encode(String.join("", many(() -> test.test(text()) ? "1" : "0")));
        }
        if (what.equals("lexical")) {
            Carrier carrier = Carrier.fromTag(token());
            return encode(Datatypes.canonicalScalarLexical(carrier, text()));
        }
        if (what.equals("evaluate") || what.equals("near")) return evaluated();
        if (what.equals("concat")) return encode(written(Expression.concat(many(() -> new ConcatPart(text(), term())))));
        if (what.equals("normalize")) {
            NormalizeKind kind = NormalizeKind.of(text());
            return encode(Expression.normalize(text(), kind));
        }
        Package pkg = new Package(many(() -> new Subject(text(), statements())));
        return encode(CanonicalForm.serialize(pkg)) + " " + CanonicalForm.hash(pkg);
    }

    private static String outcome(String line) {
        try {
            return new Driver(line).result();
        } catch (RuntimeException | StackOverflowError e) {
            boolean canonical = line.startsWith("lexical ") || line.startsWith("form ");
            boolean refused = e.getClass() == (canonical ? IllegalArgumentException.class : ExpressionError.class);
            return refused ? "!" : "?" + e.getClass().getSimpleName();
        }
    }

    public static void main(String[] args) throws Exception {
        List<String> outcomes = new ArrayList<>();
        for (String line : Files.readAllLines(Path.of(args[0]), StandardCharsets.UTF_8)) outcomes.add(outcome(line));
        Files.write(Path.of(args[1]), outcomes, StandardCharsets.UTF_8);
    }
}
