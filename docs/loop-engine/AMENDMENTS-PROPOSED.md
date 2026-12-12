# Loop contract amendments proposed for Fonebrew ratification

Status: **PROPOSED**. The owner approved decisions D1-D10 on 2026-12-09 ([`DECISIONS.md`](DECISIONS.md)). Several of
them change the loop contract that Fonebrew (`mbaliga/android-ide-core`) ratifies in `docs/ratified/loops/`. This file
is the text this programme proposes for `docs/ratified/loops/AMENDMENTS.md`, one entry per change. Until Fonebrew
ratifies an entry, the copies in this repository are the source:

- `web/loop-engine/schemas/` (the vendored Fonebrew schemas, fixtures and registries; edits are marked in each file's
  `$comment` and listed in `schemas/SOURCE.md`);
- `contracts/loops/` (the contracts authored here: the experiment record and the proposed v1.1 rule registry).

If Fonebrew ratifies different text, the copies here change to match it, and that is a contract change (a major engine
version, see `web/loop-engine/CHANGELOG.md`). Each entry says what changes, why, what stays readable, and where it is
implemented and tested.

## A1. Money as integer minor units (owner decision D2)

**Change to `loop-definition.v2.schema.json` `$defs/BudgetCost`.**

| | Ratified (a7e64b1) | Proposed |
|---|---|---|
| required | `amount`, `currency` | `currency`, and at least one of `amountMinor` / `amount` (`anyOf`) |
| `amountMinor` | - | integer, minimum 0: the cap in the currency's ISO 4217 minor units (cents for USD, yen for JPY) |
| `amount` | number, minimum 0 | legacy: integer major units, or a decimal string; converted to minor units by the engine |
| `currency` | ISO 4217 code | unchanged |

- When `amountMinor` and `amount` are both present and disagree, the smaller cap is enforced and validation warns
  LOOP-BUDGET-003. Money is never under-counted, so the looser figure is never the cap. Writers emit `amountMinor` only
  (the designer's `setBudget` drops the other field when it writes one).
- A bare fractional number (`0.05`) stays forbidden by canonicalization.v1 `numberPolicy` (LOOP-PKG-003). That is why
  money moves to integers rather than the number policy moving.
- LOOP-BUDGET-001 counts the cost dimension as declared when `amountMinor` is an integer or `amount` is present.
- **New rule LOOP-BUDGET-003** (WARNING, proposed in the v1.1 registry, A2): `budgets.cost` declares both `amountMinor`
  and `amount`, and they disagree. The message names both figures and the enforced (smaller) cap.
- Durations stay whole seconds (`wallClockSeconds`).

**Fixture `fixtures/loops/loop-definition.v2/valid/01-minimal-linear-loop.json`.** `budgets.cost`
`{ "amount": 0.05, "currency": "USD" }` becomes `{ "amountMinor": 5, "currency": "USD" }`. The ratified fixture was
filed as valid but could not be canonicalized (LOOP-PKG-003); with the amendment it validates clean, packages and
round-trips.

**Change to `loop-run-summary.schema.json`.** A new optional property `aggregateCost`
`{ amountMinor: integer >= 0, currency: ISO 4217 }`: the run's aggregate cost in minor units, never converted.
`aggregateCostUsd` stays required and is derived from it for USD (`amountMinor / 100`). A run whose cost is unknown or
not in USD still has no honest summary (`COST_UNKNOWN` / `COST_NOT_USD`); dropping the USD requirement is left to a
later amendment of the result-share contract.

**`budgets.rounds`** (an additional property of `Budgets`, not yet listed in the schema): an integer >= 1, the bound on
the number of rounds a loop with cycles may run. A run override `maxRounds` can only lower it. A run stopped by it ends
`STOPPED_BUDGET`.

**Structured stop-reason vocabulary.** A budget stop is reported as `{ kind: "budget", dimension }` with `dimension` one
of `steps`, `wall`, `tokens`, `cost`, `toolCalls`, `rounds`; its string form is `budget:<dimension>`. Read aliases:
`budget:spend` (Kotlin `LoopBudget.maxSpendMinor`) is `cost`, and Kotlin `StepPricing.UNKNOWN_STOP_REASON`
(`cost unknown - cannot enforce the money budget`) is `cost` with `costUnknown: true`. Terminal categories are
unchanged (`BUDGET_*_EXHAUSTED`; `rounds` maps to `BUDGET_STEPS_EXHAUSTED`).

**Where.** `web/loop-engine/budget.js` (`budgetCostOf`, `moneyBudgetConflict`, `STOP_REASON_ALIASES`, `parseStopReason`,
`BUDGET_DIMENSIONS`), `designer.js` `setBudget`, `validate.js` LOOP-BUDGET-001 and LOOP-BUDGET-003, `summary.js`; Kotlin `Budget.kt`, `Validate.kt`. Vectors:
`validate/wp02-fixture-valid-01`, `editScript/noop-fixture-01`, `editScript/set-budget-cost-minor-units`,
`roundtrip/wp12-package-fonebrew-valid-01` (all flipped to pass with this amendment), `budget/*`.

## A2. Proposed v1.1 of loop-validation-rules (owner decision D4)

`contracts/loops/loop-validation-rules.v1.1-compat.proposed.json` is an additive v1.1: no v1 code changes meaning, and
every name an engine or app already emits is kept as the `alias` of a new numbered code.

| Alias (emitted today) | Code | Source |
|---|---|---|
| `LOOP-COMPAT-SCHEMA`, `-ENGINE`, `-NODE`, `-CAPABILITY`, `-BINDING`, `-DISTRIBUTION` | `LOOP-COMPAT-003` .. `008` | compat.js (WP-07) |
| `SCHEMA` (the provisional schema-layer code) | `LOOP-SCHEMA-003` | validate.js, Validate.kt |
| `LOOP-GRAPH-NO-START`, `LOOP-GRAPH-NO-END`, `LOOP-GRAPH-UNREACHABLE` | `LOOP-GRAPH-005`, `006`, `007` | Fonebrew StagePresenter |
| `LOOP-PARAMS-UNFILLED` | `LOOP-PARAMS-001` | Fonebrew StagePresenter |
| `LOOP-STRUCT-NON-STRUCTURABLE` | `LOOP-STRUCT-001` | Fonebrew StagePresenter |
| `DESIGNER-NOT-A-LOOP`, `-KIND-UNKNOWN`, `-KIND-SINGLE`, `-KIND-REQUIRED`, `-KIND-NEEDS`, `-KIND-PROMPT`, `-KIND-NODE-ID`, `-MAX-STEPS`, `-BUDGET-STEPS` | `LOOP-DESIGNER-001` .. `009` | designer.js |
| `LIBRARY-NOT-EDITABLE`, `LIBRARY-INVALID`, `LIBRARY-NO-SUCH-LOOP`, `LIBRARY-NO-PROFILE` | `LOOP-LIBRARY-001` .. `004` | library.js |
| - (emitted as the numbered code) | `LOOP-BUDGET-003` (WARNING): `amountMinor` and the legacy `amount` disagree; the smaller cap is enforced (A1) | validate.js, Validate.kt |
| `LOOP-BUDGET-OVERRIDE` | `LOOP-BUDGET-004`: a per-run budget override is not a whole number | budget.js, Budget.kt |
| `LOOP-MONEY` | `LOOP-BUDGET-005`: a money amount cannot be read (unknown currency, negative or fractional minor units, too large) | budget.js, Budget.kt (`MoneyError` default code) |
| `LOOP-PRICING-RATE` | `LOOP-PRICING-001`: a pricing rate is negative or not a finite number | pricing.js, Pricing.kt |
| `LOOP-USAGE-INVALID` | `LOOP-USAGE-001`: a step's usage report has a token count that is not a non-negative integer; the step's usage is not measured and the run fails closed on money and tokens | graph-runner.js, GraphRunner.kt |

New namespaces: `LOOP-PARAMS`, `LOOP-STRUCT`, `LOOP-DESIGNER`, `LOOP-LIBRARY`, `LOOP-PRICING`, `LOOP-USAGE`. `web/loop-engine/codes.js` holds the
alias tables; `test/codes-registry.test.js` ties them to the registry file and checks that every `LOOP-*` code and
every named code that the JS and Kotlin sources emit is in the v1 registry or in this v1.1 proposal (and ties them to
StagePresenter.kt when `FONEBREW_CHECKOUT` is set). The numbering is this programme's proposal; if Fonebrew ratifies
other numbers, the registry and `codes.js` change together.

## A3. Token fork/join and bounded subloops (owner decision D7)

**New properties** (today additional properties that the v2 schema does not list):

| Where | Property | Meaning |
|---|---|---|
| `GatewayDefinition` | `gatewayType` | `EXCLUSIVE` (default, the ratified behaviour), `PARALLEL` (take every outcome) or `INCLUSIVE` (take every matching outcome, else the default path) |
| `GatewayDefinition` | `joinNodeId` | required for `PARALLEL` / `INCLUSIVE`: the node where the branches meet; the split must be block-structured (LOOP-GRAPH-003) |
| `GatewayDefinition` | `maxParallel` | optional integer >= 1 (default 4): branches running at once for this split |
| `NodeDefinition` (BOUNDED_SUBLOOP) | `subloop` | `{ objective?, params?, output?: "final" \| "outputs", budget?: { steps, tokens, costMinor, toolCalls, wallClockSeconds }, terminalStateMapping? }`: the explicit input/output mapping, budget carve and terminal mapping LOOP_ENGINEERING_SPEC_V2.1 §17 asks for |

**Rule change: LOOP-VALIDATE-NO-CONCURRENCY** (LOOP_PHONE_AUTHORING_SPEC: one active token). Proposed text: "A loop has
one active token unless a `PARALLEL` or `INCLUSIVE` gateway with a valid `joinNodeId` splits it; branches of one split
share no node, each runs under an equal share of the run's remaining budget, and only one branch at a time may wait for
a person. An `EXCLUSIVE` gateway never splits the token." A surface that cannot run fork/join must report such a loop
as not runnable (compatibility), never run one branch of N.

**Where.** `graph-runner.js`, `gateway.js`, `subloop.js`, `validate.js` (WP-14); Kotlin `GraphRunner.kt`, `Subloop.kt`
(WP-17). Vectors: `scenario/*` fork/join and subloop vectors.

## A4. Experiment record (owner decision D8)

A new contract, `loop-experiment/1` (schema version 1.0.0): `contracts/loops/loop-experiment.schema.json`, authored in
this repository and PROPOSED for Fonebrew. It records N arms run for a number of trials under one hard cap shared by
all arms, the pre-flight estimate, every run's real terminal state, per-arm statistics (Wilson intervals for rates,
Student t for means), the ranking and the comparison verdict. Money is `{ amountMinor, currency }` (A1). The arm order
is `mulberry32(seed + round - 1)` driving a Fisher-Yates shuffle over the sorted arm ids, so every surface reproduces
it. Implemented in `experiment.js` (WP-15); vectors `experiment/*`. Fonebrew would copy the schema from here.

## A5. Licence of the loop schemas and fixtures (owner decision D5)

Not a schema change: Fonebrew's `docs/non_ratified/LICENSE_PENDING.md` and the `LICENSE-PENDING` markers in its loop
schemas and registries become Apache-2.0. The copies here already say so.

## Ratification checklist (for Fonebrew)

1. Apply A1 to `schemas/loops/loop-definition.v2.schema.json`, `loop-run-summary.schema.json` and fixture `valid/01`.
2. Add the A2 entries as `loop-validation-rules.v1.1` (additive minor bump).
3. Amend LOOP-VALIDATE-NO-CONCURRENCY and list the A3 properties in the v2 schema.
4. Copy `loop-experiment.schema.json` (A4).
5. Update `LICENSE_PENDING.md` (A5).
6. Record the Fonebrew commit in `contracts/loops/UPSTREAM.md` here, and drop the "AMENDED here" notes from the copies.
