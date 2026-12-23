# kanonak-codec

The generic Kanonak codec runtime (Python): builds the canonical input model from typed nodes +
an embedded schema, content-addresses it via `kanonak-canonical`, and (de)serializes the
normalized-JSON wire form. Referenced by generated typed SDKs.

`serialize(node, schema)` and `deserialize(json_obj, schema)` are the normalized-JSON wire form. From 3.0.0
they carry each integer and decimal value in its JSON form (kanonak-protocol 4.11.0's `numbers-in-json`,
runtime#54), through lists and embedded values: `deserialize` gives every integer as an `int` and a `decimal` as a
`decimal.Decimal`, and `serialize` writes a wide integer and a decimal as a string of their canonical digits, and a
narrow integer as an `int`. An embedded value whose class the schema doesn't hold is carried as given. `deserialize`
judges the values it's given: `json.loads` reads `1.0000000000000000001` as the float `1.0`,
so a caller that must refuse it parses with `json.loads(text, parse_float=decimal.Decimal)`, whose numbers it judges
exactly. A JSON number past ±(2^53 − 1) for a wide integer, a number for a decimal, a string for a narrow integer, or a value outside its datatype's range is refused, ending `[json-number-form]`, as `codec-vectors-json-numbers.json` pins in every port.

From 3.1.0, `kanonak-codec[pydantic]` gives a generated model's fields the pydantic binding of the same forms, in
`kanonak_codec.pydantic`: `Integer`, `NonNegativeInteger`, `PositiveInteger`, `NonPositiveInteger`,
`NegativeInteger`, `Long`, `UnsignedLong` and `Decimal`, and `Int`, `Short`, `Byte`, `UnsignedInt`, `UnsignedShort`
and `UnsignedByte`, since pydantic's own `int` reads `"5"`. Each is an annotated type named for its datatype, which
reads JSON as `deserialize` does, writes it as `serialize` does, and refuses what the forms refuse, ending
`[json-number-form]`. A value given from Python is taken when it holds the datatype's value exactly. pydantic's JSON
parser reads a number with a fraction or an exponent as a float before any validator sees it, so, as with `json.loads`,
`1.0000000000000000001` and `1e-500` read as whole numbers there; a caller that must refuse them reads with
`deserialize`, as above. The same vectors gate it, through pydantic.

## How a number is hashed (3.3.7)

A number is hashed by its value, so `5.0` and `8E+2` in an integer or decimal field are hashed as `5` and `800`, in
every language. A field that holds text, a date, an address, a boolean or binary refuses a number, ending
`[number-in-text]`: pass its text.

Under a datatype this library doesn't know, such as one a publisher declared, a number is hashed as the shortest plain
digits that read back as the same double. **There, a number and its text can hash differently:** the number `5.0` is
hashed as `5`, and the text `"5.0"` as `5.0`. If that matters, pass text. Pass text too for a number with more digits
than a double holds: it's refused, ending `[unsafe-number]`, unless the JSON reader has already rounded it, as most do.

Source & issues: https://github.com/kanonak-protocol/runtime
