using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Text;
using Kanonak.Canonical;
using Kanonak.Expression;

internal sealed class Driver
{
    private readonly string[] tokens;
    private int at;

    private Driver(string line) { tokens = line.Split(' '); }

    private string Token() => tokens[at++];

    private string Text() => Decode(Token());

    private static string Decode(string token) => Encoding.UTF8.GetString(Convert.FromHexString(token.Substring(1)));

    private static string Encode(string value) => "=" + Convert.ToHexString(Encoding.UTF8.GetBytes(value)).ToLowerInvariant();

    private List<T> Many<T>(Func<T> read)
    {
        int count = int.Parse(Token());
        var items = new List<T>(count);
        for (int i = 0; i < count; i++) items.Add(read());
        return items;
    }

    private List<Statement> Statements() => Many(() => new Statement(Text(), Value()));

    private CanonicalValue Value()
    {
        string kind = Token();
        switch (kind)
        {
            case "l":
                Carrier? carrier = CarrierMap.CarrierOf(Text());
                string lexical = Text();
                return carrier == null ? new RawScalar(lexical) : new TypedScalar(carrier.Value, lexical);
            case "w": return new RawScalar(Text());
            case "r": return new Reference(Text());
            case "e":
                string name = Token();
                return new Embedded(name == "-" ? null : Decode(name), Statements());
            case "i": return new KList(Many(Value));
            default: throw new InvalidOperationException("no value starts with " + kind);
        }
    }

    /// <summary>A bound value, or a node or what a node's field holds.</summary>
    private object Term()
    {
        string token = Token();
        switch (token[0])
        {
            case 'x': return Decode(token);
            case 'd': return BitConverter.Int64BitsToDouble(Convert.ToInt64(token.Substring(1), 16));
            case 't': return true;
            case 'f': return false;
            case 'l': return Many(Term);
            case 'r': return new Ref(Text());
            case 'n': return new ExprNode(Text(), Named(Term));
            default: throw new InvalidOperationException("no term starts with " + token);
        }
    }

    private Dictionary<string, T> Named<T>(Func<T> read) => Many(() => (Name: Text(), Value: read())).ToDictionary(e => e.Name, e => e.Value);

    private static string Hexed(string value) => value == null ? "-" : "x" + Encode(value).Substring(1);

    private static string Written(object value) => value switch
    {
        string s => Hexed(s),
        Ref r => "r " + Hexed(r.Uri),
        double d => double.IsNaN(d) ? "nan" : "d" + BitConverter.DoubleToInt64Bits(d).ToString("x16"),
        List<object> items => string.Join(" ", items.Select(Written).Prepend("l " + items.Count)),
        _ => throw new InvalidOperationException($"{value} is no value"),
    };

    private static string Traced(TraceNode trace) => string.Join(" ", trace.Children.Select(Traced)
        .Prepend($"{Hexed(trace.Type)} {Written(trace.Value)} {Hexed(trace.LeftRef)} {Hexed(trace.RightRef)} {trace.Children.Count}"));

    private sealed class Disagreement : Exception { }

    private static T Attempt<T>(Func<T> run) where T : class
    {
        try { return run(); }
        catch (ExpressionError) { return null; }
    }

    private string Evaluated()
    {
        Dictionary<string, object> bound = Named(Term);
        Dictionary<string, Dictionary<string, List<string>>> closures = Named(() => Named(() => Many(Text)));
        var tree = (ExprNode)Term();
        object Variable(ExprNode node)
        {
            if (node.Type == "kanonak.org/transformations/VarRef" && node.Get("varName") is string name && bound.TryGetValue(name, out object found)) return found;
            throw new ExpressionError("the host has no such leaf");
        }
        object Resolve(ExprNode node, object context, Func<ExprNode, object, object> again)
        {
            if (node.Type != "example.org/host/Same") return Variable(node);
            return node.Get("of") is ExprNode of ? again(of, context) : throw new ExpressionError("Same is missing of");
        }
        string ResolveRef(ExprNode node, object context) => Variable(node) is Ref r ? r.Uri : throw new ExpressionError("the variable is no reference");
        var options = new EvalOptions { Closures = closures, ResolveRef = ResolveRef };
        object value = Attempt(() => Expr.Evaluate(tree, null, Resolve, options));
        TraceNode trace = Attempt(() => Expr.Explain(tree, null, Resolve, options));
        if ((value == null) != (trace == null)) throw new Disagreement();
        if (trace == null) return "!";
        if (Written(value) != Written(trace.Value) || Attempt(() => Expr.Align(tree, trace)) == null) throw new Disagreement();
        return Encode(Traced(trace));
    }

    private string Result()
    {
        string what = Token();
        if (what == "matches")
        {
            Func<string, bool> test = Expr.CompileMatches(Text());
            return Encode(string.Concat(Many(() => test(Text()) ? "1" : "0")));
        }
        if (what == "lexical")
        {
            string tag = Token();
            Carrier carrier = Enum.GetValues<Carrier>().Single(c => c.Tag() == tag);
            return Encode(Datatypes.CanonicalScalarLexical(carrier, Text()));
        }
        if (what == "evaluate" || what == "near") return Evaluated();
        if (what == "concat") return Encode(Written(Expr.Concat(Many(() => new ConcatPart(Text(), Term())))));
        if (what == "normalize")
        {
            NormalizeKind kind = Expr.NormalizeKindNamed(Text());
            return Encode(Expr.Normalize(Text(), kind));
        }
        var package = new Package(Many(() => new Subject(Text(), Statements())));
        return Encode(CanonicalForm.Serialize(package)) + " " + CanonicalForm.Hash(package);
    }

    private static string Outcome(string line)
    {
        try { return new Driver(line).Result(); }
        catch (Exception e)
        {
            bool canonical = line.StartsWith("lexical ") || line.StartsWith("form ");
            return e.GetType() == (canonical ? typeof(FormatException) : typeof(ExpressionError)) ? "!" : "?" + e.GetType().Name;
        }
    }

    private static void Main(string[] args) =>
        File.WriteAllText(args[1], string.Concat(File.ReadLines(args[0]).Select(line => Outcome(line) + "\n")));
}
