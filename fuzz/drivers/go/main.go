package main

import (
	"encoding/hex"
	"encoding/json"
	"fmt"
	"math"
	"os"
	"sort"
	"strconv"
	"strings"

	canonical "github.com/kanonak-protocol/runtime/kanonak-canonical/go"
	codec "github.com/kanonak-protocol/runtime/kanonak-codec/go"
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

func (r *reader) text() string { return text(r.token()) }

// term is a bound value, or a node or what a node's field holds.
func (r *reader) term() interface{} {
	token := r.token()
	switch token[0] {
	case 'x':
		return text(token)
	case 'd':
		return math.Float64frombits(must(strconv.ParseUint(token[1:], 16, 64)))
	case 't', 'f':
		return token == "t"
	case 'l':
		return many(r, r.term)
	case 'r':
		return expression.Ref{URI: r.text()}
	case 'n':
		node := map[string]interface{}{"type": r.text()}
		many(r, func() bool {
			field := r.text()
			node[field] = r.term()
			return true
		})
		return node
	default:
		panic("no term starts with " + token)
	}
}

// json is a JSON value, its numbers held by their own text.
func (r *reader) json() interface{} {
	token := r.token()
	switch token[0] {
	case 'x':
		return text(token)
	case 'j':
		return json.Number(text(token))
	case 't', 'f':
		return token == "t"
	case 'z':
		return nil
	case 'l':
		return many(r, r.json)
	case 'o':
		object := map[string]interface{}{}
		many(r, func() bool {
			name := r.text()
			object[name] = r.json()
			return true
		})
		return object
	default:
		panic("no JSON starts with " + token)
	}
}

func wire(value interface{}) string {
	switch value := value.(type) {
	case nil:
		return "z"
	case bool:
		if value {
			return "t"
		}
		return "f"
	case string:
		return hexed(value)
	case []interface{}:
		all := fmt.Sprintf("l %d", len(value))
		for _, item := range value {
			all += " " + wire(item)
		}
		return all
	case map[string]interface{}:
		fields := make([]string, 0, len(value))
		for name, held := range value {
			fields = append(fields, " "+hexed(name)+" "+wire(held))
		}
		sort.Strings(fields)
		return fmt.Sprintf("o %d", len(fields)) + strings.Join(fields, "")
	default:
		return "j" + hex.EncodeToString(must(json.Marshal(value)))
	}
}

var schema codec.CodecSchema

func packageOf(label *string) codec.PackageContext {
	return codec.PackageContext{Publisher: "example.com", PackageName: "data", Version: "1.0.0", Label: label}
}

func (r *reader) node() map[string]interface{} { return r.json().(map[string]interface{}) }

func (r *reader) packaged() string {
	var label *string
	if token := r.token(); token != "-" {
		decoded := text(token)
		label = &decoded
	}
	var nodes []map[string]interface{}
	for _, node := range r.json().([]interface{}) {
		nodes = append(nodes, node.(map[string]interface{}))
	}
	form, err := codec.CanonicalForm(nodes, schema, packageOf(label))
	if err != nil {
		return "!"
	}
	return encode(form) + " " + must(codec.ContentHash(nodes, schema, packageOf(label)))
}

func (r *reader) write() string {
	written, err := codec.Serialize(r.node(), schema)
	if err != nil {
		return "!"
	}
	return encode(wire(written))
}

func (r *reader) read() string {
	node, err := codec.Deserialize(r.node(), schema)
	if err != nil {
		return "!"
	}
	extra := []string{}
	if stated, has := node["$extra"].(map[string]interface{}); has {
		for name := range stated {
			extra = append(extra, name)
		}
	}
	sort.Strings(extra)
	names := fmt.Sprintf("l %d", len(extra))
	for _, name := range extra {
		names += " " + hexed(name)
	}
	hashed := "-"
	if form, err := codec.CanonicalForm([]map[string]interface{}{node}, schema, packageOf(nil)); err == nil {
		hashed = hexed(form)
	}
	return encode(names + " " + wire(must(codec.Serialize(node, schema))) + " " + hashed)
}

func (r *reader) is() string {
	classURI := r.text()
	matches, err := codec.TypeMatches(r.node(), classURI, schema)
	if err != nil {
		return "!"
	}
	if matches {
		return encode("1")
	}
	return encode("0")
}

func (r *reader) member() string {
	found, known := codec.LookupEnumMember(schema, r.text())
	if !known {
		return encode("-")
	}
	var label interface{}
	if found.Member.Label != "" {
		label = found.Member.Label
	}
	return encode(wire([]interface{}{found.EnumType, found.URI, label}))
}

func hexed(value string) string { return "x" + hex.EncodeToString([]byte(value)) }

func written(value expression.Value) string {
	switch value := value.(type) {
	case string:
		return hexed(value)
	case expression.Ref:
		return "r " + hexed(value.URI)
	case float64:
		if math.IsNaN(value) {
			return "nan"
		}
		return fmt.Sprintf("d%016x", math.Float64bits(value))
	case []expression.Value:
		all := []string{"l", strconv.Itoa(len(value))}
		for _, item := range value {
			all = append(all, written(item))
		}
		return strings.Join(all, " ")
	default:
		panic(fmt.Sprintf("%T is no value", value))
	}
}

func traced(trace *expression.TraceNode) string {
	left, right := "-", "-"
	if trace.HasRefs {
		left, right = hexed(trace.LeftRef), hexed(trace.RightRef)
	}
	all := []string{hexed(trace.Type), written(trace.Value), left, right, strconv.Itoa(len(trace.Children))}
	for _, child := range trace.Children {
		all = append(all, traced(child))
	}
	return strings.Join(all, " ")
}

const (
	variableType = "kanonak.org/transformations/VarRef"
	sameType     = "example.org/host/Same"
)

func (r *reader) evaluated() string {
	bound := map[string]expression.Value{}
	many(r, func() bool {
		name := r.text()
		bound[name] = r.term()
		return true
	})
	closures := expression.ClosureTable{}
	many(r, func() bool {
		reached := map[string][]string{}
		closures[r.text()] = reached
		many(r, func() bool {
			from := r.text()
			reached[from] = many(r, r.text)
			return true
		})
		return true
	})
	tree := expression.Node(r.term().(map[string]interface{}))
	refuse := func(why string) { panic(&expression.Error{Msg: why}) }
	variable := func(node expression.Node) expression.Value {
		name, _ := node["varName"].(string)
		value, known := bound[name]
		if node.Type() != variableType || !known {
			refuse("the host has no such leaf")
		}
		return value
	}
	resolve := func(node expression.Node, ctx interface{}, again func(expression.Node, interface{}) expression.Value) expression.Value {
		if node.Type() != sameType {
			return variable(node)
		}
		of, isNode := node["of"].(map[string]interface{})
		if !isNode {
			refuse("Same is missing of")
		}
		return again(of, ctx)
	}
	resolveRef := func(node expression.Node, ctx interface{}) string {
		ref, isRef := variable(node).(expression.Ref)
		if !isRef {
			refuse("the variable is no reference")
		}
		return ref.URI
	}
	options := &expression.Options{Closures: closures, ResolveRef: resolveRef}
	value, valueErr := expression.EvaluateWithOptions(tree, nil, resolve, options)
	trace, traceErr := expression.Explain(tree, nil, resolve, options)
	if (valueErr == nil) != (traceErr == nil) {
		panic("evaluate and explain disagree")
	}
	if traceErr != nil {
		return "!"
	}
	if written(value) != written(trace.Value) {
		panic("evaluate and explain disagree")
	}
	must(expression.Align(tree, trace))
	return encode(traced(trace))
}

func result(line string) (outcome string) {
	defer func() {
		if recover() != nil {
			outcome = "?panic"
		}
	}()
	r := &reader{strings.Split(line, " ")}
	what := r.token()
	if strings.HasPrefix(what, "wire-") {
		return encode(wired(what, r.tokens))
	}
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
	switch what {
	case "package":
		return r.packaged()
	case "write":
		return r.write()
	case "read":
		return r.read()
	case "is":
		return r.is()
	case "member":
		return r.member()
	case "bind":
		read := bindings[r.token()]
		return read(r.text())
	}
	if what == "evaluate" || what == "near" {
		return r.evaluated()
	}
	if what == "concat" {
		list, err := expression.Concat(many(r, func() expression.ConcatPart {
			return expression.ConcatPart{Type: r.text(), Value: r.term()}
		}))
		if err != nil {
			return "!"
		}
		return encode(written(list))
	}
	if what == "normalize" {
		kind := expression.NormalizeKind(r.text())
		normalized, err := expression.Normalize(r.text(), kind)
		if err != nil {
			return "!"
		}
		return encode(normalized)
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
	if err := json.Unmarshal(must(os.ReadFile(os.Args[3])), &schema); err != nil {
		panic(err)
	}
	input := string(must(os.ReadFile(os.Args[1])))
	var output strings.Builder
	for _, line := range strings.Split(strings.TrimSuffix(input, "\n"), "\n") {
		output.WriteString(result(line) + "\n")
	}
	if err := os.WriteFile(os.Args[2], []byte(output.String()), 0o644); err != nil {
		panic(err)
	}
}
