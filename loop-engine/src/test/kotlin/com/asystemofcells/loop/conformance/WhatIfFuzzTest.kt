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
 *
 * Wave-2 fix 5 variants (env LOOP_WHATIF_VARIANTS, default runon,honour,sync,real): honour and sync (abort-honouring
 * executors with partial usage, attempts that settle inside the executor call) run on the JVM's own virtual clock as
 * above; an answer that charged a stopped call as an upper bound must be fail-safe against the live run instead of equal.
 * real: the JS live runs ran on the real clock, so the JVM takes the JS recording: its replayRun must reproduce the JS
 * live run (everything but the times) and its what-if answers must equal the JS what-if answers exactly (both surfaces
 * simulate the same recording), which equal or are fail-safe against the JS live runs (checked on the JS side).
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

    /** whatif-fuzz.mjs failOpen: why [wi] is not fail-safe against [live] (null when it is). */
    private fun failOpen(live: Map<*, *>, wi: Map<*, *>, usage: Map<String, Any?>?): String? {
        val ls = live["spendAtStop"] as Map<*, *>; val ws = wi["spendAtStop"] as Map<*, *>
        fun d(x: Any?) = (x as? Number)?.toDouble() ?: 0.0
        if (live["wouldStop"] == true && wi["wouldStop"] != true) return "the live run stops (${live["reason"]}), the what-if does not"
        if (ws["costKnown"] != false && d(ws["costMinor"]) < d(ls["costMinor"])) return "cost ${ws["costMinor"]} < live ${ls["costMinor"]}"
        if (ls["costKnown"] == false && ws["costKnown"] == true) return "a known cost where the live cost is unknown"
        if (usage?.get("tokensUnknown") == null && d(ws["tokensIn"]) + d(ws["tokensOut"]) < d(ls["tokensIn"]) + d(ls["tokensOut"])) return "tokens below the live run's"
        if (usage?.get("toolCallsUnknown") == null && d(ws["toolCalls"]) < d(ls["toolCalls"])) return "tool calls below the live run's"
        return null
    }

    /** A real-clock case: the JS recording replays on the JVM to the JS live run, and the JVM what-if equals the JS one. */
    private fun realCase(id: Any?, c: WhatIfLive.Case, input: Map<*, *>, js: Map<*, *>, t: MutableMap<String, Int>, problems: MutableList<String>) {
        t["realCases"] = t["realCases"]!! + 1
        val recording = js["recording"] as? Map<*, *> ?: run { problems.add("case $id (real): JS exported no recording"); return }
        fun timeless(fp: Any?): Any? {
            val m = (norm(fp) as? Map<*, *>)?.toMutableMap() ?: return norm(fp)
            m.remove("elapsedMs")
            (m["steps"] as? List<*>)?.let { s -> m["steps"] = s.map { (it as List<*>).filterIndexed { i, _ -> i != 9 } } }
            (m["attempts"] as? List<*>)?.let { s -> m["attempts"] = s.map { (it as List<*>).filterIndexed { i, _ -> i != 4 && i != 5 } } }
            return m
        }
        val replayFp = WhatIfLive.replayFingerprint(c, recording)
        // (the JS live fingerprint of a real-clock case is already without its times)
        if (!same(timeless(replayFp), js["loose"])) problems.add("case $id (real): the JVM replay of the JS recording differs from the JS live run: ${firstDiff(norm(js["loose"]), timeless(replayFp))}")
        val jsW = js["whatIfs"] as List<*>
        for ((i, b0) in (input["budgets"] as List<*>).withIndex()) {
            val budget = b0 as Map<*, *>
            t["realWhatIfs"] = t["realWhatIfs"]!! + 1
            val wi = WhatIfLive.whatIf(c, recording, budget)
            val jo = jsW.getOrNull(i) as? Map<*, *> ?: continue
            val jsWhatIf = jo["whatIf"] as? Map<*, *>
            val jvm: Any? = if (wi.error != null) linkedMapOf("error" to (if (wi.error is TimelineReplay.WhatIfUnanswerableError) "WhatIfUnanswerableError" else "ReplayDivergenceError"), "code" to (wi.error as? TimelineReplay.WhatIfUnanswerableError)?.code)
                else (norm(wi.answer) as Map<*, *>).toMutableMap().also { m -> (m["spendAtStop"] as? Map<*, *>)?.let { s -> m["spendAtStop"] = s.toMutableMap().apply { remove("elapsedMs") } } }
            val jsCmp: Any? = if (jsWhatIf?.containsKey("error") == true) linkedMapOf("error" to jsWhatIf["error"], "code" to jsWhatIf["code"]) else jsWhatIf
            if (!same(jsCmp, jvm)) problems.add("case $id (real) budget ${Js.stringify(budget)}: the JVM what-if differs from the JS what-if on the same recording: ${firstDiff(norm(jsCmp), norm(jvm))}")
        }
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
        val variants = opt("loop.whatif.variants", "LOOP_WHATIF_VARIANTS", "runon,honour,sync,real")
        val problems = ArrayList<String>()
        val t = linkedMapOf("cases" to 0, "budgets" to 0, "compared" to 0, "refused" to 0, "beyond" to 0, "assumed" to 0, "tieSkipped" to 0, "jsProblems" to 0, "realCases" to 0, "realWhatIfs" to 0)
        val perVariant = LinkedHashMap<String, Int>()
        for (seed in seeds) {
            val out = File.createTempFile("loop-whatif-$seed-", ".json").apply { deleteOnExit() }
            val p = ProcessBuilder(node, gen.path, "--seed", seed.toString(), "--n", n, "--variant", variants, "--json").directory(File(root, "web/loop-engine"))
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
                val variant = (cs["variant"] as? String) ?: "runon"
                perVariant[variant] = (perVariant[variant] ?: 0) + 1
                val c = WhatIfLive.Case(input)
                if (variant == "real" || variant == "realtime") { realCase(id, c, input, js, t, problems); continue }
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
                            val a = wi.assumed
                            if (a != null && ((a.runOnCuts > 0 && variant != "runon") || a.orderAssumed > 0)) {
                                // an upper bound for a stopped call: fail-safe against the live run, not equal
                                t["assumed"] = t["assumed"]!! + 1
                                failOpen(liveAnswer as Map<*, *>, wi.answer as Map<*, *>, wi.out?.result?.usage)?.let { problems.add("$tag: a JVM what-if that assumed a stopped call ran on is not fail-safe: $it") }
                            }
                            else if (!same(wi.answer, liveAnswer)) problems.add("$tag: JVM answer differs from the JVM live run: ${firstDiff(norm(liveAnswer), norm(wi.answer))}")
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
        println("loop what-if fuzz (JVM): $t (seeds $seeds, n=$n, cases per variant $perVariant)")
        if (problems.isNotEmpty()) fail("${problems.size} problems over ${t["cases"]} cases:\n" + problems.take(30).joinToString("\n"))
    }
}
