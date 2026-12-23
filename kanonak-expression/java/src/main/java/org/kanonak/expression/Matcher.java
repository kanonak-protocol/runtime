package org.kanonak.expression;

import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Comparator;
import java.util.Deque;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.TreeSet;
import java.util.concurrent.ConcurrentLinkedDeque;
import java.util.function.Function;
import java.util.function.Predicate;

/**
 * The pattern language of {@code Matches}, compiled here rather than by {@code java.util.regex}, so that every port
 * reads a pattern the same way and tests it in time proportional to the text's length times the pattern's steps.
 *
 * <p>A compiled pattern is a list of steps, each naming the steps that may follow it by their distance. A test keeps
 * every step it could be at, and moves them all on by one character at a time, so it never goes back over the text.
 * Where a set of steps leads is kept, so that the same characters again cost one look-up each.
 */
final class Matcher {
    /** A pattern's steps once its counts are written out: {@code a{3}} is three. A larger one is refused. */
    private static final int MAX_STEPS = 10_000;
    /** A pattern's own length, which bounds the work of compiling it. A longer one is refused. */
    private static final int MAX_LENGTH = 10_000;
    /** How much a pattern keeps of where its steps lead, counted in steps and characters. Past it, it starts afresh. */
    private static final int MAX_KEPT = 100_000;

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
        boolean holds(int c) {
            int found = Arrays.binarySearch(highs, c);
            int at = found >= 0 ? found : -found - 1;
            return at < highs.length && lows[at] <= c;
        }

        boolean takes(int c) { return holds(c) != negated; }
    }

    /** A whole text of one repeated character, such as a length limit, {@code ^.{0,4000}$}: its count has no limit. */
    private record Whole(Take step, Count count) {
        boolean matches(String input) {
            long length = 0;
            for (int i = 0; i < input.length(); length++) {
                int c = input.codePointAt(i);
                if (!step.takes(c)) return false;
                i += Character.charCount(c);
            }
            return length >= count.least && (count.most == UNBOUNDED || length <= count.most);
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

    /** Compiles a pattern to its test, or throws what {@code refusal} makes of what puts it outside the subset. */
    static Predicate<String> compile(String pattern, Function<String, RuntimeException> refusal) {
        Compiler compiler = new Compiler(pattern, refusal);
        if (compiler.characters.length > MAX_LENGTH) throw refusal.apply("more than " + MAX_LENGTH + " characters");
        compiler.readFlags();
        Whole whole = compiler.readWhole();
        if (whole != null) return whole::matches;
        return new Matcher(compiler.readAlternatives(), compiler.edges)::matches;
    }

    private static final class Compiler {
        private final int[] characters;
        private final Function<String, RuntimeException> refusal;
        private int at = 0;
        private String flags = "";
        private boolean classHeldBracket = false;
        /** Where one of the pattern's ranges starts, or the character after one ends. */
        private final TreeSet<Integer> edges = new TreeSet<>(List.of(0));

        Compiler(String pattern, Function<String, RuntimeException> refusal) {
            this.characters = pattern.codePoints().toArray();
            this.refusal = refusal;
            addEdges(LINE_FEED);
            addEdges(WORD);
        }

        private void addEdges(Take take) {
            for (int low : take.lows) edges.add(low);
            for (int high : take.highs) edges.add(high + 1);
        }

        private Take takeOf(List<int[]> ranges, boolean negated) {
            Take take = merged(has('i') ? inEveryCase(ranges) : ranges, negated);
            addEdges(take);
            return take;
        }

        private Take one(int c) { return takeOf(List.of(new int[] {c, c}), false); }

        /** Reads the pattern as a whole, or gives null and reads nothing. */
        Whole readWhole() {
            int start = at;
            if (!has('m') && take('^') && next() != NONE && "*+?{(|)".indexOf(next()) < 0
                && readOne() instanceof Take step && next() != NONE && "*+?{".indexOf(next()) >= 0) {
                Count count = readCount();
                if (take('$') && next() == NONE) return new Whole(step, count);
            }
            at = start;
            classHeldBracket = false;
            return null;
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
                    return takeOf(has('s') ? List.of() : List.of(new int[] {'\n', '\n'}), true);
                case '[': return readClass();
                case '\\': return readEscape();
                case ']':
                    if (classHeldBracket) {
                        throw refusal.apply("']' after a character class that holds '[' (write \\[ and \\])");
                    }
                    return one(c);
                default: return one(c);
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
            if (shorthand == null) return one(readEscaped());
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
            return takeOf(all, negated);
        }
    }

    private static Take merged(List<int[]> ranges, boolean negated) {
        List<int[]> merged = new ArrayList<>();
        for (int[] range : ranges.stream().sorted(Comparator.comparingInt(range -> range[0])).toList()) {
            int[] last = merged.isEmpty() ? null : merged.get(merged.size() - 1);
            if (last != null && range[0] <= last[1] + 1) last[1] = Math.max(last[1], range[1]);
            else merged.add(range.clone());
        }
        int[] lows = merged.stream().mapToInt(range -> range[0]).toArray();
        int[] highs = merged.stream().mapToInt(range -> range[1]).toArray();
        return new Take(lows, highs, negated);
    }

    /** Every character that has other cases, with all of them, by Unicode's simple case folding. */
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

    private static List<int[]> inEveryCase(List<int[]> ranges) {
        List<int[]> result = new ArrayList<>(ranges);
        for (int[] range : ranges) {
            if (range[1] - range[0] < Cases.OF.size()) {
                for (int c = range[0]; c <= range[1]; c++) {
                    for (int letter : Cases.OF.getOrDefault(c, List.of())) result.add(new int[] {letter, letter});
                }
                continue;
            }
            Cases.OF.forEach((c, same) -> {
                if (range[0] <= c && c <= range[1]) for (int letter : same) result.add(new int[] {letter, letter});
            });
        }
        return result;
    }

    private static final Take LINE_FEED = merged(List.of(new int[] {'\n', '\n'}), false);
    private static final Take WORD =
        merged(List.of(new int[] {'0', '9'}, new int[] {'A', 'Z'}, new int[] {'_', '_'}, new int[] {'a', 'z'}), false);

    /** What an assertion asks of the character beside it, or the edge where there is none. */
    private enum Neighbour {
        EDGE, LINE_FEED, WORD, OTHER;

        static Neighbour of(int c) {
            return c == NONE ? EDGE : c == '\n' ? LINE_FEED : Matcher.WORD.holds(c) ? WORD : OTHER;
        }

        boolean endsLine() { return this == EDGE || this == LINE_FEED; }
    }

    private static boolean isTrue(Assertion assertion, Neighbour before, Neighbour after) {
        return switch (assertion) {
            case START -> before == Neighbour.EDGE;
            case END -> after == Neighbour.EDGE;
            case LINE_START -> before.endsLine();
            case LINE_END -> after.endsLine();
            case BOUNDARY -> (before == Neighbour.WORD) != (after == Neighbour.WORD);
            case NOT_BOUNDARY -> (before == Neighbour.WORD) == (after == Neighbour.WORD);
        };
    }

    /** Every step a test could be at between two characters. */
    private record Place(List<Integer> steps, Neighbour before) {}

    /** A place, and where each kind of character leads from there. */
    private record State(Place place, State[] next) {}

    private static final State MATCHED = new State(null, null);

    /** What a pattern keeps between tests. One test at a time uses it. */
    private static final class States {
        final Map<Place, State> byPlace = new HashMap<>();
        int size = 0;
    }

    private final List<Step> steps;
    /** The lowest character of each kind: the pattern tells no two characters of one kind apart. */
    private final int[] lowest;
    private final int[] ascii = new int[128];
    /** One for each test that has run at the same time as others. */
    private final Deque<States> kept = new ConcurrentLinkedDeque<>();

    private Matcher(List<Step> steps, TreeSet<Integer> edges) {
        this.steps = steps;
        this.lowest = edges.stream().mapToInt(c -> c).toArray();
        Arrays.setAll(ascii, this::kindOf);
    }

    private int kindOf(int c) {
        int found = Arrays.binarySearch(lowest, c);
        return found >= 0 ? found : -found - 2;
    }

    private boolean matches(String input) {
        States states = kept.poll();
        if (states == null) states = new States();
        try {
            State state = stateOf(states, new Place(List.of(0), Neighbour.EDGE));
            for (int i = 0; i < input.length(); i++) {
                int c = input.charAt(i);
                if (c >= 0x80 && (c = input.codePointAt(i)) > 0xffff) i++;
                state = after(states, state, c < 0x80 ? ascii[c] : kindOf(c));
                if (state == MATCHED) return true;
            }
            return after(states, state, lowest.length) == MATCHED;
        } finally {
            kept.push(states);
        }
    }

    private State after(States states, State state, int kind) {
        State next = state.next[kind];
        return next != null ? next : advance(states, state, kind);
    }

    private State stateOf(States states, Place place) {
        State state = states.byPlace.get(place);
        if (state == null) {
            state = new State(place, new State[lowest.length + 1]);
            states.byPlace.put(place, state);
            states.size += place.steps.size() + state.next.length;
        }
        return state;
    }

    private State advance(States states, State state, int kind) {
        int c = kind < lowest.length ? lowest[kind] : NONE;
        Neighbour after = Neighbour.of(c);
        List<Integer> reached = reach(state.place, after);
        if (reached == null) return state.next[kind] = MATCHED;
        List<Integer> following = new ArrayList<>(List.of(0));
        for (int i : reached) if (c != NONE && ((Take) steps.get(i)).takes(c)) following.add(i + 1);
        following.sort(null);
        Place place = new Place(following, after);
        if (states.size <= MAX_KEPT) return state.next[kind] = stateOf(states, place);
        states.byPlace.clear();
        states.size = 0;
        return stateOf(states, place);
    }

    /** Each step that takes a character and is reached from a place, or null where the pattern's end is. */
    private List<Integer> reach(Place place, Neighbour after) {
        List<Integer> reached = new ArrayList<>();
        boolean[] seen = new boolean[steps.size() + 1];
        Deque<Integer> pending = new ArrayDeque<>(place.steps);
        while (!pending.isEmpty()) {
            int i = pending.pop();
            if (seen[i]) continue;
            seen[i] = true;
            if (i == steps.size()) return null;
            Step step = steps.get(i);
            if (step instanceof Take) {
                reached.add(i);
            } else if (step instanceof Skip skip) {
                pending.push(i + skip.distance);
            } else if (step instanceof OrSkip skip) {
                pending.push(i + skip.distance);
                pending.push(i + 1);
            } else if (step instanceof Assert assertion && isTrue(assertion.assertion, place.before, after)) {
                pending.push(i + 1);
            }
        }
        return reached;
    }
}
