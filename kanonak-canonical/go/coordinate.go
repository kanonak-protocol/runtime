// Kanonak coordinate parsing — publisher/package[@version]/name (issue #17),
// and a package's own coordinate, publisher/package@version (runtime#53).
//
// Two operations, two strictness levels, both pinned by
// vectors/coordinate-vectors.json:
//
//   - ParseCoordinate (and the VersionlessKey / LocalName conveniences) is
//     STRICT: it errors on anything that is not a well-formed coordinate
//     rather than returning a plausible-looking tail. This is the public API
//     a consumer (a generated SDK binding, an evaluation trace, an error
//     message) uses.
//   - ParsePackageCoordinate is the same STRICT grammar for a package at a
//     version, as a lock names one: no /name, and the version required.
//   - LenientVersionlessKey is the total, non-erroring structural variant
//     that carrier routing uses: it reduces a datatype URI to its versionless
//     key WITHOUT validating the version content, or returns ok=false when
//     the input does not have the three-segment shape. It exists so CarrierOf
//     stays total and byte-identical under canonicalFormVersion "1" — an
//     unparseable datatype URI routes to no carrier (raw token preserved),
//     never to a guess and never to a crash.
//
// No ordering API on purpose: runtime consumers compare coordinates for
// equality only. Version ranges, compatibility, and resolution live in the
// SDK, not here. '#' is reserved for embedded resources and rejected by the
// strict parser.
package canonical

import (
	"fmt"
	"math"
	"regexp"
	"strconv"
	"strings"
	"unicode"
)

type CoordinateVersion struct {
	Major int
	Minor int
	Patch int
}

type Coordinate struct {
	Publisher string
	Package   string
	Name      string
	// Version is nil for the versionless form (publisher/package/name).
	Version *CoordinateVersion
}

type PackageCoordinate struct {
	Publisher string
	Package   string
	Version   CoordinateVersion
}

// Exactly 0 or a digit run with no leading zero — one version part.
var versionPartRe = regexp.MustCompile(`^(0|[1-9][0-9]*)$`)

// parseVersion reads major.minor.patch, each part matching versionPartRe and no larger than an int.
func parseVersion(text string) (CoordinateVersion, bool) {
	parts := strings.Split(text, ".")
	if len(parts) != 3 || !versionPartRe.MatchString(parts[0]) ||
		!versionPartRe.MatchString(parts[1]) || !versionPartRe.MatchString(parts[2]) {
		return CoordinateVersion{}, false
	}
	major, majorErr := strconv.Atoi(parts[0])
	minor, minorErr := strconv.Atoi(parts[1])
	patch, patchErr := strconv.Atoi(parts[2])
	if majorErr != nil || minorErr != nil || patchErr != nil {
		return CoordinateVersion{}, false
	}
	return CoordinateVersion{Major: major, Minor: minor, Patch: patch}, true
}

func versionReason(text string) string {
	return fmt.Sprintf("version %q is not exactly major.minor.patch (digits, no leading zeros, none above %d)", text, math.MaxInt)
}

func invalidCoordinate(uri, reason string) error {
	return fmt.Errorf(
		"parseCoordinate: %q is not a valid Kanonak coordinate (%s); expected publisher/package[@major.minor.patch]/name",
		uri, reason)
}

// ParseCoordinate parses publisher/package[@version]/name into its parts.
// Errors on malformed input — never returns a plausible-looking tail.
func ParseCoordinate(uri string) (Coordinate, error) {
	if uri == "" {
		return Coordinate{}, invalidCoordinate(uri, "empty string")
	}
	if strings.IndexFunc(uri, unicode.IsSpace) >= 0 {
		return Coordinate{}, invalidCoordinate(uri, "whitespace is not allowed")
	}
	if strings.Contains(uri, "#") {
		return Coordinate{}, invalidCoordinate(uri, "'#' is reserved for embedded resources")
	}

	segments := strings.Split(uri, "/")
	if len(segments) != 3 {
		return Coordinate{}, invalidCoordinate(uri,
			fmt.Sprintf("expected exactly 3 '/'-separated segments, got %d", len(segments)))
	}
	publisher, middle, name := segments[0], segments[1], segments[2]
	if publisher == "" || middle == "" || name == "" {
		return Coordinate{}, invalidCoordinate(uri, "empty segment")
	}
	if strings.Contains(publisher, "@") || strings.Contains(name, "@") {
		return Coordinate{}, invalidCoordinate(uri, "'@' is only valid after the package name")
	}

	at := strings.Index(middle, "@")
	if at == -1 {
		return Coordinate{Publisher: publisher, Package: middle, Name: name}, nil
	}

	pkg := middle[:at]
	versionPart := middle[at+1:]
	if pkg == "" {
		return Coordinate{}, invalidCoordinate(uri, "empty package name before @")
	}
	if strings.Contains(versionPart, "@") {
		return Coordinate{}, invalidCoordinate(uri, "more than one '@'")
	}

	version, ok := parseVersion(versionPart)
	if !ok {
		return Coordinate{}, invalidCoordinate(uri, versionReason(versionPart))
	}
	return Coordinate{Publisher: publisher, Package: pkg, Name: name, Version: &version}, nil
}

func invalidPackageCoordinate(coordinate, reason string) error {
	return fmt.Errorf(
		"parsePackageCoordinate: %q is not a valid Kanonak package coordinate (%s); expected publisher/package@major.minor.patch",
		coordinate, reason)
}

// ParsePackageCoordinate parses a package's coordinate publisher/package@version
// into its parts. Errors on malformed input, on a resource's coordinate (which
// has a /name), and on a versionless one.
func ParsePackageCoordinate(coordinate string) (PackageCoordinate, error) {
	if coordinate == "" {
		return PackageCoordinate{}, invalidPackageCoordinate(coordinate, "empty string")
	}
	if strings.IndexFunc(coordinate, unicode.IsSpace) >= 0 {
		return PackageCoordinate{}, invalidPackageCoordinate(coordinate, "whitespace is not allowed")
	}
	if strings.Contains(coordinate, "#") {
		return PackageCoordinate{}, invalidPackageCoordinate(coordinate, "'#' is reserved for embedded resources")
	}

	segments := strings.Split(coordinate, "/")
	if len(segments) != 2 {
		return PackageCoordinate{}, invalidPackageCoordinate(coordinate,
			fmt.Sprintf("expected exactly 2 '/'-separated segments, got %d", len(segments)))
	}
	publisher, middle := segments[0], segments[1]
	if publisher == "" || middle == "" {
		return PackageCoordinate{}, invalidPackageCoordinate(coordinate, "empty segment")
	}
	if strings.Contains(publisher, "@") {
		return PackageCoordinate{}, invalidPackageCoordinate(coordinate, "'@' is only valid after the package name")
	}

	at := strings.Index(middle, "@")
	if at == -1 {
		return PackageCoordinate{}, invalidPackageCoordinate(coordinate, "no version: a package coordinate states one")
	}
	pkg := middle[:at]
	versionPart := middle[at+1:]
	if pkg == "" {
		return PackageCoordinate{}, invalidPackageCoordinate(coordinate, "empty package name before @")
	}
	if strings.Contains(versionPart, "@") {
		return PackageCoordinate{}, invalidPackageCoordinate(coordinate, "more than one '@'")
	}

	version, ok := parseVersion(versionPart)
	if !ok {
		return PackageCoordinate{}, invalidPackageCoordinate(coordinate, versionReason(versionPart))
	}
	return PackageCoordinate{Publisher: publisher, Package: pkg, Version: version}, nil
}

// VersionlessKey returns the versionless canonical key publisher/package/name
// of a coordinate. Strict: errors on malformed input.
func VersionlessKey(uri string) (string, error) {
	c, err := ParseCoordinate(uri)
	if err != nil {
		return "", err
	}
	return c.Publisher + "/" + c.Package + "/" + c.Name, nil
}

// LocalName returns the local name of a coordinate. Strict: errors on
// malformed input.
func LocalName(uri string) (string, error) {
	c, err := ParseCoordinate(uri)
	if err != nil {
		return "", err
	}
	return c.Name, nil
}

// DisplayName is the TOTAL display accessor — for rendering a coordinate to a
// human (an evaluation trace, an error message, a form label), where the
// string may not be one the caller constructed and an error is strictly worse
// than showing the raw URI. A valid coordinate displays as its local name;
// anything else is returned VERBATIM — never a best-effort tail, so a full
// URI where a short name was expected is an honest signal of upstream
// malformation. Display uses the STRICT grammar: only a full parse earns a
// shortened name (an input the lenient carrier key would route still
// displays verbatim).
func DisplayName(uri string) string {
	c, err := ParseCoordinate(uri)
	if err != nil {
		return uri
	}
	return c.Name
}

// LenientVersionlessKey is the total structural reduction to the versionless
// key, for carrier routing: three non-empty '/'-segments required, everything
// from the first '@' in the middle segment discarded WITHOUT validating it
// (the part before the '@' must be non-empty). Returns ok=false for anything
// else — never errors.
func LenientVersionlessKey(uri string) (string, bool) {
	segments := strings.Split(uri, "/")
	if len(segments) != 3 {
		return "", false
	}
	publisher, middle, name := segments[0], segments[1], segments[2]
	if publisher == "" || middle == "" || name == "" {
		return "", false
	}
	pkg := middle
	if at := strings.Index(middle, "@"); at != -1 {
		pkg = middle[:at]
	}
	if pkg == "" {
		return "", false
	}
	return publisher + "/" + pkg + "/" + name, true
}

// IsReadableBy reports whether data whose terms were written at version `written` can be read by a reader whose schema is at version `reader` (runtime#28), pinned by readableVectors: a different major is never readable; from 1.0.0 the reader needs a minor at least the writer's (a patch changes no term, so it is not compared); below 1.0.0 the minor is the incompatible line and the reader needs the same minor and a patch at least the writer's.
func IsReadableBy(written, reader CoordinateVersion) bool {
	if written.Major != reader.Major {
		return false
	}
	if written.Major == 0 {
		return reader.Minor == written.Minor && reader.Patch >= written.Patch
	}
	return reader.Minor >= written.Minor
}
