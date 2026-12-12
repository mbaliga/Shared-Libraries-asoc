# Loop engine: owner decisions D1-D10

The owner approved all ten decisions on 2026-12-09 ("go with your recommendations"), taking the recommendation that
[`PLAN.md`](PLAN.md) section 4 gives for each one. This file records them as ratified for the loop-engine programme,
says where each one is implemented, and lists what is still open. The work packages cite the decisions by their id.

Some decisions change a contract that Fonebrew (`mbaliga/android-ide-core`) ratifies. For those, this repository
holds the proposed text, marked PROPOSED, and Fonebrew ratifies it through `docs/ratified/loops/AMENDMENTS.md`. Until
that happens, the shared copies here are the source.

Status as of `claude/loop-engine-wave2` (wave-2 fix integration and fix 2, engine 2.0.0, corpus 3.0.0).

| Id | Decision | Status |
|---|---|---|
| D1 | Condition language fb-cond-1 | Implemented in JS (WP-03) and Kotlin (WP-17) |
| D2 | Money as integer minor units | Implemented (WP-13, WP-17; contract half in w2fix-b). Fonebrew ratification of the amendment is open |
| D3 | Run-log tag key: emit `nodeId`, read both | Implemented (WP-13, WP-17) |
| D4 | Codes in a v1.1 registry | Proposed v1.1 registry complete (WP-07, w2fix-b). Fonebrew ratification is open |
| D5 | Licence | Implemented in this repository (wave 2 integration). Fonebrew and Forge follow-ups are open |
| D6 | Library: read-only built-ins, fork to edit, lifecycle | Implemented in JS (WP-11). Forge and Fonebrew adoption are open |
| D7 | Token fork/join and bounded subloops | Implemented in JS (WP-14) and Kotlin (WP-17). Needs a Fonebrew amendment |
| D8 | Experiment record contract | Implemented and PROPOSED (WP-15) |
| D9 | Registry client: host-injected, off by default | Implemented (WP-11) |
| D10 | Retarget-first migration | Followed (WP-17). Fonebrew switches in WP-20 |

## D1. Condition language

**Decision.** `fb-cond-1` is the JS typed expression language plus the Kotlin closed set as sugar, with identical
meaning. The sugar forms are:

- `approved`, `!approved` / `not approved`;
- `contains(x)`, `contains-ci(x)`;
- `equals(x)`, `equals-ci(x)`;
- `startsWith(x)`, `startsWith-ci(x)`;
- `length>N`, `length<N`;
- `is-empty`, `is-not-empty`.

The language is versioned per definition: `def.conditionLanguage`, default `fb-cond-1`. Expressions such as
`approved && x` and `x > 3` are legal in fb-cond-1, because they are typed expressions.

**Where.**
- JS: `web/loop-engine/conditions.js`, `gateway.js`, and the LOOP-GRAPH-003 gateway rules in `validate.js` (WP-03).
- Kotlin: `Conditions.kt` and `Gateway.kt` (WP-17).
- Vectors: `condition/*`, `gateway/*`, `validate/wp03-gateway-rules.json`. Every ConditionEvaluatorTest row passes on js
  and jvm.

**Rulings made while implementing it.**
- **Parse order.** Keyword forms are read first. A string the expression grammar cannot read is then read exactly as
  Kotlin `ConditionSyntax.parse` reads it.
- **Pinned difference from Kotlin.** A string both parsers accept, such as `contains(a) && contains(b)`, is read in
  fb-cond-1 as two conditions joined by `&&`. Kotlin reads it as one `contains` whose text is `a) && contains(b`.
  Vector: `condition/wp03-*`.
- **Path roots.** The reserved roots `output`, `text`, `params`, `round` and `usage` resolve before output fields
  (runtime-13). A path rooted at `length`, `contains`, `equals`, `startsWith` or `is` is a parse error.
- **Unknown roots.** The unknown-root check runs only when the caller supplies the source node's output fields.
  Validation does not wire it in yet, because v2 nodes declare no inline output-field list.

## D2. Money

**Decision.**
- A cost is an integer `cost.amountMinor` plus a `currency` (ISO 4217, minor units per currency).
- Legacy `cost.amount` is read as integer major units or as a decimal string, and converted.
- The ratified fixture `valid/01` (cost 0.05) is fixed by the amendment to `amountMinor` 5 USD.
- The same amendment adds `budgets.rounds` and a structured stop-reason vocabulary, with `budget:spend` as an alias of
  `cost`.
- Durations stay whole seconds.

**Where.**
- JS: `budget.js`, `pricing.js`, the budget call sites in `graph-runner.js`, `run-driver.js` and `ledger.js` (WP-13).
- Kotlin: `Budget.kt`, `UsageMeter`, `Pricing.kt` (WP-17).
- Vectors: `budget/*`, `ledger/*`.

**Runtime behaviour (implemented).**
- Under a money cap, a model cost that is unknown or not measured stops the run: `STOPPED_BUDGET` /
  `BUDGET_COST_EXHAUSTED`, with detail `cost unknown - cannot enforce the money budget`. This is Kotlin's `StepCost`
  semantics.
- The post-receipt check covers the terminal step.
- Every attempt is charged.
- A cost in another currency is never converted.

**Shared engine rulings.**
- A zero token cap blocks model nodes, but a typed tool may still run (`budget/wp13-zero-token-cap-lets-a-tool-node-run`).
  Fonebrew's Kotlin `>=` check stops the tool step too. The shared `:loop-engine` passes the vector on the JVM;
  Fonebrew's own runner keeps its rule until it moves to `:loop-engine` (WP-20).
- A zero money cap blocks a model node unless the host binds it on-device (`tierOf`). This is stricter than Kotlin when
  no tier is declared up front.

**Orchestrator ruling on rounding (2026-12-09, wave-2 fix `claude/loop-w2fix-a`).** Money is never under-counted.
- A run accumulates its spend exactly, in integer micro-minor units (`MICRO_PER_MINOR` = 1,000,000 per minor unit),
  and every total, cap check and report is the CEILING of that exact sum in minor units. This applies to the run
  meter, branch shares at a fork, an experiment's shared pool and the ledger's `measuredTotalMinor` (rows carry
  `measuredCostMicro`), so the runner total and the ledger sum still agree.
- A per-attempt amount (a step's `costMinor`, a book price, an estimate, a reservation) is the ceiling of that attempt
  alone. A book rate is read in micro-minor units per token: exact with up to three decimals per 1000 tokens, rounded
  up beyond. The old per-direction floor (`moneyMinor`: 22 x 300/1000 + 6 x 1500/1000 = 6 + 9 = 15) is gone; it gives
  16 now. Review repro r2 (20 steps of 1.998 cents under a 10-cent cap, each floored to 0) now stops on the cap after
  5 steps (`budget/w2fix-rounding-*`).
- A priced StepCost carries `micro` (the exact amount) beside `minor`; Money may carry `microMinor`. A subloop reports
  its child's exact amount, so the parent takes the ceiling once.
- This changed the expected `estCostMinor` of `ledger/explicit-price-is-an-estimate-not-measured` and
  `ledger/placeholder-price-is-flagged-and-never-measured` from 15 to 16 (noted in both vectors). Under the versioning
  rules that is a major bump of the engine and the corpus: released as engine 2.0.0, corpus 3.0.0 (wave-2 fix integration).
- JS and Kotlin agree on every new vector (`budget/w2fix-*`, `validate/w2fix-*`).

**Further D2 rules (wave-2 fix).**
- Both `amountMinor` and the legacy `amount` given and different: the STRICTER (smaller) cap is enforced, and
  validation reports `LOOP-BUDGET-003` (WARNING; in the proposed v1.1 rule registry under D4). The proposed contract text
  (`AMENDMENTS-PROPOSED.md` A1, the schema `$comment`) states the same rule; `test/codes-registry.test.js` checks it.
- Token counts in a usage report are non-negative integers on every surface (wave-2 fix 2). A fractional, negative,
  string or non-finite count is rejected (`LOOP-USAGE-INVALID`, proposed v1.1 `LOOP-USAGE-001`), never truncated or
  dropped: the attempt's usage is not measured, the run fails closed on money and tokens, and `hookErrors` records it.
- A `BOUNDED_SUBLOOP` attempt (host-run or engine-run) that reports tokens without a cost or a tier is not measured,
  never free. An engine-run child that spent nothing says so (`childUsage` sets `costKnownZero`).
- A legacy fractional `cost.amount` (0.05) fails PREFLIGHT with `VALIDATION_FAILURE` (LOOP-PKG-003), not as an
  internal error.
- `budgets.rounds` is counted per token: a branch starts from the round count of the token that forked it, its own back
  edges count only for it, and after a join the token goes on with the highest count of its branches. `usage.rounds` is
  the highest count any token reached; `ctx.remaining.rounds` is the token's own allowance.

**Done in w2fix-b (the contract half; merged with w2fix-a and w2fix-c in engine 2.0.0).** The shared schema copy accepts `amountMinor` + `currency` (legacy `amount`
still read), fixture `valid/01` is amended to `amountMinor` 5 USD, LOOP-BUDGET-001 counts `amountMinor` (JS and
Kotlin), `setBudget` accepts Money, `summarize` adds `aggregateCost` in minor units (summary schema copy amended), the
four D2 xfails pass, and [`AMENDMENTS-PROPOSED.md`](AMENDMENTS-PROPOSED.md) A1 holds the text for Fonebrew
(including `budgets.rounds` and the stop-reason vocabulary). Still open: Fonebrew ratification, and a run whose cost is
unknown or not in USD still has no summary (`aggregateCostUsd` stays required upstream).

**Was open before w2fix-b** (kept for the record):
- The vendored `loop-definition.v2.schema.json` still requires `cost.amount`. A definition with only `amountMinor` fails
  the schema layer, although the runtime reads `amountMinor` when it is present.
- Fixture `valid/01` is not amended.
- `designer.js` still refuses `setBudget('cost', { amountMinor })`.
- Three vectors remain `xfail:owner decision D2`: `validate/wp02-fixture-valid-01`, `editScript/noop-fixture-01` and
  `editScript/set-budget-cost-minor-units`. `roundtrip/wp12-package-fonebrew-valid-01` waits on the same amendment.
- The AMENDMENTS entry for `amountMinor`, `budgets.rounds` and the stop-reason vocabulary still has to be written and
  ratified in Fonebrew.
- `LoopRunSummary.aggregateCostUsd` is a bare number. `summarize` therefore refuses a run whose cost is unknown or not
  in USD (`SummaryError` `COST_UNKNOWN` / `COST_NOT_USD`). Carrying Money in the summary needs the same amendment.

## D3. Run-log tag key

**Decision.** Emit `nodeId`. Read both `nodeId` and `bpmnNodeId`.

**Where.** `ledger.js` (`readTag`, `TAG_READ_ALIASES`) in WP-13, and `Ledger.kt` in WP-17. Vectors: `ledger/*`.

## D4. Codes

**Decision.**
- Ratify the invented `LOOP-COMPAT-ENGINE/NODE/...` codes and StagePresenter's non-registry codes into a v1.1
  loop-validation-rules registry.
- The registry is a shared-repo copy, marked as the proposed v1.1 for Fonebrew ratification.
- The provisional `SCHEMA` corpus code becomes a registry code.

**Done (WP-07).** `contracts/loops/loop-validation-rules.v1.1-compat.proposed.json` maps:

| Name | Code |
|---|---|
| `LOOP-COMPAT-SCHEMA` | `LOOP-COMPAT-003` |
| `LOOP-COMPAT-ENGINE` | `LOOP-COMPAT-004` |
| `LOOP-COMPAT-NODE` | `LOOP-COMPAT-005` |
| `LOOP-COMPAT-CAPABILITY` | `LOOP-COMPAT-006` |
| `LOOP-COMPAT-BINDING` | `LOOP-COMPAT-007` |
| `LOOP-COMPAT-DISTRIBUTION` (new, for the section 9 flavor check) | `LOOP-COMPAT-008` |

`LOOP-COMPAT-001` and `LOOP-COMPAT-002` keep their v1 meaning. `compat.js` `COMPAT_CODES` and the registry file are
tied by a test. The numbering is this programme's proposal: if Fonebrew ratifies other numbers, both must change
together.

**Done in w2fix-b.** `SCHEMA` (LOOP-SCHEMA-003), StagePresenter's five codes (LOOP-GRAPH-005..007, LOOP-PARAMS-001,
LOOP-STRUCT-001), `DESIGNER-*` (LOOP-DESIGNER-001..009) and `LIBRARY-*` (LOOP-LIBRARY-001..004) are in the proposed v1.1
registry as aliases of numbered codes; `web/loop-engine/codes.js` holds the tables and `test/codes-registry.test.js` ties
them to the registry and to what the sources emit. See [`AMENDMENTS-PROPOSED.md`](AMENDMENTS-PROPOSED.md) A2.

**Was open before w2fix-b:**
- The provisional `SCHEMA` code for schema-layer failures is not yet a registry code.
- StagePresenter's non-registry codes are not yet in the registry.
- The other invented codes are candidates for the same v1.1 registry and are not yet in it: the designer's `DESIGNER-*`
  codes, and the library's `LIBRARY-NOT-EDITABLE`, `LIBRARY-INVALID`, `LIBRARY-NO-SUCH-LOOP` and `LIBRARY-NO-PROFILE`
  (WP-11).

**Contract tension (WP-07).** The plan and Kotlin say an engine outside the loop's declared range is BLOCKED.
LOOP_COMPATIBILITY_CONTRACT disagrees in two places: section 3 lists "needs a new engine version" under UNSUPPORTED, and
section 7 calls an unknown MAJOR engineVersion UNSUPPORTED. This programme follows the plan:
- out of range is BLOCKED, with `UPDATE_APP` / `UPDATE_ENGINE` when the engine is too old and `REBUILD_PACKAGE` /
  `CHOOSE_ALTERNATE_RELEASE` when it is too new, including when the required engine is a higher major;
- only an unreadable range or bound is UNSUPPORTED.

The contract text should be amended to match.

## D5. Licence

**Decision.**
- The Fonebrew loop schemas and fixtures are Apache-2.0. Drop the LICENSE-PENDING markers in the shared copies and
  note it in `contracts/loops/UPSTREAM.md`.
- Forge's six built-in loops are PolyForm-NC in Alloy and must not be copied into this public repository. Remove the
  copies, and pin their digests with a test that reads them from an Alloy checkout when `ALLOY_FORGE_LOOPS` is set (it
  skips otherwise).

**Done in this repository (wave 2 integration).**
- **Markers.** Every copied schema's `$comment` and every copied registry's `licenseStatus` now read "Apache-2.0 (owner
  decision D5, 2026-12-09; upstream still says LICENSE-PENDING)". The Kotlin contract headers say the same. This is the
  only edit made to a copy. `UPSTREAM.md` and `web/loop-engine/schemas/SOURCE.md` record it.
- **Forge built-ins.** The 15 corpus vectors that carried copies of Forge's built-ins were removed (corpus 2.0.0):
  `semanticDigest/wp02-forge-*`, `packageScan/wp05-forge-*`, `validate/wp02-forge-quick-pass-clean`,
  `validate/wp02-fraction-in-presentation` and `validate/wp02-fractional-default`.
- **The pinning test.** `web/loop-engine/test/forge-builtins.test.js` pins the six semantic digests. When
  `ALLOY_FORGE_LOOPS` is set, it also checks validation, the package scan and the two LOOP-PKG-003 cases. It passes
  against Alloy `872dbb629`.
- **Guard.** A test fails if a Forge built-in is copied into the corpus again.
- **LOOP-PKG-003 coverage.** The two LOOP-PKG-003 cases stay in the corpus on a repo-authored definition
  (`validate/d5-numbers.json`).

**Open.**
- The removed copies remain in this repository's git history (wave 1, PR #25). Rewriting public history is the owner's
  call.
- Fonebrew's `docs/non_ratified/LICENSE_PENDING.md` and its schema markers have to be updated upstream.
- Forge's `THIRD_PARTY.md` row for `src/loop` belongs to WP-09 / WP-19.

## D6. Library

**Decision.**
- Built-in loops are read-only, with fork-to-edit.
- User loops have the lifecycle UNUSED / RUNNING / RETIRED.
- One policy on every surface.

**Where.** `library.js` and `lineage.js` (WP-11):
- `save()` refuses a built-in or imported loop with `LibraryError` `LOOP-ID-002`;
- `fork()` writes a schema-valid ForkLineage record;
- `trigger` and `retire` move a loop through the lifecycle;
- the library never changes lifecycle on its own.

Vectors: `roundtrip/library-*`.

**Rulings made while implementing it (WP-11).**
- A BLOCKED loop is terminal at import (`BLOCKED_INCOMPATIBLE`, not stored). This follows
  LOOP_IMPORT_ACTIVATION_CONTRACT section 3. A loop that only needs a provider is refused, not stored for later.
- A fork gets a new local loopId `user.<slug>-<id>` and keeps the parent's semanticVersion.
- An import with no profile and no kinds is not checked for compatibility. The receipt says `NOT_EVALUATED`.

**Open.** Forge adoption (WP-19: `lib.isReadOnly`, "Fork to edit") and Fonebrew's LoopCatalog seeding (WP-20, WP-21).

## D7. Parallel and inclusive gateways

**Decision.** Implement true token fork/join (WP-14) with bounded subloops.

**Where.**
- JS: `graph-runner.js` (the token walk), `gateway.js` (`chooseAll*`, branch keys), `subloop.js`, and the structural
  LOOP-GRAPH-003 rules in `validate.js` (WP-14).
- Kotlin: `GraphRunner.kt` and `Subloop.kt` (WP-17).
- Vectors: `scenario/*` (fork/join, subloops).

**How it works.**
- A subloop's spend charged to its parent is its child's usage meter (every attempt, failed and retried ones
  included), and a subloop attempt that reported nothing (cut off by the wall clock, a timeout or a cancel before its
  child finished) is not measured, so the run's cost becomes unknown instead of a known 0 (wave-2 fix).
- `PARALLEL` takes every outcome.
- `INCLUSIVE` takes every matching outcome, and otherwise the default path.
- Both need a block-structured `joinNodeId`. `maxParallel` is optional (default 4).
- Each branch gets an equal share of what the run has left. Branches share no node.
- Replay keeps one queue per branch. With WP-16's attempt records, attempts are matched per node, so a parallel run
  replays the same whatever order its branches ran in (wave 2 integration).

**Open.**
- D7 conflicts with Fonebrew's ratified rule LOOP-VALIDATE-NO-CONCURRENCY (LOOP_PHONE_AUTHORING_SPEC: one active
  token). It needs an amendment in Fonebrew's AMENDMENTS.md; the proposed text is
  [`AMENDMENTS-PROPOSED.md`](AMENDMENTS-PROPOSED.md) A3.
- `gatewayType`, `joinNodeId`, `maxParallel` and a node's `subloop` object are additional properties that the vendored
  v2 schema does not list. They are proposed with D7.
- Limits:
  - `maxParallel` applies per split;
  - branch shares are fixed at the fork and checked before every dispatch, so a fork can overshoot a cap by at most
    one in-flight step per running branch; the overshoot is reported in `usage.overshoot`
    (`[{dimension, limit, used, by}]`, `budget/w2fix-fork-overshoot-is-bounded-and-reported`);
  - only one branch at a time waits for a human;
  - a host executor that nests drivers itself is not depth-bounded.

## D8. Experiment record

**Decision.** Define a new experiment record contract, with a schema and vectors, in this repository. Mark it proposed
for Fonebrew ratification.

**Where.**
- The contract: `contracts/loops/loop-experiment.schema.json` (format `loop-experiment/1`, schema 1.0.0, PROPOSED,
  Apache-2.0, money as `amountMinor` + `currency`).
- JS: `experiment.js` and `experiment-schema.js` (embedded, with a drift test). WP-15.
- Vectors: `experiment/*`.
- Arm order: `mulberry32(seed + round - 1)` driving a Fisher-Yates shuffle over the sorted arm ids. The schema documents
  it so other surfaces can reproduce it.

**Open.**
- No Kotlin port yet (the `experiment` vectors are `xfail:WP-17` on the JVM).
- The cap guarantee holds only while each attempt spends no more than its reserved estimate. An overspend is reported
  (`spend.withinCap: false`, `overrun`), never hidden.

## D9. Marketplace and registry client

**Decision.** A host-injected interface only, off by default, with no network code in the engine.

**Where.** `registry.js` (WP-11): `createRegistryClient` with a host-supplied transport. `REGISTRY_DISABLED` is the
default. The engine makes no network call.

## D10. Migration

**Decision.**
- Retarget first: build `:loop-engine` on LoopDefinition v2 directly.
- Fonebrew keeps its GraphRunner, with the WP-08 fixes, until WP-20.

**Where.** `loop-engine/` (WP-10 scaffold, WP-17 port). The Kotlin module reads v2 JSON directly, with no BpmnGraph move
and a BpmnGraph-to-v2 mapper for the legacy read path. Its Gradle version is now tied to `ENGINE_VERSION` (1.2.0).

**Open.**
- The Kotlin codec ops (`.floop.json`, BPMN, `importAny`), compatibility, experiments, summaries and progress are not
  ported (WP-17 follow-up).
- Fonebrew consumption is WP-20.

## Integration rulings (wave 2)

These are not owner decisions. The integrator made them while joining the wave-2 branches, and they are recorded here
so later work can find them.

- **`percentile`.** `index.js` exports `runs.js`'s `percentile`, which takes q in 0..1. `experiment.js`'s version takes
  p in 0..100 and is exported as `experimentPercentile`. Both give the nearest-rank value.
- **`definitionPackageDigest`.** `index.js` exports `lineage.js`'s synchronous version. `summary.js` keeps an async
  equivalent internally, which gives the same IntegrityRef.
- **`replayWhatIf`.** It replays the recorded steps without WP-16's recorded stop. Otherwise the recorded stop would
  override the budget being asked about.
- **Corpus versioning.** Removing a vector id is a major corpus bump, because other repositories cite vector ids.

## w2fix-b rulings

- **Built-in loop ids (D6).** An import can never take over a built-in's loopId (LOOP-ID-002, any version), and a
  built-in id never resolves to a stored row; a row stored before this rule is listed (`shadowsBuiltin`) and `remove()`
  deletes it.
- **Case folding (D1).** The `-ci` forms use Unicode simple case folding per UTF-16 unit on every surface; U+0130 and
  U+0131 have only Turkic or full foldings, so each matches only itself (the JVM used to fold U+0130 to `i`, and both
  surfaces folded U+0131 to `i`).
- **Whole numbers.** Per-run budget overrides (`maxSteps`, `maxWallMs`, `maxTokensTotal`, `maxToolCalls`,
  `maxCostMinor`, `maxSpendMinor`, `maxRounds`) are whole numbers on both surfaces; anything else throws `MoneyError`
  (`LOOP-BUDGET-OVERRIDE`). A pricing rate must be a finite number at least 0 (`LOOP-PRICING-RATE`); a fractional rate
  is allowed. **Integration ruling:** w2fix-b first refused fractional rates too, which contradicts the D2 rounding
  ruling above (w2fix-a: a rate is exact to three decimals, rounded up beyond). The rounding ruling wins; w2fix-b's two
  fractional-rate vectors were changed at merge to the priced result before any release
  (`budget/w2fix-fractional-rate-priced-exactly`, `budget/w2fix-fractional-rate-in-resolveCost`). A run driver given such an override ends `FAILED_SAFE`
  (internal error) rather than run with a cap it cannot honour; mapping it to `VALIDATION_FAILURE` is left with the
  verify:money minor 4 (fractional legacy cap) for the same follow-up.
