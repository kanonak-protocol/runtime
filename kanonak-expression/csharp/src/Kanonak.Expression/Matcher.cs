using System;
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
    /// over the text.</remarks>
    internal sealed class Matcher
    {
        /// <summary>A pattern's steps once its counts are written out: <c>a{3}</c> is three. A larger one is refused.</summary>
        const int MaxSteps = 10_000;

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

            internal static Step One(int c) => new Step(new[] { c }, new[] { c }, false);

            internal static Step OrSkip(int distance) => new Step(Kind.OrSkip, distance);

            internal static Step Skip(int distance) => new Step(Kind.Skip, distance);

            internal bool Holds(int c)
            {
                int found = Array.BinarySearch(Highs, c);
                int at = found >= 0 ? found : ~found;
                return at < Highs.Length && Lows[at] <= c;
            }
        }

        /// <summary>A bare <c>-</c> may make a range, and a first <c>]</c> or a <c>\-</c> may not start one.</summary>
        enum Role { Plain, Dash, NeverFirst }

        sealed class Group
        {
            internal readonly List<List<Step>> Alternatives = new List<List<Step>>();
            internal List<Step> Sequence = new List<Step>();
        }

        readonly Step[] steps;
        readonly bool ignoresCase;

        Matcher(Step[] steps, bool ignoresCase)
        {
            this.steps = steps;
            this.ignoresCase = ignoresCase;
        }

        /// <summary>Compiles a pattern, or throws what <paramref name="refusal"/> makes of what puts it outside the subset.</summary>
        internal static Matcher Compile(string pattern, Func<string, Exception> refusal)
        {
            var compiler = new Compiler(pattern, refusal);
            compiler.ReadFlags();
            Step[] steps = compiler.ReadAlternatives().ToArray();
            return new Matcher(steps, compiler.Has('i'));
        }

        /// <summary>A text's code points. A lone surrogate is one of its own.</summary>
        static int[] Points(string text)
        {
            var points = new List<int>(text.Length);
            for (int i = 0; i < text.Length; i++)
            {
                bool pair = i + 1 < text.Length && char.IsSurrogatePair(text[i], text[i + 1]);
                points.Add(pair ? char.ConvertToUtf32(text[i], text[++i]) : text[i]);
            }
            return points.ToArray();
        }

        static string Text(int point) =>
            point == None ? "" : point <= 0xffff ? ((char)point).ToString() : char.ConvertFromUtf32(point);

        sealed class Compiler
        {
            readonly int[] characters;
            readonly Func<string, Exception> refusal;
            int at;
            string flags = "";
            bool classHeldBracket;

            internal Compiler(string pattern, Func<string, Exception> refusal)
            {
                characters = Points(pattern);
                this.refusal = refusal;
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
                        int[] excluded = Has('s') ? new int[0] : new int[] { '\n' };
                        return new Step(excluded, excluded, true);
                    case '[': return ReadClass();
                    case '\\': return ReadEscape();
                    case ']' when classHeldBracket:
                        throw refusal(@"']' after a character class that holds '[' (write \[ and \])");
                    default: return Step.One(c);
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
                if (!Shorthands.TryGetValue(negated ? c + 'a' - 'A' : c, out string shorthand)) return Step.One(ReadEscaped());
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
                all.Sort();
                var lows = new List<int>();
                var highs = new List<int>();
                foreach (var (low, high) in all)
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
        }

        /// <summary>Every character's letters of the other cases, itself among them, by Unicode's simple case folding.</summary>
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

        internal bool IsMatch(string input) => new Test(this, Points(input)).Run();

        bool Takes(int step, int c)
        {
            Step take = steps[step];
            bool holds = ignoresCase && Cases.Of.TryGetValue(c, out List<int> letters) ? letters.Exists(take.Holds) : take.Holds(c);
            return holds != take.Negated;
        }

        sealed class Test
        {
            readonly Matcher matcher;
            readonly int[] text;
            readonly int[] reachedAt;
            readonly Stack<int> pending = new Stack<int>();

            internal Test(Matcher matcher, int[] text)
            {
                this.matcher = matcher;
                this.text = text;
                reachedAt = Enumerable.Repeat(-1, matcher.steps.Length + 1).ToArray();
            }

            internal bool Run()
            {
                var current = new List<int>();
                var following = new List<int>();
                for (int at = 0; ; at++)
                {
                    if (Reach(0, at, current)) return true;
                    if (at == text.Length) return false;
                    foreach (int step in current)
                    {
                        if (matcher.Takes(step, text[at]) && Reach(step + 1, at + 1, following)) return true;
                    }
                    (current, following) = (following, current);
                    following.Clear();
                }
            }

            /// <summary>Adds each step that takes a character and is reached from <paramref name="from"/>; true where the
            /// pattern's end is.</summary>
            bool Reach(int from, int at, List<int> into)
            {
                pending.Clear();
                pending.Push(from);
                while (pending.Count > 0)
                {
                    int i = pending.Pop();
                    if (reachedAt[i] == at) continue;
                    reachedAt[i] = at;
                    if (i == matcher.steps.Length) return true;
                    Step step = matcher.steps[i];
                    switch (step.Kind)
                    {
                        case Kind.Take:
                            into.Add(i);
                            break;
                        case Kind.Skip:
                            pending.Push(i + step.Distance);
                            break;
                        case Kind.OrSkip:
                            pending.Push(i + step.Distance);
                            pending.Push(i + 1);
                            break;
                        case Kind.Assert:
                            if (IsTrue(step.Assertion, at)) pending.Push(i + 1);
                            break;
                    }
                }
                return false;
            }

            bool IsTrue(Assertion assertion, int at)
            {
                switch (assertion)
                {
                    case Assertion.Start: return at == 0;
                    case Assertion.End: return at == text.Length;
                    case Assertion.LineStart: return at == 0 || text[at - 1] == '\n';
                    case Assertion.LineEnd: return at == text.Length || text[at] == '\n';
                    default: return (IsWord(at - 1) != IsWord(at)) == (assertion == Assertion.Boundary);
                }
            }

            bool IsWord(int at)
            {
                if (at < 0 || at >= text.Length) return false;
                int c = text[at];
                return c >= '0' && c <= '9' || c >= 'A' && c <= 'Z' || c == '_' || c >= 'a' && c <= 'z';
            }
        }
    }
}
