# Schema and fixture provenance

Copied verbatim, unmodified, from the Fonebrew repo `mbaliga/android-ide-core` at commit
`f23f6e491f449fc8acf3ee77adc0d44916dde945` (read-only source of truth for loop semantics).

| Here | Source path |
|---|---|
| `loop-definition.v2.schema.json` | `schemas/loops/loop-definition.v2.schema.json` |
| `loop-run.schema.json` | `schemas/loops/loop-run.schema.json` |
| `registries/loop-validation-rules.v1.json` | `schemas/loops/registries/loop-validation-rules.v1.json` |
| `registries/semantic-digest.v1.json` | `schemas/loops/registries/semantic-digest.v1.json` |
| `registries/canonicalization.v1.json` | `schemas/loops/registries/canonicalization.v1.json` |
| `fixtures/loop-definition.v2/**` | `fixtures/loops/loop-definition.v2/**` |
| `fixtures/loop-run/**` | `fixtures/loops/loop-run/**` |

Added by WP-16 (run summary), copied verbatim from the same repo at commit `a7e64b110050e48739b37d95f462a9339713e4c1`:

| Here | Source path |
|---|---|
| `loop-run-summary.schema.json` | `schemas/loops/loop-run-summary.schema.json` |
| `registries/capability-ids.v1.json` | `schemas/loops/registries/capability-ids.v1.json` |
| `fixtures/loop-run-summary/**` | `fixtures/loops/loop-run-summary/**` |

These files are `LICENSE-PENDING` upstream (see Fonebrew `docs/non_ratified/LICENSE_PENDING.md`). Do not edit them
here; re-copy from the source when the source changes and update the commit above.
Owner decision D5 (approved 2026-12-09) makes the Fonebrew loop schemas and fixtures Apache-2.0; the markers inside
the copies are left verbatim until they are re-copied from an upstream that has dropped them.
The engine loads them through `web/loop-engine/schemas.js` (regenerate with `node tools/embed-schemas.mjs`), which embeds
the definition, run and run-summary schemas, the rule registry, the semantic-digest registry and the capability-id
registry so the browser needs no fetch.
