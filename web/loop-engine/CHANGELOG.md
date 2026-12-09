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

## Unreleased (wave 2)

- **Compatibility report (WP-07).** `compat.js` evaluates per axis (LOOP_COMPATIBILITY_CONTRACT §2) and
  `compatibilityReport(def, profile, opts)` emits the loop-compatibility-report.schema.json shape (`reportId`,
  `packageDigest`, ten `axisOutcomes` with §11 remediation types, `overallOutcome`, the §10 `cacheKey`, `evaluatedAtUtc`).
  The schema and its fixtures are copied from Fonebrew `a7e64b1` and embedded as `loopCompatibilityReportSchema`.
  `evaluateCompatibility` keeps its flat fields and adds `overallOutcome`, `axisOutcomes`, `engineVersion`,
  `phoneAuthoritative`; it now also reads a package manifest's `engineVersionRange` (`opts.manifest`).
  **Behaviour change (finding parity-14):** an engine outside the loop's declared range is `BLOCKED` (remediation
  `UPDATE_APP`, or `REBUILD_PACKAGE` when the engine is too new), not `UNSUPPORTED`; only an unparseable range or bound
  is `UNSUPPORTED`. `profileFromServers` defaults `engineVersion` to `ENGINE_VERSION` (was `'1.0.0'`) and takes
  `authoritative`, `distributionFlavor`, `deviceOsProfile`, `policy`, `policyDigest`. A profile that is not the
  installing phone gives a report labelled `preview: true, phoneAuthoritative: false`, which deliberately fails the
  schema (§6). Owner decision D4: the LOOP-COMPAT-SCHEMA/ENGINE/NODE/CAPABILITY/BINDING names (plus the new
  LOOP-COMPAT-DISTRIBUTION) are ratified as aliases of LOOP-COMPAT-003..008 in
  `contracts/loops/loop-validation-rules.v1.1-compat.proposed.json`. New exports: `compatibilityReport`,
  `parseEngineRange`, `satisfiesEngineRange`, `deviceOsProfileIssue`, `COMPAT_AXES`, `COMPAT_CODES`,
  `REMEDIATION_TYPES`, `ENGINE_RANGE_GRAMMAR`, `COMPAT_REPORT_SCHEMA_VERSION`, `loopCompatibilityReportSchema`.
  `jsonschema.js` now enforces `contains` and `maxItems`. Corpus: 37 `compat` vectors (new kind handler).
- **Library and import pipeline (WP-11).** `library.js` imports in the LOOP_IMPORT_ACTIVATION_CONTRACT §3 stages: parse
  with the size cap, `scanPackage` over the whole file (all-or-nothing, `REJECTED_UNSAFE`), rule validation without the host
  step kinds (`REJECTED_POLICY`), `evaluateCompatibility` against the library's profile (from `profile`, or derived from
  `kinds` by `profileFromKinds`; `BLOCKED`/`UNSUPPORTED` stop at `BLOCKED_INCOMPATIBLE`, `DEGRADED` is installed and
  `checkRun()` hands back the loop `withoutUnavailable`), a preview, then install. An installed definition is stored as it
  came (its provenance and loopId are never rewritten), with its semantic digest, its definition package digest, a
  schema-valid LoopInstallation record (INSTALLED, unsigned: `IMPORTED_UNSIGNED_NARROWED_GRANTS`) and an activation
  receipt; the importer is a contribution. **Behaviour changes:** a loopId clash is no longer renamed `-2`: the same
  loopId + version + digest is "already installed" (`alreadyInstalled`), other content under the same version is refused
  with `LOOP-ID-002`, another version installs beside (`get(id)` is the newest, `get(id, version)` a given one);
  imported loops are read-only like built-ins (`save()` throws `LibraryError` code `LOOP-ID-002`); the host step-kind
  check runs at `save()` and `checkRun()`, not at import; import no longer sets `provenance.imported` or
  `initiatingPrincipal`. Owner decision D6: built-ins stay read-only and are never seeded; `fork(id, {reason})` (and
  `duplicate`, `draft`) writes a ForkLineage record (loop-fork-lineage.schema.json) with the parent's full release
  identity, the parent's attribution and licence; your loops have the lifecycle `UNUSED -> RUNNING -> RETIRED`
  (`trigger`, `retire`), and only UNUSED loops can be saved (`LIBRARY-NOT-EDITABLE`). Saving a changed loop bumps its
  patch version. `list({query, source, state, category, fits})`; stats are per version. `record()` adds `runId`,
  `semanticVersion`, `semanticDigest`. `exportLoops(defs, {licenses})` replaces a dangling `licenseFileRef` through the
  host map. Owner decision D9: `registry.js` `createRegistryClient(transport)` is the seam for a host-injected registry,
  off by default; the engine has no network code (a test checks the sources). Storage moves to the `loops.v2` key; the
  old `loops` key is read once and migrated (imported rows become installed, read-only loops). New modules `lineage.js`,
  `registry.js`, `sha256.js` (a synchronous SHA-256, so identity is decided inside synchronous calls; equal to
  `digest.js` by test). The ForkLineage and LoopInstallation schemas and fixtures are copied from Fonebrew `a7e64b1`
  (embedded as `loopForkLineageSchema`, `loopInstallationSchema`). Corpus: 6 `roundtrip` vectors (op `library`, new
  kind handler).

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
  Delays past setTimeout's 2^31-1 ms horizon (about 24.8 days) are re-armed in chunks instead of being clamped to 1 ms:
  a 30-day wall budget, a `maxWallMs` override, a huge `timeoutSeconds` or retry backoff no longer fire at once, and
  the wall budget counts as spent only once its real deadline has passed (`longTimeout`, `MAX_TIMER_MS` in
  `graph-runner.js`).
- **Package scan (WP-05).** `package-scan.js` and `scan-patterns.js`: `scanDefinition`, `scanPackage` and helpers for
  `LOOP-PKG-001/002/003/005/006/008`. Not yet called by `library.js` (WP-11).
- **Designer fidelity (WP-06).** The draft's definition is the only source of truth (open and save is the identity),
  new typed undoable operations (`setMeta`, `setBudget`, `setVerification`, `setNodeField`, params, `setGateway`,
  `addSubloop`, `applyProposal`), the PHN-004 connection grammar and structured findings.
- **Wave-1 integration fixes** (after the runtime and corpus verification of the integrated branch):
  - A cancel and the wall-clock budget now end the grace window of a failed or timed-out attempt, the retry backoff
    and a pending decision at once (a `graceSeconds` of 30 made a run uncancellable for 30 s). `timeoutPolicy.graceSeconds`
    is bounded: `validateDefinition` reports a value outside 0..`MAX_GRACE_SECONDS` (60) as a `SCHEMA` ERROR, and the
    runner clamps to 60. The copied v2 schema is not edited (it is a verbatim upstream copy); the bound lives in
    `validate.js`.
  - `validateDefinition` warns (`SCHEMA` WARNING) when a node with an external `sideEffectClass` declares
    `idempotencyMode: PURE`. No registry code is invented (owner decision D4 governs code names).
  - `LoopRun.sideEffectState` is derived from the attempts (`deriveSideEffectState`): an external attempt that was
    dispatched makes it at least `PARTIAL`, including after a throwing `tokenCounter` or a later failure elsewhere.
  - `ctx.emit` / `ctx.reportUsage` from an attempt still running after `done` are dropped (`hook:late` to listeners,
    nothing in the ledger or the totals).
  - New exports `MAX_GRACE_SECONDS`, `deriveSideEffectState`; new handle getter `decisionRequest`. The ledger event
    `decision:unanswered` is gone (see R14 below).
- **Spec decisions on three contradictory vector pairs** (orchestrator ruling at wave-1 integration, recorded in each
  changed vector's `notes`; deliberate spec decisions, not loosened tests). Corpus 1.0.0 is introduced by this same
  unreleased change, so the corrections are folded into 1.0.0 rather than bumping it to 2.0.0.
  - **R13.** Failure-class gating comes first: an error whose class is not in `retryableFailureClasses` is never
    retried, so the run never asks and never enters `WAITING_USER`. `scenario/r13-not-idempotent-destructive-is-not-auto-retried`
    (WP-01) is corrected to that expectation (one invocation, `FAILED_SIDE_EFFECTS_POSSIBLE`, no `WAITING_USER`); the
    new `scenario/r13-not-idempotent-retryable-class-waits-for-the-user` pins the `WAITING_USER` path when the class is
    retryable (a `NOT_IDEMPOTENT` node asks before retrying).
  - **R14.** `ESCALATE_TO_USER` waits in `WAITING_USER` even when no decision listener is attached yet (a host may
    attach later); the wait is cancellable and bounded by the wall-clock budget. The driver no longer answers `fail`
    itself when nobody listens. The same rule applies to the `NOT_IDEMPOTENT` retry question.
    `scenario/r14-escalate-to-user-waits-for-the-user` (WP-01) is kept and now passes;
    `scenario/wp04-r14-escalate-nobody-to-ask` is replaced by a vector asserting the run stays `WAITING_USER` until a
    cancel, with a new twin `...-wall-budget` for the wall-clock bound; `scenario/wp04-r13-not-idempotent-nobody-to-ask`
    now expects the wait to end at its 1 s wall-clock budget (`STOPPED_BUDGET`) instead of an immediate fail.
  - **r3.** Rejecting the passthrough-only cycle at preflight (`LOOP-GRAPH-004`) is the intended driver behaviour.
    `budget/r3-passthrough-cycle-stops` and `budget/r3-passthrough-cycle-yields-to-cancel` are re-targeted at
    runner-level liveness (new scripted-run input `surface: "runner"`, `GraphRunner.run` without preflight), which is
    what they test, with the same expected `STOPPED_BUDGET` / `CANCELLED` within 1 s. Their exit condition is now
    `round > 1000000`: since WP-04 `round` counts passthrough visits, so `round > 3` exits legitimately.
- **Whole-second vectors.** The seven WP-04 vectors that used fractional seconds (rejected as `LOOP-PKG-003` since
  WP-02) are rewritten with whole seconds, with executor delays, `settleWithinMs` and `maxElapsedMs` rescaled so they
  pass for the reason they state; all seven now pass on js, and R14 has passing vectors and unit tests
  (`test/wave1-integration.test.js`).
- `version.js` exports `ENGINE_VERSION` (re-exported by `index.js`); it was a literal `1.0.0` in `index.js`.
- `package.json`: name `@asoc/loop-engine`, version, `exports` and `files`.
- CI: `.github/workflows/web-loop-engine.yml` runs `npm test` on Node 22 (the test script relies on `node --test`
  expanding its glob, which Node 20 does not do). The engine itself still runs on Node 20.
- Docs: README test count and Kotlin mapping corrected; MIGRATION-loop-engine.md marked superseded.

## 1.0.0

- The first web port (LoopDefinition v2 validation, digest, gateways, runner and run driver, ledger, replay,
  loop-config, designer, library, compatibility).
