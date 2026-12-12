# :loop-engine (JVM)

`com.asystemofcells:loop-engine` is the loop engine's JVM implementation. `web/loop-engine` (JavaScript) is the
reference implementation. LOOP_DUAL_SURFACE_ARCHITECTURE §10 says the two "need not share code, but they MUST share
the golden vectors", so both run the corpus in [`conformance/loops/`](../conformance/loops/). This module is
plain `kotlin("jvm")` with JDK 17. Its only runtime dependency is `kotlinx-coroutines-core`. JSON is read by the
in-module `MiniJson`.

Status: WP-10 built the scaffold; WP-17 ports the engine onto LoopDefinition v2 (owner decision D10: retarget
first, no BpmnGraph move). At 2.0.0 (corpus 3.0.0) the JVM passes 672 of 710 vectors. The other 38: the 37
`editScript` vectors (the designer, WP-20) and `packageScan/fonebrew-inventory-path-traversal` (fails on every surface,
WP-05). The Kotlin `LoopLibrary` follows `library.js` after wave-2 fix B (built-in ids are protected, reads return
copies, `install()` re-checks each candidate), so the 4 `roundtrip/w2fix-library-*` vectors pass on the JVM. The engine works on the JSON shapes the corpus uses
(`Map` / `List` values as `MiniJson` reads them), so the JVM and JS observations compare one to one.

| Package | Contents |
|---|---|
| `com.asystemofcells.loop.contracts` | Copies of Fonebrew's `contracts/kotlin` loop contracts (android-ide-core `a7e64b1`). This module holds the full `LoopDefinitionContracts.kt` and `LoopRuntimeContracts.kt`. `CommonRefs.kt` and `LoopRuntimeRefs.kt` hold only the declarations those two files use from the other contract files. The package is new; the declarations are verbatim. Fonebrew keeps its copy until it switches to typealiases. |
| `com.asystemofcells.loop.json` | `MiniJson`: a JSON reader and writer. Number literals are kept as written, so the text-level rules can be checked. |
| `com.asystemofcells.loop.canon` | `Canonical`: fb-loop-canon-1 (`canonicalize`, `issues`, `parseCanonicalJson`, `canonicalizeJson`). `Digest`: `semanticDigest` (fb-semantic-digest-1), `stripExcluded`, `sha256Hex` and `packageContentDigest` (floop-container-format.v1). Ports of `web/loop-engine/digest.js`. |
| `com.asystemofcells.loop.engine` | The WP-17 port, file for file: `Conditions` (fb-cond-1, D1), `Gateway` (policies, fork decisions, recording, replay), `Params`, `Budget` and `UsageMeter` (D2 money and limits), `Pricing`, `Validate` and `JsonSchema`, `PackageScan`, `Ledger` (projection and D3 tags), `Egress` (the TYPED_TOOL preflight, WP-17b), `GraphRunner`, `LoopRunDriver` and `States` (the §9 lifecycle), `Subloop`, `BpmnGraphMapper` (legacy read path), `Replay` and `TimelineReplay` (record/replay of every run outcome, runtime-12; since wave-2 fix 4 a timeline recording is re-executed on a `VirtualClock` (`LoopClock`), and the what-if is that simulation under the asked budget; since fix 5 recordings are version 3, with every event's sequence number, `TurnGate`), `Xml` and `Bpmn` (BPMN 2.0 XML read and write, no DTD), `Package` (`.floop.json` and legacy Fonebrew packages), `Library` (`importLoops`, `importAny`) and `LoopLibrary` / `Lineage` (createLibrary: fork-to-edit, the D6 lifecycle, installation records), `Compat` (compatibility per axis and the report), `Progress` (RunProgress v1 codec and mapper), `Runs` (run records, aggregations, CSV), `Summary` (LoopRunSummary and bucketing), `Experiment` (arms under one shared cap, D8). `Js` holds the JavaScript value semantics the reference relies on. |

## Tests

```
./gradlew :loop-engine:test
./gradlew :loop-engine:test -Ploop.conformance.dir=/path/to/another/conformance/loops   # try another corpus
```

`ConformanceTest` runs every vector in the corpus as its own test, using the README's rules for the `jvm`
surface:

- **`pass`:** the JVM must meet `expected`.
- **`xfail:<owner>`:** the vector must fail on the JVM. If it passes, the test fails with "unexpected pass".
- **Status absent:** `jvm` defaults to `xfail:WP-10` for `canonicalize` and `semanticDigest`, and to
  `xfail:WP-17` for every other kind.
- **Unknown kind:** fails, whatever the status.
- **Kind with no JVM handler yet:** fails as not yet implemented, which only an xfail status accepts.

Kinds with a JVM handler: every kind the corpus has except `editScript` (WP-20) and `loopConfig` (no vectors):
`canonicalize`, `semanticDigest`, `condition`, `gateway`, `params`, `budget` (pure operations and scripted runs),
`validate`, `packageContentDigest`, `packageScan`, `ledger`, `scenario` (both input formats), `replay`, `roundtrip`
(every op: `package`, `decode`, `bpmn`, `bpmnRead`, `bpmngraph`, `importAny`, `library`), `compat`, `progress`,
`summary` and `experiment`. The scripted harnesses mirror
`web/loop-engine/test/conformance/scenario-harness.js` and `scenario-v1.js` on the real clock.
`LOOP_CONFORMANCE_VERBOSE=1 ./gradlew :loop-engine:test` prints why each xfail vector still fails.
`CorpusRunnerTest` tests the runner's own matching rules. `DigestTest` checks the exclusion list against the
registry copy in this repository. `ContractsTest` pins the run-state table. `EgressTest` covers the egress planner.
`EngineVersionTest` ties `ENGINE_VERSION` to `web/loop-engine/version.js`.

`DifferentialTest` runs the JS reference and the JVM on the same randomized inputs for every kind WP-17 ported
(roundtrip codec and library ops, compat, progress, summary, experiment, replay) and requires the same observation.
`web/loop-engine/test/differential/gen.mjs` generates the inputs from a seed and records the JS observation; the test
needs `node` (skipped without it, a failure when `LOOP_DIFF_REQUIRED=1`, as CI sets). Clock and duration fields are
not compared, and a null member equals an absent one. More cases: `LOOP_DIFF_SEEDS=1,2,...,16 LOOP_DIFF_N=12`.

`WhatIfFuzzTest` (wave-2 fix 4) runs `web/loop-engine/test/differential/whatif-fuzz.mjs`: seeded random definitions
with forks, retries, timeouts, subloops and tool nodes, scripted executors on a virtual clock, a loose live run and its
recording, and many tighter budgets in all five dimensions. On the JVM every recording must replay exactly, every
answered `replayWhatIf` must equal the live JVM run under that budget, and every observation must equal the JS one.
More cases: `LOOP_WHATIF_SEEDS=11,12,13 LOOP_WHATIF_N=200` (`LOOP_WHATIF_VERBOSE=1` prints differences skipped for a
same-instant timer tie, of which there are none in the default seeds). Since wave-2 fix 5 it runs the fuzzer's variants
(`LOOP_WHATIF_VARIANTS`, default `runon,honour,sync,real`): honour and sync on the JVM's own virtual clock (an answer
that charged a stopped call as an upper bound must be fail-safe against the live run), and real by replaying the JS
real-clock recordings on the JVM, whose what-if answers must equal the JS ones.

Wave-2 fix 5 (`TurnGate` in `LoopClock.kt`, recording version 3): engine turns and a per-run event sequence, ported
from `clock.js`, so a recording replays its events in recorded order wherever they share a millisecond, on both
surfaces. The driver's and the runner's coroutines are children of the caller's job, and what is left of them when the
run ends is cancelled: a finished run leaves nothing on the caller's dispatcher (a live run could leave `runBlocking`
spinning in `EventLoopImplBase.shutdown`), and cancelling the caller's scope cancels the run. On the JVM an attempt the
run abandoned is cancelled when the run ends. `W2Fix5Test` runs the verifier's hang case with a hard timeout, and the
Gradle test task has a timeout (40 minutes, `LOOP_TEST_TIMEOUT_MIN`), so a hang fails the build rather than blocking it.

The engine reads its contract files from the jar: every `*.schema.json` and the registries are packed from
`web/loop-engine/schemas` at build time (one copy), with `contracts/loops/loop-experiment.schema.json` (D8), and `scan-patterns.json` is
`web/loop-engine/scan-patterns.js` exported by `web/loop-engine/tools/export-scan-patterns.mjs` (a JS test fails while
it is stale).

Upstream marked the copied contracts "COMPILATION STATUS: UNVERIFIED". This module is the first build that
compiles them. They compile unchanged.

## Known limits

- `BudgetCost.amount` in the copied contracts is a `Double`, as upstream. The engine (`Budget`) reads
  `budgets.cost.amountMinor` first and converts a legacy `amount` exactly (owner decision D2); under fb-loop-canon-1
  a fractional amount is still a LOOP-PKG-003 finding.
- `java.text.Normalizer` on JDK 17 implements Unicode 13; Node ships a newer ICU. NFC is stable for every
  character both versions assign, so the two can differ only on characters assigned after Unicode 13 that have
  decompositions.
- Not ported: `editScript` (the designer) is WP-20's. `LoopLibrary` has no run history (`record()`), registry
  client (D9) or licence mapping on export; `Experiment` takes no host `metrics` functions (only the dot-path score
  and the default pass rule the corpus uses) and no record store.
- Scheduling: experiments and fork/join run on coroutines in the caller's scope. Their observations match JS for the
  corpus and the differential inputs; interleavings that depend on timer order are not pinned by either.
- Executors are `suspend` functions. An executor that ignores its `AbortSignal` keeps running after a cancel or a
  timeout, exactly as a careless JS executor does; the engine never cancels a coroutine it did not start for itself.
