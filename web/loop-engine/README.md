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
| `conditions.js` | Gateway conditions, language fb-cond-1 (owner decision D1): typed expressions plus Fonebrew's closed set as sugar; tokenizer, parser, static check, evaluator. | `ConditionSyntax`/`ConditionEvaluator`: the closed set (`contains(x)`, `length>N`, ...) means the same here (corpus `condition/*`); the Kotlin side still lacks the typed expressions until WP-17 |
| `gateway.js` | `conditionGatewayPolicy`, `RecordingGatewayPolicy`, `ReplayGatewayPolicy`. | `GatewayPolicy`, `ConditionGatewayPolicy`, `RecordingGatewayPolicy` |
| `graph-runner.js` | `GraphRunner`: walks the graph through executors; budgets, hard cap, retries, timeouts, cancellation. | `GraphRunner` |
| `run-driver.js` | `LoopRunDriver`: the live §9 state machine around the runner; builds the `LoopRun`. | `LoopRunDriver` |
| `egress.js` | The `TYPED_TOOL` egress preflight (WP-17b): `planRun`, `uncovered`, `preflightEgress`, `callTimeGaps`, `egressNotice`; the driver's `toolPlan` option. | `RunPlan`, `RunConfirmation`, `EgressNotice` |
| `states.js` | The 17 run states, transition table, terminal reason categories, event-log checker. | `contracts/kotlin/LoopRuntimeContracts.kt` |
| `ledger.js` | `RunLedger` (append-only), `toLedgerEntries` (step rows, tool rows, rows for charged attempts that never became a step), `measuredTotalMinor`, `toTreeNodes`, `readTag` (D3 aliases). | `GraphRunLedger`, `GraphRunLog` |
| `budget.js` | Money (`{amountMinor, currency}`, ISO 4217 exponents, `toMinor`), `effectiveLimits`, `UsageMeter` (charges, pre/post checks, `remaining`, budget pool), the stop-reason vocabulary and alias table. WP-13, owner decision D2. | `LoopBudget` |
| `pricing.js` | `PricingBook` (explicit entries vs the placeholder fallback), `moneyMinor`, `priceStep` (Kotlin `StepPricing.price`), `resolveCost` (the one per-attempt cost the budget and the ledger both use). | `PricingBook`, `UsagePricing`, `StepCost`, `StepPricing` |
| `replay.js` | `replayRun`, `compareRuns` (usage included in the drift report), `replayWhatIf` (would a different budget have stopped this recorded run, where, at what spend). Failed, stopped and cancelled runs replay too (runtime-12, WP-16). | `RecordingGatewayPolicy` (used for replay) |
| `experiment.js` + `experiment-schema.js` | `runExperiment`: N arms under one cap shared across all arms (`SharedBudgetPool`, the WP-13 `budgetPool`), pre-flight estimate and refusal, early stop, per-arm statistics with 95% intervals, ranking and a clear-winner-or-not verdict, the experiment record (`contracts/loops/loop-experiment.schema.json`, embedded by `tools/embed-experiment-schema.mjs`). WP-15, owner decision D8. | None yet (proposed for Fonebrew ratification) |
| `progress.js` | RunProgress v1: the live event stream (Kotlin's nine events plus `step_retry`, `verifier_result`, `wait_started`, `budget_snapshot`), its JSONL codec, the mapping from engine events (`observeProgress(handle, fn)`, `progressFromLedger(ledger)`). Executors stream text with `ctx.delta(text)`. WP-16. | `RunProgress`, `RunProgressCodec` |
| `runs.js` | `RunRecord` (`buildRunRecord`), the `RunStore` contract (memory and injected-storage stores, legacy migration), aggregations by loop, version, node, model, arm and day, the run report, JSON and CSV export. WP-16. | `LedgerAggregations` (by loop/node/run, which Kotlin lacks) |
| `summary.js` | `summarize` -> `LoopRunSummary` (loop-run-summary.schema.json), `checkSummary` (schema plus the cross-field rules), `bucketSummary` (the result-share ranges). WP-16. | `LoopResultAndLineageContracts.kt` data classes (no Kotlin builder) |
| `params.js` | `${key}` placeholders; refuse-to-start when one is unbound. | `LoopParams` |
| `loop-config.js` | The canonical proposer/critic loop as an editable config <-> LoopDefinition. | `LoopConfig`, `LoopConfigBpmn` |
| `digest.js` | `canonicalize` (pure fb-loop-canon-1: NFC, UTF-16 key order, integers only, LOOP-PKG-003 on anything else), `parseCanonicalJson` (text-level number rules), `semanticDigest` (exclusion list, then canonicalize, then SHA-256) and `packageContentDigest` (canonical file list). Vectors: `conformance/loops/{canonicalize,semanticDigest,packageContentDigest}`. | `canonicalization.v1.json`, `semantic-digest.v1.json`, `floop-container-format.v1.json` |
| `designer.js` | The designer core every app shares: step kinds a host registers, drafts (steps and wires over a definition), pure edit operations with undo, gateways built from wires, `validateLoop`. See `DESIGNER.md`. | `GraphEdit`, the phone presenters' rules |
| `library.js` + `lineage.js` | The loops an app has (shipped, yours, imported), the **one loop file format** (`asoc.loops`) and the run record. Import is staged (LOOP_IMPORT_ACTIVATION_CONTRACT §3): parse with the size cap, the package scan all-or-nothing, rule validation, compatibility (DEGRADED kept, BLOCKED/UNSUPPORTED stop), preview, install with a LoopInstallation record and a receipt. Identity is loopId + version + digest (already installed / LOOP-ID-002 / a new version beside). Built-in and installed loops are read-only; `fork()` writes a ForkLineage record; your loops are UNUSED/RUNNING/RETIRED (owner decision D6). A registry is a host-injected transport, off by default (`registry.js`, D9). `importAny(input)` (WP-12) takes any loop file (`asoc.loops`, `.floop.json`, BPMN XML, a BpmnGraph) and `exportPackage` writes `.floop.json`. Storage is injected. | `LoopCatalog`, `LoopPackageCodec` (the `.floop` container is separate) |
| `package.js` | The loop package codec: `encodePackage(def)` writes a `.floop.json` (`{ packageFormat: 'floop-json', manifest, files }`, the JSON-document form of the frozen `.floop` container: canonical `definition.json`, derived `definition.bpmn`, docs, inventory, `packageContentDigest`); `decodePackage(input)` reads it, or a legacy Fonebrew package document, checking the scan, the manifest, every inventory digest and the content digest, the identity and the signature state (always `SIGNED_UNVERIFIED` when a signature is carried). Vectors: `conformance/loops/roundtrip/wp12-package.json`, `wp12-decode.json`. | `LoopPackageCodec` |
| `bpmn.js` + `xml.js` | LoopDefinition v2 <-> BPMN 2.0 XML: `toBpmn(def)`, `fromBpmn(xml)` (v2 files round-trip unchanged; any other BPMN, Fonebrew's included, goes through the legacy mapper). `xml.js` is a small namespace-aware reader and writer that refuses DOCTYPE and ENTITY declarations. Vectors: `roundtrip/wp12-bpmn*.json`. | `BpmnArchive` (lossy, XXE-open: designer-09) |
| `bpmngraph.js` | Legacy Fonebrew BpmnGraph JSON -> v2 (`mapBpmnGraph`), keeping Kotlin's routing (closed-set conditions, then approve/refine label sugar, then the first conditionless edge as the explicit default) and returning notes wherever v2 differs (no first-edge fallback, never-taken edges, parallel gateways). Vectors: `roundtrip/wp12-bpmngraph.json`. | `BpmnGraph`, `ConditionGatewayPolicy` |
| `package-scan.js` + `scan-patterns.js` | The package safety scan every import and export runs: `scanDefinition(def)`, `scanPackage(textOrDoc)` (`.floop.json`, the Fonebrew package document, `asoc.loops` bundles, bare definitions) returning `{ ok, findings: [{ code, severity, path, nonDismissible, class, message }] }` for `LOOP-PKG-001/002/003/005/006/008`. Every string and member name is walked; the patterns are plain data (`SCAN_PATTERNS`) so the Kotlin port uses the identical list. Every library import runs it (WP-11). | `LoopPackageCodec` scans (widened per designer-10) |
| `compat.js` | Can this app run this loop? Outcome levels per node and per axis against an app profile (definition engine bounds and the manifest `engineVersionRange`), and `compatibilityReport`, the loop-compatibility-report.schema.json report (ten axes, cache key, digests; a non-phone profile gives a labelled preview); MCP servers map to capability IDs. | `LOOP_COMPATIBILITY_CONTRACT.md` §2, §3, §6, §9 (flavor), §10, §11; axes EXECUTION_TARGET, DEVICE, RESOURCE, POLICY not evaluated |
| `schemas/` + `schemas.js` | The copied schemas, registries and fixtures, and their embedded form. See `schemas/SOURCE.md`. | `schemas/loops/**`, `fixtures/loops/**` |

`npm test` runs the engine's unit tests and the shared conformance corpus (`test/conformance.test.js` over
[`conformance/loops/`](../../conformance/loops/README.md)) with `node --test` (Node 22+ for the test script's glob; the
engine itself runs on Node 20); at 2.0.0 that is 1111 tests, 711 of them the corpus (710 vectors plus the file check;
709 pass and 1 is a known failure on js, `packageScan/fonebrew-inventory-path-traversal`, WP-05), with 4 skipped unless
`ALLOY_FORGE_LOOPS` points at an Alloy `forge/loops` checkout (Forge's built-ins are not copied here: owner decision D5,
`test/forge-builtins.test.js`) and 1 unless `FONEBREW_CHECKOUT` points at an android-ide-core checkout
(`test/codes-registry.test.js`). The owner decisions
D1-D10 behind wave 2 are recorded in [`docs/loop-engine/DECISIONS.md`](../../docs/loop-engine/DECISIONS.md). CI: `.github/workflows/web-loop-engine.yml`. To refresh the schemas, re-copy them, update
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
(run by the engine when the host passes `resolveSubloop`, see below; otherwise by a bound executor), **verifier** (result `true` / `{ passed: true }` is recorded per node and decides
`SUCCEEDED_VERIFIED`), artifact import/export.

## Gateways

Conditions use language fb-cond-1 (owner decision D1), named by `def.conditionLanguage` (absent means fb-cond-1; any
other value is a `LOOP-GRAPH-003` error). It is a typed expression language (comparisons, `&& || !` and `not`,
`in [..]`, infix `contains` and `startsWith`, both case-sensitive, dotted paths and indices; no calls, no assignment)
plus Fonebrew's closed set as sugar with Kotlin's exact meaning: `approved`, `!approved` / `not approved`,
`contains(x)`, `contains-ci(x)`, `equals(x)`, `equals-ci(x)`, `startsWith(x)`, `startsWith-ci(x)`, `length>N`,
`length<N`, `is-empty`, `is-not-empty` (64 KiB input cap, code-point lengths, trimmed `equals`, no regular expressions).
The reserved roots `output`, `text`, `params`, `round` and `usage` always mean the run's values; output object fields
come after them and are always reachable as `output.<field>`, so a node output cannot spoof a parameter. `length`,
`contains`, `equals` and `startsWith` are not values. Outcomes are tried by ascending `priority`; the first match wins;
otherwise `defaultOrTerminalFailurePath`; otherwise the run stops safely (`gateway gap`). There is no label sugar and
no first-edge fallback, and only the default path may be unconditional (an outcome with an empty condition is a
`LOOP-GRAPH-003` error). Every decision carries a `reason` (on the `gateway` event and in the recorded decisions).
A single exit needs no gateway. Static validation parses and type-checks every condition.

## Fork/join (WP-14, owner decision D7)

`GatewayDefinition.gatewayType` is `EXCLUSIVE` (absent means this), `PARALLEL` or `INCLUSIVE`. A parallel or inclusive
gateway splits the token and names the node where the branches meet, `joinNodeId`; an optional `maxParallel` bounds
how many of its branches run at once (default: the run option `maxParallel`, else 4). Both are additional properties
of the v2 gateway, proposed for ratification with D7.

- `PARALLEL` takes every outcome (its outcomes carry no condition); `INCLUSIVE` takes every outcome whose condition
  holds, else its default path alone, else stops as a gateway gap. Each taken outcome starts a branch token at its
  target; the join waits for every activated branch, then one token goes on from the join node.
- Fork/join is block-structured, and validation (`LOOP-GRAPH-003`, on the gateway) checks it: every branch reaches the
  join, no branch reaches a terminal or the forking node before the join, two branches share no node, and the join is
  not the forking node. Forks nest, and a branch may contain a bounded cycle.
- Each branch is held to an equal share of the steps, tokens, money and tool calls left when it forks (the remainder
  to the first branches), checked before every dispatch alongside the run's own limits, so concurrent branches cannot
  together overspend a cap. `ctx.remaining` in a branch is its share.
- A branch that stops (failure, budget, policy, a terminal before its join) stops the run: its siblings are cancelled
  and awaited (a sibling left in flight on an external effect makes the run `TARGET_STATE_UNKNOWN`).
- Branch results merge in branch order (outcome declaration order): steps (their `index` is assigned at the join;
  `onStep` sees a branch step when it completes, with `branch` set and `index` null), the transcript, and the recorded
  gateway decisions, which carry the branch key (`/gatewayId@visit:index`). Replay queues decisions per branch, so a
  parallel run records and replays the same whatever order its branches finished in.
- The first node that runs from the join on gets `input.branches` (`[{ branchId, label, toNodeId, output, role }]`)
  and `input.last` is the array of branch outputs.
- One human prompt at a time: a branch that reaches a `HUMAN_DECISION` / `WAIT_EVENT_GATE` node (or asks for a retry
  decision) while another branch's prompt is open waits for it; other branches keep running, and a suspend request is
  honoured once the open prompt is answered.

Fonebrew's ratified LOOP_PHONE_AUTHORING_SPEC rule `LOOP-VALIDATE-NO-CONCURRENCY` (one active token) predates D7 and
needs an amendment there; this engine's fork/join is block-structured so Stage View can still render it as a stage.

## Bounded subloops (WP-14, §17)

With `resolveSubloop(ref, { nodeId, kind, loopId, semanticVersion, packageDigest, depth })` (a `GraphRunner` or
`LoopRunDriver` option returning a definition, `{ definition, packageDigest }` or null), a `BOUNDED_SUBLOOP` node runs
its child loop in the engine (`subloop.js`). The node's optional `subloop` object makes the §17 mappings explicit:
`objective` and `params` (input), `output` (`'final'` or `'outputs'`), `budget` (`{ steps, tokens, costMinor,
toolCalls, wallClockSeconds }`) and `terminalStateMapping` (`{ <child state>: 'SUCCEEDED' | <failure state> }`).

- Depth: the child runs at depth + 1 and fails (never retried) above the node's `maxRecursionDepth`, any ancestor's,
  or `MAX_SUBLOOP_DEPTH` (8).
- Budget: the child's limits are its own, intersected with the node's `subloop.budget` and with what the parent has
  left; its tokens, money, tool calls and steps are charged to the parent as the subloop step's usage (so the ledger
  agrees). An unknown child cost is an unknown parent cost; a child money budget in another currency than the parent's
  cap is refused.
- Authority is not inherited: a child node may not request a capability the subloop node does not, nor a higher
  authority rung or side-effect class (`STOPPED_POLICY`); `authorize` is asked for each child node in turn.
- Terminal states: success makes the node succeed; a failure fails it with the child's state (`FAILED_SAFE` takes
  the node's `onFailureTerminalState`). The mapping cannot hide possible side effects: `FAILED_SIDE_EFFECTS_POSSIBLE`,
  `TARGET_STATE_UNKNOWN` and `CANCELLED` always map to themselves.
- A `REFERENCED_SUBLOOP` with `referencedPackageDigest` runs only when the resolver returns that `packageDigest`.
- Without a resolver (or when it returns null) a bound executor runs the node, with `ctx.subloopDepth`. A replay
  never runs a child: it replays the subloop step's recorded output.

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

**Timeline replay (wave-2 fixes 4 and 5).** A recording made by this engine has `version: 3` and carries the run's timeline on
its own clock, relative to the run's start: every attempt, successful or failed, with its node, branch, start, when its
executor returned or threw, when the runner aborted it (a timeout, the wall clock, a cancel, a sibling branch's stop)
and when it settled, and every usage report it made with its time (tokens, tool calls, money, tier, and a rejected
report as the rejection, `usageInvalid` / `toolCallsInvalid`); the run's check points (every hop, step receipt, retry
re-check and authorize call), each WAITING_USER decision with when it was answered, a cancel with how far the run had
got, the tier the host bound each node to, the pricing book, which host hooks ran (authorize, token counter) and the
run options (hardCap, budget, visit caps, maxParallel, cancel grace). `replayRun` re-executes the run with the live
engine itself on a `VirtualClock` (`clock.js`): executors play each recorded attempt back, its reports at their times
and its end at its recorded end, so branch completion order, failed attempts' time, tool calls (a `TYPED_TOOL` node's
own count included), timeouts and cuts are reproduced, and the run reaches the same terminal state, stop reason and
dimension. In replay a timeout, a wall-clock cut, a cancel and a stop during a decision happen where the recording
says. An older recording (no timeline, or `version: 2`) replays the earlier way: per node, the recorded stop replayed
in place; a recording of a newer version than this engine reads is refused (`ReplayDivergenceError`). Not replayed: a
stop by a shared budget pool (`budgetPool`), which is not in the recording.

**Engine turns and the order of events (wave-2 fix 5).** The engine runs one continuation per turn (`TurnGate`,
`clock.js`): whatever resumes it after a wait (an executor settling, a usage report charged after its attempt was
charged, a timeout, the wall clock, an abort, a decision, an asynchronous `authorize` / `tokenCounter` / `onStep`) is
observed through the run's gate, which runs it at once when no engine work runs in the current turn and otherwise in a
later turn, first come first served (`setImmediate` on the real clock, `VirtualClock.immediate` on a virtual one). So
the order in which the engine handles things no longer depends on how many microtask hops an executor's promise takes,
and an attempt that was stopped is given the rest of the turn before its grace window starts: what its executor does at
once when aborted (reporting what it spent, settling) counts. Every turn and every executor event is numbered on one
per-run sequence: the recording (`version: 3`, `clock: 'real' | 'virtual'`) has the sequence number of every attempt's
start, abort and settle, of every usage report, check point, decision, budget stop, cancel and wall-deadline firing,
and `turns` (every engine turn with its id, time and sequence number). A replay places each of them at its recorded
time with its sequence number as the key (`VirtualClock.timerAt(..., { key })`), so events that share a millisecond
replay in recorded order, on a real clock too: usage reported in the instant an attempt is aborted is charged before
the attempt settles, exactly as live (verify:replay MAJOR 1, verify:parity MAJOR 1). Time that passed inside a turn of
a real-clock run is reproduced where it was recorded (`advanceTo`), and a host that cancelled from inside an event
listener is replayed at that point of the sequence.

`replayWhatIf(def, recording, { budget })` answers "would this budget have stopped the run, and where?" by running the
same simulation under `budget` (a per-run override: `maxCostMinor`, `maxTokensTotal`, `maxToolCalls`, `maxSteps`,
`maxWallMs`, `maxRounds`): the engine's own budget logic decides at the same check points (before each dispatch with
the branch shares, after each step receipt, between retries, the wall deadline cutting an attempt in flight, failed
attempts' time and spend included), so the answer is the live run's. It returns `{ wouldStop, stopsEarlier,
wouldStopAt, phase: 'before-step' | 'after-step', dimension, reason, detail, spendAtStop: { costMinor, currency,
costKnown, tokensIn, tokensOut, toolCalls, steps, elapsedMs }, stepsRun, recordedSteps, runState, category,
beyondRecording, sameAsRecorded }`; `wouldStopAt` is the recorded index of the last step that completed (after-step) or
of the first recorded step that never completed (before-step), steps being matched by node, branch and occurrence.
`whatIfAnswer(recording, out)` gives the same answer for a live run, and `simulateWhatIf` returns the re-executed run
too. When the run under the asked budget needs something the recording does not hold (an attempt it never made, an
attempt it cut off running on past that cut, a decision or a gateway decision it never made), the answer is
`beyondRecording: true` with `wouldStop: false` and `beyondAt`: the run would still be running then, and what happens
next is not known. It is refused with `WhatIfUnanswerableError` (a `ReplayDivergenceError`, with `code`) when the
answer depends on what the recording cannot tell: `RECORDING_TOO_OLD` ("recording too old for what-if": a recording
without the timeline), `SUBLOOP_CARVE` (a `BOUNDED_SUBLOOP` child would run on a different budget carve than it did:
over a subloop step the answer is exact only when the child's carve is unchanged, or larger for a child that did not
stop on its budget), `CUT_UNKNOWN` (an attempt cut at another time than recorded, when the recording did not see it
for as long as the engine's grace window needs, or a subloop child cut at another point). A changed definition, a step
the recording never made or a decision out of order throws `ReplayDivergenceError`.

The what-if follows the recorded timeline (recorded turns at their recorded places) until its run does something the
recorded run did not (a budget stop of its own, a check point it passes where the recording stopped, the wall deadline
at another time, a cut the recording does not have); from there each turn follows the live rule, as in a live run on a
virtual clock, and executor events stay at their recorded times. **A call the what-if stops where the recording did not
stop it** cannot be known (an abort-honouring executor reports part of its usage and stops; one that ignores the abort
runs on). By default (`stoppedCalls: 'upperBound'`) it is charged everything the recorded call reported, at once (a
stopped call is taken never to spend more than the whole call would have), and its cost is then reported as unknown
(`costKnown: false`; on a real-clock recording its token and tool-call counts too), so money is never under-counted;
the answer is then fail-safe, not equal to the live run. `stoppedCalls: 'runOn'` assumes the host's calls run on when
aborted (the earlier model: its reports at their recorded times, the engine's grace window deciding what counts), which
is exact for such executors. `simulateWhatIf` also returns `runOnCuts` (calls charged under either model),
`orderAssumed` (on a real-clock recording, places of the what-if's own turns against later executor events that the
recording cannot tell; a late report then counts) and `offTimeline`. Known limits: on a real clock, time passes inside
the live run's turns; once a what-if has left the recorded timeline its own turns take no time, so where they come
against recorded events a millisecond or two later can differ from a live run under that budget (the fuzzer's
`realtime` variant counts these as drift; they are fail-safe in almost all cases, but in about 1 in 1,000 what-ifs on
the real clock the known cost came out below the live run's, so a real-clock what-if that left the recorded timeline is
an estimate); replay itself, and a what-if that stays on
the recorded timeline, are exact on both clocks. An executor event and the wall deadline in the same millisecond: the
executor event comes first (as on a virtual clock), whatever the host's timers did.
`test/differential/whatif-fuzz.mjs` is the proof: random definitions (sequences, forks of 2-4 branches, retries,
timeouts, subloops, tool nodes, a refine loop) with scripted executors on a virtual clock, recorded live under a loose
budget, then for every dimension and many tighter budgets `replayWhatIf` is compared with a live run under that budget
(`test/w2fix4-timeline-replay.test.js` runs 40 cases; the JVM runs the same cases, `WhatIfFuzzTest.kt`). Since fix 5 it
has variants (`--variant runon | honour | sync | real | realtime | all`): `honour` executors report part of their usage
and reject in the instant they are aborted, and some report after they settled; `sync` attempts settle inside the
executor call; `real` runs on the real event loop with zero-delay executors (settling inside the call, after microtasks
or after `setImmediate` turns) and the run's time source held at one reading, so that every event shares a millisecond;
`realtime` is `real` with `Date.now`. Every recording must replay exactly; every answered what-if must equal the live
run under that budget, or be fail-safe where the what-if assumed (above). `test/w2fix5-ordered-replay.test.js` runs 12
cases per variant; `experiment/w2fix5-*` vectors pin the verifiers' repros on both surfaces, including recordings made
on the real clock (op `whatIfRecorded`).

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


## Run records, analytics, summaries, progress (WP-16)

```js
const h = driver.start(def, objective, opts);
observeProgress(h, (ev) => socket.send(encodeProgress(ev)));   // RunProgress v1, one JSON line per event
const out = await h.promise;
store.put(await buildRunRecord(out, def, { experimentId, armId })); // createStorageRunStore({ storage }) in a browser
aggregateRuns(store.list({ loopId: def.loopId }), { by: 'node' });   // per-node attempts, failures, p50/p95, tokens, money
exportRunsCsv(store.list());                                          // or exportRunsJson, buildRunReport
const summary = await summarize(out, def, { isPublished });          // LoopRunSummary, allowlist only
```

A record never holds the objective, parameters (only `paramsHash`), outputs or prompts. Money stays
`{amountMinor, currency}` (D2): aggregates sum per currency and count unknown costs instead of adding them as 0. The
summary refuses to invent `aggregateCostUsd` for a run whose spend is unknown or not in USD (`SummaryError`), lists
node IDs only when the host's `isPublished(loopId, semanticVersion)` returns `true`, and writes a fixed detail sentence
per terminal category instead of the run's own text.

## What was not ported (and why)

| Deferred | Reason |
|---|---|
| `GraphEdit`, `Distiller`, `DocumentExtract` | Authoring helpers, not the engine. BPMN 2.0 XML and the `.floop.json` package are now here (`bpmn.js`, `package.js`, WP-12). See `MIGRATION-loop-engine.md`. |
| Catalog, install/import presenters, templates, sync, `authoring/*` phone presenters | Transfer and UI-presenter layers, not the engine. `library.js` `importAny` and `exportPackage` are the shared import and export (WP-12). |
| `RunLog` (council `RunResult` tree) | Superseded by `GraphRunLog`; needs the council types. |
| Budget-extension approval, authority receipts | Need a host approval surface. (`ESCALATE_TO_USER` on timeout is implemented as a `WAITING_USER` decision.) |
| Binding profiles and capability grants | `resolveBinding` / `resolveAuthority` are host seams, as in Kotlin. |
| Verified-success tied to artifacts and inputs (§9) | Verifier results are tied to the run; artifact/input digests are not modelled. |

Per LOOP_WEB_STUDIO_SPEC §7 the browser is not the authoritative runtime: this engine is for simulation, tests and
host-controlled flows (Forge's design loop); a phone run remains the receipt-bearing run.
