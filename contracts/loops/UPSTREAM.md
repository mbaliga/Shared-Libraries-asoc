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
| `conformance/loops/**` (imported vectors, see its README) | `schemas/loops/fixtures/canonicalization/*`, `fixtures/loops/loop-definition.v2/*`, `fixtures/loops/loop-package-manifest/adversarial/*`, `core-engine/src/test/java/dev/fonebrew/domain/loop/ConditionEvaluatorTest.kt`, `LoopParamsTest.kt` | `a7e64b1` | `a7e64b1` |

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
decision D5 settles it.
