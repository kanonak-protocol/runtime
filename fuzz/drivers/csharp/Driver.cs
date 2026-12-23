using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Text;
using System.Text.Json;
using Kanonak.Canonical;
using Kanonak.Codec;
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

    /// <summary>A JSON value, each number a long where it's one, and otherwise a double.</summary>
    private object Json()
    {
        string token = Token();
        switch (token[0])
        {
            case 'x': return Decode(token);
            case 'j':
                using (JsonDocument number = JsonDocument.Parse(Decode(token)))
                    return number.RootElement.TryGetInt64(out long whole) ? (object)whole : number.RootElement.GetDouble();
            case 't': return true;
            case 'f': return false;
            case 'z': return null;
            case 'l': return Many(Json);
            case 'o': return Named(Json);
            default: throw new InvalidOperationException("no JSON starts with " + token);
        }
    }

    private Dictionary<string, object> Node() => (Dictionary<string, object>)Json();

    private static string Wire(object value)
    {
        switch (value)
        {
            case null: return "z";
            case bool held: return held ? "t" : "f";
            case string s: return Hexed(s);
            case IReadOnlyDictionary<string, object> node:
                IEnumerable<string> fields = node.Select(field => $" {Hexed(field.Key)} {Wire(field.Value)}").OrderBy(field => field, StringComparer.Ordinal);
                return "o " + node.Count + string.Concat(fields);
            case System.Collections.IEnumerable items:
                List<string> all = items.Cast<object>().Select(Wire).ToList();
                return string.Join(" ", all.Prepend("l " + all.Count));
            default: return "j" + Encode(JsonSerializer.Serialize(value)).Substring(1);
        }
    }

    private static string WireOf(JsonElement value) => value.ValueKind switch
    {
        JsonValueKind.String => Hexed(value.GetString()),
        JsonValueKind.Number => "j" + Encode(value.GetRawText()).Substring(1),
        JsonValueKind.Array => string.Join(" ", value.EnumerateArray().Select(WireOf).Prepend("l " + value.GetArrayLength())),
        JsonValueKind.Object => string.Join(" ", value.EnumerateObject().Select(field => $"{Hexed(field.Name)} {WireOf(field.Value)}").Prepend("o " + value.EnumerateObject().Count())),
        _ => throw new InvalidOperationException($"no number is written as {value}"),
    };

    private static CodecSchema schema;

    private static PackageContext PackageOf(string label) =>
        new PackageContext { Publisher = "example.com", PackageName = "data", Version = "1.0.0", Label = label };

    private string Packaged()
    {
        string label = Token();
        PackageContext pkg = PackageOf(label == "-" ? null : Decode(label));
        List<Dictionary<string, object>> nodes = ((List<object>)Json()).Cast<Dictionary<string, object>>().ToList();
        return Encode(Codec.CanonicalForm(nodes, schema, pkg)) + " " + Codec.ContentHash(nodes, schema, pkg);
    }

    private static string FormOf(Dictionary<string, object> node)
    {
        try { return Codec.CanonicalForm(new[] { node }, schema, PackageOf(null)); }
        catch (Exception e) when (IsCodecRefusal(e)) { return null; }
    }

    private string Read()
    {
        Dictionary<string, object> node = Codec.Deserialize(Node(), schema);
        IEnumerable<string> extra = node.TryGetValue("$extra", out object stated) ? ((IReadOnlyDictionary<string, object>)stated).Keys : Array.Empty<string>();
        string names = string.Join(" ", extra.Select(Hexed).OrderBy(name => name, StringComparer.Ordinal).Prepend("l " + extra.Count()));
        return Encode($"{names} {Wire(Codec.Serialize(node, schema))} {Hexed(FormOf(node))}");
    }

    private string Is()
    {
        string classUri = Text();
        return Encode(Codec.TypeMatches(Node(), classUri, schema) ? "1" : "0");
    }

    private string Member()
    {
        EnumMemberMatch found = Codec.EnumMember(schema, Text());
        return Encode(found == null ? "-" : Wire(new List<object> { found.EnumType, found.Uri, found.Member.Label }));
    }

    private static bool IsCodecRefusal(Exception e) => e.GetType() == typeof(ArgumentException) || e.GetType() == typeof(FormatException);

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
        if (what.StartsWith("wire-", StringComparison.Ordinal)) return Encode(Wired.Of(what, tokens.Skip(1).ToArray()));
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
        switch (what)
        {
            case "package": return Packaged();
            case "write": return Encode(Wire(Codec.Serialize(Node(), schema)));
            case "read": return Read();
            case "is": return Is();
            case "member": return Member();
            case "bind":
                var parts = Bindings.Bound(Token(), Text());
                return parts == null ? "!" : Encode($"{Wire(parts.Value.Canonical)} {WireOf(parts.Value.Written)}");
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
            bool refused = line.Substring(0, line.IndexOf(' ')) switch
            {
                "lexical" or "form" => e.GetType() == typeof(FormatException),
                "matches" or "evaluate" or "near" or "normalize" or "concat" => e.GetType() == typeof(ExpressionError),
                _ => IsCodecRefusal(e),
            };
            return refused ? "!" : "?" + e.GetType().Name;
        }
    }

    private static void Main(string[] args)
    {
        schema = CodecSchema.FromJson(File.ReadAllText(args[2]));
        File.WriteAllText(args[1], string.Concat(File.ReadLines(args[0]).Select(line => Outcome(line) + "\n")));
    }
}
