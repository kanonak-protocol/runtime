using System;
using System.Collections.Generic;
using System.Linq;
using System.Text;
using Kanonak.Wire;

internal static class Wired
{
    private static string Bytes(byte[] held) => "b" + Convert.ToHexString(held).ToLowerInvariant();

    private static string Text(string held) => "x" + Convert.ToHexString(Encoding.UTF8.GetBytes(held)).ToLowerInvariant();

    private static byte[] Taken(string token) => Convert.FromHexString(token.Substring(1));

    private static string TakenText(string token) => Encoding.UTF8.GetString(Taken(token));

    private static string Step(Func<string> run)
    {
        try { return run(); }
        catch (WireError e) { return $"!{e.Kind}@{(e.Offset == null ? "-" : e.Offset.ToString())}"; }
    }

    private static string Read(WireReader reader, string op)
    {
        string[] parts = op.Split(':');
        switch (parts[0])
        {
            case "u8": return reader.U8().ToString();
            case "u16": return reader.U16Be().ToString();
            case "u32": return reader.U32Be().ToString();
            case "uuid": return Text(reader.Uuid());
            case "bytes": return Bytes(reader.Bytes(int.Parse(parts[1])).ToArray());
            case "utf8": return Text(reader.Utf8(int.Parse(parts[1])));
            case "sized": return Bytes(reader.LenPrefixedBytes16().ToArray());
            case "rest": return Bytes(reader.Rest().ToArray());
            case "remaining": return reader.Remaining.ToString();
            case "end": reader.ExpectEnd(); return ".";
            default: throw new InvalidOperationException($"no read is named {op}");
        }
    }

    private static string Write(WireWriter writer, string op)
    {
        string[] parts = op.Split(':');
        switch (parts[0])
        {
            case "u8": writer.U8(byte.Parse(parts[1])); break;
            case "u16": writer.U16Be(ushort.Parse(parts[1])); break;
            case "u32": writer.U32Be(uint.Parse(parts[1])); break;
            case "uuid": writer.Uuid(TakenText(parts[1])); break;
            case "bytes": writer.Bytes(Taken(parts[1])); break;
            case "utf8": writer.Utf8(TakenText(parts[1])); break;
            case "sized": writer.LenPrefixedBytes16(Taken(parts[1])); break;
            case "zeros": writer.LenPrefixedBytes16(new byte[int.Parse(parts[1])]); break;
            default: throw new InvalidOperationException($"no write is named {op}");
        }
        return ".";
    }

    /// <summary>Each step's value, or its error's kind and offset, and what a writer holds at the end.</summary>
    public static string Of(string what, IReadOnlyList<string> tokens)
    {
        if (what == "wire-read")
        {
            var reader = new WireReader(Taken(tokens[0]));
            return string.Join(" ", tokens.Skip(1).Select(op => Step(() => Read(reader, op))));
        }
        var writer = new WireWriter();
        List<string> steps = tokens.Select(op => Step(() => Write(writer, op))).ToList();
        return string.Join(" ", steps.Append(Bytes(writer.ToBytes())));
    }
}
