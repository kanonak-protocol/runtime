/**
 * Kanonak coordinate parsing — `publisher/package[@version]/name` (issue #17),
 * and a package's own coordinate, `publisher/package@version` (runtime#53).
 *
 * Two operations, two strictness levels, both pinned by
 * `vectors/coordinate-vectors.json`:
 *
 * - `parseCoordinate` (and the `versionlessKey` / `localName` conveniences) is
 *   STRICT: it throws on anything that is not a well-formed coordinate rather
 *   than returning a plausible-looking tail. This is the public API a consumer
 *   (a generated SDK binding, an evaluation trace, an error message) uses.
 * - `parsePackageCoordinate` is the same STRICT grammar for a package at a
 *   version, as a lock names one: no `/name`, and the version required.
 * - `lenientVersionlessKey` is the total, non-throwing structural variant that
 *   carrier routing uses: it reduces a datatype URI to its versionless key
 *   WITHOUT validating the version content, or returns `undefined` when the
 *   input does not have the three-segment shape. It exists so `carrierOf`
 *   stays total and byte-identical under `canonicalFormVersion` "1" — an
 *   unparseable datatype URI routes to no carrier (raw token preserved),
 *   never to a guess and never to a crash.
 *
 * One version relation, and only one (runtime#28): `isReadableBy(written,
 * reader)` — can data whose terms were written at `written` be read by a
 * reader whose schema is at `reader`? A codec needs exactly this to read a
 * node typed at an earlier compatible version of its own package, and every
 * port must answer it identically, so it lives here with the coordinate
 * grammar and is pinned by the same vector file. There is still no general
 * ordering or range API: import resolution (`^ ~ = *`) stays in the SDK.
 */

export interface CoordinateVersion {
  major: number;
  minor: number;
  patch: number;
}

export interface Coordinate {
  publisher: string;
  package_: string;
  name: string;
  /** Absent for the versionless form (`publisher/package/name`). */
  version?: CoordinateVersion;
}

export interface PackageCoordinate {
  publisher: string;
  package_: string;
  version: CoordinateVersion;
}

/** Exactly `0` or a digit run with no leading zero — one version part. */
const VERSION_PART = /^(0|[1-9]\d*)$/;

/** `major.minor.patch`, each part a VERSION_PART that a number holds exactly, or undefined. */
function parseVersion(text: string): CoordinateVersion | undefined {
  const parts = text.split('.');
  if (parts.length !== 3 || !parts.every((p) => VERSION_PART.test(p))) return undefined;
  const [major, minor, patch] = parts.map(Number);
  if (![major, minor, patch].every(Number.isSafeInteger)) return undefined;
  return { major, minor, patch };
}

function versionReason(text: string): string {
  return `version '${text}' is not exactly major.minor.patch (digits, no leading zeros, none above ${Number.MAX_SAFE_INTEGER})`;
}

function invalid(uri: string, reason: string): Error {
  return new Error(
    `parseCoordinate: '${uri}' is not a valid Kanonak coordinate (${reason}); ` +
    `expected publisher/package[@major.minor.patch]/name`,
  );
}

/**
 * Parse a coordinate `publisher/package[@version]/name` into its parts.
 * Throws on malformed input — never returns a plausible-looking tail.
 */
export function parseCoordinate(uri: string): Coordinate {
  if (uri.length === 0) throw invalid(uri, 'empty string');
  if (/\s/.test(uri)) throw invalid(uri, 'whitespace is not allowed');
  if (uri.includes('#')) {
    throw invalid(uri, "'#' is reserved for embedded resources");
  }

  const segments = uri.split('/');
  if (segments.length !== 3) {
    throw invalid(uri, `expected exactly 3 '/'-separated segments, got ${segments.length}`);
  }
  const [publisher, middle, name] = segments;
  if (!publisher || !middle || !name) throw invalid(uri, 'empty segment');
  if (publisher.includes('@')) {
    throw invalid(uri, "'@' is only valid after the package name");
  }
  if (name.includes('@')) {
    throw invalid(uri, "'@' is only valid after the package name");
  }

  const at = middle.indexOf('@');
  if (at === -1) {
    return { publisher, package_: middle, name };
  }

  const package_ = middle.slice(0, at);
  const versionPart = middle.slice(at + 1);
  if (!package_) throw invalid(uri, 'empty package name before @');
  if (versionPart.includes('@')) throw invalid(uri, "more than one '@'");

  const version = parseVersion(versionPart);
  if (!version) throw invalid(uri, versionReason(versionPart));

  return { publisher, package_, name, version };
}

function invalidPackage(coordinate: string, reason: string): Error {
  return new Error(
    `parsePackageCoordinate: '${coordinate}' is not a valid Kanonak package coordinate (${reason}); ` +
    `expected publisher/package@major.minor.patch`,
  );
}

/**
 * Parse a package's coordinate `publisher/package@version` into its parts.
 * Throws on malformed input, on a resource's coordinate (which has a
 * `/name`), and on a versionless one.
 */
export function parsePackageCoordinate(coordinate: string): PackageCoordinate {
  if (coordinate.length === 0) throw invalidPackage(coordinate, 'empty string');
  if (/\s/.test(coordinate)) throw invalidPackage(coordinate, 'whitespace is not allowed');
  if (coordinate.includes('#')) {
    throw invalidPackage(coordinate, "'#' is reserved for embedded resources");
  }

  const segments = coordinate.split('/');
  if (segments.length !== 2) {
    throw invalidPackage(coordinate, `expected exactly 2 '/'-separated segments, got ${segments.length}`);
  }
  const [publisher, middle] = segments;
  if (!publisher || !middle) throw invalidPackage(coordinate, 'empty segment');
  if (publisher.includes('@')) {
    throw invalidPackage(coordinate, "'@' is only valid after the package name");
  }

  const at = middle.indexOf('@');
  if (at === -1) throw invalidPackage(coordinate, 'no version: a package coordinate states one');
  const package_ = middle.slice(0, at);
  const versionPart = middle.slice(at + 1);
  if (!package_) throw invalidPackage(coordinate, 'empty package name before @');
  if (versionPart.includes('@')) throw invalidPackage(coordinate, "more than one '@'");

  const version = parseVersion(versionPart);
  if (!version) throw invalidPackage(coordinate, versionReason(versionPart));

  return { publisher, package_, version };
}

/**
 * The versionless canonical key `publisher/package/name` of a coordinate.
 * Strict: throws on malformed input.
 */
export function versionlessKey(uri: string): string {
  const c = parseCoordinate(uri);
  return `${c.publisher}/${c.package_}/${c.name}`;
}

/** The local name of a coordinate. Strict: throws on malformed input. */
export function localName(uri: string): string {
  return parseCoordinate(uri).name;
}

/**
 * The TOTAL display accessor — for rendering a coordinate to a human (an
 * evaluation trace, an error message, a form label), where the string may not
 * be one the caller constructed and a throw is strictly worse than showing
 * the raw URI. A valid coordinate displays as its local name; anything else
 * is returned VERBATIM — never a best-effort tail, so a full URI where a
 * short name was expected is an honest signal of upstream malformation.
 * Display uses the STRICT grammar: only a full parse earns a shortened name
 * (an input the lenient carrier key would route still displays verbatim).
 */
export function displayName(uri: string): string {
  try {
    return parseCoordinate(uri).name;
  } catch {
    return uri;
  }
}

/**
 * Total structural reduction to the versionless key, for carrier routing:
 * three non-empty `/`-segments required, everything from the first `@` in the
 * middle segment discarded WITHOUT validating it (the part before the `@`
 * must be non-empty). Returns `undefined` for anything else — never throws.
 */
export function lenientVersionlessKey(uri: string): string | undefined {
  const segments = uri.split('/');
  if (segments.length !== 3) return undefined;
  const [publisher, middle, name] = segments;
  if (!publisher || !middle || !name) return undefined;
  const at = middle.indexOf('@');
  const pkg = at === -1 ? middle : middle.slice(0, at);
  if (!pkg) return undefined;
  return `${publisher}/${pkg}/${name}`;
}

/**
 * Whether data whose terms were written at version `written` can be read by a
 * reader whose schema is at version `reader` — the protocol's compatibility
 * rule for READING (runtime#28), pinned by `readableVectors`:
 *
 *  - a different major is a different, incompatible line;
 *  - from 1.0.0, a minor adds terms compatibly and a patch changes no term
 *    (the protocol's versioning convention), so the reader needs the same
 *    major and a minor at least the writer's — the patch is not compared;
 *  - below 1.0.0 the MINOR is the incompatible line and the PATCH carries the
 *    additions, so the reader needs the same minor and a patch at least the
 *    writer's (the SDK's `^0.y.z` rule, 0.0.z included).
 *
 * A reader older than the writer is never compatible: the data may use terms
 * the reader's schema does not have.
 */
export function isReadableBy(written: CoordinateVersion, reader: CoordinateVersion): boolean {
  if (written.major !== reader.major) return false;
  if (written.major === 0) return reader.minor === written.minor && reader.patch >= written.patch;
  return reader.minor >= written.minor;
}
