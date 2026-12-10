package com.asystemofcells.loop.engine

import com.asystemofcells.loop.canon.Digest
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.awaitCancellation

/**
 * Deterministic replay of a recorded run: a port of web/loop-engine/replay.js and the replay half of run-driver.js
 * (makeReplayControl, replayExecutors, attemptReplayUsage). A recording carries every attempt with how it ended, the
 * WAITING_USER decisions, the structured stop and the run options (runtime-12), so failed, cancelled and wall-stopped
 * runs replay to the same terminal state: executor failures are re-raised, and a stop that did not come from an
 * executor (the wall clock, a cancel, an authorize refusal, a token-counter failure) is replayed where it happened.
 */
object Replay {

    private fun m(o: Any?, k: String): Any? = Js.member(o, k).let { if (it === Js.Undefined) null else it }

    /** How a replay ends where the recorded run ended (run-driver.js makeReplayControl). */
    class Control(recording: Map<*, *>, private val cancel: () -> Unit) {
        val attempts: List<Map<*, *>>? = (recording["attempts"] as? List<*>)?.map { it as Map<*, *> }
        val whatIf = recording["whatIf"] == true
        private val stop: Map<*, *> = if (whatIf) emptyMap<String, Any?>() else (recording["stop"] as? Map<*, *> ?: emptyMap<String, Any?>())
        private val wall = AbortSignal()
        private val kind: String? = if (stop["kind"] == "budget" && stop["dimension"] == "wall") "wall" else if (stop["kind"] == "cancelled") "cancel" else null
        private var fired = false
        private fun trigger() { if (fired || kind == null) return; fired = true; if (kind == "wall") wall.abort("wall") else cancel() }
        private val decisions: ArrayDeque<Map<*, *>> = ArrayDeque(GraphRunnerMaps.of(recording["decisions"]))
        private val lastDecision = decisions.lastOrNull()
        private val total = attempts?.size ?: 0
        private var consumed = 0
        private val used = BooleanArray(total)
        private fun allConsumed() = attempts != null && consumed >= total
        private val last = attempts?.lastOrNull()
        private val stopAtDecision = kind != null && last != null && lastDecision != null && (lastDecision["action"] == "stopped" || lastDecision["action"] == "cancelled") && lastDecision["nodeId"] == last["nodeId"]
        private val onDevice = LinkedHashMap<Any?, Boolean>().also { od ->
            for (a in attempts.orEmpty()) (a["usage"] as? Map<*, *>)?.let { u -> od[a["nodeId"]] = (od[a["nodeId"]] ?: true) && u["tier"] == "on-device" }
            for (s in GraphRunnerMaps.of(recording["steps"])) if (Js.truthy(s["tier"])) od[s["nodeId"]] = (od[s["nodeId"]] ?: true) && s["tier"] == "on-device"
        }
        val wallSignal: AbortSignal? = if (attempts != null && !whatIf) wall else null

        fun started() { if (attempts != null && total == 0) trigger() }

        /** The next recorded attempt of [nodeId] (per node, in recorded order), or null. */
        fun next(nodeId: Any?): Pair<Map<*, *>, Boolean>? {
            if (attempts == null) return null
            val i = attempts.indices.firstOrNull { !used[it] && attempts[it]["nodeId"] == nodeId } ?: return null
            used[i] = true; consumed++
            return attempts[i] to (consumed == total)
        }
        fun beforeThrow() { if (allConsumed() && !stopAtDecision) trigger() }
        fun cutOff() = trigger()
        fun onEmit(type: String, data: Map<String, Any?>) {
            if (type == "node:finished" && allConsumed() && last?.get("outcome") == "SUCCEEDED" && (data["step"] as? Map<*, *>)?.get("nodeId") == last["nodeId"]) trigger()
        }
        suspend fun onDecision(request: Map<String, Any?>): String {
            val d = decisions.removeFirstOrNull()
            if (d == null || d["nodeId"] != request["nodeId"]) return "fail"
            if (d["action"] == "stopped" || d["action"] == "cancelled") {
                if (whatIf) return "fail"
                trigger(); awaitCancellation()
            }
            return d["action"] as String
        }
        val tierOf: (Map<*, *>) -> String? = { node -> if (onDevice[node["nodeId"]] == true) "on-device" else null }
        val authorize: (suspend (Map<*, *>, Map<String, Any?>) -> Boolean)? = if (stop["kind"] == "policy" && Js.truthy(stop["nodeId"])) { node, _ ->
            if (!allConsumed() || node["nodeId"] != stop["nodeId"]) true
            else if (stop["hook"] == "authorize") {
                val prefix = "policy: authorize failed at '${stop["nodeId"]}': "
                val reason = (stop["reason"] as? String) ?: ""
                throw IllegalStateException(if (reason.startsWith(prefix)) reason.substring(prefix.length) else (stop["reason"] as? String ?: "authorize failed"))
            } else false
        } else null
        val tokenCounter: (suspend (Map<*, *>, Map<String, Any?>, Any?) -> Map<String, Any?>?)? = if (stop["hook"] == "tokenCounter") { node, _, _ ->
            if (allConsumed() && node["nodeId"] == stop["nodeId"]) throw IllegalStateException((stop["message"] as? String) ?: "token counter failed")
            null
        } else null
    }

    private fun diverged(node: Map<*, *>) = Gateway.ReplayDivergenceError("replay: no recorded output left for node '${node["nodeId"]}'")

    /** Executors that answer from a recording (run-driver.js replayExecutors). */
    fun executors(def: Map<*, *>, recording: Map<*, *>, ctl: Control?): Map<String, Executor> {
        val per = LinkedHashMap<Any?, ArrayDeque<Map<*, *>>>()
        for (s in GraphRunnerMaps.of(recording["steps"])) per.getOrPut(s["nodeId"]) { ArrayDeque() }.addLast(s)
        val ex = LinkedHashMap<String, Executor>()
        for (n in GraphRunnerMaps.of(def["nodes"])) {
            ex[Js.toStringValue(n["nodeId"])] = Executor { node, _, ctx ->
                if (ctl?.attempts != null) {
                    val (a, isLast) = ctl.next(node["nodeId"]) ?: throw diverged(node)
                    if (a["outcome"] == "SUCCEEDED") {
                        val s = per[node["nodeId"]]?.removeFirstOrNull()
                        if (s != null) { ctx.reportUsage(replayUsage(s)); return@Executor s["output"] }
                        if (!(isLast && ctl.tokenCounter != null)) throw diverged(node)
                        (a["usage"] as? Map<*, *>)?.let { ctx.reportUsage(attemptReplayUsage(it)) }
                        return@Executor ""
                    }
                    (a["usage"] as? Map<*, *>)?.let { ctx.reportUsage(attemptReplayUsage(it)) }
                    if (Js.truthy(a["endedBy"]) && ctl.whatIf) throw diverged(node)
                    if (Js.truthy(a["endedBy"])) {
                        ctl.cutOff()
                        ctx.signal.await()
                        if (a["settled"] == false) awaitCancellation()
                        throw AbortError("aborted")
                    }
                    ctl.beforeThrow()
                    throw ReplayedAttemptError(rebuildError(a["error"] as? Map<*, *>), a["outcome"] == "TIMED_OUT", a["settled"] != false)
                }
                val s = per[node["nodeId"]]?.removeFirstOrNull() ?: throw diverged(node)
                ctx.reportUsage(replayUsage(s))
                s["output"]
            }
        }
        return ex
    }

    /** A recorded rejected usage report (LOOP-USAGE-INVALID) is re-reported as rejected (mergeUsage passes it through). */
    private fun replayRejected(out: MutableMap<String, Any?>, r: Map<*, *>) {
        (r["usageInvalid"] as? String)?.takeIf { it.isNotEmpty() }?.let { out["usageInvalid"] = it }
        (r["toolCallsInvalid"] as? String)?.takeIf { it.isNotEmpty() }?.let { out["toolCallsInvalid"] = it }
    }

    /** The usage a recorded failed attempt re-reports on replay. */
    fun attemptReplayUsage(u: Map<*, *>): Map<String, Any?> {
        val out = LinkedHashMap<String, Any?>()
        u["tokensIn"]?.let { out["tokensIn"] = it }; u["tokensOut"]?.let { out["tokensOut"] = it }; u["toolCalls"]?.let { out["toolCalls"] = it }
        if (Js.truthy(u["tier"])) out["tier"] = u["tier"]
        replayRejected(out, u)
        val cs = u["costState"]
        if (cs == "priced" && Budget.safeInt(u["costMinor"]) != null && Js.truthy(u["currency"])) out["cost"] = linkedMapOf("amountMinor" to Budget.safeInt(u["costMinor"]), "currency" to u["currency"]).apply { Budget.safeInt(u["costMicro"])?.let { put("microMinor", it) } }
        else if (cs == "unknown" || cs == "not-measured") out["measured"] = false
        return out
    }

    /** The usage a recorded step re-reports on replay. */
    fun replayUsage(s: Map<*, *>): Map<String, Any?> {
        val u = LinkedHashMap<String, Any?>()
        s["tokensIn"]?.let { u["tokensIn"] = it }; s["tokensOut"]?.let { u["tokensOut"] = it }
        u["estimated"] = s["estimated"]
        if (Js.truthy(s["tier"])) u["tier"] = s["tier"]
        replayRejected(u, s)
        val cs = s["costState"]
        if (cs == "priced" && Budget.safeInt(s["costMinor"]) != null && Js.truthy(s["currency"])) u["cost"] = linkedMapOf("amountMinor" to Budget.safeInt(s["costMinor"]), "currency" to s["currency"]).apply { Budget.safeInt(s["costMicro"])?.let { put("microMinor", it) } }
        else if (cs == null && s["cost"] != null) u["cost"] = s["cost"]
        else if (cs == "unknown" || cs == "not-measured") u["measured"] = false
        return u
    }

    private fun numEq(a: Any?, b: Any?): Boolean = when {
        a == null || b == null -> a == null && b == null
        a is Number && b is Number -> a.toDouble() == b.toDouble()
        else -> a == b
    }
    private fun numStr(v: Any?): String = if (v == null) "null" else Js.toStringValue(v)
    private fun costClass(s: Map<*, *>): String? = when (val st = s["costState"]) { null -> null; "unknown", "not-measured" -> "unpriced"; else -> st as String }

    private fun usageDrift(i: Int, r: Map<*, *>, p: Map<*, *>): List<String> {
        val out = ArrayList<String>()
        for (k in listOf("tokensIn", "tokensOut")) if (!numEq(r[k], p[k])) out.add("step $i: usage $k ${numStr(r[k])} vs ${numStr(p[k])}")
        if (r["toolCalls"] != null && p["toolCalls"] != null && !numEq(r["toolCalls"], p["toolCalls"])) out.add("step $i: usage toolCalls ${numStr(r["toolCalls"])} vs ${numStr(p["toolCalls"])}")
        val rc = costClass(r); val pc = costClass(p)
        if (rc != null && pc != null) {
            if (rc != pc) out.add("step $i: usage cost $rc vs $pc")
            else if (rc == "priced" && (!numEq(r["costMinor"], p["costMinor"]) || r["currency"] != p["currency"])) out.add("step $i: usage cost ${numStr(r["costMinor"])} ${r["currency"] ?: ""} vs ${numStr(p["costMinor"])} ${p["currency"] ?: ""}".replace(Regex(" +"), " "))
        }
        return out
    }

    /** Differences between a recording and a replayed run (replay.js compareRuns); empty = identical behaviour. */
    fun compareRuns(recording: Map<*, *>, replayed: LoopRunDriver.Outcome, usage: Boolean = true): List<String> {
        val diffs = ArrayList<String>()
        val a = GraphRunnerMaps.of(recording["steps"]); val b = replayed.result?.steps.orEmpty()
        if (a.size != b.size) diffs.add("step count ${a.size} vs ${b.size}")
        for (i in 0 until minOf(a.size, b.size)) {
            if (a[i]["nodeId"] != b[i]["nodeId"]) diffs.add("step $i: node ${a[i]["nodeId"]} vs ${b[i]["nodeId"]}")
            else if (Js.stringify(a[i]["output"]) != Js.stringify(b[i]["output"])) diffs.add("step $i: output differs")
        }
        if (usage) for (i in 0 until minOf(a.size, b.size)) if (a[i]["nodeId"] == b[i]["nodeId"]) diffs.addAll(usageDrift(i, a[i], b[i]))
        if (Js.stringify(recording["gateways"]) != Js.stringify(replayed.recording?.get("gateways"))) diffs.add("gateway decisions differ")
        val ra = recording["attempts"] as? List<*>
        val pa = replayed.recording?.get("attempts") as? List<*>
        if (ra != null && pa != null) {
            fun sig(xs: List<*>): String {
                val per = LinkedHashMap<String, MutableList<String>>()
                for (x in xs) { val mm = x as Map<*, *>; per.getOrPut(Js.toStringValue(mm["nodeId"])) { ArrayList() }.add(Js.toStringValue(mm["outcome"])) }
                return per.keys.sorted().joinToString(",") { "$it:${per[it]!!.joinToString("/")}" }
            }
            if (sig(ra) != sig(pa)) diffs.add("attempts '${sig(ra)}' vs '${sig(pa)}'")
        }
        if (recording["stoppedBecause"] != replayed.result?.stoppedBecause) diffs.add("stop reason '${recording["stoppedBecause"]}' vs '${replayed.result?.stoppedBecause}'")
        return diffs
    }

    /** Re-runs [def] from a recording (replay.js replayRun). Recorded run options apply unless [opts] overrides them.
     *  Throws [Gateway.ReplayDivergenceError] on divergence. */
    @Suppress("UNCHECKED_CAST")
    suspend fun replayRun(scope: CoroutineScope, def: Map<*, *>, recording: Map<*, *>?, driver: LoopRunDriver = LoopRunDriver()): LoopRunDriver.Outcome {
        if (recording == null || recording["format"] != "loop-recording/1") throw Gateway.ReplayDivergenceError("not a loop recording")
        val d = Digest.semanticDigest(def).digest
        if (recording["definitionDigest"] != d) throw Gateway.ReplayDivergenceError("definition changed since the recording (${recording["definitionDigest"]} vs $d)")
        val ro = recording["options"] as? Map<*, *> ?: emptyMap<String, Any?>()
        val out = driver.start(scope, def, recording["objective"] as String, LoopRunDriver.StartOptions(
            params = (recording["params"] as? Map<String, Any?>) ?: emptyMap(), replay = recording,
            hardCap = (ro["hardCap"] as? Number)?.toInt() ?: 24, budget = ro["budget"] as? Map<*, *>,
            visitCap = (ro["visitCap"] as? Number)?.toLong(), nodeVisitCap = (ro["nodeVisitCap"] as? Number)?.toLong(),
        )).promise.await()
        val diffs = compareRuns(recording, out)
        if (diffs.isNotEmpty()) throw Gateway.ReplayDivergenceError("replay diverged: " + diffs.joinToString("; "))
        return out
    }

    /** What-if replay (replay.js replayWhatIf, WP-15): would this recorded run have stopped under [budget], and where? */
    @Suppress("UNCHECKED_CAST")
    suspend fun replayWhatIf(scope: CoroutineScope, def: Map<*, *>, recording: Map<*, *>?, budget: Map<*, *>? = null, hardCap: Int = 24): Map<String, Any?> {
        if (recording == null || recording["format"] != "loop-recording/1") throw Gateway.ReplayDivergenceError("not a loop recording")
        val d = Digest.semanticDigest(def).digest
        if (recording["definitionDigest"] != d) throw Gateway.ReplayDivergenceError("definition changed since the recording (${recording["definitionDigest"]} vs $d)")
        var clock = 0L
        val rec = GraphRunnerMaps.of(recording["steps"])
        // node-attempt identity (replay.js): the k-th completed step of a node is the k-th recorded step of that node, so
        // a fork branch cut by the budget while a later step of another branch completes is still the budget answer
        val recIdx = LinkedHashMap<Any?, MutableList<Int>>()
        rec.forEachIndexed { j, s -> recIdx.getOrPut(s["nodeId"]) { ArrayList() }.add(j) }
        val seen = HashMap<Any?, Int>()
        fun matchStep(nodeId: Any?): Int? { val k = seen[nodeId] ?: 0; seen[nodeId] = k + 1; return recIdx[nodeId]?.getOrNull(k) }
        val drv = LoopRunDriver(now = { clock }, idGenerator = { "run_whatif" })
        val replay = LinkedHashMap<Any?, Any?>(recording).apply { remove("stop"); put("whatIf", true) }
        val out = drv.start(scope, def, recording["objective"] as String, LoopRunDriver.StartOptions(
            params = (recording["params"] as? Map<String, Any?>) ?: emptyMap(), budget = budget, hardCap = hardCap, replay = replay,
            onStep = { step -> val j = matchStep(step["nodeId"]); val ms = (j?.let { rec[it]["durationMs"] } as? Number)?.toDouble(); if (ms != null && ms.isFinite() && ms > 0) clock += ms.toLong() },
        )).promise.await()
        val res = out.result ?: throw Gateway.ReplayDivergenceError("what-if replay did not run: ${((out.run["terminalReason"] as? Map<*, *>)?.get("detail")) ?: out.run["runState"]}")
        val steps = res.steps
        val n = steps.size
        val diffs = ArrayList<String>()
        seen.clear()
        val mapped = steps.map { matchStep(it["nodeId"]) }
        for (i in 0 until n) {
            val j = mapped[i]
            if (j == null) diffs.add("step $i: node ${steps[i]["nodeId"]} was not recorded${if (recIdx.containsKey(steps[i]["nodeId"])) " that often" else ""}")
            else if (Js.stringify(rec[j]["output"]) != Js.stringify(steps[i]["output"])) diffs.add("step $i: output differs")
            else diffs.addAll(usageDrift(i, rec[j], steps[i]))
        }
        val got = (out.recording?.get("gateways") as? List<*>).orEmpty()
        val want = (recording["gateways"] as? List<*>).orEmpty()
        if (Js.stringify(got) != Js.stringify(want.take(got.size))) diffs.add("gateway decisions differ")
        val stop = res.stop
        val beyondRecording = stop["kind"] == "failure" && ((stop["message"] as? String) ?: "").contains("replay: no recorded output left") && n >= rec.size
        if (diffs.isNotEmpty() || n > rec.size) throw Gateway.ReplayDivergenceError("what-if replay diverged: " + (diffs.joinToString("; ").ifEmpty { "ran $n steps, ${rec.size} recorded" }))
        // a failure raised by the replay itself (a recorded decision the definition cannot take, a node asked for an output the
        // recording does not have while recorded steps remain) is a divergence, not an answer
        if (stop["kind"] == "failure" && !beyondRecording && "${stop["message"] ?: ""} ${res.stoppedBecause ?: ""}".contains("replay: "))
            throw Gateway.ReplayDivergenceError("what-if replay diverged: " + ((stop["message"] as? String) ?: res.stoppedBecause))
        val ran = mapped.toSet()
        var firstMissing = 0
        while (firstMissing in ran) firstMissing++
        val budgetStop = stop["kind"] == "budget" || stop["kind"] == "cap"
        val after = budgetStop && stop["kind"] == "budget" && stop["nodeId"] != null && stop["dimension"] != "rounds"
        val same = n == rec.size && res.stoppedBecause == recording["stoppedBecause"]
        val u = res.usage
        return linkedMapOf(
            "wouldStop" to budgetStop,
            "stopsEarlier" to (budgetStop && !same && (n < rec.size || res.stoppedBecause != recording["stoppedBecause"])),
            "wouldStopAt" to (if (budgetStop) (if (after) (if (n > 0) mapped[n - 1] else -1) else firstMissing) else null), "phase" to (if (budgetStop) (if (after) "after-step" else "before-step") else null),
            "dimension" to (if (budgetStop) stop["dimension"] else null), "reason" to res.stoppedBecause, "detail" to stop["detail"],
            "spendAtStop" to linkedMapOf(
                "costMinor" to res.totalCostMinor, "currency" to res.currency, "costKnown" to (res.costUnknown == null),
                "tokensIn" to u["tokensIn"], "tokensOut" to u["tokensOut"], "toolCalls" to res.toolCalls, "steps" to n, "elapsedMs" to clock,
            ),
            "stepsRun" to n, "recordedSteps" to rec.size, "runState" to out.run["runState"], "category" to (out.run["terminalReason"] as? Map<*, *>)?.get("category"),
            "beyondRecording" to beyondRecording, "sameAsRecorded" to same,
            "recorded" to linkedMapOf("stoppedBecause" to recording["stoppedBecause"]),
        )
    }
}

/** JSON-object items of a JSON array value. */
internal object GraphRunnerMaps {
    fun of(x: Any?): List<Map<*, *>> = (x as? List<*>).orEmpty().filterIsInstance<Map<*, *>>()
}
