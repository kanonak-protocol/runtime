import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.HexFormat;
import java.util.List;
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
        Package pkg = new Package(many(() -> new Subject(text(), statements())));
        return encode(CanonicalForm.serialize(pkg)) + " " + CanonicalForm.hash(pkg);
    }

    private static String outcome(String line) {
        try {
            return new Driver(line).result();
        } catch (RuntimeException | StackOverflowError e) {
            boolean refused = e.getClass() == IllegalArgumentException.class || e instanceof Expression.ExpressionError;
            return refused ? "!" : "?" + e.getClass().getSimpleName();
        }
    }

    public static void main(String[] args) throws Exception {
        List<String> outcomes = new ArrayList<>();
        for (String line : Files.readAllLines(Path.of(args[0]), StandardCharsets.UTF_8)) outcomes.add(outcome(line));
        Files.write(Path.of(args[1]), outcomes, StandardCharsets.UTF_8);
    }
}
