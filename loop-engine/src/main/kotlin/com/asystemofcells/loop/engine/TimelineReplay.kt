package com.asystemofcells.loop.engine

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.awaitCancellation

/**
 * Timeline replay (port of web/loop-engine/timeline-replay.js, wave-2 fix 4): replay and the what-if re-execute a
 * version-2 recording with the live engine on a [VirtualClock]. Executors play each recorded attempt back (its reports
 * at their times, its end at its recorded end); the runner's own budget logic decides at the same check points. Mode
 * "recorded" (replayRun): a wall-clock cut and a stop during a decision happen where the recording says. Mode "whatIf"
 * (replayWhatIf): the budget asked about decides; when the run needs something the recording does not hold the
 * simulation stops there (beyond the recording), and when the answer depends on what the recording cannot tell it is
 * refused ([WhatIfUnanswerableError]). Recorded timeouts, cancels, decisions, authorize answers and token-counter
 * results are replayed where they happened in both modes. timeline-replay.js documents the model.
 */
object TimelineReplay {
    const val RECORDING_VERSION = 2

    /** A recording with the attempt timeline (version 2 or later, attempts and check points present). */
    fun isTimelineRecording(r: Map<*, *>?): Boolean = r != null && ((r["version"] as? Number)?.toInt() ?: 0) >= 2 && r["attempts"] is List<*> && r["checks"] is List<*>

    /** A what-if the recording cannot answer (code: RECORDING_TOO_OLD | SUBLOOP_CARVE | CUT_UNKNOWN). */
    class WhatIfUnanswerableError(message: String, val code: String) : Gateway.ReplayDivergenceError(message)

    fun keyOf(nodeId: Any?, branch: Any?): String = "${Js.toStringValue(nodeId)}\u0000${(branch as? String) ?: ""}"
    private val CARVE_KEYS = listOf("steps", "tokens", "costMinor", "toolCalls", "wallMs")
    private fun num(x: Any?): Long? = (x as? Number)?.toLong()

    /** Whether a subloop child given [left] would run as it did with [rec] recorded (timeline-replay.js sameCarve). */
    fun sameCarve(left: Map<*, *>?, rec: Map<*, *>?, childStop: Map<*, *>?): Boolean {
        var equal = true; var looser = true
        for (k in CARVE_KEYS) {
            val x = num(left?.get(k)); val y = num(rec?.get(k))
            if (x == y) continue
            equal = false
            if (!(x == null || (y != null && x >= y))) looser = false
        }
        if (equal) return true
        return looser && !(childStop != null && (childStop["kind"] == "budget" || childStop["kind"] == "cap"))
    }

    class State { var beyond: Map<String, Any?>? = null; var unanswerable: Pair<String, String>? = null; var divergence: String? = null; var probe: (() -> Map<String, Any?>)? = null }

    /** The replay controller for a timeline recording (timeline-replay.js makeTimelineReplay). */
    class Controller(private val recording: Map<*, *>, private val clock: VirtualClock, mode: String, private val cancel: (String) -> Unit) {
        val whatIf = mode == "whatIf"
        val state = State()
        private val attemptsBy = LinkedHashMap<String, ArrayDeque<Map<*, *>>>()
        private val stepsBy = LinkedHashMap<String, ArrayDeque<Map<*, *>>>()
        private val checksBy = LinkedHashMap<String, ArrayDeque<Map<*, *>>>()
        private val decisionsBy = LinkedHashMap<Any?, ArrayDeque<Map<*, *>>>()
        private val lastServed = HashMap<String, Map<*, *>>()
        private val pending = ArrayList<Pair<Map<String, Any?>, () -> Boolean>>()
        private val wall = AbortSignal()
        private var openDecision: Any? = null
        private val graceMs: Long = num((recording["options"] as? Map<*, *>)?.get("cancelGraceMs")) ?: 25L
        private var counts: (() -> Pair<Int, Int>)? = null
        private val cmAt: Long? = num(recording["cancelAtMs"])
        private val cmChecks: Int = num((recording["cancelMark"] as? Map<*, *>)?.get("checks"))?.toInt() ?: 0
        private val cmAttempts: Int = num((recording["cancelMark"] as? Map<*, *>)?.get("attempts"))?.toInt() ?: 0
        private var cmDone = false

        init {
            for (a in GraphRunnerMaps.of(recording["attempts"])) attemptsBy.getOrPut(keyOf(a["nodeId"], a["branch"])) { ArrayDeque() }.addLast(a)
            for (s in GraphRunnerMaps.of(recording["steps"])) stepsBy.getOrPut(keyOf(s["nodeId"], s["branch"])) { ArrayDeque() }.addLast(s)
            for (c in GraphRunnerMaps.of(recording["checks"])) checksBy.getOrPut("${c["k"]}\u0001${keyOf(c["nodeId"], c["branch"])}") { ArrayDeque() }.addLast(c)
            for (d in GraphRunnerMaps.of(recording["decisions"])) decisionsBy.getOrPut(d["nodeId"]) { ArrayDeque() }.addLast(d)
        }

        private fun reached(): Boolean { val c = counts?.invoke() ?: (Int.MAX_VALUE to Int.MAX_VALUE); return c.first >= cmChecks && c.second >= cmAttempts }
        private fun maybeCancel() {
            if (cmAt == null || cmDone || clock.now() < cmAt || !reached()) return
            cmDone = true; cancel("replayed cancellation")
        }
        private fun gateDue() = cmAt != null && !cmDone && reached()
        private suspend fun gate() { if (!gateDue()) return; sleepUntil(cmAt); maybeCancel() }
        private suspend fun sleepUntil(t: Long?) { if (t != null && t > clock.now()) clock.sleepUntil(t, VirtualClock.PRIO_EXEC) }
        /** A wait only when one is needed (an extra suspension would reorder concurrent branches at the same instant). */
        private fun waitFor(t: Long?, again: Boolean = false): (suspend () -> Unit)? {
            val late = t != null && t > clock.now()
            if (!late && !gateDue()) return null
            return { gate(); sleepUntil(t); if (again) gate() }
        }

        private fun markBeyond(info: Map<String, Any?>) {
            if (state.beyond != null || state.unanswerable != null) return
            state.beyond = LinkedHashMap(info).apply { put("atMs", clock.now()); put("spend", state.probe?.invoke()) }
            clock.halt()
        }
        private fun unanswerable(code: String, message: String) { if (state.unanswerable == null && state.beyond == null) { state.unanswerable = code to message; clock.halt() } }
        private fun divergence(message: String) { if (state.divergence == null) state.divergence = message }
        private fun needs(info: Map<String, Any?>, still: () -> Boolean) {
            pending.add(info to still)
            clock.endOfInstant { if (still()) markBeyond(info) }
        }
        private fun info(nodeId: Any?, branch: Any?, what: String): Map<String, Any?> = linkedMapOf("nodeId" to nodeId, "branch" to branch, "what" to what)

        /** Plays one recorded attempt back on the clock (timeline-replay.js play). */
        private suspend fun play(a: Map<*, *>, ctx: ExecContext, k: String): Any? {
            val d = CompletableDeferred<Any?>()
            val sig = ctx.signal
            var done = false; var timedOut = false
            val recAbort = num(a["abortedAtMs"])
            val raisedAt = num(a["raisedAtMs"])
            val settledAt = num(a["settledAtMs"])
            val observedUntil = if (settledAt != null || raisedAt != null) maxOf(settledAt ?: Long.MIN_VALUE, raisedAt ?: Long.MIN_VALUE) else num(recording["runEndMs"]) ?: num(a["endedAtMs"]) ?: 0L
            val reports = GraphRunnerMaps.of(a["reports"])
            val after = reports.filter { it["afterAbort"] == true }
            fun at(t: Long, fn: () -> Unit) { clock.timerAt(t, VirtualClock.PRIO_EXEC, "exec", fn) }
            @Suppress("UNCHECKED_CAST")
            fun report(r: Map<*, *>) = ctx.reportUsage((r["usage"] as? Map<String, Any?>) ?: emptyMap())
            fun finishChild() { num(a["childSteps"])?.let { ctx.addChildSteps?.invoke(it) }; @Suppress("UNCHECKED_CAST") (a["subloop"] as? Map<String, Any?>)?.let { ctx.note?.invoke(it) } }
            for (r in reports) if (r["afterAbort"] != true) at(num(r["atMs"]) ?: 0L) { report(r) }
            if (raisedAt != null) {
                at(raisedAt) {
                    if (done) return@at
                    done = true
                    finishChild()
                    if (a["outcome"] == "SUCCEEDED") {
                        val s = stepsBy[k]?.removeFirstOrNull()
                        if (s != null) { d.complete(s["output"]); return@at }
                        if ((a["counted"] as? Map<*, *>)?.get("error") != null) { d.complete(""); return@at }
                        val m = "replay: no recorded output left for node '${a["nodeId"]}'"
                        divergence(m)
                        d.completeExceptionally(Gateway.ReplayDivergenceError(m))
                        return@at
                    }
                    d.completeExceptionally(rebuildError(a["error"] as? Map<*, *>))
                }
            } else if (recAbort != null) {
                // a recorded timeout happens where it was recorded, in both modes (an engine timer, as the live one was)
                if (a["endedBy"] == null) clock.timerAt(recAbort, VirtualClock.PRIO_ENGINE, "timeout") { if (!done && !sig.aborted) { timedOut = true; ctx.timeoutNow?.invoke() } }
                else at(recAbort) {
                    if (done || sig.aborted) return@at
                    if (whatIf) { needs(info(a["nodeId"], a["branch"], "an attempt the recorded run cut off")) { !done && !sig.aborted }; return@at }
                    if (a["endedBy"] == "wall") wall.abort("wall")
                }
            }
            // what-if: the recording stopped seeing an attempt that had not settled when the recorded run ended; if the run
            // under this budget is still going then, what the attempt did next (its end, a late report) is not recorded
            if (whatIf && raisedAt == null && settledAt == null) at(observedUntil) { clock.endOfInstant { if (!done) markBeyond(info(a["nodeId"], a["branch"], "an attempt the recorded run stopped watching before it settled")) } }
            val onAbort = onAbort@{
                if (done) return@onAbort
                val tau = clock.now()
                if (whatIf && !timedOut) {
                    val child = a["childSteps"] != null || a["subloop"] != null
                    val sameCut = recAbort != null && tau == recAbort && a["endedBy"] != null
                    val where = "'${a["nodeId"]}'${if (a["branch"] != null) " (branch '${a["branch"]}')" else ""}"
                    if (child && !sameCut) { unanswerable("CUT_UNKNOWN", "what-if depends on how the subloop child at $where would have ended if stopped at $tau ms${if (recAbort == null) "" else " instead of $recAbort ms"}: its spend at that point is not in the recording"); return@onAbort }
                    val settleT = raisedAt ?: settledAt
                    val need = minOf(settleT ?: Long.MAX_VALUE, tau + graceMs)
                    if (need > observedUntil) { unanswerable("CUT_UNKNOWN", "what-if depends on what $where did until $need ms (stopped at $tau ms, with the $graceMs ms grace window), but the recording saw it only until $observedUntil ms"); return@onAbort }
                }
                for (r in after) at(num(r["atMs"]) ?: tau) { report(r) }
                if (raisedAt == null && settledAt != null) {
                    val finish = { if (!done) { done = true; finishChild(); d.completeExceptionally(AbortError("aborted")) } }
                    if (settledAt <= tau) finish() else at(settledAt) { finish() }
                }
            }
            sig.onAbort { onAbort() }
            return d.await()
        }

        private suspend fun missing(node: Map<*, *>, ctx: ExecContext): Any? {
            val m = "replay: no recorded output left for node '${node["nodeId"]}'"
            if (!whatIf) { divergence(m); throw Gateway.ReplayDivergenceError(m) }
            // stopped in the instant it was dispatched: what it did within the grace window is not in the recording
            val refuse = { unanswerable("CUT_UNKNOWN", "what-if depends on what '${node["nodeId"]}'${if (ctx.branch != null) " (branch '${ctx.branch}')" else ""}, an attempt the recorded run never made, did in the $graceMs ms grace window after it was stopped at ${clock.now()} ms") }
            if (ctx.signal.aborted) { refuse(); awaitCancellation() }
            ctx.signal.onAbort { refuse() }
            needs(info(node["nodeId"], ctx.branch, "an attempt the recorded run never made")) { !ctx.signal.aborted }
            awaitCancellation()
        }

        private suspend fun serve(node: Map<*, *>, ctx: ExecContext): Any? {
            val k = keyOf(node["nodeId"], ctx.branch)
            val a = attemptsBy[k]?.removeFirstOrNull()
            maybeCancel()
            if (!whatIf && ctx.signal.aborted && a == null) throw AbortError("aborted")
            if (a == null) return missing(node, ctx)
            lastServed[k] = a
            val rem = a["remaining"] as? Map<*, *>
            if (whatIf && rem != null && !sameCarve(ctx.remaining, rem, a["childStop"] as? Map<*, *>)) {
                val now = CARVE_KEYS.associateWith { ctx.remaining[it] }
                unanswerable("SUBLOOP_CARVE", "what-if depends on how the subloop child at '${node["nodeId"]}' would have run on a different budget carve (${Js.stringify(now)} instead of the recorded ${Js.stringify(rem)}); the recording holds only the child run it made")
                awaitCancellation()
            }
            return play(a, ctx, k)
        }

        fun executors(def: Map<*, *>): Map<String, Executor> {
            val ex = LinkedHashMap<String, Executor>()
            for (n in GraphRunnerMaps.of(def["nodes"])) ex[Js.toStringValue(n["nodeId"])] = Executor { node, _, ctx -> serve(node, ctx) }
            return ex
        }

        /** Wraps the replay policy: a what-if past the recorded decisions ends there; any other replay error is a divergence. */
        fun gatewayPolicy(replay: Gateway.ReplayPolicy, inner: Gateway.Policy): Gateway.Policy = object : Gateway.Policy {
            private fun exhausted(ctx: Gateway.Context) = replay.remaining(ctx.branch?.ifEmpty { null }) == 0
            private fun <T> wrap(ctx: Gateway.Context, fn: () -> T): Pair<Boolean, T?> {
                if (whatIf && exhausted(ctx)) { needs(info(ctx.nodeId, ctx.branch?.ifEmpty { null }, "a gateway decision the recorded run never made")) { true }; return false to null }
                return try { true to fn() } catch (e: Gateway.ReplayDivergenceError) { divergence(e.message ?: "replay diverged"); throw e }
            }
            override fun choose(ctx: Gateway.Context): Gateway.Choice? {
                if (ctx.outgoing.size <= 1) return replay.choose(ctx)
                val (ok, r) = wrap(ctx) { replay.choose(ctx) }
                return if (ok) r else inner.choose(ctx)
            }
            override fun chooseAll(ctx: Gateway.Context): Gateway.Fork? {
                val (ok, r) = wrap(ctx) { replay.chooseAll(ctx) }
                return if (ok) r else inner.chooseAll(ctx)
            }
        }

        val timeline = object : GraphRunner.Timeline {
            override val recordedTimeouts = true
            override fun attach(counts: () -> Pair<Int, Int>, probe: () -> Map<String, Any?>) { this@Controller.counts = counts; state.probe = probe }
            override fun checked() = maybeCancel()
            override fun until(kind: String, nodeId: String, branch: String?): (suspend () -> Unit)? {
                val c = checksBy["$kind\u0001${keyOf(nodeId, branch)}"]?.removeFirstOrNull()
                return waitFor(num(c?.get("atMs")))
            }
            override fun attemptStart(nodeId: String, branch: String?): (suspend () -> Unit)? = waitFor(num(attemptsBy[keyOf(nodeId, branch)]?.firstOrNull()?.get("startedAtMs")), true)
        }

        val replayWall: AbortSignal? = if (whatIf) null else wall

        fun started() {
            if (cmAt != null) clock.timerAt(cmAt, VirtualClock.PRIO_ENGINE) { maybeCancel() }
            // replay: the recorded wall-clock deadline fires when it fired live (it ends a backoff, a grace window or a decision too)
            val wf = num(recording["wallFiredAtMs"])
            if (!whatIf && wf != null) clock.timerAt(wf, VirtualClock.PRIO_ENGINE) { wall.abort("wall") }
        }
        fun decided() { openDecision = null }

        suspend fun onDecision(request: Map<String, Any?>): String {
            val dq = decisionsBy[request["nodeId"]]?.removeFirstOrNull()
            val mine = Any()
            openDecision = mine
            if (dq == null) {
                if (whatIf) { needs(info(request["nodeId"], null, "a decision the recorded run never asked for")) { openDecision === mine }; awaitCancellation() }
                return "fail"
            }
            val action = dq["action"] as? String
            if (action == "retry" || action == "fail") { sleepUntil(num(dq["atMs"])); return action }
            if (action == "stopped") {
                val fire = {
                    if (openDecision === mine) {
                        if (whatIf) needs(info(request["nodeId"], null, "a decision nobody answered in the recorded run")) { openDecision === mine }
                        else wall.abort("wall")
                    }
                }
                val t = num(dq["atMs"])
                if (t != null) clock.timerAt(t, VirtualClock.PRIO_ENGINE) { fire() } else fire()
            }
            awaitCancellation()
        }

        val tierOf: (Map<*, *>) -> String? = { node -> (recording["tiers"] as? Map<*, *>)?.get(node["nodeId"]) as? String }

        val pricingBook: Pricing.PricingBook? = (recording["pricing"] as? Map<*, *>)?.let { p ->
            fun mp(x: Any?) = (x as Map<*, *>).let { Pricing.ModelPricing(Pricing.PricingBook.rate(it["centsPer1kInput"], "centsPer1kInput"), Pricing.PricingBook.rate(it["centsPer1kOutput"], "centsPer1kOutput")) }
            Pricing.PricingBook((p["byModel"] as? Map<*, *>).orEmpty().entries.associate { (k, v) -> k as String to mp(v) }, p["fallback"]?.let(::mp) ?: Pricing.CONSERVATIVE_DEFAULT_PRICING, p["currency"] as? String ?: "USD")
        }

        private val hooks = recording["hooks"] as? Map<*, *> ?: emptyMap<String, Any?>()

        val authorize: (suspend (Map<*, *>, Map<String, Any?>) -> Boolean)? = if (hooks["authorize"] == true) { node, ctx ->
            val c = checksBy["auth\u0001${keyOf(node["nodeId"], ctx["branch"])}"]?.removeFirstOrNull()
            if (c == null) true
            else if (c["error"] != null) throw IllegalStateException(c["error"] as String)
            else c["ok"] == true
        } else null

        val tokenCounter: (suspend (Map<*, *>, Map<String, Any?>, Any?) -> Map<String, Any?>?)? = if (hooks["tokenCounter"] == true) { node, input, _ ->
            val c = lastServed[keyOf(node["nodeId"], input["branch"])]?.get("counted") as? Map<*, *>
            if (c == null) null
            else if (c["error"] != null) throw IllegalStateException(c["error"] as String)
            else @Suppress("UNCHECKED_CAST") (c["result"] as? Map<String, Any?>)
        } else null

        /** After the run finished: missing information it needed and still needed then. */
        fun settle() { for ((i, still) in pending) if (still()) { markBeyond(i); break } }
    }
}
