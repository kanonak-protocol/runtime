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
        var package = new Package(Many(() => new Subject(Text(), Statements())));
        return Encode(CanonicalForm.Serialize(package)) + " " + CanonicalForm.Hash(package);
    }

    private static string Outcome(string line)
    {
        try { return new Driver(line).Result(); }
        catch (Exception e) { return e.GetType() == typeof(FormatException) || e is ExpressionError ? "!" : "?" + e.GetType().Name; }
    }

    private static void Main(string[] args) =>
        File.WriteAllText(args[1], string.Concat(File.ReadLines(args[0]).Select(line => Outcome(line) + "\n")));
}
