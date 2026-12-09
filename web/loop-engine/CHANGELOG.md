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

## Unreleased (WP-16: run records, analytics, summary, progress; replay of failed runs)

Minor (new modules, exports, kinds and vectors; two status flips); no existing `expected` value changed. The version
bump is left to the integrator.

- **Run records (`runs.js`; analytics-10).** `buildRunRecord(out, def, {experimentId, armId})`: runId, loopId,
  semanticVersion, semantic digest, `paramsHash` (never the parameters), limits, run state and category, usage per
  dimension with provenance (measured / estimated / unreported tokens; money known or unknown, unknown attempts,
  placeholder spend), one row per step and per attempt (node, tier, model, tokens, cost and its source, latency,
  attempt). The `RunStore` contract (`put`, `get`, `list(filter)`, `remove`, `clear`, `migrate(legacyRows)`) with
  `createMemoryRunStore` and `createStorageRunStore({storage})` (`localStorageAdapter`); legacy library history and
  Forge activity rows migrate once as `legacy` records whose cost is a display number, never measured money.
  `aggregateRuns(records, {by})` by loop, version, node, model, arm and day (pass rate, verified rate, nearest-rank
  p50/p95 latency, tokens, money per currency, cost per verified success); `buildRunReport`; `exportRunsJson`,
  `exportRunsCsv`, `exportAggregateCsv` (RFC 4180, formula-looking text neutralised).
- **LoopRunSummary (`summary.js`; analytics-11).** `summarize(out, def, opts)` builds the allowlisted, schema-valid
  summary (node states counted once per dispatched node by its last attempt; node IDs only when the host's
  `isPublished` confirms the release; fixed detail sentence per category; local/cloud ratio over charged attempts of
  known tier, `RATIO_VERSION`). It throws `SummaryError` rather than write an unknown or non-USD spend into
  `aggregateCostUsd` (D2: no conversion). `checkSummary` adds the two cross-field rules of the upstream adversarial
  fixtures; `bucketSummary` gives the result-share ranges (`BUCKETING_VERSION`). Vendored
  `loop-run-summary.schema.json`, `registries/capability-ids.v1.json` and the summary fixtures (`schemas/SOURCE.md`);
  `schemas.js` now also exports `loopRunSummarySchema` and `capabilityIdsRegistry`.
- **RunProgress v1 (`progress.js`).** The union of Kotlin's nine events and the JS-only `step_retry`,
  `verifier_result`, `wait_started`, `budget_snapshot`; JSONL codec with Kotlin's decode rules (`v: 1`, unknown or
  future lines decode to null, unknown fields ignored, Kotlin defaults); `createProgressMapper`, `observeProgress`,
  `progressFromLedger`, `EMIT_TO_PROGRESS`. The runner gains `ctx.delta(text)` (`step:delta`) and the events
  `run:started`, `node:entered`, `edge`, `run:finished`; `node:started` carries `model`, `node:failed` and `node:retry`
  carry `stepIndex`; the driver's `done` carries `stoppedBecause`, `reachedEnd`, `stepCount`, `elapsedMs`.
- **Replay of failed runs (runtime-12: R10, R19; no owning package in the plan, closed here).** Recordings add
  `attempts` (outcome, error, `endedBy` wall/cancel, settled, usage), `decisions`, `stop` and `options`; replay
  re-raises recorded errors (timeouts and unsettled attempts included) and replays the wall-clock stop, a cancel,
  WAITING_USER answers, authorize refusals and token-counter failures where they happened (runner option
  `replayWall`; `ReplayedAttemptError`, `errorRecord`). `compareRuns` also compares the attempt sequence. Older
  recordings replay as before. `replay/r10-failed-run-replays` and `replay/r19-wall-stopped-run-replays` flip to pass.
- **Corpus:** kinds `progress` and `summary` populated (`progress/wp16-progress.json`, `summary/wp16-summary.json`).

## Unreleased (WP-13: money, budgets, pricing, ledger)

Owner decisions D2 (money) and D3 (run-log tag) are approved; the version bump is left to the integrator.

- **Money (D2).** `{ amountMinor, currency }` in ISO 4217 minor units (`budget.js`: `money`, `toMinor`, `toMajor`,
  `currencyExponent`, `budgetCostOf`). `budgets.cost.amountMinor` is read first, the legacy `amount` (integer major
  units, decimal string or legacy fraction) converted exactly. No exchange rate: a cost in another currency is unknown.
- **Budgets (§18; runtime-04/05/06, analytics-02/03, parity-03, R1, R2, R6, R16).** Checked before dispatch, after every
  step receipt (the terminal step included) and before each retry; the wall clock is a deadline raced against the
  in-flight attempt (a waiting `HUMAN_DECISION` is bounded); every attempt is charged whatever its outcome; with a money
  cap an unknown or unmeasured cost stops the run (Kotlin `StepCost` semantics); a zero money cap blocks a model node the
  host has not bound on-device; `budgets.rounds` bounds back edges (consumers-15); `ctx.remaining`; `budgetPool`.
- **Pricing (`pricing.js`).** The one pricing path: `PricingBook` (moved from `ledger.js`, re-exported there; gains a
  currency and `sourceFor`), `priceStep` (Kotlin `StepPricing.price`), `resolveCost`. Hosts may pass `pricingBook` and
  `tierOf(node)` to `GraphRunner` / `LoopRunDriver` (constructor or per run).
- **Ledger (analytics-06/07, consumers-04).** Tier from the step, never from `estimated`; runner cost and ledger
  measured cost are one value; placeholder prices flagged; tool rows; rows for failed and retried attempts;
  `measuredTotalMinor`; D3 `readTag` reads `nodeId` and `bpmnNodeId`.
- **Records.** `GraphRunResult`: `totalCostMinor`, `currency`, `costUnknown`, `usage`, `attemptCharges`; step `tier`,
  `costMinor`, `costState`, `costSource`. `LoopRun.usage` and `nodeAttempts[].usage`. Recordings carry the money outcome
  so replay reproduces a money stop.
- **Stop reasons.** Structured `{ kind: 'budget', dimension, detail?, costUnknown? }`, `parseStopReason` and the
  `STOP_REASON_ALIASES` table (`budget:spend` and Kotlin's unknown-cost reason map to `cost`); new dimension `rounds`.
- **New exports:** `money`, `isMoney`, `toMinor`, `toMajor`, `currencyExponent`, `budgetCostOf`, `moneyBudgetIssue`,
  `UsageMeter`, `MoneyError`, `ISO4217_EXPONENTS`, `BUDGET_STOP_DIMENSIONS`, `STOP_REASON_ALIASES`,
  `UNKNOWN_COST_STOP_REASON`, `parseStopReason`, `stopReasonFor`, `normalizeTier`, `priceStep`, `resolveCost`,
  `pricingKeys`, `measuredTotalMinor`, `readTag`, `TAG_READ_ALIASES`, `mergeUsage`.
- **Behaviour changes a host sees.** A model executor must report its cost or tier (or the host binds it with
  `tierOf`): with the money cap every v2 definition declares, an unmeasured model step now stops the run
  `STOPPED_BUDGET`. A run whose last step overruns a limit ends `STOPPED_BUDGET`, not `SUCCEEDED_*`. Ledger rows of
  steps without a declared tier are `UNKNOWN`, no longer `ON_DEVICE`. `reportUsage({cost: number})` still works (major
  units, `usage:deprecated` event). Forge: every executor path that makes no model call (the designer's over-budget
  skip, a skipped critic) must report `{ cost: 0 }` or `{ tier: 'on-device' }`; with that one change Forge's loop tests
  pass on this engine (checked in a scratch copy; the Forge change itself is WP-19).
- **Corpus.** Vectors `budget/wp13-*`, `budget/kotlin-*` (Kotlin `MoneyBudgetTest`), `budget/d2-*`,
  `budget/resolve-cost-*`, `budget/stop-reason-*`, and the first `ledger/*` vectors (new handler `kinds/ledger.js`);
  `budget` gains pure operations (`input.op`). R1, R2, R6 and R16 flip to pass. The scripted-run harnesses take
  `options.tiers` and report `detail`, `totalCostMinor`, `currency`, `costUnknown`, `usageCost`, `ledgerMeasuredMinor`
  and `ledgerAgrees`; every scripted vector is checked for runner total = ledger measured sum. 35 existing `scenario`
  and `replay` vectors whose scripted model executors report no cost gain `options.tiers: {MODEL_INFERENCE: on-device}`
  (input only; no `expected` changed), and the unit-test mocks report the on-device tier, for the same reason.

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
