package main

import (
	"encoding/hex"
	"os"
	"strconv"
	"strings"

	canonical "github.com/kanonak-protocol/runtime/kanonak-canonical/go"
	expression "github.com/kanonak-protocol/runtime/kanonak-expression/go"
)

func must[T any](value T, err error) T {
	if err != nil {
		panic(err)
	}
	return value
}

func text(token string) string { return string(must(hex.DecodeString(token[1:]))) }

func encode(value string) string { return "=" + hex.EncodeToString([]byte(value)) }

type reader struct{ tokens []string }

func (r *reader) token() string {
	token := r.tokens[0]
	r.tokens = r.tokens[1:]
	return token
}

func many[T any](r *reader, read func() T) []T {
	items := make([]T, must(strconv.Atoi(r.token())))
	for i := range items {
		items[i] = read()
	}
	return items
}

func (r *reader) statements() []canonical.Statement {
	return many(r, func() canonical.Statement {
		predicate := text(r.token())
		return canonical.Statement{Predicate: predicate, Value: r.value()}
	})
}

func (r *reader) value() canonical.Value {
	switch kind := r.token(); kind {
	case "l":
		carrier, known := canonical.CarrierOf(text(r.token()))
		lexical := text(r.token())
		if known {
			return canonical.Typed{Carrier: carrier, Lexical: lexical}
		}
		return canonical.Raw{Token: lexical}
	case "w":
		return canonical.Raw{Token: text(r.token())}
	case "r":
		return canonical.Ref{URI: text(r.token())}
	case "e":
		var name *string
		if token := r.token(); token != "-" {
			decoded := text(token)
			name = &decoded
		}
		return canonical.Embedded{Name: name, Statements: r.statements()}
	case "i":
		return canonical.List{Items: many(r, r.value)}
	default:
		panic("no value starts with " + kind)
	}
}

func result(line string) (outcome string) {
	defer func() {
		if recover() != nil {
			outcome = "?panic"
		}
	}()
	r := &reader{strings.Split(line, " ")}
	what := r.token()
	if what == "matches" {
		test, err := expression.CompileMatches(text(r.token()))
		if err != nil {
			return "!"
		}
		return encode(strings.Join(many(r, func() string {
			if test(text(r.token())) {
				return "1"
			}
			return "0"
		}), ""))
	}
	if what == "lexical" {
		carrier := canonical.Carrier(r.token())
		lexical, err := canonical.CanonicalScalarLexical(carrier, text(r.token()))
		if err != nil {
			return "!"
		}
		return encode(lexical)
	}
	pkg := canonical.Package{Subjects: many(r, func() canonical.Subject {
		uri := text(r.token())
		return canonical.Subject{URI: uri, Statements: r.statements()}
	})}
	form, err := canonical.CanonicalForm(pkg)
	if err != nil {
		return "!"
	}
	return encode(form) + " " + must(canonical.CanonicalHash(pkg))
}

func main() {
	input := string(must(os.ReadFile(os.Args[1])))
	var output strings.Builder
	for _, line := range strings.Split(strings.TrimSuffix(input, "\n"), "\n") {
		output.WriteString(result(line) + "\n")
	}
	if err := os.WriteFile(os.Args[2], []byte(output.String()), 0o644); err != nil {
		panic(err)
	}
}
