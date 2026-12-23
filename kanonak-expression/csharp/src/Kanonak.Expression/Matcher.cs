using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Linq;

namespace Kanonak.Expression
{
    /// <summary>
    /// The pattern language of <c>Matches</c>, compiled here rather than by .NET's Regex, so that every port reads a
    /// pattern the same way and tests it in time proportional to the text's length times the pattern's steps.
    /// </summary>
    /// <remarks>A compiled pattern is a list of steps, each naming the steps that may follow it by their distance. A
    /// test keeps every step it could be at, and moves them all on by one character at a time, so it never goes back
    /// over the text. Where a set of steps leads is kept, so that the same characters again cost one look-up each.</remarks>
    internal sealed class Matcher
    {
        /// <summary>A pattern's steps once its counts are written out: <c>a{3}</c> is three. A larger one is refused.</summary>
        const int MaxSteps = 10_000;

        /// <summary>A pattern's own length, which bounds the work of compiling it. A longer one is refused.</summary>
        const int MaxLength = 10_000;

        /// <summary>How much a pattern keeps of where its steps lead, counted in steps and characters. Past it, it starts afresh.</summary>
        const int MaxKept = 100_000;

        const string Punctuation = @".*+?()[]{}|^$\/";
        const int None = -1;

        static readonly Dictionary<int, string> Shorthands = new Dictionary<int, string>
        {
            ['d'] = "0-9", ['w'] = "0-9A-Za-z_", ['s'] = " \t\n\r\f\v",
        };

        static readonly Dictionary<int, int> Controls = new Dictionary<int, int>
        {
            ['n'] = '\n', ['r'] = '\r', ['t'] = '\t', ['f'] = '\f', ['v'] = '\v',
        };

        enum Kind { Take, Assert, OrSkip, Skip }

        enum Assertion { Start, End, LineStart, LineEnd, Boundary, NotBoundary }

        sealed class Step
        {
            internal readonly Kind Kind;
            internal readonly int[] Lows;
            internal readonly int[] Highs;
            internal readonly bool Negated;
            internal readonly Assertion Assertion;
            internal readonly int Distance;

            Step(Kind kind, int distance) { Kind = kind; Distance = distance; }

            internal Step(Assertion assertion) { Kind = Kind.Assert; Assertion = assertion; }

            internal Step(int[] lows, int[] highs, bool negated)
            {
                Kind = Kind.Take;
                Lows = lows;
                Highs = highs;
                Negated = negated;
            }

            internal static Step OrSkip(int distance) => new Step(Kind.OrSkip, distance);

            internal static Step Skip(int distance) => new Step(Kind.Skip, distance);

            internal bool Holds(int c)
            {
                int found = Array.BinarySearch(Highs, c);
                int at = found >= 0 ? found : ~found;
                return at < Highs.Length && Lows[at] <= c;
            }

            internal bool Takes(int c) => Holds(c) != Negated;
        }

        /// <summary>A whole text of one repeated character, such as a length limit, <c>^.{0,4000}$</c>: its count has no limit.</summary>
        sealed class Whole
        {
            readonly Step step;
            readonly long least;
            readonly long? most;

            internal Whole(Step step, long least, long? most)
            {
                this.step = step;
                this.least = least;
                this.most = most;
            }

            internal bool Matches(string input)
            {
                long count = 0;
                for (int i = 0; i < input.Length; i++, count++)
                {
                    int c = PointAt(input, i);
                    if (c > 0xffff) i++;
                    if (count == most || !step.Takes(c)) return false;
                }
                return count >= least;
            }
        }

        /// <summary>A bare <c>-</c> may make a range, and a first <c>]</c> or a <c>\-</c> may not start one.</summary>
        enum Role { Plain, Dash, NeverFirst }

        sealed class Group
        {
            internal readonly List<List<Step>> Alternatives = new List<List<Step>>();
            internal List<Step> Sequence = new List<Step>();
        }

        /// <summary>Compiles a pattern to its test, or throws what <paramref name="refusal"/> makes of what puts it outside the subset.</summary>
        internal static Func<string, bool> Compile(string pattern, Func<string, Exception> refusal)
        {
            var compiler = new Compiler(pattern, refusal);
            if (compiler.characters.Length > MaxLength) throw refusal("more than " + MaxLength + " characters");
            compiler.ReadFlags();
            Whole whole = compiler.ReadWhole();
            if (whole != null) return whole.Matches;
            return new Matcher(compiler.ReadAlternatives().ToArray(), compiler.Edges).IsMatch;
        }

        /// <summary>The code point that starts at a place in a text. A lone surrogate is one of its own.</summary>
        static int PointAt(string text, int i) =>
            i + 1 < text.Length && char.IsSurrogatePair(text[i], text[i + 1]) ? char.ConvertToUtf32(text[i], text[i + 1]) : text[i];

        static int[] Points(string text)
        {
            var points = new List<int>(text.Length);
            for (int i = 0; i < text.Length; i++)
            {
                points.Add(PointAt(text, i));
                if (points[points.Count - 1] > 0xffff) i++;
            }
            return points.ToArray();
        }

        static string Text(int point) =>
            point == None ? "" : point <= 0xffff ? ((char)point).ToString() : char.ConvertFromUtf32(point);

        sealed class Compiler
        {
            internal readonly int[] characters;
            readonly Func<string, Exception> refusal;
            int at;
            string flags = "";
            bool classHeldBracket;

            /// <summary>Where one of the pattern's ranges starts, or the character after one ends.</summary>
            internal readonly SortedSet<int> Edges = new SortedSet<int> { 0 };

            internal Compiler(string pattern, Func<string, Exception> refusal)
            {
                characters = Points(pattern);
                this.refusal = refusal;
                AddEdges(LineFeed);
                AddEdges(Word);
            }

            void AddEdges(Step take)
            {
                Edges.UnionWith(take.Lows);
                Edges.UnionWith(take.Highs.Select(high => high + 1));
            }

            Step TakeOf(IEnumerable<(int Low, int High)> ranges, bool negated)
            {
                Step take = Merged(Has('i') ? InEveryCase(ranges) : ranges, negated);
                AddEdges(take);
                return take;
            }

            Step One(int c) => TakeOf(new[] { (c, c) }, false);

            /// <summary>Reads the pattern as a whole, or gives null and reads nothing.</summary>
            internal Whole ReadWhole()
            {
                int start = at;
                if (!Has('m') && Take('^') && Next != None && "*+?{(|)".IndexOf((char)Next) < 0)
                {
                    Step step = ReadOne();
                    if (step.Kind == Kind.Take && (Next == '*' || Next == '+' || Next == '?' || Next == '{'))
                    {
                        var (least, most) = ReadCount();
                        if (Take('$') && Next == None) return new Whole(step, least, most);
                    }
                }
                at = start;
                classHeldBracket = false;
                return null;
            }

            internal bool Has(char flag) => flags.IndexOf(flag) >= 0;

            int Next => CharacterAt(at);

            int CharacterAt(int index) => index < characters.Length ? characters[index] : None;

            bool Take(int character)
            {
                if (Next != character) return false;
                at++;
                return true;
            }

            internal void ReadFlags()
            {
                if (CharacterAt(0) != '(' || CharacterAt(1) != '?') return;
                int end = 2;
                while (CharacterAt(end) == 'i' || CharacterAt(end) == 'm' || CharacterAt(end) == 's') end++;
                if (end == 2 || CharacterAt(end) != ')') return;
                flags = string.Concat(characters.Skip(2).Take(end - 2).Select(Text));
                if (flags.Distinct().Count() != flags.Length) throw refusal("repeated flag in prefix (?" + flags + ")");
                at = end + 1;
            }

            /// <summary>Reads to the end with a list of the groups still open, never by recursion, so no nesting is too deep.</summary>
            internal List<Step> ReadAlternatives()
            {
                var open = new Stack<Group>();
                var current = new Group();
                List<Step> last = null;
                bool repeated = false;
                while (true)
                {
                    int c = Next;
                    if (c == '*' || c == '+' || c == '?' || c == '{')
                    {
                        var (least, most) = ReadCount();
                        if (last == null) throw refusal("nothing to repeat");
                        if (repeated && (c == '+' || c == '{')) throw refusal("'" + (char)c + "' after a quantifier");
                        last = Repeat(last, least, most);
                        repeated = true;
                        continue;
                    }
                    if (last != null) current.Sequence = Joined(current.Sequence, last);
                    last = null;
                    repeated = false;
                    if (c == None)
                    {
                        if (open.Count > 0) throw refusal("'(' without a ')'");
                        return Either(current);
                    }
                    if (Take('('))
                    {
                        if (Take('?') && !Take(':')) throw refusal("group construct (?" + Text(Next));
                        open.Push(current);
                        current = new Group();
                    }
                    else if (Take('|'))
                    {
                        current.Alternatives.Add(current.Sequence);
                        current.Sequence = new List<Step>();
                    }
                    else if (Take(')'))
                    {
                        if (open.Count == 0) throw refusal("')' without a '('");
                        last = Either(current);
                        current = open.Pop();
                    }
                    else
                    {
                        last = new List<Step> { ReadOne() };
                    }
                }
            }

            int Bounded(long steps)
            {
                if (steps > MaxSteps) throw refusal("more than " + MaxSteps + " steps once its counts are written out");
                return (int)steps;
            }

            List<Step> Joined(List<Step> first, List<Step> second)
            {
                if (first.Count == 0) return second;
                var result = new List<Step>(Bounded((long)first.Count + second.Count));
                result.AddRange(first);
                result.AddRange(second);
                return result;
            }

            List<Step> Either(Group group)
            {
                if (group.Alternatives.Count == 0) return group.Sequence;
                int size = Bounded(group.Alternatives.Sum(steps => steps.Count + 2L) + group.Sequence.Count);
                var result = new List<Step>(size);
                foreach (List<Step> steps in group.Alternatives)
                {
                    result.Add(Step.OrSkip(steps.Count + 2));
                    result.AddRange(steps);
                    result.Add(Step.Skip(size - result.Count));
                }
                result.AddRange(group.Sequence);
                return result;
            }

            List<Step> Repeat(List<Step> steps, long least, long? most)
            {
                int length = steps.Count;
                long optional = most == null ? length + 2 : (most.Value - least) * (length + 1);
                var result = new List<Step>(Bounded(least * length + optional));
                if (length > 0) for (long i = 0; i < least; i++) result.AddRange(steps);
                if (most == null)
                {
                    result.Add(Step.OrSkip(length + 2));
                    result.AddRange(steps);
                    result.Add(Step.Skip(-(length + 1)));
                    return result;
                }
                for (int left = (int)(most.Value - least); left > 0; left--)
                {
                    result.Add(Step.OrSkip(left * (length + 1)));
                    result.AddRange(steps);
                }
                return result;
            }

            /// <summary>A quantifier's bounds. A lazy one's <c>?</c> changes which match is found, never whether there is one.</summary>
            (long Least, long? Most) ReadCount()
            {
                (long, long?) count = Take('*') ? (0, (long?)null) : Take('+') ? (1, null) : Take('?') ? (0, 1) : ReadBraces();
                Take('?');
                return count;
            }

            (long Least, long? Most) ReadBraces()
            {
                const string bare = @"bare '{' that is not a quantifier (write \{)";
                Take('{');
                long least = ReadNumber() ?? throw refusal(bare);
                long? most = Take(',') ? ReadNumber() : least;
                if (!Take('}')) throw refusal(bare);
                if (most < least) throw refusal("a count whose most is under its least");
                return (least, most);
            }

            long? ReadNumber()
            {
                int start = at;
                long number = 0;
                for (; Next >= '0' && Next <= '9'; at++) number = Math.Min(number * 10 + Next - '0', 1_000_000_000);
                if (at - start > 1 && characters[start] == '0') throw refusal("a count that starts with 0");
                return at == start ? (long?)null : number;
            }

            Step ReadOne()
            {
                int c = characters[at++];
                switch (c)
                {
                    case '^': return new Step(Has('m') ? Assertion.LineStart : Assertion.Start);
                    case '$': return new Step(Has('m') ? Assertion.LineEnd : Assertion.End);
                    case '.':
                        return TakeOf(Has('s') ? new (int, int)[0] : new[] { ((int)'\n', (int)'\n') }, true);
                    case '[': return ReadClass();
                    case '\\': return ReadEscape();
                    case ']' when classHeldBracket:
                        throw refusal(@"']' after a character class that holds '[' (write \[ and \])");
                    default: return One(c);
                }
            }

            Step ReadEscape()
            {
                int c = Next;
                if (c == 'b' || c == 'B')
                {
                    at++;
                    return new Step(c == 'b' ? Assertion.Boundary : Assertion.NotBoundary);
                }
                if (c == '-') throw refusal(@"\- outside a character class");
                bool negated = c >= 'A' && c <= 'Z';
                if (!Shorthands.TryGetValue(negated ? c + 'a' - 'A' : c, out string shorthand)) return One(ReadEscaped());
                at++;
                return Ranges(Members(shorthand), negated);
            }

            /// <summary>The character an escape stands for, after its backslash: a control, <c>\xHH</c>, or punctuation.</summary>
            int ReadEscaped()
            {
                int c = Next;
                if (c == None) throw refusal("trailing backslash");
                at++;
                if (Controls.TryGetValue(c, out int control)) return control;
                if (c == 'x')
                {
                    int high = HexDigit(CharacterAt(at));
                    int low = HexDigit(CharacterAt(at + 1));
                    if (high < 0 || low < 0) throw refusal(@"\x escape must be \xHH");
                    at += 2;
                    return high * 16 + low;
                }
                if (c > 0x7f || Punctuation.IndexOf((char)c) < 0) throw refusal(@"escape \" + Text(c));
                return c;
            }

            static int HexDigit(int c) =>
                c >= '0' && c <= '9' ? c - '0' : c >= 'a' && c <= 'f' ? c - 'a' + 10 : c >= 'A' && c <= 'F' ? c - 'A' + 10 : -1;

            Step ReadClass()
            {
                bool negated = Take('^');
                int start = at;
                var written = new List<(int Character, Role Role)>();
                bool holdsBracket = false;
                while (Next != ']' || at == start)
                {
                    int c = Next;
                    if (c == None) throw refusal("unterminated character class");
                    at++;
                    if (c == '\\')
                    {
                        written.AddRange(ReadClassEscape());
                        continue;
                    }
                    if ((c == '&' || c == '-' || c == '~') && Next == c) throw refusal(Text(c) + Text(c) + " inside a character class");
                    if (c == '[' && Next == ':') throw refusal("POSIX class [[:…:]]");
                    holdsBracket |= c == '[';
                    written.Add((c, c == '-' ? Role.Dash : c == ']' ? Role.NeverFirst : Role.Plain));
                }
                if (holdsBracket && characters[start] == ']') throw refusal("a character class that starts with ']' and holds '['");
                classHeldBracket |= holdsBracket;
                at++;
                return Ranges(written, negated);
            }

            IEnumerable<(int Character, Role Role)> ReadClassEscape()
            {
                if (Shorthands.TryGetValue(Next, out string shorthand))
                {
                    at++;
                    return Members(shorthand);
                }
                return new[] { Take('-') ? ('-', Role.NeverFirst) : (ReadEscaped(), Role.Plain) };
            }

            static List<(int Character, Role Role)> Members(string written) =>
                written.Select(c => ((int)c, c == '-' ? Role.Dash : Role.Plain)).ToList();

            Step Ranges(List<(int Character, Role Role)> written, bool negated)
            {
                var all = new List<(int Low, int High)>();
                for (int i = 0; i < written.Count; i++)
                {
                    var (low, role) = written[i];
                    if (i + 2 < written.Count && written[i + 1].Role == Role.Dash)
                    {
                        if (role == Role.NeverFirst) throw refusal(@"a character range that starts with a first ']' or with \-");
                        i += 2;
                    }
                    int high = written[i].Character;
                    if (high < low) throw refusal("a character range out of order");
                    all.Add((low, high));
                }
                return TakeOf(all, negated);
            }
        }

        static Step Merged(IEnumerable<(int Low, int High)> ranges, bool negated)
        {
            var lows = new List<int>();
            var highs = new List<int>();
            foreach (var (low, high) in ranges.OrderBy(range => range.Low))
            {
                int last = highs.Count - 1;
                if (last >= 0 && low <= highs[last] + 1)
                {
                    highs[last] = Math.Max(highs[last], high);
                    continue;
                }
                lows.Add(low);
                highs.Add(high);
            }
            return new Step(lows.ToArray(), highs.ToArray(), negated);
        }

        /// <summary>Every character that has other cases, with all of them, by Unicode's simple case folding.</summary>
        static class Cases
        {
            internal static readonly Dictionary<int, List<int>> Of = Read();

            static Dictionary<int, List<int>> Read()
            {
                var cases = new Dictionary<int, List<int>>();
                foreach (int[] run in Folding.Runs)
                {
                    for (int i = 0; i < run[1]; i++)
                    {
                        int letter = run[0] + i * run[2];
                        int folded = letter - run[3];
                        if (!cases.TryGetValue(folded, out List<int> same)) cases[folded] = same = new List<int> { folded };
                        same.Add(letter);
                        cases[letter] = same;
                    }
                }
                return cases;
            }
        }

        static List<(int Low, int High)> InEveryCase(IEnumerable<(int Low, int High)> ranges)
        {
            var result = new List<(int Low, int High)>();
            foreach (var (low, high) in ranges)
            {
                result.Add((low, high));
                if (high - low < Cases.Of.Count)
                {
                    for (int c = low; c <= high; c++)
                    {
                        if (Cases.Of.TryGetValue(c, out List<int> letters)) result.AddRange(letters.Select(letter => (letter, letter)));
                    }
                    continue;
                }
                foreach (var letters in Cases.Of)
                {
                    if (low <= letters.Key && letters.Key <= high) result.AddRange(letters.Value.Select(letter => (letter, letter)));
                }
            }
            return result;
        }

        static readonly Step LineFeed = Merged(new[] { ((int)'\n', (int)'\n') }, false);
        static readonly Step Word = Merged(new[] { ((int)'0', (int)'9'), ('A', 'Z'), ('_', '_'), ('a', 'z') }, false);

        /// <summary>What an assertion asks of the character beside it, or the edge where there is none.</summary>
        enum Neighbour { Edge, LineFeed, Word, Other }

        static Neighbour NeighbourOf(int c) =>
            c == None ? Neighbour.Edge : c == '\n' ? Neighbour.LineFeed : Word.Holds(c) ? Neighbour.Word : Neighbour.Other;

        static bool IsTrue(Assertion assertion, Neighbour before, Neighbour after)
        {
            switch (assertion)
            {
                case Assertion.Start: return before == Neighbour.Edge;
                case Assertion.End: return after == Neighbour.Edge;
                case Assertion.LineStart: return before == Neighbour.Edge || before == Neighbour.LineFeed;
                case Assertion.LineEnd: return after == Neighbour.Edge || after == Neighbour.LineFeed;
                default: return ((before == Neighbour.Word) != (after == Neighbour.Word)) == (assertion == Assertion.Boundary);
            }
        }

        /// <summary>Every step a test could be at between two characters, and where each kind of character leads from there.</summary>
        sealed class State
        {
            internal readonly List<int> Steps;
            internal readonly Neighbour Before;
            internal readonly State[] Next;

            internal State(List<int> steps, Neighbour before, int kinds)
            {
                Steps = steps;
                Before = before;
                Next = new State[kinds];
            }
        }

        static readonly State Matched = new State(null, Neighbour.Edge, 0);

        /// <summary>What a pattern keeps between tests. One test at a time uses it.</summary>
        sealed class States
        {
            internal readonly Dictionary<string, State> ByKey = new Dictionary<string, State>();
            internal int Size;
        }

        readonly Step[] steps;

        /// <summary>The lowest character of each kind: the pattern tells no two characters of one kind apart.</summary>
        readonly int[] lowest;
        readonly int[] ascii;

        /// <summary>One for each test that has run at the same time as others.</summary>
        readonly ConcurrentBag<States> kept = new ConcurrentBag<States>();

        Matcher(Step[] steps, SortedSet<int> edges)
        {
            this.steps = steps;
            lowest = edges.ToArray();
            ascii = Enumerable.Range(0, 128).Select(KindOf).ToArray();
        }

        int KindOf(int c)
        {
            int found = Array.BinarySearch(lowest, c);
            return found >= 0 ? found : ~found - 1;
        }

        bool IsMatch(string input)
        {
            if (!kept.TryTake(out States states)) states = new States();
            try
            {
                State state = StateOf(states, new List<int> { 0 }, Neighbour.Edge);
                for (int i = 0; i < input.Length; i++)
                {
                    int c = input[i];
                    if (c >= 0x80 && (c = PointAt(input, i)) > 0xffff) i++;
                    int kind = c < 0x80 ? ascii[c] : KindOf(c);
                    state = state.Next[kind] ?? Advance(states, state, kind);
                    if (state == Matched) return true;
                }
                return (state.Next[lowest.Length] ?? Advance(states, state, lowest.Length)) == Matched;
            }
            finally
            {
                kept.Add(states);
            }
        }

        State StateOf(States states, List<int> at, Neighbour before)
        {
            string key = new string(at.Select(i => (char)i).Append((char)before).ToArray());
            if (states.ByKey.TryGetValue(key, out State state)) return state;
            state = new State(at, before, lowest.Length + 1);
            states.ByKey.Add(key, state);
            states.Size += at.Count + state.Next.Length;
            return state;
        }

        State Advance(States states, State state, int kind)
        {
            int c = kind < lowest.Length ? lowest[kind] : None;
            Neighbour after = NeighbourOf(c);
            List<int> reached = Reach(state, after);
            if (reached == null) return state.Next[kind] = Matched;
            var following = new List<int> { 0 };
            foreach (int i in reached) if (c != None && steps[i].Takes(c)) following.Add(i + 1);
            following.Sort();
            if (states.Size <= MaxKept) return state.Next[kind] = StateOf(states, following, after);
            states.ByKey.Clear();
            states.Size = 0;
            return StateOf(states, following, after);
        }

        /// <summary>Each step that takes a character and is reached from a state, or null where the pattern's end is.</summary>
        List<int> Reach(State state, Neighbour after)
        {
            var reached = new List<int>();
            var seen = new bool[steps.Length + 1];
            var pending = new Stack<int>(state.Steps);
            while (pending.Count > 0)
            {
                int i = pending.Pop();
                if (seen[i]) continue;
                seen[i] = true;
                if (i == steps.Length) return null;
                Step step = steps[i];
                switch (step.Kind)
                {
                    case Kind.Take:
                        reached.Add(i);
                        break;
                    case Kind.Skip:
                        pending.Push(i + step.Distance);
                        break;
                    case Kind.OrSkip:
                        pending.Push(i + step.Distance);
                        pending.Push(i + 1);
                        break;
                    case Kind.Assert:
                        if (IsTrue(step.Assertion, state.Before, after)) pending.Push(i + 1);
                        break;
                }
            }
            return reached;
        }
    }
}
