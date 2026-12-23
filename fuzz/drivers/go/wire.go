package main

import (
	"encoding/hex"
	"errors"
	"fmt"
	"strconv"
	"strings"

	wirekernel "github.com/kanonak-protocol/runtime/kanonak-wire/go"
)

func wireText(value string) string { return "x" + hex.EncodeToString([]byte(value)) }

func wireBytes(value []byte) string { return "b" + hex.EncodeToString(value) }

func wireStep(value string, err error) string {
	if err == nil {
		return value
	}
	var refused *wirekernel.WireError
	if !errors.As(err, &refused) {
		panic(err)
	}
	if !refused.HasOffset {
		return "!" + refused.Kind + "@-"
	}
	return fmt.Sprintf("!%s@%d", refused.Kind, refused.Offset)
}

func shown[T any](show func(T) string) func(T, error) string {
	return func(value T, err error) string { return wireStep(show(value), err) }
}

func decimal[T byte | uint16 | uint32](value T) string { return strconv.FormatUint(uint64(value), 10) }

func wireRead(r *wirekernel.WireReader, name, argument string) string {
	switch name {
	case "u8":
		return shown(decimal[byte])(r.U8())
	case "u16":
		return shown(decimal[uint16])(r.U16BE())
	case "u32":
		return shown(decimal[uint32])(r.U32BE())
	case "uuid":
		return shown(wireText)(r.UUID())
	case "bytes":
		return shown(wireBytes)(r.Bytes(must(strconv.Atoi(argument))))
	case "utf8":
		return shown(wireText)(r.UTF8(must(strconv.Atoi(argument))))
	case "sized":
		return shown(wireBytes)(r.LenPrefixedBytes16())
	case "rest":
		return wireBytes(r.Rest())
	case "remaining":
		return strconv.Itoa(r.Remaining())
	case "end":
		return wireStep(".", r.ExpectEnd())
	}
	panic("no read is named " + name)
}

func wireWrite(w *wirekernel.WireWriter, name, argument string) string {
	number := func() uint64 { return must(strconv.ParseUint(argument, 10, 32)) }
	held := func() []byte { return must(hex.DecodeString(argument[1:])) }
	switch name {
	case "u8":
		w.U8(byte(number()))
	case "u16":
		w.U16BE(uint16(number()))
	case "u32":
		w.U32BE(uint32(number()))
	case "bytes":
		w.Bytes(held())
	case "uuid":
		return wireStep(".", w.UUID(string(held())))
	case "utf8":
		return wireStep(".", w.UTF8(string(held())))
	case "sized":
		return wireStep(".", w.LenPrefixedBytes16(held()))
	case "zeros":
		return wireStep(".", w.LenPrefixedBytes16(make([]byte, number())))
	default:
		panic("no write is named " + name)
	}
	return "."
}

// wired gives each step's value, or its error's kind and offset, and what a writer holds at the end.
func wired(what string, tokens []string) string {
	var steps []string
	if what == "wire-read" {
		reader := wirekernel.NewWireReader(must(hex.DecodeString(tokens[0][1:])))
		for _, op := range tokens[1:] {
			name, argument, _ := strings.Cut(op, ":")
			steps = append(steps, wireRead(reader, name, argument))
		}
		return strings.Join(steps, " ")
	}
	writer := wirekernel.NewWireWriter()
	for _, op := range tokens {
		name, argument, _ := strings.Cut(op, ":")
		steps = append(steps, wireWrite(writer, name, argument))
	}
	return strings.Join(append(steps, wireBytes(writer.ToBytes())), " ")
}
