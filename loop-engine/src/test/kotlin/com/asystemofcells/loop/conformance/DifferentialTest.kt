package com.asystemofcells.loop.conformance

import com.asystemofcells.loop.engine.Compat
import com.asystemofcells.loop.engine.Js
import com.asystemofcells.loop.engine.Progress
import com.asystemofcells.loop.json.MiniJson
import org.junit.Assert.fail
import org.junit.Assume.assumeTrue
import org.junit.Test
import java.io.File
import java.util.concurrent.TimeUnit

/**
 * Differential test, JS vs JVM, for every kind the WP-17 port added (roundtrip codec ops and the library op, compat,
 * progress, summary, experiment, replay). web/loop-engine/test/differential/gen.mjs generates randomized inputs from
 * a seed and records what the JS kind handler observes; this test runs each input through the JVM handler
 * ([JvmKinds]) and requires the same observation.
 *
 * Compared after a JSON round trip, with object keys in any order and a null member equal to an absent one; clock and
 * duration fields ([VOLATILE]) are left out (the two runs happen at different times). A handler that throws is
 * observed as { thrown: <JS error name> }.
 *
 * Needs `node` (Node.js 18+) on the PATH, or LOOP_NODE; without it the test is skipped, never passed (CI sets
 * LOOP_DIFF_REQUIRED=1, which makes a missing node a failure). Seeds and size:
 * -Dloop.diff.seeds=1,2,3 (env LOOP_DIFF_SEEDS) and -Dloop.diff.n=6 (env LOOP_DIFF_N): cases per generator per seed.
 */
class DifferentialTest {

    private val volatile = setOf(
        "elapsedMs", "durationMs", "durationSeconds", "latencyMs", "startedAtMs", "endedAtMs", "createdAtUtc", "endedAtUtc",
        "updatedAtUtc", "evaluatedAtUtc", "occurredAtUtc", "installedAtUtc", "t", "atMs", "durationBucket",
    )

    private fun opt(prop: String, env: String, d: String) = System.getProperty(prop) ?: System.getenv(env) ?: d

    private fun nodeBinary(): String? {
        val bin = System.getenv("LOOP_NODE") ?: "node"
        return try {
            val p = ProcessBuilder(bin, "--version").redirectErrorStream(true).start()
            if (p.waitFor(20, TimeUnit.SECONDS) && p.exitValue() == 0) bin else null
        } catch (_: Exception) { null }
    }

    /** Sorted keys, null members dropped, volatile members dropped, numbers as doubles. */
    private fun norm(v: Any?): Any? = when (v) {
        is Map<*, *> -> sortedMapOf<String, Any?>().apply { for ((k, x) in v) if (x != null && k as String !in volatile) put(k, norm(x)) }
        is List<*> -> v.map(::norm)
        is Number -> v.toDouble()
        else -> v
    }

    private fun jsName(e: Throwable): String = when (e) {
        is Compat.JsTypeError -> "TypeError"
        is com.asystemofcells.loop.engine.Gateway.ReplayDivergenceError -> "ReplayDivergenceError"
        else -> e::class.simpleName ?: "Error"
    }

    /** The first path where [a] and [b] differ, for the failure report. */
    private fun firstDiff(a: Any?, b: Any?, path: String = ""): String? {
        if (a is Map<*, *> && b is Map<*, *>) {
            for (k in (a.keys + b.keys).map { it as String }.toSortedSet()) firstDiff(a[k], b[k], "$path/$k")?.let { return it }
            return null
        }
        if (a is List<*> && b is List<*>) {
            if (a.size != b.size) return "$path: js ${a.size} items, jvm ${b.size}"
            for (i in a.indices) firstDiff(a[i], b[i], "$path/$i")?.let { return it }
            return null
        }
        return if (a == b) null else "$path: js ${Js.stringify(a).take(300)} | jvm ${Js.stringify(b).take(300)}"
    }

    @Test
    fun jsAndJvmAgreeOnRandomizedInputs() {
        val root = File(System.getProperty("loop.repo.root") ?: error("loop.repo.root is not set"))
        val gen = File(root, "web/loop-engine/test/differential/gen.mjs")
        val node = nodeBinary()
        if (System.getenv("LOOP_DIFF_REQUIRED") == "1" && (node == null || !gen.isFile)) fail("LOOP_DIFF_REQUIRED is set but node or ${gen.path} is not available")
        assumeTrue("node is not available: the JS side of the differential test cannot run (set LOOP_NODE)", node != null && gen.isFile)
        val seeds = opt("loop.diff.seeds", "LOOP_DIFF_SEEDS", "1,2,3").split(',').map { it.trim().toLong() }
        val n = opt("loop.diff.n", "LOOP_DIFF_N", "6")
        val problems = ArrayList<String>()
        var total = 0
        for (seed in seeds) {
            val out = File.createTempFile("loop-diff-$seed-", ".json").apply { deleteOnExit() }
            val p = ProcessBuilder(node, gen.path, "--seed", seed.toString(), "--n", n).directory(File(root, "web/loop-engine"))
                .redirectOutput(out).redirectError(ProcessBuilder.Redirect.INHERIT).start()
            if (!p.waitFor(600, TimeUnit.SECONDS)) { p.destroyForcibly(); fail("the JS generator did not finish (seed $seed)") }
            if (p.exitValue() != 0) fail("the JS generator failed (seed $seed, exit ${p.exitValue()})")
            val doc = MiniJson.parse(out.readText()) as Map<*, *>
            for (c0 in doc["cases"] as List<*>) {
                val c = c0 as Map<*, *>
                total++
                val handler = JvmKinds.handlers[c["kind"]] ?: run { problems.add("${c["id"]} (seed $seed): no JVM handler for kind ${c["kind"]}"); null } ?: continue
                val jvm: Any? = try { MiniJson.parse(Js.stringify(handler(c["input"]))) } catch (e: Throwable) { mapOf("thrown" to jsName(e)) }
                val js = c["js"].let { if (it is Map<*, *> && it.containsKey("thrown")) mapOf("thrown" to it["thrown"]) else it }
                val a = norm(js); val b = norm(jvm)
                if (Progress.stableJson(a) != Progress.stableJson(b)) problems.add("${c["id"]} (seed $seed): ${firstDiff(a, b)}\n    input: ${Js.stringify(c["input"]).take(600)}")
            }
        }
        println("loop differential: $total cases, ${problems.size} divergences (seeds $seeds, n=$n)")
        if (problems.isNotEmpty()) fail("JS and JVM diverge on ${problems.size} of $total randomized cases:\n" + problems.take(25).joinToString("\n"))
    }
}
