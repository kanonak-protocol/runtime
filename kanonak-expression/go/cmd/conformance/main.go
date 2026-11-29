// Command conformance drives the shared expression parity vectors through this
// Go port — BOTH files: expression-vectors.json (v1 — the numeric-regression
// gate, unchanged under v2) and expression-vectors-2.json (the value-domain
// extension) — and prints per-file pass counts, exiting non-zero on any
// failure. The resolve hook binds tx.VarRef names from each vector's env
// (values are Values: numbers, strings, arrays, {"ref": …} objects), and the
// resolveRef hook binds identity leaves from refEnv. Every vector runs through
// Evaluate AND Explain and their values must agree; vectors with a trace
// assert the verdict tree structurally.
//
// Run: go run ./cmd/conformance
package main

import (
	"encoding/json"
	"fmt"
	"os"

	expr "github.com/kanonak-protocol/runtime/kanonak-expression/go"
)

const varRef = "kanonak.org/transformations/VarRef"
const propertyRead = "kanonak.org/transformations/PropertyRead"

type vectorFile struct {
	Vectors []map[string]interface{} `json:"vectors"`
}

func valueOf(v interface{}) expr.Value {
	switch e := v.(type) {
	case bool:
		if e {
			return float64(1)
		}
		return float64(0)
	case float64:
		return e
	case string:
		return e
	case []interface{}:
		out := make([]expr.Value, len(e))
		for i, x := range e {
			out[i] = valueOf(x)
		}
		return out
	case map[string]interface{}:
		if r, ok := e["ref"].(string); ok {
			return expr.Ref{URI: r}
		}
	}
	panic("unrepresentable vector value")
}

func deepEqual(a, b expr.Value) bool {
	al, aok := a.([]expr.Value)
	bl, bok := b.([]expr.Value)
	if aok && bok {
		if len(al) != len(bl) {
			return false
		}
		for i := range al {
			if !deepEqual(al[i], bl[i]) {
				return false
			}
		}
		return true
	}
	if aok || bok {
		return false
	}
	switch av := a.(type) {
	case float64:
		bv, ok := b.(float64)
		return ok && av == bv
	case string:
		bv, ok := b.(string)
		return ok && av == bv
	case expr.Ref:
		bv, ok := b.(expr.Ref)
		return ok && av.URI == bv.URI
	}
	return false
}

func traceMatches(got *expr.TraceNode, want map[string]interface{}) bool {
	if typ, _ := want["type"].(string); typ != got.Type {
		return false
	}
	wantValue, ok := want["value"]
	if !ok || !deepEqual(got.Value, valueOf(wantValue)) {
		return false
	}
	wantLeft, _ := want["leftRef"].(string)
	wantRight, _ := want["rightRef"].(string)
	if wantLeft != got.LeftRef || wantRight != got.RightRef {
		return false
	}
	wantChildren, _ := want["children"].([]interface{})
	if len(wantChildren) != len(got.Children) {
		return false
	}
	for i, wc := range wantChildren {
		w, _ := wc.(map[string]interface{})
		if !traceMatches(got.Children[i], w) {
			return false
		}
	}
	return true
}

func runFile(name string) (pass, total int) {
	raw, err := os.ReadFile("../vectors/" + name)
	if err != nil {
		fmt.Fprintf(os.Stderr, "read %s: %v\n", name, err)
		os.Exit(1)
	}
	var doc vectorFile
	if err := json.Unmarshal(raw, &doc); err != nil {
		fmt.Fprintf(os.Stderr, "parse %s: %v\n", name, err)
		os.Exit(1)
	}

	for _, v := range doc.Vectors {
		total++
		id, _ := v["id"].(string)
		exprNode := expr.Node(v["expr"].(map[string]interface{}))

		env := map[string]expr.Value{}
		if e, ok := v["env"].(map[string]interface{}); ok {
			for k, x := range e {
				env[k] = valueOf(x)
			}
		}
		refEnv := map[string]string{}
		if e, ok := v["refEnv"].(map[string]interface{}); ok {
			for k, x := range e {
				if s, ok := x.(string); ok {
					refEnv[k] = s
				}
			}
		}
		graph := map[string]map[string]expr.Value{}
		if g, ok := v["graph"].(map[string]interface{}); ok {
			for uri, props := range g {
				m := map[string]expr.Value{}
				if pm, ok := props.(map[string]interface{}); ok {
					for prop, x := range pm {
						m[prop] = valueOf(x)
					}
				}
				graph[uri] = m
			}
		}
		var closures expr.ClosureTable
		if c, ok := v["closures"].(map[string]interface{}); ok {
			closures = expr.ClosureTable{}
			for prop, members := range c {
				inner := map[string][]string{}
				if m, ok := members.(map[string]interface{}); ok {
					for from, reach := range m {
						var set []string
						if arr, ok := reach.([]interface{}); ok {
							for _, x := range arr {
								if s, ok := x.(string); ok {
									set = append(set, s)
								}
							}
						}
						inner[from] = set
					}
				}
				closures[prop] = inner
			}
		}

		resolve := func(node expr.Node, ctx interface{}, evaluate func(expr.Node, interface{}) expr.Value) expr.Value {
			if node.Type() == varRef {
				name, _ := node["varName"].(string)
				if v, ok := env[name]; ok {
					return v
				}
				panic(&expr.Error{Msg: fmt.Sprintf("Unbound variable %q", name)})
			}
			// tx.PropertyRead: a host graph read, the documented caller-leaf
			// shape. readSource is evaluated through the handed-back evaluate
			// (so an enclosing loopVar is visible — runtime#25) and MUST be a
			// ref; graph[ref][readProp] is absent → empty list, several → list,
			// one → itself (the reference engine's convention, pinned by vectors).
			if node.Type() == propertyRead {
				src, _ := node["readSource"].(map[string]interface{})
				source := evaluate(expr.Node(src), ctx)
				r, ok := source.(expr.Ref)
				if !ok {
					panic(&expr.Error{Msg: fmt.Sprintf("PropertyRead over a non-ref: %v", source)})
				}
				prop, _ := node["readProp"].(string)
				if props, ok := graph[r.URI]; ok {
					if values, ok := props[prop]; ok {
						return values
					}
				}
				return []expr.Value{}
			}
			panic(&expr.Error{Msg: fmt.Sprintf("No resolver for leaf '%s'", node.Type())})
		}
		resolveRef := func(node expr.Node, _ interface{}) string {
			if node.Type() == varRef {
				name, _ := node["varName"].(string)
				if v, ok := refEnv[name]; ok {
					return v
				}
				panic(&expr.Error{Msg: fmt.Sprintf("Unbound reference %q", name)})
			}
			panic(&expr.Error{Msg: fmt.Sprintf("No reference resolver for leaf '%s'", node.Type())})
		}
		opts := &expr.Options{Closures: closures, ResolveRef: resolveRef}

		expectError, _ := v["expectError"].(bool)
		got, evalErr := expr.EvaluateWithOptions(exprNode, nil, resolve, opts)
		trace, explainErr := expr.Explain(exprNode, nil, resolve, opts)

		if expectError {
			if evalErr != nil && explainErr != nil {
				pass++
			} else {
				fmt.Fprintf(os.Stderr, "%s/%s: expected an error from Evaluate AND Explain\n", name, id)
			}
			continue
		}
		if evalErr != nil {
			fmt.Fprintf(os.Stderr, "%s/%s: raised %v\n", name, id, evalErr)
			continue
		}
		if explainErr != nil {
			fmt.Fprintf(os.Stderr, "%s/%s: explain raised %v\n", name, id, explainErr)
			continue
		}

		expected := valueOf(v["expected"])
		ok := false
		if tol, hasTol := v["tolerance"].(float64); hasTol {
			gn, gok := got.(float64)
			en, eok := expected.(float64)
			d := gn - en
			if d < 0 {
				d = -d
			}
			ok = gok && eok && d <= tol
		} else {
			ok = deepEqual(got, expected)
		}
		if !ok {
			fmt.Fprintf(os.Stderr, "%s/%s: expected %v got %v\n", name, id, expected, got)
			continue
		}
		if !deepEqual(trace.Value, got) {
			fmt.Fprintf(os.Stderr, "%s/%s: explain value %v != evaluate value %v\n", name, id, trace.Value, got)
			continue
		}
		if w, ok := v["trace"].(map[string]interface{}); ok {
			if !traceMatches(trace, w) {
				fmt.Fprintf(os.Stderr, "%s/%s: trace mismatch\n", name, id)
				continue
			}
		}
		pass++
	}
	fmt.Printf("%s: %d/%d pass\n", name, pass, total)
	return pass, total
}

func main() {
	p1, t1 := runFile("expression-vectors.json")
	p2, t2 := runFile("expression-vectors-2.json")
	p3, t3 := runAlignFile("expression-alignment-vectors.json")
	p4, t4 := runSurfaceFile("expression-surface-vectors.json", append(
		nodeTypes("expression-vectors.json"),
		nodeTypes("expression-vectors-2.json")...))
	if p1 != t1 || p2 != t2 || p3 != t3 || p4 != t4 {
		fmt.Fprintf(os.Stderr, "\n%d FAILURES\n", (t1-p1)+(t2-p2)+(t3-p3)+(t4-p4))
		os.Exit(1)
	}
	fmt.Println("ALL VECTORS PASS")
}

type surfaceFile struct {
	Evaluates []struct {
		ID       string `json:"id"`
		Type     string `json:"type"`
		Expected bool   `json:"expected"`
	} `json:"evaluates"`
	Matches []matchesVector `json:"matches"`
	Concat  []struct {
		ID    string `json:"id"`
		Parts []struct {
			Type  string      `json:"type"`
			Value interface{} `json:"value"`
		} `json:"parts"`
		Expected    interface{} `json:"expected"`
		ExpectError bool        `json:"expectError"`
	} `json:"concat"`
	Normalize []struct {
		ID       string `json:"id"`
		Text     string `json:"text"`
		Kind     string `json:"kind"`
		Expected string `json:"expected"`
	} `json:"normalize"`
}

type matchesVector struct {
	ID          string `json:"id"`
	Input       string `json:"input"`
	Pattern     string `json:"pattern"`
	Expected    *bool  `json:"expected"`
	ExpectError bool   `json:"expectError"`
}

// runSurfaceFile drives the public surface beside Evaluate: Evaluates(typeURI),
// Matches(input, pattern), CompileMatches(pattern), Concat(parts) and
// Normalize(text, kind). Then a cross-check of Evaluates against the
// evaluate vectors themselves: every node class they exercise is either one
// the kernel folds, or a leaf this harness's resolve answers — so a class the
// fold handles cannot be missing from Evaluates.
func runSurfaceFile(name string, exercised []string) (pass, total int) {
	raw, err := os.ReadFile("../vectors/" + name)
	if err != nil {
		fmt.Fprintf(os.Stderr, "read %s: %v\n", name, err)
		os.Exit(1)
	}
	var doc surfaceFile
	if err := json.Unmarshal(raw, &doc); err != nil {
		fmt.Fprintf(os.Stderr, "parse %s: %v\n", name, err)
		os.Exit(1)
	}
	for _, v := range doc.Evaluates {
		total++
		if got := expr.Evaluates(v.Type); got != v.Expected {
			fmt.Fprintf(os.Stderr, "%s/%s: Evaluates(%s) should be %v\n", name, v.ID, v.Type, v.Expected)
			continue
		}
		pass++
	}
	for _, v := range doc.Matches {
		total++
		if disagreement := compiledMatchesDisagreement(v); disagreement != "" {
			fmt.Fprintf(os.Stderr, "%s/%s: CompileMatches %s\n", name, v.ID, disagreement)
		} else {
			pass++
		}
		total++
		got, err := expr.Matches(v.Input, v.Pattern)
		if v.ExpectError {
			if _, ok := err.(*expr.Error); !ok {
				fmt.Fprintf(os.Stderr, "%s/%s: expected an *Error, got %v (err %v)\n", name, v.ID, got, err)
				continue
			}
		} else if err != nil || v.Expected == nil || got != *v.Expected {
			fmt.Fprintf(os.Stderr, "%s/%s: Matches gave %v (err %v)\n", name, v.ID, got, err)
			continue
		}
		pass++
	}
	for _, v := range doc.Concat {
		total++
		parts := make([]expr.ConcatPart, len(v.Parts))
		for i, part := range v.Parts {
			parts[i] = expr.ConcatPart{Type: part.Type, Value: valueOf(part.Value)}
		}
		got, err := expr.Concat(parts)
		if v.ExpectError {
			if _, ok := err.(*expr.Error); !ok {
				fmt.Fprintf(os.Stderr, "%s/%s: expected an *Error, got %v (err %v)\n", name, v.ID, got, err)
				continue
			}
		} else if err != nil || !deepEqual(got, valueOf(v.Expected)) {
			fmt.Fprintf(os.Stderr, "%s/%s: Concat gave %v (err %v)\n", name, v.ID, got, err)
			continue
		}
		pass++
	}
	for _, v := range doc.Normalize {
		total++
		got, err := expr.Normalize(v.Text, expr.NormalizeKind(v.Kind))
		if err != nil || got != v.Expected {
			fmt.Fprintf(os.Stderr, "%s/%s: Normalize gave %q (err %v)\n", name, v.ID, got, err)
			continue
		}
		pass++
	}
	// JSON can't hold text that isn't valid UTF-8, so its refusal is pinned here.
	for _, text := range []string{"a\xff", "a\xed\xa0\x80"} {
		total++
		_, err := expr.Normalize(text, expr.ToUpper)
		if _, refused := err.(*expr.Error); !refused {
			fmt.Fprintf(os.Stderr, "%s/normalize-refuses-%q: Normalize took text that isn't valid UTF-8 (err %v)\n", name, text, err)
			continue
		}
		pass++
	}
	seen := map[string]bool{}
	for _, typ := range exercised {
		if seen[typ] {
			continue
		}
		seen[typ] = true
		total++
		if typ != varRef && typ != propertyRead && !expr.Evaluates(typ) {
			fmt.Fprintf(os.Stderr, "%s/exercised: the vectors fold %s, but Evaluates says the kernel does not\n", name, typ)
			continue
		}
		pass++
	}
	fmt.Printf("%s: %d/%d pass\n", name, pass, total)
	return pass, total
}

// compiledMatchesDisagreement says where CompileMatches disagrees with a Matches
// vector, and how; "" where it agrees. A pattern Matches refuses is refused when
// compiled, with the same message. Any other gives the vector's answer, twice in
// a row, so a test that kept state between calls would show.
func compiledMatchesDisagreement(v matchesVector) string {
	test, err := expr.CompileMatches(v.Pattern)
	if err != nil {
		if _, ok := err.(*expr.Error); !ok {
			panic(err)
		}
	}
	if v.ExpectError {
		if err == nil {
			return "compiled a pattern Matches refuses"
		}
		_, matchesErr := expr.Matches(v.Input, v.Pattern)
		if matchesErr == nil {
			return fmt.Sprintf("refused with %q, where Matches accepted it", err.Error())
		}
		if err.Error() != matchesErr.Error() {
			return fmt.Sprintf("refused with %q, where Matches refused with %q", err.Error(), matchesErr.Error())
		}
		return ""
	}
	if err != nil {
		return "refused a pattern Matches accepts: " + err.Error()
	}
	first := test(v.Input)
	second := test(v.Input)
	if v.Expected == nil || first != *v.Expected || second != *v.Expected {
		return fmt.Sprintf("gave %v, then %v", first, second)
	}
	return ""
}

// nodeTypes collects every node "type" in a vector file's expression trees.
func nodeTypes(name string) []string {
	raw, err := os.ReadFile("../vectors/" + name)
	if err != nil {
		fmt.Fprintf(os.Stderr, "read %s: %v\n", name, err)
		os.Exit(1)
	}
	var doc vectorFile
	if err := json.Unmarshal(raw, &doc); err != nil {
		fmt.Fprintf(os.Stderr, "parse %s: %v\n", name, err)
		os.Exit(1)
	}
	var out []string
	var walk func(x interface{})
	walk = func(x interface{}) {
		switch e := x.(type) {
		case []interface{}:
			for _, item := range e {
				walk(item)
			}
		case map[string]interface{}:
			if typ, ok := e["type"].(string); ok {
				out = append(out, typ)
			}
			for _, item := range e {
				walk(item)
			}
		}
	}
	for _, v := range doc.Vectors {
		walk(v["expr"])
	}
	return out
}

// alignedMatches is structural equality of an aligned tree against the
// vector's expected JSON tree.
func alignedMatches(got *expr.AlignedNode, want map[string]interface{}) bool {
	typ, _ := want["type"].(string)
	if got.Expr.Type() != typ || got.Trace.Type != typ {
		return false
	}
	wantOperand, _ := want["operand"].(string)
	if got.Operand != wantOperand {
		return false
	}
	if wi, ok := want["index"].(float64); ok {
		if !got.HasIndex || float64(got.Index) != wi {
			return false
		}
	} else if got.HasIndex {
		return false
	}
	if wel, ok := want["element"].(map[string]interface{}); ok {
		lv, _ := wel["loopVar"].(string)
		if got.Element == nil || got.Element.LoopVar != lv || !deepEqual(got.Element.Value, valueOf(wel["value"])) {
			return false
		}
	} else if got.Element != nil {
		return false
	}
	wv, ok := want["value"]
	if !ok || !deepEqual(got.Trace.Value, valueOf(wv)) {
		return false
	}
	wantChildren, _ := want["children"].([]interface{})
	if len(wantChildren) != len(got.Children) {
		return false
	}
	for i, c := range got.Children {
		w, _ := wantChildren[i].(map[string]interface{})
		if !alignedMatches(c, w) {
			return false
		}
	}
	return true
}

// runAlignFile drives the alignment vectors: explain expr, then Align — the
// pairing must be exactly the expected tree, or an error where one is expected.
func runAlignFile(name string) (pass, total int) {
	raw, err := os.ReadFile("../vectors/" + name)
	if err != nil {
		fmt.Fprintf(os.Stderr, "read %s: %v\n", name, err)
		os.Exit(1)
	}
	var doc vectorFile
	if err := json.Unmarshal(raw, &doc); err != nil {
		fmt.Fprintf(os.Stderr, "parse %s: %v\n", name, err)
		os.Exit(1)
	}
	for _, v := range doc.Vectors {
		total++
		id, _ := v["id"].(string)
		exprRaw, _ := v["expr"].(map[string]interface{})
		exprNode := expr.Node(exprRaw)
		env := map[string]expr.Value{}
		if e, ok := v["env"].(map[string]interface{}); ok {
			for k, x := range e {
				env[k] = valueOf(x)
			}
		}
		refEnv := map[string]string{}
		if e, ok := v["refEnv"].(map[string]interface{}); ok {
			for k, x := range e {
				if s, ok := x.(string); ok {
					refEnv[k] = s
				}
			}
		}
		graph := map[string]map[string]expr.Value{}
		if g, ok := v["graph"].(map[string]interface{}); ok {
			for uri, props := range g {
				m := map[string]expr.Value{}
				if pm, ok := props.(map[string]interface{}); ok {
					for prop, x := range pm {
						m[prop] = valueOf(x)
					}
				}
				graph[uri] = m
			}
		}
		var closures expr.ClosureTable
		if c, ok := v["closures"].(map[string]interface{}); ok {
			closures = expr.ClosureTable{}
			for prop, members := range c {
				inner := map[string][]string{}
				if m, ok := members.(map[string]interface{}); ok {
					for from, reach := range m {
						var set []string
						if arr, ok := reach.([]interface{}); ok {
							for _, x := range arr {
								if s, ok := x.(string); ok {
									set = append(set, s)
								}
							}
						}
						inner[from] = set
					}
				}
				closures[prop] = inner
			}
		}
		resolve := func(node expr.Node, ctx interface{}, evaluate func(expr.Node, interface{}) expr.Value) expr.Value {
			if node.Type() == varRef {
				name, _ := node["varName"].(string)
				if v, ok := env[name]; ok {
					return v
				}
				panic(&expr.Error{Msg: fmt.Sprintf("Unbound variable %q", name)})
			}
			if node.Type() == propertyRead {
				src, _ := node["readSource"].(map[string]interface{})
				source := evaluate(expr.Node(src), ctx)
				r, ok := source.(expr.Ref)
				if !ok {
					panic(&expr.Error{Msg: fmt.Sprintf("PropertyRead over a non-ref: %v", source)})
				}
				prop, _ := node["readProp"].(string)
				if props, ok := graph[r.URI]; ok {
					if values, ok := props[prop]; ok {
						return values
					}
				}
				return []expr.Value{}
			}
			panic(&expr.Error{Msg: fmt.Sprintf("No resolver for leaf '%s'", node.Type())})
		}
		resolveRef := func(node expr.Node, _ interface{}) string {
			if node.Type() == varRef {
				name, _ := node["varName"].(string)
				if v, ok := refEnv[name]; ok {
					return v
				}
				panic(&expr.Error{Msg: fmt.Sprintf("Unbound reference %q", name)})
			}
			panic(&expr.Error{Msg: fmt.Sprintf("No reference resolver for leaf '%s'", node.Type())})
		}
		opts := &expr.Options{Closures: closures, ResolveRef: resolveRef}
		trace, err := expr.Explain(exprNode, nil, resolve, opts)
		if err != nil {
			fmt.Fprintf(os.Stderr, "%s/%s: explain: %v\n", name, id, err)
			continue
		}
		if expectError, _ := v["expectError"].(bool); expectError {
			target := exprNode
			if ae, ok := v["alignExpr"].(map[string]interface{}); ok {
				target = expr.Node(ae)
			}
			if _, err := expr.Align(target, trace); err == nil {
				fmt.Fprintf(os.Stderr, "%s/%s: expected align to reject the trace\n", name, id)
				continue
			}
			pass++
			continue
		}
		got, err := expr.Align(exprNode, trace)
		if err != nil {
			fmt.Fprintf(os.Stderr, "%s/%s: align: %v\n", name, id, err)
			continue
		}
		want, _ := v["expected"].(map[string]interface{})
		if !alignedMatches(got, want) {
			fmt.Fprintf(os.Stderr, "%s/%s: alignment mismatch\n", name, id)
			continue
		}
		pass++
	}
	fmt.Printf("%s: %d/%d pass\n", name, pass, len(doc.Vectors))
	return pass, len(doc.Vectors)
}
