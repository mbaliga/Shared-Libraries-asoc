# Loop conformance corpus

Golden vectors that every loop-engine implementation runs: `web/loop-engine` (surface `js`), the Kotlin
`:loop-engine` module (surface `jvm`, from WP-10) and Alloy Forge's vendored copy of the JS engine (surface `forge`,
from WP-19). LOOP_DUAL_SURFACE_ARCHITECTURE §10 makes the shared vectors binding: implementations "need not share
code, but they MUST share the golden vectors". The corpus version is in `VERSION`; runners print it.

Run it: `cd web/loop-engine && npm test` (the corpus runs as `test/conformance.test.js`; CI:
`.github/workflows/web-loop-engine.yml`).

## Vector format

Each `<kind>/*.json` file holds one vector object or an array of them, and is validated against
`vector.schema.json` before anything runs.

```json
{
  "id": "condition/output-field-cannot-spoof-params",
  "kind": "condition",
  "input":    { "expression": "params.mode == \"ship\"", "output": { "params": { "mode": "ship" } }, "params": { "mode": "draft" } },
  "expected": { "value": false },
  "status":   { "js": "xfail:WP-03" },
  "source":   "review repro r4.mjs S2",
  "findings": ["runtime-13"],
  "notes":    "params is a reserved root."
}
```

| Field | Meaning |
|---|---|
| `id` | `<kind>/<name>`, unique, stable (other repos cite it). |
| `kind` | One of the 18 kinds below; it must equal the directory name. |
| `input` | Kind-specific (table below). |
| `expected` | The observation the implementation must produce, compared with the matching rules below. |
| `status` | Per surface: `{ "js": ..., "jvm": ..., "forge": ... }`. Each value is `pass` or `xfail:<owner>`. A bare string is shorthand for `{ "js": <string> }`. Absent `jvm` means `xfail:WP-10` for `canonicalize` and `semanticDigest` and `xfail:WP-17` for every other kind; absent `forge` means the `js` value. |
| `source`, `findings`, `notes` | Provenance: upstream file or test, review finding ids, explanation. |

### Status rules

- `pass`: the surface must meet `expected`.
- `xfail:<owner>`: the surface is known not to meet it yet. The vector must then **fail** there; if it passes, the run
  fails with "unexpected pass", and the owner flips that one status field to `pass` in the same PR as the fix.
  The owner is a work package (`xfail:WP-04`), an owner decision (`xfail:owner decision D2`) or, where the plan names
  no package, the finding (`xfail:runtime-12 (no owning package in the plan)`).
- A vector whose kind has no handler on a surface fails there, whatever its status. An unknown kind fails the run.
- Never edit `expected` to make an implementation pass. A wrong vector is fixed in its own PR that says why, and a
  change to an existing `expected` is a major corpus version bump (see `web/loop-engine/CHANGELOG.md`).

### Matching rules

`expected` is compared with the implementation's observation (`actual`):

- A string, number, boolean or null must be equal (`0` and `"0"` differ).
- An object matches when every key it lists matches the same key of `actual`; keys `actual` has beyond those are
  ignored. A listed key that `actual` lacks does not match (use `$absent`).
- An array must have the same length and match element by element.
- An object with exactly one of these keys is an operator:

| Operator | Matches when `actual` ... |
|---|---|
| `{"$in": [a, b]}` / `{"$notIn": [...]}` | matches one of / none of the alternatives |
| `{"$lt": n}` `{"$lte": n}` `{"$gt": n}` `{"$gte": n}` | is a number with that relation to n |
| `{"$any": true}` | is present (any value, null included) |
| `{"$absent": true}` | is missing or null |
| `{"$contains": x}` / `{"$notContains": x}` | is an array with / without an element matching x, or a string with / without substring x |
| `{"$exact": v}` | deep-equals v (no subset matching) |
| `{"$setEquals": [..]}` | is an array of the same length whose elements match the listed ones in any order (one to one) |

### Input helpers

Before a handler sees `input`, `{"$repeat": [text, n]}` becomes `text` repeated n times and
`{"$concat": [part, ...]}` the parts joined, at any depth. They keep large inputs (the 64 KiB condition cap) small on
disk. Invisible, combining and bidi characters are written as `\uXXXX` escapes.

## Kinds

| Kind | Input | Observation | Today |
|---|---|---|---|
| `canonicalize` | `{value}` | `{canonical, digest}` (fb-loop-canon-1, `sha256:<hex>`) or `{error:{code}}` | populated |
| `semanticDigest` | `{definition}` | `{digest, version}` or `{error:{code}}` | populated |
| `validate` | `{definition}` | `{valid, findings:[{code, severity, objectId}]}`, deduplicated; compared with `$setEquals`. Schema-layer failures carry code `SCHEMA`, objectId null (provisional: the rule registry has no schema code; owner decision D4) | populated |
| `packageScan` | `{package:{manifest, files}}` or `{definition}` | `{findings:[{code, severity, nonDismissible}]}`, deduplicated | populated (WP-05) |
| `condition` | `{expression, output, params?, round?, usage?}` | `{value}` or `{rejected:true}` (refused by the static check or by evaluation) | populated |
| `gateway` | `{gateway, outgoing:[EdgeDefinition], output, params?, round?, usage?}` | `{edgeId, targetNodeId}`, `{noRoute:true}` or `{evaluationError:true}` | populated |
| `params` | `{op: placeholdersIn \| scan \| missing \| substitute, text?, definition?, objective?, params?}` | `{result}` | populated |
| `budget`, `scenario`, `replay` | a scripted run (below) | run observation (below) | populated |
| `ledger`, `loopConfig`, `compat`, `roundtrip`, `progress`, `editScript`, `experiment`, `summary` | defined by the package that adds the first vectors (WP-13, WP-07, WP-11/WP-12, WP-16, WP-06, WP-15) | | empty |

### Scripted runs (`scenario`, `budget`, `replay`)

The run goes through the public run-driver API only. Input:

| Field | Meaning |
|---|---|
| `definition` | LoopDefinition v2 |
| `objective` | default `"go"` |
| `options` | `params`, `budget`, `hardCap`; `resolveBinding` / `resolveAuthority` (`true`, `false` or `"never"`, a promise that never settles); `onStepThrows: true` (a host hook that throws) |
| `executors` | `{ key: [attempt, ...] }`, key resolved like any executor key (nodeId, capabilityId, slotId, category). Attempt n of a key uses entry n; the last repeats. An attempt is `{delayMs?, usage?, abortable?, return \| throw:{message, name?} \| hang:true}`. `abortable: true` ends the attempt with an AbortError when the attempt's signal aborts; otherwise it ignores the signal. |
| `actions` | `{atMs, do}`, `{onState, do}` or `{onEvent, count?, do}`, where `do` is `cancel`, `suspend`, `resume` or `abortSignal` (an AbortSignal handed to the run as `options.signal`) |
| `subloops` | `{ref: definition \| "SELF"}`, offered to the engine as `options.resolveSubloop(ref)` |
| `replay` | `true`: replay the run's recording afterwards |
| `settleMs`, `drainMs`, `timeoutMs` | wait for the run (default 2000), then for stale attempts (default 150); hard limit for the whole vector (default 10000; the JS runner terminates the worker thread, so a run that never yields still reports) |

Observation: `settled`, `runState`, `category` (terminal reason), `sideEffectState`, `states` (event-log order),
`interventions` (kinds), `stoppedBecause`, `steps`, `totalCost`, `totalTokensIn`, `totalTokensOut`, `elapsedMs`,
`rejected` (only when the run promise rejected), `invocations`, `completed` and `maxConcurrent` per executor key,
`callsAfterCancel`, and for `replay` a `replay: {ok, runState, error}` object. A run terminated from outside reports
`{settled:false, terminated:true}`.

Durations in vectors are whole seconds and money is whole units, so no vector depends on owner decision D2 (bare
fractional numbers are a LOOP-PKG-003 error under fb-loop-canon-1).

## Adding vectors and kinds

- Put vectors in your own file under `<kind>/` (the only shared edit is flipping one `status` field).
- A new kind needs an entry in `vector.schema.json` (`$defs.kind`) and a handler on each surface. JS:
  `web/loop-engine/test/conformance/kinds/<kind>.js` exporting `run(input) -> observation` (plus `isolate = true` to
  run in a worker thread with a hard timeout). The file name is the kind; the runner picks it up.
- Document the kind's input and observation in the table above.

## Provenance

Imported from `mbaliga/android-ide-core` at `a7e64b1` (see `contracts/loops/UPSTREAM.md`):

- `canonicalize/fonebrew-golden.json`: the six fb-loop-canon-1 golden vectors (`schemas/loops/fixtures/canonicalization/`).
- `validate/fonebrew-fixtures.json`, `semanticDigest/fonebrew-fixtures.json`: every `fixtures/loops/loop-definition.v2`
  valid, invalid and adversarial file, with the codes their `.expected.txt` files name.
- `packageScan/fixtures.json`: `fixtures/loops/loop-package-manifest/adversarial/*`.
- `condition/kotlin-closed-set.json`: every row of `ConditionEvaluatorTest` (the table, the input cap, the
  no-backtracking cases and the unparseable list, except `approved && x` and `x > 3`, whose legality is owner
  decision D1).
- `params/kotlin-loop-params.json`: `LoopParamsTest`.

From the loop review (December 2026): the runtime repros r1-r4 and R1-R19 as `budget`, `scenario`, `replay`,
`validate`, `condition` and `gateway` vectors, each with the finding it pins and its owning package. Expected digests
come from an independent reference implementation of fb-loop-canon-1 and semantic-digest.v1 (Python, after Fonebrew
`scripts/canon_reference.py`), never from the engine under test.

Licence: the upstream fixtures are `LICENSE-PENDING` (Fonebrew `docs/non_ratified/LICENSE_PENDING.md`); owner
decision D5 must settle them before this corpus is redistributed (for example vendored into a public consumer).
