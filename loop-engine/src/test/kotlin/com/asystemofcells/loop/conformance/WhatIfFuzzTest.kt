package com.asystemofcells.loop.conformance

import com.asystemofcells.loop.conformance.kinds.WhatIfLive
import com.asystemofcells.loop.engine.Js
import com.asystemofcells.loop.engine.Progress
import com.asystemofcells.loop.engine.Replay
import com.asystemofcells.loop.engine.TimelineReplay
import com.asystemofcells.loop.json.MiniJson
import org.junit.Assert.fail
import org.junit.Assume.assumeTrue
import org.junit.Test
import java.io.File
import java.util.concurrent.TimeUnit

/**
 * The JVM counterpart of web/loop-engine/test/differential/whatif-fuzz.mjs (wave-2 fix 4). The JS generator writes
 * seeded cases (random definitions with forks, retries, timeouts, subloops, tool nodes and a refine loop; scripted
 * executors on a virtual clock; a list of budgets in all five dimensions) with what JS observed. For every case this
 * test runs the JVM engine itself:
 *  - the recording of the loose live run must replay exactly (replayRun);
 *  - under every budget, an answered replayWhatIf must equal the live JVM run under that budget (answer and run), a
 *    beyondRecording answer must not contradict it, and a refusal is counted;
 *  - and the JVM must observe what JS observed: the live runs, the replays and the what-if answers.
 * Needs node (LOOP_NODE); without it the test is skipped (LOOP_DIFF_REQUIRED=1 makes that a failure). Seeds and size:
 * -Dloop.whatif.seeds=11,12 (env LOOP_WHATIF_SEEDS), -Dloop.whatif.n=40 (env LOOP_WHATIF_N): cases per seed.
 */
class WhatIfFuzzTest {
    private fun opt(prop: String, env: String, d: String) = System.getProperty(prop) ?: System.getenv(env) ?: d

    private fun nodeBinary(): String? {
        val bin = System.getenv("LOOP_NODE") ?: "node"
        return try {
            val p = ProcessBuilder(bin, "--version").redirectErrorStream(true).start()
            if (p.waitFor(20, TimeUnit.SECONDS) && p.exitValue() == 0) bin else null
        } catch (_: Exception) { null }
    }

    /** Sorted keys, null members dropped, numbers as doubles. */
    private fun norm(v: Any?): Any? = when (v) {
        is Map<*, *> -> sortedMapOf<String, Any?>().apply { for ((k, x) in v) if (x != null) put(k as String, norm(x)) }
        is List<*> -> v.map(::norm)
        is Number -> v.toDouble()
        else -> v
    }
    private fun same(a: Any?, b: Any?) = Progress.stableJson(norm(a)) == Progress.stableJson(norm(b))
    private fun firstDiff(a: Any?, b: Any?, path: String = ""): String? {
        if (a is Map<*, *> && b is Map<*, *>) {
            for (k in (a.keys + b.keys).map { it as String }.toSortedSet()) firstDiff(a[k], b[k], "$path/$k")?.let { return it }
            return null
        }
        if (a is List<*> && b is List<*>) {
            if (a.size != b.size) return "$path: ${a.size} vs ${b.size} items"
            for (i in a.indices) firstDiff(a[i], b[i], "$path/$i")?.let { return it }
            return null
        }
        return if (a == b) null else "$path: ${Js.stringify(a).take(200)} vs ${Js.stringify(b).take(200)}"
    }

    @Test
    fun whatIfEqualsTheLiveRunAndJsAndJvmAgree() {
        val root = File(System.getProperty("loop.repo.root") ?: error("loop.repo.root is not set"))
        val gen = File(root, "web/loop-engine/test/differential/whatif-fuzz.mjs")
        val node = nodeBinary()
        if (System.getenv("LOOP_DIFF_REQUIRED") == "1" && (node == null || !gen.isFile)) fail("LOOP_DIFF_REQUIRED is set but node or ${gen.path} is not available")
        assumeTrue("node is not available: the JS side of the what-if fuzzer cannot run (set LOOP_NODE)", node != null && gen.isFile)
        val seeds = opt("loop.whatif.seeds", "LOOP_WHATIF_SEEDS", "11,12").split(',').map { it.trim().toLong() }
        val n = opt("loop.whatif.n", "LOOP_WHATIF_N", "25")
        val problems = ArrayList<String>()
        val t = linkedMapOf("cases" to 0, "budgets" to 0, "compared" to 0, "refused" to 0, "beyond" to 0, "tieSkipped" to 0, "jsProblems" to 0)
        for (seed in seeds) {
            val out = File.createTempFile("loop-whatif-$seed-", ".json").apply { deleteOnExit() }
            val p = ProcessBuilder(node, gen.path, "--seed", seed.toString(), "--n", n, "--json").directory(File(root, "web/loop-engine"))
                .redirectOutput(out).redirectError(ProcessBuilder.Redirect.INHERIT).start()
            if (!p.waitFor(1800, TimeUnit.SECONDS)) { p.destroyForcibly(); fail("the JS fuzzer did not finish (seed $seed)") }
            if (p.exitValue() != 0) fail("the JS fuzzer failed (seed $seed, exit ${p.exitValue()})")
            val doc = MiniJson.parse(out.readText()) as Map<*, *>
            for (c0 in doc["cases"] as List<*>) {
                val cs = c0 as Map<*, *>
                val id = cs["id"]
                t["cases"] = t["cases"]!! + 1
                t["jsProblems"] = t["jsProblems"]!! + (cs["problems"] as List<*>).size
                for (jp in cs["problems"] as List<*>) problems.add("case $id (JS): $jp")
                val input = cs["input"] as Map<*, *>
                val js = cs["js"] as Map<*, *>
                val c = WhatIfLive.Case(input)
                val loose = WhatIfLive.liveRun(c, input["looseBudget"] as? Map<*, *>)
                val looseFp = WhatIfLive.fingerprint(loose.out)
                val recording = MiniJson.parse(Js.stringify(loose.out.recording)) as Map<*, *>
                val replayFp = WhatIfLive.replayFingerprint(c, recording)
                if (!same(replayFp, looseFp)) problems.add("case $id: JVM replayRun differs from the live run: ${firstDiff(norm(looseFp), norm(replayFp))}")
                val anyTies = { k: Int -> k > 0 }
                if (!same(looseFp, js["loose"])) { if (anyTies(loose.ties)) t["tieSkipped"] = t["tieSkipped"]!! + 1 else problems.add("case $id: the loose live run differs JS vs JVM: ${firstDiff(norm(js["loose"]), norm(looseFp))}") }
                val jsW = js["whatIfs"] as List<*>
                for ((i, b0) in (input["budgets"] as List<*>).withIndex()) {
                    val budget = b0 as Map<*, *>
                    t["budgets"] = t["budgets"]!! + 1
                    val live = WhatIfLive.liveRun(c, budget)
                    val liveAnswer = MiniJson.parse(Js.stringify(Replay.whatIfAnswer(recording, live.out)))
                    val liveFp = WhatIfLive.fingerprint(live.out)
                    val wi = WhatIfLive.whatIf(c, recording, budget)
                    val tag = "case $id budget ${Js.stringify(budget)}"
                    when {
                        wi.error is TimelineReplay.WhatIfUnanswerableError -> t["refused"] = t["refused"]!! + 1
                        wi.error != null -> problems.add("$tag: JVM what-if threw ${wi.error::class.simpleName}: ${wi.error.message}")
                        (wi.answer as Map<*, *>)["beyondRecording"] == true -> {
                            t["beyond"] = t["beyond"]!! + 1
                            val at = ((wi.answer["beyondAt"] as Map<*, *>)["atMs"] as Number).toLong()
                            val lr = live.out.result
                            if (lr == null || lr.elapsedMs < at) problems.add("$tag: JVM what-if says the run is still going at $at ms, the live run ended at ${lr?.elapsedMs} ms")
                        }
                        else -> {
                            t["compared"] = t["compared"]!! + 1
                            if (!same(wi.answer, liveAnswer)) problems.add("$tag: JVM answer differs from the JVM live run: ${firstDiff(norm(liveAnswer), norm(wi.answer))}")
                            else if (!same(wi.fingerprint, liveFp)) problems.add("$tag: the JVM what-if run differs from the JVM live run: ${firstDiff(norm(liveFp), norm(wi.fingerprint))}")
                        }
                    }
                    // JS and JVM agree
                    val jo = jsW.getOrNull(i) as? Map<*, *> ?: continue
                    val jsWhatIf = jo["whatIf"] as? Map<*, *>
                    val jvmWhatIf: Any? = if (wi.error != null) linkedMapOf("error" to (if (wi.error is TimelineReplay.WhatIfUnanswerableError) "WhatIfUnanswerableError" else "ReplayDivergenceError"), "code" to (wi.error as? TimelineReplay.WhatIfUnanswerableError)?.code) else wi.answer
                    val jsCmp: Any? = if (jsWhatIf?.containsKey("error") == true) linkedMapOf("error" to jsWhatIf["error"], "code" to jsWhatIf["code"]) else jsWhatIf
                    val ok = same(jo["live"], liveAnswer) && same(jo["liveFp"], liveFp) && same(jsCmp, jvmWhatIf)
                    if (!ok) {
                        if (live.ties > 0 || loose.ties > 0) {
                            t["tieSkipped"] = t["tieSkipped"]!! + 1
                            if (System.getenv("LOOP_WHATIF_VERBOSE") == "1") println("tie-skipped $tag: ${firstDiff(norm(jo["live"]), norm(liveAnswer)) ?: firstDiff(norm(jo["liveFp"]), norm(liveFp)) ?: firstDiff(norm(jsCmp), norm(jvmWhatIf))}")
                        }
                        else problems.add("$tag: JS and JVM differ: ${firstDiff(norm(jo["live"]), norm(liveAnswer)) ?: firstDiff(norm(jo["liveFp"]), norm(liveFp)) ?: firstDiff(norm(jsCmp), norm(jvmWhatIf))}")
                    }
                }
            }
        }
        println("loop what-if fuzz (JVM): $t (seeds $seeds, n=$n)")
        if (problems.isNotEmpty()) fail("${problems.size} problems over ${t["cases"]} cases:\n" + problems.take(30).joinToString("\n"))
    }
}
