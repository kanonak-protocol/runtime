using System;
using System.Collections.Generic;
using System.Globalization;
using System.Linq;
using System.Numerics;
using System.Text.Json;
using System.Text.Json.Serialization;
using Kanonak.Codec;

internal sealed class BoundAmount
{
    [JsonPropertyName("value"), JsonConverter(typeof(DecimalJsonConverter))] public string Value { get; set; }
}

/// <summary>One field of each number datatype, a list and an embedded value, each named with its converter as a generated class names it.</summary>
internal sealed class Bindings
{
    [JsonConverter(typeof(IntegerJsonConverter))] public BigInteger? @integer { get; set; }
    [JsonConverter(typeof(NonNegativeIntegerJsonConverter))] public BigInteger? @nonNegativeInteger { get; set; }
    [JsonConverter(typeof(PositiveIntegerJsonConverter))] public BigInteger? @positiveInteger { get; set; }
    [JsonConverter(typeof(NonPositiveIntegerJsonConverter))] public BigInteger? @nonPositiveInteger { get; set; }
    [JsonConverter(typeof(NegativeIntegerJsonConverter))] public BigInteger? @negativeInteger { get; set; }
    [JsonConverter(typeof(LongJsonConverter))] public long? @long { get; set; }
    [JsonConverter(typeof(UnsignedLongJsonConverter))] public ulong? @unsignedLong { get; set; }
    [JsonConverter(typeof(DecimalJsonConverter))] public string @decimal { get; set; }
    [JsonConverter(typeof(IntJsonConverter))] public int? @int { get; set; }
    [JsonConverter(typeof(ShortJsonConverter))] public short? @short { get; set; }
    [JsonConverter(typeof(ByteJsonConverter))] public sbyte? @byte { get; set; }
    [JsonConverter(typeof(UnsignedIntJsonConverter))] public uint? @unsignedInt { get; set; }
    [JsonConverter(typeof(UnsignedShortJsonConverter))] public ushort? @unsignedShort { get; set; }
    [JsonConverter(typeof(UnsignedByteJsonConverter))] public byte? @unsignedByte { get; set; }
    [JsonConverter(typeof(JsonFormListConverter<IntegerJsonConverter, BigInteger>))] public List<BigInteger> counts { get; set; }
    public BoundAmount amount { get; set; }

    private static readonly JsonSerializerOptions PresentOnly = new() { DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull };

    private static object Canonical(object value) => value switch
    {
        BoundAmount amount => new Dictionary<string, object> { ["value"] = amount.Value },
        List<BigInteger> items => items.Select(item => Canonical(item)).ToList(),
        _ => Convert.ToString(value, CultureInfo.InvariantCulture),
    };

    /// <summary>A field's JSON read as its type, then its canonical text and the JSON it's written as; or null where it's refused.</summary>
    public static (object Canonical, JsonElement Written)? Bound(string field, string json)
    {
        Bindings all;
        try { all = JsonSerializer.Deserialize<Bindings>($"{{\"{field}\":{json}}}"); }
        catch (JsonException) { return null; }
        JsonElement written = JsonDocument.Parse(JsonSerializer.Serialize(all, PresentOnly)).RootElement.GetProperty(field);
        return (Canonical(typeof(Bindings).GetProperty(field).GetValue(all)), written);
    }
}
