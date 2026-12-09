# Changelog: @asoc/loop-engine

The engine version is `ENGINE_VERSION` in `version.js`, equal to `package.json` `version` (a test checks it) and, once
the Kotlin module exists, to the `:loop-engine` Gradle version. The conformance corpus has its own version in
`conformance/loops/VERSION`.

## Versioning rules

- **Major:** any change to an existing conformance vector's `expected` value, to the LoopDefinition v2 contract or the
  frozen registries, or a removed or renamed export.
- **Minor:** new vectors, new kinds, new exports or features, a status flip from `xfail` to `pass`.
- **Patch:** fixes that change no vector and no export.

The corpus `VERSION` follows the same rules for the corpus alone: a changed `expected` is a major bump, added vectors
are a minor bump.

## 1.1.0

Loop-engine wave 1 (WP-01, WP-02, WP-04, WP-05, WP-06; the Kotlin module is WP-10). Not yet released, so the corpus
starts at 1.0.0 with this content.

- **Corpus (WP-01).** Shared conformance corpus `conformance/loops/` (corpus 1.0.0): vector format and schema, one runner
  `test/conformance.test.js` with a kind-to-handler registry (`test/conformance/kinds/`), xfail/unexpected-pass rules,
  per-surface status (`js`, `jvm`, `forge`). The interim runners the other wave-1 packages carried were folded into
  handlers there. Kinds with vectors: canonicalize, semanticDigest, packageContentDigest (new kind), validate,
  packageScan, condition, gateway, params, budget, scenario, replay, editScript.
- **Digests (WP-02).** `canonicalize` is now the pure fb-loop-canon-1 profile: it keeps every key (x and y included),
  sorts on the NFC key by UTF-16 code unit, and throws `CanonicalizationError` (`LOOP-PKG-003`, JSON Pointer) on a
  fractional, non-finite or unsafe number, an NFC key collision, a lone surrogate or a non-JSON value. New:
  `stripExcluded`, `canonicalizationIssues`, `parseCanonicalJson`, `canonicalizeJson`, `packageContentDigest`,
  `normalizePackagePath`, `classifyPackagePath`. `validateDefinition` reports `LOOP-PKG-003` for such numbers.
  **Behaviour change:** a definition with a bare fractional number (money such as `0.05`, or fractional seconds) no
  longer digests or validates; owner decision D2 settles the money representation.
- **Runner and driver safety (WP-04).** Every visit counts towards a visit cap, attempts get their own abort signal and
  a grace window, side-effecting attempts are never retried over, retries are gated by failure class and idempotency,
  `ESCALATE_TO_USER` asks for a decision, hooks are non-fatal, the driver always produces a LoopRun, and an external
  signal cancels every waiting state. `LOOP-GRAPH-004` is an error for passthrough-only cycles. New exports:
  `NotDispatchedError`, `BudgetExhaustedError`, `EXTERNAL_SIDE_EFFECTS`, `YIELD_EVERY_HOPS`, `failureClassOf`,
  `stopCategory`.
- **Package scan (WP-05).** `package-scan.js` and `scan-patterns.js`: `scanDefinition`, `scanPackage` and helpers for
  `LOOP-PKG-001/002/003/005/006/008`. Not yet called by `library.js` (WP-11).
- **Designer fidelity (WP-06).** The draft's definition is the only source of truth (open and save is the identity),
  new typed undoable operations (`setMeta`, `setBudget`, `setVerification`, `setNodeField`, params, `setGateway`,
  `addSubloop`, `applyProposal`), the PHN-004 connection grammar and structured findings.
- `version.js` exports `ENGINE_VERSION` (re-exported by `index.js`); it was a literal `1.0.0` in `index.js`.
- `package.json`: name `@asoc/loop-engine`, version, `exports` and `files`.
- CI: `.github/workflows/web-loop-engine.yml` runs `npm test` on Node 22 (the test script relies on `node --test`
  expanding its glob, which Node 20 does not do). The engine itself still runs on Node 20.
- Docs: README test count and Kotlin mapping corrected; MIGRATION-loop-engine.md marked superseded.

## 1.0.0

- The first web port (LoopDefinition v2 validation, digest, gateways, runner and run driver, ledger, replay,
  loop-config, designer, library, compatibility).
