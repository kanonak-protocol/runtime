# Publishing the Kanonak runtime libraries

This repo holds the **public, open-source** runtime stack that every generated
Kanonak SDK depends on, so the runtime is **never inlined** into each SDK:

- **`kanonak-canonical`** — the canonical form + content hash (reference
  implementation of `kanonak.org/canonical-form`, `canonicalFormVersion "1"`).
- **`kanonak-codec`** — the generic codec runtime; builds the canonical input
  from typed nodes + an embedded schema, content-addresses via `canonical`, and
  (de)serializes the wire form. **Depends on `canonical`.**
- **`kanonak-expression`** — the deterministic expression runtime
  (`expressionRuntimeVersion "2"`). No cross-dependencies.
- **`kanonak-wire`** — the binary wire kernel for hot-path protocols
  (`wireFormatVersion "1"`). No cross-dependencies.

The machine-readable source of truth for every registry connection is
[`release-targets.yml`](./release-targets.yml). This document is the human guide.

## Identity / naming

One identity (**kanonak**, domain **kanonak.org**) rendered per registry idiom +
the bare lib name (`canonical` / `codec` / `expression` / `wire`):

| Language | Registry | `canonical` | `codec` | `expression` | `wire` |
|---|---|---|---|---|---|
| Python | PyPI | `kanonak-canonical` | `kanonak-codec` | `kanonak-expression` | `kanonak-wire` |
| Rust | crates.io | `kanonak-canonical` | `kanonak-codec` | `kanonak-expression` | `kanonak-wire` |
| TypeScript | npm | `@kanonak-protocol/canonical` | `@kanonak-protocol/codec` | `@kanonak-protocol/expression` | `@kanonak-protocol/wire` |
| C# | NuGet | `Kanonak.Canonical` | `Kanonak.Codec` | `Kanonak.Expression` | `Kanonak.Wire` |
| Java | Maven Central | `org.kanonak:kanonak-canonical` | `org.kanonak:kanonak-codec`, and `org.kanonak:kanonak-codec-jackson` at its version | `org.kanonak:kanonak-expression` | `org.kanonak:kanonak-wire` |
| Go | module proxy | `github.com/kanonak-protocol/runtime/kanonak-canonical/go` | `.../kanonak-codec/go/v3` | `.../kanonak-expression/go` | `.../kanonak-wire/go` |
| Wasm component | GHCR (OCI) | — | `ghcr.io/kanonak-protocol/codec` | — | — |
| Swift | this repo + root `v*` tags | product `KanonakCanonical` | product `KanonakCodec` | — | — |

Every package: `homepage` = `https://kanonak.org`, `repository` =
`https://github.com/kanonak-protocol/runtime`, license **Apache-2.0**.

**The Wasm component is codec-only** (the 7th codec port). It has no
language-native registry — the Component-Model ecosystem distributes via OCI
artifacts — so it ships as a wkg-format Wasm OCI Artifact on GHCR, tagged with
the codec version (native `codec@X.Y.Z` and `codec:X.Y.Z` are one coordinated
release). Fetch: `wkg oci pull ghcr.io/kanonak-protocol/codec:<ver> -o codec.wasm`.

**Swift has no central registry.** SwiftPM resolves a public git URL against
ROOT semver tags, so a Swift release IS a root `v<ver>` tag (one version
covers both products, behind the root `Package.swift`) — pushed by the
`publish-swift` job from `meta.swift_package_version` in
`release-targets.yml`, NEVER manually (the release workflow is the one thing
anyone must remember to run). Idempotent: an existing tag is never touched;
bump `swift_package_version` and re-run for a new release. Root tags
predating `Package.swift` (v0.2.0–v0.4.0) cannot resolve; consumers pin
`from:` the first tag that contains it. Consume:
`.package(url: "https://github.com/kanonak-protocol/runtime", from: "<ver>")`
+ products `KanonakCanonical` / `KanonakCodec`.

## Connection + secrets matrix

Full detail (accounts, registry-side trusted-publisher config, setup steps) is in
`release-targets.yml`. Summary:

| Language | Registry | Auth | GitHub secrets needed |
|---|---|---|---|
| Python | PyPI | OIDC trusted publishing | — (fallback `PYPI_API_TOKEN`) |
| Rust | crates.io | OIDC trusted publishing | — (fallback `CARGO_REGISTRY_TOKEN`) |
| TypeScript | npm | OIDC + `--provenance` | — (fallback `NPM_TOKEN`) |
| C# | NuGet.org | OIDC trusted publishing | — (fallback `NUGET_API_KEY`) |
| Java | Maven Central | Portal token + GPG | `MAVEN_CENTRAL_PASSWORD`, `MAVEN_GPG_PRIVATE_KEY`, `MAVEN_GPG_PASSPHRASE` (+ var `MAVEN_CENTRAL_USERNAME`) |
| Go | module proxy | none | — |
| Wasm | GHCR (OCI) | ambient `GITHUB_TOKEN` (`packages: write`) | — |
| Swift | this repo (root `v*` tags) | none | — |

**Recommended-path secret set (OIDC for PyPI/crates/npm/NuGet):**
`MAVEN_CENTRAL_PASSWORD`, `MAVEN_GPG_PRIVATE_KEY`, `MAVEN_GPG_PASSPHRASE` (Maven
only). `NUGET_API_KEY` only if you skip NuGet OIDC.

**Variables (readable, not secret):** `NUGET_USER` (= `kanonak-oss`) and
`MAVEN_CENTRAL_USERNAME` (the Sonatype token username).

**All publish jobs run in the `production` GitHub environment** — configure each
trusted publisher (PyPI/crates/npm/NuGet) with environment `production` so the
OIDC claim matches, and optionally add a required-reviewer rule to gate releases.

With OIDC, you configure a **trusted publisher on the registry** (pointing at
`kanonak-protocol/runtime` + the release workflow) instead of storing a token —
see each target's `registry_side_config` in `release-targets.yml`.

**Stored tokens expire — and the workflow knows it.** npm granular access
tokens and crates.io tokens have lifetimes; a secret that published one release
can be dead by the next (2026-09-22: `NPM_TOKEN` and `CARGO_REGISTRY_TOKEN`,
both fine on 2026-08-15, were rejected — npm answers a dead token with an E404
on PUT, crates.io with "403 authentication failed" — and the run had already
moved PyPI/Maven/Go/NuGet/GHCR/Swift to the new version, so release-audit
reported the parity break). The `publish-typescript` and `publish-rust` jobs
therefore VALIDATE a stored token (`npm whoami`, `GET /api/v1/me`) before
trusting it and fall back to OIDC with a `::warning::` when it is rejected. A
stale secret can degrade to the keyless path, never fail a release by itself —
but only once the trusted publisher IS configured on the registry. Delete the
secret when you see the warning; the bootstrap is over.

## Credential preflight — where to go when it fails

`preflight-credentials` runs before any publish job (dry runs too) and every
Monday on the schedule. It asks each registry whether it will accept the
credential the workflow is about to use, and each failure names the fix. On
the schedule a failure opens (or updates) the issue **"Release credentials
need attention"** (label `release-credentials`) and a clean run closes it —
so the issue is open exactly while a release would fail. Stored tokens
expire; this is the only reminder.

| Check | Where to go | What to do |
|---|---|---|
| npm trusted publisher (per package) | `https://www.npmjs.com/package/@kanonak-protocol/<pkg>/access` → Trusted Publisher | GitHub Actions: org `kanonak-protocol`, repo `runtime`, workflow `release.yml`, environment `production`. Then delete `NPM_TOKEN`. |
| npm `NPM_TOKEN` (fallback) | https://www.npmjs.com/settings/~/tokens/granular-access-tokens/new | Publish rights on `@kanonak-protocol`; note the expiry; update the secret. |
| crates.io Trusted Publishing (per crate) | `https://crates.io/crates/<crate>/settings` → Trusted Publishing | GitHub: owner `kanonak-protocol`, repo `runtime`, workflow `release.yml`, environment `production`. Then delete `CARGO_REGISTRY_TOKEN`. |
| crates.io `CARGO_REGISTRY_TOKEN` (fallback) | https://crates.io/settings/tokens/new | Scope publish-update; note the expiry; update the secret. |
| PyPI trusted publisher (per project) | `https://pypi.org/manage/project/<project>/settings/publishing/` | GitHub: owner `kanonak-protocol`, repo `runtime`, workflow `release.yml`, environment `production`. |
| NuGet trusted publishing | https://www.nuget.org/account/trustedpublishing (signed in as `NUGET_USER`) | Policy: owner `kanonak-protocol`, repo `runtime`, workflow `release.yml`, environment `production`; account needs push rights on `Kanonak.*`. |
| Maven Central portal token | https://central.sonatype.com/account → Generate User Token | Update variable `MAVEN_CENTRAL_USERNAME` and secret `MAVEN_CENTRAL_PASSWORD`. |
| Maven GPG key (expiry + passphrase) | https://central.sonatype.org/publish/requirements/gpg/ | `gpg --edit-key <KEYID> expire`, re-send to `keyserver.ubuntu.com`, re-export the private key into `MAVEN_GPG_PRIVATE_KEY`; passphrase → `MAVEN_GPG_PASSPHRASE`. Warns at < 60 days. |

Secrets and variables: https://github.com/kanonak-protocol/runtime/settings/environments
(environment `production` → Environment secrets) and
https://github.com/kanonak-protocol/runtime/settings/variables/actions.

## Release pipeline

- **Trigger:** tag `v<semver>` (or manual dispatch); default a **dry run**, set
  `publish=true` to push.
- **Order (always):** `canonical` → wait for the index → `codec`, per language.
  `expression` and `wire` have no cross-dependencies and ride the same pipeline
  in any order.
- **Gating:** the per-language **conformance tests against `*/vectors/`** must
  pass before publish — that's what guarantees a byte-identical content address
  across all six languages.
- **OIDC workflow permissions:**
  `permissions: { id-token: write, contents: read, attestations: write }`
  (job-level overrides: `publish-go` takes `contents: write` to push tags;
  `publish-wasm` takes `packages: write` to push the GHCR artifact).
- **Versions are immutable;** bump the manifests before a real release.

## The 1.x compatibility gate

From 1.0.0 every member makes one promise: **within a major, a newer runtime
works with code generated against an older one.** A generated SDK declares a
floor (`^1.0.0`), never a pin, and SDKs generated across many releases share
one dependency graph. NuGet and Maven load a single runtime version for a whole
application, so the promise is binary as well as source compatibility.

The pipeline checks the promise; nobody has to remember it.
[`.github/scripts/release_plan.py`](./.github/scripts/release_plan.py) compares
each member's declared version with its **last release** (the highest
`kanonak-<member>/go/v*` tag) and says what the release may carry. That tag
is the release record, so `publish-go` pushes it only after every registry's
publish job succeeded; if one fails, Go waits for the re-run.

| Declared vs last release | Allowed | Below 1.0.0 |
|---|---|---|
| same version | nothing (nothing releases) | same |
| patch | fixes: no API addition, no break | additions, no break |
| minor | additions, no break | anything (the minor is the incompatible line) |
| major | anything | — |

Every test job then checks its language against the published baseline. A
change beyond what the version allows fails the job, and publishing never
starts:

| Language | Check |
|---|---|
| Rust | `cargo semver-checks` against crates.io, at the allowed release type |
| Go | `apidiff` between the module at its release tag and now; an addition needs a minor |
| Python | `griffe check` against the release tag; the API is each package's `__all__` |
| TypeScript | `.github/scripts/ts_api_compat.mjs`: the compiler checks every published export against the built candidate |
| C# | .NET package validation (ApiCompat) against NuGet, source and binary |
| Java | `japicmp` against Maven Central, source and binary. A run completing a release Maven Central never received is gated against the version it serves (with a warning) |
| Swift | `swift package diagnose-api-breaking-changes` against the last root tag (the `compat-swift` job, in `test-swift`'s image) |

Preflight adds the two rules no toolchain is needed for:

- **Frozen vectors.** A vector case published in a release never changes
  within a major. Cases may be added (and renamed with identical content),
  never edited or removed. New expectations go in new cases. Since every port
  runs the same vectors, this freezes behaviour in all of them at once.
- **The Swift release train.** The root `v*` tag covers all four products, so
  its version is derived: a major if any member released a major, a minor if
  any added, else a patch. `swift_package_version` must equal the derived
  value.

A breaking change is still possible: release a new major. In Go that also
means a `/vN` module path, which changes every generated import, so batch
breaking changes.

## The cold-start contract (WE WILL FORGET — the machinery remembers)

The workflow is the ONLY release path. There are **no manual steps**, no
required context beyond this repo, and **any run is safe at any time** —
including re-running `publish=true` on an already-released state. Every stage
is idempotent against its registry's AUTHORITATIVE source, because read-side
pre-checks provably lag fresh publishes (both bit us on 2026-07-03):

| Registry | Idempotency mechanism |
|---|---|
| PyPI | `skip-existing` (server-side) |
| crates.io | pre-check against crates.io's own API (same system as the write path) |
| npm | `npm view` pre-check (replica, optimization only) + the registry's E403 "cannot publish over previously published versions" treated as already-published |
| NuGet | `--skip-duplicate` (server-side) |
| Maven Central | repo1 pre-check (mirror, optimization only) + on failure the Portal **status API** is queried and a duplicate deployment is treated as already-published |
| Go | `publish-go` job: tag exists → skip (tags are immutable once proxied) |
| GHCR (Wasm) | authenticated manifest pre-check → skip existing tag (release tags are immutable by discipline; the auth means the check works even before the visibility flip) |
| Swift | `publish-swift` job: root `v<ver>` tag exists → skip (immutable once resolved; bump `swift_package_version` for a new release) |

**Go has no registry.** A release IS the git tag
`kanonak-<member>/go/v<version>` (from `meta.go_module_versions` in
`release-targets.yml`) — pushed by the `publish-go` job, never by hand.
GitHub Releases are irrelevant; `proxy.golang.org` fetches the tag on first
`go get` and caches it **forever** (never move/reuse a tag). A missing tag is
*silent* drift — consumers get unpinned pseudo-versions with no error — which
is why the audit below hard-fails on it.

**Every publish run ends with `release-audit`:** it derives each member's
expected versions from the committed manifests (repo state is the only
memory) and checks all six registries + Go tags. Authoritative sources
missing = red, with the exact thing to check in the error. Mirror-backed
reads (npm replicas, NuGet CDN, repo1) may report **PENDING** shortly after a
fresh publish — that is lag, not failure; re-run later and the audit goes
all-OK. When something fails mid-release, fix the cause and **re-run the
whole workflow** — never hand-finish a partial release.

## One-time setup checklist (per `release-targets.yml`)

1. Reserve names: PyPI (`kanonak-canonical`/`kanonak-codec`/`kanonak-expression`/`kanonak-wire`),
   crates.io (same), NuGet `Kanonak.*` prefix, npm org `@kanonak-protocol`, Sonatype `org.kanonak`.
2. Configure trusted publishers (PyPI, crates.io, npm, NuGet) → repo + `release.yml` + environment `production`.
3. Create a **`production` GitHub environment** (Settings → Environments; optionally add required reviewers to gate publishing).
4. Create the Maven secrets (`MAVEN_CENTRAL_*`, `MAVEN_GPG_*`). PyPI/crates/npm/NuGet are keyless via OIDC.
5. Go: push subdir tags `kanonak-canonical/go/vX.Y.Z` then `kanonak-codec/go/vX.Y.Z`
   (no infra; canonical first); `kanonak-expression/go/vX.Y.Z` and
   `kanonak-wire/go/vX.Y.Z` any time.
6. GHCR (Wasm): nothing before the first release. **After the first publish**,
   set the org package `ghcr.io/kanonak-protocol/codec` to **Public** (org →
   Packages → codec → package settings) — anonymous `wkg oci pull` is the
   acceptance bar, and `release-audit` checks it anonymously and hard-fails
   until the flip is done.
