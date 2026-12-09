# :loop-engine (JVM)

`com.asystemofcells:loop-engine` is the loop engine's JVM implementation. `web/loop-engine` (JavaScript) is the
reference implementation. LOOP_DUAL_SURFACE_ARCHITECTURE §10 says the two "need not share code, but they MUST share
the golden vectors", so both run the corpus in [`conformance/loops/`](../conformance/loops/). This module is
plain `kotlin("jvm")` with JDK 17. Its only runtime dependency is `kotlinx-coroutines-core`. JSON is read by the
in-module `MiniJson`.

Status: scaffold (work package WP-10 of the loop-engine completion plan). WP-17 ports the rest of the engine
onto LoopDefinition v2, one kind group at a time.

| Package | Contents |
|---|---|
| `com.asystemofcells.loop.contracts` | Copies of Fonebrew's `contracts/kotlin` loop contracts (android-ide-core `a7e64b1`). This module holds the full `LoopDefinitionContracts.kt` and `LoopRuntimeContracts.kt`. `CommonRefs.kt` and `LoopRuntimeRefs.kt` hold only the declarations those two files use from the other contract files. The package is new; the declarations are verbatim. Fonebrew keeps its copy until it switches to typealiases. |
| `com.asystemofcells.loop.json` | `MiniJson`: a JSON reader and writer. Number literals are kept as written, so the text-level rules can be checked. |
| `com.asystemofcells.loop.canon` | `Canonical`: fb-loop-canon-1 (`canonicalize`, `issues`, `parseCanonicalJson`, `canonicalizeJson`). `Digest`: `semanticDigest` (fb-semantic-digest-1), `stripExcluded` and `sha256Hex`. Both are ports of `web/loop-engine/digest.js`. |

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

The JVM implements two kinds: `canonicalize` (input `{value}` or `{json}`) and `semanticDigest`.
`CorpusRunnerTest` tests the runner's own matching rules. `DigestTest` checks the exclusion list against the
registry copy in this repository. `ContractsTest` pins the run-state table.

Upstream marked the copied contracts "COMPILATION STATUS: UNVERIFIED". This module is the first build that
compiles them. They compile unchanged.

## Known limits

- `BudgetCost.amount` is a `Double`, as upstream. Money representation is owner decision D2. Under
  fb-loop-canon-1, a fractional amount is a LOOP-PKG-003 error.
- `java.text.Normalizer` on JDK 17 implements Unicode 13; Node ships a newer ICU. NFC is stable for every
  character both versions assign, so the two can differ only on characters assigned after Unicode 13 that have
  decompositions.
- `packageContentDigest` is not ported yet. Its vectors carry `"jvm": "xfail:WP-17"`.
