using System;
using System.Text.RegularExpressions;

namespace Kanonak.Canonical
{
    /// <summary>
    /// One parsed coordinate version — exactly <c>major.minor.patch</c>, decimal
    /// digits with no leading zeros, no signs, no operators.
    /// </summary>
    public readonly struct CoordinateVersion
    {
        public int Major { get; }
        public int Minor { get; }
        public int Patch { get; }

        public CoordinateVersion(int major, int minor, int patch)
        {
            Major = major;
            Minor = minor;
            Patch = patch;
        }
    }

    /// <summary>
    /// Kanonak coordinate parsing — <c>publisher/package[@version]/name</c> (issue #17).
    /// A package's own coordinate, <c>publisher/package@version</c>, is
    /// <see cref="PackageCoordinate"/>'s (runtime#53).
    ///
    /// Two operations, two strictness levels, both pinned by
    /// <c>vectors/coordinate-vectors.json</c>:
    /// <list type="bullet">
    /// <item><see cref="Parse"/> (and the <see cref="VersionlessKey"/> /
    /// <see cref="LocalName"/> conveniences) is STRICT: it throws on anything that
    /// is not a well-formed coordinate rather than returning a plausible-looking
    /// tail. This is the public API a consumer (a generated SDK binding, an
    /// evaluation trace, an error message) uses.</item>
    /// <item><see cref="LenientVersionlessKey"/> is the total, non-throwing
    /// structural variant that carrier routing uses: it reduces a datatype URI to
    /// its versionless key WITHOUT validating the version content, or returns
    /// <c>null</c> when the input does not have the three-segment shape. It exists
    /// so <see cref="CarrierMap.CarrierOf"/> stays total and byte-identical under
    /// canonicalFormVersion "1" — an unparseable datatype URI routes to no carrier
    /// (raw token preserved), never to a guess and never to a crash.</item>
    /// </list>
    ///
    /// No ordering API on purpose: runtime consumers compare coordinates for
    /// equality only. Version ranges, compatibility, and resolution live in the
    /// SDK, not here. <c>#</c> is reserved for embedded resources and rejected by
    /// the strict parser.
    /// </summary>
    public readonly struct Coordinate
    {
        public string Publisher { get; }
        public string Package { get; }
        public string Name { get; }
        /// <summary><c>null</c> for the versionless form (<c>publisher/package/name</c>).</summary>
        public CoordinateVersion? Version { get; }

        public Coordinate(string publisher, string package, string name, CoordinateVersion? version)
        {
            Publisher = publisher;
            Package = package;
            Name = name;
            Version = version;
        }

        /// <summary>Exactly <c>0</c> or a digit run with no leading zero — one version part.</summary>
        private static readonly Regex VersionPartRe = new Regex(@"^(0|[1-9][0-9]*)$", RegexOptions.Compiled);
        internal static readonly Regex WhitespaceRe = new Regex(@"\s", RegexOptions.Compiled);

        /// <summary><c>major.minor.patch</c>, each part a <see cref="VersionPartRe"/> match, or <c>null</c>.</summary>
        internal static CoordinateVersion? ParseVersion(string text)
        {
            string[] parts = text.Split('.');
            if (parts.Length != 3
                || !VersionPartRe.IsMatch(parts[0])
                || !VersionPartRe.IsMatch(parts[1])
                || !VersionPartRe.IsMatch(parts[2])
                || !int.TryParse(parts[0], out int major)
                || !int.TryParse(parts[1], out int minor)
                || !int.TryParse(parts[2], out int patch))
            {
                return null;
            }
            return new CoordinateVersion(major, minor, patch);
        }

        internal static string VersionReason(string text) =>
            $"version '{text}' is not exactly major.minor.patch (digits, no leading zeros)";

        private static FormatException Invalid(string uri, string reason)
        {
            return new FormatException(
                $"Coordinate.Parse: '{uri}' is not a valid Kanonak coordinate ({reason}); " +
                "expected publisher/package[@major.minor.patch]/name");
        }

        /// <summary>
        /// Parse a coordinate <c>publisher/package[@version]/name</c> into its parts.
        /// Throws on malformed input — never returns a plausible-looking tail.
        /// </summary>
        public static Coordinate Parse(string uri)
        {
            if (string.IsNullOrEmpty(uri)) throw Invalid(uri, "empty string");
            if (WhitespaceRe.IsMatch(uri)) throw Invalid(uri, "whitespace is not allowed");
            if (uri.IndexOf('#') >= 0) throw Invalid(uri, "'#' is reserved for embedded resources");

            string[] segments = uri.Split('/');
            if (segments.Length != 3)
                throw Invalid(uri, $"expected exactly 3 '/'-separated segments, got {segments.Length}");
            string publisher = segments[0], middle = segments[1], name = segments[2];
            if (publisher.Length == 0 || middle.Length == 0 || name.Length == 0)
                throw Invalid(uri, "empty segment");
            if (publisher.IndexOf('@') >= 0) throw Invalid(uri, "'@' is only valid after the package name");
            if (name.IndexOf('@') >= 0) throw Invalid(uri, "'@' is only valid after the package name");

            int at = middle.IndexOf('@');
            if (at < 0) return new Coordinate(publisher, middle, name, null);

            string package = middle.Substring(0, at);
            string versionPart = middle.Substring(at + 1);
            if (package.Length == 0) throw Invalid(uri, "empty package name before @");
            if (versionPart.IndexOf('@') >= 0) throw Invalid(uri, "more than one '@'");

            CoordinateVersion? version = ParseVersion(versionPart);
            if (!version.HasValue) throw Invalid(uri, VersionReason(versionPart));
            return new Coordinate(publisher, package, name, version);
        }

        /// <summary>
        /// The versionless canonical key <c>publisher/package/name</c> of a coordinate.
        /// Strict: throws on malformed input.
        /// </summary>
        public static string VersionlessKey(string uri)
        {
            Coordinate c = Parse(uri);
            return c.Publisher + "/" + c.Package + "/" + c.Name;
        }

        /// <summary>The local name of a coordinate. Strict: throws on malformed input.</summary>
        public static string LocalName(string uri)
        {
            return Parse(uri).Name;
        }

        /// <summary>
        /// The TOTAL display accessor — for rendering a coordinate to a human (an
        /// evaluation trace, an error message, a form label), where the string may
        /// not be one the caller constructed and a throw is strictly worse than
        /// showing the raw URI. A valid coordinate displays as its local name;
        /// anything else is returned VERBATIM — never a best-effort tail, so a
        /// full URI where a short name was expected is an honest signal of
        /// upstream malformation. Display uses the STRICT grammar: only a full
        /// parse earns a shortened name (an input the lenient carrier key would
        /// route still displays verbatim).
        /// </summary>
        public static string DisplayName(string uri)
        {
            try
            {
                return Parse(uri).Name;
            }
            catch (FormatException)
            {
                return uri;
            }
        }

        /// <summary>
        /// Total structural reduction to the versionless key, for carrier routing:
        /// three non-empty <c>/</c>-segments required, everything from the first
        /// <c>@</c> in the middle segment discarded WITHOUT validating it (the part
        /// before the <c>@</c> must be non-empty). Returns <c>null</c> for anything
        /// else — never throws.
        /// </summary>
        /// <summary>
        /// Whether whether data whose terms were written at version written can be read by a reader whose schema is at version reader (runtime#28), pinned by readableVectors: a different major is never readable; from 1.0.0 the reader needs a minor at least the writer's (a patch changes no term, so it is not compared); below 1.0.0 the minor is the incompatible line and the reader needs the same minor and a patch at least the writer's.
        /// </summary>
        public static bool IsReadableBy(CoordinateVersion written, CoordinateVersion reader)
        {
            if (written.Major != reader.Major) return false;
            if (written.Major == 0) return reader.Minor == written.Minor && reader.Patch >= written.Patch;
            return reader.Minor >= written.Minor;
        }

        public static string LenientVersionlessKey(string uri)
        {
            string[] segments = uri.Split('/');
            if (segments.Length != 3) return null;
            string publisher = segments[0], middle = segments[1], name = segments[2];
            if (publisher.Length == 0 || middle.Length == 0 || name.Length == 0) return null;
            int at = middle.IndexOf('@');
            string package = at < 0 ? middle : middle.Substring(0, at);
            if (package.Length == 0) return null;
            return publisher + "/" + package + "/" + name;
        }
    }

    /// <summary>
    /// A package's own coordinate, <c>publisher/package@version</c>, as a lock names
    /// a package at a version (runtime#53). The same STRICT grammar as
    /// <see cref="Coordinate.Parse"/>, with no <c>/name</c> and the version required,
    /// pinned by <c>packageParseVectors</c> in <c>vectors/coordinate-vectors.json</c>.
    /// </summary>
    public readonly struct PackageCoordinate
    {
        public string Publisher { get; }
        public string Package { get; }
        public CoordinateVersion Version { get; }

        public PackageCoordinate(string publisher, string package, CoordinateVersion version)
        {
            Publisher = publisher;
            Package = package;
            Version = version;
        }

        private static FormatException Invalid(string coordinate, string reason)
        {
            return new FormatException(
                $"PackageCoordinate.Parse: '{coordinate}' is not a valid Kanonak package coordinate ({reason}); " +
                "expected publisher/package@major.minor.patch");
        }

        /// <summary>
        /// Parse a package's coordinate <c>publisher/package@version</c> into its parts.
        /// Throws on malformed input, on a resource's coordinate (which has a
        /// <c>/name</c>), and on a versionless one.
        /// </summary>
        public static PackageCoordinate Parse(string coordinate)
        {
            if (string.IsNullOrEmpty(coordinate)) throw Invalid(coordinate, "empty string");
            if (Coordinate.WhitespaceRe.IsMatch(coordinate)) throw Invalid(coordinate, "whitespace is not allowed");
            if (coordinate.IndexOf('#') >= 0) throw Invalid(coordinate, "'#' is reserved for embedded resources");

            string[] segments = coordinate.Split('/');
            if (segments.Length != 2)
                throw Invalid(coordinate, $"expected exactly 2 '/'-separated segments, got {segments.Length}");
            string publisher = segments[0], middle = segments[1];
            if (publisher.Length == 0 || middle.Length == 0) throw Invalid(coordinate, "empty segment");
            if (publisher.IndexOf('@') >= 0) throw Invalid(coordinate, "'@' is only valid after the package name");

            int at = middle.IndexOf('@');
            if (at < 0) throw Invalid(coordinate, "no version: a package coordinate states one");
            string package = middle.Substring(0, at);
            string versionPart = middle.Substring(at + 1);
            if (package.Length == 0) throw Invalid(coordinate, "empty package name before @");
            if (versionPart.IndexOf('@') >= 0) throw Invalid(coordinate, "more than one '@'");

            CoordinateVersion? version = Coordinate.ParseVersion(versionPart);
            if (!version.HasValue) throw Invalid(coordinate, Coordinate.VersionReason(versionPart));
            return new PackageCoordinate(publisher, package, version.Value);
        }
    }
}
