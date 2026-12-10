# Changelog: @asoc/loop-engine

The engine version is `ENGINE_VERSION` in `version.js`, equal to `package.json` `version` (a test checks it) and, once
the Kotlin module exists, to the `:loop-engine` Gradle version. The conformance corpus has its own version in
`conformance/loops/VERSION`.

## Versioning rules

- **Major:** any change to an existing conformance vector's `expected` value, to the LoopDefinition v2 contract or the
  frozen registries, or a removed or renamed export.
- **Minor:** new vectors, new kinds, new exports or features, a status flip from `xfail` to `pass`.
- **Patch:** fixes that change no vector and no export.

The corpus `VERSION` follows the same rules for the corpus alone: a changed `expected` or a removed vector id is a
major bump (other repositories cite vector ids), added vectors are a minor bump.

## 2.0.0 (corpus 3.0.0)

The wave-2 fix branches `claude/loop-w2fix-a`, `claude/loop-w2fix-b` and `claude/loop-w2fix-c`, merged into
`claude/loop-engine-wave2`. **Major** for the engine and for the corpus: fix A's D2 rounding ruling changes two existing
`expected` values (`ledger/explicit-price-is-an-estimate-not-measured`, `ledger/placeholder-price-is-flagged-and-never-measured`,
`estCostMinor` 15 -> 16) and the result of `moneyMinor`, and fix B's D2 fixture amendment changes the input and the
expected `/definition` of three vectors that copy fixture `valid/01` (`cost.amount` 0.05 -> `cost.amountMinor` 5 USD).
`ENGINE_VERSION`, `package.json` and the `:loop-engine` Gradle version move from 1.2.0 to 2.0.0; the corpus `VERSION`
from 2.0.0 to 3.0.0.

**Integration ruling (pricing rates).** Fix A (rounding ruling) prices a fractional rate exactly, rounded up past three
decimals; fix B refused any rate that is not a whole number (`LOOP-PRICING-RATE`). The two cannot both hold. The
orchestrator's D2 rounding ruling wins: a fractional rate is priced (`budget/w2fix-rounding-fractional-rate-is-exact-and-rounded-up`),
and fix B's check now refuses only a negative, non-finite or non-number rate. Fix B's two unreleased vectors
`budget/w2fix-fractional-rate-refused` (renamed `budget/w2fix-fractional-rate-priced-exactly`) and
`budget/w2fix-fractional-rate-in-resolveCost` were brought into line with the ruling at merge (their `expected` is now
the priced result; their notes say so). Both were added in this same release, so
no released vector's `expected` changed for this.

### Wave-2 fix 5: events in recorded order (replay and what-if), JVM structured concurrency

Folded into the unreleased 2.0.0 (corpus 3.0.0). The verifiers of fix 4 found that usage reported in the instant an
attempt is aborted (abort, `reportUsage`, reject, all in one millisecond) was replayed after the attempt had settled:
`replayRun` of a successful run threw, money was under-counted as known, and the what-if missed or invented stops
(verify:replay MAJOR 1, verify:parity MAJOR 1); and a live JVM run could leave `runBlocking` spinning at 100% CPU
(verify:parity MAJOR 2, verify:replay minor 1).

- **Engine turns (`TurnGate`, `clock.js` / `LoopClock.kt`).** The engine runs one continuation per turn: whatever resumes
  it after a wait (an executor settling, a late usage report, a timeout, the wall clock, an abort, a decision, an
  asynchronous `authorize`, `tokenCounter` or `onStep`) is observed through the run's gate, at once when no engine work
  runs in the turn and otherwise in a later one, first come first served. The order in which the engine handles events
  no longer depends on executors' promise shapes. A stopped attempt is given the rest of its turn before its grace
  window starts, so what its executor does at once when aborted counts. `VirtualClock` gains `immediate()` (deferred
  turns, before the next timer), keyed timers (`timerAt(..., { key })`: at the same time and priority, in key order) and
  `advanceTo()`.
- **Recording version 3.** Every event of a run is numbered on one per-run sequence: each attempt's `startSeq`,
  `abortSignalAtMs` / `abortSeq` (when its own signal aborted, before the executor's listeners ran) and `settleSeq`;
  each usage report's `seq`; each check point's `seq`; `budgetStops` (every budget or cap stop decision); each decision's
  `seq`; `cancelSeq`; `wallFiredSeq` and `wallLimitMs`; and `turns` (every engine turn: id, time, sequence number, and
  whether it was a timer firing). `clock` says whether the run was on a virtual or the real clock; `hooks.onStep` and
  `onStepAsync` / `counted.async` / the `auth` check's `async` say which host hooks answered asynchronously. A version-2
  recording replays the earlier way and is too old for a what-if (RECORDING_TOO_OLD); a newer version is refused
  (verify:replay minor 2).
- **Replay places every recorded event where it was.** Turns, usage reports, executor ends, timeouts, decisions, a
  cancel and the wall deadline are placed at their recorded time with their sequence number as the key, so events that
  share a millisecond replay in recorded order, on the real clock too; time that passed inside a turn is reproduced; a
  host that cancelled from an event listener is replayed at that point. `replayRun` of the verifiers' real-clock repro
  (y5-real) is exact, and the what-if under the same budget equals the live run.
- **The what-if.** It follows the recorded timeline until its run does something the recorded run did not (a stop of
  its own, passing a check point where the recording stopped, the wall deadline at another time, a cut the recording
  does not have), then the live rule. A call it stops where the recording did not is charged by default as an upper
  bound: everything the recorded call reported, its cost then unknown (`stoppedCalls: 'upperBound'`; on a real-clock
  recording its counts too), so money is never under-counted (the earlier run-on model under-counted an abort-honouring
  executor that reports usage when stopped); `stoppedCalls: 'runOn'` keeps the earlier model, exact for executors that
  run on. `simulateWhatIf` also returns `runOnCuts`, `orderAssumed` and `offTimeline`. A wall deadline at another limit
  fires before the timers the recorded run armed later for that millisecond (verify:replay case 2100037). A recorded
  timeout or grace window is placed at its recorded turn only when that turn was the timer firing.
- **JVM: nothing of a finished run stays on the caller's dispatcher.** The driver's and the runner's coroutines are
  children of the caller's job (cancelling the caller's scope cancels the run), and what is left of them when the run
  ends (abandoned attempts, timers, waits) is cancelled. The verifier's case (a 3-way fork, p2 retrying, an invalid usage
  report stopping the run while p0 and p1 are in flight) no longer leaves `runBlocking` spinning in
  `EventLoopImplBase.shutdown`; nor does cancelling the caller's scope after a real-clock fork run with retries.
  `W2Fix5Test` runs both with a hard timeout, and the Gradle test task has a timeout (40 minutes,
  `LOOP_TEST_TIMEOUT_MIN`), so a hang fails the build instead of blocking it. On the JVM an attempt abandoned by a
  finished run is cancelled (on JS it can still report, as `hook:late`).
- **Known limits.** On a real clock, once a what-if has left the recorded timeline its own turns take no time, so where
  they come against recorded events a millisecond or two later can differ from a live run (counted as drift by the fuzzer's
  `realtime` variant; 9 of 9,294 real-time what-ifs in the final run reported a known cost below the live run's, so such
  an answer is an estimate, not a bound); replay, and a what-if on the recorded timeline, are exact. An executor event and the wall
  deadline in the same millisecond: the executor event comes first. A call stopped where the recording did not stop it
  is an assumption (upper bound by default), and the fuzzer checks those answers are fail-safe, not equal.
- **Proof.** `whatif-fuzz.mjs` has variants: `honour` (abort-honouring executors reporting partial usage, late reports),
  `sync` (attempts that settle inside the executor call), `real` (zero-delay executors on the real event loop, every
  event in one millisecond) and `realtime` (with `Date.now`), as well as `runon`; `WhatIfFuzzTest.kt` runs runon, honour
  and sync on the JVM's own clock and, for real, replays the JS real-clock recordings on the JVM and requires its what-if
  answers to equal JS's. 20 `experiment/w2fix5-*` vectors (new op `whatIfRecorded`, and `whatIfLive` scripts with
  `sync`, `abort: 'honour'` / `partial` and `late`) pin the verifiers' repros and the fuzzer's bug classes on both
  surfaces; 17 of them fail at c8bc9ef (the other 3 pin classes found while this fix was built). The `whatIf` and
  `whatIfLive` ops ask under `stoppedCalls: 'runOn'`, the truth for their scripted executors, so no existing expected
  value changed.

### Wave-2 fix 4: replay and the what-if as a timeline simulation

Folded into the unreleased 2.0.0 (corpus 3.0.0). The verifiers of fix 3 (verify:replay, verify:parity) found one class
of defect: replay and the what-if approximated the live run instead of reproducing it (tool calls of successful steps
dropped, failed attempts' time ignored by the wall-clock what-if, fork completion order lost, in-flight fork cuts
answered as "would not stop"). Both are redesigned, on JS and the JVM alike, as a deterministic re-execution of the
recorded timeline by the live engine itself.

- **Clocks (`clock.js`, `LoopClock.kt`).** Every wait of a run (attempt timeout, wall deadline, backoff, grace windows,
  the periodic yield) goes through one clock. `VirtualClock` is a discrete-event timeline: timers fire in (time,
  priority, registration) order, executor events before engine timers at the same millisecond, and every task a timer
  starts runs before the next one fires. `LoopRunDriver` and `GraphRunner` take `clock`.
- **Recording version 2.** `loop-recording/1` recordings now carry `version: 2` and, relative to the run's start, every
  attempt's node, branch, start, raise, abort and settle times and every usage report with its time (tokens, tool
  calls, money, tier, and a rejected report as the rejection); the run's check points (hops, step receipts, retry
  re-checks, authorize calls); decisions with their times; a cancel with how far the run had got; each node's tier,
  the pricing book, which host hooks ran, `maxParallel` and the cancel grace; recorded steps carry their branch. Older
  recordings still load and replay as before.
- **`replayRun`** re-executes a version-2 recording on a virtual clock: recorded attempts report and end at their
  recorded times, so it reproduces the terminal state, stop reason and dimension exactly, toolCalls-cap stops, a
  TYPED_TOOL step's own tool-call count and failed attempts' time included (verify:replay MAJOR 1, 2).
- **`replayWhatIf`** runs the same simulation under the asked budget, so the live engine's own checks decide at the same
  check points (dispatch-time branch shares, in-flight cuts, the wall clock with failed attempts' time): the answer is
  the live run's, fork completion order and in-flight fork cuts included, the same on JS and the JVM (verify:parity
  MAJOR 1, 2, 3; minors 1, 2). Past what the recording holds the answer is `beyondRecording` with `beyondAt` (and
  `runState: 'RUNNING'`); an answer the recording cannot give is refused with `WhatIfUnanswerableError` (`code`
  RECORDING_TOO_OLD for a recording without the timeline, "recording too old for what-if"; SUBLOOP_CARVE; CUT_UNKNOWN),
  never a wrong answer. The regex on "replay: " in stop messages is gone (verify:replay minor 2). New exports:
  `simulateWhatIf`, `whatIfAnswer`, `WhatIfUnanswerableError`, `isTimelineRecording`, `RECORDING_VERSION`,
  `VirtualClock` (JVM: `TimelineReplay`, `VirtualClock`, `LoopClock`, `Replay.simulateWhatIf`, `Replay.whatIfAnswer`).
- **Fork start, JS and JVM alike.** A branch that stops at the instant its fork starts now stops its siblings before any
  of them dispatches, as on the JVM (JS used to dispatch the siblings it had already started, so a cut attempt was
  charged on JS only); JS no longer yields at an idle checkpoint or a synchronous authorize. A wait (grace window,
  backoff, decision) that the wall clock ended reports the wall clock even when a sibling branch's stop at that same
  instant has also cancelled the token, on both surfaces (which of the two a token saw first was turn order).
- **Known limit (superseded by fix 5).** Events a real-clock recording placed in the same millisecond replayed in a
  fixed order (executor events before engine timers, then in registration order). A subloop child on a different budget
  carve is refused, not simulated.
- **Proof.** `test/differential/whatif-fuzz.mjs` generates random definitions (sequences, forks of 2-4 branches with a
  maxParallel bound, retries, timeouts, subloops, tool nodes, a refine loop) with scripted executors on a virtual clock,
  records a live run under a loose budget, checks that it replays exactly, and for every dimension and many tighter
  budgets compares `replayWhatIf` with a live run under that budget (answer and re-executed run). `WhatIfFuzzTest.kt`
  runs the same seeded cases on the JVM and requires JS and JVM to agree. 13 `experiment/w2fix4-*` vectors (new op
  `whatIfLive`) pin the verifiers' repros and the bug classes the fuzzer found, and the verifier's own 4 repro vectors
  are added as `experiment/w2fix4-v4r-*` and `replay/w2fix4-v4r-*`; all 17 pass on js and jvm.
- **Changed expected value.** `experiment/what-if-wall-uses-recorded-durations`: wouldStopAt 2 / 3 steps becomes 1 /
  2 steps, the live run's answer (the old value encoded verify:replay MAJOR 2, a wall stop reported one step late). It is
  inside the same unreleased major (corpus 3.0.0).

### Wave-2 fix 3: what-if over forks, tool-call counts, replay of rejected usage

Folded into the unreleased 2.0.0 (corpus 3.0.0): no existing vector's `expected` changed; 17 vectors were added
(`budget/w2fix3-*`, `replay/w2fix3-*`, `experiment/w2fix3-*`, pass on js and jvm; 16 of them fail on the previous head on
both surfaces, the 17th is a control).

- **replayWhatIf over a cut fork branch (verify:parity MAJOR).** The what-if required its steps to be an index prefix of
  the recording, so a budget that cut a fork branch with a retried proposer (MoA, maxRetries 2, caps 150/100/75/45) threw
  "what-if replay diverged: step 1: node p1 vs p2" although the budget answer existed. Steps are now matched by node and
  occurrence (JS `replay.js`, Kotlin `Replay.kt`); the answers equal the live runs. `wouldStopAt` is the recorded index of
  the last step that ran (after-step) or of the first recorded step that never completed (before-step); for a prefix run
  these are `n - 1` and `n` as before. Divergence is still raised for a step the recording never made, out-of-order
  decisions and a changed definition, and now also for a failure the replay itself raised (a recorded edge the definition
  does not have, a node asked for an output the recording lost), which used to come back as a plain FAILED_SAFE answer.
- **toolCalls counts are validated like token counts (verify:parity minor 1, verify:money minor 1).** A negative,
  fractional, string, boolean or non-finite `toolCalls` report is rejected (`LOOP-USAGE-INVALID`, hook error
  `LOOP-USAGE-001`), never added or truncated (the JVM truncated 0.6 to 0; both surfaces added negatives and JS dropped
  strings). The attempt's usage is not measured, the tool-call count becomes unknown (`usage.toolCallsUnknown`) and a
  `toolCalls` cap stops the run ("tool-call count unknown - cannot enforce the tool-call budget"); a report whose only
  bad field is `toolCalls` leaves the token count known. A subloop child's unknown tool-call count reaches the parent.
  The scenario harnesses report `usageToolCallsUnknown`.
- **Recordings keep rejected usage (verify:money minor 2).** Steps and attempt usage in a recording carry `usageInvalid`
  and `toolCallsInvalid` (the messages name the rejected values), and replay re-reports them as rejected, so `replayRun`
  and `replayWhatIf` reproduce a run with a rejected report exactly (stop reason and dimension), on-device and cloud.
- **Minors.** The studio cost field shows the stricter cap when `amountMinor` and `amount` disagree (`costMinorOf` uses
  `budgetCostOf`); the library's loop-file door and `importAny` accept a leading UTF-8 BOM (as Kotlin's MiniJson does;
  the source digest still covers the file as picked); `exportAny` scans the `loop-file` and `bpmn` formats as it scans a
  package and throws `PackageError` on an ERROR finding; the studio reports "nothing to import" (`empty`, `notice`) for
  an empty bundle or array.

### Wave-2 fix 2: contract text, JVM library, usage inputs

Folded into the unreleased 2.0.0 (corpus 3.0.0): no existing vector's `expected` changed; vectors were added and four
JVM statuses flipped from `xfail` to `pass`.

- **D2 contract text (verify:io MAJOR).** `docs/loop-engine/AMENDMENTS-PROPOSED.md` A1 and the BudgetCost `$comment`
  (schema file and `schemas.js`) said `amountMinor` wins over a conflicting legacy `amount`; the engine enforces the
  smaller cap. The text now states the enforced rule (the smaller cap is enforced and validation warns
  LOOP-BUDGET-003), and a test reads A1, the schema comment and the engine together.
- **Registry (D4).** The proposed v1.1 registry gains `LOOP-BUDGET-003` (no alias), `LOOP-BUDGET-004`
  (`LOOP-BUDGET-OVERRIDE`), `LOOP-BUDGET-005` (`LOOP-MONEY`), `LOOP-PRICING-001` (`LOOP-PRICING-RATE`) and
  `LOOP-USAGE-001` (`LOOP-USAGE-INVALID`); A2 lists them; `codes.js` exports `RUNTIME_CODES`. `test/codes-registry.test.js`
  now checks every `LOOP-*` and named code the JS and Kotlin sources emit against the v1 and proposed v1.1 registries.
- **Kotlin `LoopLibrary`.** Same built-in protection and copy semantics as `library.js`: an import of a built-in id is
  refused (LOOP-ID-002), a built-in id never resolves to another row, `remove()` deletes stored rows that share a
  built-in id, `get()`/`list()` return copies, `install()` re-scans, re-validates and re-identifies each candidate. The
  4 `roundtrip/w2fix-library-*` vectors pass on the JVM.
- **Usage inputs (verify:parity minors 1 and 2).** Token counts must be non-negative integers on both surfaces. A
  fractional, negative, string or non-finite report is rejected (`LOOP-USAGE-INVALID`): the attempt's usage is
  `not-measured`, the run fails closed on money and tokens (`usage.tokensUnknown`; a token cap stops with
  "token count unknown"), and `hookErrors` records it. `priceStep` never coerces or truncates a count. New exports in
  `budget.js`: `tokenCountIssue`, `USAGE_INVALID_CODE`, `UNKNOWN_TOKENS_STOP_REASON`; Kotlin `Budget.tokenCountIssue`,
  `Pricing.priceStepRaw`.
- **Subloops (verify:money minor 1).** A `BOUNDED_SUBLOOP` attempt (host-run or engine-run) that reports tokens without a
  cost or a tier is `not-measured`, never free; an engine-run child that spent nothing reports `costKnownZero`.
- **Docs.** `replayWhatIf` over a subloop step is conservative (documented in `replay.js` and the README);
  `DECISIONS.md` names engine 2.0.0 and corpus 3.0.0 (a test checks the versions and the CHANGELOG heading).
- **Corpus.** New vectors `budget/w2fix2-*` (12, js and jvm). Scripted runs observe `usageTokensUnknown` and
  `hookErrorCodes` (both surfaces).

### Wave-2 fix A: money and runtime

The major part of this release: the orchestrator's D2 rounding ruling changes two existing
`expected` values (`ledger/explicit-price-is-an-estimate-not-measured`, `ledger/placeholder-price-is-flagged-and-never-measured`:
`estCostMinor` 15 -> 16) and the result of `moneyMinor`. No export was removed or renamed; vectors were added.

- **Rounding (D2 ruling).** Money accumulates exactly in micro-minor units and is enforced and reported as the ceiling
  in minor units (run meter, branch shares, experiment pool, ledger total). `moneyMinor` is the ceiling of the exact
  price (it floored each direction). A priced StepCost carries `micro`; Money may carry `microMinor`. New exports in
  `budget.js`: `MICRO_PER_MINOR`, `microToMinor`, `costMicroOf`, `toMicroMinor`, `moneyBudgetConflict`; in `pricing.js`:
  `rateMicroPerToken`, `moneyMicro`. `GraphRunResult.totalCostMicro` and `usage.costMicroMinor` give the exact amount.
- **Subloops.** A child's usage charged to the parent is its usage meter (every attempt), not its completed steps
  (review MAJOR 1). A subloop attempt that reported nothing is `not-measured` (review MAJOR 2).
- **What-if.** `replayWhatIf` replays every recorded attempt, failed and retried ones with their spend (review MAJOR 3).
- **Experiments.** A `BOUNDED_SUBLOOP` node can bill: it is estimated from the given estimates or refused at
  pre-flight, never reserved at 0 (review MINOR 1).
- **Forks.** `usage.overshoot` reports how far a run went past a limit; at a fork it is bounded by one in-flight step
  per running branch (review MINOR 2).
- **Money fields.** Conflicting `amount` and `amountMinor`: the stricter cap wins and validation reports
  `LOOP-BUDGET-003` (WARNING, proposed v1.1; `PROPOSED_RULES` in `validate.js`) (review MINOR 3). A fractional legacy
  `cost.amount` fails PREFLIGHT with `VALIDATION_FAILURE` (review MINOR 4).
- **Rounds.** `budgets.rounds` is counted per token (review MINOR 5; the rule is in `docs/loop-engine/DECISIONS.md` D2).
- **Corpus.** New vectors `budget/w2fix-*` (13), `validate/w2fix-*` (2), `experiment/w2fix-*` (4, JS only). Scripted
  runs accept `options.pricingBook` and observe `usageOvershoot`, `usageTokens` and `usageRounds` (both surfaces).
- **Kotlin.** The same changes in `Budget.kt`, `Pricing.kt` (`ModelPricing` rates are `Double`, with the `Long`
  constructor kept), `UsageMeter.kt`, `GraphRunner.kt`, `Subloop.kt`, `Ledger.kt`, `LoopRunDriver.kt` and `Validate.kt`.

### Wave-2 fix B: library, contracts, studio, parity minors

Fixes for the wave-2 verifiers' findings (library, contracts, studio, parity minors). **Version note for the integrator:**
three existing vectors had their copy of fixture `valid/01` (input, and `noop-fixture-01`'s expected `/definition`)
amended from `cost.amount 0.05` to `cost.amountMinor 5 USD`, which owner decision D2 explicitly orders; by the rules
above that is a **major corpus bump** (3.0.0). The contract amendment is additive (the v2 schema now also accepts
`amountMinor`; the summary schema gains an optional `aggregateCost`), and two behaviours tighten (the `-ci` folding of
U+0130/U+0131, integer-only overrides and pricing rates), so the engine bump is the integrator's call (minor at least).
Neither `VERSION` nor `version.js` is bumped on this branch, to avoid conflicts between the parallel fix branches.

- **Library (verify:io MAJOR):** an import can never take over a built-in loopId: another version of a built-in, or the
  same version with other content, is refused with LOOP-ID-002; a built-in id never resolves to a stored row; `remove()`
  deletes stored rows that share a built-in id (migration for rows imported before), the built-in itself still cannot be
  removed. Vectors `roundtrip/w2fix-library-*`.
- **Library minors:** `get()`/`list()` return deep copies and built-ins are frozen copies; `install()` re-copies, re-scans,
  re-validates and recomputes the identity of each candidate; `previewImport`'s `loops` are copies of the candidates;
  `importAny` passes its options (channel, sourceName, limits, validate) to a library and records the digest of the
  file the person picked. New `exportAny(defs, format)` (`loop-file`, `floop-json`, `bpmn`) and `EXPORT_FORMATS`;
  `importAny` reports text that is neither JSON nor XML as the loop-file scan does (`REJECTED_UNSAFE`, LOOP-PKG-003).
- **D2 contract half:** the shared copy of `loop-definition.v2.schema.json` accepts `amountMinor` + `currency` (legacy
  `amount` still read); fixture `valid/01` amended to `amountMinor` 5 USD; LOOP-BUDGET-001 counts `amountMinor` (JS and
  Kotlin); `setBudget('cost', { amountMinor, currency })`; `summarize` adds `aggregateCost` in minor units (summary schema
  copy amended); `bucketCostMinor`. Four vectors flipped from `xfail:owner decision D2` to pass.
  `docs/loop-engine/AMENDMENTS-PROPOSED.md` holds the text for Fonebrew ratification (D2, D4, D7, D8, D5).
- **D4:** `codes.js` (`SCHEMA_CODES`, `STAGE_PRESENTER_CODES`, `DESIGNER_CODES`, `LIBRARY_CODES`, `V1_1_CODES`,
  `registryCodeOf`); the proposed v1.1 registry lists them as aliases of numbered codes; designer findings and
  `LibraryError` carry `registryCode`; `test/codes-registry.test.js` ties constants, registry and emitted codes.
- **Designer and studio (WP-18 regressions):** new ops `setStart`, `setEnd`, `setCategory`, `setOnFailure`, `retarget`,
  `renameStep` (in `DESIGNER_OPS`); the studio inspector uses them and imports/exports through `importAny`/`exportAny`
  (`importStudioText`, `exportStudioText` and the model's `importText`/`exportText` are now async; new `exportStudioFile`,
  `costMinorOf`, `FAILURE_STATES`).
- **Parity minors:** `-ci` conditions use Unicode simple case folding on JS and JVM (U+0130/U+0131 match only themselves);
  `validateDefinition` never throws on a field of the wrong type (JS reads arrays as Validate.kt does; sweeps on both
  surfaces); per-run budget overrides must be whole numbers on both surfaces (`MoneyError` `LOOP-BUDGET-OVERRIDE`;
  the JVM used to truncate, JS kept the fraction); a pricing rate must be a finite number at least 0 (`MoneyError`
  `LOOP-PRICING-RATE`), and a fractional rate is priced exactly under fix A's rounding ruling (see Integration below); the subloop carve and the
  experiment deadline round wall time down to whole ms; the JVM condition harness keeps `output: null`; the JVM status
  of `packageScan/fonebrew-inventory-path-traversal` names its WP-05 owner.

### Wave-2 fix C: Kotlin port completion (WP-17)

On its own a minor change (vectors added, status flips, no `expected` changed, no export removed).

- **Kotlin `:loop-engine`.** Ports of `xml.js`, `bpmn.js`, `package.js`, `library.js` (`importLoops`, `importAny`,
  `createLibrary`), `lineage.js`, `compat.js`, `progress.js`, `runs.js`, `summary.js`, `experiment.js` and the
  runtime-12 replay (`replay.js` and the replay half of `run-driver.js`: attempt records, decisions, the structured stop,
  the replay wall, what-if). The runner gains the WP-16 events (`run:started`, `run:finished`, `node:entered`, `edge`,
  `step:delta`; `stepIndex` on `node:failed` and `node:retry`). 162 vectors flip from `jvm: xfail:WP-17` to `pass` (82 codec, compat and replay, 35 progress and summary, 39 experiment, 6 library); the
  JVM passes 590 of 628 (all but `editScript`, WP-20, and the 5 vectors that fail on every surface).
- **JS harness fix.** The `experiment` kind's `interval` op called `index.js` `percentile` (runs.js, q in 0..1) since
  the wave-2 rename, so `p = 50` gave the maximum. It now calls `experimentPercentile` (p in 0..100), as the op is
  documented. New vector `experiment/w2fixc-percentile-is-p-in-0-to-100` (fails on the old harness).
- **Differential test.** `test/differential/gen.mjs` (seeded inputs plus the JS observation) and the JVM
  `DifferentialTest`, which must agree on every case; CI runs it with Node 20.
- **Statuses.** `packageScan/fonebrew-inventory-path-traversal` names its open owner (WP-05) on the JVM too, instead of
  the default `xfail:WP-17`. `roundtrip/wp12-package-fonebrew-valid-01` passes on JS and the JVM once fix B's D2
  fixture amendment is merged.

## 1.2.0

Wave 2 of the loop-engine programme (`docs/loop-engine/PLAN.md`), with the owner decisions D1-D10 approved on
2026-12-09 and recorded in `docs/loop-engine/DECISIONS.md`. **Minor:** no conformance vector's `expected` value changed
and no export was removed or renamed (checked against `claude/loop-engine-wave1` `d8b5c9f` by script); new modules,
exports, kinds and vectors, and status flips from `xfail` to `pass`. The Kotlin `:loop-engine` Gradle version moves from
`0.1.0` to `1.2.0`, equal to `ENGINE_VERSION` as the versioning rules ask (a test now checks it).

The conformance corpus `VERSION` goes from 1.0.0 to **2.0.0**: besides the added vectors, 15 vectors were removed
(owner decision D5), and other repositories cite vector ids. The removed vectors carried copies of Forge's six built-in
loops, which are PolyForm-NC in Alloy: `semanticDigest/wp02-forge-*` (6), `packageScan/wp05-forge-*` (6),
`validate/wp02-forge-quick-pass-clean`, `validate/wp02-fraction-in-presentation` and `validate/wp02-fractional-default`.
Their digests are pinned in `test/forge-builtins.test.js`, which reads the loops from an Alloy checkout when
`ALLOY_FORGE_LOOPS` is set (and skips otherwise); the two LOOP-PKG-003 cases are kept on a repo-authored definition as
`validate/d5-*` (same rule, same pointers), and a test fails if a Forge built-in is copied into the corpus again.

### Integration (wave 2)

- **Merges.** Real merges, in dependency order: WP-03, WP-07, WP-13, WP-12, WP-11, WP-14, WP-15, WP-16, WP-18, WP-17.
- **graph-runner.js.** WP-16's RunProgress emits (`run:started`, `node:entered`, `edge`, `step:delta`, `run:finished`,
  `stepIndex` on `node:failed` and `node:retry`, `model` on `node:started`) and its replay hooks (`replayWall`,
  `ReplayedAttemptError`, `errorRecord`, `endedBy`) are ported onto WP-14's token walk. Events inside a parallel
  branch carry `branch`; a branch's first `node:entered` names the fork edge (an `edge` event is emitted for it), and
  the node after a join names none.
- **Replay of parallel runs with attempt records.** The replay matches recorded attempts per node in recorded order,
  not in one global order, and `compareRuns` compares the attempt sequence per node: a parallel run (WP-14) replays the
  same whatever order its branches dispatched in.
- **`replayWhatIf` (WP-15) after WP-16.** A what-if replays the recorded steps under the asked budget on the virtual
  clock; the recorded stop (WP-16's attempts, decisions and stop) is not replayed, or it would override the very budget
  being asked about.
- **run-driver.js.** WP-17b's egress re-check and WP-16's replay control both supply the runner's `authorize` hook: a
  replay answers it from the recording; a live run goes through the egress check in front of the host's hook.
- **index.js export clashes.** `percentile` is `runs.js`'s (q in 0..1); `experiment.js`'s (p in 0..100) is exported as
  `experimentPercentile`. `definitionPackageDigest` is `lineage.js`'s (synchronous; `summary.js` keeps its async
  equivalent internally, same IntegrityRef).
- **One runner registry.** `test/conformance/kinds/roundtrip.js` dispatches op `library` (WP-11) and the codec ops of
  `test/conformance/roundtrip-codec.js` (WP-12).
- **Fail-closed money (WP-13) in tests merged from other packages.** The WP-03 closed-set loop test, the WP-12 mapped
  refine-loop test and the two loop-studio tests that run mocks bind their model steps on-device (`tierOf`), as WP-13
  did for its own mocks; loop-studio's own run binds its category mocks on-device (a host executor keeps the host's
  pricing).
- **Timing races fixed.** `scenario/r12-external-abort-while-suspended` suspended at 2 ms, and the run-driver suspend test
  at 8 ms; a suspend before RUNNING is ignored, so both failed now and then under load. The vector's input now
  suspends `onState: RUNNING` (expected unchanged, noted in the vector) and the test waits for RUNNING.
- **loop-studio (WP-18)** is not part of this package: it now edits only through `designer.js` (see
  `web/loop-studio/README.md`).
- **Schemas.** `schemas.js` regenerated with every embedded schema (definition, run, run summary, compatibility report,
  fork lineage, installation; the rule, semantic-digest and capability-id registries).

### WP-03: condition language fb-cond-1 and the gateway policy (D1)

- **Conditions: fb-cond-1 (owner decision D1).** The typed expression language plus Fonebrew's closed set as sugar
  with Kotlin's meaning (`not approved`, `contains(x)`, `contains-ci(x)`, `equals(x)`, `equals-ci(x)`, `startsWith(x)`,
  `startsWith-ci(x)`, `length>N`, `length<N`, `is-empty`, `is-not-empty`), composable with `&&`, `||` and `!`; 64 KiB
  input cap; Kotlin whitespace, case and code-point rules. `def.conditionLanguage` (default `fb-cond-1`) is checked by
  validation and the gateway policy and recorded by the designer when it writes a condition. `check(src, {language,
  fields})` returns `warnings` and, given the output fields, rejects unknown roots. New exports: `CONDITION_LANGUAGE`,
  `CONDITION_LANGUAGES`, `CONDITION_INPUT_CAP`, `CONDITION_MAX_TEXT`, `CONDITION_RESERVED_ROOTS`,
  `isSupportedConditionLanguage`, `describeCondition`, `parseClosedSet`, `SUPPORTED_GATEWAY_TYPES`, `gatewayTypeOf`.
- **Gateway policy.** Every decision carries a `reason`; `RecordingGatewayPolicy` stores it, replay reproduces it and
  the runner's `gateway` event reports it (parity-06). `PARALLEL` / `INCLUSIVE` gateways throw `GatewayEvaluationError`
  instead of running one branch (runtime-07; fork/join is WP-14).
- **Validation (LOOP-GRAPH-003).** Errors for an outcome with a null, empty or blank condition, a `gatewayType` other
  than `EXCLUSIVE`, and an unsupported `conditionLanguage`.
- **Behaviour changes.** The reserved roots `params`, `round`, `usage`, `output`, `text` resolve before output fields
  (runtime-13). Infix `startsWith` is case-sensitive (it lowercased both sides). A path rooted at `length`, `contains`,
  `equals`, `startsWith` or `is` is a parse error (`length > 3` used to check ok and never match). The `text` root is
  the capped (64 KiB) output text. loop-studio's `connect` / `addOutcome` write the placeholder condition `false`
  (never taken until edited) instead of `null`, which matched unconditionally. Runtime meaning of a null-condition
  outcome in an unvalidated run is unchanged (it still matches in priority order; the runner-level liveness vectors
  rely on it).
- **Corpus.** 52 `condition`, `gateway` and `validate` vectors flipped from `xfail:WP-03` to `pass`; 51 new vectors in
  `condition/wp03-fb-cond-1.json`, `gateway/wp03-policy.json`, `validate/wp03-gateway-rules.json`. The `condition`
  and `gateway` handlers accept `language` (and `fields`); the gateway observation adds `via` and `reason`.

### WP-07: compatibility report (D4)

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

### WP-11: library and import pipeline (D6, D9)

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

### WP-12: `.floop.json` packages, BPMN 2.0 XML, the legacy BpmnGraph mapper

- **Loop packages: `.floop.json` (package.js).** `encodePackage` / `decodePackage` (also `exportPackage` and `importAny` in
  `library.js`). The package carries a LoopDefinition v2 `definition.json` (fb-loop-canon-1 text), a derived
  `definition.bpmn`, docs and licence, a manifest with the per-file inventory and the floop-container-format.v1
  `packageContentDigest`. Decoding runs the safety scan, checks the manifest (schemaVersion 1.x, LOOP-PKG-007 egress
  allowlists), recomputes every inventory digest and the content digest, checks the identity against the definition,
  and reports a carried signature as `SIGNED_UNVERIFIED` (designer-03). Export then import gives a byte-identical
  `definition.json` and an equal `packageContentDigest` (library-01, designer-02, parity-01, consumers-01).
- **Legacy Fonebrew packages** (`fonebrew-loop-package-document`, BpmnGraph inside) are read: integrity is verified
  against the exact bytes Kotlin's org.json wrote (JVM and Android dialects), and the BpmnGraph is mapped to v2.
- **BPMN 2.0 XML (bpmn.js, xml.js).** `toBpmn` / `fromBpmn`: exclusive gateways with `default=` and standard
  `conditionExpression`s, priorities and every v2 field in `extensionElements` under
  `https://fonebrew.dev/bpmn/loop-definition-v2`; v2 -> BPMN -> v2 is lossless for every definition in the repo.
  Fonebrew BpmnArchive files (`https://fonebrew.dev/bpmn`, legacy `https://aarso.dev/bpmn`) and other tools' BPMN are
  read through the mapper. The XML reader refuses DOCTYPE and ENTITY declarations (designer-09).
- **BpmnGraph mapper (bpmngraph.js).** Kotlin's routing kept: closed-set conditions, then approve/approved/yes ->
  `approved` and refine/reject/no -> `!approved`, then the first conditionless edge as the explicit default. No first-edge
  fallback: a node whose edges all carry conditions gets a terminal-failure default, with a note naming the edge Kotlin
  would have taken. `ext.systemPrompt` / `ext.prompt` -> `config.systemPrompt`, `arg.*` -> tool `config.args`.
- **New exports:** `encodePackage`, `decodePackage`, `PackageError`, `PACKAGE_FORMAT`, `PACKAGE_FORMAT_VERSION`,
  `PACKAGE_FILE_EXTENSION`, `PACKAGE_MEDIA_TYPE`, `MANIFEST_SCHEMA_VERSION`, `toBpmn`, `fromBpmn`, `BpmnError`,
  `LOOP_V2_NS`, `FONEBREW_BPMN_NS`, `LEGACY_AARSO_BPMN_NS`, `mapBpmnGraph`, `isBpmnGraph`, `LEGACY_DEFAULT_BUDGETS`,
  `parseXml`, `writeXml`, `XmlError`, `importAny`, `exportPackage`.
- **Vectors:** 51 new `roundtrip/wp12-*` vectors (kind `roundtrip`, ops `package`, `decode`, `bpmn`, `bpmnRead`,
  `bpmngraph`, `importAny`); `roundtrip/wp12-package-fonebrew-valid-01` is `xfail:WP-13` (owner decision D2: cost 0.05).

### WP-13: money, budgets, pricing, ledger (D2, D3)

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

### WP-14: fork/join and bounded subloops (D7)

Owner decision D7 is approved; the version bump is left to the integrator (minor: new features and vectors, one
`xfail` flip; no `expected` value changed).

- **Fork/join (runtime-07).** `GatewayDefinition.gatewayType` `PARALLEL` / `INCLUSIVE` with `joinNodeId` and optional
  `maxParallel` run as block-structured token fork/join in `GraphRunner`: bounded concurrency (default 4), a budget
  share per branch, sibling cancel on a branch stop, results and recordings merged in branch order, per-branch replay
  queues, one human prompt at a time. Policies gain `chooseAll` (`chooseAllOutcomes`, `chooseAllWith`); `choose`
  still throws at a fork. New run options `maxParallel` (GraphRunner, LoopRunDriver). WP-03's validation refusal of
  the two types becomes the fork/join structure rules (`LOOP-GRAPH-003`); WP-03's refusal vectors still hold (their
  gateways have no join) and only their notes changed.
- **Bounded subloops (runtime-11, §17).** New `subloop.js`; run option `resolveSubloop`. Depth limit (R15 flips to
  `pass`), child budget carved from the parent and charged to it, non-transitive authority, explicit input/output and
  terminal-state mappings, package-digest pinning for `REFERENCED_SUBLOOP`. `evaluateVerification` moved to
  `validate.js` (still exported from `run-driver.js`). `resolveCost` reads a `costUnknown` reason.
- **New exports:** `MAX_SUBLOOP_DEPTH`, `SubloopError`, `SubloopFailedError`, `subloopRefOf`, `childTerminalState`,
  `mapChildState`, `FORK_GATEWAY_TYPES`, `isForkGateway`, `chooseAllOutcomes`, `chooseAllWith`, `branchKey`,
  `compareBranchKeys`, `DEFAULT_MAX_PARALLEL`.
- **Behaviour a host sees.** Steps and events inside a branch carry `branch`; `onStep` receives a branch step with
  `index` null (assigned at the join). Recorded fork decisions have `chosenEdgeRef: null` and `chosenEdgeRefs`. A
  `BOUNDED_SUBLOOP` node with a resolver no longer calls a category-keyed executor. Fonebrew's
  `LOOP-VALIDATE-NO-CONCURRENCY` needs an amendment for D7.
- **Corpus.** `scenario/wp14-fork-join-subloops.json` (16 vectors: Distiller MoA and sample-vote topologies, layers,
  `maxParallel`, inclusive sets, branch failure, branch budget share, cancel, subloop spend, carve, authority,
  mapping, digest pin, depth), `validate/wp14-fork-join-rules.json` (11), `scenario/r15-subloop-depth-is-enforced`
  flipped from `xfail:WP-14` to `pass`.

### WP-15: experiments and what-if replay (D8)

Owner decision D8 is approved: the experiment record is a new contract defined here, proposed for Fonebrew
ratification. The version bump is left to the integrator (new exports and vectors: minor).

- **Experiments (`experiment.js`; analytics-01/04/08).** `runExperiment` runs N arms (loop, params or model binding
  variants) for `trials` under ONE cap shared across all arms (`SharedBudgetPool`, consumed as the WP-13 `budgetPool`):
  per-attempt reservations, so concurrent arms cannot overspend together; a run starts only when the pool can cover the
  arm's cheapest path; remaining arms end `CANCELLED` with `BUDGET_*`; fail-closed on unknown cost under a money cap.
  Pre-flight estimate (`cheapestRun`, `worstRun`) and refusal; `stopRule: 'early-winner'`; seeded arm order
  (`experimentSchedule`, mulberry32 + Fisher-Yates); Wilson and Student t 95% intervals; ranking (pass rate, score,
  cost) and a clear-winner-or-not verdict. Exports: `runExperiment`, `SharedBudgetPool`, `experimentSchedule`,
  `mulberry32`, `wilsonInterval`, `meanInterval`, `percentile`, `rankArms`, `compareArms`, `stepEstimate`,
  `validateExperimentRecord`, `experimentSchema`, `EXPERIMENT_FORMAT`, `EXPERIMENT_SCHEMA_VERSION`.
- **Contract.** `contracts/loops/loop-experiment.schema.json` (`loop-experiment/1`, schema 1.0.0), embedded as
  `experiment-schema.js` by `tools/embed-experiment-schema.mjs` (a test fails if it is stale).
- **Replay (analytics-13).** `replayWhatIf(def, recording, { budget })` reports where and at what spend a different
  budget would have stopped a recorded run, instead of throwing `ReplayDivergenceError`. `compareRuns` now includes
  usage (tokens, tool calls, money outcome) in its drift report; `{ usage: false }` turns it off. A replay that
  reproduces the steps but not their usage now diverges.
- **Vectors.** `conformance/loops/experiment/*` (35 vectors): the analytics-08 repro, concurrency, token cap,
  fail-closed unknown cost, pre-flight refusals, comparison verdicts, seeded schedule, intervals, what-if replay and
  the record schema.

### WP-16: run records, analytics, summary, progress; replay of failed runs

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

### WP-17: Kotlin `:loop-engine` on LoopDefinition v2 (D10)

Owner decision D10 (retarget first): the JVM module implements the engine on v2 directly, against the corpus. No
`expected` value changed; only `status.jvm` fields flipped (365 vectors), each one because the JVM now meets it.

- **Ported** (`loop-engine/src/main/kotlin/com/asystemofcells/loop/engine`): conditions (fb-cond-1, D1), gateway
  policies with reasons, fork decisions, recording and per-branch replay, params, money and limits (D2) with
  `UsageMeter`, pricing, static validation with every JS rule code, the package scan on the shared pattern registry,
  `packageContentDigest`, the ledger projection and D3 tags, the TYPED_TOOL egress preflight (WP-17b), `GraphRunner`
  (budgets, wall clock, retries, timeouts, grace windows, fork/join with branch shares, subloops, rounds),
  `LoopRunDriver` (the full §9 state machine, real attempt timestamps, schema-valid LoopRun, recording and replay) and
  the BpmnGraph mapper.
- **JVM corpus.** Every vector of `budget`, `condition`, `gateway`, `ledger`, `packageContentDigest`, `params` and
  `scenario` passes on the JVM, plus 31 of 32 `packageScan` (the other is `xfail:WP-05` on every surface), 31 of 32
  `validate` (`xfail:owner decision D2` everywhere), 1 of 3 `replay` (`xfail:runtime-12` everywhere) and the 9
  `roundtrip` `bpmngraph` vectors. Still `xfail:WP-17` on the JVM: the `roundtrip` ops `package`, `decode`, `bpmn`,
  `bpmnRead` and `importAny`. `editScript` stays `xfail:WP-20`.
- **One pattern list.** `scan-patterns.js` is exported as `loop-engine/src/main/resources/loop-contracts/scan-patterns.json`
  by `tools/export-scan-patterns.mjs`; `test/scan-patterns-export.test.js` fails while the copy is stale.

### WP-17b: tool egress preflight

Companion of WP-17 (the Kotlin port), so both surfaces gate tool egress the same way (runtime-16, parity-09).
No `expected` value changed.

- **`egress.js` (new).** Port of Fonebrew `RunPlan` / `RunConfirmation` / `EgressNotice` onto LoopDefinition v2:
  `planRun(def, registry, params)` lists every `TYPED_TOOL` node's tool, hosts (after `${param}` substitution) and
  argument summary, plus unsupported tools and invalid nodes; `uncovered`, `accepting`, `preflightEgress` (Kotlin's
  order: unsupported, invalid, uncovered), `callTimeGaps` and `egressNotice`. A node's tool id is `config.tool`, else
  `implementation.capabilityId`, else a `tool:` slot id.
- **Run driver.** New option `toolPlan: { registry, confirmation }`. With it, PREFLIGHT refuses a run whose tool is
  unknown or whose arguments are invalid (`VALIDATION_FAILURE`) or whose tools and hosts are not all confirmed
  (`egress not confirmed: ...`, `POLICY_BOUNDARY`), before any step runs; and before every tool dispatch the hosts the
  node is about to contact are re-checked (a gap stops the run `STOPPED_POLICY`). Without `toolPlan` nothing changes:
  host executors own egress, as before. The engine still never calls a tool or the network itself.
- **New exports:** `planToolRun`, `uncoveredEgress`, `acceptToolPlan`, `preflightEgress`, `egressCallTimeGaps`,
  `egressNotice`, `toolIdOf`, `toolArgs`, `rawToolArgs`, `findTool`, `isToolNode`, `EGRESS_NOT_CONFIRMED`,
  `UNSUPPORTED_TOOL`.
- **Corpus.** `scenario/wp17b-egress-preflight.json` (7 vectors); the scenario harness takes `options.toolPlan`.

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
