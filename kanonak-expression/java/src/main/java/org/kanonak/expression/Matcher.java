package org.kanonak.expression;

import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Comparator;
import java.util.Deque;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.function.Function;

/**
 * The pattern language of {@code Matches}, compiled here rather than by {@code java.util.regex}, so that every port
 * reads a pattern the same way and tests it in time proportional to the text's length times the pattern's steps.
 *
 * <p>A compiled pattern is a list of steps, each naming the steps that may follow it by their distance. A test keeps
 * every step it could be at, and moves them all on by one character at a time, so it never goes back over the text.
 */
final class Matcher {
    /** A pattern's steps once its counts are written out: {@code a{3}} is three. A larger one is refused. */
    static final int MAX_STEPS = 10_000;

    private static final Map<Integer, String> SHORTHANDS =
        Map.of((int) 'd', "0-9", (int) 'w', "0-9A-Za-z_", (int) 's', " \t\n\r\f\u000b");
    private static final Map<Integer, Integer> CONTROLS =
        Map.of((int) 'n', (int) '\n', (int) 'r', (int) '\r', (int) 't', (int) '\t', (int) 'f', (int) '\f', (int) 'v', 0x0b);
    private static final String PUNCTUATION = ".*+?()[]{}|^$\\/";
    private static final int NONE = -1;
    private static final Long UNBOUNDED = null;

    private enum Assertion { START, END, LINE_START, LINE_END, BOUNDARY, NOT_BOUNDARY }

    private sealed interface Step permits Take, Assert, OrSkip, Skip {}

    /** Takes one character, in one of the ranges that start at {@code lows} and end at {@code highs}, or in none. */
    private record Take(int[] lows, int[] highs, boolean negated) implements Step {
        static Take one(int c) { return new Take(new int[] {c}, new int[] {c}, false); }

        boolean holds(int c) {
            int found = Arrays.binarySearch(highs, c);
            int at = found >= 0 ? found : -found - 1;
            return at < highs.length && lows[at] <= c;
        }
    }

    private record Assert(Assertion assertion) implements Step {}

    private record OrSkip(int distance) implements Step {}

    private record Skip(int distance) implements Step {}

    /** A bare {@code -} may make a range, and a first {@code ]} or a {@code \-} may not start one. */
    private enum Role { PLAIN, DASH, NEVER_FIRST }

    /** One character of a class as written. */
    private record Member(int character, Role role) {}

    private record Count(long least, Long most) {}

    private static final class Group {
        final List<List<Step>> alternatives = new ArrayList<>();
        List<Step> sequence = new ArrayList<>();

        List<List<Step>> all() {
            alternatives.add(sequence);
            return alternatives;
        }
    }

    private final List<Step> steps;
    private final boolean ignoresCase;

    private Matcher(List<Step> steps, boolean ignoresCase) {
        this.steps = steps;
        this.ignoresCase = ignoresCase;
    }

    /** Compiles a pattern, or throws what {@code refusal} makes of what puts it outside the subset. */
    static Matcher compile(String pattern, Function<String, RuntimeException> refusal) {
        Compiler compiler = new Compiler(pattern, refusal);
        compiler.readFlags();
        List<Step> steps = compiler.readAlternatives();
        return new Matcher(steps, compiler.has('i'));
    }

    private static final class Compiler {
        private final int[] characters;
        private final Function<String, RuntimeException> refusal;
        private int at = 0;
        private String flags = "";
        private boolean classHeldBracket = false;

        Compiler(String pattern, Function<String, RuntimeException> refusal) {
            this.characters = pattern.codePoints().toArray();
            this.refusal = refusal;
        }

        boolean has(char flag) { return flags.indexOf(flag) >= 0; }

        private int next() { return characterAt(at); }

        private int characterAt(int index) { return index < characters.length ? characters[index] : NONE; }

        private boolean take(int character) {
            if (next() != character) return false;
            at++;
            return true;
        }

        private static String text(int character) { return character == NONE ? "" : Character.toString(character); }

        void readFlags() {
            if (characterAt(0) != '(' || characterAt(1) != '?') return;
            int end = 2;
            while (characterAt(end) == 'i' || characterAt(end) == 'm' || characterAt(end) == 's') end++;
            if (end == 2 || characterAt(end) != ')') return;
            flags = new String(characters, 2, end - 2);
            if (flags.chars().distinct().count() != flags.length()) {
                throw refusal.apply("repeated flag in prefix (?" + flags + ")");
            }
            at = end + 1;
        }

        /** Reads to the end with a list of the groups still open, never by recursion, so no nesting is too deep. */
        List<Step> readAlternatives() {
            Deque<Group> open = new ArrayDeque<>();
            Group current = new Group();
            List<Step> last = null;
            boolean repeated = false;
            while (true) {
                int c = next();
                if (c == '*' || c == '+' || c == '?' || c == '{') {
                    Count count = readCount();
                    if (last == null) throw refusal.apply("nothing to repeat");
                    if (repeated && (c == '+' || c == '{')) throw refusal.apply("'" + (char) c + "' after a quantifier");
                    last = repeat(last, count);
                    repeated = true;
                    continue;
                }
                if (last != null) current.sequence = joined(current.sequence, last);
                last = null;
                repeated = false;
                if (c == NONE) {
                    if (!open.isEmpty()) throw refusal.apply("'(' without a ')'");
                    return either(current.all());
                } else if (take('(')) {
                    if (take('?') && !take(':')) throw refusal.apply("group construct (?" + text(next()));
                    open.push(current);
                    current = new Group();
                } else if (take('|')) {
                    current.alternatives.add(current.sequence);
                    current.sequence = new ArrayList<>();
                } else if (take(')')) {
                    if (open.isEmpty()) throw refusal.apply("')' without a '('");
                    last = either(current.all());
                    current = open.pop();
                } else {
                    last = List.of(readOne());
                }
            }
        }

        private int bounded(long steps) {
            if (steps > MAX_STEPS) {
                throw refusal.apply("more than " + MAX_STEPS + " steps once its counts are written out");
            }
            return (int) steps;
        }

        private List<Step> joined(List<Step> first, List<Step> second) {
            if (first.isEmpty()) return second;
            List<Step> result = new ArrayList<>(bounded((long) first.size() + second.size()));
            result.addAll(first);
            result.addAll(second);
            return result;
        }

        private List<Step> either(List<List<Step>> alternatives) {
            if (alternatives.size() == 1) return alternatives.get(0);
            int size = bounded(alternatives.stream().mapToLong(steps -> steps.size() + 2L).sum() - 2);
            List<Step> result = new ArrayList<>(size);
            for (List<Step> steps : alternatives.subList(0, alternatives.size() - 1)) {
                result.add(new OrSkip(steps.size() + 2));
                result.addAll(steps);
                result.add(new Skip(size - result.size()));
            }
            result.addAll(alternatives.get(alternatives.size() - 1));
            return result;
        }

        private List<Step> repeat(List<Step> steps, Count count) {
            int length = steps.size();
            long optional = count.most == UNBOUNDED ? length + 2 : (count.most - count.least) * (length + 1);
            List<Step> result = new ArrayList<>(bounded(count.least * length + optional));
            if (length > 0) for (long i = 0; i < count.least; i++) result.addAll(steps);
            if (count.most == UNBOUNDED) {
                result.add(new OrSkip(length + 2));
                result.addAll(steps);
                result.add(new Skip(-(length + 1)));
                return result;
            }
            for (int left = (int) (count.most - count.least); left > 0; left--) {
                result.add(new OrSkip(left * (length + 1)));
                result.addAll(steps);
            }
            return result;
        }

        /** A quantifier's bounds. A lazy one's {@code ?} changes which match is found, never whether there is one. */
        private Count readCount() {
            Count count = take('*') ? new Count(0, UNBOUNDED)
                : take('+') ? new Count(1, UNBOUNDED)
                : take('?') ? new Count(0, 1L)
                : readBraces();
            take('?');
            return count;
        }

        private Count readBraces() {
            String bare = "bare '{' that is not a quantifier (write \\{)";
            take('{');
            Long least = readNumber();
            if (least == null) throw refusal.apply(bare);
            Long most = take(',') ? readNumber() : least;
            if (!take('}')) throw refusal.apply(bare);
            if (most != UNBOUNDED && most < least) throw refusal.apply("a count whose most is under its least");
            return new Count(least, most);
        }

        private Long readNumber() {
            int start = at;
            long number = 0;
            for (; next() >= '0' && next() <= '9'; at++) number = Math.min(number * 10 + next() - '0', 1_000_000_000);
            if (at - start > 1 && characters[start] == '0') throw refusal.apply("a count that starts with 0");
            return at == start ? null : (Long) number;
        }

        private Step readOne() {
            int c = characters[at++];
            switch (c) {
                case '^': return new Assert(has('m') ? Assertion.LINE_START : Assertion.START);
                case '$': return new Assert(has('m') ? Assertion.LINE_END : Assertion.END);
                case '.':
                    int[] excluded = has('s') ? new int[0] : new int[] {'\n'};
                    return new Take(excluded, excluded, true);
                case '[': return readClass();
                case '\\': return readEscape();
                case ']':
                    if (classHeldBracket) {
                        throw refusal.apply("']' after a character class that holds '[' (write \\[ and \\])");
                    }
                    return Take.one(c);
                default: return Take.one(c);
            }
        }

        private Step readEscape() {
            int c = next();
            if (c == 'b' || c == 'B') {
                at++;
                return new Assert(c == 'b' ? Assertion.BOUNDARY : Assertion.NOT_BOUNDARY);
            }
            if (c == '-') throw refusal.apply("\\- outside a character class");
            boolean negated = c >= 'A' && c <= 'Z';
            String shorthand = SHORTHANDS.get(negated ? c + 'a' - 'A' : c);
            if (shorthand == null) return Take.one(readEscaped());
            at++;
            return ranges(members(shorthand), negated);
        }

        /** The character an escape stands for, after its backslash: a control, {@code \xHH}, or punctuation. */
        private int readEscaped() {
            int c = next();
            if (c == NONE) throw refusal.apply("trailing backslash");
            at++;
            if (CONTROLS.containsKey(c)) return CONTROLS.get(c);
            if (c == 'x') {
                int high = hexDigit(characterAt(at));
                int low = hexDigit(characterAt(at + 1));
                if (high < 0 || low < 0) throw refusal.apply("\\x escape must be \\xHH");
                at += 2;
                return high * 16 + low;
            }
            if (PUNCTUATION.indexOf(c) < 0) throw refusal.apply("escape \\" + text(c));
            return c;
        }

        private static int hexDigit(int c) { return "0123456789abcdef".indexOf(c >= 'A' && c <= 'F' ? c + 'a' - 'A' : c); }

        private Step readClass() {
            boolean negated = take('^');
            int start = at;
            List<Member> written = new ArrayList<>();
            boolean holdsBracket = false;
            while (next() != ']' || at == start) {
                int c = next();
                if (c == NONE) throw refusal.apply("unterminated character class");
                at++;
                if (c == '\\') {
                    written.addAll(readClassEscape());
                    continue;
                }
                if ((c == '&' || c == '-' || c == '~') && next() == c) {
                    throw refusal.apply(text(c) + text(c) + " inside a character class");
                }
                if (c == '[' && next() == ':') throw refusal.apply("POSIX class [[:…:]]");
                holdsBracket |= c == '[';
                written.add(new Member(c, c == '-' ? Role.DASH : c == ']' ? Role.NEVER_FIRST : Role.PLAIN));
            }
            if (holdsBracket && characters[start] == ']') {
                throw refusal.apply("a character class that starts with ']' and holds '['");
            }
            classHeldBracket |= holdsBracket;
            at++;
            return ranges(written, negated);
        }

        private List<Member> readClassEscape() {
            String shorthand = SHORTHANDS.get(next());
            if (shorthand != null) {
                at++;
                return members(shorthand);
            }
            if (take('-')) return List.of(new Member('-', Role.NEVER_FIRST));
            return List.of(new Member(readEscaped(), Role.PLAIN));
        }

        private static List<Member> members(String written) {
            return written.chars().mapToObj(c -> new Member(c, c == '-' ? Role.DASH : Role.PLAIN)).toList();
        }

        private Take ranges(List<Member> written, boolean negated) {
            List<int[]> all = new ArrayList<>();
            for (int i = 0; i < written.size(); i++) {
                Member low = written.get(i);
                if (i + 2 < written.size() && written.get(i + 1).role == Role.DASH) {
                    if (low.role == Role.NEVER_FIRST) {
                        throw refusal.apply("a character range that starts with a first ']' or with \\-");
                    }
                    i += 2;
                }
                int high = written.get(i).character;
                if (high < low.character) throw refusal.apply("a character range out of order");
                all.add(new int[] {low.character, high});
            }
            all.sort(Comparator.comparingInt(range -> range[0]));
            List<int[]> merged = new ArrayList<>();
            for (int[] range : all) {
                int[] last = merged.isEmpty() ? null : merged.get(merged.size() - 1);
                if (last != null && range[0] <= last[1] + 1) last[1] = Math.max(last[1], range[1]);
                else merged.add(range);
            }
            int[] lows = merged.stream().mapToInt(range -> range[0]).toArray();
            int[] highs = merged.stream().mapToInt(range -> range[1]).toArray();
            return new Take(lows, highs, negated);
        }
    }

    /** Every character's letters of the other cases, itself among them, by Unicode's simple case folding. */
    private static final class Cases {
        static final Map<Integer, List<Integer>> OF = new HashMap<>();

        static {
            for (int[] run : Folding.RUNS) {
                for (int i = 0; i < run[1]; i++) {
                    int letter = run[0] + i * run[2];
                    int folded = letter - run[3];
                    List<Integer> same = OF.computeIfAbsent(folded, c -> new ArrayList<>(List.of(c)));
                    same.add(letter);
                    OF.put(letter, same);
                }
            }
        }
    }

    boolean matches(String input) {
        return new Test(input.codePoints().toArray()).run();
    }

    private boolean takes(int step, int c) {
        Take take = (Take) steps.get(step);
        List<Integer> letters = ignoresCase ? Cases.OF.get(c) : null;
        boolean holds = letters == null ? take.holds(c) : letters.stream().anyMatch(take::holds);
        return holds != take.negated;
    }

    /** The steps one test is at, in the order it reached them. */
    private static final class Reached {
        final int[] steps;
        int count = 0;

        Reached(int most) { steps = new int[most]; }
    }

    private final class Test {
        private final int[] text;
        private final int[] reachedAt = new int[steps.size() + 1];
        /** A step is followed by at most two, and each is followed once at a position. */
        private final int[] pending = new int[2 * steps.size() + 1];

        Test(int[] text) {
            this.text = text;
            Arrays.fill(reachedAt, -1);
        }

        boolean run() {
            Reached current = new Reached(steps.size());
            Reached following = new Reached(steps.size());
            for (int at = 0; ; at++) {
                if (reach(0, at, current)) return true;
                if (at == text.length) return false;
                following.count = 0;
                for (int i = 0; i < current.count; i++) {
                    int step = current.steps[i];
                    if (takes(step, text[at]) && reach(step + 1, at + 1, following)) return true;
                }
                Reached done = current;
                current = following;
                following = done;
            }
        }

        /** Adds each step that takes a character and is reached from {@code from}; true where the pattern's end is. */
        private boolean reach(int from, int at, Reached into) {
            int waiting = 0;
            pending[waiting++] = from;
            while (waiting > 0) {
                int i = pending[--waiting];
                if (reachedAt[i] == at) continue;
                reachedAt[i] = at;
                if (i == steps.size()) return true;
                Step step = steps.get(i);
                if (step instanceof Take) {
                    into.steps[into.count++] = i;
                } else if (step instanceof Skip skip) {
                    pending[waiting++] = i + skip.distance;
                } else if (step instanceof OrSkip skip) {
                    pending[waiting++] = i + skip.distance;
                    pending[waiting++] = i + 1;
                } else if (step instanceof Assert assertion && isTrue(assertion.assertion, at)) {
                    pending[waiting++] = i + 1;
                }
            }
            return false;
        }

        private boolean isTrue(Assertion assertion, int at) {
            return switch (assertion) {
                case START -> at == 0;
                case END -> at == text.length;
                case LINE_START -> at == 0 || text[at - 1] == '\n';
                case LINE_END -> at == text.length || text[at] == '\n';
                case BOUNDARY -> isWord(at - 1) != isWord(at);
                case NOT_BOUNDARY -> isWord(at - 1) == isWord(at);
            };
        }

        private boolean isWord(int at) {
            if (at < 0 || at >= text.length) return false;
            int c = text[at];
            return c >= '0' && c <= '9' || c >= 'A' && c <= 'Z' || c == '_' || c >= 'a' && c <= 'z';
        }
    }
}
