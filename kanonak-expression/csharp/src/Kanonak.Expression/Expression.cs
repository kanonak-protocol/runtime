using System;
using System.Collections.Generic;
using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;

namespace Kanonak.Expression
{
    /// <summary>
    /// A node in the expression tree. <see cref="Type"/> is the operator/literal/leaf
    /// canonical URI (versionless: <c>publisher/package/name</c>); operand keys are the
    /// frozen <c>tx</c> operand property local names, held in <see cref="Fields"/>.
    /// Unknown fields are ignored by the kernel and available to <c>resolve</c> for
    /// domain leaves.
    /// </summary>
    public sealed class ExprNode
    {
        public string Type;
        public Dictionary<string, object> Fields;

        public ExprNode(string type, Dictionary<string, object> fields = null)
        {
            Type = type;
            Fields = fields ?? new Dictionary<string, object>();
        }

        public object Get(string key)
        {
            return Fields != null && Fields.TryGetValue(key, out var v) ? v : null;
        }
    }

    /// <summary>A reference value — a member's canonical versionless URI identity.
    /// Distinct from string so Equals holds the cross-kind-is-false rule.</summary>
    public sealed class Ref : IEquatable<Ref>
    {
        public readonly string Uri;
        public Ref(string uri) { Uri = uri; }
        public bool Equals(Ref other) => other != null && other.Uri == Uri;
        public override bool Equals(object o) => o is Ref r && Equals(r);
        public override int GetHashCode() => Uri.GetHashCode();
        public override string ToString() => "Ref(" + Uri + ")";
    }

    /// <summary>An error raised by the expression runtime (domain/value violation).</summary>
    public sealed class ExpressionError : Exception
    {
        public ExpressionError(string message) : base(message) { }
    }

    /// <summary>The text forms <c>tx.UuidFormat</c> names: <c>canonical-uuid</c> and <c>hex-uuid</c>.</summary>
    public enum UuidFormat
    {
        Canonical,
        Hex,
    }

    /// <summary>The four kinds <c>tx.NormalizeKind</c> names: <c>trim-end</c>, <c>to-upper</c>,
    /// <c>to-lower</c> and <c>first-char</c>.</summary>
    public enum NormalizeKind
    {
        TrimEnd,
        ToUpper,
        ToLower,
        FirstChar,
    }

    /// <summary>
    /// Resolve any node the kernel does not recognise as an operator or literal — a
    /// binding (<c>tx.VarRef</c>), a host graph read (a property-read leaf returning a
    /// list), or a domain leaf — to a value (<c>double | string | Ref | List&lt;object&gt;</c>).
    /// <c>ctx</c> is opaque caller state; <c>evaluate</c> is handed back so a domain leaf
    /// containing sub-expressions can recurse into the kernel (WITH the lambda frames in
    /// force at the leaf, so a caller subtree keeps the lexical scope it was written in —
    /// runtime#25).
    /// </summary>
    public delegate object Resolve(ExprNode node, object ctx, Func<ExprNode, object, object> evaluate);

    /// <summary>Resolve an identity leaf inside an ordered comparison.</summary>
    public delegate string ResolveRef(ExprNode node, object ctx);

    /// <summary>Optional evaluation context for the ordered comparisons.</summary>
    public sealed class EvalOptions
    {
        public Dictionary<string, Dictionary<string, List<string>>> Closures;
        public ResolveRef ResolveRef;
    }

    /// <summary>
    /// One node of an evaluation trace — the verdict tree <c>Expr.Explain</c> returns.
    /// Short-circuited operands are ABSENT from Children; an iterating operator's children
    /// are its source trace followed by one body trace per visited element. A runtime
    /// return shape, not an ontology class.
    /// </summary>
    public sealed class TraceNode
    {
        public string Type;
        public object Value;
        public List<TraceNode> Children = new List<TraceNode>();
        public string LeftRef;
        public string RightRef;
    }

    /// <summary>
    /// Kanonak expression runtime (expressionRuntimeVersion "2") — a small, deterministic
    /// tree-walker that folds a <c>kanonak.org/transformations</c> + <c>kanonak.org/math</c>
    /// expression tree to a VALUE. An independent conformant C# port of the reference
    /// kernel, verified against the shared parity vectors.
    ///
    /// <para>VALUE DOMAIN (v2): <c>double | string | Ref | List&lt;object&gt;</c>. Booleans
    /// and comparison results remain 1/0; absence is the empty list — there is no null
    /// value. The kernel NEVER touches a graph.</para>
    ///
    /// <para>ERROR CONTRACT: computations fail LOUD, a UriPublisher/UriPackage/UriName ref
    /// that isn't publisher/package/name, a part given to <c>Concat</c> that is a URI segment
    /// with no value and text given to <c>Normalize</c> that holds a lone surrogate among them; UriPublisher, UriPackage and UriName of
    /// anything but a ref fold to absence, the empty list, the spec's "undefined" for a source
    /// with no URI; predicates fail CLOSED (Equals cross-kind, the ordering comparisons on
    /// non-numbers, and StartsWith on any operand but a string yield 0).</para>
    ///
    /// <para>MATCHES: the pinned RE2-compatible XSD-regex subset. .NET's Regex counts
    /// UTF-16 CODE UNITS — the pinned unit is CODE POINTS — so this engine owes the
    /// largest translations: <c>.</c> compiles to a surrogate-pair-aware alternation
    /// (one astral character is one <c>.</c>), and <c>\b</c>/<c>\B</c> compile to
    /// explicit ASCII-word-class lookarounds (.NET's native <c>\b</c> is Unicode).
    /// The shorthand expansions are load-bearing (.NET's native <c>\d</c>/<c>\w</c>/<c>\s</c>
    /// are Unicode); case folding pins to Unicode simple folding via
    /// IgnoreCase|CultureInvariant. Host lookaround in the COMPILED form is fine — the
    /// subset restriction is on what authors write.</para>
    /// </summary>
    /// <summary>The binding in force for an iterating body: the loopVar and element Index of the source value coerced to a list.</summary>
    public sealed class AlignedElement
    {
        public string LoopVar;
        public object Value;
    }

    /// <summary>One node of the expression paired with its verdict. Operand is the key on the PARENT expression
    /// through which the node was reached (null at the root); Index the position within a list operand or the
    /// element index of an iterating body; Element is set for an iterating body only.</summary>
    public sealed class AlignedNode
    {
        public ExprNode Expr;
        public TraceNode Trace;
        public string Operand;
        public int? Index;
        public AlignedElement Element;
        public List<AlignedNode> Children = new List<AlignedNode>();
    }

    /// <summary>One part of a <c>Concat</c>, as a host evaluated it: the part's node type, and its value.</summary>
    public sealed class ConcatPart
    {
        public readonly string Type;
        public readonly object Value;

        /// <exception cref="ArgumentNullException"><paramref name="type"/> or <paramref name="value"/> is null.</exception>
        public ConcatPart(string type, object value)
        {
            Type = type ?? throw new ArgumentNullException(nameof(type));
            Value = value ?? throw new ArgumentNullException(nameof(value));
        }
    }

    public static class Expr
    {
        /// <summary>The frozen expression-runtime version (determinism contract). Not hashed.</summary>
        public const string ExpressionRuntimeVersion = "2";

        const string TX = "kanonak.org/transformations";
        const string MATH = "kanonak.org/math";

        static ExpressionError Err(string msg) => new ExpressionError(msg);

        // -- helpers ----------------------------------------------------------

        static string KindOf(object v)
        {
            if (v is double) return "number";
            if (v is string) return "string";
            if (v is Ref) return "ref";
            if (v is List<object>) return "list";
            return "unknown";
        }

        static double RequireNum(object v, string op)
        {
            if (v is double d) return d;
            throw Err(op + " requires a numeric operand, got " + KindOf(v));
        }

        static bool Truthy(double n) => n != 0.0;
        static double Bool(bool b) => b ? 1.0 : 0.0;

        /// <summary>A BooleanLiteral's value, read as xsd:boolean reads it: the booleans, or the lexical forms true,
        /// false, 1 and 0. Anything else is refused, since it was once read as false without a word
        /// (kanonak-protocol/runtime#103).</summary>
        static bool BooleanLiteralValue(ExprNode node)
        {
            if (node.Fields == null || !node.Fields.TryGetValue("booleanLiteral", out var b))
                throw Err("BooleanLiteral is missing booleanLiteral");
            if (b is bool flag) return flag;
            if (b is string s)
            {
                if (s == "true" || s == "1") return true;
                if (s == "false" || s == "0") return false;
            }
            var held = b is string text ? "\"" + text + "\"" : b == null ? "null" : KindOf(b);
            throw Err("BooleanLiteral's booleanLiteral must be an xsd:boolean (true, false, \"1\" or \"0\"), got " + held);
        }

        static void RequireDomain(bool ok, string msg) { if (!ok) throw Err(msg); }

        static double FlooredMod(double a, double b)
        {
            RequireDomain(b != 0.0, "Modulo by zero");
            return a - b * Math.Floor(a / b);
        }

        static double RoundHalfAway(double a)
        {
            // Never by adding a half: that sum is itself rounded, to the next whole number for some values (runtime#121).
            double below = Math.Floor(Math.Abs(a));
            double rounded = Math.Abs(a) - below >= 0.5 ? below + 1 : below;
            return a < 0 ? -rounded : rounded;
        }

        /// <summary>Polymorphic tx.Equals: scalars by value, refs by URI identity, lists
        /// never equal, cross-kind false. Never errors.</summary>
        static bool ValuesEqual(object a, object b)
        {
            if (a is double x && b is double y) return x == y;
            if (a is string s && b is string t) return s == t;
            if (a is Ref r && b is Ref q) return r.Equals(q);
            return false;
        }

        static ExprNode Operand(ExprNode node, string key)
        {
            if (node.Get(key) is ExprNode n) return n;
            throw Err(node.Type + " is missing operand '" + key + "'");
        }

        static double ToNumber(object v)
        {
            if (v is double d) return d;
            if (v is int i) return i;
            if (v is long l) return l;
            if (v is string s && double.TryParse(s, System.Globalization.NumberStyles.Float,
                System.Globalization.CultureInfo.InvariantCulture, out var p)) return p;
            throw Err("not a number: " + v);
        }

        /// <summary>A literal node's value, or null when not a literal (the domain has no
        /// null values, so null is safe as the not-a-literal sentinel).</summary>
        static object LiteralValue(ExprNode node)
        {
            switch (node.Type)
            {
                case INTEGER_LITERAL: return ToNumber(node.Get("integerLiteral"));
                case DECIMAL_LITERAL: return ToNumber(node.Get("decimalLiteral"));
                case BOOLEAN_LITERAL: return Bool(BooleanLiteralValue(node));
                case STRING_LITERAL:
                {
                    if (node.Get("stringLiteral") is string s) return s;
                    throw Err("StringLiteral is missing stringLiteral");
                }
                case URI_LITERAL:
                {
                    if (node.Get("refTo") is string r && r.Length > 0) return new Ref(r);
                    throw Err("UriLiteral is missing refTo");
                }
                default: return null;
            }
        }

        /// <summary>
        /// ECMAScript's Number::toString of a finite, non-zero double: RFC 8785's number notation, plain while
        /// -6 &lt; n &lt;= 21. "R" gives the shortest round-tripping digits on .NET Core 3.0 and later; only the
        /// notation is re-derived.
        /// </summary>
        static string EcmaScriptDoubleToken(double d)
        {
            string sign = d < 0 ? "-" : "";
            string shortest = Math.Abs(d).ToString("R", CultureInfo.InvariantCulture);
            int e = shortest.IndexOf('E');
            string mantissa = e < 0 ? shortest : shortest.Substring(0, e);
            int exponent = e < 0 ? 0 : int.Parse(shortest.Substring(e + 1), NumberStyles.AllowLeadingSign, CultureInfo.InvariantCulture);
            int dot = mantissa.IndexOf('.');
            string intPart = dot < 0 ? mantissa : mantissa.Substring(0, dot);
            string fracPart = dot < 0 ? "" : mantissa.Substring(dot + 1);
            string combined = intPart + fracPart;
            string trimmed = combined.TrimStart('0');
            int lead = combined.Length - trimmed.Length;
            string digits = trimmed.TrimEnd('0');
            int n = intPart.Length - lead + exponent;
            int k = digits.Length;
            string body;
            if (k <= n && n <= 21)
                body = digits + new string('0', n - k);
            else if (0 < n && n <= 21)
                body = digits.Substring(0, n) + "." + digits.Substring(n);
            else if (-6 < n && n <= 0)
                body = "0." + new string('0', -n) + digits;
            else
            {
                int exp = n - 1;
                string head = k == 1 ? digits : digits.Substring(0, 1) + "." + digits.Substring(1);
                body = head + "e" + (exp >= 0 ? "+" : "-") + Math.Abs(exp).ToString(CultureInfo.InvariantCulture);
            }
            return sign + body;
        }

        /// <summary>ECMAScript's number-to-string.</summary>
        static string FormatNumber(double n)
        {
            if (n == 0) return "0";
            if (double.IsNaN(n)) return "NaN";
            if (double.IsInfinity(n)) return n > 0 ? "Infinity" : "-Infinity";
            return EcmaScriptDoubleToken(n);
        }

        static string JoinElement(object v)
        {
            if (v is string s) return s;
            if (v is double d) return FormatNumber(d);
            if (v is Ref r)
            {
                int i = r.Uri.LastIndexOf('/');
                return i >= 0 ? r.Uri.Substring(i + 1) : r.Uri;
            }
            throw Err("Join cannot stringify a nested list");
        }

        static bool IsSetValue(object v)
        {
            if (v is string s) return s.Length > 0;
            if (v is List<object> l) return l.Count > 0;
            return true;
        }

        // -- dispatch ---------------------------------------------------------

        struct Arity
        {
            public string Kind, A, B, C;
            public Arity(string kind, string a, string b = null, string c = null)
            { Kind = kind; A = a; B = b; C = c; }
        }

        static readonly Arity Arith = new Arity("binary", "arithLeft", "arithRight");
        static readonly Arity Compare = new Arity("binary", "compareLeft", "compareRight");
        static readonly Arity ValueA = new Arity("unary", "value");

        /// <summary>Operand shape per operator, derived from the <c>tx</c> superclass hierarchy.
        /// <c>Not</c> is a direct Expression subclass with boolean (not numeric-unary) semantics —
        /// dispatched by name in the fold, not via this table.</summary>
        static readonly Dictionary<string, Arity> OperatorArities = new Dictionary<string, Arity>
        {
            [TX + "/Add"] = Arith,
            [TX + "/Subtract"] = Arith,
            [TX + "/Multiply"] = Arith,
            [TX + "/Divide"] = Arith,
            [MATH + "/Power"] = Arith,
            [MATH + "/Modulo"] = Arith,
            [MATH + "/Minimum"] = Arith,
            [MATH + "/Maximum"] = Arith,

            [TX + "/Abs"] = ValueA,
            [TX + "/Negate"] = ValueA,
            [MATH + "/Exp"] = ValueA,
            [MATH + "/Ln"] = ValueA,
            [MATH + "/Log10"] = ValueA,
            [MATH + "/Sqrt"] = ValueA,
            [MATH + "/Floor"] = ValueA,
            [MATH + "/Ceil"] = ValueA,
            [MATH + "/Round"] = ValueA,
            [MATH + "/Sign"] = ValueA,

            [TX + "/Equals"] = Compare,
            [TX + "/GreaterThan"] = Compare,
            [TX + "/LessThan"] = Compare,
            [TX + "/GreaterThanOrEqual"] = Compare,
            [TX + "/LessThanOrEqual"] = Compare,
            [STARTS_WITH] = Compare,

            [TX + "/And"] = new Arity("nary", "operands"),
            [TX + "/Or"] = new Arity("nary", "operands"),

            [MATH + "/Clip"] = new Arity("ternary", "clipValue", "clipLower", "clipUpper"),
        };

        static Arity? OperatorArity(string typ)
            => typ != null && OperatorArities.TryGetValue(typ, out var a) ? a : (Arity?)null;

        // The operators the fold dispatches by name, beside its tables.
        const string NOT = TX + "/Not";
        const string IS_AT_LEAST = TX + "/IsAtLeast";
        const string DOMINATES = TX + "/Dominates";
        const string CONTAINS = TX + "/Contains";
        const string IS_SET = TX + "/IsSet";
        const string LIST_ITEM_AT = TX + "/ListItemAt";
        const string MATCHES = TX + "/Matches";
        const string NAME_BASED_UUID = TX + "/NameBasedUuid";
        const string EPOCH_MILLISECONDS = TX + "/EpochMilliseconds";
        const string EPOCH_DAYS = TX + "/EpochDays";
        const string URI_PUBLISHER = TX + "/UriPublisher";
        const string URI_PACKAGE = TX + "/UriPackage";
        const string URI_NAME = TX + "/UriName";
        const string STARTS_WITH = TX + "/StartsWith";

        // The literal classes the kernel answers itself (see LiteralValue).
        const string INTEGER_LITERAL = TX + "/IntegerLiteral";
        const string DECIMAL_LITERAL = TX + "/DecimalLiteral";
        const string BOOLEAN_LITERAL = TX + "/BooleanLiteral";
        const string STRING_LITERAL = TX + "/StringLiteral";
        const string URI_LITERAL = TX + "/UriLiteral";

        static double Unary(string typ, double x)
        {
            switch (typ)
            {
                case TX + "/Abs": return Math.Abs(x);
                case TX + "/Negate": return -x;
                case MATH + "/Exp": return Math.Exp(x);
                case MATH + "/Ln": RequireDomain(x > 0, "Ln of a non-positive number"); return Math.Log(x);
                case MATH + "/Log10": RequireDomain(x > 0, "Log10 of a non-positive number"); return Math.Log10(x);
                case MATH + "/Sqrt": RequireDomain(x >= 0, "Sqrt of a negative number"); return Math.Sqrt(x);
                case MATH + "/Floor": return Math.Floor(x);
                case MATH + "/Ceil": return Math.Ceiling(x);
                case MATH + "/Round": return RoundHalfAway(x);
                case MATH + "/Sign": return Math.Sign(x);
                default: throw Err("No unary primitive for " + typ);
            }
        }

        static double BinaryArith(string typ, double a, double b)
        {
            switch (typ)
            {
                case TX + "/Add": return a + b;
                case TX + "/Subtract": return a - b;
                case TX + "/Multiply": return a * b;
                case TX + "/Divide": RequireDomain(b != 0, "Divide by zero"); return a / b;
                case MATH + "/Power": return Math.Pow(a, b);
                case MATH + "/Modulo": return FlooredMod(a, b);
                case MATH + "/Minimum": return Math.Min(a, b);
                case MATH + "/Maximum": return Math.Max(a, b);
                default: throw Err("No arithmetic primitive for " + typ);
            }
        }

        static bool IsOrderComparison(string typ)
            => typ == TX + "/GreaterThan" || typ == TX + "/LessThan"
            || typ == TX + "/GreaterThanOrEqual" || typ == TX + "/LessThanOrEqual";

        static double BinaryOrder(string typ, double a, double b)
        {
            switch (typ)
            {
                case TX + "/GreaterThan": return Bool(a > b);
                case TX + "/LessThan": return Bool(a < b);
                case TX + "/GreaterThanOrEqual": return Bool(a >= b);
                case TX + "/LessThanOrEqual": return Bool(a <= b);
                default: throw Err("No ordering primitive for " + typ);
            }
        }

        /// <summary>IteratingExpression operators: <c>source</c> + <c>loopVar</c> + the body operand.</summary>
        static readonly Dictionary<string, string> IteratorBodies = new Dictionary<string, string>
        {
            [TX + "/ForEach"] = "emit",
            [TX + "/ListMap"] = "mapBody",
            [TX + "/Filter"] = "predicate",
        };

        static string IteratorBody(string typ)
            => typ != null && IteratorBodies.TryGetValue(typ, out var k) ? k : null;

        /// <summary>ListSourcedExpression / ListAggregate operators: one <c>source</c> operand,
        /// evaluated as a list (see <see cref="ListFold"/>).</summary>
        static readonly HashSet<string> ListFolds = new HashSet<string>
        {
            TX + "/Count", TX + "/Sum", TX + "/Min", TX + "/Max",
            TX + "/Average", TX + "/Median", TX + "/Join", TX + "/Reverse",
        };

        static bool IsListFold(string typ) => typ != null && ListFolds.Contains(typ);

        static object ListFold(string typ, List<object> items, ExprNode node)
        {
            string name = typ.Substring(typ.LastIndexOf('/') + 1);
            switch (typ)
            {
                case TX + "/Count": return (double)items.Count;
                case TX + "/Sum":
                {
                    double total = 0;
                    foreach (var el in items) total += RequireNum(el, "Sum");
                    return total;
                }
                case TX + "/Min": case TX + "/Max":
                {
                    if (items.Count == 0) throw Err(name + " on an empty list is undefined; guard with IsSet");
                    double best = RequireNum(items[0], name);
                    for (int i = 1; i < items.Count; i++)
                    {
                        double v = RequireNum(items[i], name);
                        if ((name == "Min" && v < best) || (name == "Max" && v > best)) best = v;
                    }
                    return best;
                }
                case TX + "/Average":
                {
                    if (items.Count == 0) throw Err("Average on an empty list is undefined; guard with IsSet");
                    double total = 0;
                    foreach (var el in items) total += RequireNum(el, "Average");
                    return total / items.Count;
                }
                case TX + "/Median":
                {
                    if (items.Count == 0) throw Err("Median on an empty list is undefined; guard with IsSet");
                    var nums = new double[items.Count];
                    for (int i = 0; i < nums.Length; i++) nums[i] = RequireNum(items[i], "Median");
                    Array.Sort(nums);
                    int middle = nums.Length / 2;
                    return nums.Length % 2 == 1 ? nums[middle] : (nums[middle - 1] + nums[middle]) / 2;
                }
                case TX + "/Join":
                {
                    string sep = node.Get("separator") as string ?? "";
                    var sb = new StringBuilder();
                    for (int i = 0; i < items.Count; i++)
                    {
                        if (i > 0) sb.Append(sep);
                        sb.Append(JoinElement(items[i]));
                    }
                    return sb.ToString();
                }
                case TX + "/Reverse":
                {
                    var outList = new List<object>(items);
                    outList.Reverse();
                    return outList;
                }
                default: throw Err("No list fold for " + typ);
            }
        }

        /// <summary>KindPredicate operators the kernel can answer over ITS value domain.
        /// <c>IsBoolean</c> and <c>IsEmbedded</c> name kinds that exist only in a host object
        /// model (booleans are 1/0 numbers here; embedded nodes never enter the kernel), so they
        /// are NOT dispatch entries — they fall through to the caller's resolve, where the host
        /// answers with full fidelity.</summary>
        static readonly HashSet<string> KindPredicates = new HashSet<string>
        {
            TX + "/IsString", TX + "/IsNumber", TX + "/IsReference", TX + "/IsList",
        };

        static bool IsKindPredicate(string typ) => typ != null && KindPredicates.Contains(typ);

        static double KindPredicate(string typ, object v)
        {
            switch (typ)
            {
                case TX + "/IsString": return Bool(v is string);
                case TX + "/IsNumber": return Bool(v is double);
                case TX + "/IsReference": return Bool(v is Ref);
                case TX + "/IsList": return Bool(v is List<object>);
                default: throw Err("No kind predicate for " + typ);
            }
        }

        // -- Matches: the pinned RE2-compatible XSD-regex subset ---------------

        static readonly Regex FlagPrefix = new Regex(@"^\(\?([ims]+)\)");
        static readonly Regex Quantifier = new Regex(@"^\{\d+(,\d*)?\}");
        const string AllowedEscapes = @"dDwWsSbBnrtfv.*+?()[]{}|^$\/";

        // The ASCII word-boundary lookarounds — .NET's native \b is Unicode.
        const string Word = "[0-9A-Za-z_]";
        static readonly string BBoundary =
            "(?:(?<=" + Word + ")(?!" + Word + ")|(?<!" + Word + ")(?=" + Word + "))";
        static readonly string BNonBoundary =
            "(?:(?<=" + Word + ")(?=" + Word + ")|(?<!" + Word + ")(?!" + Word + "))";

        // Code-point `.` — one astral character (a surrogate pair) is ONE dot.
        const string DotNoNewline = "(?:[\uD800-\uDBFF][\uDC00-\uDFFF]|[^\n\uD800-\uDFFF])";
        const string DotAllPoints = "(?:[\uD800-\uDBFF][\uDC00-\uDFFF]|[^\uD800-\uDFFF])";

        /// <summary>
        /// Validate a <c>Matches</c> pattern against the pinned subset — the intersection of RE2
        /// and the host regex engines, chosen so every port compiles the same pattern to the same
        /// language. RE2 is both the restrictive common denominator and ReDoS-safe (no
        /// catastrophic backtracking), which is a REQUIREMENT for a predicate that may gate on
        /// adversarial input. Out-of-subset constructs are a LOUD <see cref="ExpressionError"/>,
        /// the same discipline as Round/Modulo; WIDENING the subset later (an error becoming a
        /// defined result) is additive within v2.
        /// </summary>
        /// <remarks>
        /// <para>COUNTING UNIT — pinned: <c>.</c> and quantifiers count Unicode CODE POINTS, in
        /// every port. An astral-plane character (a surrogate pair in UTF-16 hosts) is ONE
        /// <c>.</c>, and <c>.{3}</c> matches exactly three code points.</para>
        /// <para>Allowed: literals; <c>.</c>; anchors <c>^</c> <c>$</c>; alternation <c>|</c>;
        /// groups <c>(...)</c>, <c>(?:...)</c>; a WHOLE-PATTERN flag prefix over <c>i</c>/<c>m</c>/<c>s</c>
        /// (<c>(?i)</c> at position 0 only, each flag at most once); quantifiers <c>*</c> <c>+</c>
        /// <c>?</c> <c>{m}</c> <c>{m,}</c> <c>{m,n}</c>; character classes with ranges and negation;
        /// escapes <c>\d \D \w \W \s \S \b \B \n \r \t \f \v \xHH</c>, escaped syntax punctuation
        /// (<c>\. \* \+ \? \( \) \[ \] \{ \} \| \^ \$ \\ \/</c>), and <c>\-</c> inside character
        /// classes.</para>
        /// <para>Rejected (divergent or unsafe across engines): lookahead/lookbehind, named groups,
        /// backreferences (<c>\1</c>…, <c>\k</c>), MID-pattern flag groups (<c>(?i:…)</c>), a
        /// REPEATED flag in the prefix (<c>(?ii)</c>), <c>\p{…}</c>/<c>\P{…}</c> unicode property
        /// classes, POSIX classes (<c>[[:alpha:]]</c>), class intersection (<c>&amp;&amp;</c>),
        /// atomic groups, conditionals, comments, octal/<c>\u</c>/<c>\x{…}</c> escapes, escaped
        /// space, <c>\-</c> outside a class, and a bare unescaped <c>{</c> that is not a
        /// quantifier (literal braces must be escaped).</para>
        /// <para>A thin wrapper over the same parse the evaluator runs, so a pattern
        /// <see cref="Matches"/> (and <c>tx.Matches</c>) evaluates is exactly a pattern this
        /// checker accepts — the two cannot drift apart.</para>
        /// </remarks>
        /// <param name="pattern">The whole authored pattern, flag prefix included.</param>
        /// <exception cref="ExpressionError">The pattern is outside the pinned subset.</exception>
        /// <exception cref="ArgumentNullException"><paramref name="pattern"/> is null.</exception>
        public static void ValidateMatchesPattern(string pattern)
        {
            if (pattern == null) throw new ArgumentNullException(nameof(pattern));
            ParseMatchesPattern(pattern);
        }

        /// <summary>THE definition of a valid <c>Matches</c> pattern: the single
        /// place that decides what the pinned subset accepts AND how a whole
        /// pattern decomposes into its flag prefix and body. Every diagnostic
        /// quotes the WHOLE pattern the caller passed, never the stripped body.</summary>
        static (string Flags, string Body) ParseMatchesPattern(string pattern)
        {
            void Fail(string what)
                => throw Err("Matches pattern is outside the pinned regex subset (" + what + "): " + pattern);

            // Whole-pattern flag prefix - position 0 only, over i/m/s, EACH AT MOST
            // ONCE. The repeat rule is the subset's, not the host engine's: the JS
            // engine rejects (?ii) at compile time while the Go, Python and Rust
            // engines accept it, so the subset decides rather than the host.
            string flags = "";
            string body = pattern;
            var prefix = FlagPrefix.Match(pattern);
            if (prefix.Success)
            {
                flags = prefix.Groups[1].Value;
                var seen = new HashSet<char>();
                foreach (var f in flags)
                    if (!seen.Add(f)) Fail("repeated flag in prefix (?" + flags + ")");
                body = pattern.Substring(prefix.Length);
            }
            bool inClass = false;
            int n = body.Length;
            for (int i = 0; i < n; i++)
            {
                char c = body[i];
                if (c == '\\')
                {
                    if (i + 1 >= n) Fail("trailing backslash");
                    char e = body[i + 1];
                    if (e == 'x')
                    {
                        if (i + 2 < n && body[i + 2] == '{') Fail(@"\x{…} escape");
                        if (i + 3 >= n || !Uri.IsHexDigit(body[i + 2]) || !Uri.IsHexDigit(body[i + 3]))
                            Fail(@"\x escape must be \xHH");
                        i += 3;
                        continue;
                    }
                    if (e >= '0' && e <= '9') Fail(@"backreference or octal escape \" + e);
                    if (e == 'p' || e == 'P') Fail(@"unicode property class \" + e + "{…}");
                    if (e == 'k') Fail(@"named backreference \k");
                    if (e == 'u') Fail(@"\u escape");
                    if (e == '-')
                    {
                        if (!inClass) Fail(@"\- outside a character class");
                        i++;
                        continue;
                    }
                    if ((e == 'b' || e == 'B' || e == 'D' || e == 'W' || e == 'S') && inClass)
                        Fail(@"\" + e + " inside a character class");
                    if (AllowedEscapes.IndexOf(e) < 0) Fail(@"escape \" + e);
                    i++;
                    continue;
                }
                if (inClass)
                {
                    if (c == ']') inClass = false;
                    else if (c == '&' && i + 1 < n && body[i + 1] == '&') Fail("character-class intersection &&");
                    else if (c == '[' && i + 1 < n && body[i + 1] == ':') Fail("POSIX class [[:…:]]");
                    continue;
                }
                if (c == '[') { inClass = true; continue; }
                if (c == '(' && i + 1 < n && body[i + 1] == '?')
                {
                    if (i + 2 >= n || body[i + 2] != ':') Fail("group construct (?");
                    i += 2;
                    continue;
                }
                if (c == '{')
                {
                    // A bare `{` must start a valid quantifier — the SCANNER enforces
                    // this uniformly (a literal brace is written \{).
                    if (!Quantifier.IsMatch(body.Substring(i)))
                        Fail("bare '{' that is not a quantifier (write \\{)");
                }
            }
            if (inClass) Fail("unterminated character class");
            return (flags, body);
        }

        /// <summary>The pinned ASCII expansions plus THIS engine's owed translations:
        /// `.` becomes the surrogate-pair-aware code-point alternation, and \b/\B become
        /// the explicit ASCII-boundary lookarounds.</summary>
        static string ExpandShorthandClasses(string body, bool dotAll, bool multiline)
        {
            var sb = new StringBuilder(body.Length + 32);
            bool inClass = false;
            int n = body.Length;
            for (int i = 0; i < n; i++)
            {
                char c = body[i];
                if (c == '\\')
                {
                    char e = body[i + 1]; // subset-validated: never trailing
                    string expansion = null;
                    if (inClass)
                    {
                        switch (e)
                        {
                            case 'd': expansion = "0-9"; break;
                            case 'w': expansion = "0-9A-Za-z_"; break;
                            case 's': expansion = @" \t\n\r\f\x0B"; break;
                        }
                    }
                    else
                    {
                        switch (e)
                        {
                            case 'd': expansion = "[0-9]"; break;
                            case 'D': expansion = "[^0-9]"; break;
                            case 'w': expansion = "[0-9A-Za-z_]"; break;
                            case 'W': expansion = "[^0-9A-Za-z_]"; break;
                            case 's': expansion = @"[ \t\n\r\f\x0B]"; break;
                            case 'S': expansion = @"[^ \t\n\r\f\x0B]"; break;
                            case 'b': expansion = BBoundary; break;
                            case 'B': expansion = BNonBoundary; break;
                        }
                    }
                    if (expansion != null) sb.Append(expansion);
                    else { sb.Append(c); sb.Append(e); }
                    i++;
                    continue;
                }
                if (!inClass && c == '.')
                {
                    sb.Append(dotAll ? DotAllPoints : DotNoNewline);
                    continue;
                }
                if (!inClass && c == '$' && !multiline)
                {
                    sb.Append(@"\z"); // this engine's own $ also matches before a final line feed (runtime#118)
                    continue;
                }
                if (!inClass && c == '[')
                {
                    inClass = true;
                    sb.Append(c);
                    if (i + 1 < n && body[i + 1] == '^') sb.Append(body[++i]);
                    // A ] first in a class is one of its characters to this engine, never its end.
                    if (i + 1 < n && body[i + 1] == ']') sb.Append(body[++i]);
                    continue;
                }
                if (inClass && c == ']') inClass = false;
                sb.Append(c);
            }
            return sb.ToString();
        }

        /// <summary>fn:matches semantics: UNANCHORED. Case folding pins to Unicode simple
        /// folding via IgnoreCase|CultureInvariant.</summary>
        static bool MatchesPattern(string input, string pattern) => CompileMatches(pattern)(input);

        /// <summary>
        /// Compile a <c>Matches</c> pattern once, for testing many inputs against it: the
        /// returned test gives exactly what <see cref="Matches"/> gives for the same input and
        /// pattern. Compiling refuses exactly what <see cref="Matches"/> refuses, with the same
        /// <see cref="ExpressionError"/>, so a pattern outside the pinned subset fails here, never
        /// later at a test. The test holds no state between calls, and may be called from several
        /// threads at once.
        /// </summary>
        /// <param name="pattern">The whole authored pattern, flag prefix included.</param>
        /// <exception cref="ExpressionError">The pattern is outside the pinned subset.</exception>
        /// <exception cref="ArgumentNullException"><paramref name="pattern"/> is null, or the
        /// input handed to the returned test is.</exception>
        public static Func<string, bool> CompileMatches(string pattern)
        {
            if (pattern == null) throw new ArgumentNullException(nameof(pattern));
            var (flags, body) = ParseMatchesPattern(pattern);
            bool dotAll = flags.IndexOf('s') >= 0;
            var opts = RegexOptions.None;
            if (flags.IndexOf('i') >= 0) opts |= RegexOptions.IgnoreCase | RegexOptions.CultureInvariant;
            if (flags.IndexOf('m') >= 0) opts |= RegexOptions.Multiline;
            // `s` (dotAll) rides the dot TRANSLATION, not RegexOptions.Singleline.
            Regex compiled;
            try
            {
                compiled = new Regex(ExpandShorthandClasses(body, dotAll, opts.HasFlag(RegexOptions.Multiline)), opts);
            }
            catch (ArgumentException)
            {
                throw Err("Matches pattern does not compile: " + pattern);
            }
            return input =>
            {
                if (input == null) throw new ArgumentNullException(nameof(input));
                return compiled.IsMatch(input);
            };
        }

        /// <summary>
        /// Test <paramref name="input"/> against <paramref name="pattern"/> exactly as
        /// <c>tx.Matches</c> evaluates it: the pinned RE2-compatible XSD-regex subset under
        /// fn:matches semantics — UNANCHORED, counting code points, with a whole-pattern flag
        /// prefix. A pattern outside the subset is an <see cref="ExpressionError"/>, never a
        /// silent false.
        /// </summary>
        /// <remarks>For a host engine that evaluates <c>Matches</c> over its own value domain: it
        /// calls this rather than re-implement the dialect, and pre-flights an authored pattern
        /// with <see cref="ValidateMatchesPattern"/>, which applies the same rules. A host testing
        /// one pattern many times compiles it once with <see cref="CompileMatches"/>.</remarks>
        /// <exception cref="ExpressionError">The pattern is outside the pinned subset.</exception>
        /// <exception cref="ArgumentNullException"><paramref name="input"/> or
        /// <paramref name="pattern"/> is null.</exception>
        public static bool Matches(string input, string pattern)
        {
            if (input == null) throw new ArgumentNullException(nameof(input));
            if (pattern == null) throw new ArgumentNullException(nameof(pattern));
            return MatchesPattern(input, pattern);
        }

        // -- StartsWith: a prefix test of one string by another -----------------

        /// <summary>
        /// True when <paramref name="input"/> begins with <paramref name="prefix"/>, code point by
        /// code point, with no case folding and no Unicode normalization, exactly as
        /// <c>tx.StartsWith</c> evaluates two strings. A string holding a lone surrogate isn't
        /// well-formed Unicode, and gives false, since the ports' strings can't all hold one.
        /// </summary>
        /// <remarks>For a host engine that evaluates <c>StartsWith</c> over its own value domain: it
        /// calls this rather than compare the strings itself.</remarks>
        /// <exception cref="ArgumentNullException"><paramref name="input"/> or
        /// <paramref name="prefix"/> is null.</exception>
        public static bool StartsWith(string input, string prefix)
        {
            if (input == null) throw new ArgumentNullException(nameof(input));
            if (prefix == null) throw new ArgumentNullException(nameof(prefix));
            // Ordinal: the default is culture-sensitive, and takes a decomposed é for the precomposed one.
            // On well-formed strings a prefix of UTF-16 code units is a prefix of code points.
            return IsWellFormedUnicode(input) && IsWellFormedUnicode(prefix)
                && input.StartsWith(prefix, StringComparison.Ordinal);
        }

        /// <summary><c>StartsWith</c> over the value domain: a predicate, so any operand but a string fails closed.</summary>
        static bool StartsWithValue(object a, object b)
            => a is string input && b is string prefix && StartsWith(input, prefix);

        // -- NameBasedUuid: the RFC 9562 version 5 UUID of a name under a namespace

        static readonly Dictionary<string, UuidFormat> UuidFormats = new Dictionary<string, UuidFormat>
        {
            [TX + "/canonical-uuid"] = UuidFormat.Canonical,
            [TX + "/hex-uuid"] = UuidFormat.Hex,
        };

        static readonly Regex CanonicalUuidText =
            new Regex(@"^[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}\z");

        /// <summary>
        /// The RFC 9562 version 5 UUID of <paramref name="uuidName"/> under
        /// <paramref name="uuidNamespace"/>: SHA-1 over the namespace's 16 bytes and the name's
        /// UTF-8 bytes, with the version and variant bits set (section 5.5), as lower-case text in
        /// <paramref name="format"/>. The namespace is a UUID in canonical text, in either case;
        /// anything else is an <see cref="ExpressionError"/>, as is a name holding a lone
        /// surrogate, which has no UTF-8 form every port would agree on.
        /// </summary>
        /// <remarks>For a host engine that evaluates <c>NameBasedUuid</c> over its own value
        /// domain: it calls this rather than hash a name itself.</remarks>
        /// <exception cref="ExpressionError">The namespace is not a UUID in canonical text, or the
        /// name holds a lone surrogate.</exception>
        /// <exception cref="ArgumentNullException"><paramref name="uuidNamespace"/> or
        /// <paramref name="uuidName"/> is null.</exception>
        /// <exception cref="ArgumentOutOfRangeException"><paramref name="format"/> is not a
        /// <see cref="UuidFormat"/> member.</exception>
        public static string NameBasedUuid(string uuidNamespace, string uuidName, UuidFormat format = UuidFormat.Canonical)
        {
            if (uuidNamespace == null) throw new ArgumentNullException(nameof(uuidNamespace));
            if (uuidName == null) throw new ArgumentNullException(nameof(uuidName));
            if (format != UuidFormat.Canonical && format != UuidFormat.Hex)
                throw new ArgumentOutOfRangeException(nameof(format), format, "NameBasedUuid format must be UuidFormat.Canonical or UuidFormat.Hex");
            if (!CanonicalUuidText.IsMatch(uuidNamespace))
                throw Err("NameBasedUuid requires uuidNamespace to be a UUID in canonical text, got \"" + uuidNamespace + "\"");
            if (!IsWellFormedUnicode(uuidName))
                throw Err("NameBasedUuid requires uuidName to be well-formed Unicode, and it holds a lone surrogate");
            string namespaceHex = uuidNamespace.Replace("-", "");
            byte[] nameBytes = Encoding.UTF8.GetBytes(uuidName);
            var input = new byte[16 + nameBytes.Length];
            for (int i = 0; i < 16; i++) input[i] = Convert.ToByte(namespaceHex.Substring(i * 2, 2), 16);
            Buffer.BlockCopy(nameBytes, 0, input, 16, nameBytes.Length);
            // SHA1.HashData is .NET 5+, and this package also targets netstandard2.0.
            byte[] uuid;
            using (var sha1 = SHA1.Create()) uuid = sha1.ComputeHash(input);
            uuid[6] = (byte)((uuid[6] & 0x0f) | 0x50);
            uuid[8] = (byte)((uuid[8] & 0x3f) | 0x80);
            var hex = new StringBuilder(32);
            for (int i = 0; i < 16; i++) hex.Append(uuid[i].ToString("x2"));
            string h = hex.ToString();
            if (format == UuidFormat.Hex) return h;
            return h.Substring(0, 8) + "-" + h.Substring(8, 4) + "-" + h.Substring(12, 4) + "-" + h.Substring(16, 4) + "-" + h.Substring(20);
        }

        static bool IsWellFormedUnicode(string s)
        {
            for (int i = 0; i < s.Length; i++)
            {
                char unit = s[i];
                if (char.IsLowSurrogate(unit)) return false;
                if (char.IsHighSurrogate(unit))
                {
                    if (i + 1 >= s.Length || !char.IsLowSurrogate(s[i + 1])) return false;
                    i++;
                }
            }
            return true;
        }

        /// <summary>The form a <c>NameBasedUuid</c> node's <c>uuidFormat</c> names: canonical where it's absent.</summary>
        static UuidFormat UuidFormatOf(ExprNode node)
        {
            if (node.Fields == null || !node.Fields.TryGetValue("uuidFormat", out var named)) return UuidFormat.Canonical;
            if (named is string s && UuidFormats.TryGetValue(s, out var format)) return format;
            throw Err("NameBasedUuid uuidFormat must be " + TX + "/canonical-uuid or " + TX + "/hex-uuid, got "
                + (named is string str ? "\"" + str + "\"" : named == null ? "null" : named.ToString()));
        }

        static string FoldNameBasedUuid(ExprNode node, object uuidNamespace, object uuidName)
        {
            if (!(uuidNamespace is string ns))
                throw Err("NameBasedUuid requires a string uuidNamespace, got " + KindOf(uuidNamespace));
            if (!(uuidName is string name))
                throw Err("NameBasedUuid requires a string uuidName, got " + KindOf(uuidName));
            return NameBasedUuid(ns, name, UuidFormatOf(node));
        }

        // -- EpochMilliseconds and EpochDays: a date-time or a date read as a whole count since
        //    1970-01-01, so the numeric comparisons order it (1.4.0) --------------

        // XSD 1.1 Part 2's own expressions for the lexical forms (3.3.7, 3.3.9), with the fields captured.
        // \A and \z, since .NET's $ also matches before a final newline; [0-9], since its \d admits other scripts' digits.
        static readonly Regex XsdDateTime = new Regex(
            @"\A(-?)([1-9][0-9]{3,}|0[0-9]{3})-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])"
            + @"T(?:([01][0-9]|2[0-3]):([0-5][0-9]):([0-5][0-9])(?:\.([0-9]+))?|24:00:00(?:\.0+)?)"
            + @"(Z|[+-](?:(?:0[0-9]|1[0-3]):[0-5][0-9]|14:00))?\z");
        static readonly Regex XsdDate = new Regex(
            @"\A(-?)([1-9][0-9]{3,}|0[0-9]{3})-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])"
            + @"(Z|[+-](?:(?:0[0-9]|1[0-3]):[0-5][0-9]|14:00))?\z");

        /// <summary>The largest count every port's number holds exactly, with every whole value below it.</summary>
        const long MaxExactCount = (1L << 53) - 1;
        // A year of more digits names a count past MaxExactCount, so it's refused before any arithmetic, which keeps
        // CivilDays' 64-bit integers from overflowing.
        const int MaxYearDigits = 15;
        const long MillisecondsPerDay = 86_400_000L;
        // No instant within MaxExactCount milliseconds, at any zone, has a day count further from zero, so one that is
        // is refused before it's multiplied: in 64 bits, 10522000000-01-01 would otherwise wrap to a count in range.
        const long MaxMillisecondDays = MaxExactCount / MillisecondsPerDay + 1;

        /// <summary>
        /// The instant an <c>xsd:dateTime</c> names, as the whole milliseconds since
        /// 1970-01-01T00:00:00Z, exactly as <c>tx.EpochMilliseconds</c> evaluates one. It must
        /// carry a time zone; a fraction of a second finer than a millisecond is floored;
        /// <c>24:00:00</c> is the next day's first instant. Anything outside the lexical form, a
        /// day its month lacks, or a count past 2^53 - 1 is an <see cref="ExpressionError"/>.
        /// </summary>
        /// <remarks>For a host engine that evaluates <c>EpochMilliseconds</c> over its own value
        /// domain: it calls this rather than parse a date-time itself.</remarks>
        /// <exception cref="ExpressionError">The text is outside the lexical form, carries no time
        /// zone, names a day its month lacks, or counts past 2^53 - 1.</exception>
        /// <exception cref="ArgumentNullException"><paramref name="text"/> is null.</exception>
        public static double EpochMilliseconds(string text)
        {
            if (text == null) throw new ArgumentNullException(nameof(text));
            const string op = "EpochMilliseconds";
            var m = XsdDateTime.Match(text);
            if (!m.Success) throw Err(op + " requires an xsd:dateTime in its lexical form, got \"" + text + "\"");
            var zone = m.Groups[9];
            if (!zone.Success)
                throw Err(op + " requires an xsd:dateTime with a time zone, since the instant of one without is"
                    + " indeterminate, got \"" + text + "\"");
            long days = CivilDays(op, text, m.Groups[1].Value, m.Groups[2].Value, m.Groups[3].Value, m.Groups[4].Value);
            if (days > MaxMillisecondDays || days < -MaxMillisecondDays) throw CountOutOfRange(op, text);
            long secondOfDay = !m.Groups[5].Success ? 86_400
                : AsciiInteger(m.Groups[5].Value) * 3_600 + AsciiInteger(m.Groups[6].Value) * 60 + AsciiInteger(m.Groups[7].Value);
            var fraction = m.Groups[8];
            long millisecond = !fraction.Success ? 0 : AsciiInteger((fraction.Value + "00").Substring(0, 3));
            long count = days * MillisecondsPerDay + secondOfDay * 1_000 + millisecond - ZoneMinutes(zone.Value) * 60_000;
            return ExactCount(op, text, count);
        }

        /// <summary>
        /// The calendar day an <c>xsd:date</c> names, as the whole days since 1970-01-01, exactly
        /// as <c>tx.EpochDays</c> evaluates one. A time zone it carries is read and ignored.
        /// Anything outside the lexical form, a day its month lacks, or a count past 2^53 - 1 is
        /// an <see cref="ExpressionError"/>.
        /// </summary>
        /// <remarks>For a host engine that evaluates <c>EpochDays</c> over its own value domain:
        /// it calls this rather than parse a date itself.</remarks>
        /// <exception cref="ExpressionError">The text is outside the lexical form, names a day its
        /// month lacks, or counts past 2^53 - 1.</exception>
        /// <exception cref="ArgumentNullException"><paramref name="text"/> is null.</exception>
        public static double EpochDays(string text)
        {
            if (text == null) throw new ArgumentNullException(nameof(text));
            const string op = "EpochDays";
            var m = XsdDate.Match(text);
            if (!m.Success) throw Err(op + " requires an xsd:date in its lexical form, got \"" + text + "\"");
            return ExactCount(op, text, CivilDays(op, text, m.Groups[1].Value, m.Groups[2].Value, m.Groups[3].Value, m.Groups[4].Value));
        }

        /// <summary>Days since 1970-01-01 of a proleptic Gregorian date, year 0 being 1 BCE, once its day is one its month has.</summary>
        static long CivilDays(string op, string text, string sign, string yearDigits, string month, string day)
        {
            if (yearDigits.Length > MaxYearDigits) throw CountOutOfRange(op, text);
            long year = sign == "-" ? -AsciiInteger(yearDigits) : AsciiInteger(yearDigits);
            int mo = (int)AsciiInteger(month);
            int d = (int)AsciiInteger(day);
            if (d > DaysInMonth(year, mo)) throw Err(op + " requires a day its month has, got \"" + text + "\"");
            // Howard Hinnant's days_from_civil: a year counted from March, in 400-year eras of 146097 days.
            // C#'s / truncates toward zero, so a negative year steps back 399 to floor its era.
            long y = mo <= 2 ? year - 1 : year;
            long era = (y >= 0 ? y : y - 399) / 400;
            long yearOfEra = y - era * 400;
            long dayOfYear = (153 * ((mo + 9) % 12) + 2) / 5 + d - 1;
            long dayOfEra = yearOfEra * 365 + yearOfEra / 4 - yearOfEra / 100 + dayOfYear;
            return era * 146_097 + dayOfEra - 719_468;
        }

        static int DaysInMonth(long year, int month)
        {
            if (month == 2) return year % 4 == 0 && (year % 100 != 0 || year % 400 == 0) ? 29 : 28;
            return month == 4 || month == 6 || month == 9 || month == 11 ? 30 : 31;
        }

        /// <summary>A time zone's offset from UTC in minutes: the local time is UTC plus it.</summary>
        static long ZoneMinutes(string zone)
        {
            if (zone == "Z") return 0;
            long minutes = AsciiInteger(zone.Substring(1, 2)) * 60 + AsciiInteger(zone.Substring(4, 2));
            return zone[0] == '-' ? -minutes : minutes;
        }

        /// <summary>The value of digits the lexical form has already matched as ASCII.</summary>
        static long AsciiInteger(string digits)
            => long.Parse(digits, System.Globalization.NumberStyles.None, System.Globalization.CultureInfo.InvariantCulture);

        static double ExactCount(string op, string text, long count)
        {
            if (count > MaxExactCount || count < -MaxExactCount) throw CountOutOfRange(op, text);
            return count;
        }

        static ExpressionError CountOutOfRange(string op, string text)
            => Err(op + " counts \"" + text + "\" past 2^53 - 1 from 1970, beyond which a number no longer holds every whole value");

        static double FoldEpochCount(string typ, object source)
        {
            string op = typ == EPOCH_MILLISECONDS ? "EpochMilliseconds" : "EpochDays";
            if (!(source is string text))
                throw Err(op + " requires a string temporalSource, got " + KindOf(source));
            return typ == EPOCH_MILLISECONDS ? EpochMilliseconds(text) : EpochDays(text);
        }

        // -- UriPublisher, UriPackage and UriName: a reference's three segments (1.5.0). UriVersion
        //    is left to a host engine: a kernel ref is versionless, so it could only ever answer the
        //    empty string, and an expression using it would look checked and pass every value ---

        /// <summary>The operand each reads its source from, as <c>transformations</c> names it.</summary>
        static readonly Dictionary<string, string> UriSegmentOperands = new Dictionary<string, string>
        {
            [URI_PUBLISHER] = "uriPublisherOf",
            [URI_PACKAGE] = "uriPackageOf",
            [URI_NAME] = "uriNameOf",
        };

        /// <summary>
        /// A reference's publisher, package and local name, exactly as <c>tx.UriPublisher</c>,
        /// <c>tx.UriPackage</c> and <c>tx.UriName</c> read a ref: its canonical versionless URI
        /// split at its two <c>/</c>. A URI that isn't <c>publisher/package/name</c>, with three
        /// non-empty segments and no version on its package, is an <see cref="ExpressionError"/>.
        /// </summary>
        /// <remarks>For a host engine that evaluates the three over its own value domain: it calls
        /// this rather than split a URI itself.</remarks>
        /// <exception cref="ExpressionError">The URI isn't <c>publisher/package/name</c>, with three
        /// non-empty segments and no version on its package.</exception>
        /// <exception cref="ArgumentNullException"><paramref name="uri"/> is null.</exception>
        public static (string Publisher, string Package, string Name) UriSegments(string uri)
        {
            if (uri == null) throw new ArgumentNullException(nameof(uri));
            return SegmentsOf("UriSegments", uri);
        }

        static (string Publisher, string Package, string Name) SegmentsOf(string op, string uri)
        {
            var segments = uri.Split('/');
            if (segments.Length != 3 || segments[0].Length == 0 || segments[1].Length == 0 || segments[2].Length == 0
                || segments[1].IndexOf('@') >= 0)
                throw Err(op + " requires a reference of the form publisher/package/name, with no version, got \"" + uri + "\"");
            return (segments[0], segments[1], segments[2]);
        }

        static object FoldUriSegment(string typ, object source)
        {
            if (!(source is Ref r)) return new List<object>();
            switch (typ)
            {
                case URI_PUBLISHER: return SegmentsOf("UriPublisher", r.Uri).Publisher;
                case URI_PACKAGE: return SegmentsOf("UriPackage", r.Uri).Package;
                default: return SegmentsOf("UriName", r.Uri).Name;
            }
        }

        // -- Concat (1.6.0), for a host engine: the kernel leaves Concat to the host, whose
        //    binding evaluates each part and hands the values here ------------------------

        /// <summary>
        /// <c>Concat</c>'s parts' values, in order, as one list. A list part adds its elements, one
        /// level, and any other value adds itself. A URI segment of a source that isn't a ref has no
        /// value, and a part with no value is an error; every other empty list adds nothing, as a
        /// <c>When</c> with no <c>elseBuild</c> does by design.
        /// </summary>
        /// <exception cref="ExpressionError">A UriPublisher, UriPackage or UriName part's value is the
        /// empty list.</exception>
        /// <exception cref="ArgumentNullException"><paramref name="parts"/> is null.</exception>
        /// <exception cref="ArgumentException">A part is null.</exception>
        public static List<object> Concat(IReadOnlyList<ConcatPart> parts)
        {
            if (parts == null) throw new ArgumentNullException(nameof(parts));
            var output = new List<object>();
            for (int index = 0; index < parts.Count; index++)
            {
                var part = parts[index] ?? throw new ArgumentException("part " + index + " is null", nameof(parts));
                if (UriSegmentOperands.ContainsKey(part.Type) && part.Value is List<object> none && none.Count == 0)
                    throw Err("Concat: part " + index + " (" + part.Type + ") has no value: its source isn't a reference. "
                        + "A part that may be absent must say so: wrap it in a When, or give it a Fallback.");
                if (part.Value is List<object> items) output.AddRange(items);
                else output.Add(part.Value);
            }
            return output;
        }

        // -- Normalize (1.9.0), for a host engine: the kernel leaves Normalize to the host, whose
        //    binding evaluates its source and hands the text here ------------------------------

        static readonly Dictionary<string, NormalizeKind> NormalizeKinds = new Dictionary<string, NormalizeKind>
        {
            ["trim-end"] = NormalizeKind.TrimEnd,
            ["to-upper"] = NormalizeKind.ToUpper,
            ["to-lower"] = NormalizeKind.ToLower,
            ["first-char"] = NormalizeKind.FirstChar,
        };

        /// <summary>The code points with Unicode's <c>White_Space</c> property, every one in the BMP.</summary>
        static readonly HashSet<char> WhiteSpace = new HashSet<char>
        {
            '\u0009', '\u000A', '\u000B', '\u000C', '\u000D', '\u0020', '\u0085', '\u00A0', '\u1680',
            '\u2000', '\u2001', '\u2002', '\u2003', '\u2004', '\u2005', '\u2006', '\u2007', '\u2008', '\u2009', '\u200A',
            '\u2028', '\u2029', '\u202F', '\u205F', '\u3000',
        };

        /// <summary>SpecialCasing.txt's unconditional uppercase mappings, of Unicode 15.0, that differ from
        /// UnicodeData's simple ones, which is all .NET's invariant casing gives.</summary>
        static readonly Dictionary<int, string> FullUppercase = new Dictionary<int, string>
        {
            [0x00DF] = "SS", [0x0149] = "\u02BCN", [0x01F0] = "J\u030C", [0x0390] = "\u0399\u0308\u0301",
            [0x03B0] = "\u03A5\u0308\u0301", [0x0587] = "\u0535\u0552", [0x1E96] = "H\u0331", [0x1E97] = "T\u0308",
            [0x1E98] = "W\u030A", [0x1E99] = "Y\u030A", [0x1E9A] = "A\u02BE", [0x1F50] = "\u03A5\u0313",
            [0x1F52] = "\u03A5\u0313\u0300", [0x1F54] = "\u03A5\u0313\u0301", [0x1F56] = "\u03A5\u0313\u0342",
            [0x1F80] = "\u1F08\u0399", [0x1F81] = "\u1F09\u0399", [0x1F82] = "\u1F0A\u0399",
            [0x1F83] = "\u1F0B\u0399", [0x1F84] = "\u1F0C\u0399", [0x1F85] = "\u1F0D\u0399",
            [0x1F86] = "\u1F0E\u0399", [0x1F87] = "\u1F0F\u0399", [0x1F88] = "\u1F08\u0399",
            [0x1F89] = "\u1F09\u0399", [0x1F8A] = "\u1F0A\u0399", [0x1F8B] = "\u1F0B\u0399",
            [0x1F8C] = "\u1F0C\u0399", [0x1F8D] = "\u1F0D\u0399", [0x1F8E] = "\u1F0E\u0399",
            [0x1F8F] = "\u1F0F\u0399", [0x1F90] = "\u1F28\u0399", [0x1F91] = "\u1F29\u0399",
            [0x1F92] = "\u1F2A\u0399", [0x1F93] = "\u1F2B\u0399", [0x1F94] = "\u1F2C\u0399",
            [0x1F95] = "\u1F2D\u0399", [0x1F96] = "\u1F2E\u0399", [0x1F97] = "\u1F2F\u0399",
            [0x1F98] = "\u1F28\u0399", [0x1F99] = "\u1F29\u0399", [0x1F9A] = "\u1F2A\u0399",
            [0x1F9B] = "\u1F2B\u0399", [0x1F9C] = "\u1F2C\u0399", [0x1F9D] = "\u1F2D\u0399",
            [0x1F9E] = "\u1F2E\u0399", [0x1F9F] = "\u1F2F\u0399", [0x1FA0] = "\u1F68\u0399",
            [0x1FA1] = "\u1F69\u0399", [0x1FA2] = "\u1F6A\u0399", [0x1FA3] = "\u1F6B\u0399",
            [0x1FA4] = "\u1F6C\u0399", [0x1FA5] = "\u1F6D\u0399", [0x1FA6] = "\u1F6E\u0399",
            [0x1FA7] = "\u1F6F\u0399", [0x1FA8] = "\u1F68\u0399", [0x1FA9] = "\u1F69\u0399",
            [0x1FAA] = "\u1F6A\u0399", [0x1FAB] = "\u1F6B\u0399", [0x1FAC] = "\u1F6C\u0399",
            [0x1FAD] = "\u1F6D\u0399", [0x1FAE] = "\u1F6E\u0399", [0x1FAF] = "\u1F6F\u0399",
            [0x1FB2] = "\u1FBA\u0399", [0x1FB3] = "\u0391\u0399", [0x1FB4] = "\u0386\u0399",
            [0x1FB6] = "\u0391\u0342", [0x1FB7] = "\u0391\u0342\u0399", [0x1FBC] = "\u0391\u0399",
            [0x1FC2] = "\u1FCA\u0399", [0x1FC3] = "\u0397\u0399", [0x1FC4] = "\u0389\u0399",
            [0x1FC6] = "\u0397\u0342", [0x1FC7] = "\u0397\u0342\u0399", [0x1FCC] = "\u0397\u0399",
            [0x1FD2] = "\u0399\u0308\u0300", [0x1FD3] = "\u0399\u0308\u0301", [0x1FD6] = "\u0399\u0342",
            [0x1FD7] = "\u0399\u0308\u0342", [0x1FE2] = "\u03A5\u0308\u0300", [0x1FE3] = "\u03A5\u0308\u0301",
            [0x1FE4] = "\u03A1\u0313", [0x1FE6] = "\u03A5\u0342", [0x1FE7] = "\u03A5\u0308\u0342",
            [0x1FF2] = "\u1FFA\u0399", [0x1FF3] = "\u03A9\u0399", [0x1FF4] = "\u038F\u0399",
            [0x1FF6] = "\u03A9\u0342", [0x1FF7] = "\u03A9\u0342\u0399", [0x1FFC] = "\u03A9\u0399", [0xFB00] = "FF",
            [0xFB01] = "FI", [0xFB02] = "FL", [0xFB03] = "FFI", [0xFB04] = "FFL", [0xFB05] = "ST", [0xFB06] = "ST",
            [0xFB13] = "\u0544\u0546", [0xFB14] = "\u0544\u0535", [0xFB15] = "\u0544\u053B",
            [0xFB16] = "\u054E\u0546", [0xFB17] = "\u0544\u053D",
        };

        /// <summary>PropList.txt's Other_Lowercase, of Unicode 15.0, as inclusive ranges: with Ll, the
        /// Lowercase that Cased reads.</summary>
        static readonly int[] OtherLowercase =
        {
            0x00AA, 0x00AA, 0x00BA, 0x00BA, 0x02B0, 0x02B8, 0x02C0, 0x02C1, 0x02E0, 0x02E4, 0x0345, 0x0345,
            0x037A, 0x037A, 0x10FC, 0x10FC, 0x1D2C, 0x1D6A, 0x1D78, 0x1D78, 0x1D9B, 0x1DBF, 0x2071, 0x2071,
            0x207F, 0x207F, 0x2090, 0x209C, 0x2170, 0x217F, 0x24D0, 0x24E9, 0x2C7C, 0x2C7D, 0xA69C, 0xA69D,
            0xA770, 0xA770, 0xA7F2, 0xA7F4, 0xA7F8, 0xA7F9, 0xAB5C, 0xAB5F, 0xAB69, 0xAB69, 0x10780, 0x10780,
            0x10783, 0x10785, 0x10787, 0x107B0, 0x107B2, 0x107BA, 0x1E030, 0x1E06D,
        };

        /// <summary>PropList.txt's Other_Uppercase, of Unicode 15.0, as inclusive ranges: with Lu, the
        /// Uppercase that Cased reads.</summary>
        static readonly int[] OtherUppercase =
        {
            0x2160, 0x216F, 0x24B6, 0x24CF, 0x1F130, 0x1F149, 0x1F150, 0x1F169, 0x1F170, 0x1F189,
        };

        /// <summary>The Word_Break MidLetter, MidNumLet and Single_Quote code points, which are
        /// Case_Ignorable whatever their category.</summary>
        static readonly HashSet<int> WordBreakCaseIgnorable = new HashSet<int>
        {
            0x0027, 0x002E, 0x003A, 0x00B7, 0x0387, 0x055F, 0x05F4, 0x2018, 0x2019, 0x2024, 0x2027,
            0xFE13, 0xFE52, 0xFE55, 0xFF07, 0xFF0E, 0xFF1A,
        };

        /// <summary>UnicodeData's simple uppercase mappings that .NET's invariant casing withholds: with
        /// ICU it keeps ı (U+0131), as Windows does, and in globalization-invariant mode ſ (U+017F) too.</summary>
        static readonly Dictionary<int, char> WithheldUppercase = new Dictionary<int, char>
        {
            [0x0131] = 'I',
            [0x017F] = 'S',
        };

        const int CapitalSigma = 0x03A3;
        const int CapitalIWithDotAbove = 0x0130;

        /// <summary>The kind whose local name in <c>tx.NormalizeKind</c> is <paramref name="localName"/>,
        /// such as <c>trim-end</c>.</summary>
        /// <exception cref="ExpressionError"><paramref name="localName"/> is none of <c>trim-end</c>,
        /// <c>to-upper</c>, <c>to-lower</c> or <c>first-char</c>.</exception>
        public static NormalizeKind NormalizeKindNamed(string localName)
        {
            if (localName != null && NormalizeKinds.TryGetValue(localName, out var kind)) return kind;
            throw Err("Normalize: unknown kind " + (localName == null ? "null" : "\"" + localName + "\"")
                + ", which is one of trim-end, to-upper, to-lower or first-char");
        }

        /// <summary>
        /// <c>Normalize</c>'s value for <paramref name="text"/>, as every port gives it:
        /// <list type="bullet">
        /// <item><see cref="NormalizeKind.TrimEnd"/> strips trailing code points with Unicode's
        /// <c>White_Space</c> property;</item>
        /// <item><see cref="NormalizeKind.ToUpper"/> and <see cref="NormalizeKind.ToLower"/> are Unicode's
        /// full default case mappings, with no locale, <see cref="NormalizeKind.ToLower"/> with
        /// <c>Final_Sigma</c>, so <c>ß</c> uppercases to <c>SS</c> and a word-final <c>Σ</c> lowercases
        /// to <c>ς</c>;</item>
        /// <item><see cref="NormalizeKind.FirstChar"/> is the first code point, or the empty text.</item>
        /// </list>
        /// </summary>
        /// <remarks>For a host engine that evaluates <c>Normalize</c> over its own value domain: it calls
        /// this rather than .NET's own string functions, which each read a character, a case and
        /// whitespace their own way: <c>ToUpperInvariant</c> leaves <c>ß</c>, and <c>ToLowerInvariant</c>
        /// gives <c>σ</c> for every <c>Σ</c>.</remarks>
        /// <exception cref="ExpressionError"><paramref name="text"/> holds a lone surrogate, which isn't
        /// well-formed Unicode.</exception>
        /// <exception cref="ArgumentNullException"><paramref name="text"/> is null.</exception>
        /// <exception cref="ArgumentOutOfRangeException"><paramref name="kind"/> is not a
        /// <see cref="NormalizeKind"/> member.</exception>
        public static string Normalize(string text, NormalizeKind kind)
        {
            if (text == null) throw new ArgumentNullException(nameof(text));
            if (kind != NormalizeKind.TrimEnd && kind != NormalizeKind.ToUpper && kind != NormalizeKind.ToLower && kind != NormalizeKind.FirstChar)
                throw new ArgumentOutOfRangeException(nameof(kind), kind, "Normalize kind must be a NormalizeKind member");
            if (!IsWellFormedUnicode(text))
                throw Err("Normalize requires well-formed Unicode text, and it holds a lone surrogate");
            switch (kind)
            {
                case NormalizeKind.TrimEnd:
                {
                    // Every White_Space code point is in the BMP, so one code unit is one code point here.
                    int end = text.Length;
                    while (end > 0 && WhiteSpace.Contains(text[end - 1])) end--;
                    return text.Substring(0, end);
                }
                case NormalizeKind.ToUpper: return ToUpperFull(text);
                case NormalizeKind.ToLower: return ToLowerFull(text);
                default: return text.Length == 0 ? "" : text.Substring(0, CodeUnitsAt(text, 0));
            }
        }

        static string ToUpperFull(string text)
        {
            var output = new StringBuilder(text.Length);
            for (int i = 0; i < text.Length; i += CodeUnitsAt(text, i))
            {
                int c = char.ConvertToUtf32(text, i);
                if (FullUppercase.TryGetValue(c, out var full)) output.Append(full);
                else if (WithheldUppercase.TryGetValue(c, out var simple)) output.Append(simple);
                else AppendSimpleCase(output, text, i, upper: true);
            }
            return output.ToString();
        }

        static string ToLowerFull(string text)
        {
            var output = new StringBuilder(text.Length);
            for (int i = 0; i < text.Length; i += CodeUnitsAt(text, i))
            {
                int c = char.ConvertToUtf32(text, i);
                if (c == CapitalSigma) output.Append(CasedBefore(text, i) && !CasedAfter(text, i + 1) ? '\u03C2' : '\u03C3');
                // SpecialCasing's one unconditional lowercase mapping that differs from UnicodeData's.
                else if (c == CapitalIWithDotAbove) output.Append("i\u0307");
                else AppendSimpleCase(output, text, i, upper: false);
            }
            return output.ToString();
        }

        /// <summary>UnicodeData's simple case mapping of the code point at <paramref name="index"/>, one
        /// code point to one. Rune is .NET Core 3.0+, and this package also targets netstandard2.0, so a
        /// surrogate pair is cased as a string of its own, never a char at a time.</summary>
        static void AppendSimpleCase(StringBuilder output, string text, int index, bool upper)
        {
            if (CodeUnitsAt(text, index) == 1)
                output.Append(upper ? char.ToUpperInvariant(text[index]) : char.ToLowerInvariant(text[index]));
            else
            {
                string pair = text.Substring(index, 2);
                output.Append(upper ? pair.ToUpperInvariant() : pair.ToLowerInvariant());
            }
        }

        static int CodeUnitsAt(string text, int index) => char.IsHighSurrogate(text[index]) ? 2 : 1;

        // A code point both cased and case-ignorable, such as U+02B0, is skipped as case-ignorable, as
        // ICU, CPython and every other port read it, so the first code point that isn't decides.
        static bool CasedBefore(string text, int end)
        {
            for (int i = end; i > 0; )
            {
                i -= char.IsLowSurrogate(text[i - 1]) ? 2 : 1;
                if (!IsCaseIgnorable(text, i)) return IsCased(text, i);
            }
            return false;
        }

        static bool CasedAfter(string text, int start)
        {
            for (int i = start; i < text.Length; i += CodeUnitsAt(text, i))
            {
                if (!IsCaseIgnorable(text, i)) return IsCased(text, i);
            }
            return false;
        }

        static bool IsCased(string text, int index)
        {
            switch (CharUnicodeInfo.GetUnicodeCategory(text, index))
            {
                case UnicodeCategory.LowercaseLetter:
                case UnicodeCategory.UppercaseLetter:
                case UnicodeCategory.TitlecaseLetter:
                    return true;
                default:
                    int c = char.ConvertToUtf32(text, index);
                    return InRanges(OtherLowercase, c) || InRanges(OtherUppercase, c);
            }
        }

        static bool IsCaseIgnorable(string text, int index)
        {
            switch (CharUnicodeInfo.GetUnicodeCategory(text, index))
            {
                case UnicodeCategory.NonSpacingMark:
                case UnicodeCategory.EnclosingMark:
                case UnicodeCategory.Format:
                case UnicodeCategory.ModifierLetter:
                case UnicodeCategory.ModifierSymbol:
                    return true;
                default:
                    return WordBreakCaseIgnorable.Contains(char.ConvertToUtf32(text, index));
            }
        }

        static bool InRanges(int[] ranges, int c)
        {
            for (int i = 0; i < ranges.Length; i += 2)
                if (c >= ranges[i] && c <= ranges[i + 1]) return true;
            return false;
        }

        // -- ordered comparisons (unchanged from v1) ---------------------------

        static string IdentityOf(ExprNode node, object ctx, EvalOptions opts)
        {
            if (node.Type == URI_LITERAL)
            {
                if (node.Get("refTo") is string s && s.Length > 0) return s;
                throw Err("UriLiteral is missing refTo");
            }
            if (opts?.ResolveRef == null)
                throw Err("No resolveRef supplied for identity leaf '" + node.Type + "'");
            return opts.ResolveRef(node, ctx);
        }

        static (double value, string left, string right) FoldOrdered(ExprNode node, object ctx, EvalOptions opts)
        {
            string typ = node.Type;
            if (!(node.Get("viaProperty") is string via) || via.Length == 0)
                throw Err(typ + " is missing viaProperty");
            string left = IdentityOf(Operand(node, "compareLeft"), ctx, opts);
            string right = IdentityOf(Operand(node, "compareRight"), ctx, opts);
            Dictionary<string, List<string>> closure = null;
            opts?.Closures?.TryGetValue(via, out closure);
            if (closure == null) throw Err("No closure supplied for ordering property '" + via + "'");
            double value;
            if (left == right)
            {
                value = Bool(typ == IS_AT_LEAST);
            }
            else
            {
                value = Bool(closure.TryGetValue(left, out var reach) && reach.Contains(right));
            }
            return (value, left, right);
        }

        // -- the kernel's node classes -----------------------------------------

        /// <summary>Every node class the fold answers itself: its tables, the operators it
        /// dispatches by name, and its literals.</summary>
        static readonly HashSet<string> KernelNodeClasses = BuildKernelNodeClasses();

        static HashSet<string> BuildKernelNodeClasses()
        {
            var set = new HashSet<string>(OperatorArities.Keys);
            set.UnionWith(ListFolds);
            set.UnionWith(IteratorBodies.Keys);
            set.UnionWith(KindPredicates);
            set.UnionWith(new[]
            {
                NOT, IS_AT_LEAST, DOMINATES, CONTAINS, IS_SET, LIST_ITEM_AT, MATCHES, NAME_BASED_UUID,
                EPOCH_MILLISECONDS, EPOCH_DAYS, URI_PUBLISHER, URI_PACKAGE, URI_NAME,
                INTEGER_LITERAL, DECIMAL_LITERAL, BOOLEAN_LITERAL, STRING_LITERAL, URI_LITERAL,
            });
            return set;
        }

        /// <summary>
        /// True when the kernel folds a node of class <paramref name="typeUri"/> (a canonical
        /// versionless URI) itself — an operator or a literal. False for everything
        /// <see cref="Evaluate"/> hands to the caller's <see cref="Resolve"/>: a binding
        /// (<c>tx.VarRef</c>; the kernel binds only its own iterators' loop variables), a graph
        /// read (<c>tx.PropertyRead</c>), a domain leaf, and any expression class only a host
        /// engine implements.
        /// </summary>
        /// <remarks>A host that compiles authored expressions checks a tree against this — every
        /// node either <c>Evaluates</c>, or is a leaf the host resolves — instead of probing
        /// <see cref="Evaluate"/> class by class. Pinned across ports by
        /// <c>expression-surface-vectors.json</c>.</remarks>
        public static bool Evaluates(string typeUri)
            => typeUri != null && KernelNodeClasses.Contains(typeUri);

        // -- the fold ----------------------------------------------------------

        readonly struct Frame
        {
            public readonly string Name;
            public readonly object Value;
            public Frame(string name, object value) { Name = name; Value = value; }
        }

        static object BoundValue(List<Frame> frames, string name)
        {
            for (int i = frames.Count - 1; i >= 0; i--)
            {
                if (frames[i].Name == name) return frames[i].Value;
            }
            return null;
        }

        /// <summary>Evaluate an expression tree to a value.</summary>
        public static object Evaluate(ExprNode node, object ctx, Resolve resolve, EvalOptions options = null)
            => Go(node, ctx, resolve, options, new List<Frame>());

        static List<object> SourceList(ExprNode node, object ctx, Resolve resolve, EvalOptions options, List<Frame> frames)
        {
            var v = Go(Operand(node, "source"), ctx, resolve, options, frames);
            if (v is List<object> l) return l;
            return new List<object> { v };
        }

        static object Go(ExprNode node, object ctx, Resolve resolve, EvalOptions options, List<Frame> frames)
        {
            string typ = node.Type ?? throw Err("Expression node has no 'type'");

            var ar = OperatorArity(typ);
            if (ar.HasValue)
            {
                var a = ar.Value;
                switch (a.Kind)
                {
                    case "unary":
                    {
                        var x = Go(Operand(node, a.A), ctx, resolve, options, frames);
                        return Unary(typ, RequireNum(x, typ));
                    }
                    case "binary":
                    {
                        var l = Go(Operand(node, a.A), ctx, resolve, options, frames);
                        var r = Go(Operand(node, a.B), ctx, resolve, options, frames);
                        if (typ == TX + "/Equals") return Bool(ValuesEqual(l, r));
                        if (typ == STARTS_WITH) return Bool(StartsWithValue(l, r));
                        if (IsOrderComparison(typ))
                        {
                            // Predicate: non-numeric operands fail CLOSED.
                            if (!(l is double ld) || !(r is double rd)) return 0.0;
                            return BinaryOrder(typ, ld, rd);
                        }
                        return BinaryArith(typ, RequireNum(l, typ), RequireNum(r, typ));
                    }
                    case "nary":
                    {
                        if (!(node.Get(a.A) is List<object> items))
                            throw Err(typ + " expects an '" + a.A + "' list");
                        bool isAnd = typ == TX + "/And";
                        foreach (var item in items)
                        {
                            var sub = item as ExprNode ?? throw Err(typ + " operand is not a node");
                            bool v = Truthy(RequireNum(Go(sub, ctx, resolve, options, frames), typ));
                            if (isAnd && !v) return 0.0;
                            if (!isAnd && v) return 1.0;
                        }
                        return Bool(isAnd);
                    }
                    default: // ternary — only Clip today.
                    {
                        double v = RequireNum(Go(Operand(node, a.A), ctx, resolve, options, frames), typ);
                        double lo = RequireNum(Go(Operand(node, a.B), ctx, resolve, options, frames), typ);
                        double hi = RequireNum(Go(Operand(node, a.C), ctx, resolve, options, frames), typ);
                        return Math.Min(Math.Max(v, lo), hi);
                    }
                }
            }

            if (typ == NOT)
            {
                var x = Go(Operand(node, "operand"), ctx, resolve, options, frames);
                return Bool(!Truthy(RequireNum(x, typ)));
            }

            if (typ == IS_AT_LEAST || typ == DOMINATES)
            {
                return FoldOrdered(node, ctx, options).value;
            }

            if (IsListFold(typ))
            {
                return ListFold(typ, SourceList(node, ctx, resolve, options, frames), node);
            }

            string bodyKey = IteratorBody(typ);
            if (bodyKey != null)
            {
                if (!(node.Get("loopVar") is string loopVar) || loopVar.Length == 0)
                    throw Err(typ + " is missing loopVar");
                var items = SourceList(node, ctx, resolve, options, frames);
                var body = Operand(node, bodyKey);
                var outList = new List<object>();
                foreach (var el in items)
                {
                    frames.Add(new Frame(loopVar, el));
                    object v;
                    try
                    {
                        v = Go(body, ctx, resolve, options, frames);
                    }
                    finally
                    {
                        frames.RemoveAt(frames.Count - 1);
                    }
                    if (typ == TX + "/Filter")
                    {
                        if (Truthy(RequireNum(v, "Filter predicate"))) outList.Add(el);
                    }
                    else if (typ == TX + "/ForEach")
                    {
                        // Flatten one level; an empty list contributes nothing.
                        if (v is List<object> vl) outList.AddRange(vl);
                        else outList.Add(v);
                    }
                    else
                    {
                        outList.Add(v);
                    }
                }
                return outList;
            }

            if (typ == CONTAINS)
            {
                var hay = Go(Operand(node, "haystack"), ctx, resolve, options, frames);
                var needle = Go(Operand(node, "needle"), ctx, resolve, options, frames);
                var items = hay as List<object> ?? new List<object> { hay };
                foreach (var el in items)
                {
                    if (ValuesEqual(el, needle)) return 1.0;
                }
                return 0.0;
            }

            if (typ == IS_SET)
            {
                return Bool(IsSetValue(Go(Operand(node, "checkExpr"), ctx, resolve, options, frames)));
            }

            if (typ == LIST_ITEM_AT)
            {
                var items = SourceList(node, ctx, resolve, options, frames);
                var idx = Go(Operand(node, "itemIndex"), ctx, resolve, options, frames);
                if (!(idx is double d) || d != Math.Floor(d) || d < 0 || double.IsInfinity(d))
                    throw Err("ListItemAt itemIndex must be a non-negative integer");
                // Past the end is ABSENCE (the empty list); guard with IsSet. Compared as a double, since the index may not fit an int.
                return d < items.Count ? items[(int)d] : new List<object>();
            }

            if (typ == MATCHES)
            {
                var src = Go(Operand(node, "matchSource"), ctx, resolve, options, frames);
                if (!(src is string s))
                    throw Err("Matches requires a string matchSource, got " + KindOf(src));
                if (!(node.Get("pattern") is string pattern))
                    throw Err("Matches is missing pattern");
                return Bool(MatchesPattern(s, pattern));
            }

            if (typ == NAME_BASED_UUID)
            {
                var uuidNamespace = Go(Operand(node, "uuidNamespace"), ctx, resolve, options, frames);
                var uuidName = Go(Operand(node, "uuidName"), ctx, resolve, options, frames);
                return FoldNameBasedUuid(node, uuidNamespace, uuidName);
            }

            if (typ == EPOCH_MILLISECONDS || typ == EPOCH_DAYS)
            {
                return FoldEpochCount(typ, Go(Operand(node, "temporalSource"), ctx, resolve, options, frames));
            }

            if (UriSegmentOperands.TryGetValue(typ, out var segmentOperand))
            {
                return FoldUriSegment(typ, Go(Operand(node, segmentOperand), ctx, resolve, options, frames));
            }

            if (IsKindPredicate(typ))
            {
                var x = Go(Operand(node, "kindCheck"), ctx, resolve, options, frames);
                return KindPredicate(typ, x);
            }

            var lit = LiteralValue(node);
            if (lit != null) return lit;

            // A VarRef naming a lexically-enclosing loopVar is the kernel's own
            // bound variable — the ONLY leaf the kernel answers. Everything else
            // is the caller's; recursion from inside resolve re-enters WITHOUT
            // frames.
            if (typ == TX + "/VarRef" && node.Get("varName") is string name)
            {
                var bound = BoundValue(frames, name);
                if (bound != null) return bound;
            }

            return resolve(node, ctx, (n, c) => Go(n, c, resolve, options, frames));
        }

        // -- explain -----------------------------------------------------------

        /// <summary>Evaluate and return the verdict tree. The root's Value is exactly what
        /// <see cref="Evaluate"/> returns for the same inputs; the conformance suite runs
        /// every vector through both and requires agreement.</summary>
        // -------------------------------------------------------------------
        // align — the trace↔expression walk (runtime#26). A trace carries verdicts,
        // not labels, and it does not mirror the expression node-for-node: its shape
        // follows the operator's DISPATCH GROUP (README, "The trace↔expression
        // contract"). Every consumer that wants to label a verdict — "which property was
        // read, on which element" — must walk both trees under that contract; this is
        // that walk, once per port, pinned by vectors/expression-alignment-vectors.json
        // so all seven agree. It PAIRS; it never renders. A trace that does not fit the
        // expression is an error, never a best-effort pairing that would label the wrong
        // node.
        // -------------------------------------------------------------------

        static bool IsOrderedComparison(string typ) => typ == IS_AT_LEAST || typ == DOMINATES;

        /// <summary>Trace-child order for the direct and list operators — the order Explain visits them.</summary>
        static string[] DirectChildren(string typ)
        {
            switch (typ)
            {
                case NOT: return new[] { "operand" };
                case LIST_ITEM_AT: return new[] { "source", "itemIndex" };
                case CONTAINS: return new[] { "haystack", "needle" };
                case IS_SET: return new[] { "checkExpr" };
                case MATCHES: return new[] { "matchSource" };
                case NAME_BASED_UUID: return new[] { "uuidNamespace", "uuidName" };
                case EPOCH_MILLISECONDS: return new[] { "temporalSource" };
                case EPOCH_DAYS: return new[] { "temporalSource" };
                case URI_PUBLISHER: return new[] { "uriPublisherOf" };
                case URI_PACKAGE: return new[] { "uriPackageOf" };
                case URI_NAME: return new[] { "uriNameOf" };
                case TX + "/Count": case TX + "/Sum": case TX + "/Min": case TX + "/Max": case TX + "/Average":
                case TX + "/Median": case TX + "/Join": case TX + "/Reverse":
                    return new[] { "source" };
                case TX + "/IsString": case TX + "/IsNumber": case TX + "/IsReference": case TX + "/IsList":
                    return new[] { "kindCheck" };
                default: return null;
            }
        }

        /// <summary>Pair an expression with the trace <see cref="Explain"/> produced for it.</summary>
        public static AlignedNode Align(ExprNode expr, TraceNode trace) => AlignNode(expr, trace, null, null, null);

        static AlignedNode AlignNode(ExprNode expr, TraceNode trace, string operandKey, int? index, AlignedElement element)
        {
            string typ = expr.Type ?? "";
            string at = operandKey == null ? "at the root"
                : "at operand '" + operandKey + "'" + (index.HasValue ? "[" + index.Value + "]" : "");
            if (typ != trace.Type) throw Err("align: expression node " + typ + " does not match trace node " + trace.Type + " " + at);
            var node = new AlignedNode { Expr = expr, Trace = trace, Operand = operandKey, Index = index, Element = element };
            // IteratingExpression: [source, body×N], N = |source value coerced to a list|.
            string body = IteratorBody(typ);
            if (body != null)
            {
                if (trace.Children.Count < 1) throw Err("align: " + typ + " trace has no source child " + at);
                node.Children.Add(AlignNode(Operand(expr, "source"), trace.Children[0], "source", null, null));
                var elements = trace.Children[0].Value is List<object> l ? l : new List<object> { trace.Children[0].Value };
                if (trace.Children.Count != 1 + elements.Count)
                    throw Err("align: " + typ + " trace has " + (trace.Children.Count - 1) + " body traces for " + elements.Count + " source elements " + at);
                string loopVar = expr.Get("loopVar") as string ?? "";
                var bodyNode = Operand(expr, body);
                for (int k = 0; k < elements.Count; k++)
                    node.Children.Add(AlignNode(bodyNode, trace.Children[k + 1], body, k, new AlignedElement { LoopVar = loopVar, Value = elements[k] }));
                return node;
            }
            var a = OperatorArity(typ);
            // BooleanLogic: a PREFIX of `operands` — the tail was never evaluated.
            if (a.HasValue && a.Value.Kind == "nary")
            {
                if (!(expr.Get(a.Value.A) is List<object> raw)) throw Err("align: " + typ + " is missing list operand '" + a.Value.A + "'");
                if (trace.Children.Count > raw.Count)
                    throw Err("align: " + typ + " trace has " + trace.Children.Count + " children for " + raw.Count + " operands " + at);
                for (int i = 0; i < trace.Children.Count; i++)
                {
                    if (!(raw[i] is ExprNode sub)) throw Err("align: " + typ + " operand '" + a.Value.A + "'[" + i + "] is not a node");
                    node.Children.Add(AlignNode(sub, trace.Children[i], a.Value.A, i, null));
                }
                return node;
            }
            // OrderedComparison: nothing beneath is traced.
            if (IsOrderedComparison(typ))
            {
                if (trace.Children.Count != 0) throw Err("align: " + typ + " trace must have no children " + at);
                return node;
            }
            // Everything else with operands: positional, in the group's operand order.
            string[] keys = a.HasValue
                ? (a.Value.Kind == "unary" ? new[] { a.Value.A }
                    : a.Value.Kind == "binary" ? new[] { a.Value.A, a.Value.B }
                    : new[] { a.Value.A, a.Value.B, a.Value.C })
                : DirectChildren(typ);
            if (keys != null)
            {
                if (trace.Children.Count != keys.Length)
                    throw Err("align: " + typ + " trace has " + trace.Children.Count + " children, expected " + keys.Length + " " + at);
                for (int i = 0; i < keys.Length; i++)
                    node.Children.Add(AlignNode(Operand(expr, keys[i]), trace.Children[i], keys[i], null, null));
                return node;
            }
            // A leaf — literal, binding, caller leaf: the trace carries its value and nothing beneath.
            if (trace.Children.Count != 0) throw Err("align: " + typ + " is a leaf but its trace has children " + at);
            return node;
        }

        public static TraceNode Explain(ExprNode node, object ctx, Resolve resolve, EvalOptions options = null)
            => Trace(node, ctx, resolve, options, new List<Frame>());

        static TraceNode Leaf(string typ, object value)
            => new TraceNode { Type = typ, Value = value };

        static TraceNode Parent(string typ, object value, params TraceNode[] children)
        {
            var t = new TraceNode { Type = typ, Value = value };
            t.Children.AddRange(children);
            return t;
        }

        static TraceNode Trace(ExprNode node, object ctx, Resolve resolve, EvalOptions options, List<Frame> frames)
        {
            string typ = node.Type ?? throw Err("Expression node has no 'type'");

            var ar = OperatorArity(typ);
            if (ar.HasValue)
            {
                var a = ar.Value;
                switch (a.Kind)
                {
                    case "unary":
                    {
                        var x = Trace(Operand(node, a.A), ctx, resolve, options, frames);
                        return Parent(typ, Unary(typ, RequireNum(x.Value, typ)), x);
                    }
                    case "binary":
                    {
                        var l = Trace(Operand(node, a.A), ctx, resolve, options, frames);
                        var r = Trace(Operand(node, a.B), ctx, resolve, options, frames);
                        object value;
                        if (typ == TX + "/Equals") value = Bool(ValuesEqual(l.Value, r.Value));
                        else if (typ == STARTS_WITH) value = Bool(StartsWithValue(l.Value, r.Value));
                        else if (IsOrderComparison(typ))
                        {
                            if (!(l.Value is double ld) || !(r.Value is double rd)) value = 0.0;
                            else value = BinaryOrder(typ, ld, rd);
                        }
                        else value = BinaryArith(typ, RequireNum(l.Value, typ), RequireNum(r.Value, typ));
                        return Parent(typ, value, l, r);
                    }
                    case "nary":
                    {
                        if (!(node.Get(a.A) is List<object> items))
                            throw Err(typ + " expects an '" + a.A + "' list");
                        bool isAnd = typ == TX + "/And";
                        var t = new TraceNode { Type = typ };
                        foreach (var item in items)
                        {
                            var sub = item as ExprNode ?? throw Err(typ + " operand is not a node");
                            var child = Trace(sub, ctx, resolve, options, frames);
                            t.Children.Add(child);
                            bool v = Truthy(RequireNum(child.Value, typ));
                            if (isAnd && !v) { t.Value = 0.0; return t; }
                            if (!isAnd && v) { t.Value = 1.0; return t; }
                        }
                        t.Value = Bool(isAnd);
                        return t;
                    }
                    default:
                    {
                        var tv = Trace(Operand(node, a.A), ctx, resolve, options, frames);
                        var tlo = Trace(Operand(node, a.B), ctx, resolve, options, frames);
                        var thi = Trace(Operand(node, a.C), ctx, resolve, options, frames);
                        double v = RequireNum(tv.Value, typ);
                        double lo = RequireNum(tlo.Value, typ);
                        double hi = RequireNum(thi.Value, typ);
                        return Parent(typ, Math.Min(Math.Max(v, lo), hi), tv, tlo, thi);
                    }
                }
            }

            if (typ == NOT)
            {
                var x = Trace(Operand(node, "operand"), ctx, resolve, options, frames);
                return Parent(typ, Bool(!Truthy(RequireNum(x.Value, typ))), x);
            }

            if (typ == IS_AT_LEAST || typ == DOMINATES)
            {
                var r = FoldOrdered(node, ctx, options);
                return new TraceNode { Type = typ, Value = r.value, LeftRef = r.left, RightRef = r.right };
            }

            if (IsListFold(typ))
            {
                var src = Trace(Operand(node, "source"), ctx, resolve, options, frames);
                var items = src.Value as List<object> ?? new List<object> { src.Value };
                return Parent(typ, ListFold(typ, items, node), src);
            }

            string bodyKey = IteratorBody(typ);
            if (bodyKey != null)
            {
                if (!(node.Get("loopVar") is string loopVar) || loopVar.Length == 0)
                    throw Err(typ + " is missing loopVar");
                var src = Trace(Operand(node, "source"), ctx, resolve, options, frames);
                var items = src.Value as List<object> ?? new List<object> { src.Value };
                var body = Operand(node, bodyKey);
                var t = new TraceNode { Type = typ };
                t.Children.Add(src);
                var outList = new List<object>();
                foreach (var el in items)
                {
                    frames.Add(new Frame(loopVar, el));
                    TraceNode bt;
                    try
                    {
                        bt = Trace(body, ctx, resolve, options, frames);
                    }
                    finally
                    {
                        frames.RemoveAt(frames.Count - 1);
                    }
                    t.Children.Add(bt);
                    var v = bt.Value;
                    if (typ == TX + "/Filter")
                    {
                        if (Truthy(RequireNum(v, "Filter predicate"))) outList.Add(el);
                    }
                    else if (typ == TX + "/ForEach")
                    {
                        if (v is List<object> vl) outList.AddRange(vl);
                        else outList.Add(v);
                    }
                    else
                    {
                        outList.Add(v);
                    }
                }
                t.Value = outList;
                return t;
            }

            if (typ == CONTAINS)
            {
                var hay = Trace(Operand(node, "haystack"), ctx, resolve, options, frames);
                var needle = Trace(Operand(node, "needle"), ctx, resolve, options, frames);
                var items = hay.Value as List<object> ?? new List<object> { hay.Value };
                double v = 0.0;
                foreach (var el in items)
                {
                    if (ValuesEqual(el, needle.Value)) { v = 1.0; break; }
                }
                return Parent(typ, v, hay, needle);
            }

            if (typ == IS_SET)
            {
                var x = Trace(Operand(node, "checkExpr"), ctx, resolve, options, frames);
                return Parent(typ, Bool(IsSetValue(x.Value)), x);
            }

            if (typ == LIST_ITEM_AT)
            {
                var src = Trace(Operand(node, "source"), ctx, resolve, options, frames);
                var idx = Trace(Operand(node, "itemIndex"), ctx, resolve, options, frames);
                var items = src.Value as List<object> ?? new List<object> { src.Value };
                if (!(idx.Value is double d) || d != Math.Floor(d) || d < 0 || double.IsInfinity(d))
                    throw Err("ListItemAt itemIndex must be a non-negative integer");
                object value = d < items.Count ? items[(int)d] : new List<object>();
                return Parent(typ, value, src, idx);
            }

            if (typ == MATCHES)
            {
                var src = Trace(Operand(node, "matchSource"), ctx, resolve, options, frames);
                if (!(src.Value is string s))
                    throw Err("Matches requires a string matchSource, got " + KindOf(src.Value));
                if (!(node.Get("pattern") is string pattern))
                    throw Err("Matches is missing pattern");
                return Parent(typ, Bool(MatchesPattern(s, pattern)), src);
            }

            if (typ == NAME_BASED_UUID)
            {
                var uuidNamespace = Trace(Operand(node, "uuidNamespace"), ctx, resolve, options, frames);
                var uuidName = Trace(Operand(node, "uuidName"), ctx, resolve, options, frames);
                return Parent(typ, FoldNameBasedUuid(node, uuidNamespace.Value, uuidName.Value), uuidNamespace, uuidName);
            }

            if (typ == EPOCH_MILLISECONDS || typ == EPOCH_DAYS)
            {
                var source = Trace(Operand(node, "temporalSource"), ctx, resolve, options, frames);
                return Parent(typ, FoldEpochCount(typ, source.Value), source);
            }

            if (UriSegmentOperands.TryGetValue(typ, out var segmentOperand))
            {
                var source = Trace(Operand(node, segmentOperand), ctx, resolve, options, frames);
                return Parent(typ, FoldUriSegment(typ, source.Value), source);
            }

            if (IsKindPredicate(typ))
            {
                var x = Trace(Operand(node, "kindCheck"), ctx, resolve, options, frames);
                return Parent(typ, KindPredicate(typ, x.Value), x);
            }

            var lit = LiteralValue(node);
            if (lit != null) return Leaf(typ, lit);

            if (typ == TX + "/VarRef" && node.Get("varName") is string name)
            {
                var bound = BoundValue(frames, name);
                if (bound != null) return Leaf(typ, bound);
            }

            var rv = resolve(node, ctx, (n, c) => Go(n, c, resolve, options, frames));
            return Leaf(typ, rv);
        }
    }
}
