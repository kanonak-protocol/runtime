package canonical

import (
	"strconv"
	"testing"
)

func TestCoordinateParseVectors(t *testing.T) {
	doc := readVectors(t, "coordinate-vectors.json")
	for _, raw := range doc["parseVectors"].([]interface{}) {
		v := raw.(map[string]interface{})
		id := v["id"].(string)
		input := v["input"].(string)
		expectError := false
		if e, ok := v["expectError"].(bool); ok {
			expectError = e
		}
		got, err := ParseCoordinate(input)
		if expectError {
			if err == nil {
				t.Errorf("[%s] expected error, got %+v", id, got)
			}
			continue
		}
		if err != nil {
			t.Errorf("[%s] unexpected error: %v", id, err)
			continue
		}
		e := v["expected"].(map[string]interface{})
		publisher := e["publisher"].(string)
		pkg := e["package"].(string)
		name := e["name"].(string)
		if got.Publisher != publisher || got.Package != pkg || got.Name != name {
			t.Errorf("[%s] expected %s/%s/%s, got %s/%s/%s",
				id, publisher, pkg, name, got.Publisher, got.Package, got.Name)
		}
		if ev, ok := e["version"].(map[string]interface{}); ok {
			if got.Version == nil {
				t.Errorf("[%s] expected version, got nil", id)
			} else if got.Version.Major != int(ev["major"].(float64)) ||
				got.Version.Minor != int(ev["minor"].(float64)) ||
				got.Version.Patch != int(ev["patch"].(float64)) {
				t.Errorf("[%s] version expected %v, got %+v", id, ev, *got.Version)
			}
		} else if got.Version != nil {
			t.Errorf("[%s] expected versionless, got %+v", id, *got.Version)
		}
		expectedKey := publisher + "/" + pkg + "/" + name
		if key, err := VersionlessKey(input); err != nil || key != expectedKey {
			t.Errorf("[%s] versionlessKey expected %q, got %q (err %v)", id, expectedKey, key, err)
		}
		if ln, err := LocalName(input); err != nil || ln != name {
			t.Errorf("[%s] localName expected %q, got %q (err %v)", id, name, ln, err)
		}
	}
}

func TestPackageCoordinateParseVectors(t *testing.T) {
	doc := readVectors(t, "coordinate-vectors.json")
	for _, raw := range doc["packageParseVectors"].([]interface{}) {
		v := raw.(map[string]interface{})
		id := v["id"].(string)
		input := v["input"].(string)
		expectError := false
		if e, ok := v["expectError"].(bool); ok {
			expectError = e
		}
		got, err := ParsePackageCoordinate(input)
		if expectError {
			if err == nil {
				t.Errorf("[%s] expected error, got %+v", id, got)
			}
			continue
		}
		if err != nil {
			t.Errorf("[%s] unexpected error: %v", id, err)
			continue
		}
		e := v["expected"].(map[string]interface{})
		ev := e["version"].(map[string]interface{})
		want := PackageCoordinate{
			Publisher: e["publisher"].(string),
			Package:   e["package"].(string),
			Version: CoordinateVersion{
				Major: int(ev["major"].(float64)),
				Minor: int(ev["minor"].(float64)),
				Patch: int(ev["patch"].(float64)),
			},
		}
		if got != want {
			t.Errorf("[%s] expected %+v, got %+v", id, want, got)
		}
	}
}

func TestCoordinateLenientKeyVectors(t *testing.T) {
	doc := readVectors(t, "coordinate-vectors.json")
	for _, raw := range doc["lenientKeyVectors"].([]interface{}) {
		v := raw.(map[string]interface{})
		id := v["id"].(string)
		input := v["input"].(string)
		got, ok := LenientVersionlessKey(input)
		if expected, isString := v["expected"].(string); isString {
			if !ok || got != expected {
				t.Errorf("[%s] expected %q, got %q (ok=%v)", id, expected, got, ok)
			}
		} else if ok {
			t.Errorf("[%s] expected no key, got %q", id, got)
		}
	}
}

func TestCoordinateDisplayNameVectors(t *testing.T) {
	doc := readVectors(t, "coordinate-vectors.json")
	for _, raw := range doc["displayNameVectors"].([]interface{}) {
		v := raw.(map[string]interface{})
		id := v["id"].(string)
		input := v["input"].(string)
		expected := v["expected"].(string)
		if got := DisplayName(input); got != expected {
			t.Errorf("[%s] expected %q, got %q", id, expected, got)
		}
	}
}

func TestCoordinateReadableVectors(t *testing.T) {
	doc := readVectors(t, "coordinate-vectors.json")
	ver := func(raw interface{}) CoordinateVersion {
		m := raw.(map[string]interface{})
		return CoordinateVersion{Major: int(m["major"].(float64)), Minor: int(m["minor"].(float64)), Patch: int(m["patch"].(float64))}
	}
	vectors := doc["readableVectors"].([]interface{})
	if len(vectors) == 0 {
		t.Fatal("no readableVectors")
	}
	for _, raw := range vectors {
		v := raw.(map[string]interface{})
		id := v["id"].(string)
		expected := v["readable"].(bool)
		if got := IsReadableBy(ver(v["written"]), ver(v["reader"])); got != expected {
			t.Errorf("[%s] IsReadableBy expected %v, got %v", id, expected, got)
		}
	}
}

// No shared case: how large a number may be differs between the languages.
func TestAVersionNumberBeyondAnIntIsRefused(t *testing.T) {
	const maxInt64 = "9223372036854775807"
	for _, version := range []string{"9223372036854775808.0.0", "1.9223372036854775808.0", "1.0.99999999999999999999"} {
		if got, err := ParseCoordinate("example.org/pkg@" + version + "/Name"); err == nil {
			t.Errorf("[%s] expected an error, got %+v", version, *got.Version)
		}
		if got, err := ParsePackageCoordinate("example.org/pkg@" + version); err == nil {
			t.Errorf("[%s] expected an error, got %+v", version, got.Version)
		}
	}
	got, err := ParsePackageCoordinate("example.org/pkg@1.0." + maxInt64)
	if err != nil || strconv.Itoa(got.Version.Patch) != maxInt64 {
		t.Errorf("[%s] expected it read exactly, got %+v, %v", maxInt64, got.Version, err)
	}
}
