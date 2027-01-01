/**
 * `@kanonak-protocol/canonical` — the canonical form + content hash for the
 * Kanonak Protocol (the TypeScript port of `kanonak.org/canonical-form`,
 * `canonicalFormVersion "1"`), verified byte-for-byte against the shared golden
 * vectors. The identity primitive every generated SDK content-addresses through.
 *
 * `canonicalScalarLexical` is public, as every other port's is, since a program
 * that receives a value checks that it's one its datatype can hold by the same
 * rule the content hash refuses it by (runtime#168). Most of the per-carrier
 * functions it calls stay internal. The integer and decimal ones are public, since a
 * codec reading a value from JSON checks its lexical form with them (runtime#54).
 * So are the hexBinary and base64Binary ones, since a program reading a binary
 * value's bytes canonicalizes it first, so its decoder only ever sees the one
 * form every port writes (runtime#83).
 */
export { canonicalForm, canonicalHash, CANONICAL_FORM_VERSION } from './CanonicalForm.js';
export {
  Carrier,
  carrierOf,
  canonicalInteger,
  canonicalDecimal,
  canonicalHexBinary,
  canonicalBase64,
  canonicalScalarLexical,
} from './Datatypes.js';
export {
  parseCoordinate,
  parsePackageCoordinate,
  versionlessKey,
  localName,
  displayName,
  lenientVersionlessKey,
  isReadableBy,
} from './Coordinate.js';
export type { Coordinate, CoordinateVersion, PackageCoordinate } from './Coordinate.js';
export type {
  CanonicalInput,
  CanonicalInputSubject,
  CanonicalInputStatement,
  CanonicalInputValue,
} from './InputModel.js';
