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
| `kind` | One of the 19 kinds below; it must equal the directory name. |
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
| `canonicalize` | `{value}` (a parsed value) or `{json}` (source text, read with the strict fb-loop-canon-1 reader) | `{canonical, digest}` (fb-loop-canon-1, `sha256:<hex>`) or `{error:{code, path}}` (`path` is a JSON Pointer) | populated |
| `semanticDigest` | `{definition}` | `{digest, version, canonicalizationVersion}` or `{error:{code, path}}` | populated |
| `packageContentDigest` | `{files:[{path, text}]}` | `{algorithm, digestHex, byteLength, fileList:[[path, byteLength, sha256hex]]}` (floop-container-format.v1, semantic files only) or `{error:{code, path}}` | populated (WP-02; the tuple form awaits ratification) |
| `validate` | `{definition}` | `{valid, findings:[{code, severity, objectId}]}`, deduplicated and sorted by code, severity and objectId (UTF-16 order); compare with `$setEquals` or as that sorted list. Schema-layer failures carry code `SCHEMA`, objectId null (provisional: the rule registry has no schema code; owner decision D4) | populated |
| `packageScan` | `{package:{manifest, files}}` or `{definition}`; or (WP-05) `{mode: package \| definition, document \| text, limits?}` | first form: `{findings:[{code, severity, nonDismissible}]}`, deduplicated; WP-05 form: `{ok, findings:[{code, severity, path, nonDismissible, class}]}` in scanner order | populated |
| `condition` | `{expression, output, params?, round?, usage?, language?, fields?}`: `language` is the definition's conditionLanguage (absent: fb-cond-1); `fields` the source node's known output fields (turns on the unknown-root check) | `{value}` (plus `warnings` when `fields` is given) or `{rejected:true}` (refused by the static check or by evaluation). Grammar fb-cond-1: `web/loop-engine/conditions.js`. The `-ci` forms compare per UTF-16 unit by Unicode simple case folding (U+0130 and U+0131 match only themselves) on every surface (w2fix-b). `output: null` stays null in every harness (only an absent key defaults) | populated |
| `gateway` | `{gateway, outgoing:[EdgeDefinition], output, params?, round?, usage?, language?}` | `{edgeId, targetNodeId, via, reason}`, `{noRoute:true}` or `{evaluationError:true}`; `via` is `single`, `condition` or `default` and is a contract; `reason` wording is not, so vectors match it only with `$contains` | populated |
| `params` | `{op: placeholdersIn \| scan \| missing \| substitute, text?, definition?, objective?, params?}` | `{result}` | populated |
| `budget`, `scenario`, `replay` | a scripted run (below) | run observation (below) | populated |
| `budget` with `input.op` (WP-13) | `toMinor {amount, currency, rounding?}`, `limits {definition, budget?}`, `stopReason {reason}`, `price {isCloud, usage, tokenizerId, book}` (Kotlin `StepPricing.price`), `resolveCost {usage, category, declaredTier?, book?, currency}`; a `book` is `{entries: {model: {centsPer1kInput, centsPer1kOutput}}, fallback?, currency?}` | `{amountMinor}` or `{error: true}`; `effectiveLimits(...)`; `{stop}`; `{state, minor?, reason?, source?}`; `{tier, cost}` | populated (WP-13) |
| `ledger` (WP-13) | `{result, pricingBook?, tokenizerIds?}` (a GraphRunResult-shaped object), `{op: readTag, metadata, tag}`, `{op: treeTags, result}`, or a scripted run | `{rows: [{nodeId, model, provider, tier, inputTokens, outputTokens, estCostMinor, measuredCostMinor, costSource, status, attempt}], measuredTotalMinor}`; `{value}`; `{keys}`; or the run observation with `ledger` rows | populated (WP-13) |
| `scenario` with `input.format: "loop-scenario/1"` | the WP-04 format (`web/loop-engine/test/conformance/scenario-v1.js` documents it) | its own expected keys (`runState`, `category`, `detailIncludes`, `maxElapsedMs`, `eventMetadata`, `sameIdempotencyKey`, `ledgerHas`, ...); every driver run must also give a schema-valid LoopRun with a legal §9 event sequence | populated (WP-04) |
| `editScript` | `{definition, kinds?, ops}` | its own expected keys (`digestEqualsInput`, `inputSemanticDigest`, `valid`, `errorCodes`, `refused`, `equals`, `findings`, `historyUndoToInput`), described in `web/loop-engine/test/conformance/edit-script.js` | populated (WP-06) |
| `compat` | `{definition, profile, manifest?, options?: {now?, packageDigest?, files?}}`; `profile` is an app profile (`profileFromServers` input: `app`, `engineVersion` (absent = `ENGINE_VERSION`), `categories`, `slots`, `capabilities`, `models`, `servers?`, `authoritative?`, `distributionFlavor?`, `deviceOsProfile?`, `policy?`); `manifest` is a package manifest (its `compatibilityDeclaration.engineVersionRange`, or a top-level `engineVersionRange`, in the fb-engine-range-1 grammar: whitespace-separated comparators `>=`, `>`, `<=`, `<`, `=` or none, each directly followed by MAJOR.MINOR.PATCH) | `{outcome, runnable, perNode, axes:{AXIS: outcome}, axisRemediation:{AXIS: §11 type or null}, evaluated:{AXIS: bool}, codes:[numbered code], findings:[{code, registryCode, axis, severity, node, remediationType}], report:{schemaValid, schemaErrorPaths, phoneAuthoritative, preview, overallOutcome, packageDigestBasis, profileDefaults, cacheKey:{engineVersion, deviceOsProfile, distributionFlavor}, loopId, semanticVersion}}` or `{error:{name, message}}`. The ten axes are LOOP_COMPATIBILITY_CONTRACT §2's; `schemaValid` means the report validates against loop-compatibility-report.schema.json (a non-phone preview never does). Codes per owner decision D4: `code` is the ratified LOOP-COMPAT-* name, `registryCode` its number (`contracts/loops/loop-validation-rules.v1.1-compat.proposed.json`) | populated (WP-07) |
| `roundtrip` | `{op, ...}`; op `library` (WP-11): `{builtins?, profile?, principal?, steps:[{do: import \| edit \| fork \| trigger \| retire \| entry \| checkRun \| exportImport, ...}]}`, a script against a fresh in-memory library (`web/loop-engine/test/conformance/kinds/roundtrip.js` documents each step); ops `package`, `decode`, `bpmn`, `bpmnRead`, `bpmngraph`, `importAny` (WP-12) are documented in `web/loop-engine/test/conformance/roundtrip-codec.js` | library: `{steps:[observation per step]}`; codec ops: as documented there | populated (WP-11, WP-12) |
| `experiment` (WP-15, owner decision D8) | by `input.op`: `run` (default) `{experiment, loops?}`, a `runExperiment` spec whose arms carry scripted `executors`, `tiers` and `prices`; `schedule {armIds, trials, seed}`; `interval {wilson: [k, n]} \| {mean: [...]} \| {percentile: [xs, p]}`; `compare {arms: [{armId, passed, n, scores?, costs?, unknownCost?}]}`; `whatIf` (a scripted run plus `whatIf: {budget, hardCap?}`); `whatIfLive` (wave-2 fix 4: `{definition, children?, script, pricing?, tiers?, options?, budgets, observeAnswers?}`, executors scripted on a virtual clock; fix 5: a script entry may also carry `sync`, `abort: 'honour'` with `partial` (the fraction of what it had still to report, reported when aborted) and `late`, and `variant` other than `runon` asks the what-if under its default `upperBound` model, else under `runOn`); `whatIfRecorded` (wave-2 fix 5: `{definition, recording, budgets, stoppedCalls?}`, a recording made elsewhere, on the real clock, replayed and asked about); `validateRecord {record}` | `run`: `{status, preflight, spend, withinCap, arms: {armId: {status, stopCategory, runStates, categories, counted, stoppedByPool, notStarted, n, passRate, score, cost}}, schedule: [[armId, trial, started]], ranking, winner, clear, basis, reason, stoppedBecause, schemaErrors, runsValid, realStates}`; `schedule`: `{schedule: [[armId, trial]]}`; intervals `{value, low, high, n}`; `compare`: `{ranking, winner, clear, basis, reason}`; `whatIf`: `{run, whatIf}` (`replayWhatIf`); `whatIfLive`: `{replayExact, answers: [{budget, agree, refused, beyond, whatIf?, live?}]}`; `whatIfRecorded`: `{replay (the replayed run's fingerprint, or {error}), answers: [{budget, whatIf}]}`; `{valid, errors: [path]}` (`test/conformance/kinds/experiment.js` documents them) | populated (WP-15) |
| `progress` (WP-16) | `{op: decode, lines}`, `{op: roundtrip, events}`, `{op: map, mode?, emits: [{type, atMs?, data}]}` (engine emit names to RunProgress v1), or `{op: run, definition, options?, params?, executors}` (a scripted driver run, `test/conformance/scripted-driver.js`: attempts `{deltas?, usage?, return \| throw}`, no timers) | `{events}` (an event or null per line), `{identical, events}`, `{events}`, `{runState, types, events (without t), codecIdentity}` | populated |
| `summary` (WP-16) | `{op: check, summary, isPublished?}`, `{op: summarize, run: <scripted run>, isPublished?, producedAtUtc?}`, `{op: bucket, summary}`, `{op: aggregate, records, by}`, `{op: record, run, experimentId?, armId?}`, `{op: migrate, rows}`, `{op: exportCsv, records}`, `{op: percentile, values, q}` | `{problems: [code]}` (`schema`, `node-counts-exceed-total`, `published-claim-unconfirmed`); `{summary, problems}` or `{error: code}`; the bucketed share fields; `{rows}`; the RunRecord; `{records}`; `{csv}`; `{value}` | populated |
| `loopConfig` | defined by the package that adds the first vectors | | empty |

### Scripted runs (`scenario`, `budget`, `replay`)

The run goes through the public run-driver API only, unless `surface` says otherwise. Input:

| Field | Meaning |
|---|---|
| `surface` | `"driver"` (default: `LoopRunDriver.start`, preflight included) or `"runner"` (`GraphRunner.run`, no preflight: for runner-level liveness vectors whose definition the driver rejects statically, such as the r3 passthrough cycle). On `"runner"` only `atMs` cancel / abortSignal actions apply, and `runState` is the §9 state the runner's stop maps to in the driver (`budget`/`cap` STOPPED_BUDGET, `cancelled` CANCELLED, `policy` STOPPED_POLICY, `failure` its state, `end` REACHED_END); the observation adds `stopKind`, `dimension`, `totalVisits`. |
| `definition` | LoopDefinition v2 |
| `objective` | default `"go"` |
| `options` | `params`, `budget`, `hardCap`; `resolveBinding` / `resolveAuthority` (`true`, `false` or `"never"`, a promise that never settles); `onStepThrows: true` (a host hook that throws); `tiers: {key: "cloud" \| "on-device"}` (WP-13: the host's tier binding, `tierOf`, keys resolved like executor keys; an on-device node costs zero); `pricingBook: {entries: {model: {centsPer1kInput, centsPer1kOutput}}, fallback?, currency?}` (the run's PricingBook) |
| `executors` | `{ key: [attempt, ...] }`, key resolved like any executor key (nodeId, capabilityId, slotId, category). Attempt n of a key uses entry n; the last repeats. An attempt is `{delayMs?, usage?, abortable?, return \| throw:{message, name?} \| hang:true}`. `usage` is passed to `ctx.reportUsage` when the attempt settles (`tokensIn`, `tokensOut`, `tier`, `provider`, `model`, `measured`, `cost` as Money `{amountMinor, currency}` or a legacy number of major units, `toolCalls`, `hosts`). `abortable: true` ends the attempt with an AbortError when the attempt's signal aborts; otherwise it ignores the signal. |
| `actions` | `{atMs, do}`, `{onState, do}` or `{onEvent, count?, do}`, where `do` is `cancel`, `suspend`, `resume` or `abortSignal` (an AbortSignal handed to the run as `options.signal`) |
| `subloops` | `{ref: definition \| {definition, packageDigest} \| "SELF"}`, offered to the engine as `options.resolveSubloop(ref)` (WP-14: the engine runs a `BOUNDED_SUBLOOP` child itself; the object form carries the package digest a `REFERENCED_SUBLOOP` pin is checked against) |
| `replay` | `true`: replay the run's recording afterwards |
| `settleMs`, `drainMs`, `timeoutMs` | wait for the run (default 2000), then for stale attempts (default 150); hard limit for the whole vector (default 10000; the JS runner terminates the worker thread, so a run that never yields still reports) |

Observation: `settled`, `runState`, `category` (terminal reason), `sideEffectState`, `states` (event-log order),
`interventions` (kinds), `stoppedBecause`, `steps`, `totalCost`, `totalTokensIn`, `totalTokensOut`, `elapsedMs`,
`rejected` (only when the run promise rejected), `invocations`, `completed` and `maxConcurrent` per executor key,
`callsAfterCancel`, and for `replay` a `replay: {ok, runState, error}` object (WP-16, runtime-12: the replay of a
failed, stopped or cancelled run reaches the same state). WP-13 adds `detail` (the terminal
reason detail), `totalCostMinor`, `currency`, `costUnknown` (the first unknown-cost reason, or null), `usageCost`
(`LoopRun.usage.cost`: Money, or `{unknown, reason, atLeast}`), `ledgerMeasuredMinor` and `ledgerAgrees`; the wave-2 money fix adds `usageOvershoot` (`usage.overshoot`: `[{dimension, limit, used, by}]`),
`usageTokens` (the usage meter's tokens over every attempt) and `usageRounds`; the
`budget`, `scenario`, `replay` and `ledger` handlers fail any scripted vector whose runner total differs from the
ledger's measured sum, whatever its `expected`. A run terminated from outside reports
`{settled:false, terminated:true}`.

Money (owner decision D2, approved): a definition budget may be `budgets.cost.amountMinor`; with the money cap every v2
definition declares, a model step that reports neither a cost nor a tier stops the run as unmeasured (`budget/r2-*`).
Vectors about something other than money bind their scripted model executors on-device with `options.tiers`.

Rounding (orchestrator ruling under D2): money accumulates exactly in micro-minor units and every total and cap check
is the ceiling in minor units; a per-attempt amount is the ceiling of that attempt (`budget/w2fix-rounding-*`).

Durations in vectors are whole seconds, and money in definitions is whole units or `amountMinor` (bare fractional
numbers are a LOOP-PKG-003 error under fb-loop-canon-1; the `budget/d2-*` vectors read a legacy fraction through the
money API only).

### Roundtrip codec ops (`roundtrip`, WP-12)

`roundtrip` vectors name an `op`; an unknown op fails the vector. The codec ops (JS: `web/loop-engine/test/conformance/roundtrip-codec.js`):

| `op` | Input | Observation |
|---|---|---|
| `package` | `{definition, options?}` (`encodePackage` options: `readme`, `license`, `egressAllowlist`, `producer`, `createdAtUtc`, ...) | export, decode, export again: `{exported, inventory: [[path, classification]], decoded, format, signatureState, findings: [{code, class}], notes, semanticDigest, semanticDigestEqual, definitionJsonIdentical, packageContentDigestEqual, reexportIdentical, definitionEqualsCanonicalInput, valid}`, or `{exported: false, error: {code, findings}}` |
| `decode` | `{document}` or `{text}` | `decodePackage`: `{ok, format, signatureState, findings: [{code, class}] (ERRORs), notes, integrity, semanticDigest, loopId, errorCodes}` |
| `bpmn` | `{definition}` | v2 -> BPMN -> v2: `{written, format, notes, definitionsEqual, semanticDigestEqual, semanticDigest}` |
| `bpmnRead` | `{xml, routes?: [{nodeId, output}]}` | `fromBpmn`: `{format: v2 \| legacy, notes, loopId, startNodeId, terminalNodeIds, nodes: [{nodeId, category, config}], errorCodes, routes}` or `{error: {code}}`; each route is the target node the shared gateway policy picks for that output |
| `bpmngraph` | `{graph, options?, routes?}` | `mapBpmnGraph`: `{notes, suggestions, startNodeId, terminalNodeIds, nodes, gateways, errorCodes, semanticDigest, routes}` |
| `importAny` | `{text}` or `{document}`, `name?` | `{format, loops: ['loopId@version'], rejected: [{code}], notes, findings, signatureState}` |

`notes` are the sorted, distinct mapping-note classes (`legacy-*`, `bpmn-*`, `derived-bpmn-stale`); `errorCodes` the
sorted ERROR codes of `validateDefinition` on the result. Expected digests come from the corpus (`semanticDigest/fonebrew-valid-02`)
or from the independent Python reference, never from the engine under test. A route's expected value follows Kotlin
`ConditionGatewayPolicy` as written in `GraphRunner.kt` at `a7e64b1`, except where a note says v2 differs on purpose.

## Adding vectors and kinds

- Put vectors in your own file under `<kind>/` (the only shared edit is flipping one `status` field).
- A new kind needs an entry in `vector.schema.json` (`$defs.kind`) and a handler on each surface. JS:
  `web/loop-engine/test/conformance/kinds/<kind>.js` exporting `run(input) -> observation` (plus `isolate = true` to
  run in a worker thread with a hard timeout). The file name is the kind; the runner picks it up. A kind or input
  format with its own comparison rules also exports `match(expected, actual, input)` (`scenario` for
  `loop-scenario/1`, `editScript`); it replaces the generic matcher. JVM: `loop-engine/src/test/kotlin/.../conformance/JvmKinds.kt`.
- Document the kind's input and observation in the table above.

## Provenance

Imported from `mbaliga/android-ide-core` at `a7e64b1` (see `contracts/loops/UPSTREAM.md`):

- `canonicalize/wp02-fonebrew-0[1-6]-*.json`: the six fb-loop-canon-1 golden vectors
  (`schemas/loops/fixtures/canonicalization/`), with the upstream input text verbatim (one copy; the integration of
  wave 1 dropped the duplicate parsed-value copy).
- `validate/fonebrew-fixtures.json`, `semanticDigest/fonebrew-fixtures.json`: every `fixtures/loops/loop-definition.v2`
  valid, invalid and adversarial file, with the codes their `.expected.txt` files name. `valid/01` (cost 0.05) is
  pinned once for `validate`, as `validate/wp02-fixture-valid-01.json` (the fixture's own claim, xfail until owner
  decision D2), and `valid/02` once for `semanticDigest`.
- `packageScan/fixtures.json`: `fixtures/loops/loop-package-manifest/adversarial/*`.
- `condition/kotlin-closed-set.json`: every row of `ConditionEvaluatorTest` (the table, the input cap, the
  no-backtracking cases and the unparseable list, except `approved && x` and `x > 3`, whose legality is owner
  decision D1).
- `params/kotlin-loop-params.json`: `LoopParamsTest`.
- `roundtrip/wp12-decode.json`, `roundtrip/wp12-import-any.json`, `roundtrip/wp12-bpmn-read.json`: Fonebrew's bundled
  template `core-engine/src/main/assets/loops/localization-draft.floop.json` (verbatim; its manifest declares Apache-2.0,
  owner decision D5) and the manifest fixtures `fixtures/loops/loop-package-manifest/{valid/minimal-unsigned-valid,
  invalid/egress-capability-missing-allowlist,invalid/missing-package-content-digest}.json`. The Kotlin BpmnArchive XML in
  `wp12-bpmn-read-fonebrew-bpmnarchive-refine` is written out by hand from `BpmnArchive.write` and `LoopConfigBpmn.toGraph`.

From the loop review (December 2026): the runtime repros r1-r4 and R1-R19 as `budget`, `scenario`, `replay`,
`validate`, `condition` and `gateway` vectors, each with the finding it pins and its owning package. Expected digests
come from an independent reference implementation of fb-loop-canon-1 and semantic-digest.v1 (Python, after Fonebrew
`scripts/canon_reference.py`), never from the engine under test.

Licence (owner decision D5, approved 2026-12-09): the Fonebrew loop schemas and fixtures this corpus copies are
Apache-2.0 (upstream still marks them `LICENSE-PENDING`; `contracts/loops/UPSTREAM.md`). Forge's six built-in loops are
PolyForm-NC in Alloy and are **not** in this corpus: the vectors that copied them (`semanticDigest/wp02-forge-*`,
`packageScan/wp05-forge-*`, `validate/wp02-forge-quick-pass-clean`, `validate/wp02-fraction-in-presentation`,
`validate/wp02-fractional-default`) were removed in corpus 2.0.0. Their digests are pinned in
`web/loop-engine/test/forge-builtins.test.js`, which reads them from an Alloy checkout when `ALLOY_FORGE_LOOPS` points at
`forge/loops` (it skips otherwise) and fails if a Forge built-in is copied into the corpus again; the LOOP-PKG-003 cases
are kept on a repo-authored definition in `validate/d5-numbers.json`. Everything else here is repo-authored or Apache-2.0.
