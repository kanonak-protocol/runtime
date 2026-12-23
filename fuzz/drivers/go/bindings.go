package main

import (
	"bytes"
	"encoding/json"
	"fmt"

	codec "github.com/kanonak-protocol/runtime/kanonak-codec/go"
)

type amount struct {
	Value codec.Decimal `json:"value"`
}

type holder[T any] struct {
	V T `json:"v"`
}

func canonicalOf(value interface{}) interface{} {
	switch held := value.(type) {
	case amount:
		return map[string]interface{}{"value": held.Value.String()}
	case []codec.Integer[codec.XsdInteger]:
		items := make([]interface{}, len(held))
		for i, item := range held {
			items[i] = item.String()
		}
		return items
	}
	return fmt.Sprint(value)
}

func boundAs[T any](text string) string {
	var held holder[T]
	if json.Unmarshal([]byte(`{"v":`+text+`}`), &held) != nil {
		return "!"
	}
	written := json.NewDecoder(bytes.NewReader(must(json.Marshal(held))))
	written.UseNumber()
	var fields map[string]interface{}
	if err := written.Decode(&fields); err != nil {
		panic(err)
	}
	return encode(wire(canonicalOf(held.V)) + " " + wire(fields["v"]))
}

var bindings = map[string]func(string) string{
	"integer":            boundAs[codec.Integer[codec.XsdInteger]],
	"nonNegativeInteger": boundAs[codec.Integer[codec.NonNegativeInteger]],
	"positiveInteger":    boundAs[codec.Integer[codec.PositiveInteger]],
	"nonPositiveInteger": boundAs[codec.Integer[codec.NonPositiveInteger]],
	"negativeInteger":    boundAs[codec.Integer[codec.NegativeInteger]],
	"long":               boundAs[codec.Long],
	"unsignedLong":       boundAs[codec.UnsignedLong],
	"decimal":            boundAs[codec.Decimal],
	"int":                boundAs[int32],
	"short":              boundAs[int16],
	"byte":               boundAs[int8],
	"unsignedInt":        boundAs[uint32],
	"unsignedShort":      boundAs[uint16],
	"unsignedByte":       boundAs[uint8],
	"counts":             boundAs[[]codec.Integer[codec.XsdInteger]],
	"amount":             boundAs[amount],
}
