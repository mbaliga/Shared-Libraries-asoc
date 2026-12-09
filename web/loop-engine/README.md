# loop-engine — Fonebrew's loop engine, on the web

A dependency-free ES-module loop engine modelled on Fonebrew's `domain/loop` (`mbaliga/android-ide-core`, commit
`f23f6e491f449fc8acf3ee77adc0d44916dde945`, whose ratified docs and registries are the source of truth for loop
semantics). It is not a line-for-line port: Fonebrew runs a BpmnGraph model with a closed set of label conditions, this
engine runs LoopDefinition v2 with typed conditions, and the two still differ (see the conformance corpus in
[`conformance/loops/`](../../conformance/loops/README.md), whose xfail vectors list the known gaps). It loads and statically
validates a **LoopDefinition v2**, runs it through host-supplied executors, drives the **§9 run state machine**, and
keeps an append-only ledger. No runtime dependencies, no bundler, no network: the engine never calls a model, tool or
person itself — the host does, through executors. Consumed by copying, like the other `web/` modules.

```js
import { LoopRunDriver, validateDefinition, replayRun } from './loop-engine/index.js';

const report = validateDefinition(def);              // { valid, findings: [{ code, severity, message, objectId… }] }
const driver = new LoopRunDriver({
  executors: {                                       // nodeId | capabilityId | slotId | category  ->  fn
    MODEL_INFERENCE: async (node, input, ctx) => { ctx.reportUsage({ tokensIn: 120, tokensOut: 60 }); return await callMyModel(input.system, input.user, ctx.signal); },
    VERIFIER:        async (node, input, ctx) => ({ passed: true }),
    HUMAN_DECISION:  async (node, input, ctx) => await askThePerson(node, ctx.signal),
  },
});
const handle = driver.start(def, 'objective', { params: {}, budget: { maxSteps: 8 } });
handle.on('*', (e) => console.log(e.type, e));       // state, node:started, node:finished, gateway, budget, verifier, done…
const { run, result, ledger, recording } = await handle.promise;   // run is a loop-run.schema.json LoopRun
await replayRun(def, recording);                     // deterministic replay, no executors consulted
```

## Files

| File | What it is | Kotlin counterpart |
|---|---|---|
| `index.js` | Public surface (re-exports everything below). | — |
| `version.js` | `ENGINE_VERSION`, equal to `package.json` `version` (rules in `CHANGELOG.md`). | — |
| `validate.js` | JSON Schema layer + the `LOOP-*` semantic rules (table below), deterministic findings. | rule registry `loop-validation-rules.v1.json` |
| `jsonschema.js` | A small draft-2020-12-subset validator (`$ref`, `if/then`, `oneOf`, …) enough for the two schemas. | — |
| `conditions.js` | Typed gateway conditions: tokenizer, parser, static type check, evaluator. | None yet: Kotlin `ConditionSyntax`/`ConditionEvaluator` is a different, closed grammar (`contains(x)`, `length>N`, ...); only `approved`/`!approved` mean the same on both (corpus `condition/*`) |
| `gateway.js` | `conditionGatewayPolicy`, `RecordingGatewayPolicy`, `ReplayGatewayPolicy`. | `GatewayPolicy`, `ConditionGatewayPolicy`, `RecordingGatewayPolicy` |
| `graph-runner.js` | `GraphRunner`: walks the graph through executors; budgets, hard cap, retries, timeouts, cancellation. | `GraphRunner` |
| `run-driver.js` | `LoopRunDriver`: the live §9 state machine around the runner; builds the `LoopRun`. | `LoopRunDriver` |
| `states.js` | The 17 run states, transition table, terminal reason categories, event-log checker. | `contracts/kotlin/LoopRuntimeContracts.kt` |
| `ledger.js` | `RunLedger` (append-only), `toLedgerEntries` (step rows, tool rows, rows for charged attempts that never became a step), `measuredTotalMinor`, `toTreeNodes`, `readTag` (D3 aliases). | `GraphRunLedger`, `GraphRunLog` |
| `budget.js` | Money (`{amountMinor, currency}`, ISO 4217 exponents, `toMinor`), `effectiveLimits`, `UsageMeter` (charges, pre/post checks, `remaining`, budget pool), the stop-reason vocabulary and alias table. WP-13, owner decision D2. | `LoopBudget` |
| `pricing.js` | `PricingBook` (explicit entries vs the placeholder fallback), `moneyMinor`, `priceStep` (Kotlin `StepPricing.price`), `resolveCost` (the one per-attempt cost the budget and the ledger both use). | `PricingBook`, `UsagePricing`, `StepCost`, `StepPricing` |
| `replay.js` | `replayRun`, `compareRuns` (usage included in the drift report), `replayWhatIf` (would a different budget have stopped this recorded run, where, at what spend). | `RecordingGatewayPolicy` (used for replay) |
| `experiment.js` + `experiment-schema.js` | `runExperiment`: N arms under one cap shared across all arms (`SharedBudgetPool`, the WP-13 `budgetPool`), pre-flight estimate and refusal, early stop, per-arm statistics with 95% intervals, ranking and a clear-winner-or-not verdict, the experiment record (`contracts/loops/loop-experiment.schema.json`, embedded by `tools/embed-experiment-schema.mjs`). WP-15, owner decision D8. | None yet (proposed for Fonebrew ratification) |
| `params.js` | `${key}` placeholders; refuse-to-start when one is unbound. | `LoopParams` |
| `loop-config.js` | The canonical proposer/critic loop as an editable config <-> LoopDefinition. | `LoopConfig`, `LoopConfigBpmn` |
| `digest.js` | `canonicalize` (pure fb-loop-canon-1: NFC, UTF-16 key order, integers only, LOOP-PKG-003 on anything else), `parseCanonicalJson` (text-level number rules), `semanticDigest` (exclusion list, then canonicalize, then SHA-256) and `packageContentDigest` (canonical file list). Vectors: `conformance/loops/{canonicalize,semanticDigest,packageContentDigest}`. | `canonicalization.v1.json`, `semantic-digest.v1.json`, `floop-container-format.v1.json` |
| `designer.js` | The designer core every app shares: step kinds a host registers, drafts (steps and wires over a definition), pure edit operations with undo, gateways built from wires, `validateLoop`. See `DESIGNER.md`. | `GraphEdit`, the phone presenters' rules |
| `library.js` | The loops an app has (shipped, yours, imported), the **one loop file format** (`asoc.loops`), import with validation, and the run record. Storage is injected. | `LoopCatalog`, `LoopPackageCodec` (the `.floop` container is separate) |
| `package-scan.js` + `scan-patterns.js` | The package safety scan every import and export runs: `scanDefinition(def)`, `scanPackage(textOrDoc)` (`.floop.json`, the Fonebrew package document, `asoc.loops` bundles, bare definitions) returning `{ ok, findings: [{ code, severity, path, nonDismissible, class, message }] }` for `LOOP-PKG-001/002/003/005/006/008`. Every string and member name is walked; the patterns are plain data (`SCAN_PATTERNS`) so the Kotlin port uses the identical list. Not yet called by `library.js` (WP-11). | `LoopPackageCodec` scans (widened per designer-10) |
| `compat.js` | Can this app run this loop? Outcome levels per node against an app profile; MCP servers map to capability IDs. | `LOOP_COMPATIBILITY_CONTRACT.md` §3 (partial) |
| `schemas/` + `schemas.js` | The copied schemas, registries and fixtures, and their embedded form. See `schemas/SOURCE.md`. | `schemas/loops/**`, `fixtures/loops/**` |

`npm test` runs the engine's unit tests and the shared conformance corpus (`test/conformance.test.js` over
[`conformance/loops/`](../../conformance/loops/README.md)) with `node --test` (Node 22+ for the test script's glob; the
engine itself runs on Node 20); at 1.1.0 that is 509 tests, 304 of them the corpus (303 vectors plus the file check;
240 pass and 63 are known failures on js). CI: `.github/workflows/web-loop-engine.yml`. To refresh the schemas, re-copy them, update
`schemas/SOURCE.md`, then run `node tools/embed-schemas.mjs` (a test fails if `schemas.js` drifts from the JSON).

## Definition model

A LoopDefinition v2 as in `schemas/loop-definition.v2.schema.json`: `nodes` (eight categories), `edges`
(`fromNodeId`, `toNodeId`, `label`, `gatewayId`), `gateways` (`outcomes` with `label`, `conditionExpression`,
`priority`, `targetNodeId`; `exhaustive`; `defaultOrTerminalFailurePath`), `budgets`, `verificationPolicy`,
`terminalStateMapping`. Presentation keys (`presentation`, `layout`, `x`, `y`, `notes`) never affect the semantic digest.
Numbers in a definition are integers within ±(2^53-1); a decimal is a string such as `"0.05"`. A bare fractional number
anywhere in a definition is a LOOP-PKG-003 validation error, and `semanticDigest` throws `CanonicalizationError` for one
outside the presentation keys (canonicalization.v1 numberPolicy).

Engine conventions that live in `additionalProperties` space (so the schema stays untouched):

| Field | Meaning |
|---|---|
| `node.config.systemPrompt` | The node's instruction; `${key}` placeholders are substituted and scanned. |
| `node.config.role`, `.name`, `.model` | Display role, display name, model id recorded on the step (Kotlin `ext["role"]`, `ext["model"]`). |
| `node.config.passthrough: true` | Structural node (start/end marker): no executor, not a step, not counted in budgets. |
| `node.config.iterations`, `.mock`, `.objective` | Used by `loop-config.js` and the studio only. |

## Node execution

`executors[key](node, input, ctx) -> output`. Key resolution per node: `nodeId`, then `implementation.capabilityId` /
`slotId` / `subloopDefinitionRef`, then `category`.

`input` = `{ objective, params, role, system, user, transcript, last, lastRole, outputs, round, stepIndex }` — the Kotlin
runner's system/user/transcript, plus the latest output per node. `ctx` = `{ signal, params, node, round, attempt,
now, emit, usage, remaining, outputs, idempotencyKey, reportUsage({ tokensIn, tokensOut, tier, provider, model,
measured, cost, toolCalls, hosts }) }` (see Budgets below; `remaining` is what is left in every dimension, so a host can
clamp `max_tokens`).
`ctx.signal` is per attempt: it aborts on cancel and on timeout. `ctx.idempotencyKey` (IDEMPOTENT_WITH_KEY nodes) is
the same for every attempt of one visit. A string result is
trimmed (as in Kotlin); any other JSON value is kept as is. A `tokenCounter(node, input, output)` option, as in Kotlin,
supplies counts when an executor reports none. Token totals are `null`, never a fabricated 0, when nothing counted.

Categories: deterministic transformation, model inference, typed tool (counts one tool call unless it reports its own),
human decision and wait/event gate (the run sits in `WAITING_USER` while the executor is pending), bounded subloop
(executor-driven; see deferred), **verifier** (result `true` / `{ passed: true }` is recorded per node and decides
`SUCCEEDED_VERIFIED`), artifact import/export.

## Gateways

Conditions are typed expressions evaluated against the source node's output (fields are top-level identifiers; also
`output`, `text`, `params`, `round`, `usage`): comparisons, `&& || !`, `in [..]`, `contains`, `startsWith`, dotted paths
and indices. No calls, no assignment. `approved` is Fonebrew's legacy sugar (output starts with `APPROVE`). Outcomes
are tried by ascending `priority`; the first match wins; otherwise `defaultOrTerminalFailurePath`; otherwise the run
stops safely (`gateway gap`). A single exit needs no gateway. Static validation parses and type-checks every condition.

## Budgets and stop behaviour (§18)

Effective limits = the definition's `budgets` tightened by the per-run `budget` option (`{ maxSteps, maxWallMs,
maxTokensTotal, maxCostMinor | maxSpendMinor | maxCost (legacy, major units), maxToolCalls, maxRounds }`). WP-13 (owner
decision D2, approved 2026-12-09):

- **Money** is `{ amountMinor, currency }` (integer minor units of an ISO 4217 currency; no exchange rate anywhere).
  The definition budget is `budgets.cost.amountMinor` when present, else the legacy `budgets.cost.amount` (integer
  major units or a decimal string, converted exactly; a legacy bare fraction such as `0.05` is still read).
- **Checks.** Before each dispatch (is there room?), after every step receipt, the terminal step included (did it
  overrun?), and again before a retry is dispatched. The wall clock is a deadline raced against the in-flight attempt,
  which is aborted, so a pending `HUMAN_DECISION` executor is bounded too. `budgets.rounds` bounds back-edge
  traversals (a back edge is an edge into a node on the current depth-first path from the start node).
- **Charging.** Every attempt's usage is charged when it ends, whatever its outcome (failed, retried, timed out,
  cancelled); a report from an abandoned attempt that arrives later is charged when it arrives, until the run ends.
- **Fail closed.** Executors report usage (`tokensIn`, `tokensOut`, `tier: 'cloud' | 'on-device'`, `provider`,
  `model`, `measured`) or an explicit `cost` (Money). A model step is free when it ran on-device (reported, or bound so
  by the host's `tierOf(node)` option), priced when it reports Money or when measured provider usage meets an explicit
  `PricingBook` entry, and otherwise **unknown** (or not measured, when it reported nothing). With a money cap (every
  v2 definition declares one), an unknown cost stops the run `STOPPED_BUDGET` / `BUDGET_COST_EXHAUSTED` with the detail
  `cost unknown - cannot enforce the money budget (<why>)` (Kotlin `StepPricing`); a known overspend is reported first.
  Nodes other than model inference are free unless they report a cost (Kotlin prices tool steps at zero).
  `reportUsage({ cost: number })` is read as major units of the budget currency, with one `usage:deprecated` event per
  run, until Forge moves to Money (WP-19).
- **Zero.** `tokens`, `cost` and `toolCalls` of 0 mean none permitted: a model node cannot start under a zero token cap
  or (unless the host binds it on-device) a zero money cap, a typed tool under a zero tool-call cap.
  `wallClockSeconds` of 0 means no wall-clock limit.
- **Stop reasons** are structured: `result.stop = { kind: 'budget', dimension: steps | wall | tokens | cost | toolCalls
  | rounds, detail?, costUnknown? }`; `stoppedBecause` keeps the legacy `budget:<dimension>` string. `parseStopReason`
  maps legacy and Kotlin strings (`budget:spend`, Kotlin's unknown-cost reason) to the structured form
  (`STOP_REASON_ALIASES`). `rounds` has no category of its own in the closed vocabulary: it is
  `BUDGET_STEPS_EXHAUSTED`.
- **Shared budgets.** A `budgetPool` option (`{ reserve(estimate), charge(usage), remaining() }`) is consulted on every
  check and charged with every attempt; a pool that throws fails closed. Experiments (WP-15) use it.
- **Results.** `GraphRunResult` gains `totalCostMinor`, `currency`, `costUnknown`, `usage` and `attemptCharges`;
  `totalCost` stays as the known spend in major units (display only). Each step carries `tier`, `costMinor`,
  `costState`, `costSource`. `LoopRun.usage = { tokensIn, tokensOut, cost: Money | { unknown, reason, atLeast },
  toolCalls, steps, attempts, rounds, tierSplit }` and each `nodeAttempts[i].usage` (both additional properties the
  LoopRun schema allows).

`hardCap` (default 24) is the engine safety net that always applies.

## Run state machine (§9)

`CREATED > PREFLIGHT > WAITING_BINDING > WAITING_AUTHORITY > READY > RUNNING`, then `WAITING_USER` (human/wait nodes),
`SUSPENDED` (`handle.suspend()` / `resume()`, at the next step boundary), `CANCELLING` (`handle.cancel()` or an
`AbortSignal`), and the eight terminal states. Every transition is checked against the table; an illegal one throws.

| Stop | Terminal state | Category |
|---|---|---|
| terminal node reached, every required verifier passed | `SUCCEEDED_VERIFIED` | `ALL_REQUIRED_VERIFIERS_PASSED` |
| terminal node reached, otherwise | `SUCCEEDED_UNVERIFIED` (or `FAILED_SAFE` if verification is required and unverified success is not allowed) | `REQUIRED_VERIFIER_INCOMPLETE` |
| budget / step cap | `STOPPED_BUDGET` | `BUDGET_*_EXHAUSTED` |
| `authorize()` false, or executor throws `PolicyBoundaryError` | `STOPPED_POLICY` | `POLICY_BOUNDARY` |
| executor throws | the node's `onFailureTerminalState` (or `terminalStateMapping.nodeFailureEscalations`) | `NODE_FAILURE_*` |
| `SideEffectsPossibleError` / `TargetStateUnknownError` | `FAILED_SIDE_EFFECTS_POSSIBLE` / `TARGET_STATE_UNKNOWN` | `NODE_FAILURE_SIDE_EFFECTS_POSSIBLE` / `SIDE_EFFECT_OUTCOME_UNCONFIRMED` |
| a node with an external side-effect class (`PERSISTENT_LOCAL`, `EXTERNAL_VISIBLE`, `DESTRUCTIVE`) fails and its mapping is `FAILED_SAFE` (unless it throws `NotDispatchedError`) | `FAILED_SIDE_EFFECTS_POSSIBLE` | `NODE_FAILURE_SIDE_EFFECTS_POSSIBLE` |
| a failed or timed-out external attempt does not settle within its grace window | `TARGET_STATE_UNKNOWN` | `SIDE_EFFECT_OUTCOME_UNCONFIRMED` |
| executor throws `BudgetExhaustedError(msg, dimension)` | `STOPPED_BUDGET` | that dimension's `BUDGET_*_EXHAUSTED` |
| runtime dead end or gateway gap | `FAILED_SAFE` | `NODE_FAILURE_NO_SIDE_EFFECTS` |
| visit cap (every node visit, passthrough included) | `STOPPED_BUDGET` | `BUDGET_STEPS_EXHAUSTED` |
| a host seam (binding, authority) or an internal bug throws | the nearest legal terminal (`FAILED_SAFE`, or `CANCELLED` from the waiting states) | `NODE_FAILURE_NO_SIDE_EFFECTS` / `CANCELLATION_REQUESTED`, detail `internal error: ...` |
| cancelled, in-flight work stopped | `CANCELLED` (via `CANCELLING`) | `CANCELLATION_REQUESTED` |
| cancelled while an external-effect node could not be confirmed stopped | `TARGET_STATE_UNKNOWN` | `CANCELLATION_TARGET_UNCONFIRMED` |
| preflight problem (validation, missing params, no executor) | `FAILED_SAFE` | `VALIDATION_FAILURE` |

Classification uses the structured `result.stop` (`{kind, dimension?, state?, nodeId?}`, see `stopCategory`);
`stoppedBecause` is the same stop as a string, kept for display and replay.

### Liveness, retries, hooks and cancellation (WP-04)

- **Liveness.** Every node visit counts, passthrough included: `visitCap` (default `hardCap*4`) and `nodeVisitCap`
  (default `hardCap*2`). The wall clock and cancellation are checked on every hop, and the runner yields a macrotask
  every `YIELD_EVERY_HOPS` (64) hops so timers (cancel, UI) fire. `round` counts passthrough visits too. Static
  validation rejects a cycle made only of passthrough nodes (`LOOP-GRAPH-004`).
- **Attempts.** A timeout aborts the attempt's `ctx.signal`; the attempt then gets `timeoutPolicy.graceSeconds` (else
  the runner's `cancelGraceMs`) to settle. No retry is ever dispatched over a side-effecting attempt that is still
  running; an external one ends `TARGET_STATE_UNKNOWN`. `graceSeconds` is optional, whole seconds from 0 to
  `MAX_GRACE_SECONDS` (60): `validateDefinition` reports anything else as a `SCHEMA` ERROR and the runner clamps to 60.
  The grace window, the retry backoff and a pending decision all end at once on a cancel or when the wall-clock budget
  runs out (`STOPPED_BUDGET`, `wall`), so a long grace can never make a run uncancellable.
- **Retries.** Failure-class gating comes first: only `retryPolicy.retryableFailureClasses` are retried (empty = every
  class; an error's class is its `failureClass`, else its string `code`; a timeout retries only with `onTimeout:
  RETRY`), and a class outside the list is never retried and never asks the user. For a retryable class, `PURE` and
  `IDEMPOTENT_WITH_KEY` retry (the latter with the same key); `NOT_IDEMPOTENT` asks the user first. `validateDefinition`
  warns (`SCHEMA` WARNING) when a node with an external `sideEffectClass` declares `PURE`.
- **Decisions.** `NOT_IDEMPOTENT` retries and `onTimeout: ESCALATE_TO_USER` put the run in `WAITING_USER` with a
  `decision` event `{kind, nodeId, options: ['retry','fail']}`. The host answers with `opts.onDecision(request)` or
  `handle.decide('retry'|'fail')`. With nobody listening yet the run still waits in `WAITING_USER` (a host may attach
  later and read `handle.pendingDecision` / `handle.decisionRequest`); the wait ends with an answer, a cancel
  (`CANCELLED`) or the wall-clock budget (`WAITING_USER > RUNNING > STOPPED_BUDGET`, decision `NOT_SUPPLIED`). There
  is no automatic `fail`. Each answer is a `HUMAN_DECISION_SUPPLIED` intervention.
- **Human and wait nodes.** `HUMAN_DECISION_SUPPLIED` / `WAIT_EVENT_SUPPLIED` are recorded only when the node returns
  a result. A timed-out or dismissed node is recorded on the `WAITING_USER > RUNNING` event as
  `metadata.humanDecision: 'TIMED_OUT' | 'DISMISSED'` (the schema's intervention kinds are a closed list).
- **Hooks.** A throwing `onStep` or `emit` is logged (`hook:error`, `result.hookErrors`) and the run goes on; a
  throwing `tokenCounter` stops `FAILED_SAFE`; a throwing `authorize` stops `STOPPED_POLICY`. The driver always
  produces a terminal LoopRun.
  `ctx.emit` and `ctx.reportUsage` calls from an attempt still running after the run ended are dropped: listeners get
  them as `hook:late`, the ledger and the totals do not.
- **Side-effect state.** `LoopRun.sideEffectState` comes from what happened (`deriveSideEffectState`): `COMPLETED` for
  success; otherwise at least `PARTIAL` once an attempt on an external node was dispatched (succeeded, or failed
  without `NotDispatchedError`), whatever ended the run afterwards; `UNKNOWN` for `TARGET_STATE_UNKNOWN` or an
  external attempt that never settled; `NONE` only when no external attempt was dispatched.
- **Cancellation.** `opts.signal` is routed through `handle.cancel()` (so it also wakes `SUSPENDED` and pending
  decisions). `resolveBinding` / `resolveAuthority` race the cancel and go to `CANCELLING`. Cancellation is checked
  before every dispatch and after every retry backoff.

Scenario conformance vectors for all of this: `conformance/loops/scenario/wp04-*.json` (input format
`loop-scenario/1`, run by the corpus runner through `test/conformance/scenario-v1.js`).

## Validation rules implemented

`LOOP-ID-001`, `LOOP-GRAPH-001/002/003/004`, `LOOP-SCHEMA-001/002`, `LOOP-CAP-001` (only when the host passes
`availableCapabilities`), `LOOP-BUDGET-001/002`, `LOOP-VERIFY-001/002`, `LOOP-COMPAT-001`. Findings from the JSON
Schema layer carry `code: 'SCHEMA'`. Package-level rules (`LOOP-TEST-*`, `LOOP-LINEAGE-*`, `LOOP-ID-002`, `LOOP-COMPAT-002`,
`LOOP-PKG-004`, `LOOP-PKG-007`) concern packages, installs and updates, not a bare definition, and are not implemented.
The content-safety rules `LOOP-PKG-001/002/003/005/006/008` are in `package-scan.js` (a separate scan, not part of
`validateDefinition`); the numeric `LOOP-PKG-003` rule is canonicalization's (WP-02).

## Ledger, log, replay

`handle.ledger` is a `RunLedger`: frozen entries with a dense `seq`, `append` as the only operation. `toLedgerEntries`
and `toTreeNodes` are the `GraphRunLedger` / `GraphRunLog` ports. WP-13: the tier comes from the step, never from
`estimated` (a step with no declared tier is `UNKNOWN`); `measuredCostMinor` is the cost the runner charged, so
`measuredTotalMinor(rows)` equals `result.totalCostMinor`; `estCostMinor` adds the book's estimate for a cloud step the
runner could not price, flagged `costSource: 'explicit'`, or `'placeholder'` for the fallback rate, which is never
measured; typed-tool steps are tool rows (`tool:<id>@<hosts>`, provider `network`); attempts that never became a step
get their own rows (`RETRIED`, `FAILED`, `TIMED_OUT`). Tree nodes tag `nodeId`; `readTag` also reads Kotlin's
`bpmnNodeId` (owner decision D3). `execute()` also returns a `recording` (every node output with its usage, every
gateway decision); `replayRun(def, recording)` reproduces the run without calling any executor, and throws
`ReplayDivergenceError` if the definition's digest changed or behaviour diverges. Behaviour includes usage (WP-15,
analytics-13): `compareRuns` also reports each step's tokens, tool calls and money outcome (`unknown` and
`not-measured` count as one class, since a replay re-reports an unmeasured step as unmeasured); durations are not
compared.

`replayWhatIf(def, recording, { budget })` answers "would this budget have stopped the run, and where?" without
treating the budget stop as divergence. It replays through the driver with the what-if budget (a per-run override:
`maxCostMinor`, `maxTokensTotal`, `maxSteps`, `maxWallMs`, ...) on a virtual clock advanced by each recorded step's
`durationMs`, and returns `{ wouldStop, stopsEarlier, wouldStopAt, phase: 'before-step' | 'after-step', dimension,
spendAtStop: { costMinor, currency, costKnown, tokensIn, tokensOut, toolCalls, steps, elapsedMs }, runState, category,
beyondRecording, sameAsRecorded }`. A looser budget than the one that ended the recording reports `beyondRecording`
(what would happen next is not in the recording). Spend counts recorded steps only: failed attempts are not recorded.

## Experiments (WP-15, owner decision D8)

```js
const { record, runs } = await runExperiment({
  seed: 7, trials: 5, concurrency: 1, stopRule: 'exhaust',            // or 'early-winner' (with minTrials)
  totalBudget: { cost: { amountMinor: 100, currency: 'USD' }, tokens: 200000, wallMs: 600000 }, // ONE cap for all arms
  perArmBudget: { cost: { amountMinor: 40, currency: 'USD' } },       // optional: no arm may take more than this
  estimates: { default: { tokensIn: 2000, tokensOut: 800, model: 'cloud:m' } }, // per step; or costMinor; or nodes: {id: ...}
  metrics: { score: 'output.score' },                                 // or a function of { output, run, result }
  arms: [
    { armId: 'base', definition: defA, params: { tone: 'plain' } },
    { armId: 'alt-model', definition: defA, binding: { ref: 'bind:big', executors: bigExecutors } },
    { armId: 'lib', loopRef: 'builtin:refine', digest: 'sha256:...' },  // resolved by opts.resolveLoop, digest checked
  ],
}, { executors, pricingBook, tierOf, resolveLoop, store, signal });
```

- **One cap, shared.** Every run gets a view of one `SharedBudgetPool` as its `budgetPool`. Before each attempt the
  run reserves the attempt's estimate; the pool refuses (the run stops `STOPPED_BUDGET`, `BUDGET_*`) when spent plus
  every outstanding reservation plus the estimate would pass the cap, so concurrent arms cannot overspend together.
  Each attempt's actual usage is charged (whatever its outcome) and releases its reservation. `ctx.remaining` includes
  the pool, so executors can clamp their own requests. A run starts only when the pool can still cover the arm's
  cheapest path; otherwise the arm's remaining trials never start (they are counted in `notStarted`, never
  synthesised as LoopRuns) and the arm ends `CANCELLED` with the exhausted dimension's `BUDGET_*` category.
- **Guarantee.** The total stays within the cap whenever each attempt spends no more than its estimate. An executor
  that spends more cannot be un-spent: the record says `spend.withinCap: false` and `overrun: { dimension, by }`.
  With a money cap, an unknown cost stops that run (fail closed, D2) and the pool: no further run starts.
- **Pre-flight.** Per arm: `cheapestRun` (one pass along the cheapest start-to-terminal path) and `worstRun` (the step
  limit times the dearest step, bounded by the arm's own caps), from per-node estimates (`costMinor`, or tokens priced
  by explicit `PricingBook` entries, rounded up; on-device nodes are free). Refused (status `REFUSED`, nothing runs)
  when: fewer than two arms, no cap, a capped dimension has a node without an estimate, a currency differs from the
  cap's, a definition is invalid or misses params, a pinned digest differs, or the cap cannot cover
  `preflight.require` (`one-trial-per-arm`, the default; `any-run`; `all-trials`). A worst case above the cap is a
  warning: the cap stops the experiment early.
- **Order.** For each trial round the arms (sorted by id) are shuffled by Fisher-Yates with `mulberry32(seed + round -
  1)`; the same seed gives the same schedule on every surface (`experimentSchedule`).
- **Statistics.** Per arm, over counted runs (a run cut short by the shared cap or cancelled by the experiment is kept
  but not counted): pass rate and verified rate (Wilson 95%), score (mean, Student t 95%), cost (measured total,
  unknown count, per-run mean and interval), tokens, latency p50/p95 (nearest rank).
- **Verdict.** `ranking`: pass rate, then score, then known cost per run, then arm id. `comparison.clear` only when
  the leader clearly beats every other arm: non-overlapping pass-rate intervals; or tied pass rates and non-overlapping
  score intervals; or tied pass rates and scores and non-overlapping cost intervals (both costs known). Otherwise "no
  clear winner" with the overlap that prevents one.
- **Record.** `record` follows `contracts/loops/loop-experiment.schema.json` (PROPOSED for Fonebrew ratification, D8):
  design, cap, pre-flight, arms with each run's real terminal state, schedule, spend, ranking, comparison,
  `stoppedBecause`. `opts.store.put(record)` (host-injected) keeps it; `runs` holds each LoopRun, result, ledger and
  recording (so `replayWhatIf` can be asked of any run later). No network, no keys, no telemetry.

## What was not ported (and why)

| Deferred | Reason |
|---|---|
| BPMN 2.0 XML read/write (`BpmnArchive`), `GraphEdit`, `Distiller`, `DocumentExtract` | BPMN is Fonebrew's old notation; the v2 JSON is the canonical definition. See `MIGRATION-loop-engine.md`. |
| Loop packages, catalog, install/import presenters, templates, sync, `authoring/*` phone presenters | Package/transfer/UI-presenter layers, not the engine. |
| `RunLog` (council `RunResult` tree) | Superseded by `GraphRunLog`; needs the council types. |
| Real subloop execution (`BOUNDED_SUBLOOP`) | Validated (`LOOP-BUDGET-002`) and runnable as an executor-driven node (the host may call `LoopRunDriver` recursively); no engine-managed recursion or budget reservation (§17) yet. |
| Budget-extension approval, authority receipts | Need a host approval surface. (`ESCALATE_TO_USER` on timeout is implemented as a `WAITING_USER` decision.) |
| Binding profiles and capability grants | `resolveBinding` / `resolveAuthority` are host seams, as in Kotlin. |
| Verified-success tied to artifacts and inputs (§9) | Verifier results are tied to the run; artifact/input digests are not modelled. |

Per LOOP_WEB_STUDIO_SPEC §7 the browser is not the authoritative runtime: this engine is for simulation, tests and
host-controlled flows (Forge's design loop); a phone run remains the receipt-bearing run.
