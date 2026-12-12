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

Upstream marks these files `LICENSE-PENDING` (Fonebrew `docs/non_ratified/LICENSE_PENDING.md`). Owner decision D5
(approved 2026-12-09) makes the Fonebrew loop schemas and fixtures Apache-2.0, so the one edit made here is the licence
marker: a schema's leading `LICENSE-PENDING — see docs/non_ratified/LICENSE_PENDING.md.` in `$comment` and a registry's
`"licenseStatus": "LICENSE-PENDING"` now read "Apache-2.0 (owner decision D5, 2026-12-09; upstream still says
LICENSE-PENDING)". Nothing else is edited here except the D2 amendments listed at the end of this file; re-copy from the source when the source changes, re-apply that one edit,
and update the commit above.
The engine loads them through `web/loop-engine/schemas.js` (regenerate with `node tools/embed-schemas.mjs`), which embeds
the definition, run, run-summary, compatibility-report, fork-lineage and installation schemas, the rule registry, the
semantic-digest registry and the capability-id registry so the browser needs no fetch.

## Added by WP-07 (compatibility report)

Copied from Fonebrew `mbaliga/android-ide-core` at commit `a7e64b110050e48739b37d95f462a9339713e4c1`:

| Here | Source path |
|---|---|
| `loop-compatibility-report.schema.json` | `schemas/loops/loop-compatibility-report.schema.json` |
| `fixtures/loop-compatibility-report/**` | `fixtures/loops/loop-compatibility-report/**` |

One edit to the schema, per owner decision D5 (Fonebrew loop schemas and fixtures are Apache-2.0): the leading
`LICENSE-PENDING — see docs/non_ratified/LICENSE_PENDING.md.` of its `$comment` is replaced by an Apache-2.0 note. The
fixtures carry no marker and are unmodified. `schemas.js` embeds the schema as `loopCompatibilityReportSchema`.

## Added by WP-11 (library and import pipeline)

Copied from Fonebrew `mbaliga/android-ide-core` at commit `a7e64b110050e48739b37d95f462a9339713e4c1`:

| Here | Source path |
|---|---|
| `loop-fork-lineage.schema.json` | `schemas/loops/loop-fork-lineage.schema.json` |
| `loop-installation.schema.json` | `schemas/loops/loop-installation.schema.json` |
| `fixtures/loop-fork-lineage/**` | `fixtures/loops/loop-fork-lineage/**` |
| `fixtures/loop-installation/**` | `fixtures/loops/loop-installation/**` |

The same one edit as WP-07 (owner decision D5): the leading `LICENSE-PENDING — see docs/non_ratified/LICENSE_PENDING.md.`
of each schema's `$comment` is replaced by an Apache-2.0 note. The fixtures are unmodified. `schemas.js` embeds the two
schemas as `loopForkLineageSchema` and `loopInstallationSchema`.

## Added by WP-16 (run summary)

Copied from Fonebrew `mbaliga/android-ide-core` at commit `a7e64b110050e48739b37d95f462a9339713e4c1`:

| Here | Source path |
|---|---|
| `loop-run-summary.schema.json` | `schemas/loops/loop-run-summary.schema.json` |
| `registries/capability-ids.v1.json` | `schemas/loops/registries/capability-ids.v1.json` |
| `fixtures/loop-run-summary/**` | `fixtures/loops/loop-run-summary/**` |

## Amended here per owner decision D2 (w2fix-b), PROPOSED upstream

Three copies now differ from upstream beyond the D5 licence marker, each marked in its own `$comment` or noted here, with
the text for Fonebrew in `docs/loop-engine/AMENDMENTS-PROPOSED.md` (A1):
- `loop-definition.v2.schema.json` `$defs/BudgetCost`: `required` is `currency` plus `amountMinor` or `amount` (`anyOf`);
  `amountMinor` (integer >= 0) is added; `amount` also takes a decimal string (legacy).
- `loop-run-summary.schema.json`: optional `aggregateCost` `{ amountMinor, currency }`.
- `fixtures/loop-definition.v2/valid/01-minimal-linear-loop.json`: `budgets.cost` is `{ "amountMinor": 5, "currency": "USD" }`
  (was `{ "amount": 0.05, ... }`, which canonicalization.v1 rejects).
On a re-copy from upstream, keep these edits until Fonebrew ratifies them (then drop this section).
