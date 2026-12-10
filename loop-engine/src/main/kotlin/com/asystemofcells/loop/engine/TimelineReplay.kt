package com.asystemofcells.loop.engine

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.awaitCancellation
import kotlin.coroutines.resume

/**
 * Timeline replay (port of web/loop-engine/timeline-replay.js, wave-2 fixes 4 and 5): replay and the what-if re-execute a
 * version-3 recording with the live engine on a [VirtualClock], every recorded turn, executor event and host event placed
 * at its recorded time and sequence number. Executors play each recorded attempt back (its reports
 * at their times, its end at its recorded end); the runner's own budget logic decides at the same check points. Mode
 * "recorded" (replayRun): a wall-clock cut and a stop during a decision happen where the recording says. Mode "whatIf"
 * (replayWhatIf): the budget asked about decides; when the run needs something the recording does not hold the
 * simulation stops there (beyond the recording), and when the answer depends on what the recording cannot tell it is
 * refused ([WhatIfUnanswerableError]). Recorded timeouts, cancels, decisions, authorize answers and token-counter
 * results are replayed where they happened in both modes. timeline-replay.js documents the model.
 */
object TimelineReplay {
    /** The recording version this engine writes: 2 added the attempt timeline, 3 the run's event sequence. */
    const val RECORDING_VERSION = 3

    /** A recording this engine re-executes on a timeline: version 3, attempts, check points and turns present. */
    fun isTimelineRecording(r: Map<*, *>?): Boolean = r != null && ((r["version"] as? Number)?.toDouble() ?: 0.0) == RECORDING_VERSION.toDouble() && r["attempts"] is List<*> && r["checks"] is List<*> && r["turns"] is List<*>
    /** A recording made by a newer engine (a version above [RECORDING_VERSION]): refused, never read as an older one. */
    fun isNewerRecording(r: Map<*, *>?): Boolean = r != null && ((r["version"] as? Number)?.toDouble() ?: 0.0) > RECORDING_VERSION

    /** A what-if the recording cannot answer (code: RECORDING_TOO_OLD | SUBLOOP_CARVE | CUT_UNKNOWN). */
    class WhatIfUnanswerableError(message: String, val code: String) : Gateway.ReplayDivergenceError(message)

    fun keyOf(nodeId: Any?, branch: Any?): String = "${Js.toStringValue(nodeId)}\u0000${(branch as? String) ?: ""}"
    private val CARVE_KEYS = listOf("steps", "tokens", "costMinor", "toolCalls", "wallMs")
    private fun num(x: Any?): Long? = (x as? Number)?.toLong()
    private fun dbl(x: Any?): Double? = (x as? Number)?.toDouble()
    private const val SEP = "\u0001"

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

    class State {
        var beyond: Map<String, Any?>? = null; var unanswerable: Pair<String, String>? = null; var divergence: String? = null; var probe: (() -> Map<String, Any?>)? = null
        var runOnCuts = 0; var orderAssumed = 0; var diverged = false
    }

    /** The replay controller for a timeline recording (timeline-replay.js makeTimelineReplay). */
    class Controller(private val recording: Map<*, *>, private val clock: VirtualClock, mode: String, private val gate: TurnGate, stoppedCalls: String = "upperBound", private val cancel: (String) -> Unit) {
        val whatIf = mode == "whatIf"
        private val runOn = stoppedCalls == "runOn"
        val state = State()
        private val realClock = recording["clock"] == "real"
        private val attemptsBy = LinkedHashMap<String, ArrayDeque<Map<*, *>>>()
        private val stepsBy = LinkedHashMap<String, ArrayDeque<Map<*, *>>>()
        private val checksBy = LinkedHashMap<String, ArrayDeque<Map<*, *>>>()
        private val decisionsBy = LinkedHashMap<Any?, ArrayDeque<Map<*, *>>>()
        private val turnsBy = LinkedHashMap<String, ArrayDeque<Map<*, *>>>()
        private val authTurns = LinkedHashMap<String, ArrayDeque<Map<*, *>>>()
        private val lastServed = HashMap<String, Map<*, *>>()
        private val pending = ArrayList<Pair<Map<String, Any?>, () -> Boolean>>()
        private val wall = AbortSignal()
        private var openDecision: Any? = null
        private val graceMs: Long = num((recording["options"] as? Map<*, *>)?.get("cancelGraceMs")) ?: 25L
        private val runEndMs: Long? = num(recording["runEndMs"])
        private val cancelAt: Long? = num(recording["cancelAtMs"])
        private val cancelSeq: Long? = num(recording["cancelSeq"])
        private var cancelDone = false
        private val recStops = ArrayDeque<Map<*, *>>()
        private val stopAfter = HashSet<Long>()
        private val checkSeqs = HashSet<Long>()
        private val lastCheck = HashMap<String, Map<*, *>?>()
        private val lastCheckOf = HashMap<String, Map<*, *>?>()
        private val timerTurnAt = HashMap<Long, Double>()

        init {
            for (a in GraphRunnerMaps.of(recording["attempts"])) attemptsBy.getOrPut(keyOf(a["nodeId"], a["branch"])) { ArrayDeque() }.addLast(a)
            for (s in GraphRunnerMaps.of(recording["steps"])) stepsBy.getOrPut(keyOf(s["nodeId"], s["branch"])) { ArrayDeque() }.addLast(s)
            for (c in GraphRunnerMaps.of(recording["checks"])) { checksBy.getOrPut("${c["k"]}\u0001${keyOf(c["nodeId"], c["branch"])}") { ArrayDeque() }.addLast(c); num(c["seq"])?.let { checkSeqs.add(it) } }
            for (d in GraphRunnerMaps.of(recording["decisions"])) decisionsBy.getOrPut(d["nodeId"]) { ArrayDeque() }.addLast(d)
            for (t in GraphRunnerMaps.of(recording["turns"])) {
                val id = t["id"] as String
                turnsBy.getOrPut(id) { ArrayDeque() }.addLast(t)
                if (id.startsWith("auth$SEP")) authTurns.getOrPut(id.substring(0, id.lastIndexOf(SEP))) { ArrayDeque() }.addLast(t)
                if (t["timer"] == true) { val at = num(t["atMs"])!!; val sq = dbl(t["seq"])!!; if (!(timerTurnAt[at]?.let { it <= sq } ?: false)) timerTurnAt[at] = sq }
            }
            for (x in GraphRunnerMaps.of(recording["budgetStops"])) { recStops.addLast(x); num(x["seq"])?.let { stopAfter.add(it - 1) } }
            gate.placer = { id, run -> place(id, run) }
            gate.timerPlacer = { id, at -> placeTimer(id, at) }
        }

        // ---- placement on the recorded timeline (timeline-replay.js) ----
        private class Exec(val at: Long, val key: Double)
        private val execPending = LinkedHashSet<Exec>()
        /** A timer at a recorded (time, sequence number); executor events are tracked until they happen. */
        private fun keyed(t: Long, key: Double?, tag: String = "exec", fn: () -> Unit): () -> Unit {
            if (tag != "exec") return clock.timerAt(t, VirtualClock.PRIO_EXEC, tag, key, fn)
            val e = Exec(t, key ?: Double.POSITIVE_INFINITY)
            val c = clock.timerAt(t, VirtualClock.PRIO_EXEC, tag, key) { execPending.remove(e); fn() }
            execPending.add(e)
            return { execPending.remove(e); c() }
        }
        private fun waitFor(t: Long?, key: Double?): (suspend () -> Unit)? {
            if (t == null || t <= clock.now()) return null
            // the recorded run's clock moved inside a turn (a real clock): move it the same way, without leaving the turn
            if ((!whatIf || !state.diverged) && clock.advanceTo(t, key ?: Double.POSITIVE_INFINITY)) return null
            return {
                kotlinx.coroutines.suspendCancellableCoroutine<Unit> { cont -> keyed(t, key, "wait") { gate.claim(); if (cont.isActive) cont.resume(Unit) {} } }
            }
        }
        private fun fits(t: Map<*, *>, at: Long): Boolean = if (whatIf && state.diverged) num(t["atMs"]) == at else (num(t["atMs"]) ?: 0L) >= clock.now()
        private inner class Placed(val at: Long, val key: Double, val run: () -> Unit, val id: String?) { var cancel: () -> Unit = {} }
        private val placedTurns = LinkedHashSet<Placed>()
        private fun place(at: Long, key: Double, run: () -> Unit, id: String?) {
            val e = Placed(at, key, run, id)
            e.cancel = keyed(at, key, "turn") { placedTurns.remove(e); gate.claim(); run() }
            placedTurns.add(e)
        }
        /** Leaving the recorded timeline: placed turns join the gate's queue in recorded order (timeline-replay.js diverge). */
        private fun diverge() {
            if (state.diverged) return
            state.diverged = true
            val xs = placedTurns.sortedWith(compareBy<Placed>({ it.at }, { it.key }))
            for (e in xs) {
                val blocked = execPending.any { x -> x.at < e.at || (x.at == e.at && x.key < e.key) }
                if (blocked) { state.orderAssumed++; break }
                placedTurns.remove(e); e.cancel()
                if (realClock && e.id?.startsWith("late$SEP") == true) state.orderAssumed++
                gate.enqueue(e.run)
            }
        }
        private fun place(id: String, run: () -> Unit): Boolean {
            if (whatIf && state.diverged) {
                if (realClock && id.startsWith("late$SEP")) state.orderAssumed++
                return false
            }
            val q = turnsBy[id]; val t = q?.firstOrNull()
            // a turn the recording does not have, while the replay follows it: it came after the recorded run ended (or never)
            if (t == null) { place(maxOf(clock.now(), runEndMs ?: 0L), Double.POSITIVE_INFINITY, run, id); return true }
            if (!fits(t, clock.now())) return false
            q.removeFirst()
            val at = num(t["atMs"])!!; val sq = dbl(t["seq"])!!
            if (clock.curKey == sq && clock.now() == at) { gate.claim(); run(); return true }
            place(at, sq, run, id)
            return true
        }
        private fun placeTimer(id: String, at: Long): Pair<Long, Double>? {
            if (id == "wall" || id.endsWith("\u0002wall")) {
                val wf = num(recording["wallFiredAtMs"]); val wl = num(recording["wallLimitMs"])
                if (whatIf && wf != null && wl != null && at == wl) return wf to (dbl(recording["wallFiredSeq"]) ?: Double.POSITIVE_INFINITY)
                if (whatIf) { val first = timerTurnAt[at]; return at to (if (first == null) Double.POSITIVE_INFINITY else first - 0.5) }
                return null
            }
            if (whatIf && state.diverged) return null
            val t = turnsBy[id]?.firstOrNull() ?: return null
            // (only a turn that was this timer firing: one that a stop or a settling executor ended early was not)
            if (t["timer"] != true || !fits(t, at)) return null
            return num(t["atMs"])!! to dbl(t["seq"])!!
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
        private fun fireCancel() { if (cancelAt == null || cancelDone) return; cancelDone = true; cancel("replayed cancellation") }

        // real-clock recordings: the attempts whose recorded reports may still be due when the what-if's run ends
        private class LateWatch(val pendingReports: LinkedHashMap<Map<*, *>, () -> Unit>, val report: (Map<*, *>) -> Unit)
        private val lateWatch = ArrayList<LateWatch>()

        /** Plays one recorded attempt back on the clock (timeline-replay.js play). */
        private suspend fun play(a: Map<*, *>, node: Map<*, *>, ctx: ExecContext, k: String): Any? {
            val d = CompletableDeferred<Any?>()
            val sig = ctx.signal
            var done = false
            val aid = "${a["nodeId"]}$SEP${(a["branch"] as? String) ?: ""}$SEP${a["attemptNumber"]}"
            val settledAt = num(a["settledAtMs"])
            val observedUntil = settledAt ?: runEndMs ?: num(a["endedAtMs"]) ?: 0L
            val reports = GraphRunnerMaps.of(a["reports"])
            @Suppress("UNCHECKED_CAST")
            val report: (Map<*, *>) -> Unit = { r -> ctx.reportUsage((r["usage"] as? Map<String, Any?>) ?: emptyMap()) }
            fun finishChild() { num(a["childSteps"])?.let { ctx.addChildSteps?.invoke(it) }; @Suppress("UNCHECKED_CAST") (a["subloop"] as? Map<String, Any?>)?.let { ctx.note?.invoke(it) } }
            val abortSeq = num(a["abortSeq"]); val settleSeq = num(a["settleSeq"])
            // the executor settled before its signal aborted (or was never aborted): that end is its own
            val ownEnd = settledAt != null && (abortSeq == null || (settleSeq ?: Long.MAX_VALUE) < abortSeq)
            val settle = {
                if (!done) {
                    done = true
                    finishChild()
                    if (a["raisedAtMs"] != null && a["outcome"] == "SUCCEEDED") {
                        val s = stepsBy[k]?.removeFirstOrNull()
                        if (s != null) d.complete(s["output"])
                        else if ((a["counted"] as? Map<*, *>)?.get("error") != null) d.complete("")
                        else { val m = "replay: no recorded output left for node '${a["nodeId"]}'"; divergence(m); d.completeExceptionally(Gateway.ReplayDivergenceError(m)) }
                    } else if (a["raisedAtMs"] != null) d.completeExceptionally(rebuildError(a["error"] as? Map<*, *>))
                    else d.completeExceptionally(AbortError("aborted"))
                }
            }
            fun own(r: Map<*, *>) = r["afterAbort"] != true || ownEnd
            val pendingReports = LinkedHashMap<Map<*, *>, () -> Unit>()
            for (r in reports) if (own(r)) { var c: () -> Unit = {}; c = keyed(num(r["atMs"]) ?: 0L, dbl(r["seq"])) { pendingReports.remove(r); report(r) }; pendingReports[r] = c }
            if (whatIf && realClock) lateWatch.add(LateWatch(pendingReports, report))
            if (ownEnd) keyed(settledAt!!, dbl(a["settleSeq"])) { settle() }
            // a recorded timeout happens where it was recorded, in both modes (it does not depend on the budget)
            turnsBy["timeout$SEP$aid"]?.firstOrNull()?.let { to -> keyed(num(to["atMs"])!!, dbl(to["seq"]), "timeout") { if (!done && !sig.aborted) ctx.timeoutNow?.invoke() } }
            // what-if: the recording stopped seeing an attempt that had not settled when the recorded run ended
            if (whatIf && settledAt == null) keyed(observedUntil, Double.POSITIVE_INFINITY) { clock.endOfInstant { if (!done) markBeyond(info(a["nodeId"], a["branch"], "an attempt the recorded run stopped watching before it settled")) } }
            // the recording cut this attempt off where the what-if does not: under this budget it runs on, and how it ended is not recorded
            val abortedAt = num(a["abortedAtMs"])
            if (whatIf && a["endedBy"] != null && abortedAt != null && !ownEnd) keyed(abortedAt, dbl(a["abortSeq"])) {
                if (!done && !sig.aborted) needs(info(a["nodeId"], a["branch"], "an attempt the recorded run cut off")) { !done && !sig.aborted }
            }
            val onAbort = onAbort@{
                val tau = clock.now()
                val recAbort = num(a["abortSignalAtMs"]) ?: abortedAt
                val reason = sig.reason
                val cause = if (reason is TimeoutError) "timeout" else if (reason == "wall-clock budget exhausted") "wall" else "cancel"
                val recCause = when (a["endedBy"]) { "wall" -> "wall"; "cancel" -> "cancel"; else -> if (a["outcome"] == "TIMED_OUT") "timeout" else null }
                // the recorded cut itself: while the what-if follows the recorded timeline, or at the recorded time on a virtual clock
                val sameCut = abortSeq != null && recAbort != null && (!state.diverged || (!realClock && tau == recAbort && recCause == cause))
                if (whatIf && !sameCut) {
                    diverge()
                    if (done) return@onAbort
                    val where = "'${a["nodeId"]}'${if (a["branch"] != null) " (branch '${a["branch"]}')" else ""}"
                    if (a["childSteps"] != null || a["subloop"] != null) { unanswerable("CUT_UNKNOWN", "what-if depends on how the subloop child at $where would have ended if stopped at $tau ms${if (recAbort == null) "" else " instead of $recAbort ms"}: its spend at that point is not in the recording"); return@onAbort }
                    val need = minOf(settledAt ?: Long.MAX_VALUE, tau + graceMs)
                    if (need > observedUntil) { unanswerable("CUT_UNKNOWN", "what-if depends on what $where did until $need ms (stopped at $tau ms, with the $graceMs ms grace window), but the recording saw it only until $observedUntil ms"); return@onAbort }
                    state.runOnCuts++
                    if (runOn) {
                        for (r in reports) if (!own(r)) keyed(num(r["atMs"]) ?: tau, dbl(r["seq"])) { report(r) }
                        if (!ownEnd && settledAt != null) keyed(settledAt, dbl(a["settleSeq"])) { settle() }
                        return@onAbort
                    }
                    // 'upperBound' (the default): charged everything the recorded call reported, at once, its cost then unknown
                    ctx.cutUnknown?.invoke("what '${a["nodeId"]}' spent after it was stopped at $tau ms is not in the recording (at most what the whole recorded call reported, which is charged)", realClock)
                    for (r in reports) {
                        val c = pendingReports.remove(r)
                        if (c != null) { c(); report(r) } else if (!own(r)) report(r)
                    }
                    // a typed tool call that reported no tool calls counts one when stopped without a report: at least that
                    if (node["category"] == "TYPED_TOOL") {
                        val tc = reports.mapNotNull { (it["usage"] as? Map<*, *>)?.get("toolCalls") }
                        val sum = tc.sumOf { x -> val v = (x as? Number)?.toDouble(); if (v != null && v >= 0 && v == Math.floor(v)) v.toLong() else 0L }
                        if (tc.isNotEmpty() && sum < 1) ctx.reportUsage(linkedMapOf("toolCalls" to 1 - sum))
                    }
                    if (!ownEnd && settledAt != null) keyed(settledAt, dbl(a["settleSeq"])) { settle() }
                    return@onAbort
                }
                // the rest of the attempt as recorded: its reports after the stop, and its end
                for (r in reports) if (!own(r)) keyed(num(r["atMs"]) ?: tau, dbl(r["seq"])) { report(r) }
                if (!ownEnd && settledAt != null) keyed(settledAt, dbl(a["settleSeq"])) { settle() }
            }
            sig.onAbort { onAbort() }
            return d.await()
        }

        private suspend fun missing(node: Map<*, *>, ctx: ExecContext): Any? {
            val m = "replay: no recorded output left for node '${node["nodeId"]}'"
            if (!whatIf) { divergence(m); throw Gateway.ReplayDivergenceError(m) }
            val refuse = { unanswerable("CUT_UNKNOWN", "what-if depends on what '${node["nodeId"]}'${if (ctx.branch != null) " (branch '${ctx.branch}')" else ""}, an attempt the recorded run never made, did in the $graceMs ms grace window after it was stopped at ${clock.now()} ms") }
            if (ctx.signal.aborted) { refuse(); awaitCancellation() }
            ctx.signal.onAbort { refuse() }
            needs(info(node["nodeId"], ctx.branch, "an attempt the recorded run never made")) { !ctx.signal.aborted }
            awaitCancellation()
        }

        private suspend fun serve(node: Map<*, *>, ctx: ExecContext): Any? {
            val k = keyOf(node["nodeId"], ctx.branch)
            val a = attemptsBy[k]?.removeFirstOrNull()
            if (!whatIf && ctx.signal.aborted && a == null) throw AbortError("aborted")
            if (a == null) return missing(node, ctx)
            lastServed[k] = a
            val rem = a["remaining"] as? Map<*, *>
            if (whatIf && rem != null && !sameCarve(ctx.remaining, rem, a["childStop"] as? Map<*, *>)) {
                val now = CARVE_KEYS.associateWith { ctx.remaining[it] }
                unanswerable("SUBLOOP_CARVE", "what-if depends on how the subloop child at '${node["nodeId"]}' would have run on a different budget carve (${Js.stringify(now)} instead of the recorded ${Js.stringify(rem)}); the recording holds only the child run it made")
                awaitCancellation()
            }
            return play(a, node, ctx, k)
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

        private fun sigOf(r: Map<*, *>, branch: Any?) = listOf(r["kind"], r["reason"], r["dimension"], r["nodeId"], (branch as? String)?.ifEmpty { null })

        val timeline = object : GraphRunner.Timeline {
            override val recordedTimeouts = true
            override fun attach(counts: () -> Pair<Int, Int>, probe: () -> Map<String, Any?>) { state.probe = probe }
            override fun checked() { if (cancelAt != null && !cancelDone && (!whatIf || !state.diverged) && cancelSeq != null && gate.n + 1 == cancelSeq) fireCancel() }
            override fun until(kind: String, nodeId: String, branch: String?): (suspend () -> Unit)? {
                val key = "$kind\u0001${keyOf(nodeId, branch)}"
                val c = checksBy[key]?.removeFirstOrNull()
                lastCheck[key] = c; lastCheckOf[branch ?: ""] = c
                return waitFor(num(c?.get("atMs")), dbl(c?.get("seq")))
            }
            override fun attemptStart(nodeId: String, branch: String?): (suspend () -> Unit)? {
                val a = attemptsBy[keyOf(nodeId, branch)]?.firstOrNull()
                return waitFor(num(a?.get("startedAtMs")), dbl(a?.get("startSeq")))
            }
            override fun stopped(r: Map<String, Any?>, branch: String?) {
                if (!whatIf || state.diverged || (r["kind"] != "budget" && r["kind"] != "cap")) return
                val x = recStops.removeFirstOrNull()
                if (x == null || num(x["atMs"]) != clock.now() || sigOf(x, x["branch"]) != sigOf(r, branch)) { diverge(); return }
                // a stop the recorded run made right after a check point is the same stop only right after that check point
                val xs = num(x["seq"])!!
                if ((xs - 1) in checkSeqs && num(lastCheckOf[branch ?: ""]?.get("seq")) != xs - 1) diverge()
            }
            override fun passed(kind: String, nodeId: String, branch: String?) {
                if (!whatIf || state.diverged) return
                val c = lastCheck["$kind\u0001${keyOf(nodeId, branch)}"] ?: return
                if (num(c["seq"])?.let { it in stopAfter } == true) diverge()
            }
            override fun wallFired() {
                if (!whatIf || state.diverged) return
                if (!(recording["wallLimitMs"] != null && num(recording["wallFiredAtMs"]) == clock.now() && clock.curKey == dbl(recording["wallFiredSeq"]))) diverge()
            }
            override fun end(): (suspend () -> Unit)? {
                if (!whatIf) return waitFor(runEndMs, Double.POSITIVE_INFINITY)
                if (!state.diverged || !realClock) return null
                var any = false
                for (w in lateWatch) for ((r, c) in w.pendingReports.entries.toList()) if ((num(r["atMs"]) ?: 0L) <= clock.now() && r["late"] == true) { c(); w.pendingReports.remove(r); w.report(r); any = true; state.orderAssumed++ }
                for (e in placedTurns.toList()) if (e.id?.startsWith("late$SEP") == true && e.at <= clock.now()) { e.cancel(); placedTurns.remove(e); gate.enqueue(e.run); any = true; state.orderAssumed++ }
                return if (any) ({ gate.turn("end") }) else null
            }
        }

        val replayWall: AbortSignal? = if (whatIf) null else wall

        fun started() {
            // a recorded cancel happens where it happened (its time and sequence number), in both modes
            if (cancelAt != null) keyed(cancelAt, dbl(recording["cancelSeq"]), "cancel") { fireCancel() }
            // replay: the recorded wall-clock deadline fires when it fired live
            val wf = num(recording["wallFiredAtMs"])
            if (!whatIf && wf != null) keyed(wf, dbl(recording["wallFiredSeq"]), "wall") { wall.abort("wall") }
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
            if (action == "retry" || action == "fail") {
                kotlinx.coroutines.suspendCancellableCoroutine<Unit> { cont -> keyed(num(dq["atMs"]) ?: clock.now(), dbl(dq["seq"]), "decision") { if (cont.isActive) cont.resume(Unit) {} } }
                return action
            }
            if (action == "stopped") {
                val fire = {
                    if (openDecision === mine) {
                        if (whatIf) needs(info(request["nodeId"], null, "a decision nobody answered in the recorded run")) { openDecision === mine }
                        else wall.abort("wall")
                    }
                }
                val t = num(dq["atMs"])
                if (t != null) keyed(t, dbl(dq["seq"]), "decision") { fire() } else fire()
            }
            awaitCancellation()
        }

        val tierOf: (Map<*, *>) -> String? = { node -> (recording["tiers"] as? Map<*, *>)?.get(node["nodeId"]) as? String }

        val pricingBook: Pricing.PricingBook? = (recording["pricing"] as? Map<*, *>)?.let { p ->
            fun mp(x: Any?) = (x as Map<*, *>).let { Pricing.ModelPricing(Pricing.PricingBook.rate(it["centsPer1kInput"], "centsPer1kInput"), Pricing.PricingBook.rate(it["centsPer1kOutput"], "centsPer1kOutput")) }
            Pricing.PricingBook((p["byModel"] as? Map<*, *>).orEmpty().entries.associate { (k, v) -> k as String to mp(v) }, p["fallback"]?.let(::mp) ?: Pricing.CONSERVATIVE_DEFAULT_PRICING, p["currency"] as? String ?: "USD")
        }

        private val hooks = recording["hooks"] as? Map<*, *> ?: emptyMap<String, Any?>()

        /** A recorded host answer: when the live hook answered asynchronously, it answers when the recorded run had its
         *  answer (a suspension; the engine then observes it in a turn of its own, placed where the recording has it). */
        private suspend fun <T> answer(async: Boolean, turn: Map<*, *>?, fn: () -> T): T {
            if (!async) return fn()
            val t = num(turn?.get("atMs"))
            if (t != null && t > clock.now()) kotlinx.coroutines.suspendCancellableCoroutine<Unit> { cont -> keyed(t, (dbl(turn?.get("seq")) ?: 0.0) - 0.5, "hook") { if (cont.isActive) cont.resume(Unit) {} } }
            else kotlinx.coroutines.yield()
            return fn()
        }
        private fun aidOf(a: Map<*, *>) = "${a["nodeId"]}$SEP${(a["branch"] as? String) ?: ""}$SEP${a["attemptNumber"]}"

        val authorize: (suspend (Map<*, *>, Map<String, Any?>) -> Boolean)? = if (hooks["authorize"] == true) { node, ctx ->
            val c = checksBy["auth\u0001${keyOf(node["nodeId"], ctx["branch"])}"]?.removeFirstOrNull()
            if (c == null) true
            else answer(c["async"] == true, if (c["async"] == true) authTurns["auth$SEP${node["nodeId"]}$SEP${(ctx["branch"] as? String) ?: ""}"]?.removeFirstOrNull() else null) {
                if (c["error"] != null) throw IllegalStateException(c["error"] as String)
                c["ok"] == true
            }
        } else null

        val tokenCounter: (suspend (Map<*, *>, Map<String, Any?>, Any?) -> Map<String, Any?>?)? = if (hooks["tokenCounter"] == true) { node, input, _ ->
            val a = lastServed[keyOf(node["nodeId"], input["branch"])]
            val c = a?.get("counted") as? Map<*, *>
            if (c == null) null
            else answer(c["async"] == true, turnsBy["count$SEP${aidOf(a)}"]?.firstOrNull()) {
                if (c["error"] != null) throw IllegalStateException(c["error"] as String)
                @Suppress("UNCHECKED_CAST") (c["result"] as? Map<String, Any?>)
            }
        } else null

        val onStep: (suspend (Map<String, Any?>) -> Unit)? = if (hooks["onStep"] == true) { step ->
            val a = lastServed[keyOf(step["nodeId"], step["branch"])]
            if (a?.get("onStepAsync") == true) answer(true, turnsBy["onStep$SEP${aidOf(a)}"]?.firstOrNull()) { }
        } else null

        /** After the run finished: missing information it needed and still needed then. */
        fun settle() { for ((i, still) in pending) if (still()) { markBeyond(i); break } }
    }
}
