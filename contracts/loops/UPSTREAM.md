# Upstream of the loop contracts

The loop contract (LoopDefinition v2 and the frozen registries) is ratified in Fonebrew, `mbaliga/android-ide-core`
(`docs/ratified/loops/`, amendments through `docs/ratified/loops/AMENDMENTS.md`). This repository carries copies; it
does not edit them.

| Copy here | Upstream path | Copied at | Checked identical at |
|---|---|---|---|
| `web/loop-engine/schemas/loop-definition.v2.schema.json` | `schemas/loops/loop-definition.v2.schema.json` | `f23f6e491f449fc8acf3ee77adc0d44916dde945` | `a7e64b110050e48739b37d95f462a9339713e4c1` |
| `web/loop-engine/schemas/loop-run.schema.json` | `schemas/loops/loop-run.schema.json` | `f23f6e4` | `a7e64b1` |
| `web/loop-engine/schemas/registries/canonicalization.v1.json` | `schemas/loops/registries/canonicalization.v1.json` | `f23f6e4` | `a7e64b1` |
| `web/loop-engine/schemas/registries/semantic-digest.v1.json` | `schemas/loops/registries/semantic-digest.v1.json` | `f23f6e4` | `a7e64b1` |
| `web/loop-engine/schemas/registries/loop-validation-rules.v1.json` | `schemas/loops/registries/loop-validation-rules.v1.json` | `f23f6e4` | `a7e64b1` |
| `web/loop-engine/schemas/fixtures/loop-definition.v2/**`, `fixtures/loop-run/**` | `fixtures/loops/loop-definition.v2/**`, `fixtures/loops/loop-run/**` | `f23f6e4` | `a7e64b1` |
| `web/loop-engine/schemas/loop-compatibility-report.schema.json` (`$comment` licence marker replaced, D5) and `web/loop-engine/schemas/fixtures/loop-compatibility-report/**` (WP-07) | `schemas/loops/loop-compatibility-report.schema.json`, `fixtures/loops/loop-compatibility-report/**` | `a7e64b1` | `a7e64b1` |
| `web/loop-engine/schemas/loop-fork-lineage.schema.json`, `web/loop-engine/schemas/loop-installation.schema.json` (`$comment` licence marker replaced, D5) and their `fixtures/**` (WP-11) | `schemas/loops/loop-fork-lineage.schema.json`, `schemas/loops/loop-installation.schema.json`, `fixtures/loops/loop-fork-lineage/**`, `fixtures/loops/loop-installation/**` | `a7e64b1` | `a7e64b1` |
| `conformance/loops/**` (imported vectors, see its README) | `schemas/loops/fixtures/canonicalization/*`, `fixtures/loops/loop-definition.v2/*`, `fixtures/loops/loop-package-manifest/adversarial/*`, `core-engine/src/test/java/dev/fonebrew/domain/loop/ConditionEvaluatorTest.kt`, `LoopParamsTest.kt` | `a7e64b1` | `a7e64b1` |

| `conformance/loops/roundtrip/wp12-*.json` (inputs) | `core-engine/src/main/assets/loops/localization-draft.floop.json`, `fixtures/loops/loop-package-manifest/{valid,invalid}/*` (three files) | `a7e64b1` | `a7e64b1` |

The `.floop.json` codec (`web/loop-engine/package.js`, WP-12) implements `floop-container-format.v1.json` and
`loop-package-manifest.schema.json` as read at `a7e64b1`; neither file is copied here yet, so the codec checks the
manifest's structure in code.

Authored here, not copied: `contracts/loops/loop-experiment.schema.json` (the experiment record, `loop-experiment/1`,
WP-15). Owner decision D8 (approved 2026-12-09) defines it in this repository as a new contract, PROPOSED for
ratification in Fonebrew; it is Apache-2.0 (D5). Until Fonebrew ratifies it, this file is the source and Fonebrew
would copy it from here. `web/loop-engine/experiment-schema.js` embeds it (`node web/loop-engine/tools/embed-experiment-schema.mjs`;
a test fails if the embedded copy drifts).

Not yet copied: `capability-ids.v1.json`, `floop-container-format.v1.json`, `model-capability-vocabulary.v1.json` and
the other loop schemas. The plan (section 2.1) moves the registries into this directory (`contracts/loops/`), with
Fonebrew keeping a read-only copy synced by script; until then this file is the record.

To refresh: compare each copy with the upstream file at the new commit (`cmp`), re-copy what changed, update this
table and `web/loop-engine/schemas/SOURCE.md`, run `node web/loop-engine/tools/embed-schemas.mjs`, then
`cd web/loop-engine && npm test`. A change to a frozen registry is a contract change: a major engine version.

Licence: upstream marks these files `LICENSE-PENDING` (Fonebrew `docs/non_ratified/LICENSE_PENDING.md`). Owner
decision D5 (approved 2026-12-09, `docs/loop-engine/DECISIONS.md`) makes the Fonebrew loop schemas and fixtures
Apache-2.0. The copies here therefore drop the marker: every copied schema's `$comment` and every copied registry's
`licenseStatus` say "Apache-2.0 (owner decision D5, 2026-12-09; upstream still says LICENSE-PENDING)", and the Kotlin
contract copies in `loop-engine/src/main/kotlin/com/asystemofcells/loop/contracts/` carry the same note in their headers.
That marker is the only edit to a copied file, apart from the D2 amendments listed at the end of this file. Fonebrew's `docs/non_ratified/LICENSE_PENDING.md` still has to be updated
upstream. Forge's six built-in loops are PolyForm-NC in Alloy and are not copied here (see `conformance/loops/README.md`).

Proposed here, not upstream yet: `contracts/loops/loop-validation-rules.v1.1-compat.proposed.json` (WP-07, owner
decision D4): the numbered LOOP-COMPAT-003..008 codes behind compat.js's ratified LOOP-COMPAT-* names, for Fonebrew
ratification as an additive v1.1 of loop-validation-rules.

## Amended here per owner decision D2 (w2fix-b), PROPOSED upstream

Three copies now differ from upstream beyond the D5 licence marker, each marked in its own `$comment` or noted here, with
the text for Fonebrew in `docs/loop-engine/AMENDMENTS-PROPOSED.md` (A1):
- `loop-definition.v2.schema.json` `$defs/BudgetCost`: `required` is `currency` plus `amountMinor` or `amount` (`anyOf`);
  `amountMinor` (integer >= 0) is added; `amount` also takes a decimal string (legacy).
- `loop-run-summary.schema.json`: optional `aggregateCost` `{ amountMinor, currency }`.
- `fixtures/loop-definition.v2/valid/01-minimal-linear-loop.json`: `budgets.cost` is `{ "amountMinor": 5, "currency": "USD" }`
  (was `{ "amount": 0.05, ... }`, which canonicalization.v1 rejects).
On a re-copy from upstream, keep these edits until Fonebrew ratifies them (then drop this section).
