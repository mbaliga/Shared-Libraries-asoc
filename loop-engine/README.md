# :loop-engine (JVM)

`com.asystemofcells:loop-engine` is the loop engine's JVM implementation. `web/loop-engine` (JavaScript) is the
reference implementation. LOOP_DUAL_SURFACE_ARCHITECTURE §10 says the two "need not share code, but they MUST share
the golden vectors", so both run the corpus in [`conformance/loops/`](../conformance/loops/). This module is
plain `kotlin("jvm")` with JDK 17. Its only runtime dependency is `kotlinx-coroutines-core`. JSON is read by the
in-module `MiniJson`.

Status: WP-10 built the scaffold; WP-17 ports the engine onto LoopDefinition v2 (owner decision D10: retarget
first, no BpmnGraph move), one kind group at a time. The engine works on the JSON shapes the corpus uses
(`Map` / `List` values as `MiniJson` reads them), so the JVM and JS observations compare one to one.

| Package | Contents |
|---|---|
| `com.asystemofcells.loop.contracts` | Copies of Fonebrew's `contracts/kotlin` loop contracts (android-ide-core `a7e64b1`). This module holds the full `LoopDefinitionContracts.kt` and `LoopRuntimeContracts.kt`. `CommonRefs.kt` and `LoopRuntimeRefs.kt` hold only the declarations those two files use from the other contract files. The package is new; the declarations are verbatim. Fonebrew keeps its copy until it switches to typealiases. |
| `com.asystemofcells.loop.json` | `MiniJson`: a JSON reader and writer. Number literals are kept as written, so the text-level rules can be checked. |
| `com.asystemofcells.loop.canon` | `Canonical`: fb-loop-canon-1 (`canonicalize`, `issues`, `parseCanonicalJson`, `canonicalizeJson`). `Digest`: `semanticDigest` (fb-semantic-digest-1), `stripExcluded`, `sha256Hex` and `packageContentDigest` (floop-container-format.v1). Ports of `web/loop-engine/digest.js`. |
| `com.asystemofcells.loop.engine` | The WP-17 port, file for file: `Conditions` (fb-cond-1, D1), `Gateway` (policies, fork decisions, recording, replay), `Params`, `Budget` and `UsageMeter` (D2 money and limits), `Pricing`, `Validate` and `JsonSchema`, `PackageScan`, `Ledger` (projection and D3 tags), `Egress` (the TYPED_TOOL preflight, WP-17b), `GraphRunner`, `LoopRunDriver` and `States` (the §9 lifecycle), `Subloop`, `BpmnGraphMapper` (legacy read path). `Js` holds the JavaScript value semantics the reference relies on. |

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

Kinds with a JVM handler: `canonicalize`, `semanticDigest`, `condition`, `gateway`, `params`, `budget` (pure
operations and scripted runs), `validate`, `packageContentDigest`, `packageScan`, `ledger`, `scenario` (both input
formats), `replay`, and `roundtrip` for op `bpmngraph`. The scripted harnesses mirror
`web/loop-engine/test/conformance/scenario-harness.js` and `scenario-v1.js` on the real clock.
`LOOP_CONFORMANCE_VERBOSE=1 ./gradlew :loop-engine:test` prints why each xfail vector still fails.
`CorpusRunnerTest` tests the runner's own matching rules. `DigestTest` checks the exclusion list against the
registry copy in this repository. `ContractsTest` pins the run-state table. `EgressTest` covers the egress planner.

The engine reads its contract files from the jar: `loop-definition.v2.schema.json`, `loop-run.schema.json` and the
registries are packed from `web/loop-engine/schemas` at build time (one copy), and `scan-patterns.json` is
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
- Not ported yet (their vectors stay `xfail:WP-17`): the `roundtrip` ops `package`, `decode`, `bpmn`, `bpmnRead` and
  `importAny` (xml.js, bpmn.js, package.js, library.js importAny). `editScript` (the designer) is WP-20's. The kinds
  with no vectors in this corpus yet (`progress`, `summary`, `experiment`, `compat`, `loopConfig`) have no handler.
- Executors are `suspend` functions. An executor that ignores its `AbortSignal` keeps running after a cancel or a
  timeout, exactly as a careless JS executor does; the engine never cancels a coroutine it did not start for itself.
