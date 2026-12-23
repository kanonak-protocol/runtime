// Package expression is the Kanonak expression RUNTIME
// (expressionRuntimeVersion "2") — a small, deterministic tree-walker that
// folds a kanonak.org/transformations (tx) + kanonak.org/math expression tree
// to a VALUE. An independent conformant port of the reference kernel, verified
// against the shared parity vectors.
//
// VALUE DOMAIN (v2): number | string | ref | list. Booleans and comparison
// results remain 1/0 float64s; a Ref is a canonical versionless URI identity
// (distinct from string so Equals holds the cross-kind-is-false rule);
// ABSENCE IS THE EMPTY LIST — there is no nil value. The caller's resolve may
// return any value: a property read is just a caller leaf that returns a
// list. The kernel NEVER touches a graph.
//
// ERROR CONTRACT: computations fail LOUD (arithmetic on a non-number, an
// aggregate over non-numeric elements, Min/Max/Average/Median on empty, a nested
// list in Join, an out-of-subset Matches pattern, an
// EpochMilliseconds/EpochDays source that isn't a date-time or a date in its
// lexical form, a UriPublisher/UriPackage/UriName ref that isn't
// publisher/package/name, a part given to Concat that is a URI segment with
// no value, text given to Normalize that isn't valid UTF-8 or a kind that
// isn't one of its four); predicates fail CLOSED (Equals cross-kind, the ordering
// comparisons on non-numbers, and StartsWith on any operand but a well-formed
// string yield 0). UriPublisher, UriPackage and UriName of
// anything but a ref fold to absence, the empty list: the spec's "undefined"
// for a source with no URI.
//
// LAMBDA BINDING: Filter/ListMap/ForEach bind their loopVar per element;
// within their bodies — and only there — a tx.VarRef naming a
// lexically-enclosing loopVar is resolved by the kernel (innermost binder
// wins). The evaluate handed back to resolve carries the frames in force at
// the leaf, so a caller subtree keeps the lexical scope it was written in
// (runtime#25).
//
// MATCHES: the pinned RE2-compatible XSD-regex subset — this engine IS the
// RE2 family, so the subset is native: code points (runes) are the counting
// unit, \b is the ASCII word boundary. The shorthand classes still expand
// textually (the dialect DEFINES them by expansion; Go's native \s lacks
// \x0B, so expansion is load-bearing here too).
//
// A change to any primitive, value rule, or dispatch entry requires a NEW
// ExpressionRuntimeVersion, never an edit in place.
package expression

import (
	"crypto/sha1"
	"encoding/hex"
	"fmt"
	"math"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"
)

// ExpressionRuntimeVersion freezes the determinism contract. Not hashed.
const ExpressionRuntimeVersion = "2"

const (
	tx    = "kanonak.org/transformations"
	math_ = "kanonak.org/math"
)

// Node is a node in the expression tree. "type" is the operator/literal/leaf
// canonical URI; operand keys are the frozen tx operand property local names.
type Node map[string]interface{}

// Type returns the node's "type" field as a string.
func (n Node) Type() string {
	t, _ := n["type"].(string)
	return t
}

// Ref is a reference value — a member's canonical versionless URI identity.
type Ref struct{ URI string }

// Value is one of: float64, string, Ref, []Value. Booleans are 1/0 float64s;
// absence is the empty list. (Go has no sum types; the kernel type-switches.)
type Value = interface{}

// Resolve resolves any node the kernel does not recognise as an operator or
// literal — a binding (tx.VarRef), a host graph read (a property-read leaf
// returning a list), or a domain leaf — to a value. ctx is opaque caller
// state; evaluate is handed back so a domain leaf containing sub-expressions
// can recurse into the kernel; it carries the lambda frames in force at the leaf.
type Resolve func(node Node, ctx interface{}, evaluate func(Node, interface{}) Value) Value

// ClosureTable is the transitive closures ordered comparisons consult.
type ClosureTable map[string]map[string][]string

// ResolveRef resolves an identity leaf inside an ordered comparison.
type ResolveRef func(node Node, ctx interface{}) string

// Options is the optional evaluation context for the ordered comparisons.
type Options struct {
	Closures   ClosureTable
	ResolveRef ResolveRef
}

// Error is the runtime error type. Raised (via panic) for domain violations
// and dispatched into Go errors at the Evaluate boundary.
type Error struct{ Msg string }

func (e *Error) Error() string { return e.Msg }

func raise(format string, args ...interface{}) {
	panic(&Error{Msg: fmt.Sprintf(format, args...)})
}

type arity struct {
	kind    string // unary | binary | nary | ternary
	a, b, c string
}

var arithArity = arity{kind: "binary", a: "arithLeft", b: "arithRight"}
var compareArity = arity{kind: "binary", a: "compareLeft", b: "compareRight"}
var valueArity = arity{kind: "unary", a: "value"}

func operatorArity(typ string) (arity, bool) {
	switch typ {
	case tx + "/Add", tx + "/Subtract", tx + "/Multiply", tx + "/Divide",
		math_ + "/Power", math_ + "/Modulo", math_ + "/Minimum", math_ + "/Maximum":
		return arithArity, true
	case tx + "/Abs", tx + "/Negate", math_ + "/Exp", math_ + "/Ln", math_ + "/Log10",
		math_ + "/Sqrt", math_ + "/Floor", math_ + "/Ceil", math_ + "/Round", math_ + "/Sign":
		return valueArity, true
	case tx + "/Equals", tx + "/GreaterThan", tx + "/LessThan",
		tx + "/GreaterThanOrEqual", tx + "/LessThanOrEqual", opStartsWith:
		return compareArity, true
	case tx + "/And", tx + "/Or":
		return arity{kind: "nary", a: "operands"}, true
	case math_ + "/Clip":
		return arity{kind: "ternary", a: "clipValue", b: "clipLower", c: "clipUpper"}, true
	}
	return arity{}, false
}

func iteratorBody(typ string) (string, bool) {
	switch typ {
	case tx + "/ForEach":
		return "emit", true
	case tx + "/ListMap":
		return "mapBody", true
	case tx + "/Filter":
		return "predicate", true
	}
	return "", false
}

func isListFold(typ string) bool {
	switch typ {
	case tx + "/Count", tx + "/Sum", tx + "/Min", tx + "/Max",
		tx + "/Average", tx + "/Median", tx + "/Join", tx + "/Reverse":
		return true
	}
	return false
}

// The operators the fold dispatches by name, beside its dispatch tables.
const (
	opNot               = tx + "/Not"
	opIsAtLeast         = tx + "/IsAtLeast"
	opDominates         = tx + "/Dominates"
	opContains          = tx + "/Contains"
	opIsSet             = tx + "/IsSet"
	opListItemAt        = tx + "/ListItemAt"
	opMatches           = tx + "/Matches"
	opNameBasedUUID     = tx + "/NameBasedUuid"
	opEpochMilliseconds = tx + "/EpochMilliseconds"
	opEpochDays         = tx + "/EpochDays"
	opURIPublisher      = tx + "/UriPublisher"
	opURIPackage        = tx + "/UriPackage"
	opURIName           = tx + "/UriName"
	opStartsWith        = tx + "/StartsWith"
)

// The literal classes the kernel answers itself (see literalValue).
const (
	integerLiteral = tx + "/IntegerLiteral"
	decimalLiteral = tx + "/DecimalLiteral"
	booleanLiteral = tx + "/BooleanLiteral"
	stringLiteral  = tx + "/StringLiteral"
	uriLiteral     = tx + "/UriLiteral"
)

// --- primitives -------------------------------------------------------------

func flooredMod(a, b float64) float64 {
	if b == 0 {
		raise("Modulo by zero")
	}
	return a - b*math.Floor(a/b)
}

func roundHalfAway(a float64) float64 {
	return math.Round(a)
}

func truthy(n float64) bool { return n != 0 }

func boolNum(b bool) float64 {
	if b {
		return 1
	}
	return 0
}

// booleanLiteralValue reads a BooleanLiteral's value as xsd:boolean reads it: the booleans, or the lexical forms true,
// false, 1 and 0. Anything else is refused, since it was once read as false without a word (kanonak-protocol/runtime#103).
func booleanLiteralValue(b interface{}, present bool) bool {
	switch b {
	case true, "true", "1":
		return true
	case false, "false", "0":
		return false
	}
	if !present {
		raise("BooleanLiteral is missing booleanLiteral")
	}
	raise("BooleanLiteral's booleanLiteral must be an xsd:boolean (true, false, \"1\" or \"0\"), got %#v", b)
	return false
}

func requireDomain(ok bool, msg string) {
	if !ok {
		raise("%s", msg)
	}
}

func signOf(x float64) float64 {
	if x > 0 {
		return 1
	}
	if x < 0 {
		return -1
	}
	return 0
}

func kindOf(v Value) string {
	switch v.(type) {
	case float64:
		return "number"
	case string:
		return "string"
	case Ref:
		return "ref"
	case []Value:
		return "list"
	}
	return "unknown"
}

func requireNum(v Value, op string) float64 {
	n, ok := v.(float64)
	if !ok {
		raise("%s requires a numeric operand, got %s", op, kindOf(v))
	}
	return n
}

func unaryPrim(typ string, x float64) float64 {
	switch typ {
	case tx + "/Abs":
		return math.Abs(x)
	case tx + "/Negate":
		return -x
	case math_ + "/Exp":
		return math.Exp(x)
	case math_ + "/Ln":
		requireDomain(x > 0, "Ln of a non-positive number")
		return math.Log(x)
	case math_ + "/Log10":
		requireDomain(x > 0, "Log10 of a non-positive number")
		return math.Log10(x)
	case math_ + "/Sqrt":
		requireDomain(x >= 0, "Sqrt of a negative number")
		return math.Sqrt(x)
	case math_ + "/Floor":
		return math.Floor(x)
	case math_ + "/Ceil":
		return math.Ceil(x)
	case math_ + "/Round":
		return roundHalfAway(x)
	case math_ + "/Sign":
		return signOf(x)
	}
	raise("No unary primitive for %s", typ)
	return 0
}

func binaryArith(typ string, a, b float64) float64 {
	switch typ {
	case tx + "/Add":
		return a + b
	case tx + "/Subtract":
		return a - b
	case tx + "/Multiply":
		return a * b
	case tx + "/Divide":
		requireDomain(b != 0, "Divide by zero")
		return a / b
	case math_ + "/Power":
		return math.Pow(a, b)
	case math_ + "/Modulo":
		return flooredMod(a, b)
	case math_ + "/Minimum":
		return math.Min(a, b)
	case math_ + "/Maximum":
		return math.Max(a, b)
	}
	raise("No arithmetic primitive for %s", typ)
	return 0
}

// binaryOrder — PREDICATES: the fold gives them numbers only; non-numeric
// operands fail CLOSED before this table is consulted.
func binaryOrder(typ string, a, b float64) (float64, bool) {
	switch typ {
	case tx + "/GreaterThan":
		return boolNum(a > b), true
	case tx + "/LessThan":
		return boolNum(a < b), true
	case tx + "/GreaterThanOrEqual":
		return boolNum(a >= b), true
	case tx + "/LessThanOrEqual":
		return boolNum(a <= b), true
	}
	return 0, false
}

// valuesEqual — the polymorphic tx.Equals contract: scalars by value, refs by
// URI identity, lists never equal, cross-kind false. Never errors.
func valuesEqual(a, b Value) bool {
	switch av := a.(type) {
	case float64:
		bv, ok := b.(float64)
		return ok && av == bv
	case string:
		bv, ok := b.(string)
		return ok && av == bv
	case Ref:
		bv, ok := b.(Ref)
		return ok && av.URI == bv.URI
	}
	return false
}

func toNumber(v interface{}) float64 {
	switch n := v.(type) {
	case float64:
		return n
	case int:
		return float64(n)
	case string:
		f, err := strconv.ParseFloat(n, 64)
		if err != nil {
			raise("not a number: %v", v)
		}
		return f
	}
	raise("not a number: %v", v)
	return 0
}

// literalValue returns a literal node's value, or ok=false if not a literal.
// StringLiteral and UriLiteral are kernel-known in v2.
func literalValue(node Node) (Value, bool) {
	switch node.Type() {
	case integerLiteral:
		return toNumber(node["integerLiteral"]), true
	case decimalLiteral:
		return toNumber(node["decimalLiteral"]), true
	case booleanLiteral:
		b, present := node["booleanLiteral"]
		return boolNum(booleanLiteralValue(b, present)), true
	case stringLiteral:
		s, ok := node["stringLiteral"].(string)
		if !ok {
			raise("StringLiteral is missing stringLiteral")
		}
		return s, true
	case uriLiteral:
		s, ok := node["refTo"].(string)
		if !ok || s == "" {
			raise("UriLiteral is missing refTo")
		}
		return Ref{URI: s}, true
	}
	return nil, false
}

// formatNumber — ECMAScript-style number-to-string for the always-finite
// domain: integral values render without a decimal point (the RFC 8785 rule).
// ecmaScriptDoubleToken is ECMAScript's Number::toString of a finite, non-zero double: RFC 8785's number
// notation. FormatFloat gives the shortest round-tripping digits; only the notation is re-derived, plain while
// -6 < n <= 21.
func ecmaScriptDoubleToken(d float64) string {
	sign := ""
	if d < 0 {
		sign = "-"
		d = -d
	}
	mantissa, exponentText, _ := strings.Cut(strconv.FormatFloat(d, 'e', -1, 64), "e")
	exponent, err := strconv.Atoi(exponentText)
	if err != nil {
		panic(fmt.Sprintf("strconv.FormatFloat wrote exponent %q, not an integer", exponentText))
	}
	intPart, fracPart, _ := strings.Cut(mantissa, ".")
	combined := intPart + fracPart
	trimmed := strings.TrimLeft(combined, "0")
	lead := len(combined) - len(trimmed)
	digits := strings.TrimRight(trimmed, "0")
	n := len(intPart) - lead + exponent
	k := len(digits)
	var body string
	switch {
	case k <= n && n <= 21:
		body = digits + strings.Repeat("0", n-k)
	case 0 < n && n <= 21:
		body = digits[:n] + "." + digits[n:]
	case -6 < n && n <= 0:
		body = "0." + strings.Repeat("0", -n) + digits
	default:
		e := n - 1
		head := digits
		if k > 1 {
			head = digits[:1] + "." + digits[1:]
		}
		exponentSign := "+"
		if e < 0 {
			exponentSign = "-"
			e = -e
		}
		body = head + "e" + exponentSign + strconv.Itoa(e)
	}
	return sign + body
}

func formatNumber(n float64) string {
	switch {
	case n == 0:
		return "0"
	case math.IsNaN(n):
		return "NaN"
	case math.IsInf(n, 1):
		return "Infinity"
	case math.IsInf(n, -1):
		return "-Infinity"
	}
	return ecmaScriptDoubleToken(n)
}

func joinElement(v Value) string {
	switch e := v.(type) {
	case string:
		return e
	case float64:
		return formatNumber(e)
	case Ref:
		if i := strings.LastIndex(e.URI, "/"); i >= 0 {
			return e.URI[i+1:]
		}
		return e.URI
	}
	raise("Join cannot stringify a nested list")
	return ""
}

func isSet(v Value) bool {
	switch e := v.(type) {
	case string:
		return len(e) > 0
	case []Value:
		return len(e) > 0
	}
	return true
}

func listFold(typ string, items []Value, node Node) Value {
	switch typ {
	case tx + "/Count":
		return float64(len(items))
	case tx + "/Sum":
		total := 0.0
		for _, el := range items {
			total += requireNum(el, "Sum")
		}
		return total
	case tx + "/Min", tx + "/Max":
		name := "Min"
		if typ == tx+"/Max" {
			name = "Max"
		}
		if len(items) == 0 {
			raise("%s on an empty list is undefined; guard with IsSet", name)
		}
		best := requireNum(items[0], name)
		for _, el := range items[1:] {
			n := requireNum(el, name)
			if (name == "Min" && n < best) || (name == "Max" && n > best) {
				best = n
			}
		}
		return best
	case tx + "/Average":
		if len(items) == 0 {
			raise("Average on an empty list is undefined; guard with IsSet")
		}
		total := 0.0
		for _, el := range items {
			total += requireNum(el, "Average")
		}
		return total / float64(len(items))
	case tx + "/Median":
		if len(items) == 0 {
			raise("Median on an empty list is undefined; guard with IsSet")
		}
		nums := make([]float64, 0, len(items))
		for _, el := range items {
			nums = append(nums, requireNum(el, "Median"))
		}
		sort.Float64s(nums)
		middle := len(nums) / 2
		if len(nums)%2 == 1 {
			return nums[middle]
		}
		return (nums[middle-1] + nums[middle]) / 2
	case tx + "/Join":
		sep, _ := node["separator"].(string)
		parts := make([]string, 0, len(items))
		for _, el := range items {
			parts = append(parts, joinElement(el))
		}
		return strings.Join(parts, sep)
	case tx + "/Reverse":
		out := make([]Value, len(items))
		for i, el := range items {
			out[len(items)-1-i] = el
		}
		return out
	}
	raise("No list fold for %s", typ)
	return nil
}

func kindPredicate(typ string, v Value) (float64, bool) {
	switch typ {
	case tx + "/IsString":
		_, ok := v.(string)
		return boolNum(ok), true
	case tx + "/IsNumber":
		_, ok := v.(float64)
		return boolNum(ok), true
	case tx + "/IsReference":
		_, ok := v.(Ref)
		return boolNum(ok), true
	case tx + "/IsList":
		_, ok := v.([]Value)
		return boolNum(ok), true
	}
	return 0, false
}

// --- Matches: the pinned RE2-compatible XSD-regex subset --------------------

var flagPrefixRe = regexp.MustCompile(`^\(\?([ims]+)\)`)
var quantifierRe = regexp.MustCompile(`^\{\d+(,\d*)?\}`)

// hasRepeatedFlag reports whether a prefix flag set repeats a flag.
func hasRepeatedFlag(flags string) bool {
	seen := map[rune]bool{}
	for _, f := range flags {
		if seen[f] {
			return true
		}
		seen[f] = true
	}
	return false
}

var allowedEscapes = map[rune]bool{
	'd': true, 'D': true, 'w': true, 'W': true, 's': true, 'S': true,
	'b': true, 'B': true, 'n': true, 'r': true, 't': true, 'f': true, 'v': true,
	'.': true, '*': true, '+': true, '?': true, '(': true, ')': true,
	'[': true, ']': true, '{': true, '}': true, '|': true, '^': true,
	'$': true, '\\': true, '/': true,
}

// ValidateMatchesPattern validates a Matches pattern against the pinned subset
// — the intersection of RE2 and the host regex engines, chosen so every port
// compiles the same pattern to the same language. RE2 is both the restrictive
// common denominator and ReDoS-safe (no catastrophic backtracking), which is a
// REQUIREMENT for a predicate that may gate on adversarial input. An
// out-of-subset construct is an *Error (a LOUD error, the same discipline as
// Round/Modulo); nil means the pattern is in the subset. WIDENING the subset
// later (an error becoming a defined result) is additive within v2.
//
// COUNTING UNIT — pinned: . and quantifiers count Unicode CODE POINTS, in
// every port. An astral-plane character is ONE ., and .{3} matches exactly
// three code points — RE2's rune model, native to this port, and what
// SHACL/SPARQL string length means. The astral vectors gate this.
//
// Allowed: literals; .; anchors ^ $; alternation |; groups (...), (?:...); a
// WHOLE-PATTERN flag prefix over i/m/s ((?i) at position 0 only, each flag at
// most once); quantifiers * + ? {m} {m,} {m,n}; character classes with ranges
// and negation; escapes \d \D \w \W \s \S \b \B \n \r \t \f \v \xHH, escaped
// syntax punctuation (\. \* \+ \? \( \) \[ \] \{ \} \| \^ \$ \\ \/), and \-
// inside character classes.
//
// Rejected (divergent or unsafe across engines): lookahead/lookbehind, named
// groups, backreferences (\1…, \k), MID-pattern flag groups ((?i:…) — not
// portable to the JS and Python engines), a REPEATED flag in the prefix ((?ii)
// — the JS engine rejects it while the Go, Python and Rust engines accept it),
// \p{…}/\P{…} unicode property classes, POSIX classes ([[:alpha:]]), class
// intersection (&&), atomic groups, conditionals, comments, octal/\u/\x{…}
// escapes, escaped space (\ ), \- outside a class, and a bare unescaped { that
// is not a quantifier (literal braces must be escaped — engines disagree on the
// lenient reading, so the subset requires the explicit form).
//
// It applies exactly the rules Matches and the fold's tx.Matches apply: all
// three route through the same parser, so they cannot drift apart.
func ValidateMatchesPattern(pattern string) (err error) {
	defer func() {
		if r := recover(); r != nil {
			if e, ok := r.(*Error); ok {
				err = e
				return
			}
			panic(r)
		}
	}()
	validateMatchesPattern(pattern)
	return nil
}

// validateMatchesPattern — check a WHOLE pattern against the pinned subset,
// flag prefix included. Thin wrapper over parseMatchesPattern so the checker
// and the evaluator can never disagree about what is valid.
func validateMatchesPattern(pattern string) {
	parseMatchesPattern(pattern)
}

// parseMatchesPattern — THE definition of a valid Matches pattern: the single
// place that decides what the pinned subset accepts AND how a whole pattern
// decomposes into flag prefix and body. Every diagnostic quotes the WHOLE
// pattern the caller passed, never the flag-stripped body.
func parseMatchesPattern(pattern string) (flags, body string) {
	fail := func(what string) {
		raise("Matches pattern is outside the pinned regex subset (%s): %s", what, pattern)
	}
	// Whole-pattern flag prefix - position 0 only, over i/m/s, EACH AT MOST
	// ONCE. The repeat rule is the subset's, not the host engine's: the JS
	// engine rejects (?ii) at compile time while the Go, Python and Rust
	// engines accept it, so the subset decides rather than the host.
	body = pattern
	if m := flagPrefixRe.FindStringSubmatch(pattern); m != nil {
		flags = m[1]
		if hasRepeatedFlag(flags) {
			fail("repeated flag in prefix (?" + flags + ")")
		}
		body = pattern[len(m[0]):]
	}
	chars := []rune(body)
	inClass := false
	for i := 0; i < len(chars); i++ {
		c := chars[i]
		if c == '\\' {
			if i+1 >= len(chars) {
				fail("trailing backslash")
			}
			e := chars[i+1]
			if e == 'x' {
				if i+2 < len(chars) && chars[i+2] == '{' {
					fail(`\x{…} escape`)
				}
				if i+3 >= len(chars) || !isHex(chars[i+2]) || !isHex(chars[i+3]) {
					fail(`\x escape must be \xHH`)
				}
				i += 3
				continue
			}
			if e >= '0' && e <= '9' {
				fail(fmt.Sprintf(`backreference or octal escape \%c`, e))
			}
			if e == 'p' || e == 'P' {
				fail(fmt.Sprintf(`unicode property class \%c{…}`, e))
			}
			if e == 'k' {
				fail(`named backreference \k`)
			}
			if e == 'u' {
				fail(`\u escape`)
			}
			if e == '-' {
				if !inClass {
					fail(`\- outside a character class`)
				}
				i++
				continue
			}
			if (e == 'b' || e == 'B' || e == 'D' || e == 'W' || e == 'S') && inClass {
				fail(fmt.Sprintf(`\%c inside a character class`, e))
			}
			if !allowedEscapes[e] {
				fail(fmt.Sprintf(`escape \%c`, e))
			}
			i++
			continue
		}
		if inClass {
			if c == ']' {
				inClass = false
			} else if c == '&' && i+1 < len(chars) && chars[i+1] == '&' {
				fail("character-class intersection &&")
			} else if c == '[' && i+1 < len(chars) && chars[i+1] == ':' {
				fail("POSIX class [[:…:]]")
			}
			continue
		}
		if c == '[' {
			inClass = true
			continue
		}
		if c == '(' && i+1 < len(chars) && chars[i+1] == '?' {
			// Only (?: survives mid-pattern; the flag prefix splits off first.
			if i+2 >= len(chars) || chars[i+2] != ':' {
				fail("group construct (?")
			}
			i += 2
			continue
		}
		if c == '{' {
			// A bare `{` must start a valid quantifier — the SCANNER enforces
			// this uniformly (a literal brace is written \{).
			if !quantifierRe.MatchString(string(chars[i:])) {
				fail(`bare '{' that is not a quantifier (write \{)`)
			}
		}
	}
	if inClass {
		fail("unterminated character class")
	}
	return flags, body
}

// expandShorthandClasses — the pinned ASCII expansions (the dialect DEFINES
// the shorthands by these). \b/\B stay as-written: Go's RE2 \b is the ASCII
// word boundary natively. Load-bearing here too: Go's native \s lacks \x0B.
func expandShorthandClasses(body string) string {
	chars := []rune(body)
	var out strings.Builder
	inClass := false
	for i := 0; i < len(chars); i++ {
		c := chars[i]
		if c == '\\' {
			e := chars[i+1] // subset-validated: never a trailing backslash
			var expansion string
			if inClass {
				switch e {
				case 'd':
					expansion = "0-9"
				case 'w':
					expansion = "0-9A-Za-z_"
				case 's':
					expansion = ` \t\n\r\f\x0B`
				}
			} else {
				switch e {
				case 'd':
					expansion = "[0-9]"
				case 'D':
					expansion = "[^0-9]"
				case 'w':
					expansion = "[0-9A-Za-z_]"
				case 'W':
					expansion = "[^0-9A-Za-z_]"
				case 's':
					expansion = `[ \t\n\r\f\x0B]`
				case 'S':
					expansion = `[^ \t\n\r\f\x0B]`
				}
			}
			if expansion != "" {
				out.WriteString(expansion)
			} else {
				out.WriteRune(c)
				out.WriteRune(e)
			}
			i++
			continue
		}
		if !inClass && c == '[' {
			inClass = true
		} else if inClass && c == ']' {
			inClass = false
		}
		out.WriteRune(c)
	}
	return out.String()
}

// matchesPattern — fn:matches semantics: UNANCHORED. This engine is the RE2
// family: runes (code points) are the native counting unit.
func matchesPattern(input, pattern string) bool {
	test, err := CompileMatches(pattern)
	if err != nil {
		panic(err)
	}
	return test(input)
}

// CompileMatches compiles a Matches pattern once, for testing many inputs
// against it: the returned test gives exactly what Matches(input, pattern)
// gives. Compiling refuses exactly what Matches refuses, with the same *Error,
// so a pattern outside the pinned subset fails here, never later at a test.
// The test holds no state between calls, and is safe for concurrent use.
func CompileMatches(pattern string) (test func(input string) bool, err error) {
	defer func() {
		if r := recover(); r != nil {
			if e, ok := r.(*Error); ok {
				err = e
				return
			}
			panic(r)
		}
	}()
	flags, body := parseMatchesPattern(pattern)
	expanded := expandShorthandClasses(body)
	if flags != "" {
		expanded = "(?" + flags + ")" + expanded
	}
	re, compileErr := regexp.Compile(expanded)
	if compileErr != nil {
		raise("Matches pattern does not compile: %s", pattern)
	}
	return re.MatchString, nil
}

// Matches tests input against pattern exactly as tx.Matches evaluates it: the
// pinned RE2-compatible XSD-regex subset under fn:matches semantics —
// UNANCHORED, counting code points, with a whole-pattern flag prefix. A
// pattern outside the subset is an *Error, never a silent false.
//
// For a host engine that evaluates Matches over its own value domain: it
// calls this rather than re-implement the dialect, and pre-flights an authored
// pattern with ValidateMatchesPattern, which applies the same rules. A host
// testing one pattern many times compiles it once with CompileMatches.
func Matches(input, pattern string) (matched bool, err error) {
	defer func() {
		if r := recover(); r != nil {
			if e, ok := r.(*Error); ok {
				err = e
				return
			}
			panic(r)
		}
	}()
	return matchesPattern(input, pattern), nil
}

// --- StartsWith: a prefix test of one string by another (1.3.0)

// StartsWith reports whether input begins with prefix, code point by code
// point, with no case folding and no Unicode normalization, exactly as
// tx.StartsWith evaluates two strings. A string that isn't valid UTF-8 isn't
// well-formed Unicode, and gives false, since the ports' strings can't all
// hold one.
//
// For a host engine that evaluates StartsWith over its own value domain: it
// calls this rather than compare the strings itself.
func StartsWith(input, prefix string) bool {
	// On valid UTF-8 a byte prefix is a code-point prefix.
	return utf8.ValidString(input) && utf8.ValidString(prefix) && strings.HasPrefix(input, prefix)
}

// startsWithValue is StartsWith over the value domain: a predicate, so any
// operand but a string fails closed.
func startsWithValue(a, b Value) bool {
	as, aok := a.(string)
	bs, bok := b.(string)
	return aok && bok && StartsWith(as, bs)
}

// --- NameBasedUuid: the RFC 9562 version 5 UUID of a name under a namespace (1.2.0)

// UUIDFormat is a text form tx.UuidFormat names: canonical-uuid or hex-uuid.
type UUIDFormat int

const (
	// CanonicalUUID is the 8-4-4-4-12 form, 36 characters with hyphens. It is
	// UUIDFormat's zero value.
	CanonicalUUID UUIDFormat = iota
	// HexUUID is the same 32 hex digits, without hyphens.
	HexUUID
)

var uuidFormats = map[string]UUIDFormat{
	tx + "/canonical-uuid": CanonicalUUID,
	tx + "/hex-uuid":       HexUUID,
}

var canonicalUUIDText = regexp.MustCompile(`^[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}$`)

// NameBasedUUID returns the RFC 9562 version 5 UUID of name under namespace:
// SHA-1 over the namespace's 16 bytes and the name's UTF-8 bytes, with the
// version and variant bits set (section 5.5), as lower-case text in format.
// The namespace is a UUID in canonical text, in either case; anything else is
// an *Error, as is a name that isn't valid UTF-8, and a format other than
// CanonicalUUID or HexUUID.
//
// For a host engine that evaluates NameBasedUuid over its own value domain: it
// calls this rather than hash a name itself.
func NameBasedUUID(namespace, name string, format UUIDFormat) (uuid string, err error) {
	defer func() {
		if r := recover(); r != nil {
			if e, ok := r.(*Error); ok {
				err = e
				return
			}
			panic(r)
		}
	}()
	return nameBasedUUID(namespace, name, format), nil
}

func nameBasedUUID(namespace, name string, format UUIDFormat) string {
	if format != CanonicalUUID && format != HexUUID {
		raise("NameBasedUuid format must be CanonicalUUID or HexUUID, got UUIDFormat(%d)", int(format))
	}
	if !canonicalUUIDText.MatchString(namespace) {
		raise("NameBasedUuid requires uuidNamespace to be a UUID in canonical text, got %q", namespace)
	}
	if !utf8.ValidString(name) {
		raise("NameBasedUuid requires uuidName to be valid UTF-8, and it holds an ill-formed byte sequence")
	}
	namespaceBytes, err := hex.DecodeString(strings.ReplaceAll(namespace, "-", ""))
	if err != nil {
		raise("NameBasedUuid could not read uuidNamespace %q as hex: %v", namespace, err)
	}
	digest := sha1.Sum(append(namespaceBytes, name...))
	uuid := digest[:16]
	uuid[6] = uuid[6]&0x0f | 0x50
	uuid[8] = uuid[8]&0x3f | 0x80
	digits := hex.EncodeToString(uuid)
	if format == HexUUID {
		return digits
	}
	return digits[:8] + "-" + digits[8:12] + "-" + digits[12:16] + "-" + digits[16:20] + "-" + digits[20:]
}

// uuidFormatOf is the form a NameBasedUuid node's uuidFormat names: canonical
// where it's absent.
func uuidFormatOf(node Node) UUIDFormat {
	named, present := node["uuidFormat"]
	if !present {
		return CanonicalUUID
	}
	s, isString := named.(string)
	format, known := uuidFormats[s]
	if !isString || !known {
		raise("NameBasedUuid uuidFormat must be %s/canonical-uuid or %s/hex-uuid, got %#v", tx, tx, named)
	}
	return format
}

func foldNameBasedUUID(node Node, namespace, name Value) string {
	ns, ok := namespace.(string)
	if !ok {
		raise("NameBasedUuid requires a string uuidNamespace, got %s", kindOf(namespace))
	}
	n, ok := name.(string)
	if !ok {
		raise("NameBasedUuid requires a string uuidName, got %s", kindOf(name))
	}
	return nameBasedUUID(ns, n, uuidFormatOf(node))
}

func isHex(c rune) bool {
	return (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F')
}

// --- EpochMilliseconds and EpochDays: a date-time or a date read as a whole
// count since 1970-01-01, so the numeric comparisons order it (1.4.0)

// XSD 1.1 Part 2's own expressions for the lexical forms (3.3.7, 3.3.9), with
// the fields captured. Without the m flag, RE2's ^ and $ match only at the
// text's ends, so each matches the whole string.
var (
	xsdDateTime = regexp.MustCompile(`^(-?)([1-9][0-9]{3,}|0[0-9]{3})-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])T(?:([01][0-9]|2[0-3]):([0-5][0-9]):([0-5][0-9])(?:\.([0-9]+))?|24:00:00(?:\.0+)?)(Z|[+-](?:(?:0[0-9]|1[0-3]):[0-5][0-9]|14:00))?$`)
	xsdDate     = regexp.MustCompile(`^(-?)([1-9][0-9]{3,}|0[0-9]{3})-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])(Z|[+-](?:(?:0[0-9]|1[0-3]):[0-5][0-9]|14:00))?$`)
)

const (
	// maxExactCount is the largest count every port's number holds exactly,
	// with every whole value below it.
	maxExactCount = 1<<53 - 1
	// A year of more digits names a count past maxExactCount, so it's refused
	// before any arithmetic, which keeps every port's 64-bit day count from
	// overflowing.
	maxYearDigits      = 15
	millisecondsPerDay = 86_400_000
	// maxExactDays is the most days from 1970 whose milliseconds can still be
	// within maxExactCount, whatever the time of day and zone. Past it the
	// count is out of range, and multiplying it by millisecondsPerDay would
	// overflow 64 bits for a year of 10 to 15 digits.
	maxExactDays = maxExactCount/millisecondsPerDay + 1
)

// EpochMilliseconds returns the instant an xsd:dateTime names, as the whole
// milliseconds since 1970-01-01T00:00:00Z, exactly as tx.EpochMilliseconds
// evaluates one. It must carry a time zone; a fraction of a second finer than
// a millisecond is floored; 24:00:00 is the next day's first instant. Anything
// outside the lexical form, a day its month lacks, or a count past 2^53 - 1 is
// an *Error.
//
// For a host engine that evaluates EpochMilliseconds over its own value
// domain: it calls this rather than parse a date-time itself.
func EpochMilliseconds(text string) (count float64, err error) {
	defer func() {
		if r := recover(); r != nil {
			if e, ok := r.(*Error); ok {
				err = e
				return
			}
			panic(r)
		}
	}()
	return epochMilliseconds(text), nil
}

// EpochDays returns the calendar day an xsd:date names, as the whole days
// since 1970-01-01, exactly as tx.EpochDays evaluates one. A time zone it
// carries is read and ignored. Anything outside the lexical form, a day its
// month lacks, or a count past 2^53 - 1 is an *Error.
//
// For a host engine that evaluates EpochDays over its own value domain: it
// calls this rather than parse a date itself.
func EpochDays(text string) (count float64, err error) {
	defer func() {
		if r := recover(); r != nil {
			if e, ok := r.(*Error); ok {
				err = e
				return
			}
			panic(r)
		}
	}()
	return epochDays(text), nil
}

func epochMilliseconds(text string) float64 {
	const op = "EpochMilliseconds"
	m := xsdDateTime.FindStringSubmatch(text)
	if m == nil {
		raise("%s requires an xsd:dateTime in its lexical form, got %q", op, text)
	}
	// An optional group that took part in the match is never empty, so "" is one that didn't.
	sign, yearDigits, month, day, hour, minute, second, fraction, zone := m[1], m[2], m[3], m[4], m[5], m[6], m[7], m[8], m[9]
	if zone == "" {
		raise("%s requires an xsd:dateTime with a time zone, since the instant of one without is indeterminate, got %q", op, text)
	}
	days := civilDays(op, text, sign, yearDigits, month, day)
	if days > maxExactDays || days < -maxExactDays {
		raiseCountOutOfRange(op, text)
	}
	secondOfDay := int64(86_400)
	if hour != "" {
		secondOfDay = asciiInt(hour)*3_600 + asciiInt(minute)*60 + asciiInt(second)
	}
	millisecond := int64(0)
	if fraction != "" {
		// Its first three digits, right-padded with zeros.
		millisecond = asciiInt((fraction + "00")[:3])
	}
	count := days*millisecondsPerDay + secondOfDay*1_000 + millisecond - zoneMinutes(zone)*60_000
	return exactCount(op, text, count)
}

func epochDays(text string) float64 {
	const op = "EpochDays"
	m := xsdDate.FindStringSubmatch(text)
	if m == nil {
		raise("%s requires an xsd:date in its lexical form, got %q", op, text)
	}
	return exactCount(op, text, civilDays(op, text, m[1], m[2], m[3], m[4]))
}

// civilDays is the days since 1970-01-01 of a proleptic Gregorian date, year 0
// being 1 BCE, once its day is one its month has.
func civilDays(op, text, sign, yearDigits, month, day string) int64 {
	if len(yearDigits) > maxYearDigits {
		raiseCountOutOfRange(op, text)
	}
	year := asciiInt(yearDigits)
	if sign == "-" {
		year = -year
	}
	m := asciiInt(month)
	d := asciiInt(day)
	if d > daysInMonth(year, m) {
		raise("%s requires a day its month has, got %q", op, text)
	}
	// Howard Hinnant's days_from_civil: a year counted from March, in 400-year
	// eras of 146097 days. Go's / truncates toward zero, so a negative year's
	// era takes 399 off first, which floors it.
	y := year
	if m <= 2 {
		y--
	}
	era := y / 400
	if y < 0 {
		era = (y - 399) / 400
	}
	yearOfEra := y - era*400
	dayOfYear := (153*((m+9)%12)+2)/5 + d - 1
	dayOfEra := yearOfEra*365 + yearOfEra/4 - yearOfEra/100 + dayOfYear
	return era*146_097 + dayOfEra - 719_468
}

func daysInMonth(year, month int64) int64 {
	switch month {
	case 2:
		if year%4 == 0 && (year%100 != 0 || year%400 == 0) {
			return 29
		}
		return 28
	case 4, 6, 9, 11:
		return 30
	}
	return 31
}

// zoneMinutes is a time zone's offset from UTC in minutes: the local time is
// UTC plus it.
func zoneMinutes(zone string) int64 {
	if zone == "Z" {
		return 0
	}
	minutes := asciiInt(zone[1:3])*60 + asciiInt(zone[4:6])
	if zone[0] == '-' {
		return -minutes
	}
	return minutes
}

// asciiInt reads digits a lexical form above has already matched as ASCII
// digits, at most 15 of them.
func asciiInt(digits string) int64 {
	n, err := strconv.ParseInt(digits, 10, 64)
	if err != nil {
		raise("could not read %q as a whole number: %v", digits, err)
	}
	return n
}

func exactCount(op, text string, count int64) float64 {
	if count > maxExactCount || count < -maxExactCount {
		raiseCountOutOfRange(op, text)
	}
	return float64(count)
}

func raiseCountOutOfRange(op, text string) {
	raise("%s counts %q past 2^53 - 1 from 1970, beyond which a number no longer holds every whole value", op, text)
}

func foldEpochCount(typ string, source Value) float64 {
	op := "EpochDays"
	if typ == opEpochMilliseconds {
		op = "EpochMilliseconds"
	}
	text, ok := source.(string)
	if !ok {
		raise("%s requires a string temporalSource, got %s", op, kindOf(source))
	}
	if typ == opEpochMilliseconds {
		return epochMilliseconds(text)
	}
	return epochDays(text)
}

// --- UriPublisher, UriPackage and UriName: a reference's three segments
// (1.5.0). UriVersion is left to a host engine: a kernel ref is versionless,
// so it could only ever answer the empty string, and an expression using it
// would look checked and pass every value.

// uriSegmentRead is the segment of a ref each operator reads: the operator's
// name and the segment's index.
var uriSegmentRead = map[string]struct {
	op    string
	index int
}{
	opURIPublisher: {"UriPublisher", 0},
	opURIPackage:   {"UriPackage", 1},
	opURIName:      {"UriName", 2},
}

// uriSegmentOperand is the operand each reads its source from, as
// transformations names it.
var uriSegmentOperand = map[string]string{
	opURIPublisher: "uriPublisherOf",
	opURIPackage:   "uriPackageOf",
	opURIName:      "uriNameOf",
}

// URISegments returns a reference's publisher, package and local name,
// exactly as tx.UriPublisher, tx.UriPackage and tx.UriName read a ref: its
// canonical versionless URI split at its two /. A URI that isn't
// publisher/package/name, with three non-empty segments and no version on its
// package, is an *Error.
//
// For a host engine that evaluates the three over its own value domain: it
// calls this rather than split a URI itself.
func URISegments(uri string) (publisher, pkg, name string, err error) {
	defer func() {
		if r := recover(); r != nil {
			if e, ok := r.(*Error); ok {
				err = e
				return
			}
			panic(r)
		}
	}()
	segments := segmentsOf("URISegments", uri)
	return segments[0], segments[1], segments[2], nil
}

func segmentsOf(op, uri string) [3]string {
	segments := strings.Split(uri, "/")
	if len(segments) != 3 || segments[0] == "" || segments[1] == "" || segments[2] == "" || strings.Contains(segments[1], "@") {
		raise("%s requires a reference of the form publisher/package/name, with no version, got %q", op, uri)
	}
	return [3]string{segments[0], segments[1], segments[2]}
}

func foldURISegment(typ string, source Value) Value {
	read := uriSegmentRead[typ]
	ref, ok := source.(Ref)
	if !ok {
		return []Value{}
	}
	return segmentsOf(read.op, ref.URI)[read.index]
}

// --- Concat (1.6.0), for a host engine: the kernel leaves Concat to the
// host, whose binding evaluates each part and hands the values here.

// ConcatPart is one part of a Concat, as a host evaluated it: the part's node
// type, and its value.
type ConcatPart struct {
	Type  string
	Value Value
}

// Concat returns a Concat's parts' values, in order, as one list. A list part
// adds its elements, one level, and any other value adds itself. A URI
// segment of a source that isn't a ref has no value, and a part with no value
// is an *Error; every other empty list adds nothing, as a When with no
// elseBuild does by design.
func Concat(parts []ConcatPart) (list []Value, err error) {
	out := []Value{}
	for i, part := range parts {
		values, isList := part.Value.([]Value)
		if _, segment := uriSegmentRead[part.Type]; segment && isList && len(values) == 0 {
			return nil, &Error{Msg: fmt.Sprintf("Concat: part %d (%s) has no value: its source isn't a reference. "+
				"A part that may be absent must say so: wrap it in a When, or give it a Fallback.", i, part.Type)}
		}
		if isList {
			out = append(out, values...)
		} else {
			out = append(out, part.Value)
		}
	}
	return out, nil
}

// --- Normalize (1.9.0), for a host engine: the kernel leaves Normalize to the
// host, whose binding evaluates its source and hands the text here.

// NormalizeKind is one of the four kinds tx.NormalizeKind names, by its local
// name, so a host converts the name it read with NormalizeKind(name).
type NormalizeKind string

const (
	// TrimEnd strips trailing code points with Unicode's White_Space property.
	TrimEnd NormalizeKind = "trim-end"
	// ToUpper is Unicode's full default uppercase mapping, with no locale.
	ToUpper NormalizeKind = "to-upper"
	// ToLower is Unicode's full default lowercase mapping, with no locale and
	// with Final_Sigma.
	ToLower NormalizeKind = "to-lower"
	// FirstChar is the first code point, or the empty text.
	FirstChar NormalizeKind = "first-char"
)

// Normalize returns Normalize's value for text, as every port gives it:
//   - TrimEnd strips trailing code points with Unicode's White_Space property;
//   - ToUpper and ToLower are Unicode's full default case mappings, with no
//     locale, ToLower with Final_Sigma, so ß uppercases to SS and a word-final
//     Σ lowercases to ς;
//   - FirstChar is the first code point, or the empty text.
//
// Text that isn't valid UTF-8 isn't well-formed Unicode and is an *Error, as
// is a kind that isn't one of the four. For a host engine that evaluates
// Normalize over its own value domain: it calls this rather than a language's
// own string functions, which each read a character, a case and whitespace
// their own way. Go's strings.ToUpper and strings.ToLower are among them: they
// map one code point to one, so ß stays ß and Σ is always σ.
func Normalize(text string, kind NormalizeKind) (string, error) {
	switch kind {
	case TrimEnd, ToUpper, ToLower, FirstChar:
	default:
		return "", &Error{Msg: fmt.Sprintf("Normalize: unknown kind %q, which is one of trim-end, to-upper, to-lower or first-char", string(kind))}
	}
	if !utf8.ValidString(text) {
		return "", &Error{Msg: "Normalize requires well-formed Unicode text, and it isn't valid UTF-8"}
	}
	switch kind {
	case TrimEnd:
		return strings.TrimRightFunc(text, isWhiteSpace), nil
	case ToUpper:
		return toUpperFull(text), nil
	case ToLower:
		return toLowerFull(text), nil
	default:
		_, size := utf8.DecodeRuneInString(text)
		return text[:size], nil
	}
}

// isWhiteSpace is Unicode's White_Space property, pinned as the other ports pin
// it rather than read from unicode.White_Space, which moves with Go's Unicode
// version.
func isWhiteSpace(r rune) bool {
	switch r {
	case 0x09, 0x0A, 0x0B, 0x0C, 0x0D, 0x20, 0x85, 0xA0, 0x1680,
		0x2000, 0x2001, 0x2002, 0x2003, 0x2004, 0x2005, 0x2006, 0x2007, 0x2008, 0x2009, 0x200A,
		0x2028, 0x2029, 0x202F, 0x205F, 0x3000:
		return true
	}
	return false
}

func toUpperFull(text string) string {
	var b strings.Builder
	for _, r := range text {
		if special, ok := specialUpper[r]; ok {
			b.WriteString(special)
		} else {
			b.WriteRune(unicode.ToUpper(r))
		}
	}
	return b.String()
}

const (
	capitalSigma = '\u03A3'
	finalSigma   = '\u03C2'
)

func toLowerFull(text string) string {
	runes := []rune(text)
	var b strings.Builder
	for i, r := range runes {
		switch special, ok := specialLower[r]; {
		case r == capitalSigma && isFinalSigma(runes, i):
			b.WriteRune(finalSigma)
		case ok:
			b.WriteString(special)
		default:
			b.WriteRune(unicode.ToLower(r))
		}
	}
	return b.String()
}

// isFinalSigma is the Final_Sigma condition (Unicode Standard section 3.13,
// Table 3-17): a Cased code point before runes[i] and none after it, skipping
// Case_Ignorable ones each way. A code point that is both is skipped, as ICU,
// CPython and Rust skip it.
func isFinalSigma(runes []rune, i int) bool {
	return casedPastIgnorables(runes, i-1, -1) && !casedPastIgnorables(runes, i+1, 1)
}

func casedPastIgnorables(runes []rune, from, step int) bool {
	for j := from; j >= 0 && j < len(runes); j += step {
		if !isCaseIgnorable(runes[j]) {
			return isCased(runes[j])
		}
	}
	return false
}

// isCased is DerivedCoreProperties' Cased: Lowercase, Uppercase or Lt.
func isCased(r rune) bool {
	return unicode.In(r, unicode.Lower, unicode.Other_Lowercase, unicode.Upper, unicode.Other_Uppercase, unicode.Lt)
}

// isCaseIgnorable is DerivedCoreProperties' Case_Ignorable: Mn, Me, Cf, Lm or
// Sk, or Word_Break MidLetter, MidNumLet or Single_Quote.
func isCaseIgnorable(r rune) bool {
	switch r {
	case 0x0027, 0x002E, 0x003A, 0x00B7, 0x0387, 0x055F, 0x05F4, 0x2018, 0x2019, 0x2024, 0x2027,
		0xFE13, 0xFE52, 0xFE55, 0xFF07, 0xFF0E, 0xFF1A:
		return true
	}
	return unicode.In(r, unicode.Mn, unicode.Me, unicode.Cf, unicode.Lm, unicode.Sk)
}

// specialUpper and specialLower are SpecialCasing.txt's unconditional entries
// whose mapping is more than one code point; every other entry there is the
// simple mapping unicode.ToUpper and unicode.ToLower already give. The file's
// data is the same from Unicode 15.0.0, Go 1.24's, to 17.0.0.
var specialUpper = map[rune]string{
	0x00DF: "SS",
	0xFB00: "FF",
	0xFB01: "FI",
	0xFB02: "FL",
	0xFB03: "FFI",
	0xFB04: "FFL",
	0xFB05: "ST",
	0xFB06: "ST",
	0x0587: "\u0535\u0552",
	0xFB13: "\u0544\u0546",
	0xFB14: "\u0544\u0535",
	0xFB15: "\u0544\u053B",
	0xFB16: "\u054E\u0546",
	0xFB17: "\u0544\u053D",
	0x0149: "\u02BCN",
	0x0390: "\u0399\u0308\u0301",
	0x03B0: "\u03A5\u0308\u0301",
	0x01F0: "J\u030C",
	0x1E96: "H\u0331",
	0x1E97: "T\u0308",
	0x1E98: "W\u030A",
	0x1E99: "Y\u030A",
	0x1E9A: "A\u02BE",
	0x1F50: "\u03A5\u0313",
	0x1F52: "\u03A5\u0313\u0300",
	0x1F54: "\u03A5\u0313\u0301",
	0x1F56: "\u03A5\u0313\u0342",
	0x1FB6: "\u0391\u0342",
	0x1FC6: "\u0397\u0342",
	0x1FD2: "\u0399\u0308\u0300",
	0x1FD3: "\u0399\u0308\u0301",
	0x1FD6: "\u0399\u0342",
	0x1FD7: "\u0399\u0308\u0342",
	0x1FE2: "\u03A5\u0308\u0300",
	0x1FE3: "\u03A5\u0308\u0301",
	0x1FE4: "\u03A1\u0313",
	0x1FE6: "\u03A5\u0342",
	0x1FE7: "\u03A5\u0308\u0342",
	0x1FF6: "\u03A9\u0342",
	0x1F80: "\u1F08\u0399",
	0x1F81: "\u1F09\u0399",
	0x1F82: "\u1F0A\u0399",
	0x1F83: "\u1F0B\u0399",
	0x1F84: "\u1F0C\u0399",
	0x1F85: "\u1F0D\u0399",
	0x1F86: "\u1F0E\u0399",
	0x1F87: "\u1F0F\u0399",
	0x1F88: "\u1F08\u0399",
	0x1F89: "\u1F09\u0399",
	0x1F8A: "\u1F0A\u0399",
	0x1F8B: "\u1F0B\u0399",
	0x1F8C: "\u1F0C\u0399",
	0x1F8D: "\u1F0D\u0399",
	0x1F8E: "\u1F0E\u0399",
	0x1F8F: "\u1F0F\u0399",
	0x1F90: "\u1F28\u0399",
	0x1F91: "\u1F29\u0399",
	0x1F92: "\u1F2A\u0399",
	0x1F93: "\u1F2B\u0399",
	0x1F94: "\u1F2C\u0399",
	0x1F95: "\u1F2D\u0399",
	0x1F96: "\u1F2E\u0399",
	0x1F97: "\u1F2F\u0399",
	0x1F98: "\u1F28\u0399",
	0x1F99: "\u1F29\u0399",
	0x1F9A: "\u1F2A\u0399",
	0x1F9B: "\u1F2B\u0399",
	0x1F9C: "\u1F2C\u0399",
	0x1F9D: "\u1F2D\u0399",
	0x1F9E: "\u1F2E\u0399",
	0x1F9F: "\u1F2F\u0399",
	0x1FA0: "\u1F68\u0399",
	0x1FA1: "\u1F69\u0399",
	0x1FA2: "\u1F6A\u0399",
	0x1FA3: "\u1F6B\u0399",
	0x1FA4: "\u1F6C\u0399",
	0x1FA5: "\u1F6D\u0399",
	0x1FA6: "\u1F6E\u0399",
	0x1FA7: "\u1F6F\u0399",
	0x1FA8: "\u1F68\u0399",
	0x1FA9: "\u1F69\u0399",
	0x1FAA: "\u1F6A\u0399",
	0x1FAB: "\u1F6B\u0399",
	0x1FAC: "\u1F6C\u0399",
	0x1FAD: "\u1F6D\u0399",
	0x1FAE: "\u1F6E\u0399",
	0x1FAF: "\u1F6F\u0399",
	0x1FB3: "\u0391\u0399",
	0x1FBC: "\u0391\u0399",
	0x1FC3: "\u0397\u0399",
	0x1FCC: "\u0397\u0399",
	0x1FF3: "\u03A9\u0399",
	0x1FFC: "\u03A9\u0399",
	0x1FB2: "\u1FBA\u0399",
	0x1FB4: "\u0386\u0399",
	0x1FC2: "\u1FCA\u0399",
	0x1FC4: "\u0389\u0399",
	0x1FF2: "\u1FFA\u0399",
	0x1FF4: "\u038F\u0399",
	0x1FB7: "\u0391\u0342\u0399",
	0x1FC7: "\u0397\u0342\u0399",
	0x1FF7: "\u03A9\u0342\u0399",
}
var specialLower = map[rune]string{
	0x0130: "i\u0307",
}

// --- ordered comparisons (unchanged from v1) --------------------------------

func operand(node Node, key string) Node {
	v, ok := node[key].(map[string]interface{})
	if !ok {
		raise("%s is missing operand '%s'", node.Type(), key)
	}
	return Node(v)
}

func identityOf(node Node, ctx interface{}, opts *Options) string {
	if node.Type() == uriLiteral {
		s, ok := node["refTo"].(string)
		if !ok || s == "" {
			raise("UriLiteral is missing refTo")
		}
		return s
	}
	if opts == nil || opts.ResolveRef == nil {
		raise("No resolveRef supplied for identity leaf '%s'", node.Type())
	}
	return opts.ResolveRef(node, ctx)
}

func foldOrdered(node Node, ctx interface{}, opts *Options) (value float64, left, right string) {
	typ := node.Type()
	via, ok := node["viaProperty"].(string)
	if !ok || via == "" {
		raise("%s is missing viaProperty", typ)
	}
	left = identityOf(operand(node, "compareLeft"), ctx, opts)
	right = identityOf(operand(node, "compareRight"), ctx, opts)
	var closure map[string][]string
	if opts != nil && opts.Closures != nil {
		closure = opts.Closures[via]
	}
	if closure == nil {
		raise("No closure supplied for ordering property '%s'", via)
	}
	if left == right {
		return boolNum(typ == opIsAtLeast), left, right
	}
	for _, m := range closure[left] {
		if m == right {
			return 1, left, right
		}
	}
	return 0, left, right
}

// --- the kernel's node classes ----------------------------------------------

// kernelByName is every node class the fold answers by name rather than
// through a dispatch table: the by-name operators and the literals.
var kernelByName = map[string]bool{
	opNot: true, opIsAtLeast: true, opDominates: true, opContains: true,
	opIsSet: true, opListItemAt: true, opMatches: true, opNameBasedUUID: true,
	opEpochMilliseconds: true, opEpochDays: true,
	opURIPublisher: true, opURIPackage: true, opURIName: true,
	integerLiteral: true, decimalLiteral: true, booleanLiteral: true,
	stringLiteral: true, uriLiteral: true,
}

// Evaluates reports whether the kernel folds a node of class typeURI (a
// canonical versionless URI) itself — an operator or a literal. False for
// everything Evaluate hands to the caller's Resolve: a binding (tx.VarRef; the
// kernel binds only its own iterators' loop variables), a graph read
// (tx.PropertyRead), a domain leaf, and any expression class only a host
// engine implements.
//
// A host that compiles authored expressions checks a tree against this —
// every node either Evaluates, or is a leaf the host resolves — instead of
// probing Evaluate class by class. Pinned across ports by
// expression-surface-vectors.json.
func Evaluates(typeURI string) bool {
	// The fold's own dispatch decides: the same lookups evalNode consults,
	// then the classes it answers by name.
	if _, ok := operatorArity(typeURI); ok {
		return true
	}
	if isListFold(typeURI) {
		return true
	}
	if _, ok := iteratorBody(typeURI); ok {
		return true
	}
	if _, ok := kindPredicate(typeURI, nil); ok {
		return true
	}
	return kernelByName[typeURI]
}

// --- the fold ---------------------------------------------------------------

type frame struct {
	name  string
	value Value
}

func boundValue(frames []frame, name string) (Value, bool) {
	for i := len(frames) - 1; i >= 0; i-- {
		if frames[i].name == name {
			return frames[i].value, true
		}
	}
	return nil, false
}

func sourceList(node Node, ctx interface{}, resolve Resolve, opts *Options, frames []frame) []Value {
	v := evalNode(operand(node, "source"), ctx, resolve, opts, frames)
	if l, ok := v.([]Value); ok {
		return l
	}
	return []Value{v}
}

func evalNode(node Node, ctx interface{}, resolve Resolve, opts *Options, frames []frame) Value {
	typ := node.Type()
	if typ == "" {
		raise("Expression node has no 'type'")
	}

	if ar, ok := operatorArity(typ); ok {
		switch ar.kind {
		case "unary":
			x := evalNode(operand(node, ar.a), ctx, resolve, opts, frames)
			return unaryPrim(typ, requireNum(x, typ))
		case "binary":
			a := evalNode(operand(node, ar.a), ctx, resolve, opts, frames)
			b := evalNode(operand(node, ar.b), ctx, resolve, opts, frames)
			if typ == tx+"/Equals" {
				return boolNum(valuesEqual(a, b))
			}
			if typ == opStartsWith {
				return boolNum(startsWithValue(a, b))
			}
			if _, isOrder := binaryOrder(typ, 0, 0); isOrder {
				// Predicate: non-numeric operands fail CLOSED.
				an, aok := a.(float64)
				bn, bok := b.(float64)
				if !aok || !bok {
					return float64(0)
				}
				v, _ := binaryOrder(typ, an, bn)
				return v
			}
			return binaryArith(typ, requireNum(a, typ), requireNum(b, typ))
		case "nary":
			items, ok := node[ar.a].([]interface{})
			if !ok {
				raise("%s expects an '%s' list", typ, ar.a)
			}
			isAnd := typ == tx+"/And"
			for _, item := range items {
				sub, ok := item.(map[string]interface{})
				if !ok {
					raise("%s operand is not a node", typ)
				}
				v := truthy(requireNum(evalNode(Node(sub), ctx, resolve, opts, frames), typ))
				if isAnd && !v {
					return float64(0)
				}
				if !isAnd && v {
					return float64(1)
				}
			}
			return boolNum(isAnd)
		case "ternary":
			v := requireNum(evalNode(operand(node, ar.a), ctx, resolve, opts, frames), typ)
			lo := requireNum(evalNode(operand(node, ar.b), ctx, resolve, opts, frames), typ)
			hi := requireNum(evalNode(operand(node, ar.c), ctx, resolve, opts, frames), typ)
			return math.Min(math.Max(v, lo), hi)
		}
	}

	if typ == opNot {
		x := evalNode(operand(node, "operand"), ctx, resolve, opts, frames)
		return boolNum(!truthy(requireNum(x, typ)))
	}

	if typ == opIsAtLeast || typ == opDominates {
		v, _, _ := foldOrdered(node, ctx, opts)
		return v
	}

	if isListFold(typ) {
		return listFold(typ, sourceList(node, ctx, resolve, opts, frames), node)
	}

	if bodyKey, ok := iteratorBody(typ); ok {
		loopVar, ok := node["loopVar"].(string)
		if !ok || loopVar == "" {
			raise("%s is missing loopVar", typ)
		}
		items := sourceList(node, ctx, resolve, opts, frames)
		body := operand(node, bodyKey)
		out := make([]Value, 0, len(items))
		for _, el := range items {
			inner := append(frames, frame{name: loopVar, value: el})
			v := evalNode(body, ctx, resolve, opts, inner)
			switch typ {
			case tx + "/Filter":
				if truthy(requireNum(v, "Filter predicate")) {
					out = append(out, el)
				}
			case tx + "/ForEach":
				// Flatten one level; an empty list contributes nothing.
				if l, ok := v.([]Value); ok {
					out = append(out, l...)
				} else {
					out = append(out, v)
				}
			default:
				out = append(out, v)
			}
		}
		return out
	}

	if typ == opContains {
		hay := evalNode(operand(node, "haystack"), ctx, resolve, opts, frames)
		needle := evalNode(operand(node, "needle"), ctx, resolve, opts, frames)
		items, ok := hay.([]Value)
		if !ok {
			items = []Value{hay}
		}
		for _, el := range items {
			if valuesEqual(el, needle) {
				return float64(1)
			}
		}
		return float64(0)
	}

	if typ == opIsSet {
		return boolNum(isSet(evalNode(operand(node, "checkExpr"), ctx, resolve, opts, frames)))
	}

	if typ == opListItemAt {
		items := sourceList(node, ctx, resolve, opts, frames)
		idx := evalNode(operand(node, "itemIndex"), ctx, resolve, opts, frames)
		n, ok := idx.(float64)
		if !ok || n != math.Trunc(n) || n < 0 || math.IsInf(n, 0) {
			raise("ListItemAt itemIndex must be a non-negative integer")
		}
		// Past the end is ABSENCE (the empty list); guard with IsSet. Compared as a float, since the index may not fit an int.
		if n < float64(len(items)) {
			return items[int(n)]
		}
		return []Value{}
	}

	if typ == opMatches {
		src := evalNode(operand(node, "matchSource"), ctx, resolve, opts, frames)
		s, ok := src.(string)
		if !ok {
			raise("Matches requires a string matchSource, got %s", kindOf(src))
		}
		pattern, ok := node["pattern"].(string)
		if !ok {
			raise("Matches is missing pattern")
		}
		return boolNum(matchesPattern(s, pattern))
	}

	if typ == opNameBasedUUID {
		namespace := evalNode(operand(node, "uuidNamespace"), ctx, resolve, opts, frames)
		name := evalNode(operand(node, "uuidName"), ctx, resolve, opts, frames)
		return foldNameBasedUUID(node, namespace, name)
	}

	if typ == opEpochMilliseconds || typ == opEpochDays {
		return foldEpochCount(typ, evalNode(operand(node, "temporalSource"), ctx, resolve, opts, frames))
	}

	if operandKey, ok := uriSegmentOperand[typ]; ok {
		return foldURISegment(typ, evalNode(operand(node, operandKey), ctx, resolve, opts, frames))
	}

	if v, ok := kindPredicate(typ, nil); ok {
		_ = v
		x := evalNode(operand(node, "kindCheck"), ctx, resolve, opts, frames)
		out, _ := kindPredicate(typ, x)
		return out
	}

	if lit, ok := literalValue(node); ok {
		return lit
	}

	// A VarRef naming a lexically-enclosing loopVar is the kernel's own bound
	// variable — the ONLY leaf the kernel answers. Everything else is the
	// caller's; recursion from inside resolve re-enters WITHOUT frames.
	if typ == tx+"/VarRef" {
		if name, ok := node["varName"].(string); ok {
			if v, ok := boundValue(frames, name); ok {
				return v
			}
		}
	}

	return resolve(node, ctx, func(n Node, c interface{}) Value {
		return evalNode(n, c, resolve, opts, frames)
	})
}

// Evaluate evaluates an expression tree to a value.
func Evaluate(node Node, ctx interface{}, resolve Resolve) (result Value, err error) {
	return EvaluateWithOptions(node, ctx, resolve, nil)
}

// EvaluateWithOptions evaluates with ordered-comparison context.
func EvaluateWithOptions(node Node, ctx interface{}, resolve Resolve, opts *Options) (result Value, err error) {
	defer func() {
		if r := recover(); r != nil {
			if e, ok := r.(*Error); ok {
				err = e
				return
			}
			panic(r)
		}
	}()
	return evalNode(node, ctx, resolve, opts, nil), nil
}

// --- explain ----------------------------------------------------------------

// TraceNode is one node of an evaluation trace — the verdict tree Explain
// returns. Short-circuited operands are absent from Children; an iterating
// operator's children are its source trace followed by one body trace per
// visited element. A runtime return shape, not an ontology class.
type TraceNode struct {
	Type     string
	Value    Value
	Children []*TraceNode
	LeftRef  string
	RightRef string
	HasRefs  bool
}

func leafTrace(typ string, v Value) *TraceNode {
	return &TraceNode{Type: typ, Value: v}
}

func explainPanic(node Node, ctx interface{}, resolve Resolve, opts *Options, frames []frame) *TraceNode {
	typ := node.Type()
	if typ == "" {
		raise("Expression node has no 'type'")
	}

	if ar, ok := operatorArity(typ); ok {
		switch ar.kind {
		case "unary":
			x := explainPanic(operand(node, ar.a), ctx, resolve, opts, frames)
			return &TraceNode{Type: typ, Value: unaryPrim(typ, requireNum(x.Value, typ)), Children: []*TraceNode{x}}
		case "binary":
			a := explainPanic(operand(node, ar.a), ctx, resolve, opts, frames)
			b := explainPanic(operand(node, ar.b), ctx, resolve, opts, frames)
			var value Value
			if typ == tx+"/Equals" {
				value = boolNum(valuesEqual(a.Value, b.Value))
			} else if typ == opStartsWith {
				value = boolNum(startsWithValue(a.Value, b.Value))
			} else if _, isOrder := binaryOrder(typ, 0, 0); isOrder {
				an, aok := a.Value.(float64)
				bn, bok := b.Value.(float64)
				if !aok || !bok {
					value = float64(0)
				} else {
					value, _ = binaryOrder(typ, an, bn)
				}
			} else {
				value = binaryArith(typ, requireNum(a.Value, typ), requireNum(b.Value, typ))
			}
			return &TraceNode{Type: typ, Value: value, Children: []*TraceNode{a, b}}
		case "nary":
			items, ok := node[ar.a].([]interface{})
			if !ok {
				raise("%s expects an '%s' list", typ, ar.a)
			}
			isAnd := typ == tx+"/And"
			children := []*TraceNode{}
			for _, item := range items {
				sub, ok := item.(map[string]interface{})
				if !ok {
					raise("%s operand is not a node", typ)
				}
				child := explainPanic(Node(sub), ctx, resolve, opts, frames)
				children = append(children, child)
				v := truthy(requireNum(child.Value, typ))
				if isAnd && !v {
					return &TraceNode{Type: typ, Value: float64(0), Children: children}
				}
				if !isAnd && v {
					return &TraceNode{Type: typ, Value: float64(1), Children: children}
				}
			}
			return &TraceNode{Type: typ, Value: boolNum(isAnd), Children: children}
		case "ternary":
			tv := explainPanic(operand(node, ar.a), ctx, resolve, opts, frames)
			tlo := explainPanic(operand(node, ar.b), ctx, resolve, opts, frames)
			thi := explainPanic(operand(node, ar.c), ctx, resolve, opts, frames)
			v := requireNum(tv.Value, typ)
			lo := requireNum(tlo.Value, typ)
			hi := requireNum(thi.Value, typ)
			return &TraceNode{Type: typ, Value: math.Min(math.Max(v, lo), hi), Children: []*TraceNode{tv, tlo, thi}}
		}
	}

	if typ == opNot {
		x := explainPanic(operand(node, "operand"), ctx, resolve, opts, frames)
		return &TraceNode{Type: typ, Value: boolNum(!truthy(requireNum(x.Value, typ))), Children: []*TraceNode{x}}
	}

	if typ == opIsAtLeast || typ == opDominates {
		v, l, r := foldOrdered(node, ctx, opts)
		return &TraceNode{Type: typ, Value: v, LeftRef: l, RightRef: r, HasRefs: true}
	}

	if isListFold(typ) {
		src := explainPanic(operand(node, "source"), ctx, resolve, opts, frames)
		items, ok := src.Value.([]Value)
		if !ok {
			items = []Value{src.Value}
		}
		return &TraceNode{Type: typ, Value: listFold(typ, items, node), Children: []*TraceNode{src}}
	}

	if bodyKey, ok := iteratorBody(typ); ok {
		loopVar, ok := node["loopVar"].(string)
		if !ok || loopVar == "" {
			raise("%s is missing loopVar", typ)
		}
		src := explainPanic(operand(node, "source"), ctx, resolve, opts, frames)
		items, isList := src.Value.([]Value)
		if !isList {
			items = []Value{src.Value}
		}
		body := operand(node, bodyKey)
		children := []*TraceNode{src}
		out := make([]Value, 0, len(items))
		for _, el := range items {
			inner := append(frames, frame{name: loopVar, value: el})
			bt := explainPanic(body, ctx, resolve, opts, inner)
			children = append(children, bt)
			v := bt.Value
			switch typ {
			case tx + "/Filter":
				if truthy(requireNum(v, "Filter predicate")) {
					out = append(out, el)
				}
			case tx + "/ForEach":
				if l, ok := v.([]Value); ok {
					out = append(out, l...)
				} else {
					out = append(out, v)
				}
			default:
				out = append(out, v)
			}
		}
		return &TraceNode{Type: typ, Value: out, Children: children}
	}

	if typ == opContains {
		hay := explainPanic(operand(node, "haystack"), ctx, resolve, opts, frames)
		needle := explainPanic(operand(node, "needle"), ctx, resolve, opts, frames)
		items, ok := hay.Value.([]Value)
		if !ok {
			items = []Value{hay.Value}
		}
		v := float64(0)
		for _, el := range items {
			if valuesEqual(el, needle.Value) {
				v = 1
				break
			}
		}
		return &TraceNode{Type: typ, Value: v, Children: []*TraceNode{hay, needle}}
	}

	if typ == opIsSet {
		x := explainPanic(operand(node, "checkExpr"), ctx, resolve, opts, frames)
		return &TraceNode{Type: typ, Value: boolNum(isSet(x.Value)), Children: []*TraceNode{x}}
	}

	if typ == opListItemAt {
		src := explainPanic(operand(node, "source"), ctx, resolve, opts, frames)
		idx := explainPanic(operand(node, "itemIndex"), ctx, resolve, opts, frames)
		items, ok := src.Value.([]Value)
		if !ok {
			items = []Value{src.Value}
		}
		n, isNum := idx.Value.(float64)
		if !isNum || n != math.Trunc(n) || n < 0 || math.IsInf(n, 0) {
			raise("ListItemAt itemIndex must be a non-negative integer")
		}
		var value Value = []Value{}
		if n < float64(len(items)) {
			value = items[int(n)]
		}
		return &TraceNode{Type: typ, Value: value, Children: []*TraceNode{src, idx}}
	}

	if typ == opMatches {
		src := explainPanic(operand(node, "matchSource"), ctx, resolve, opts, frames)
		s, ok := src.Value.(string)
		if !ok {
			raise("Matches requires a string matchSource, got %s", kindOf(src.Value))
		}
		pattern, ok := node["pattern"].(string)
		if !ok {
			raise("Matches is missing pattern")
		}
		return &TraceNode{Type: typ, Value: boolNum(matchesPattern(s, pattern)), Children: []*TraceNode{src}}
	}

	if typ == opNameBasedUUID {
		namespace := explainPanic(operand(node, "uuidNamespace"), ctx, resolve, opts, frames)
		name := explainPanic(operand(node, "uuidName"), ctx, resolve, opts, frames)
		return &TraceNode{Type: typ, Value: foldNameBasedUUID(node, namespace.Value, name.Value), Children: []*TraceNode{namespace, name}}
	}

	if typ == opEpochMilliseconds || typ == opEpochDays {
		source := explainPanic(operand(node, "temporalSource"), ctx, resolve, opts, frames)
		return &TraceNode{Type: typ, Value: foldEpochCount(typ, source.Value), Children: []*TraceNode{source}}
	}

	if operandKey, ok := uriSegmentOperand[typ]; ok {
		source := explainPanic(operand(node, operandKey), ctx, resolve, opts, frames)
		return &TraceNode{Type: typ, Value: foldURISegment(typ, source.Value), Children: []*TraceNode{source}}
	}

	if _, ok := kindPredicate(typ, nil); ok {
		x := explainPanic(operand(node, "kindCheck"), ctx, resolve, opts, frames)
		v, _ := kindPredicate(typ, x.Value)
		return &TraceNode{Type: typ, Value: v, Children: []*TraceNode{x}}
	}

	if lit, ok := literalValue(node); ok {
		return leafTrace(typ, lit)
	}

	if typ == tx+"/VarRef" {
		if name, ok := node["varName"].(string); ok {
			if v, ok := boundValue(frames, name); ok {
				return leafTrace(typ, v)
			}
		}
	}

	v := resolve(node, ctx, func(n Node, c interface{}) Value {
		return evalNode(n, c, resolve, opts, frames)
	})
	return leafTrace(typ, v)
}

// Explain evaluates and returns the verdict tree. The root's Value is exactly
// what Evaluate returns for the same inputs; the conformance suite runs every
// vector through both and requires agreement.
func Explain(node Node, ctx interface{}, resolve Resolve, opts *Options) (trace *TraceNode, err error) {
	defer func() {
		if r := recover(); r != nil {
			if e, ok := r.(*Error); ok {
				err = e
				return
			}
			panic(r)
		}
	}()
	return explainPanic(node, ctx, resolve, opts, nil), nil
}

// ---------------------------------------------------------------------------
// align — the trace↔expression walk (runtime#26). A trace carries verdicts,
// not labels, and it does not mirror the expression node-for-node: its shape
// follows the operator's DISPATCH GROUP (README, "The trace↔expression
// contract"). Every consumer that wants to label a verdict — "which property was
// read, on which element" — must walk both trees under that contract; this is
// that walk, once per port, pinned by vectors/expression-alignment-vectors.json
// so all seven agree. It PAIRS; it never renders. A trace that does not fit the
// expression is an error, never a best-effort pairing that would label the wrong
// node.
// ---------------------------------------------------------------------------

// AlignedElement is the binding in force for an iterating body: the loopVar
// and element Index of the source value coerced to a list.
type AlignedElement struct {
	LoopVar string
	Value   Value
}

// AlignedNode is one node of the expression paired with its verdict. Operand
// is the key on the PARENT expression through which the node was reached (""
// at the root); Index (valid when HasIndex) is the position within a list
// operand or the element index of an iterating body; Element is set for an
// iterating body only.
type AlignedNode struct {
	Expr     Node
	Trace    *TraceNode
	Operand  string
	Index    int
	HasIndex bool
	Element  *AlignedElement
	Children []*AlignedNode
}

var orderedComparison = map[string]bool{opIsAtLeast: true, opDominates: true}

// Trace-child order for the direct and list operators — the order Explain
// visits them. Data operands (Join's separator, Matches' pattern, NameBasedUuid's
// uuidFormat) are not children.
var directChildren = map[string][]string{
	opNot:               {"operand"},
	opListItemAt:        {"source", "itemIndex"},
	opContains:          {"haystack", "needle"},
	opIsSet:             {"checkExpr"},
	opMatches:           {"matchSource"},
	opNameBasedUUID:     {"uuidNamespace", "uuidName"},
	opEpochMilliseconds: {"temporalSource"},
	opEpochDays:         {"temporalSource"},
	opURIPublisher:      {"uriPublisherOf"},
	opURIPackage:        {"uriPackageOf"},
	opURIName:           {"uriNameOf"},
	tx + "/Count":       {"source"},
	tx + "/Sum":         {"source"},
	tx + "/Min":         {"source"},
	tx + "/Max":         {"source"},
	tx + "/Average":     {"source"},
	tx + "/Median":      {"source"},
	tx + "/Join":        {"source"},
	tx + "/Reverse":     {"source"},
	tx + "/IsString":    {"kindCheck"},
	tx + "/IsNumber":    {"kindCheck"},
	tx + "/IsReference": {"kindCheck"},
	tx + "/IsList":      {"kindCheck"},
}

// Align pairs an expression with the trace Explain produced for it.
func Align(expr Node, trace *TraceNode) (aligned *AlignedNode, err error) {
	defer func() {
		if r := recover(); r != nil {
			if e, ok := r.(*Error); ok {
				err = e
				return
			}
			panic(r)
		}
	}()
	return alignNode(expr, trace, "", -1, nil), nil
}

func alignNode(expr Node, trace *TraceNode, operandKey string, index int, element *AlignedElement) *AlignedNode {
	typ := expr.Type()
	where := "at the root"
	if operandKey != "" {
		where = fmt.Sprintf("at operand '%s'", operandKey)
		if index >= 0 {
			where = fmt.Sprintf("at operand '%s'[%d]", operandKey, index)
		}
	}
	if typ != trace.Type {
		raise("align: expression node %s does not match trace node %s %s", typ, trace.Type, where)
	}
	node := &AlignedNode{Expr: expr, Trace: trace, Operand: operandKey, Element: element}
	if index >= 0 {
		node.Index, node.HasIndex = index, true
	}
	// IteratingExpression: [source, body×N], N = |source value coerced to a list|.
	if body, ok := iteratorBody(typ); ok {
		if len(trace.Children) < 1 {
			raise("align: %s trace has no source child %s", typ, where)
		}
		node.Children = append(node.Children, alignNode(operand(expr, "source"), trace.Children[0], "source", -1, nil))
		elements, isList := trace.Children[0].Value.([]Value)
		if !isList {
			elements = []Value{trace.Children[0].Value}
		}
		if len(trace.Children) != 1+len(elements) {
			raise("align: %s trace has %d body traces for %d source elements %s", typ, len(trace.Children)-1, len(elements), where)
		}
		loopVar, _ := expr["loopVar"].(string)
		bodyNode := operand(expr, body)
		for k, el := range elements {
			node.Children = append(node.Children, alignNode(bodyNode, trace.Children[k+1], body, k, &AlignedElement{LoopVar: loopVar, Value: el}))
		}
		return node
	}
	a, hasArity := operatorArity(typ)
	// BooleanLogic: a PREFIX of `operands` — the tail was never evaluated.
	if hasArity && a.kind == "nary" {
		raw, ok := expr[a.a].([]interface{})
		if !ok {
			raise("align: %s is missing list operand '%s'", typ, a.a)
		}
		if len(trace.Children) > len(raw) {
			raise("align: %s trace has %d children for %d operands %s", typ, len(trace.Children), len(raw), where)
		}
		for i, child := range trace.Children {
			sub, ok := raw[i].(map[string]interface{})
			if !ok {
				raise("align: %s operand '%s'[%d] is not a node", typ, a.a, i)
			}
			node.Children = append(node.Children, alignNode(Node(sub), child, a.a, i, nil))
		}
		return node
	}
	// OrderedComparison: nothing beneath is traced.
	if orderedComparison[typ] {
		if len(trace.Children) != 0 {
			raise("align: %s trace must have no children %s", typ, where)
		}
		return node
	}
	// Everything else with operands: positional, in the group's operand order.
	var keys []string
	if hasArity {
		switch a.kind {
		case "unary":
			keys = []string{a.a}
		case "binary":
			keys = []string{a.a, a.b}
		case "ternary":
			keys = []string{a.a, a.b, a.c}
		}
	} else if k, ok := directChildren[typ]; ok {
		keys = k
	}
	if keys != nil {
		if len(trace.Children) != len(keys) {
			raise("align: %s trace has %d children, expected %d %s", typ, len(trace.Children), len(keys), where)
		}
		for i, key := range keys {
			node.Children = append(node.Children, alignNode(operand(expr, key), trace.Children[i], key, -1, nil))
		}
		return node
	}
	// A leaf — literal, binding, caller leaf: the trace carries its value and nothing beneath.
	if len(trace.Children) != 0 {
		raise("align: %s is a leaf but its trace has children %s", typ, where)
	}
	return node
}
