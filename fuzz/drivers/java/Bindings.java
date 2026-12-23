import com.fasterxml.jackson.annotation.JsonInclude;
import com.fasterxml.jackson.annotation.JsonProperty;
import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.annotation.JsonDeserialize;
import com.fasterxml.jackson.databind.annotation.JsonSerialize;
import java.math.BigDecimal;
import java.math.BigInteger;
import java.util.List;
import java.util.Map;
import org.kanonak.codec.JsonNumber;
import org.kanonak.codec.jackson.JsonForms;

/** One field of each number datatype, a list and an embedded value, each named with its serializer as a generated class names it. */
@JsonInclude(JsonInclude.Include.NON_NULL)
final class Bindings {
    @JsonProperty("integer") @JsonSerialize(using = JsonForms.XsdIntegerSerializer.class) @JsonDeserialize(using = JsonForms.XsdIntegerDeserializer.class)
    public BigInteger integerValue;
    @JsonProperty("nonNegativeInteger") @JsonSerialize(using = JsonForms.XsdNonNegativeIntegerSerializer.class) @JsonDeserialize(using = JsonForms.XsdNonNegativeIntegerDeserializer.class)
    public BigInteger nonNegativeIntegerValue;
    @JsonProperty("positiveInteger") @JsonSerialize(using = JsonForms.XsdPositiveIntegerSerializer.class) @JsonDeserialize(using = JsonForms.XsdPositiveIntegerDeserializer.class)
    public BigInteger positiveIntegerValue;
    @JsonProperty("nonPositiveInteger") @JsonSerialize(using = JsonForms.XsdNonPositiveIntegerSerializer.class) @JsonDeserialize(using = JsonForms.XsdNonPositiveIntegerDeserializer.class)
    public BigInteger nonPositiveIntegerValue;
    @JsonProperty("negativeInteger") @JsonSerialize(using = JsonForms.XsdNegativeIntegerSerializer.class) @JsonDeserialize(using = JsonForms.XsdNegativeIntegerDeserializer.class)
    public BigInteger negativeIntegerValue;
    @JsonProperty("long") @JsonSerialize(using = JsonForms.XsdLongSerializer.class) @JsonDeserialize(using = JsonForms.XsdLongDeserializer.class)
    public Long longValue;
    @JsonProperty("unsignedLong") @JsonSerialize(using = JsonForms.XsdUnsignedLongSerializer.class) @JsonDeserialize(using = JsonForms.XsdUnsignedLongDeserializer.class)
    public BigInteger unsignedLongValue;
    @JsonProperty("decimal") @JsonSerialize(using = JsonForms.XsdDecimalSerializer.class) @JsonDeserialize(using = JsonForms.XsdDecimalDeserializer.class)
    public BigDecimal decimalValue;
    @JsonProperty("int") @JsonSerialize(using = JsonForms.XsdIntSerializer.class) @JsonDeserialize(using = JsonForms.XsdIntDeserializer.class)
    public Integer intValue;
    @JsonProperty("short") @JsonSerialize(using = JsonForms.XsdShortSerializer.class) @JsonDeserialize(using = JsonForms.XsdShortDeserializer.class)
    public Short shortValue;
    @JsonProperty("byte") @JsonSerialize(using = JsonForms.XsdByteSerializer.class) @JsonDeserialize(using = JsonForms.XsdByteDeserializer.class)
    public Byte byteValue;
    @JsonProperty("unsignedInt") @JsonSerialize(using = JsonForms.XsdUnsignedIntSerializer.class) @JsonDeserialize(using = JsonForms.XsdUnsignedIntDeserializer.class)
    public Long unsignedIntValue;
    @JsonProperty("unsignedShort") @JsonSerialize(using = JsonForms.XsdUnsignedShortSerializer.class) @JsonDeserialize(using = JsonForms.XsdUnsignedShortDeserializer.class)
    public Integer unsignedShortValue;
    @JsonProperty("unsignedByte") @JsonSerialize(using = JsonForms.XsdUnsignedByteSerializer.class) @JsonDeserialize(using = JsonForms.XsdUnsignedByteDeserializer.class)
    public Short unsignedByteValue;
    @JsonProperty("counts") @JsonSerialize(contentUsing = JsonForms.XsdIntegerSerializer.class) @JsonDeserialize(contentUsing = JsonForms.XsdIntegerDeserializer.class)
    public List<BigInteger> countsValue;
    @JsonProperty("amount")
    public Amount amountValue;

    static final class Amount {
        @JsonProperty("value") @JsonSerialize(using = JsonForms.XsdDecimalSerializer.class) @JsonDeserialize(using = JsonForms.XsdDecimalDeserializer.class)
        public BigDecimal value;
    }

    private static final ObjectMapper JSON = new ObjectMapper();

    private static Object canonical(Object value) {
        if (value instanceof BigDecimal decimal) return decimal.toPlainString();
        if (value instanceof List<?> items) return items.stream().map(Bindings::canonical).toList();
        return value instanceof Amount amount ? Map.of("value", canonical(amount.value)) : String.valueOf(value);
    }

    private static Object held(JsonNode json) {
        if (json.isTextual()) return json.textValue();
        if (json.isNumber()) return new JsonNumber(json.asText());
        if (json.isArray()) return json.valueStream().map(Bindings::held).toList();
        if (json.isObject()) return Map.of("value", held(json.get("value")));
        throw new IllegalStateException("no number is written as " + json);
    }

    /** A field's JSON read as its type, then its canonical text and the JSON it's written as; or null where it's refused. */
    static List<Object> bound(String field, String json) {
        Bindings all;
        try {
            all = JSON.readValue("{\"" + field + "\":" + json + "}", Bindings.class);
        } catch (JsonProcessingException e) {
            return null;
        }
        try {
            Object value = Bindings.class.getField(field + "Value").get(all);
            return List.of(canonical(value), held(JSON.readTree(JSON.writeValueAsString(all)).get(field)));
        } catch (JsonProcessingException | ReflectiveOperationException e) {
            throw new IllegalStateException(e);
        }
    }
}
