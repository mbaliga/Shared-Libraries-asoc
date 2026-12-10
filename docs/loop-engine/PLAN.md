Plan from the 2026-12-09 adversarial review. Owner decisions D1-D10 were approved on 2026-12-09 and are recorded, with what is still open for each, in [`DECISIONS.md`](DECISIONS.md). Each work package below carries a status mark (wave 2 integration, branch `claude/loop-engine-wave2`).

# Loop engine: completion and unification plan

Checkouts used: Shared-Libraries-asoc `e0253bb` (web/loop-engine, web/loop-studio, MIGRATION-loop-engine.md); android-ide-core (Fonebrew) `a7e64b1` (core-engine domain/loop, contracts/kotlin, schemas/loops, fixtures/loops, docs/ratified/loops); Alloy `872dbb629` (forge/src/loop is a vendored copy of e0253bb, plus the Forge loop modules). All finding IDs below (runtime-NN, parity-NN, designer-NN, analytics-NN, library-NN, consumers-NN) refer to the verified review findings.

---

## 1. Verdict

The loop engine is two engines plus one copy, and none of them is yet a complete orchestration tool. The JS port (web/loop-engine) is the better-structured core. It has the 17-state machine driven live, typed gateways with priorities and defaults, verifiers, retries and timeouts, record and replay, a designer core with undo, a library and compatibility checks, and 144 passing tests. Forge vendors it byte-for-byte and really does use it. The Kotlin original in Fonebrew runs a different model (BpmnGraph with label conditions). It has the more careful money semantics (StepCost, fail-closed unknown price), the tool and egress gate, the package safety scans and the progress codec, but it has no WAITING_USER, SUSPENDED, retries or verification. No loop file can travel between the two, the condition grammars disagree (`length>3` routes opposite ways), the digests cannot match, and the shared conformance corpus required by LOOP_DUAL_SURFACE_ARCHITECTURE §9/§10 does not exist. The JS runtime has real safety holes:
- a validated passthrough-only cycle hangs the tab (runtime-01);
- timed-out side-effecting attempts are retried concurrently and reported as `sideEffectState NONE` (runtime-02/03);
- budgets are checked only before dispatch and money fails open (runtime-04/05/06).

The headline features the owner asked for are mostly absent:
- **Cost-constrained experiments:** nothing exists beyond Forge's hint fan-out, where each arm gets the full cap.
- **Analytics:** two 100-row localStorage logs joined by a 3-second heuristic.
- **Import and export:** no `.floop`, no BPMN, and no safety scan on JS import.
- **Lineage:** imported loops can be edited in place, and lineage is never recorded.

MIGRATION-loop-engine.md is stale and makes false claims ("line-for-line port", "LoopBudget has only tokens, steps and wall-clock"). Summary: a solid prototype kernel that needs about 20 focused work packages before it can be called the single, competent source.

### Area tables

**Runtime (state machine, runner, driver)**

| Item | Status | Ref |
|---|---|---|
| 17-state table, illegal transitions throw (JS = Kotlin contracts) | solid | parity summary |
| Exclusive gateway priority, default and replay on the happy path | solid | runtime summary |
| Cooperative cancel and in-flight TARGET_STATE_UNKNOWN | solid (JS) | runtime summary |
| Liveness: passthrough or gateway cycles bypass hardCap and never yield | broken | runtime-01 |
| Per-attempt abort on timeout; no concurrent retries | broken | runtime-02 |
| idempotencyMode and retryableFailureClasses honoured; side-effect state | broken | runtime-03 |
| Hook exceptions give a terminal state (never thrown) | broken | runtime-09 |
| Cancel in WAITING_BINDING/AUTHORITY, external signal in SUSPENDED, cancel in backoff | broken | runtime-10 |
| Bounded subloops (depth, child budget) | missing | runtime-11 |
| Parallel and inclusive fork/join | missing (JS); wrong (Kotlin runs 1 of N) | runtime-07 |
| ESCALATE_TO_USER; human-decision intervention records | partial | runtime-14 |
| Terminal reason categories | partial (mislabelled) | runtime-15, parity-10 |
| Condition scope can be spoofed by output fields | broken | runtime-13 |
| Kotlin: WAITING_USER, SUSPENDED, retries, timeouts, verifiers | missing | runtime-16 |
| Tool/egress preflight (RunPlan) | Kotlin only | runtime-16, parity-09 |

**Cost-constrained execution and experiments**

| Item | Status | Ref |
|---|---|---|
| Five budget dimensions (JS) | partial (Kotlin lacks toolCalls) | analytics-12 |
| Post-receipt budget check; wall clock as a hard deadline | missing | runtime-04, analytics-03 |
| Money fail-closed on unknown cost | Kotlin solid; JS and Forge broken | runtime-05, parity-03, consumers-03 |
| Spend from failed or retried attempts counted | broken | runtime-06 |
| One money unit and one pricing path | broken (4 models) | analytics-05/06 |
| Tier recorded explicitly (not inferred from `estimated`) | broken | analytics-07, consumers-04 |
| Pre-flight spend estimate, `ctx.remaining` | missing | analytics-04 |
| Experiment / A-B under one aggregate cap, comparison | missing | analytics-01/08, consumers-05 |
| Counterfactual replay ("would cap X have stopped it?") | missing | analytics-13 |

**Analytics**

| Item | Status | Ref |
|---|---|---|
| Append-only RunLedger, LoopRun record (JS) | partial (no usage on LoopRun) | analytics-11 |
| Persisted run history keyed by runId, version and digest | broken (two stores, 3 s heuristic) | analytics-10, library-07, consumers-06 |
| Rollups per loop, node, model or arm; export | missing | analytics-10 |
| LoopRunSummary (bucketed, result sharing) | missing (contracts only) | analytics-11 |
| Versioned progress events and deltas | Kotlin solid; JS missing | parity-11 |
| Forge displays the limits actually enforced | broken | analytics-09, analytics-14 |

**Designer**

| Item | Status | Ref |
|---|---|---|
| Pure, immutable core with undo (designer.js), used by Forge | solid | designer summary |
| No-op open/save preserves the definition | broken (policies, gateways, IDs, budgets) | designer-01/05/08 |
| Budget, parameter, node-field, gateway, subloop operations | missing | designer-12 |
| Structured findings (code, objectId) through the designer | broken (strings) | designer-13, parity-07 |
| One editing model in the shared repo | broken (studio.js and designer.js) | designer-11, consumers-10 |
| Forge canvas undo for name, objective and defaults | broken | designer-13 |
| PHN-004 connection grammar, AI semantic-diff approval | missing | designer-12 |

**Import / export / formats**

| Item | Status | Ref |
|---|---|---|
| One interchange model (LoopDefinition v2) | broken (BpmnGraph vs v2) | parity-01, designer-02, consumers-01 |
| `.floop` package codec in the shared core | missing (Kotlin only, BpmnGraph inside) | library-01 |
| BPMN 2.0 XML import/export over v2 | missing (Kotlin BpmnArchive is lossy and XXE-open) | designer-09 |
| LOOP-PKG safety scans on every import | Kotlin partial; JS missing | parity-08, designer-10, consumers-07 |
| Canonicalizer conforms to fb-loop-canon-1 (golden 05, fractional rejection) | broken | parity-04, consumers-12, library-09 |
| Semantic digest identical across surfaces | broken | parity-05 |
| Kotlin import trust (signature, container digest, inventory) | broken | designer-03 |
| Compatibility outcome surfaced at import (DEGRADED/BLOCKED) | broken | designer-06, library-04, parity-14 |

**Loop library**

| Item | Status | Ref |
|---|---|---|
| Forge built-ins validate (schema, rules, kinds) | solid | library summary |
| Installed or imported loops immutable; edit creates a fork | broken | library-02 |
| Fork lineage and provenance retention | missing | library-03, designer-07 |
| Identity by digest (re-import does not duplicate) | broken | library-08 |
| Lifecycle, seeding, templates, Distiller in the shared core | missing (Kotlin only, divergent) | library-06 |
| Search, filters, versioning, licence checks | missing | library-10 |
| Marketplace, registry, result sharing | missing (contracts only) | library-05 |

**Single-sourcing and consumers**

| Item | Status | Ref |
|---|---|---|
| Forge vendored copy identical to e0253bb | solid but unguarded | parity-15, consumers-08 |
| Engine tests in any CI | missing | consumers-08 |
| Shared conformance corpus | missing | parity-17 |
| Kotlin `:loop-engine` module | missing (plan only, stale) | consumers-11, parity-13 |
| Package versioning, ENGINE_VERSION | broken (literal 1.0.0) | consumers-09, parity-14 |
| Licence labels | broken (Forge labels the Apache engine PolyForm) | consumers-13 |
| Shipped Forge loops match their generator | broken (4 stale) | consumers-14 |

---

## 2. Target architecture

### 2.1 What is the single source

Shared-Libraries-asoc is the only place where loop semantics are defined. It holds three things:

1. **The contract.** LoopDefinition v2 plus the frozen registries (canonicalization.v1, semantic-digest.v1, loop-validation-rules.v1, capability ids, floop-container-format.v1), moved from android-ide-core/schemas/loops into `contracts/loops/` in the shared repo, with Fonebrew keeping a read-only copy synced by script (or a symlink through the submodule). New registry entries go through docs/ratified/loops/AMENDMENTS.md in Fonebrew (the ratification home) and are mirrored.
2. **The reference implementation: `web/loop-engine` (JS, dependency-free ES modules).** It is the most complete behaviourally and is already consumed. Every semantic change lands here first, with conformance vectors.
3. **The conformance corpus: `conformance/loops/`.** Golden JSON vectors `{id, kind, input, expected, notes?}`. Every implementation runs every vector, and an unknown `kind` fails the run. This is what LOOP_DUAL_SURFACE_ARCHITECTURE §10 makes binding: "need not share code, but they MUST share the golden vectors". FB-RAT-WEB-010 (one compiler for both) is still PROPOSED, so two implementations plus one corpus is the lawful design.

**One model.** LoopDefinition v2 is the only runtime and interchange model on both surfaces. BpmnGraph becomes a legacy and presentation adapter (BPMN 2.0 XML import/export, Fonebrew's on-disk `.bpmn` read path). `asoc.loops` bundles become read-only legacy input. The exchange unit is the `.floop` package (frozen container layout, plus a JSON-document form `.floop.json` = `{manifest, files:{"definition.json": <v2>, ...}}`) carrying a v2 `definition.json`; `definition.bpmn` is optional, derived and digest-excluded.

**Module layout of web/loop-engine after this plan.** Existing files keep their names; new files are listed below. All runtime data, such as the scan pattern registry, ships as `.js` modules, because tools/vendor-loop-engine.mjs copies only `*.js`.

| File | Owns |
|---|---|
| `digest.js` | `canonicalize` (pure fb-loop-canon-1), `semanticDigest`, `packageContentDigest` |
| `conditions.js`, `gateway.js` | One condition grammar (fb-cond-1), one gateway policy with reasons |
| `budget.js` (new) | Money `{amountMinor, currency}`, StepCost `{free, priced, unknown, notMeasured}`, limits (definition ∩ override ∩ pool), the check function, `ctx.remaining` |
| `pricing.js` (new, split from ledger.js) | PricingBook (explicit vs placeholder), `priceStep(usage, tier, book) -> StepCost` |
| `graph-runner.js`, `run-driver.js`, `states.js` | Runtime |
| `subloop.js` (new) | Bounded child runs |
| `package.js` (new) | `.floop.json` codec, inventory and digests |
| `package-scan.js` (new), `scan-patterns.js` (new) | LOOP-PKG-001/002/003/005/006/008 |
| `bpmn.js` (new) | v2 <-> BPMN 2.0 XML with a safe, DOCTYPE-rejecting parser |
| `bpmngraph.js` (new) | Legacy Fonebrew BpmnGraph JSON -> v2 mapper |
| `designer.js` | The only editing model |
| `library.js` | Installed and draft store, lineage, import pipeline |
| `lineage.js` (new) | Fork records, semantic diff |
| `compat.js` | Schema-shaped compatibility report |
| `runs.js` (new) | RunRecord, store interface, aggregations, JSON/CSV export |
| `summary.js` (new) | LoopRunSummary with bucketing |
| `progress.js` (new) | RunProgress v1 events and JSONL codec |
| `experiment.js` (new) | Arms × trials under a shared budget pool, comparison |
| `templates.js` (new) | Reference patterns and TopologyBuilder |
| `version.js` (new) | ENGINE_VERSION, checked against package.json |

**Apps supply only:** executors (model calls, typed geometry ops in Forge, tools in Fonebrew), step kinds (designer palette), price inputs, a run-record store implementation (localStorage or Room), and screens. No app computes cost, budgets, gateway choices, digests, run states or history semantics itself.

### 2.2 Kotlin `:loop-engine` JVM module

- Location `shared-libraries-asoc/loop-engine/`, coordinate `com.asystemofcells:loop-engine`, plain `kotlin("jvm")`, `jvmToolchain(17)`, the only dependency `kotlinx-coroutines-core` (plus a test-only JSON reader, since org.json is Android-only; use a tiny in-module JSON parser so main code stays dependency-free). Added to settings.gradle.kts and to `.github/workflows/ci.yml` next to `:search-core:test`.
- **Retarget to v2 directly (MIGRATION option 2), not a mechanical BpmnGraph move first.** Moving BpmnGraph-based GraphRunner into the shared repo would single-source the wrong model and then require a second migration. Instead:
  - Contracts: move `contracts/kotlin/LoopRuntimeContracts.kt`, the v2 definition types from `LoopDefinitionContracts.kt` and the refs from `CommonContracts.kt` into `com.asystemofcells.loop.contracts`. Fonebrew keeps `typealias` files under `dev.fonebrew.contracts.loops` for one release.
  - Engine: a Kotlin port of the JS reference, file for file (Canonical, Digest, Conditions, Gateway, Budget, Pricing, GraphRunner, LoopRunDriver, Validate, Package, PackageScan, Bpmn, BpmnGraphMapper, Ledger projection, Progress codec, Summary), written against the corpus, not against the old Kotlin tests.
  - `Generator` (`fun interface`) moves as the base of the v2 executor; `dev.fonebrew.domain.council.Generator` becomes a typealias.
- Fonebrew-only pieces stay app-side as adapters: LoopStore and LoopSyncRepo (persistence), the ledger adapter `StepUsage -> LedgerEntry` (domain/ledger is not moved), the MessageNode run-log adapter, HttpRequestTool and LoopTool executors, UI presenters and authoring/*. RunPlan's egress model moves into the shared core as a capability-scoped TYPED_TOOL preflight (JS and Kotlin), and Fonebrew supplies the tool registry.

### 2.3 Versioning, pinning and consumption

- `web/loop-engine/package.json`: name `@asoc/loop-engine`, a semver `version`, an `exports` map, a `files` list. `version.js` exports `ENGINE_VERSION`, and a test asserts it equals package.json `version`. `CHANGELOG.md` gets rules: any change to an existing vector's `expected` or to the contract is a major bump; new vectors or features are minor. `:loop-engine` Gradle version = the same number. `conformance/loops/VERSION` records the corpus version, and both runners print it.
- **Fonebrew** consumes through its existing submodule `./shared-libraries` (pinned 6da7796 today) plus `includeBuild("shared-libraries")`, with an explicit substitution for `com.asystemofcells:loop-engine`. It bumps the pin per release. Fonebrew CI runs `:loop-engine:test` (the corpus included) through the included build.
- **Forge** keeps "consumed by copying" (no npm, no backend: Alloy rules). tools/vendor-loop-engine.mjs is extended to:
  - copy `*.js` plus `conformance/loops/**` into `forge/src/loop/` and `forge/test_fixtures/loop-conformance/`;
  - write `VENDORED.md` with the SHA, the package version and a sha256 manifest of every copied file minus its header.
  A Forge test (`test_loop_vendor.mjs`) recomputes the manifest, and `test_loop_conformance.mjs` runs the corpus against `src/loop`. Both go in the `npm test` script.
- Drift guard: the shared repo stores `contracts/loops/UPSTREAM.md` (the Fonebrew commit the registries came from). Once Fonebrew's domain/loop is retired into adapters, there is nothing left to drift.

### 2.4 Migration of Fonebrew domain/loop

| Fonebrew file | Destination |
|---|---|
| GraphRunner, LoopRunDriver, LoopBudget (StepCost/StepPricing), LoopParams, ConditionEvaluator, RecordingGatewayPolicy, RunProgress, RunProgressCodec, RunView (reducer), RunSummary text rules, RunPlan (egress model), LoopConfig | Replaced by `:loop-engine`. Fonebrew files become typealiases or thin adapters for one release, then are deleted. |
| GraphRunLedger, GraphRunLog | Split: neutral projection in `:loop-engine`, a LedgerEntry / MessageNode adapter in Fonebrew |
| LoopPackageCodec, LoopImportPresenter, LoopInstallationDriver | Codec and scan to `:loop-engine` (Package, PackageScan); presenter and driver stay as UI and state, calling the shared pipeline |
| LoopCatalog*, LoopTemplateCatalog, Distiller (TopologyBuilder half) | Catalogue data and builder to the shared `templates`; DocumentExtract and the LLM distilling stay |
| BpmnArchive, LoopStore, LoopSyncRepo | Stay. LoopStore keeps reading `bpmn` rows (legacy read path) and writes a v2 `definition` column; BpmnArchive becomes an adapter over the shared Bpmn (or is deleted after the read-path migration) |
| authoring/*, GraphEdit, ui/loops/* | Stay; they edit a v2 draft through the shared designer semantics (edit-script vectors) |

The legacy read paths in Fonebrew CLAUDE.md ("aarso/" layout, `aarso-tree`, BPMN namespace `https://aarso.dev/bpmn`, existing `.floop` packages) must keep loading. Every BPMN and BpmnGraph reader is legacy-read; writers emit only the new format.

### 2.5 Forge re-vendoring and adoption

After waves 1-3, Forge re-vendors once per milestone and deletes its re-implementations:
- `usageOf`, `est` and `prices{inPerM,outPerM}` in design-loop.js are replaced by `pricing.js` and StepCost.
- runVariants becomes `runExperiment`.
- loop-activity.js `loopact` becomes a view over `runs.js`, with a one-time migration of old rows.
- The hard-coded `engineVersion: '1.0.0'` becomes `ENGINE_VERSION`.
- The maxRounds step-formula hack becomes the engine round bound.
- The import file picker accepts `.floop.json`, `.bpmn` and `.loop.json` through `library.importAny`.

---

## 3. Work packages

Conventions for all packages:
- One branch and one PR per package, in a separate git worktree.
- Every package adds its vectors under `conformance/loops/<kind>/` in its own files. Files written by WP-01 with `"status": "xfail:WP-NN"` are flipped to `pass` by the owning package. This is the only expected file overlap: one field per vector.
- `web/loop-engine/index.js` is shared. Each package appends its own export line and never rewrites others.
- Tests: `cd web/loop-engine && npm test` must stay green, along with `node --test web/loop-studio/*.test.js` if present and the conformance runner.
- What must NOT change, across all packages:
  - The engine never makes network calls, holds keys or emits telemetry (Alloy and Fonebrew binding rules).
  - The engine stays dependency-free in JS; JVM code depends only on coroutines.
  - Existing `.loop.json`, `asoc.loops` and Fonebrew `.bpmn` / `.floop.json` files keep loading (read paths are never removed).
  - No vector `expected` value is edited to make a failing implementation pass.

### Wave 1 (no dependencies; start in parallel)

**WP-01 Conformance corpus, CI, packaging hygiene.** Repo: shared-libraries-asoc.
- **Status (2026-12-09, wave 2 integration):** done (wave 1). Left: the `loopConfig` kind still has no vectors; the provisional `SCHEMA` corpus code is not yet a registry code (D4); no Forge corpus runner yet (WP-19), so `forge` statuses that follow `js` are unverified. R10/R19 replay, which had no owner, were done by WP-16.
- Files: `conformance/loops/README.md`, `conformance/loops/vector.schema.json`, `conformance/loops/VERSION`, `conformance/loops/{canonicalize,semanticDigest,validate,packageScan,condition,gateway,params,budget,scenario,replay,ledger,loopConfig,compat,roundtrip,progress,editScript,experiment,summary}/` (start with the first eight populated); `web/loop-engine/test/conformance.test.js` (runner with a kind→function registry; an unknown kind fails); `web/loop-engine/version.js`; `package.json` (name, version 1.1.0, exports); `CHANGELOG.md`; `.github/workflows/web-loop-engine.yml` (setup-node 20, `npm test`); README.md and MIGRATION-loop-engine.md corrections (125/143 to the real count, remove "line-for-line", the LoopBudget money claim, the conditions.js→ConditionGatewayPolicy mapping; MIGRATION marked superseded by this plan); `contracts/loops/UPSTREAM.md`.
- Content:
  - Import Fonebrew's 6 canonicalization golden vectors (05 xfail:WP-02).
  - Every fixtures/loops/loop-definition.v2 valid, invalid and adversarial file as `validate` vectors with the exact `{code, severity, objectId}` set.
  - fixtures/loops/loop-package-manifest/adversarial as `packageScan` (xfail:WP-05).
  - Every row of ConditionEvaluatorTest as `condition` vectors (xfail:WP-03).
  - The runtime repros r1-r4 and R1-R19 rewritten as `scenario` and `budget` vectors with scripted executors, with xfail owners per finding.
- Acceptance:
  - The runner executes every vector; xfail vectors must fail, and a passing xfail is reported as "unexpected pass" and fails.
  - The CI workflow is green on the PR.
  - A test asserts ENGINE_VERSION === package.json version.
  - index.js exports ENGINE_VERSION from version.js.
- Must not change: engine runtime behaviour.

**WP-02 Canonicalizer and digests.** Repo: shared-libraries-asoc. Files: `web/loop-engine/digest.js`, `validate.js` (only the LOOP-PKG-003 numeric rule), `test/digest.test.js`, vectors `conformance/loops/canonicalize|semanticDigest/*`.
- **Status (2026-12-09, wave 2 integration):** done (wave 1). Left: the packageContentDigest tuple form awaits ratification; fixture valid/01 (cost 0.05) still fails until the D2 contract amendment (`validate/wp02-fixture-valid-01` xfail D2). The six Forge built-in digests are now pinned outside the corpus (`test/forge-builtins.test.js`, D5).
- **Status (2026-12-10, wave-2 fixes integrated, engine 2.0.0, corpus 3.0.0):** done. Fixture valid/01 is amended to `amountMinor` 5 USD (w2fix-b, D2) and `validate/wp02-fixture-valid-01` passes on js and jvm (forge xfail:WP-19). Left: the packageContentDigest tuple form awaits ratification.
- Split `canonicalize(value)` (NFC keys and strings, sort on the NFC key, reject non-integer numbers with `CanonicalizationError{code:'LOOP-PKG-003', path}`, keep x/y) from `semanticDigest(def)` (strip presentation, layout, x, y, notes, then canonicalize, then SHA-256; returns `{digest, version:'fb-semantic-digest-1'}`). Add `packageContentDigest(files)` per floop-container-format.v1.
- Acceptance:
  - All 6 Fonebrew canonicalization vectors pass byte for byte (05 flips).
  - A fractional number throws or produces an ERROR finding.
  - Layout-only edit pairs give equal digests; a semantic edit gives a different one.
  - validateDefinition emits LOOP-PKG-003 for a fractional number; `threshold: 7.5` via setDefaults now fails validation (library-09).
  - Forge's six loops (integer amounts) still validate.
- Must not change: the digest of definitions without fractional numbers or excluded keys. Add a vector pinning the Forge built-ins' current digests, unless golden 05 proves them wrong, which happens only if they contain nested x/y keys.
- Fixture `valid/01-minimal-linear-loop.json cost.amount 0.05` depends on owner decision D2. Until it is decided, mark the vector xfail with the reason.

**WP-03 Condition grammar and gateway policy.** Repo: shared-libraries-asoc. Files: `conditions.js`, `gateway.js`, `validate.js` (only LOOP-GRAPH gateway rules: an empty condition in `outcomes` is an error; parallel or inclusive gateway markers are refused, see WP-14), tests, vectors `condition/*`, `gateway/*`.
- **Status (2026-12-09, wave 2 integration):** done (wave 2). 52 vectors flipped to pass, 51 added; the typed half of fb-cond-1 is on the JVM too (WP-17). Left: the unknown-root check is not wired into `validateDefinition` (v2 nodes declare no output-field list).
- Grammar fb-cond-1, pending owner decision D1 (recommended):
  - the typed expression language plus the Kotlin closed set as sugar with identical meaning: `approved`, `!approved`/`not approved`, `contains(x)`, `contains-ci(x)`, `equals(x)`, `equals-ci(x)`, `startsWith(x)`, `startsWith-ci(x)`, `length>N`, `length<N`, `is-empty`, `is-not-empty`;
  - case-sensitive unless `-ci`; `equals` and `startsWith` trim; length counted in code points; 64 KiB input cap;
  - the `startsWith` case inconsistency fixed;
  - `check()` rejects unknown root identifiers (no silent `length` path);
  - reserved roots `params`, `usage`, `round`, `output` and `text` resolve before output fields, so output fields are reachable as `output.x` (runtime-13);
  - `def.conditionLanguage` (default `fb-cond-1`) is recorded by the designer.
- Gateway: `conditionGatewayPolicy` returns `{edgeId, reason}`; no first-edge fallback; RecordingGatewayPolicy stores the reason (parity-06).
- Acceptance:
  - Every ConditionEvaluatorTest row passes.
  - The `length>3` divergence vector passes.
  - The S2 spoof vector routes by real params.
  - Forge's expressions (`hardPassed && reviewsOk && (skipped || score >= threshold)`) still evaluate identically (vector).
  - A gateway with an empty-condition outcome is a LOOP-GRAPH-003 error.
- Must not change: the meaning of any expression currently valid in Forge loops.

**WP-04 Runner and driver safety.** Repo: shared-libraries-asoc. Files: `graph-runner.js`, `run-driver.js`, `states.js` (no table changes), tests, vectors `scenario/*` for runtime-01/02/03/09/10/14/15.
- **Status (2026-12-09, wave 2 integration):** done (wave 1, with the e9249bf rulings on R13, R14 and r3: r3 is refused at preflight by LOOP-GRAPH-004 and its runner-level vectors pass). No WP-04 xfail remains.
- Liveness: every node visit (passthrough and gateway included) counts against `visitCap = hardCap*4` plus a per-node visit cap. Wall clock and cancellation are checked each iteration, and `checkpoint()` yields a macrotask every 64 hops. `round` counts passthrough visits. validate LOOP-GRAPH-004 rejects cycles made only of passthrough or gateway nodes (that one rule in validate.js; coordinate with WP-03 by giving each its own function).
- Per-attempt AbortController linked to the run signal, aborted on timeout. Wait up to `graceSeconds` before a retry. A non-settled attempt on an EXTERNAL sideEffectClass ends TARGET_STATE_UNKNOWN; a settled error after dispatch ends FAILED_SIDE_EFFECTS_POSSIBLE. Use the unused `EXTERNAL` set.
- Retry gating:
  - PURE: free.
  - IDEMPOTENT_WITH_KEY: the same `ctx.idempotencyKey`.
  - NOT_IDEMPOTENT: goes to WAITING_USER with a retry/fail decision.
  - Only `retryableFailureClasses` are retried. A failure of an EXTERNAL node defaults to SIDE_EFFECTS_POSSIBLE unless the executor throws `NotDispatchedError`.
- Hooks: onStep and emit are non-fatal (logged to the ledger); a throwing tokenCounter maps to FAILED_SAFE and authorize to STOPPED_POLICY. The driver wraps run() so a LoopRun is always produced.
- Cancellation: opts.signal routes through `handle.cancel()`; resolveBinding and resolveAuthority race the abort and enter CANCELLING; the abort is re-checked after backoff sleep.
- ESCALATE_TO_USER goes to WAITING_USER. HUMAN_DECISION_SUPPLIED is recorded only on success; new intervention kinds HUMAN_DECISION_TIMED_OUT and HUMAN_DECISION_DISMISSED are added (registry check: they are allowed only if loop-run.schema permits; otherwise record them in `detail`).
- Categories: runtime dead-end and gateway gap map to NODE_FAILURE_NO_SIDE_EFFECTS; STOPPED_BUDGET carries the actual dimension's category; classify on structured stop kinds (`{kind, dimension?, nodeId?}`), with the string `stoppedBecause` kept for replay compatibility.
- Acceptance: the repro vectors pass:
  - r3 ends STOPPED_BUDGET within 1 s and the cancel timer fires;
  - R4 gives max concurrent 1 and TARGET_STATE_UNKNOWN or SIDE_EFFECTS_POSSIBLE;
  - R13 gives 1 invocation and then WAITING_USER;
    *Wave-1 ruling on R13:* failure-class gating comes first. A failure whose class is outside `retryableFailureClasses` fails without asking (1 invocation, no WAITING_USER); only a retryable failure on a NOT_IDEMPOTENT node goes to WAITING_USER with the retry/fail decision (1 invocation, then WAITING_USER).
  - R7 gives FAILED_SIDE_EFFECTS_POSSIBLE;
  - R8 gives a terminal LoopRun;
  - R9 and R12 settle CANCELLED;
  - R5 gives 0 calls after cancel;
  - R14 and R18 give correct interventions.
  *Wave-1 note (R16):* the wall-clock budget interrupts the waits between attempts (grace window, retry backoff, a pending WAITING_USER decision), but not an attempt in flight. A HUMAN_DECISION node whose executor is still waiting for a person is therefore bounded by the wall budget only after WP-13 races the wall deadline against the in-flight attempt (R16); until then it is bounded by its own `timeoutSeconds`, a cancel, or nothing. Timers are re-armed past setTimeout's 2^31-1 ms horizon, so a wall budget, `maxWallMs`, `timeoutSeconds` or backoff above about 24.8 days is honoured instead of firing after 1 ms.
  All 144 existing tests still pass, with changes to expected values listed in the PR.
- Must not change: the 17-state table, LoopRun schema conformance, or the executor signature `(node, input, ctx)` (only new ctx fields).

**WP-05 Package safety scan.** Repo: shared-libraries-asoc. Files: new `package-scan.js`, `scan-patterns.js`, `test/package-scan.test.js`, vectors `packageScan/*`.
- **Status (2026-12-09, wave 2 integration):** done (wave 1). Left: `packageScan/fonebrew-inventory-path-traversal` stays xfail (the extra LOOP-PKG-008 warning on manifest paths needs an owner ruling); the patterns are heuristics, not gitleaks. Wired into every import by WP-11.
- Port LoopPackageCodec's scans, widened per designer-10:
  - a recursive walk of every string in the definition (config, ext and arg values, edge names and conditions, gateway labels, prompts, explanation, readme, licence);
  - 8 MiB size cap;
  - secret patterns (LOOP-PKG-001);
  - executable payload extensions (002);
  - path traversal and duplicate normalized paths (003);
  - all-or-nothing (005);
  - invisible and bidi Unicode, nonDismissible (006);
  - prompt-injection markers as warnings (008).
- Export `scanDefinition(def)` and `scanPackage(doc)` returning `{code, severity, path, nonDismissible}`. The pattern list is exported as data so the Kotlin port uses the identical list.
- Acceptance: every fixtures/loops/loop-package-manifest/adversarial vector gives the expected codes; Forge's six loops give zero findings.
- Must not change: library.js (wired up in WP-11).

**WP-06 Designer fidelity and missing operations.** Repo: shared-libraries-asoc. Files: `designer.js`, `DESIGNER.md`, `test/designer.test.js`, vectors `editScript/*`.
- **Status (2026-12-09, wave 2 integration):** partial. Done in wave 1 (fidelity, new ops, PHN-004 grammar, structured findings, 35 editScript vectors). Left: `setBudget('cost', {amountMinor})` refused until the D2 amendment (2 editScript vectors xfail D2); `DESIGNER-*` codes not in the registry (D4); no ops for the start/end steps, a node's category or onFailureTerminalState, retargeting an outcome or renaming a node (found by WP-18); editScript is `xfail:WP-20` on the JVM.
- **Status (2026-12-10, wave-2 fixes integrated, engine 2.0.0, corpus 3.0.0):** `setBudget('cost', {amountMinor, currency})` works and the two D2 editScript xfails pass on js; new ops `setStart`, `setEnd`, `setCategory`, `setOnFailure`, `retarget`, `renameStep`; `DESIGNER-*` codes are aliases in the proposed v1.1 registry (D4, `codes.js`). Left: editScript is `xfail:WP-20` on the JVM (37 vectors); the registry is proposed, not ratified.
- Wires carry the original `edgeId`, `gatewayId`, outcome label and priority. Gateways are modelled explicitly in the draft (`exhaustive`, default, ordered outcomes).
- toDefinition starts from the existing verificationPolicy and terminalStateMapping and only adds or removes entries for added or removed steps (designer-01). It never touches budgets (designer-08) and never changes requireVerificationForSuccess or unverifiedSuccessAllowed implicitly.
- `connect` refuses a second plain exit (it returns `{needsCondition:true}`) (designer-05).
- New typed, undoable ops:
  - `setMeta(name, objective)`;
  - `setBudget(dim, value)`;
  - `setNodeField` (whitelist: explanation, config, timeoutPolicy, retryPolicy, idempotencyMode, sideEffectClass, requestedCapabilities, authorityRung);
  - `addParam`, `removeParam`, `setParam`;
  - `setGateway` (exhaustive, default, priority, free-form condition with checkCondition);
  - `addSubloop(ref, maxRecursionDepth)`;
  - `applyProposal(ops) -> {diff, historyEntry}` (one undo entry; PHN-006).
- Connection draft state machine per PHN-004: IDLE → SOURCE_CHOSEN → DESTINATION_CHOSEN → LABELED → CONDITIONED → PREVIEWING → COMMITTED.
- `validateLoop` returns structured `{code, severity, message, objectId}`, with `.errors`/`.warnings` string views kept for compatibility. Slotless nodes (CAPABILITY_BINDING, EMBEDDED_SUBLOOP) open as first-class steps, not `unknown`.
- Acceptance:
  - For every file in schemas/fixtures/loop-definition.v2/valid, android-ide-core fixtures/loops/loop-definition.v2/valid and forge/loops/*.loop.json (copied into vectors), `toDefinition(openDraft(def))` has the same semanticDigest.
  - Negative tests for designer-01/05/08 pass.
  - A property test (200 random edit scripts over Forge kinds) always yields validateDefinition-valid output or a refused op.
- Must not change: the exported names used by Forge (`openDraft`, `addStep`, `connect`, `setWire`, `toDefinition`, `createHistory`, `validateLoop`); keep their signatures, extending return values only.

**WP-07 Compatibility evaluator.** Repo: shared-libraries-asoc. Files: `compat.js`, tests, vectors `compat/*`.
- **Status (2026-12-09, wave 2 integration):** done in JS (wave 2; 37 compat vectors). Left: axes EXECUTION_TARGET, DEVICE, RESOURCE and POLICY are reported `evaluated:false`; MODEL_CLASS checks binding only, not capability tags; the D4 numbering LOOP-COMPAT-003..008 is proposed; the contract's section 3/7 wording on engine ranges needs amending (DECISIONS.md D4); Kotlin port done in wave-2 fix C (compat vectors pass on the JVM).
- Emit the `loop-compatibility-report.schema.json` shape (reportId, packageDigest, axisOutcomes, cacheKey, evaluatedAtUtc).
- Engine out of range gives BLOCKED with remediation UPDATE_APP; an unparseable range gives UNSUPPORTED.
- Read both `def.minEngineVersion`/`maxEngineVersion` and a manifest `engineVersionRange`.
- Codes use registry LOOP-COMPAT-001/002, or an `axis` field instead of invented codes, per owner decision D4.
- `profileFromServers` defaults engineVersion to ENGINE_VERSION (after WP-01 lands; if WP-01 is not merged, import from index.js).
- Acceptance: the compat vectors (definition + profile → per-axis outcome) pass; the schema validates the report.

**WP-08 Fonebrew safety fixes (independent of the migration).** Repo: android-ide-core. Files:
- **Status (2026-12-09, wave 2 integration):** not tracked in this repository (android-ide-core).
- `domain/loop/LoopInstallationDriver.kt` (signatureRef gives IMPORTED_SIGNED_UNVERIFIED);
- `LoopImportPresenter.kt` (expectedDigest from the transfer source or skipped with a stated reason, never `Digest.of(packageBytes)` against itself; receipt fills validationFindings and rulesetVersion);
- `LoopPackageCodec.kt` (recompute each inventory sha256 and packageContentDigest over the carried bytes; scan every ext value, edge name and condition);
- `domain/bpmn/BpmnArchive.kt` (escape `\n` `\r` `\t` as character references; validate ext keys as NCName; DocumentBuilderFactory with `disallow-doctype-decl`, external entities off, `FESP` on);
- `GraphRunner.kt` (return `GraphRunResult("error: ...")` instead of rethrowing; refuse PARALLEL and INCLUSIVE gateways at preflight with a clear stop reason; read `ext["systemPrompt"] ?: ext["prompt"]`);
- `LoopRunDriver.kt` (try/finally always produces a LoopRun);
- `Distiller.kt` (stop emitting fork/join and `layer < N` conditions; emit a sequential fan-out chain with `round`-free closed-set conditions, until WP-14);
- tests for each in `core-engine/src/test/.../domain/loop/` and `domain/bpmn/`.
- Acceptance:
  - New JVM tests: a tampered definition is rejected; a signatureRef-only manifest is recorded UNVERIFIED; a multi-line prompt round-trips through BpmnArchive; a DOCTYPE document is rejected; a Generator throw yields a LoopRun FAILED_SAFE; a PARALLEL gateway is refused; a Distiller template runs end to end within its step cap.
  - CI `build-test` green (there is no JDK in the sandbox; rely on CI and say so in the PR).
- Must not change: the legacy read of the `https://aarso.dev/bpmn` namespace and the `aarso/` layout; binding rules 1-6; on-device default.

**WP-09 Forge hygiene.** Repo: Alloy (forge/). Files:
- **Status (2026-12-09, wave 2 integration):** not tracked in this repository (Alloy).
- `tools/vendor-loop-engine.mjs` (write a sha256 manifest into VENDORED.md);
- new `test_loop_vendor.mjs` (recompute; fail on hand edits);
- new `test_loop_make.mjs` (run make-loops in memory and deep-equal loops/*.loop.json), then regenerate the 4 stale asoc-* loops;
- `src/loop-library.js` (import ENGINE_VERSION);
- `src/loop-pane.js` (show the money cap as "not enforced: set prices" and disable the field when `env.prices` is absent; display the engine `budget` event limits instead of recomputing; analytics-09);
- `src/design-loop.js` (only `limits` from the engine snapshot; per-step estimated count giving a measured/estimated/mixed label; analytics-14);
- `src/loop-activity.js` (no `~` on measured cost);
- `THIRD_PARTY.md` licence row per owner decision D5;
- `package.json` test list.
- Acceptance: `cd forge && npm test` green; the new tests fail if a src/loop byte is edited or a loop is stale; a Playwright smoke test (test_ui_loops.mjs extension) shows the "not enforced" state.
- Must not change: src/loop content (hand edits are forbidden), STYLE.md conventions (labels, `i` tips), no network calls.

**WP-10 Kotlin `:loop-engine` scaffold and contracts.** Repo: shared-libraries-asoc. Files: `loop-engine/build.gradle.kts`, `settings.gradle.kts`, README module table, `.github/workflows/ci.yml` (`:loop-engine:test`), `loop-engine/src/main/kotlin/com/asystemofcells/loop/contracts/*` (moved copies of LoopRuntimeContracts and the v2 definition types), `.../json/MiniJson.kt`, `.../canon/Canonical.kt` and `Digest.kt`, and `loop-engine/src/test/.../ConformanceTest.kt`. The JVM corpus runner reads `../conformance/loops`, implements kinds `canonicalize` and `semanticDigest`, and lists every other kind as `notYetImplemented` (a failure unless the vector status is xfail for Kotlin: vectors carry `"surfaces": {"js": "pass", "jvm": "xfail:WP-17"}`).
- **Status (2026-12-09, wave 2 integration):** done (wave 1). The Gradle version is now tied to ENGINE_VERSION (1.2.0, wave 2). Left: JDK 17's Normalizer is Unicode 13; Fonebrew typealiases and pin bump are WP-20.
- Acceptance: CI runs `:loop-engine:test`; all canonicalize and semanticDigest vectors pass on the JVM and produce the same bytes and digests as JS.
- Must not change: other modules; Fonebrew (no pin bump yet).
- Note: the vector status field becomes per surface. WP-01 defines it that way from the start: `status: {js, jvm, forge}`.

### Wave 2

**WP-11 Library and import pipeline.** Depends on WP-02, WP-05, WP-06, WP-07. Repo: shared-libraries-asoc. Files: `library.js`, new `lineage.js`, tests, vectors `roundtrip/*` (library part).
- **Status (2026-12-09, wave 2 integration):** done in JS (wave 2; library-02/03/04/08 repros pass, DEGRADED kept, `roundtrip` op `library`). Left: no binding or authority-grant stage (grants empty, simulation NOT_RUN, signatures UNSIGNED); the activation receipt is not checked against loop-activation-receipt.schema.json (not copied); `record()` does not yet delegate to `runs.js`; Forge's `test_loop_library.mjs`, read-only UI and lifecycle calls are WP-19.
- **Status (2026-12-10, wave-2 fixes integrated, engine 2.0.0, corpus 3.0.0):** done in JS. The verify:io MAJOR is fixed (w2fix-b): an import can never take over a built-in loopId (LOOP-ID-002), a built-in id never resolves to a stored row, and `remove()` clears rows stored before the rule; `get()`/`list()` return copies; `install()` re-checks each candidate; `importAny` passes its options to a library and handles non-JSON, non-XML text; new `exportAny`. The Kotlin `LoopLibrary` follows it since wave-2 fix 2 (built-in protection, copies, install re-checks), and the 4 `roundtrip/w2fix-library-*` vectors pass on the JVM. Left: the items above.
- Import stages per LOOP_IMPORT_ACTIVATION_CONTRACT §3:
  1. parse with size cap;
  2. scan (WP-05), all-or-nothing;
  3. validate schema and rules (no host kinds);
  4. evaluateCompatibility (WP-07);
  5. preview;
  6. store with `{semanticDigest, compat outcome, receipt}`.
  The host-kind check moves to run and save time (library-04, designer-06).
- Identity:
  - the same loopId + version + digest gives "already installed";
  - the same loopId + version with a different digest is refused with LOOP-ID-002;
  - a new version installs beside the old one;
  - loopId is never rewritten silently (library-08).
- Installed and imported loops are read-only in `save()`, which refuses with LOOP-ID-002. `fork(id, reason)` writes a loop-fork-lineage record (parentLoopId, parentSemanticVersion, parentPackageDigest, forkedAtUtc, actor, reason). Provenance is retained, with an appended import or fork contribution (library-02/03, designer-07).
- `list({query, source, category, fits})`; a patch version bump on save of a draft; licenseRef carried as SPDX or LicenseRef and embedded on export (library-10).
- Lifecycle: per owner decision D6 (recommended: built-ins read-only, plus UNUSED/RUNNING/RETIRED states for user loops matching Kotlin).
- `record()` delegates to `runs.js` once WP-16 lands. In this package, keep `record()` but add `runId`, `semanticVersion` and `semanticDigest`.
- Acceptance:
  - library-02/03/04/08 repros become passing tests;
  - a DEGRADED import is stored and offered `withoutUnavailable`;
  - Forge's `importText` of an existing `.loop.json` and an `asoc.loops` bundle still works;
  - Forge's `test_loop_library.mjs` passes against the new vendored copy (checked in WP-19).
- Must not change: the `asoc.loops` read path, or the built-in read-only rule.

**WP-12 Package codec, BPMN and the legacy BpmnGraph mapper.** Depends on WP-02, WP-05, WP-03. Repo: shared-libraries-asoc. Files: new `package.js`, `bpmn.js`, `xml.js` (minimal, DOCTYPE/ENTITY-rejecting, namespace-aware parser and writer), `bpmngraph.js`; `library.js` (only an `importAny(text, name)` dispatcher that routes by sniffing, plus `exportPackage`; coordinate with WP-11 by adding a separate function at file end); tests; vectors `roundtrip/*`.
- **Status (2026-12-09, wave 2 integration):** done in JS (wave 2). Left: `loop-package-manifest.schema.json` and `floop-container-format.v1.json` are not copied (the codec checks the manifest in code); `roundtrip/wp12-package-fonebrew-valid-01` waits for the D2 fixture amendment; the Kotlin codec ops (42 roundtrip vectors) were ported in wave-2 fix C (WP-17).
- **Status (2026-12-10, wave-2 fixes integrated, engine 2.0.0, corpus 3.0.0):** done in JS and on the JVM. `roundtrip/wp12-package-fonebrew-valid-01` passes on js and jvm after the D2 fixture amendment. Left: the manifest and container-format schemas are not copied.
- `.floop.json` read and write with a v2 definition.json, manifest, inventory and packageContentDigest.
- Legacy Fonebrew `.floop.json` whose definition is a BpmnGraph maps to v2 through `bpmngraph.js`:
  - label sugar approve/approved/yes becomes `approved`, refine/reject/no becomes `!approved`;
  - a conditionless edge becomes the explicit default;
  - otherwise a non-exhaustive gateway with a terminal-failure default (never "first edge");
  - ext.systemPrompt or ext.prompt becomes config.systemPrompt;
  - arg.* become tool config.
- BPMN 2.0 XML: exclusiveGateway with `default=` and `conditionExpression`, ordered priorities, and budgets, verifiers and the v2 extras in `extensionElements` under a namespace. The legacy `https://aarso.dev/bpmn` namespace is read.
- Acceptance:
  - Fonebrew's bundled `localization-draft.floop.json` and every fixtures/loops package import into the library;
  - export then import without edits gives a byte-identical canonical definition.json and an equal packageContentDigest (§9 rows 1-3, 5);
  - v2 → BPMN → v2 preserves semanticDigest for every valid fixture;
  - a DOCTYPE or ENTITY in XML is rejected;
  - a multi-line prompt survives.
- Must not change: no XML library dependency; the browser and Node both work.

**WP-13 Money model, budgets, pricing, ledger.** Depends on WP-04. Repo: shared-libraries-asoc. Files: new `budget.js`, `pricing.js`; `graph-runner.js` (only budget call sites: effectiveLimits, budgetStop, usage accumulation, post-step check, wall deadline); `ledger.js`; `run-driver.js` (LoopRun gains `usage {tokensIn, tokensOut, cost: Money|unknown, toolCalls, steps, tierSplit}` if loop-run.schema allows additional properties, else under `outputs.usage`); tests; vectors `budget/*`, `ledger/*`.
- **Status (2026-12-09, wave 2 integration):** runtime done (wave 2; JS and JVM). Left: the D2 contract half (schema `cost.amountMinor`, fixture valid/01, designer, AMENDMENTS entry for `budgets.rounds` and stop reasons); Forge's executors that make no model call must report usage or a tier before Forge re-vendors (11 Forge tests, WP-19); 3 of 17 MoneyBudgetTest presenter cases are only partly covered.
- **Status (2026-12-10, wave-2 fixes integrated, engine 2.0.0, corpus 3.0.0):** done (JS and JVM). The verify:money findings are fixed (w2fix-a): the orchestrator's rounding ruling (exact micro-minor accumulation, ceiling everywhere; `moneyMinor` is the ceiling; fractional rates exact to three decimals), subloop retries charged from the child's meter, a wall-cut subloop is not-measured, `LOOP-BUDGET-003` for conflicting `amount`/`amountMinor`, a fractional legacy cap fails PREFLIGHT, per-token rounds. The D2 contract half is done in the shared schema copy (w2fix-b) and written up in `AMENDMENTS-PROPOSED.md`. Integration ruling: a fractional pricing rate is priced (rounding ruling), not refused; only a negative or non-number rate is `LOOP-PRICING-RATE`. Left: Fonebrew ratification of the D2 amendment; a run whose cost is unknown or not in USD still has no summary (`aggregateCostUsd` is required upstream); a fractional host override ends FAILED_SAFE, not VALIDATION_FAILURE; late child usage after the run closes is dropped (the cost is marked unknown instead).
- Money: `{amountMinor, currency}` per owner decision D2. The definition budget is read from `cost.amountMinor` if present, else legacy `cost.amount` (an integer in major units, or a decimal string) converted to minor by the ISO 4217 exponent.
- Executors report usage `{tokensIn, tokensOut, tier: 'cloud'|'on-device', provider, model, measured: bool, cost?: Money}`. Without an explicit cost, pricing.js prices it from PricingBook entries marked `explicit`; the fallback gives `{unknown, placeholder}`.
- With a money cap set, Unknown or NotMeasured cost stops STOPPED_BUDGET / BUDGET_COST_EXHAUSTED with detail "cost unknown".
- Budget checks run before dispatch and after every step receipt (including the terminal step). The wall clock is a deadline raced against the in-flight attempt (aborted via the WP-04 per-attempt controller). Each attempt's usage is charged whatever its outcome, and the budget is rechecked between retries. Zero cost blocks spending nodes as zero tokens do.
- `ctx.remaining` is passed to executors. An optional `budgetPool` hook (`reserve(estimate)`, `charge(usage)`, `remaining()`) is consulted on every check; it is used by WP-15.
- Stop reasons are structured `{kind:'budget', dimension:'steps'|'wall'|'tokens'|'cost'|'toolCalls'|'rounds'}`. The legacy strings `budget:<dim>` are kept, with a vector-pinned alias table (Kotlin `budget:spend` maps to `cost`).
- Round bound: `budgets.rounds` stored in Budgets additionalProperties (schema allows it; record it in AMENDMENTS via D2/D7), enforced on back-edge traversal (consumers-15).
- Ledger:
  - tier comes from the step, never from `estimated`;
  - placeholder prices are flagged and never summed as measured;
  - tool rows (`provider 'network'`, `model 'tool:<id>@hosts'`);
  - TAG vocabulary per owner decision D3 (recommended: keep Kotlin `bpmnNodeId` as a read alias and emit `nodeId`).
- Acceptance:
  - R1, R2, R6 and R16 and the analytics-02/03 repros pass as vectors;
  - port all 17 MoneyBudgetTest cases as vectors;
  - Kotlin zero-token semantics are pinned;
  - runner total cost equals the sum of ledger measured cost in every scenario vector.
- Must not change: Forge still runs. Old `reportUsage({cost:number})` is accepted as `Money` in the definition currency, with a deprecation warning, until WP-19.

**WP-14 Fork/join and bounded subloops.** Depends on WP-04 (and WP-13 for budget carve-out; can start on WP-04 and rebase). Repo: shared-libraries-asoc. Files: `graph-runner.js` (token-based scheduler region), new `subloop.js`, `validate.js` (gatewayType rules), tests, vectors `scenario/*` (fork/join).
- **Status (2026-12-09, wave 2 integration):** done (wave 2; JS and JVM). Left: a Fonebrew amendment for LOOP-VALIDATE-NO-CONCURRENCY and the proposed schema properties (D7); designer and compat operations for `gatewayType` and `subloop` (designer-12); Distiller emitting v2 forks (WP-20/WP-21); subloop child events are not mapped to RunProgress; per-split `maxParallel`, fixed branch shares.
- **Status (2026-12-10, wave-2 fixes integrated, engine 2.0.0, corpus 3.0.0):** done (JS and JVM). Subloop usage is charged from the child's meter on every attempt (w2fix-a). Left: no per-branch reservation before dispatch; fork overshoot is bounded at one in-flight step per running branch and reported in `usage.overshoot`, not prevented.
- `GatewayDefinition.gatewayType: 'EXCLUSIVE'|'PARALLEL'|'INCLUSIVE'` (additionalProperties; ratify via D7).
- A parallel split dispatches all branches with bounded concurrency (`maxParallel`, default 4) and a per-branch budget reservation. A join waits for all incoming tokens. An inclusive split takes every matching outcome, and an inclusive join waits for the activated set.
- BOUNDED_SUBLOOP and EMBEDDED_SUBLOOP run a child runner with a depth counter (fail at maxRecursionDepth) and a child budget carved from the parent's remaining budget. Child usage is charged to the parent, and the child terminal state is mapped through the node mapping (runtime-11). Authority is not inherited.
- Acceptance:
  - R15 fails at depth 2;
  - Distiller's MoA and vote topologies (as v2 vectors) run N branches and join;
  - replay of a parallel run is deterministic (recording order by branch id).
- Owner decision D7 can defer this. If deferred, WP-03's refusal stands and templates use sequential fan-out.

**WP-15 Experiments.** Depends on WP-13. Repo: shared-libraries-asoc. Files: new `experiment.js`, `replay.js` (add `replayWhatIf`, and include usage in `compareRuns` drift), new schema `contracts/loops/loop-experiment.schema.json` (owner-ratified via D8; until then engine-local under `web/loop-engine/schemas/`), tests, vectors `experiment/*`.
- **Status (2026-12-09, wave 2 integration):** done in JS (wave 2; 35 experiment vectors, the D8 record contract PROPOSED). Left: no Kotlin port; no wall-clock pre-flight estimate; the cap holds only while attempts stay within their estimates (overruns are reported); Forge must clamp `max_tokens` to `ctx.remaining` (WP-19).
- **Status (2026-12-10, wave-2 fixes integrated, engine 2.0.0, corpus 3.0.0):** done in JS and ported to the JVM (wave-2 fix C: shared pool, pre-flight, statistics, comparison, runExperiment). `BOUNDED_SUBLOOP` nodes are estimated or refused at pre-flight, never reserved at 0 (w2fix-a). The 4 `experiment/w2fix-*` vectors from fix A (what-if counts every attempt; subloop estimates) pass on js and jvm. Left: the Kotlin port takes no host metric functions and has no record store.
- `runExperiment({arms:[{id, definition|loopRef+digest, params, binding, budget?}], trials, totalBudget, perArmBudget?, concurrency, stopRule: 'exhaust'|'early-winner', metrics})`. One shared budgetPool across all runs; remaining arms are cancelled when the pool cannot cover the next reservation.
- The result has, per arm: runs (LoopRun ids), pass rate, verifier pass rate, cost (measured, unknown count), tokens, latency p50/p95, mean and interval of score. It also has the winner or "no clear winner" (non-overlapping intervals or a pass-rate difference with n), total spend against the cap, and per-arm real terminal states (never synthesised).
- `replayWhatIf(def, recording, {budget})` returns `{wouldStopAt: stepIndex, dimension, spendAtStop}` without raising divergence (analytics-13).
- Acceptance:
  - The analytics-08 repro (3 arms, cap 1) never exceeds 1 in total, and remaining arms end CANCELLED with category BUDGET_*;
  - ranking uses cost when pass rate and score tie;
  - experiment record schema validation passes;
  - a deterministic seed for arm order gives reproducible vectors.

**WP-16 Run records, analytics, summary, progress events.** Depends on WP-13. Repo: shared-libraries-asoc. Files: new `runs.js`, `summary.js`, `progress.js`; `graph-runner.js` (only `ctx.delta(text)` emitting `step:delta` and a mapping of emit names to RunProgress v1); vendored `loop-run-summary.schema.json` into `web/loop-engine/schemas` via `tools/embed-schemas.mjs`; tests; vectors `progress/*`, `summary/*`.
- **Status (2026-12-09, wave 2 integration):** done in JS (wave 2; progress, summary, RunRecord and replay of failed runs: R10/R19 pass). Left: `aggregateCostUsd` needs a D2 amendment to carry Money; the bucketing and ratio version ids are local; a stop by a shared budget pool is not replayed; no Kotlin port of progress or summary; `LoopResultShare` is WP-22.
- **Status (2026-12-10, wave-2 fixes integrated, engine 2.0.0, corpus 3.0.0):** done in JS and ported to the JVM (wave-2 fix C: progress codec and mapper, summary, run records). `summarize` adds `aggregateCost` in minor units on both surfaces (w2fix-b in JS; ported to Kotlin at integration after `DifferentialTest` caught the gap). Left: `aggregateCostUsd` stays required upstream; the bucketing and ratio version ids are local; `LoopResultShare` is WP-22.
- RunRecord: runId, loopId, semanticVersion, semanticDigest, paramsHash, limits, runState, terminal category, usage by dimension with measured/estimated/placeholder flags, per-step `{nodeId, tier, tokens, cost+provenance, latency, attempts}`, experimentId and armId.
- `RunStore` interface `{put, get, list(filter), migrate(legacyRows)}` with a memory implementation and a localStorage implementation (for browsers).
- Aggregations: per loop and version, per node, per model, per arm, over time; p50/p95 latency; pass rate; cost per verified success. Export as JSON and CSV.
- `summarize(run, ledger) -> LoopRunSummary` with versioned bucketing (RESULT_SHARING §4), allowlist/denylist, and node IDs only for published loops.
- RunProgress v1 is the union of Kotlin's events (RunStarted, NodeEntered, StepStarted, StepDelta, StepCompleted, StepFailed, GatewayDecided, EdgeTaken, RunFinished) plus JS-only ones (retry, verifier, wait, budget). JSONL codec with `v:1`.
- Acceptance:
  - Kotlin RunProgressCodec sample lines (copied as vectors) decode;
  - encode then decode is identity;
  - the summary validates against the schema;
  - aggregations are pinned by vectors.

**WP-17 Kotlin engine port onto v2.** Depends on WP-10, WP-03, WP-04, WP-13 (and WP-12, WP-14, WP-16 for those kinds; land incrementally, one PR per kind group). Repo: shared-libraries-asoc `loop-engine/`.
- **Status (2026-12-09, wave 2 integration):** partial (wave 2). The runtime is ported onto v2 (conditions, gateways, validation, budgets, pricing, scan, ledger, egress, runner and driver with fork/join and subloops, the BpmnGraph mapper) and WP-17b gives JS the egress preflight. The JVM passes 412 of 608 vectors. Left: the codec ops (`package`, `decode`, `bpmn`, `bpmnRead`, `importAny`), compat, experiment, summary and progress kinds; editScript waits for WP-20. Verified with the local JDK only; the CI lane has not run on this branch yet.
- **Status (2026-12-10, wave-2 fix C):** done except the designer (WP-20). The codec ops (`package`, `decode`, `bpmn`, `bpmnRead`, `importAny`), the `library` op (createLibrary, lineage), compat, experiment (and the what-if replay), summary and run records, the progress codec, and replay of non-success runs (failed, cancelled, wall-stopped: attempt records, decisions, the structured stop and the replay wall) are ported. The JVM passes 590 of 628 vectors: every vector the JS reference passes except the 33 `editScript` vectors (`xfail:WP-20`); the other 5 fail on every surface and now name the same owner on the JVM (D2, WP-05). A differential test (`DifferentialTest` with `web/loop-engine/test/differential/gen.mjs`) runs JS and JVM on seeded random inputs for every newly ported kind; 3,072 cases over 16 seeds agree, after fixing the three divergences it found (a JS harness percentile mix-up, two Kotlin harness crashes). Left: `editScript` (WP-20); `LoopLibrary` has no run history, registry client (D9) or licence mapping on export; experiments take no host metric functions; acceptance "every corpus vector passes with jvm: pass" is met except editScript. Verified with the local JDK and Node 22 only; the CI lane (now with Node 20) has not run on this branch.
- **Status (2026-12-10, wave-2 fixes integrated, engine 2.0.0, corpus 3.0.0):** done except the designer. The JVM passes 692 of 730 vectors; the other 38 are the 37 `editScript` vectors (`xfail:WP-20`) and `packageScan/fonebrew-inventory-path-traversal` (fails on every surface, WP-05). Wave-2 fix 2 ported fix B's library protections to `LoopLibrary` (the 4 `roundtrip/w2fix-library-*` vectors pass) and added the usage-input checks (`budget/w2fix2-*`, both surfaces). Wave-2 fix 3 matched what-if steps by node and occurrence (a budget that cuts a fork branch is answered), validated toolCalls counts and kept rejected usage in recordings (17 `w2fix3-*` vectors, both surfaces). Wave-2 fix 4 redesigned replay and the what-if as a deterministic timeline simulation on a virtual clock (recording version 2, `clock.js`/`LoopClock`, `timeline-replay.js`/`TimelineReplay`), with a differential fuzzer that compares every what-if with a live run under the same budget on both surfaces (`whatif-fuzz.mjs`, `WhatIfFuzzTest`) and 17 `w2fix4-*` vectors; a subloop child on a different budget carve is refused (SUBLOOP_CARVE), not simulated. Wave-2 fix 5 made the engine run one continuation per turn (`TurnGate`) and numbered every event of a run on one sequence (recording version 3), so a replay places every recorded event at its recorded time and sequence number: usage reported in the instant an attempt is aborted is charged before it settles, events that share a millisecond replay in recorded order on the real clock too, and replayRun is exact on both clocks; a call the what-if stops where the recording did not is charged as an upper bound by default (cost unknown, money never under-counted; `stoppedCalls: 'runOn'` keeps the run-on model). The fuzzer has honour, sync, real and realtime variants (`whatif-fuzz.mjs`, `WhatIfFuzzTest`), and 20 `w2fix5-*` vectors pin the repros on both surfaces. On the JVM a finished run leaves nothing on the caller's dispatcher (the `runBlocking` spin is gone) and the Gradle test task has a timeout. Remaining limit: on a real clock, a what-if that has left the recorded timeline places its own turns without the time the live run's turns took, so against recorded events a millisecond later it can differ from a live run (counted as drift by the fuzzer; rarely, about 1 in 1,000, with a lower known cost than the live run). Fix A's money changes are on the JVM too (`ModelPricing` rates are `Double`). `DifferentialTest` agrees on every seeded case. Left: editScript (WP-20); the CI lane has not yet run on this branch.
- Kotlin implementations of conditions, gateway, validate (all JS rule codes), budget and pricing (keeping StepCost semantics, now shared), GraphRunner and LoopRunDriver over v2 (full state machine: WAITING_USER, SUSPENDED, retries, timeouts, verifiers, real attempt timestamps), package and scan (shared pattern data), Bpmn and the BpmnGraph mapper, the ledger projection, the progress codec, the summary, the TYPED_TOOL egress preflight (RunPlan semantics) as a shared capability preflight.
- Acceptance: every corpus vector passes with `jvm: pass`; no Kotlin-only kinds remain except Android adapters.
- Must not change: stdlib, java.time and coroutines only; no org.json.
- Mirror: the RunPlan egress preflight must also be added to JS (`run-driver.js` PREFLIGHT `toolPlan` hook) in a small companion PR, WP-17b, so both surfaces have it (runtime-16, parity-09).

**WP-18 Studio on the designer.** Depends on WP-06, WP-11. Repo: shared-libraries-asoc. Files: `web/loop-studio/studio.js`, `demo.html`, `README.md`; `test/studio-ops.test.js` rewritten as designer-based tests.
- **Status (2026-12-09, wave 2 integration):** done with regressions noted (wave 2). The studio has no edit ops of its own. Left: no designer ops for start/end steps, category, onFailureTerminalState, retarget or rename (shown read-only); import and export still use `importLoops`/`exportLoops` (switching to WP-12's async `importAny`/`exportPackage` changes the studio's sync import API, a follow-up); the other FB-RAT-WEB-001 regions; the phone palette overlap.
- **Status (2026-12-10, wave-2 fixes integrated, engine 2.0.0, corpus 3.0.0):** the studio uses the new designer ops and imports/exports through `importAny`/`exportAny` (w2fix-b; `importStudioText`/`exportStudioText` are now async). Left: the other FB-RAT-WEB-001 regions; the phone palette overlap; no browser test of the now-async studio DOM.
- Delete studio.js's addNode, deleteNode, connect, renameNode and setOutcome ops; route through designer.js with kinds registered from the eight categories. Import and export go through `library.importAny` and `exportPackage` (WP-12, if merged; else importLoops).
- Add search and a minimap only if cheap; the other FB-RAT-WEB-001 regions are listed as not done.
- Acceptance: the studio has no own edit ops (grep); an `asoc.loops` bundle import yields loops, not `S.def = {format, loops}`; a raw invalid JSON is rejected with findings.

### Wave 3

**WP-19 Forge adoption.** Depends on WP-11, WP-12, WP-13, WP-15, WP-16 (WP-14 optional). Repo: Alloy. One milestone PR, or split into 19a (engine use) and 19b (UI). Files: re-vendor `src/loop/*`; `src/design-loop.js`; `src/loop-library.js`; `src/loop-pane.js`; `src/loop-canvas.js`; `src/loop-activity.js`; `src/loops-page.js`; `tools/vendor-loop-engine.mjs` (copy the conformance corpus); `test_loop_conformance.mjs`; existing `test_loop*.mjs` and `test_ui_loop*.mjs` updated.
- **Status (2026-12-09, wave 2 integration):** not started.
- design-loop.js:
  - delete `usageOf`, `est` and `prices{inPerM,outPerM}`; executors report usage `{tokensIn, tokensOut, tier:'cloud', provider, model, measured}`, and Forge prices it with a PricingBook built from the user's price settings (converted to minor per 1k);
  - with no prices and a cost cap, the run refuses to start with a clear message, or the user removes the cap;
  - `max_tokens` is clamped to `ctx.remaining.tokens`;
  - the maxRounds executor short-circuit and the `maxSteps` formula are replaced by `budgets.rounds`;
  - runVariants calls `runExperiment` (arms = hint variants, `totalBudget` = the user's caps).
- Run history: one `runs.js` store (localStorage implementation); migrate the `looprun` and `loopact` rows once, then delete the 3 s merge.
- Canvas:
  - name, objective and defaults go through `setMeta`/`setParam` so undo covers them;
  - structured findings mark nodes;
  - a budget editor (steps, tokens, cost, wall, tool calls) with STYLE.md glass panel, uppercase mono labels and `i` tips;
  - free-form condition entry with live checkCondition;
  - imported loops open read-only, with a "Fork to edit" action.
- Import accepts `.loop.json`, `.floop.json` and `.bpmn`; export offers `.floop.json` (default) and `.bpmn`.
- Acceptance:
  - `npm test` green, including test_loop_vendor and test_loop_conformance (`forge: pass` for all JS kinds);
  - Playwright smoke tests for run-with-cap, experiment, fork-on-edit, import `.floop.json`, budget edit with undo;
  - geometry still changes only through typed ops (applyOps), locks enforced;
  - no network beyond the configured model endpoint.
- Must not change: the forge/loops files' loopIds; existing users' localStorage rows (migrated, not dropped).

**WP-20 Fonebrew consumes `:loop-engine`.** Depends on WP-17 and WP-12. Repo: android-ide-core (plus the shared-libraries pin). Files: `settings.gradle.kts` (substitution for `com.asystemofcells:loop-engine`), `core-engine/build.gradle.kts`, submodule pin bump, `domain/loop/*` replaced by typealiases and adapters per §2.4, `data/LoopStore.kt` (write a v2 `definition` column, read legacy `bpmn` through the mapper), `LoopSyncRepo.kt` (sync `.floop.json`, still read `.bpmn` and `aarso/`), ledger and run-log adapters, ui/loops presenters pointed at shared RunProgress/RunSummary, `docs/STATE.md` and CLAUDE.md line 119-121 updated ("Loops run on the shared :loop-engine over LoopDefinition v2; BPMN is import/export").
- **Status (2026-12-09, wave 2 integration):** not started.
- Acceptance:
  - Fonebrew CI build-test green;
  - the existing loop tests either pass through the typealiases or are replaced by corpus coverage (with a list in the PR of every deleted Kotlin test and the vector that covers it, so 337 @Tests are accounted for);
  - a loop saved before the upgrade loads and runs;
  - a Forge-exported `.floop.json` imports on the phone (golden vector shared);
  - binding rules intact (no telemetry; cloud opt-in; keys untouched).
- Must not change: the legacy reads (aarso layout and namespace, old `.floop`); Room and SQLDelight split; on-device default.

### Wave 4 (gated by owner decisions)

**WP-21 Templates, seeding, distillation topology.** Depends on WP-11, WP-14 (or sequential fan-out if D7 defers fork/join). Repo: shared-libraries-asoc. Files: new `templates.js` with the reference patterns (MoA, self-consistency, reflexion, debate, proposer/critic) as v2 definitions plus `buildTopology(DistilledSpec)`; `library.js` gets `templates()` and a seeding policy per D6; tests run every template end to end under scripted executors within budget. Then Forge's "New loop" uses `templates()` instead of the hard-coded `'asoc.quick-pass'`, and Fonebrew's LoopCatalog seeds from it (small follow-ups in WP-19 and WP-20 or separate PRs).
- **Status (2026-12-09, wave 2 integration):** not started.

**WP-22 Lineage diff, result sharing, registry client.** Depends on WP-11, WP-16. Repo: shared-libraries-asoc. Files: `lineage.js` (semantic diff with the nine categories plus an authority diff; the LOOP-LINEAGE-002 licence check), `summary.js` `buildResultShare(run, def, {published})`, and a `registry.js` signed-index client only if D9 approves (it is a network component; Alloy forbids backend calls, so it must be off by default and host-injected fetch only). Acceptance: the schemas/loops fixtures for semantic-diff, fork-lineage, result-share and listing/release validate and round-trip.
- **Status (2026-12-09, wave 2 integration):** not started (the D9 registry client interface itself landed in WP-11).

### Dependency graph

| Wave | Packages | Depends on |
|---|---|---|
| 1 | WP-01, WP-02, WP-03, WP-04, WP-05, WP-06, WP-07, WP-08, WP-09, WP-10 | none (WP-07 and WP-10 read WP-01's vector format: agree the format on day 1, as fixed in this plan) |
| 2 | WP-11 | WP-02, WP-05, WP-06, WP-07 |
| 2 | WP-12 | WP-02, WP-03, WP-05 |
| 2 | WP-13 | WP-04 |
| 2 | WP-14 | WP-04 (WP-13) |
| 2 | WP-15, WP-16 | WP-13 |
| 2 | WP-17 | WP-10 plus each JS kind it ports |
| 2 | WP-18 | WP-06, WP-11 |
| 3 | WP-19 | WP-11, WP-12, WP-13, WP-15, WP-16 |
| 3 | WP-20 | WP-17, WP-12 |
| 4 | WP-21, WP-22 | owner decisions D6/D7/D9 |

File hotspots (serialise or rebase carefully):
- `graph-runner.js`: WP-04, then WP-13, then WP-14 and WP-16. WP-16 touches only the `ctx.delta`/emit mapping region.
- `validate.js`: WP-02 (numeric), WP-03 (gateway), WP-04 (cycle rule). Each adds a separate rule function.
- `library.js`: WP-11, then WP-12 (appends `importAny` and `exportPackage` only).
- `index.js`: append-only lines.

---

## 4. Risks and owner decisions

### Owner decisions

All ten were approved on 2026-12-09 with the recommendations below; [`DECISIONS.md`](DECISIONS.md) records them, where each is implemented and what is still open.

- **D1 Condition language.** Kotlin's ConditionEvaluator says "A real expression language is a separate owner decision"; the JS port already made one. Recommendation: ratify `fb-cond-1` = the JS typed expressions plus the Kotlin closed set as sugar, recorded in AMENDMENTS.md and versioned in the definition (`conditionLanguage`).
- **D2 Money representation in LoopDefinition v2.** The schema says `cost.amount: number` while the frozen canonicalization forbids fractional numbers, and the ratified fixture `valid/01` uses 0.05. Recommendation: an amendment adding `cost.amountMinor` (integer, ISO 4217 minor units). `amount` is accepted on read as integer major units or a decimal string. Writers emit `amountMinor` plus `currency`. Fix fixture 01. The same amendment records `budgets.rounds` and the stop-reason vocabulary (structured dimension; `budget:spend` as an alias of `cost`).
- **D3 Run-log tag vocabulary.** Kotlin `bpmnNodeId` vs JS `nodeId`. Recommendation: emit `nodeId` and read both.
- **D4 Compatibility codes.** compat.js's invented `LOOP-COMPAT-ENGINE/NODE/...`. Either ratify them into a v1.1 registry, or map to LOOP-COMPAT-001 plus an `axis` field. StagePresenter's five non-registry codes need the same ruling (parity-07).
- **D5 Licensing.** The shared repo and Fonebrew are Apache-2.0, yet the schemas are still marked LICENSE-PENDING and Forge's THIRD_PARTY labels src/loop as PolyForm-NC. The owner must confirm the schemas and fixtures as Apache-2.0 (and update Fonebrew docs/non_ratified/LICENSE_PENDING.md). Forge then lists src/loop as Apache-2.0 vendored. This is required before the conformance corpus (copied from Fonebrew fixtures) is redistributed into public Alloy.
- **D6 Library lifecycle and seeding.** Kotlin seeds editable rows once (UNUSED/RUNNING/RETIRED); JS has read-only built-ins. Pick one policy for all surfaces (recommendation: read-only built-ins plus fork-to-edit, and lifecycle states for user loops).
- **D7 Parallel and inclusive gateways in v1.** Implement token fork/join (WP-14), or keep them refused and express fan-out sequentially. This affects MoA and vote templates and Distiller.
- **D8 Experiment record schema.** A new contract (loop-experiment), not in the ratified pack. It needs ratification if Fonebrew is to share experiment results.
- **D9 Marketplace and registry client.** Building it means network code in the shared engine. Alloy's rule "no backend calls besides the model endpoint" suggests it should stay host-injected and off by default in Forge, or not be built now.
- **D10 Retarget-first migration.** This plan skips MIGRATION step 1 (the mechanical BpmnGraph move) and builds `:loop-engine` on v2 directly. The owner should confirm. The cost is that Fonebrew keeps running its own GraphRunner until WP-20, with the WP-08 safety fixes applied meanwhile.

### Risks

- **No JDK or Android SDK in the cloud sandbox.** WP-08, WP-10, WP-17 and WP-20 can only be verified in CI (Fonebrew `build-test` about 6.5 min; shared `ci.yml`). Builders must not claim on-device behaviour (Fonebrew binding rule 6).
- **Behaviour changes visible to users.**
  - Fail-closed money (WP-13) will stop Forge runs that today "succeed" with a cap but no prices.
  - Post-receipt budget checks turn some SUCCEEDED runs into STOPPED_BUDGET.
  - Mitigation: the Forge UI (WP-09) explains this first.
- **Kotlin test coverage.** Retiring 337 Kotlin @Tests for corpus vectors risks lost coverage. WP-20 must account for every deleted test.
- **graph-runner.js is a serial hotspot.** Wave-2 runtime packages cannot all run in parallel; the plan orders them WP-04 → WP-13 → WP-14/WP-16.
- **Legacy reads.** Existing on-device BPMN loops and `aarso` repos must keep loading. The BpmnGraph → v2 mapper changes gateway semantics (no first-edge fallback), so a legacy loop that relied on the fallback becomes a terminal failure instead of silently continuing. The mapper must flag such loops on import (finding plus a suggested default), not run them differently without a warning.
- **Public repo hygiene (Alloy).** The vendored conformance corpus must contain only repo-authored fixtures (D5), never owner or client models.
