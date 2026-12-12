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
     *  A version-2 recording is re-executed on a [VirtualClock] (TimelineReplay.kt). Throws [Gateway.ReplayDivergenceError] on divergence. */
    @Suppress("UNCHECKED_CAST")
    suspend fun replayRun(scope: CoroutineScope, def: Map<*, *>, recording: Map<*, *>?, driver: LoopRunDriver = LoopRunDriver()): LoopRunDriver.Outcome {
        if (recording == null || recording["format"] != "loop-recording/1") throw Gateway.ReplayDivergenceError("not a loop recording")
        if (TimelineReplay.isNewerRecording(recording)) throw tooNew(recording)
        val d = Digest.semanticDigest(def).digest
        if (recording["definitionDigest"] != d) throw Gateway.ReplayDivergenceError("definition changed since the recording (${recording["definitionDigest"]} vs $d)")
        val ro = recording["options"] as? Map<*, *> ?: emptyMap<String, Any?>()
        val out: LoopRunDriver.Outcome
        if (TimelineReplay.isTimelineRecording(recording)) {
            val clock = VirtualClock()
            val drv = LoopRunDriver(gatewayPolicy = driver.gatewayPolicy, idGenerator = driver.idGenerator, cancelGraceMs = (ro["cancelGraceMs"] as? Number)?.toLong() ?: driver.cancelGraceMs, clock = clock)
            var ctl: TimelineReplay.Controller? = null
            val got = try {
                clock.run {
                    drv.start(this, def, recording["objective"] as String, LoopRunDriver.StartOptions(
                        params = (recording["params"] as? Map<String, Any?>) ?: emptyMap(), replay = recording, replayMode = "recorded", onReplayControl = { ctl = it },
                        hardCap = (ro["hardCap"] as? Number)?.toInt() ?: 24, budget = ro["budget"] as? Map<*, *>,
                        visitCap = (ro["visitCap"] as? Number)?.toLong(), nodeVisitCap = (ro["nodeVisitCap"] as? Number)?.toLong(), maxParallel = (ro["maxParallel"] as? Number)?.toInt(),
                    )).promise.await()
                }
            } catch (e: Exception) { throw Gateway.ReplayDivergenceError("replay diverged: ${e.message}") }
            ctl?.state?.divergence?.let { throw Gateway.ReplayDivergenceError("replay diverged: $it") }
            out = got as LoopRunDriver.Outcome
        } else {
            out = driver.start(scope, def, recording["objective"] as String, LoopRunDriver.StartOptions(
                params = (recording["params"] as? Map<String, Any?>) ?: emptyMap(), replay = recording,
                hardCap = (ro["hardCap"] as? Number)?.toInt() ?: 24, budget = ro["budget"] as? Map<*, *>,
                visitCap = (ro["visitCap"] as? Number)?.toLong(), nodeVisitCap = (ro["nodeVisitCap"] as? Number)?.toLong(),
            )).promise.await()
        }
        val diffs = compareRuns(recording, out)
        if (diffs.isNotEmpty()) throw Gateway.ReplayDivergenceError("replay diverged: " + diffs.joinToString("; "))
        return out
    }

    /** What-if replay (replay.js replayWhatIf, WP-15; wave-2 fix 4): the recorded timeline re-executed on a virtual clock
     *  under [budget], answered as the live run would have. See replay.js for the answer and its refusals. */
    suspend fun replayWhatIf(scope: CoroutineScope, def: Map<*, *>, recording: Map<*, *>?, budget: Map<*, *>? = null, hardCap: Int? = null, stoppedCalls: String = "upperBound"): Map<String, Any?> =
        simulateWhatIf(def, recording, budget, hardCap, stoppedCalls).first

    private fun tooNew(r: Map<*, *>) = Gateway.ReplayDivergenceError("recording version ${Js.toStringValue(r["version"])} is newer than this engine reads (${TimelineReplay.RECORDING_VERSION}): replay it with that engine")

    /** What a what-if assumed (replay.js simulateWhatIf): stopped calls charged as an upper bound or run on (runOnCuts), an
     *  order of turns the recording could not tell (orderAssumed), and whether it left the recorded timeline. */
    class Assumed(val runOnCuts: Int, val orderAssumed: Int, val offTimeline: Boolean)
    /** The last simulateWhatIf's assumptions on this thread (simulateWhatIf keeps its Pair result for its callers). */
    val lastAssumed = ThreadLocal<Assumed?>()

    /** replayWhatIf with the replayed run kept (null beyond the recording). */
    @Suppress("UNCHECKED_CAST")
    fun simulateWhatIf(def: Map<*, *>, recording: Map<*, *>?, budget: Map<*, *>? = null, hardCap: Int? = null, stoppedCalls: String = "upperBound"): Pair<Map<String, Any?>, LoopRunDriver.Outcome?> {
        if (stoppedCalls != "upperBound" && stoppedCalls != "runOn") throw IllegalArgumentException("stoppedCalls must be 'upperBound' or 'runOn', not '$stoppedCalls'")
        lastAssumed.set(null)
        if (recording == null || recording["format"] != "loop-recording/1") throw Gateway.ReplayDivergenceError("not a loop recording")
        if (TimelineReplay.isNewerRecording(recording)) throw tooNew(recording)
        val d = Digest.semanticDigest(def).digest
        if (recording["definitionDigest"] != d) throw Gateway.ReplayDivergenceError("definition changed since the recording (${recording["definitionDigest"]} vs $d)")
        if (!TimelineReplay.isTimelineRecording(recording)) throw TimelineReplay.WhatIfUnanswerableError("recording too old for what-if: it was made before loop-recording version ${TimelineReplay.RECORDING_VERSION} and has no ordered event timeline, so the budget checks cannot be re-run at their check points; replay it with replayRun, or record the run again", "RECORDING_TOO_OLD")
        val ro = recording["options"] as? Map<*, *> ?: emptyMap<String, Any?>()
        val clock = VirtualClock()
        val drv = LoopRunDriver(idGenerator = { "run_whatif" }, cancelGraceMs = (ro["cancelGraceMs"] as? Number)?.toLong(), clock = clock)
        var ctl: TimelineReplay.Controller? = null
        val got = try {
            clock.run {
                drv.start(this, def, recording["objective"] as String, LoopRunDriver.StartOptions(
                    params = (recording["params"] as? Map<String, Any?>) ?: emptyMap(), budget = budget, hardCap = hardCap ?: (ro["hardCap"] as? Number)?.toInt() ?: 24,
                    visitCap = (ro["visitCap"] as? Number)?.toLong(), nodeVisitCap = (ro["nodeVisitCap"] as? Number)?.toLong(), maxParallel = (ro["maxParallel"] as? Number)?.toInt(),
                    replay = recording, replayMode = "whatIf", onReplayControl = { ctl = it }, stoppedCalls = stoppedCalls,
                )).promise.await()
            }
        } catch (e: Exception) { throw Gateway.ReplayDivergenceError("what-if replay diverged: ${e.message}") }
        val st = ctl!!.state
        if (got !== VirtualClock.Halted) ctl!!.settle()
        lastAssumed.set(Assumed(st.runOnCuts, st.orderAssumed, st.diverged))
        st.unanswerable?.let { throw TimelineReplay.WhatIfUnanswerableError(it.second, it.first) }
        st.divergence?.let { throw Gateway.ReplayDivergenceError("what-if replay diverged: $it") }
        val rec = GraphRunnerMaps.of(recording["steps"])
        st.beyond?.let { b ->
            val sp = (b["spend"] as? Map<*, *>).orEmpty()
            val answer = linkedMapOf<String, Any?>(
                "wouldStop" to false, "stopsEarlier" to false, "wouldStopAt" to null, "phase" to null, "dimension" to null, "reason" to null, "detail" to null,
                "spendAtStop" to linkedMapOf("costMinor" to (sp["costMinor"] ?: 0L), "currency" to sp["currency"], "costKnown" to (sp["costKnown"] != false), "tokensIn" to sp["tokensIn"], "tokensOut" to sp["tokensOut"],
                    "toolCalls" to (sp["toolCalls"] ?: 0L), "steps" to (sp["steps"] ?: 0L), "elapsedMs" to b["atMs"]),
                "stepsRun" to (sp["steps"] ?: 0L), "recordedSteps" to rec.size, "runState" to "RUNNING", "category" to null,
                "beyondRecording" to true, "beyondAt" to linkedMapOf("atMs" to b["atMs"], "nodeId" to b["nodeId"], "branch" to b["branch"], "needs" to b["what"]),
                "sameAsRecorded" to false, "recorded" to linkedMapOf("stoppedBecause" to recording["stoppedBecause"]),
            )
            return answer to null
        }
        val out = got as LoopRunDriver.Outcome
        val res = out.result ?: throw Gateway.ReplayDivergenceError("what-if replay did not run: ${((out.run["terminalReason"] as? Map<*, *>)?.get("detail")) ?: out.run["runState"]}")
        val steps = res.steps
        val mapped = mapSteps(rec, steps)
        val diffs = ArrayList<String>()
        steps.forEachIndexed { i, s ->
            val j = mapped[i]
            if (j == null) diffs.add("step $i: node ${s["nodeId"]}${if (s["branch"] != null) " (branch ${s["branch"]})" else ""} was not recorded")
            else if (Js.stringify(rec[j]["output"]) != Js.stringify(s["output"])) diffs.add("step $i: output differs")
            else diffs.addAll(usageDrift(i, rec[j], s))
        }
        val wantPer = LinkedHashMap<String, MutableList<String>>()
        for (g in GraphRunnerMaps.of(recording["gateways"])) wantPer.getOrPut((g["branch"] as? String) ?: "") { ArrayList() }.add(Js.stringify(g))
        val seenPer = HashMap<String, Int>()
        for (g in GraphRunnerMaps.of(out.recording?.get("gateways"))) {
            val k = (g["branch"] as? String) ?: ""
            val i = seenPer[k] ?: 0; seenPer[k] = i + 1
            if (wantPer[k]?.getOrNull(i) != Js.stringify(g)) { diffs.add("gateway decisions differ"); break }
        }
        if (diffs.isNotEmpty()) throw Gateway.ReplayDivergenceError("what-if replay diverged: " + diffs.joinToString("; "))
        return whatIfAnswer(recording, out) to out
    }

    private fun mapSteps(rec: List<Map<*, *>>, steps: List<Map<*, *>>): List<Int?> {
        val idx = LinkedHashMap<String, MutableList<Int>>()
        rec.forEachIndexed { j, s -> idx.getOrPut(TimelineReplay.keyOf(s["nodeId"], s["branch"])) { ArrayList() }.add(j) }
        val seen = HashMap<String, Int>()
        return steps.map { s -> val k = TimelineReplay.keyOf(s["nodeId"], s["branch"]); val n = seen[k] ?: 0; seen[k] = n + 1; idx[k]?.getOrNull(n) }
    }

    /** The what-if answer for a run against the recording it is asked about (replay.js whatIfAnswer). */
    fun whatIfAnswer(recording: Map<*, *>, out: LoopRunDriver.Outcome): Map<String, Any?> {
        val rec = GraphRunnerMaps.of(recording["steps"])
        val res = out.result!!
        val steps = res.steps
        val n = steps.size
        val mapped = mapSteps(rec, steps)
        val stop = res.stop
        val budgetStop = stop["kind"] == "budget" || stop["kind"] == "cap"
        val after = budgetStop && stop["kind"] == "budget" && stop["nodeId"] != null && stop["dimension"] != "rounds"
        val ran = mapped.toSet()
        var firstMissing = 0
        while (firstMissing in ran) firstMissing++
        val same = n == rec.size && res.stoppedBecause == recording["stoppedBecause"]
        val u = res.usage
        return linkedMapOf(
            "wouldStop" to budgetStop,
            "stopsEarlier" to (budgetStop && !same && (n < rec.size || res.stoppedBecause != recording["stoppedBecause"])),
            "wouldStopAt" to (if (budgetStop) (if (after) (if (n > 0) mapped[n - 1] ?: -1 else -1) else firstMissing) else null), "phase" to (if (budgetStop) (if (after) "after-step" else "before-step") else null),
            "dimension" to (if (budgetStop) stop["dimension"] else null), "reason" to res.stoppedBecause, "detail" to stop["detail"],
            "spendAtStop" to linkedMapOf(
                "costMinor" to res.totalCostMinor, "currency" to res.currency, "costKnown" to (res.costUnknown == null),
                "tokensIn" to u["tokensIn"], "tokensOut" to u["tokensOut"], "toolCalls" to res.toolCalls, "steps" to n, "elapsedMs" to res.elapsedMs,
            ),
            "stepsRun" to n, "recordedSteps" to rec.size, "runState" to out.run["runState"], "category" to (out.run["terminalReason"] as? Map<*, *>)?.get("category"),
            "beyondRecording" to false, "sameAsRecorded" to same,
            "recorded" to linkedMapOf("stoppedBecause" to recording["stoppedBecause"]),
        )
    }
}

/** JSON-object items of a JSON array value. */
internal object GraphRunnerMaps {
    fun of(x: Any?): List<Map<*, *>> = (x as? List<*>).orEmpty().filterIsInstance<Map<*, *>>()
}
