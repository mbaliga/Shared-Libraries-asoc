package com.asystemofcells.loop.engine

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.async
import kotlinx.coroutines.cancel
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlin.coroutines.resume
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlin.coroutines.ContinuationInterceptor

/**
 * Executes a LoopDefinition v2 graph (port of web/loop-engine/graph-runner.js; LOOP_ENGINEERING_SPEC_V2.1 §4, §5,
 * §17, §18). Pure orchestration over host executors: every stop (cancel, budget, cap, failure) is a normal result,
 * never a thrown error. The behaviour (budgets before dispatch, after each receipt and between retries; the wall clock
 * raced against the in-flight attempt; retries gated on failure class and idempotency; grace windows; token fork/join
 * with per-branch budget shares; bounded subloops; rounds) is documented in graph-runner.js and pinned by the corpus.
 */
class GraphRunner(
    val executors: Map<String, Executor> = emptyMap(),
    val gatewayPolicy: Gateway.Policy = Gateway.ConditionPolicy,
    val tokenCounter: (suspend (Map<*, *>, Map<String, Any?>, Any?) -> Map<String, Any?>?)? = null,
    val now: () -> Long = System::currentTimeMillis,
    val cancelGraceMs: Long = 25,
    val pricingBook: Pricing.PricingBook? = null,
    val tierOf: ((Map<*, *>) -> String?)? = null,
    val maxParallel: Int? = null,
    val resolveSubloop: (suspend (String, Map<String, Any?>) -> Any?)? = null,
    /** clock.js: every wait of the run (timeouts, the wall deadline, backoff, grace windows, the periodic yield) on this
     *  clock; a [VirtualClock] in replay, the what-if and deterministic tests. Its now() replaces [now]. */
    val clock: LoopClock? = null,
) {
    private val clockNow: () -> Long = if (clock != null) ({ clock.now() }) else now
    private suspend fun sleepOn(ms: Long, signal: AbortSignal?) { if (clock != null) clock.sleep(ms, signal) else sleepFor(ms, signal) }

    /** An engine timer (graph-runner.js #engineTimer): [fn] after [ms]; on a VirtualClock a replay may place it where the
     *  recorded turn [id] happened. Returns a cancel. */
    private fun engineTimer(gate: TurnGate, ms: Long, id: String?, tag: String?, scope: CoroutineScope, fn: () -> Unit): () -> Unit {
        if (clock is VirtualClock) {
            val at = clock.now() + maxOf(0L, ms)
            val pl = if (id != null) gate.timerPlacer?.invoke(id, at) else null
            return if (pl != null) clock.timerAt(pl.first, VirtualClock.PRIO_EXEC, tag, pl.second, fn) else clock.timerAt(at, VirtualClock.PRIO_ENGINE, tag, null, fn)
        }
        if (clock != null) return clock.timer(maxOf(0L, ms), tag, fn)
        val j = scope.launch { delay(maxOf(0L, ms)); fn() }
        return { j.cancel() }
    }

    /** Starts a wait that calls [wake] in the turn [id] after [ms], or when [signal] aborts first (at once for a delay that
     *  is not positive): backoff and grace windows. Returns stop(): the wait is no longer needed. */
    private fun gatedSleepStart(gate: TurnGate, ms: Long, signal: AbortSignal?, id: String, scope: CoroutineScope, wake: () -> Unit): () -> Unit {
        var done = false; var cancel: () -> Unit = {}; var rm: (() -> Unit)? = null
        val stop = { done = true; cancel(); rm?.invoke(); Unit }
        fun go(timer: Boolean) { if (done) return; stop(); gate.observe(id, timer) { wake() } }
        if (ms <= 0 || signal?.aborted == true) { go(false); return stop }
        cancel = engineTimer(gate, ms, id, null, scope) { go(true) }
        rm = signal?.onAbort { go(false) }
        return stop
    }
    private suspend fun gatedSleep(gate: TurnGate, ms: Long, signal: AbortSignal?, id: String, scope: CoroutineScope) {
        val d = CompletableDeferred<Unit>()
        val stop = gatedSleepStart(gate, ms, signal, id, scope) { d.complete(Unit) }
        try { d.await() } finally { stop() }
    }

    /** A host hook: its answer as is when it did not suspend; else observed in the turn [id] (an asynchronous answer).
     *  Returns (answer, whether it was asynchronous). */
    private suspend fun <T> hook(gate: TurnGate, scope: CoroutineScope, id: String, block: suspend () -> T): Pair<T, Boolean> {
        val d = scope.async(start = CoroutineStart.UNDISPATCHED) { block() }
        if (d.isCompleted) return d.await() to false
        val r = runCatching { d.await() }
        gate.turn(id)
        return r.getOrThrow() to true
    }
    companion object {
        val EXTERNAL_SIDE_EFFECTS = setOf("PERSISTENT_LOCAL", "EXTERNAL_VISIBLE", "DESTRUCTIVE")
        private val WAITING = setOf("HUMAN_DECISION", "WAIT_EVENT_GATE")
        const val YIELD_EVERY_HOPS = 64
        const val DEFAULT_MAX_PARALLEL = 4

        fun resolveExecutorKey(node: Map<*, *>, executors: Map<String, *>): String? {
            val impl = node["implementation"] as? Map<*, *>
            for (k in listOf(node["nodeId"], impl?.get("capabilityId"), impl?.get("slotId"), impl?.get("subloopDefinitionRef"), node["category"])) {
                if (k is String && k.isNotEmpty() && executors[k] != null) return k
            }
            return null
        }

        /** Back edges of a depth-first walk from the start node (edges in definition order). */
        fun backEdgesOf(def: Map<*, *>): Set<Any?> {
            val out = LinkedHashMap<Any?, MutableList<Map<*, *>>>()
            for (e in maps(def["edges"])) out.getOrPut(e["fromNodeId"]) { ArrayList() }.add(e)
            val back = HashSet<Any?>(); val state = HashMap<Any?, Int>()
            val stack = ArrayList<Pair<Any?, IntArray>>()
            stack.add(def["startNodeId"] to intArrayOf(0)); state[def["startNodeId"]] = 1
            while (stack.isNotEmpty()) {
                val top = stack.last()
                val es = out[top.first].orEmpty()
                if (top.second[0] >= es.size) { state[top.first] = 2; stack.removeAt(stack.size - 1); continue }
                val e = es[top.second[0]++]
                val st = state[e["toNodeId"]]
                if (st == 1) back.add(e["edgeId"]) else if (st == null) { state[e["toNodeId"]] = 1; stack.add(e["toNodeId"] to intArrayOf(0)) }
            }
            return back
        }

        /** Accumulates reportUsage calls of one attempt (graph-runner.js mergeUsage). */
        fun mergeUsage(acc: Map<String, Any?>?, u: Map<String, Any?>): MutableMap<String, Any?> {
            val out = LinkedHashMap<String, Any?>(acc ?: emptyMap())
            // token counts must be non-negative integers (graph-runner.js mergeUsage): a fractional, negative, string or non-finite
            // count is rejected (LOOP-USAGE-INVALID), never added, truncated or dropped silently; the attempt is then not measured
            val bad = ArrayList<String>()
            for (k in listOf("tokensIn", "tokensOut")) {
                val v = u[k]
                val issue = Budget.tokenCountIssue(v)
                if (issue != null) bad.add("$k ${if (v is String) Js.stringify(v) else Js.toStringValue(v)} is $issue")
                else if (v is Number) out[k] = ((out[k] as? Number)?.toLong() ?: 0L) + v.toLong()
            }
            // tool-call counts get the same check: a rejected count is never added or truncated, and the tool-call count becomes
            // unknown, so a toolCalls cap fails closed (toolCallsInvalid)
            val tcV = u["toolCalls"]
            val tcBad = Budget.tokenCountIssue(tcV)?.let { "toolCalls ${if (tcV is String) Js.stringify(tcV) else Js.toStringValue(tcV)} is $it" }
            if (tcBad != null) bad.add(tcBad) else if (tcV is Number) out["toolCalls"] = ((out["toolCalls"] as? Number)?.toLong() ?: 0L) + tcV.toLong()
            // passed through from a subloop's child or a replayed recording: a report that was rejected when it was made
            (u["usageInvalid"] as? String)?.takeIf { it.isNotEmpty() }?.let { bad.add(it) }
            if (bad.isNotEmpty()) out["usageInvalid"] = (listOfNotNull(out["usageInvalid"] as? String) + bad).joinToString("; ")
            val tcPass = (u["toolCallsInvalid"] as? String)?.takeIf { it.isNotEmpty() }
            if (tcBad != null || tcPass != null) out["toolCallsInvalid"] = listOfNotNull(out["toolCallsInvalid"] as? String, tcBad, tcPass).joinToString("; ")
            if (u["costKnownZero"] == true && out["costKnownZero"] != false) out["costKnownZero"] = true
            if (u["tier"] != null) out["tier"] = if (out["tier"] == null || out["tier"] == u["tier"]) u["tier"] else "mixed"
            for (k in listOf("provider", "model", "pricingKey")) if (u[k] != null && out[k] == null) out[k] = u[k]
            if (u["measured"] != null) out["measured"] = if (out["measured"] == false) false else Js.truthy(u["measured"])
            if (u["estimated"] != null) out["estimated"] = if (out["estimated"] == false) false else u["estimated"]
            val cu = u["costUnknown"]
            if (cu is String && cu.isNotEmpty() && out["costUnknown"] == null) out["costUnknown"] = cu
            (u["hosts"] as? List<*>)?.let { h -> out["hosts"] = ((out["hosts"] as? List<*>).orEmpty() + h.map { Js.toStringValue(it) }).distinct() }
            if (u["cost"] != null) {
                val a = out["cost"]; val b = u["cost"]
                out["cost"] = when {
                    a == null -> if (b is Map<*, *>) LinkedHashMap(b) else b
                    a is Number && b is Number -> a.toDouble() + b.toDouble()
                    a is Map<*, *> && b is Map<*, *> && a["currency"] == b["currency"] && Budget.safeInt(a["amountMinor"]) != null && Budget.safeInt(b["amountMinor"]) != null -> {
                        // exact micro-minor amounts add up exactly; the minor amount is their ceiling (D2 rounding ruling)
                        val micro = Budget.moneyMicroOf(a) + Budget.moneyMicroOf(b)
                        linkedMapOf<String, Any?>("amountMinor" to Budget.microToMinor(micro), "currency" to a["currency"]).apply { if (micro % Budget.MICRO_PER_MINOR != 0L) put("microMinor", micro) }
                    }
                    else -> mapOf("unreadable" to true)
                }
            }
            return out
        }

        internal fun maps(x: Any?): List<Map<*, *>> = (x as? List<*>).orEmpty().filterIsInstance<Map<*, *>>()
        /** Separators of turn ids: fields of an id, and the prefix of a subloop child's turns (not its parent's). */
        const val SEP = "\u0001"
        const val SUB = "sub\u0002"
        private fun posInt(x: Any?): Int? = (x as? Number)?.toDouble()?.let { if (it == Math.floor(it) && it >= 1) it.toInt() else null }
    }

    /** Run-state hooks a driver supplies; without one there is nobody to ask, so a decision is 'fail'. */
    interface Control {
        fun enter(to: String, description: String, nodeId: String? = null, metadata: Map<String, Any?>? = null) {}
        suspend fun checkpoint() {}
        fun isCancelled(): Boolean = false
        /** 'retry' | 'fail' | 'cancelled' | 'stopped' */
        suspend fun decide(request: Map<String, Any?>, signal: AbortSignal?): String = "fail"
    }
    object DefaultControl : Control

    class Options(
        val hardCap: Int = 24,
        val params: Map<String, Any?> = emptyMap(),
        val budget: Map<*, *>? = null,
        val onStep: (suspend (Map<String, Any?>) -> Unit)? = null,
        val signal: AbortSignal? = null,
        val control: Control = DefaultControl,
        val emit: (String, Map<String, Any?>) -> Unit = { _, _ -> },
        val authorize: (suspend (Map<*, *>, Map<String, Any?>) -> Boolean)? = null,
        val visitCap: Long? = null,
        val nodeVisitCap: Long? = null,
        val idempotencyKeyBase: String = "run",
        val pricingBook: Pricing.PricingBook? = null,
        val tierOf: ((Map<*, *>) -> String?)? = null,
        val budgetPool: UsageMeter.BudgetPool? = null,
        val maxParallel: Int? = null,
        val resolveSubloop: (suspend (String, Map<String, Any?>) -> Any?)? = null,
        val subloopDepth: Int = 0,
        val subloopDepthLimit: Int = Int.MAX_VALUE,
        /** Replay only (runtime-12): aborts where the recorded run's wall clock stopped it; the live wall clock is then off. */
        val replayWall: AbortSignal? = null,
        /** Timeline replay (TimelineReplay.kt): the recorded run's check points and attempt starts to wait for. */
        val timeline: Timeline? = null,
        /** How far the run has got (check points, attempts), for a driver that records where a cancel came. */
        val observe: ((() -> Pair<Int, Int>) -> Unit)? = null,
        /** The run's turns and event sequence ([TurnGate], wave-2 fix 5), shared with subloop children. */
        val gate: TurnGate? = null,
        /** The prefix of this run's turn ids (a subloop child's are not its parent's). */
        val turnScope: String = "",
    )

    /** The runner's hooks for a timeline replay (timeline-replay.js `timeline`). A hook returns null when no wait is
     *  needed: an extra suspension would reorder concurrent branches at the same instant. */
    interface Timeline {
        val recordedTimeouts: Boolean
        fun attach(counts: () -> Pair<Int, Int>, probe: () -> Map<String, Any?>)
        fun checked()
        fun until(kind: String, nodeId: String, branch: String?): (suspend () -> Unit)?
        fun attemptStart(nodeId: String, branch: String?): (suspend () -> Unit)?
        /** wave-2 fix 5: the run's gate (its turns are placed by the replay). */
        fun attachGate(gate: TurnGate) {}
        /** A token stopped (a what-if tells its own stops from the recorded ones). */
        fun stopped(r: Map<String, Any?>, branch: String?) {}
        /** A check point passed without a stop. */
        fun passed(kind: String, nodeId: String, branch: String?) {}
        /** The wall-clock deadline fired. */
        fun wallFired() {}
        /** The run is about to end: a wait first, or null. */
        fun end(): (suspend () -> Unit)? = null
    }

    /** One attempt record (LoopRun.nodeAttempts before serialization). */
    class Attempt(
        val nodeId: String, val attemptNumber: Int, val startedAtMs: Long, val nodeCategory: Any?,
        var outcome: String? = null, var endedAtMs: Long? = null, val idempotencyKeyUsed: String?, val sideEffectClass: Any?,
        var dispatched: Boolean = true, var settled: Boolean = true, var charge: UsageMeter.Charge? = null,
        /** 'cancel' | 'wall' when a stop cut the attempt off; the error it raised otherwise ([errorRecord]). */
        var endedBy: String? = null, var error: Map<String, Any?>? = null,
    ) {
        // the attempt's timeline on the run's clock (absolute): see graph-runner.js #attempt
        var branch: String? = null
        var raisedAtMs: Long? = null
        var abortedAtMs: Long? = null
        var settledAtMs: Long? = null
        val reports = ArrayList<Map<String, Any?>>()
        var counted: Map<String, Any?>? = null
        var remaining: Map<String, Any?>? = null
        var childSteps: Long? = null
        var childStop: Map<String, Any?>? = null
        var subloop: Map<String, Any?>? = null
        internal var isAborted: (() -> Boolean)? = null
        // wave-2 fix 5: the run's event sequence numbers, the attempt's id in turn ids
        var startSeq: Long? = null
        var abortSeq: Long? = null
        var abortSignalAtMs: Long? = null
        var settleSeq: Long? = null
        var onStepAsync = false
        internal var aid: String = ""
        internal var lateN = 0
        internal var cutUnknown: Pair<String, Boolean>? = null
    }

    /** The result of a run (GraphRunResult). [steps] are JSON-shaped maps. */
    class Result(
        val steps: List<MutableMap<String, Any?>>,
        val stop: Map<String, Any?>,
        val totalTokensIn: Long?, val totalTokensOut: Long?,
        val totalCost: Double, val totalCostMinor: Long, val currency: String?, val costUnknown: String?,
        /** The exact known spend in micro-minor units ([totalCostMinor] is its ceiling). */
        val totalCostMicro: Long,
        val usage: Map<String, Any?>, val attemptCharges: List<UsageMeter.Charge>, val toolCalls: Long, val elapsedMs: Long,
        val attempts: List<Attempt>, val verifierResults: Map<String, Any?>, val outputs: Map<String, Any?>, val limits: Budget.Limits,
        val visits: Map<String, Int>, val totalVisits: Int, val hookErrors: List<Map<String, Any?>>,
        /** The clock reading the run started at and its check points (absolute), for the recording. */
        val runStartMs: Long = 0, val checks: List<Map<String, Any?>> = emptyList(), val wallFiredAtMs: Long? = null,
        /** wave-2 fix 5: every budget or cap stop decision; when the wall deadline fired (sequence number), its limit;
         *  every engine turn of the run ({ id, atMs, seq, timer? }). */
        val budgetStops: List<Map<String, Any?>> = emptyList(), val wallFiredSeq: Long? = null, val wallLimitMs: Long? = null,
        val turns: List<Map<String, Any?>>? = null,
    ) {
        val stoppedBecause: String get() = stop["reason"] as String
        val reachedEnd: Boolean get() = stop["kind"] == "end"
        val finalOutput: Any? get() = if (steps.isEmpty()) "" else steps.last()["output"]

        /** The shape ledger.js / the corpus read (steps, stoppedBecause, currency, totalCostMinor, attemptCharges). */
        fun toJson(): Map<String, Any?> = linkedMapOf(
            "steps" to steps, "stoppedBecause" to stoppedBecause, "reachedEnd" to reachedEnd, "stop" to stop,
            "totalTokensIn" to totalTokensIn, "totalTokensOut" to totalTokensOut, "totalCost" to totalCost, "totalCostMinor" to totalCostMinor, "totalCostMicro" to totalCostMicro,
            "currency" to currency, "costUnknown" to costUnknown, "usage" to usage, "attemptCharges" to attemptCharges.map { it.toJson() },
            "toolCalls" to toolCalls, "elapsedMs" to elapsedMs, "visits" to visits, "totalVisits" to totalVisits,
        )
    }

    /** A branch's share of the budget at a fork. */
    private class Share(val lim: Map<String, Long?>) {
        val used = linkedMapOf("steps" to 0L, "tokens" to 0L, "costMinor" to 0L, "toolCalls" to 0L)
        var costMicro = 0L
        fun charge(c: UsageMeter.Charge) {
            used["tokens"] = used["tokens"]!! + (c.tokensIn ?: 0) + (c.tokensOut ?: 0)
            if (c.cost.state == "priced") { costMicro += Budget.costMicroOf(c.cost); used["costMinor"] = Budget.microToMinor(costMicro) }
            used["toolCalls"] = used["toolCalls"]!! + c.toolCalls
        }
        fun remaining(): Map<String, Long?> = used.keys.associateWith { k -> lim[k]?.let { maxOf(0L, it - used[k]!!) } }
        fun exhausted(bTokens: Boolean, bCost: Boolean, bTools: Boolean): UsageMeter.Exhausted? {
            for ((k, dim, blocking) in listOf(Triple("steps", "steps", true), Triple("tokens", "tokens", bTokens), Triple("costMinor", "cost", bCost), Triple("toolCalls", "toolCalls", bTools))) {
                val lim = lim[k] ?: continue
                val u = used[k]!!
                if (if (lim == 0L) u > 0 || blocking else u >= lim) return UsageMeter.Exhausted(dim, "this branch's share of the $dim budget is used up")
            }
            return null
        }
    }

    /** One path of control through the graph. */
    private inner class Token(
        val key: String, val isRoot: Boolean, val joinNodeId: String?, val signal: AbortSignal?, val shares: List<Share>,
        val steps: MutableList<MutableMap<String, Any?>>, var transcript: String, var lastOutput: Any?, var lastRole: String?,
        val runCancelled: () -> Boolean,
    ) {
        var joinInput: List<Map<String, Any?>>? = null
        var pick: Gateway.Pick? = null
        /** budgets.rounds per token: a branch starts from its forking token's count; a join takes the highest branch count. */
        var rounds: Long = 1
        fun cancelled(): Boolean = runCancelled() || (!isRoot && signal?.aborted == true)
    }

    /** One human prompt at a time across the tokens of a run; one suspension at a time. */
    private class TokenControl(val base: Control) {
        private var owner: Any? = null
        private var depth = 0
        private val lock = Mutex()
        private var gate: CompletableDeferred<Unit>? = null
        private var waiters = ArrayList<CompletableDeferred<Unit>>()
        private fun wake() { val w = waiters; waiters = ArrayList(); w.forEach { it.complete(Unit) } }
        suspend fun acquire(tok: Any) {
            if (owner === tok) { depth++; return }
            while (owner != null || gate != null) {
                val g = gate
                if (g != null) g.await() else { val d = CompletableDeferred<Unit>(); waiters.add(d); d.await() }
            }
            owner = tok; depth = 1
        }
        fun release(tok: Any) { if (owner !== tok) return; if (--depth <= 0) { owner = null; depth = 0; wake() } }
        suspend fun checkpoint(tok: Any) {
            if (owner != null && owner !== tok) return
            gate?.let { it.await(); return }
            val g = CompletableDeferred<Unit>()
            gate = g
            try { base.checkpoint() } finally { gate = null; g.complete(Unit); wake() }
        }
    }

    private sealed class Race {
        class Value(val v: Any?) : Race()
        class Err(val e: Throwable, val timeout: Boolean = false) : Race()
        object Aborted : Race()
        object Wall : Race()
    }

    /** What one node run ended with (#attempt). */
    private class AttemptRun(
        val output: Any? = null, val durationMs: Long = 0, val attempt: Int = 0, val buf: Buf? = null, val rec: Attempt? = null,
        val cancelled: Boolean = false, val settled: Boolean = true, val wall: Boolean = false, val timedOut: Boolean = false, val message: String? = null,
        val error: Throwable? = null, val notDispatched: Boolean = false, val budget: UsageMeter.Exhausted? = null,
    )
    private class Buf { var u: MutableMap<String, Any?>? = null; var charged = false; var charge: UsageMeter.Charge? = null; var subloop: Map<String, Any?>? = null; var usageErrorRecorded = false }

    private fun stop(kind: String, reason: String, vararg extra: Pair<String, Any?>): MutableMap<String, Any?> =
        LinkedHashMap<String, Any?>().apply { put("kind", kind); put("reason", reason); for ((k, v) in extra) if (v != null) put(k, v) }

    /** Runs [def] toward [objective]. Never throws for a run outcome. */
    suspend fun run(def: Map<*, *>, objective: String, o: Options = Options()): Result {
        val now = clockNow
        val runStart = now()
        fun elapsed() = now() - runStart
        val timeline = o.timeline
        val steps = ArrayList<MutableMap<String, Any?>>()
        val attempts = ArrayList<Attempt>()
        val verifierResults = LinkedHashMap<String, Any?>()
        val visits = LinkedHashMap<String, Int>()
        val outputs = LinkedHashMap<String, Any?>()
        var stepsDone = 0L; var childSteps = 0L
        val book = o.pricingBook ?: pricingBook
        val tierFn = o.tierOf ?: tierOf
        val resolver = o.resolveSubloop ?: resolveSubloop
        var limits = Budget.effectiveLimits(def, o.budget)
        if (limits.currency == null && book?.currency != null) limits = limits.copy(currency = book.currency)
        // a timeline replay keeps the wall limit (its clock is the recorded one); only in-flight cuts come from replayWall
        val wallByClock = o.replayWall == null || timeline != null
        val meter = UsageMeter(if (!wallByClock) limits.copy(wallMs = null) else limits, o.budgetPool, now, runStart) { stepsDone + childSteps }
        val checks = ArrayList<Map<String, Any?>>()
        val budgetStops = ArrayList<Map<String, Any?>>()
        val attemptCharges = ArrayList<UsageMeter.Charge>()
        val stepCharge = java.util.IdentityHashMap<Map<String, Any?>, UsageMeter.Charge>()
        var deprecationWarned = false
        val maxVisits: Long = o.visitCap ?: (o.hardCap * 4L)
        val maxNodeVisits: Long = o.nodeVisitCap ?: (o.hardCap * 2L)
        val runMaxParallel = o.maxParallel?.takeIf { it >= 1 } ?: maxParallel?.takeIf { it >= 1 } ?: DEFAULT_MAX_PARALLEL
        var hops = 0
        val ctl = TokenControl(o.control)
        val hookErrors = ArrayList<Map<String, Any?>>()
        var closed = false
        // the run's own coroutines (attempts, timers, branches) are children of the caller's job, and are cancelled when the
        // run ends (wave-2 fix 5: nothing of a finished run is left on the caller's dispatcher)
        val callerCtx = currentCoroutineContext()
        val scope = CoroutineScope(callerCtx[ContinuationInterceptor]!! + SupervisorJob(callerCtx[Job]))
        // the run's turns and event sequence (TurnGate): shared with subloop children; this turn runs engine work
        val gate = o.gate ?: TurnGate(now, if (clock is VirtualClock) ({ fn -> clock.immediate(fn) }) else ({ fn -> scope.launch { fn() } }))
        gate.claim()
        timeline?.attachGate(gate)
        val turnScope = o.turnScope
        fun late(hook: String, data: Map<String, Any?>) { try { o.emit("hook:late", linkedMapOf<String, Any?>("hook" to hook) + data) } catch (_: Throwable) { } }
        val wallSignal = AbortSignal()
        val replayWall = o.replayWall
        val wallDeadline = if (replayWall == null && clock == null) limits.wallMs?.let { System.currentTimeMillis() + maxOf(0L, it - elapsed()) } else null
        val wallJob: Job? = wallDeadline?.let { d -> scope.launch { delay(maxOf(0L, d - System.currentTimeMillis())); wallSignal.abort("wall") } }
        val wallTimer: (() -> Unit)? = if (replayWall == null && clock != null) limits.wallMs?.let { w -> engineTimer(gate, maxOf(0L, w - elapsed()), "${turnScope}wall", "wall", scope) { wallSignal.abort("wall") } } else null
        if (replayWall != null) { if (replayWall.aborted) wallSignal.abort("wall") else replayWall.onAbort { wallSignal.abort("wall") } }
        // when the wall-clock deadline fired (a replay fires it there: it ends waits, not only attempts in flight)
        var wallFiredAtMs: Long? = null; var wallFiredSeq: Long? = null
        wallSignal.onAbort { wallFiredAtMs = now(); wallFiredSeq = gate.seq(); timeline?.wallFired() }
        fun clockWall() = wallByClock && limits.wallMs != null && elapsed() >= limits.wallMs!!
        fun wallExpired() = if (replayWall?.aborted == true) true else if (clock != null || replayWall != null) clockWall() else limits.wallMs != null && ((wallSignal.aborted && System.currentTimeMillis() >= wallDeadline!!) || elapsed() >= limits.wallMs!!)
        fun safeEmit(type: String, data: Map<String, Any?>) {
            if (closed) { late("emit", mapOf("eventType" to type)); return }
            try { o.emit(type, data); timeline?.checked() } catch (e: Throwable) {
                hookErrors.add(linkedMapOf("hook" to "emit", "eventType" to type, "message" to (e.message ?: e.toString())))
                if (type != "hook:error") try { o.emit("hook:error", linkedMapOf("hook" to "emit", "eventType" to type, "message" to (e.message ?: e.toString()))) } catch (_: Throwable) { }
            }
        }
        fun finish(st: Map<String, Any?>): Result {
            // RunProgress v1 (WP-16): the runner's last event, whatever ended the run
            safeEmit("run:finished", linkedMapOf("stoppedBecause" to st["reason"], "reachedEnd" to (st["kind"] == "end"), "stopKind" to st["kind"], "stepCount" to steps.size, "elapsedMs" to elapsed()))
            closed = true; wallJob?.cancel(); wallTimer?.invoke()
            scope.cancel()
            val ins = steps.mapNotNull { (it["tokensIn"] as? Number)?.toLong() }
            val outs = steps.mapNotNull { (it["tokensOut"] as? Number)?.toLong() }
            return Result(
                steps, st, if (ins.isEmpty()) null else ins.sum(), if (outs.isEmpty()) null else outs.sum(),
                if (limits.currency != null) Budget.toMajor(meter.costMinor, limits.currency!!) else meter.costMinor.toDouble(),
                meter.costMinor, limits.currency, meter.unknownCost, meter.costMicro, meter.summary(), attemptCharges.toList(), meter.toolCalls, elapsed(),
                attempts, verifierResults, outputs, limits, LinkedHashMap(visits), hops, hookErrors, runStart, checks, wallFiredAtMs,
                budgetStops, wallFiredSeq, limits.wallMs, if (turnScope.isNotEmpty()) null else gate.log.filter { !(it["id"] as String).startsWith(SUB) },
            )
        }

        safeEmit("run:started", linkedMapOf("objective" to objective, "nodeCount" to maps(def["nodes"]).size, "hardCap" to o.hardCap))
        val missing = Params.missing(def, objective, o.params)
        if (missing.isNotEmpty()) return finish(stop("params", "missing params: ${missing.joinToString(", ")}"))
        val resolvedObjective = Params.substitute(objective, o.params)
        val nodes = maps(def["nodes"])
        val byId = LinkedHashMap<Any?, Map<*, *>>().apply { for (n in nodes) put(n["nodeId"], n) }
        val startNode = byId[def["startNodeId"]] ?: return finish(stop("invalid", "no start event"))
        val terminals = (def["terminalNodeIds"] as? List<*>).orEmpty().toSet()
        val backEdgeIds = backEdgesOf(def)
        fun runCancelled() = o.signal?.aborted == true || o.control.isCancelled()
        fun declaredTier(node: Map<*, *>): String? = if (tierFn == null) null else try { tierFn(node) } catch (_: Throwable) { null }
        fun isModel(n: Map<*, *>) = n["category"] == "MODEL_INFERENCE"
        fun budgetStopOf(x: UsageMeter.Exhausted, nodeId: String? = null) = stop(
            "budget", Budget.stopReasonFor(x.dimension), "dimension" to x.dimension, "nodeId" to nodeId, "detail" to x.detail,
            "costUnknown" to (if (x.costUnknown) true else null), "pool" to (if (x.pool) true else null), "branch" to x.branch,
        )
        fun snapshot(): Map<String, Any?> = linkedMapOf(
            "steps" to stepsDone + childSteps, "tokens" to meter.tokens,
            "cost" to (if (limits.currency != null) Budget.toMajor(meter.costMinor, limits.currency!!) else meter.costMinor.toDouble()),
            "costMinor" to meter.costMinor, "costKnown" to (meter.unknownCost == null), "toolCalls" to meter.toolCalls, "rounds" to meter.rounds,
            "elapsedMs" to elapsed(), "limits" to limits.toJson(),
        )
        fun check(k: String, nodeId: Any?, tok: Token?, extra: Map<String, Any?>? = null) {
            checks.add(linkedMapOf<String, Any?>("k" to k, "nodeId" to nodeId, "branch" to tok?.key?.ifEmpty { null }, "atMs" to now(), "seq" to gate.seq()).apply { if (extra != null) putAll(extra) })
            timeline?.checked()
        }
        // how far the run has got (check points, attempts): the driver records where a cancel came, a replay re-applies it there
        val counts: () -> Pair<Int, Int> = { checks.size to attempts.size }
        o.observe?.invoke(counts)
        timeline?.attach(counts) {
            linkedMapOf("steps" to stepsDone, "childSteps" to childSteps, "tokensIn" to (if (meter.tokensCounted) meter.tokensIn else null), "tokensOut" to (if (meter.tokensCounted) meter.tokensOut else null),
                "toolCalls" to meter.toolCalls, "costMinor" to meter.costMinor, "costKnown" to (meter.unknownCost == null), "currency" to limits.currency, "elapsedMs" to elapsed())
        }
        fun tokenRemaining(tok: Token): Map<String, Any?> {
            val r = meter.remaining()
            fun mn(a: Any?, b: Long?): Long? { val x = (a as? Number)?.toLong(); return if (x == null) b else if (b == null) x else minOf(x, b) }
            for (s in tok.shares) {
                val sr = s.remaining()
                r["steps"] = mn(r["steps"], sr["steps"]); r["tokens"] = mn(r["tokens"], sr["tokens"]); r["costMinor"] = mn(r["costMinor"], sr["costMinor"]); r["toolCalls"] = mn(r["toolCalls"], sr["toolCalls"])
            }
            if (tok.shares.isNotEmpty()) r["cost"] = if (r["costMinor"] != null && limits.currency != null) linkedMapOf("amountMinor" to r["costMinor"], "currency" to limits.currency) else null
            r["rounds"] = limits.rounds?.let { maxOf(0L, it - tok.rounds) }
            return r
        }
        fun preCheck(node: Map<*, *>, tok: Token, retry: Boolean = false): UsageMeter.Exhausted? {
            val bT = isModel(node); val bC = isModel(node) && declaredTier(node) != "on-device"; val bTool = node["category"] == "TYPED_TOOL"
            meter.exhausted("pre", bT, bC, bTool)?.let { return it }
            for (s in tok.shares) s.exhausted(bT, bC, bTool)?.let { return it.copy(branch = tok.key) }
            val est = linkedMapOf<String, Any?>("nodeId" to node["nodeId"], "category" to node["category"], "tier" to declaredTier(node), "remaining" to tokenRemaining(tok))
            if (retry) est["retry"] = true
            if (tok.key.isNotEmpty()) est["branch"] = tok.key
            return meter.reserve(est)
        }
        fun chargeAttempt(node: Map<*, *>, buf: Buf, rec: Attempt?, extraTokens: Map<String, Any?>? = null, isLate: Boolean = false, tok: Token? = null): UsageMeter.Charge {
            val u: MutableMap<String, Any?>? = buf.u?.let { LinkedHashMap(it) } ?: if (extraTokens != null) LinkedHashMap() else null
            if (extraTokens != null) {
                // the host's token counter is a usage report too: its counts go through the same check
                val mm = mergeUsage(null, linkedMapOf("tokensIn" to extraTokens["tokensIn"], "tokensOut" to extraTokens["tokensOut"]))
                u!!["tokensIn"] = mm["tokensIn"]; u["tokensOut"] = mm["tokensOut"]
                (mm["usageInvalid"] as? String)?.let { bad -> u["usageInvalid"] = listOfNotNull(u["usageInvalid"] as? String, bad).joinToString("; ") }
                if (u["measured"] == null && extraTokens["estimated"] != null) u["measured"] = !Js.truthy(extraTokens["estimated"])
            }
            val invalid = u?.get("usageInvalid") as? String
            if (invalid != null && !buf.usageErrorRecorded) {
                buf.usageErrorRecorded = true
                val err = linkedMapOf<String, Any?>("hook" to "reportUsage", "nodeId" to node["nodeId"], "code" to Budget.USAGE_INVALID_CODE, "registryCode" to "LOOP-USAGE-001", "message" to "usage report rejected: $invalid")
                hookErrors.add(err); safeEmit("hook:error", err)
            }
            val r = Pricing.resolveCost(u, node["category"] as String?, declaredTier(node), book, limits.currency, rec?.dispatched ?: true)
            if (r.deprecated && !deprecationWarned) {
                deprecationWarned = true
                safeEmit("usage:deprecated", linkedMapOf("nodeId" to node["nodeId"], "message" to "reportUsage({cost: number}) is read as major units of the budget currency; report { cost: { amountMinor, currency } } (owner decision D2)"))
            }
            val dispatched = rec?.dispatched ?: true
            val c = UsageMeter.Charge(
                node["nodeId"] as String, rec?.attemptNumber, node["category"] as String?, (u?.get("tokensIn") as? Number)?.toLong(), (u?.get("tokensOut") as? Number)?.toLong(),
                (u?.get("toolCalls") as? Number)?.toLong() ?: (if (node["category"] == "TYPED_TOOL" && dispatched && !isLate) 1L else 0L),
                r.tier, u?.get("provider"), u?.get("model") ?: (node["config"] as? Map<*, *>)?.get("model"), (u?.get("hosts") as? List<*>)?.map { Js.toStringValue(it) } ?: emptyList(),
                r.cost, rec?.outcome, null, isLate, tok?.key?.ifEmpty { null }, invalid, u?.get("toolCallsInvalid") as? String,
            )
            if (!isLate) meter.attempts++
            meter.charge(c)
            // what-if: an upper bound of what a stopped call spent, not a measurement
            val cu = rec?.cutUnknown
            if (!isLate && cu != null) meter.charge(UsageMeter.Charge(node["nodeId"] as String, rec.attemptNumber, node["category"] as String?, null, null, 0L, r.tier, null, null, emptyList(),
                Pricing.StepCost("unknown", reason = cu.first), null, usageInvalid = if (cu.second) "token counts: ${cu.first}" else null, toolCallsInvalid = if (cu.second) "tool calls: ${cu.first}" else null))
            for (s in tok?.shares.orEmpty()) s.charge(c)
            attemptCharges.add(c)
            buf.charge = c; buf.charged = true
            if (rec != null && !isLate) rec.charge = c
            return c
        }

        fun makeToken(parent: Token?, key: String = "", joinNodeId: String? = null, signal: AbortSignal? = o.signal, shares: List<Share> = emptyList()) = Token(
            key, parent == null, joinNodeId, signal, shares, if (parent == null) steps else ArrayList(),
            parent?.transcript ?: "Objective:\n$resolvedObjective\n", parent?.lastOutput ?: "", parent?.lastRole, ::runCancelled,
        ).also { if (parent != null) it.rounds = parent.rounds }

        lateinit var walk: suspend (Token, Map<*, *>, Any?) -> Map<String, Any?>

        suspend fun subloopExec(node: Map<*, *>, tok: Token, key: String?, input: Map<String, Any?>, actx: ExecContext): Any? {
            val childDepth = o.subloopDepth + 1
            val limit = Subloop.depthLimitFor(node, o.subloopDepthLimit)
            if (childDepth > limit) throw SubloopError("subloop at '${node["nodeId"]}' would run at depth $childDepth, above its depth limit of $limit (maxRecursionDepth)", "SUBLOOP_DEPTH")
            val got = Subloop.resolveChild(resolver, node, childDepth)
            if (got == null) {
                if (key != null) return executors[key]!!.execute(node, input, actx)
                throw SubloopError("subloop '${Subloop.subloopRefOf(node)["ref"]}' at '${node["nodeId"]}' could not be resolved", "SUBLOOP_UNRESOLVED")
            }
            val child = got.first
            Subloop.checkChild(node, child)
            val left = tokenRemaining(tok)
            // the recording keeps what this token had left at dispatch (the carve is a function of it)
            val rec = actx.attemptRec
            if (rec != null) rec.remaining = linkedMapOf<String, Any?>().apply { for (k in listOf("steps", "tokens", "costMinor", "toolCalls", "wallMs")) put(k, left[k]) }
            val cb = Subloop.childBudget(node, child, left, limits.currency)
            cb["refused"]?.let { throw BudgetExhaustedError("subloop at '${node["nodeId"]}': $it", "cost") }
            val (cObjective, cParams) = Subloop.childInput(node, resolvedObjective, o.params)
            var basePolicy = gatewayPolicy
            while (basePolicy is Gateway.RecordingPolicy || basePolicy is Gateway.ReplayPolicy) basePolicy = (if (basePolicy is Gateway.RecordingPolicy) basePolicy.innerPolicy else (basePolicy as Gateway.ReplayPolicy).innerPolicy)
            val runner = GraphRunner(executors, basePolicy, tokenCounter, now, cancelGraceMs, book, tierFn, maxParallel, clock = clock)
            val parentPool = o.budgetPool
            val pool = if (parentPool == null) null else object : UsageMeter.BudgetPool {
                override val hasRemaining get() = parentPool.hasRemaining
                override val hasReserve get() = parentPool.hasReserve
                override fun remaining() = parentPool.remaining()
                override fun reserve(estimate: Map<String, Any?>) = parentPool.reserve(estimate + mapOf("subloop" to node["nodeId"], "depth" to childDepth))
            }
            safeEmit("subloop:started", linkedMapOf<String, Any?>("nodeId" to node["nodeId"], "ref" to got.second, "depth" to childDepth).apply { if (tok.key.isNotEmpty()) put("branch", tok.key) })
            val visit = visits[node["nodeId"] as String] ?: 0
            val res = runner.run(child, cObjective, Options(
                o.hardCap, cParams, cb, null, actx.signal, o.control, { type, data -> safeEmit("subloop:event", linkedMapOf("nodeId" to node["nodeId"], "depth" to childDepth, "type" to type, "data" to data)) },
                o.authorize, o.visitCap, o.nodeVisitCap, "${o.idempotencyKeyBase}:${node["nodeId"]}:$visit", null, null, pool, o.maxParallel, resolver, childDepth, limit,
                gate = gate, turnScope = "$SUB$turnScope${node["nodeId"]}$SEP$visit$SEP${actx.attempt}\u0002",
            ))
            val cs = (res.usage["steps"] as? Number)?.toLong() ?: res.steps.size.toLong()
            childSteps += cs
            if (rec != null) { rec.childSteps = cs; rec.childStop = linkedMapOf("kind" to res.stop["kind"], "dimension" to res.stop["dimension"]) }
            actx.reportUsage(Subloop.childUsage(res))
            val state = Subloop.childTerminalState(child, res)
            val info = linkedMapOf<String, Any?>("ref" to got.second, "depth" to childDepth, "runState" to state, "steps" to res.steps.size, "stoppedBecause" to res.stoppedBecause, "totalCostMinor" to res.totalCostMinor, "currency" to res.currency)
            actx.note?.invoke(info)
            safeEmit("subloop:finished", linkedMapOf<String, Any?>("nodeId" to node["nodeId"]) + info)
            val mapped = Subloop.mapChildState(node, state)
            if (mapped == "SUCCEEDED") return Subloop.childOutput(node, res)
            val d = res.stop["detail"] as String?
            val msg = "subloop '${got.second}' ended $state: ${res.stoppedBecause}${if (d != null && !res.stoppedBecause.contains(d)) ": $d" else ""}"
            val se = res.stop["subloopError"] as String?
            if (se != null && mapped !in setOf("FAILED_SIDE_EFFECTS_POSSIBLE", "TARGET_STATE_UNKNOWN", "STOPPED_BUDGET")) throw SubloopError(msg, se, if (mapped in setOf("STOPPED_POLICY", "CANCELLED", "FAILED_SAFE")) mapped else null)
            when (mapped) {
                "STOPPED_BUDGET" -> throw BudgetExhaustedError(msg, (res.stop["dimension"] as String?)?.takeIf { it in Budget.BUDGET_DIMENSIONS })
                "STOPPED_POLICY" -> throw PolicyBoundaryError(msg)
                "FAILED_SIDE_EFFECTS_POSSIBLE" -> throw SideEffectsPossibleError(msg)
                "TARGET_STATE_UNKNOWN" -> throw TargetStateUnknownError(msg)
            }
            throw SubloopFailedError(msg, mapped)
        }

        suspend fun fork(tok: Token, node: Map<*, *>, gateway: Map<*, *>, picked: Gateway.Fork): Map<String, Any?> {
            val k = picked.picks.size
            val limit = posInt(gateway["maxParallel"]) ?: runMaxParallel
            val forkSignal = AbortSignal()
            val base = tokenRemaining(tok)
            val visit = visits[node["nodeId"] as String] ?: 0
            val branches = picked.picks.mapIndexed { i, p ->
                val lim = LinkedHashMap<String, Long?>()
                for (d in listOf("steps", "tokens", "costMinor", "toolCalls")) {
                    val b = (base[d] as? Number)?.toLong()
                    lim[d] = if (b == null) null else Math.floorDiv(b, k.toLong()) + (if (i < b % k) 1 else 0)
                }
                makeToken(tok, Gateway.branchKey(tok.key, gateway["gatewayId"] as String, visit, p.index), gateway["joinNodeId"] as String?, AbortSignal.any(tok.signal, forkSignal), tok.shares + Share(lim)).also { it.pick = p }
            }
            safeEmit("fork", linkedMapOf<String, Any?>(
                "nodeId" to node["nodeId"], "gatewayId" to gateway["gatewayId"], "gatewayType" to Gateway.gatewayTypeOf(gateway),
                "branches" to branches.map { linkedMapOf("branch" to it.key, "label" to it.pick!!.outcome?.get("label"), "toNodeId" to it.pick!!.edge["toNodeId"]) }, "maxParallel" to limit,
            ).apply { if (tok.key.isNotEmpty()) put("branch", tok.key) })
            val results = arrayOfNulls<Map<String, Any?>>(k)
            var nextIdx = 0
            val workers = (0 until minOf(limit, k)).map {
                scope.launch {
                    while (nextIdx < k) {
                        val i = nextIdx++
                        val b = branches[i]
                        if (forkSignal.aborted || tok.cancelled()) { results[i] = stop("cancelled", "cancelled", "notStarted" to true); continue }
                        val target = byId[b.pick!!.edge["toNodeId"]]
                        val r: Map<String, Any?> = if (target == null) stop("dead-end", "edge '${b.pick!!.edge["edgeId"]}' points at unknown node", "nodeId" to node["nodeId"])
                        else try {
                            safeEmit("edge", linkedMapOf("edgeId" to b.pick!!.edge["edgeId"], "fromNodeId" to node["nodeId"], "toNodeId" to target["nodeId"], "branch" to b.key))
                            walk(b, target, b.pick!!.edge["edgeId"])
                        } catch (e: Throwable) {
                            if (e is kotlinx.coroutines.CancellationException) throw e
                            stop("failure", "branch '${b.key}' failed: ${e.message}", "nodeId" to node["nodeId"], "state" to "FAILED_SAFE", "message" to e.message)
                        }
                        results[i] = r
                        if (r["kind"] != "joined" && !forkSignal.aborted) forkSignal.abort("branch '${b.key}' stopped: ${r["reason"]}")
                    }
                }
            }
            workers.forEach { it.join() }
            val forkTranscript = tok.transcript
            for (b in branches) {
                for (s in b.steps) {
                    if (tok.isRoot) { s["index"] = tok.steps.size; stepCharge[s]?.stepIndex = tok.steps.size }
                    tok.steps.add(s)
                }
                tok.transcript += b.transcript.substring(forkTranscript.length)
            }
            val all = results.map { it!! }
            val real = all.withIndex().filter { it.value["kind"] != "joined" && it.value["kind"] != "cancelled" }
            val cancelledStops = all.filter { it["kind"] == "cancelled" }
            fun inflight(r: Map<String, Any?>) = r["inFlight"] as? Map<*, *>
            val unsafe = cancelledStops.firstOrNull { inflight(it)?.let { f -> f["settled"] == false && f["sideEffectClass"] in EXTERNAL_SIDE_EFFECTS } == true }
            if (real.isNotEmpty()) {
                val first = LinkedHashMap(real[0].value).apply { put("branch", branches[real[0].index].key) }
                if (unsafe != null && first["state"] != "TARGET_STATE_UNKNOWN") {
                    val f = inflight(unsafe)!!
                    return mapOf("stop" to stop("failure", "${first["reason"]}; a sibling branch was stopped with '${f["nodeId"]}' (${f["sideEffectClass"]}) still in flight",
                        "nodeId" to f["nodeId"], "state" to "TARGET_STATE_UNKNOWN", "message" to "sibling of a failed branch did not stop: ${first["reason"]}", "branch" to first["branch"], "cause" to first))
                }
                return mapOf("stop" to first)
            }
            if (cancelledStops.isNotEmpty()) return mapOf("stop" to (unsafe ?: cancelledStops.firstOrNull { inflight(it) != null } ?: cancelledStops[0]))
            tok.lastOutput = branches.map { it.lastOutput }
            tok.lastRole = null
            tok.rounds = maxOf(tok.rounds, branches.maxOf { it.rounds })
            return mapOf("joinInput" to branches.map { linkedMapOf("branchId" to it.key, "label" to it.pick!!.outcome?.get("label"), "toNodeId" to it.pick!!.edge["toNodeId"], "output" to it.lastOutput, "role" to it.lastRole) })
        }

        lateinit var walkInner: suspend (Token, Map<*, *>, Any?) -> Map<String, Any?>
        walk = { tok, start, via ->
            val r = walkInner(tok, start, via)
            // every budget or cap stop decision with its time and sequence number (a what-if tells its own stops from the recorded ones)
            if (r["kind"] == "budget" || r["kind"] == "cap") budgetStops.add(linkedMapOf("atMs" to now(), "seq" to gate.seq(), "kind" to r["kind"], "reason" to r["reason"], "dimension" to r["dimension"], "nodeId" to r["nodeId"], "branch" to tok.key.ifEmpty { null }))
            if (r["kind"] != "joined") timeline?.stopped(r, tok.key.ifEmpty { null })
            r
        }
        walkInner = walkFn@{ tok, start, via ->
            var current: Map<*, *>? = start
            var viaEdgeId: Any? = via
            while (current != null) {
                ctl.checkpoint(tok)
                if (tok.cancelled()) return@walkFn stop("cancelled", "cancelled")
                val node = current
                val nodeId = node["nodeId"] as String
                if (tok.joinNodeId != null && nodeId == tok.joinNodeId) return@walkFn mapOf("kind" to "joined")
                hops++
                if (hops % YIELD_EVERY_HOPS == 0) { gate.claim(); gate.turn("${turnScope}yield$SEP${tok.key}$SEP$hops"); if (tok.cancelled()) return@walkFn stop("cancelled", "cancelled") }
                if (hops > maxVisits) return@walkFn stop("cap", "hit visit cap ($maxVisits node visits)", "dimension" to "visits", "nodeId" to nodeId)
                safeEmit("node:entered", linkedMapOf<String, Any?>("nodeId" to nodeId, "category" to node["category"], "viaEdgeId" to viaEdgeId, "start" to (nodeId == def["startNodeId"]), "terminal" to (nodeId in terminals)).apply { if (tok.key.isNotEmpty()) put("branch", tok.key) })
                // a timeline replay reaches this check point when the recorded run did
                if (timeline != null) { val w = timeline.until("hop", nodeId, tok.key.ifEmpty { null }); if (w != null) { w(); if (tok.cancelled()) return@walkFn stop("cancelled", "cancelled") } }
                check("hop", nodeId, tok)
                if (nodeId !in terminals && (replayWall?.aborted == true || clockWall())) return@walkFn stop("budget", "budget:wall", "dimension" to "wall")
                val config = node["config"] as? Map<*, *>
                if (Js.truthy(config?.get("passthrough"))) {
                    timeline?.passed("hop", nodeId, tok.key.ifEmpty { null })
                    visits[nodeId] = (visits[nodeId] ?: 0) + 1
                    if (visits[nodeId]!! > maxNodeVisits) return@walkFn stop("cap", "hit per-node visit cap ($maxNodeVisits) at '$nodeId'", "dimension" to "visits", "nodeId" to nodeId)
                    safeEmit("node:passed", linkedMapOf<String, Any?>("nodeId" to nodeId, "round" to visits[nodeId]).apply { if (tok.key.isNotEmpty()) put("branch", tok.key) })
                } else {
                    if (stepsDone >= o.hardCap) return@walkFn stop("cap", "hit step cap (${o.hardCap})", "dimension" to "steps")
                    preCheck(node, tok)?.let { return@walkFn budgetStopOf(it) }
                    timeline?.passed("hop", nodeId, tok.key.ifEmpty { null })
                    val key = resolveExecutorKey(node, executors)
                    val engineSubloop = Subloop.isSubloopNode(node) && resolver != null
                    if (key == null && !engineSubloop) return@walkFn stop("failure", "no executor for node '$nodeId'", "nodeId" to nodeId, "state" to "FAILED_SAFE", "message" to "no executor bound")
                    visits[nodeId] = (visits[nodeId] ?: 0) + 1
                    if (visits[nodeId]!! > maxNodeVisits) return@walkFn stop("cap", "hit per-node visit cap ($maxNodeVisits) at '$nodeId'", "dimension" to "visits", "nodeId" to nodeId)
                    val joinInput = tok.joinInput; tok.joinInput = null
                    val role = (config?.get("role") as? String)?.ifEmpty { null } ?: (config?.get("name") as? String)?.ifEmpty { null } ?: nodeId
                    val system = Params.substitute((config?.get("systemPrompt") ?: node["explanation"] ?: "").let { Js.toStringValue(it) }, o.params)
                    val user = tok.transcript + "\nProduce your contribution as $role."
                    val input = linkedMapOf<String, Any?>(
                        "objective" to resolvedObjective, "params" to o.params, "role" to role, "system" to system, "user" to user, "transcript" to tok.transcript,
                        "last" to tok.lastOutput, "lastRole" to tok.lastRole, "outputs" to LinkedHashMap(outputs), "round" to visits[nodeId], "stepIndex" to stepsDone,
                    )
                    if (joinInput != null) input["branches"] = joinInput
                    if (tok.key.isNotEmpty()) input["branch"] = tok.key
                    if (o.authorize != null) {
                        // an asynchronous answer is observed in an engine turn of its own (TurnGate)
                        var authAsync = false
                        val ok = try {
                            val (v, a) = hook(gate, scope, "${turnScope}auth$SEP$nodeId$SEP${tok.key}$SEP${visits[nodeId]}") { o.authorize.invoke(node, linkedMapOf<String, Any?>("steps" to steps, "usage" to snapshot()).apply { if (tok.key.isNotEmpty()) put("branch", tok.key) }) }
                            authAsync = a; v
                        } catch (e: Throwable) {
                            if (e is kotlinx.coroutines.CancellationException && !scope.coroutineContext[Job]!!.isActive) throw e
                            check("auth", nodeId, tok, linkedMapOf<String, Any?>("ok" to false, "error" to (e.message ?: e.toString())).apply { if (authAsync) put("async", true) })
                            return@walkFn stop("policy", "policy: authorize failed at '$nodeId': ${e.message}", "nodeId" to nodeId, "hook" to "authorize")
                        }
                        check("auth", nodeId, tok, linkedMapOf<String, Any?>("ok" to ok).apply { if (authAsync) put("async", true) })
                        if (!ok) return@walkFn stop("policy", "policy: node '$nodeId' not authorised", "nodeId" to nodeId)
                    }
                    safeEmit("node:started", linkedMapOf<String, Any?>("nodeId" to nodeId, "category" to node["category"], "stepIndex" to (if (tok.isRoot) steps.size else null), "round" to visits[nodeId], "role" to role, "model" to config?.get("model")).apply { if (tok.key.isNotEmpty()) put("branch", tok.key) })
                    val waiting = node["category"] in WAITING
                    if (waiting) {
                        ctl.acquire(tok)
                        o.control.enter("WAITING_USER", "Waiting for ${if (node["category"] == "HUMAN_DECISION") "a decision" else "an event"} at '$nodeId'.", nodeId)
                    }
                    val exec: Executor = if (engineSubloop) Executor { _, inp, actx -> subloopExec(node, tok, key, inp, actx) } else executors[key]!!
                    var runR: AttemptRun? = null
                    try {
                        runR = attempt(node, exec, input, tok, attempts, ::snapshot, { tokenRemaining(tok) }, outputs, o, ::safeEmit, scope, wallSignal, ::wallExpired, ctl, gate = gate, turnScope = turnScope,
                            report = { buf, rec -> { u ->
                                if (closed) late("reportUsage", mapOf("nodeId" to nodeId)) else {
                                    // every report is kept with its time; a rejected value is kept as the rejection (mergeUsage passes it on)
                                    val mm = mergeUsage(null, u)
                                    rec.reports.add(linkedMapOf<String, Any?>("atMs" to now(), "seq" to gate.seq(), "usage" to mm).apply { if (rec.isAborted?.invoke() == true) put("afterAbort", true); if (buf.charged) put("late", true) })
                                    // a late report is charged as it arrives, in an engine turn of its own
                                    if (buf.charged) { val k = ++rec.lateN; gate.observe("late$SEP${rec.aid}$SEP$k") { if (closed) late("reportUsage", mapOf("nodeId" to nodeId)) else chargeAttempt(node, Buf().apply { this.u = mm }, rec, null, true, tok) } }
                                    else buf.u = mergeUsage(buf.u, u)
                                }
                            } },
                            charge = { buf, rec -> chargeAttempt(node, buf, rec, null, false, tok) },
                            recheck = { check("retry", nodeId, tok); preCheck(node, tok, true).also { if (it == null) timeline?.passed("retry", nodeId, tok.key.ifEmpty { null }) } },
                            addChildSteps = { n -> if (n > 0) childSteps += n },
                            beforeStart = timeline?.let { t -> { t.attemptStart(nodeId, tok.key.ifEmpty { null }) } },
                            beforeRecheck = timeline?.let { t -> { t.until("retry", nodeId, tok.key.ifEmpty { null }) } })
                    } finally {
                        if (waiting) {
                            val r = runR
                            if (r != null && !r.cancelled) {
                                val outcome = if (r.error != null || r.wall) (if (r.timedOut) "TIMED_OUT" else if (r.wall) "NOT_SUPPLIED" else "DISMISSED") else "SUPPLIED"
                                o.control.enter("RUNNING", if (outcome != "SUPPLIED") "Node '$nodeId' ended without a decision (${outcome.lowercase()}); resuming to stop." else "Node '$nodeId' resolved; resuming.", nodeId, linkedMapOf("humanDecision" to outcome, "category" to node["category"]))
                                if (r.error != null) safeEmit(if (outcome == "TIMED_OUT") "human:timedOut" else "human:dismissed", linkedMapOf("nodeId" to nodeId, "message" to r.error.message))
                                else if (r.wall && r.timedOut) safeEmit("human:timedOut", linkedMapOf("nodeId" to nodeId, "message" to r.message))
                            }
                            ctl.release(tok)
                        }
                    }
                    val run = runR!!
                    val inFlight = { s: Boolean -> linkedMapOf("nodeId" to nodeId, "sideEffectClass" to node["sideEffectClass"], "settled" to s) }
                    if (run.wall) return@walkFn stop("budget", "budget:wall", "dimension" to "wall", "nodeId" to nodeId, "inFlight" to inFlight(run.settled))
                    if (run.budget != null) return@walkFn budgetStopOf(run.budget, nodeId)
                    if (run.cancelled) return@walkFn stop("cancelled", "cancelled", "inFlight" to inFlight(run.settled))
                    if (run.error != null) {
                        val e = run.error
                        val state = failureState(def, node, e, run.notDispatched)
                        val kind = if (state == "STOPPED_POLICY") "policy" else "failure"
                        val dimension = if (state == "STOPPED_BUDGET" && e is BudgetExhaustedError && e.dimension in Budget.BUDGET_DIMENSIONS) e.dimension else null
                        safeEmit("node:failed", linkedMapOf<String, Any?>("nodeId" to nodeId, "stepIndex" to input["stepIndex"], "message" to e.message, "state" to state).apply { if (tok.key.isNotEmpty()) put("branch", tok.key) })
                        return@walkFn stop(kind, "node failed: $nodeId: ${e.message}", "nodeId" to nodeId, "state" to state, "message" to (e.message ?: ""), "dimension" to dimension,
                            "dispatched" to !run.notDispatched, "settled" to run.settled, "subloopError" to (if (e is SubloopError) e.code else null))
                    }
                    val output = if (run.output is String) Conditions.jsTrim(run.output) else run.output
                    val su = run.buf!!.u ?: emptyMap<String, Any?>()
                    var tIn = (su["tokensIn"] as? Number)?.toLong(); var tOut = (su["tokensOut"] as? Number)?.toLong()
                    var est: Any? = su["estimated"] ?: su["measured"]?.let { !Js.truthy(it) }
                    var counted: Map<String, Any?>? = null
                    if (tokenCounter != null && tIn == null && tOut == null) {
                        var countAsync = false
                        val tk = try { val (v, a) = hook(gate, scope, "count$SEP${run.rec?.aid}") { tokenCounter.invoke(node, input, output) }; countAsync = a; v } catch (e: Throwable) {
                            if (e is kotlinx.coroutines.CancellationException && !scope.coroutineContext[Job]!!.isActive) throw e
                            run.rec?.counted = linkedMapOf<String, Any?>("error" to (e.message ?: e.toString())).apply { if (countAsync) put("async", true) }
                            chargeAttempt(node, run.buf, run.rec, null, false, tok)
                            return@walkFn stop("failure", "token counter failed at '$nodeId': ${e.message}", "nodeId" to nodeId, "state" to "FAILED_SAFE", "message" to (e.message ?: ""), "hook" to "tokenCounter")
                        }
                        run.rec?.counted = linkedMapOf<String, Any?>("result" to tk?.let { linkedMapOf("inputTokens" to it["inputTokens"], "outputTokens" to it["outputTokens"], "estimated" to it["estimated"]) }).apply { if (countAsync) put("async", true) }
                        if (tk != null) {
                            est = tk["estimated"]
                            counted = linkedMapOf("tokensIn" to tk["inputTokens"], "tokensOut" to tk["outputTokens"], "estimated" to tk["estimated"])
                        }
                    }
                    val charge = chargeAttempt(node, run.buf, run.rec, counted, false, tok)
                    if (counted != null) { tIn = charge.tokensIn; tOut = charge.tokensOut } // only the counts that passed the check
                    charge.stepIndex = if (tok.isRoot) steps.size else null
                    val c = charge.cost
                    val step = linkedMapOf<String, Any?>(
                        "index" to (if (tok.isRoot) steps.size else null), "nodeId" to nodeId, "role" to role, "category" to node["category"],
                        "model" to (su["model"] ?: config?.get("model")), "output" to output, "tokensIn" to tIn, "tokensOut" to tOut,
                        "cost" to (if (c.state == "priced" && (c.minor ?: 0) > 0) (if (limits.currency != null) Budget.toMajor(c.minor!!, limits.currency!!) else c.minor!!.toDouble()) else null),
                        "costMinor" to (if (c.state == "priced") c.minor else if (c.state == "free") 0L else null), "currency" to limits.currency,
                        "costState" to c.state, "costSource" to c.source, "costReason" to c.reason, "tier" to charge.tier, "provider" to charge.provider,
                        "toolCalls" to ((su["toolCalls"] as? Number)?.toLong() ?: (if (node["category"] == "TYPED_TOOL") 1L else null)),
                    )
                    if (c.state == "priced") step["costMicro"] = Budget.costMicroOf(c)
                    // a rejected usage report (LOOP-USAGE-INVALID) stays on the step, so a recording replays it as rejected
                    charge.usageInvalid?.let { step["usageInvalid"] = it }; charge.toolCallsInvalid?.let { step["toolCallsInvalid"] = it }
                    if (node["category"] == "TYPED_TOOL") {
                        val impl = node["implementation"] as? Map<*, *>
                        step["toolId"] = impl?.get("capabilityId") ?: impl?.get("slotId") ?: nodeId
                        step["hosts"] = charge.hosts
                    }
                    step["durationMs"] = run.durationMs; step["estimated"] = est ?: true; step["round"] = visits[nodeId]; step["attempt"] = run.attempt
                    if (tok.key.isNotEmpty()) step["branch"] = tok.key
                    run.buf.subloop?.let { step["subloop"] = it }
                    stepCharge[step] = charge
                    tok.steps.add(step); stepsDone++
                    for (s in tok.shares) s.used["steps"] = s.used["steps"]!! + 1
                    outputs[nodeId] = output
                    if (node["category"] == "VERIFIER") {
                        val passed = output == true || (output is Map<*, *> && (output["passed"] == true || output["ok"] == true))
                        verifierResults[nodeId] = linkedMapOf("passed" to passed, "stepIndex" to step["index"], "output" to output)
                        safeEmit("verifier", linkedMapOf("nodeId" to nodeId, "passed" to passed))
                    }
                    safeEmit("node:finished", linkedMapOf("step" to step))
                    safeEmit("budget", snapshot())
                    if (o.onStep != null) {
                        try { val (_, a) = hook(gate, scope, "onStep$SEP${run.rec?.aid}") { o.onStep.invoke(step) }; if (a) run.rec?.onStepAsync = true } catch (e: Throwable) {
                            if (e is kotlinx.coroutines.CancellationException && !scope.coroutineContext[Job]!!.isActive) throw e
                            hookErrors.add(linkedMapOf("hook" to "onStep", "nodeId" to nodeId, "message" to (e.message ?: e.toString())))
                            safeEmit("hook:error", linkedMapOf("hook" to "onStep", "nodeId" to nodeId, "message" to (e.message ?: e.toString())))
                        }
                    }
                    tok.transcript += "\n$role:\n${if (output is String) output else Conditions.textOf(output)}\n"
                    tok.lastOutput = output; tok.lastRole = role
                    if (timeline != null) timeline.until("post", nodeId, tok.key.ifEmpty { null })?.invoke()
                    check("post", nodeId, tok)
                    meter.exhausted("post")?.let { return@walkFn budgetStopOf(it, nodeId) }
                    timeline?.passed("post", nodeId, tok.key.ifEmpty { null })
                }

                if (nodeId in terminals) {
                    if (!tok.isRoot) return@walkFn stop("dead-end", "branch '${tok.key}' reached terminal '$nodeId' before its join '${tok.joinNodeId}'", "nodeId" to nodeId)
                    return@walkFn stop("end", "reached end", "terminalNodeId" to nodeId)
                }
                @Suppress("UNCHECKED_CAST")
                val outgoing = maps(def["edges"]).filter { it["fromNodeId"] == nodeId } as List<Map<String, Any?>>
                val gwId = outgoing.firstOrNull { Js.truthy(it["gatewayId"]) }?.get("gatewayId")
                val gateway = if (gwId != null) maps(def["gateways"]).firstOrNull { it["gatewayId"] == gwId } else null
                val gctx = Gateway.Context(node, gateway, tok.lastOutput, outgoing, Conditions.makeScope(tok.lastOutput, o.params, (visits[nodeId] ?: 0).toDouble(), snapshot()), def["conditionLanguage"] as String?, tok.key.ifEmpty { null })
                if (gateway != null && Gateway.isForkGateway(gateway)) {
                    val type = Gateway.gatewayTypeOf(gateway)
                    val join = gateway["joinNodeId"]
                    if (join == null || !byId.containsKey(join)) return@walkFn stop("failure", "gateway '${gateway["gatewayId"]}' is $type but declares no joinNodeId that is a node", "nodeId" to nodeId, "state" to "FAILED_SAFE", "message" to "$type gateway without a join")
                    val picked = try { gatewayPolicy.chooseAll(gctx) } catch (e: Exception) {
                        return@walkFn stop("failure", "gateway error at '$nodeId': ${e.message}", "nodeId" to nodeId, "state" to "FAILED_SAFE", "message" to e.message)
                    }
                    if (picked == null || picked.picks.isEmpty()) return@walkFn stop("dead-end", "gateway gap: no outcome matched at '${gateway["gatewayId"]}'", "nodeId" to nodeId, "gap" to true)
                    safeEmit("gateway", linkedMapOf<String, Any?>(
                        "nodeId" to nodeId, "gatewayId" to gateway["gatewayId"], "gatewayType" to type, "edgeIds" to picked.picks.map { it.edge["edgeId"] },
                        "labels" to picked.picks.map { it.outcome?.get("label") ?: it.edge["label"] }, "via" to picked.via, "toNodeIds" to picked.picks.map { it.edge["toNodeId"] }, "reason" to picked.reason,
                    ).apply { if (tok.key.isNotEmpty()) put("branch", tok.key) })
                    val f = fork(tok, node, gateway, picked)
                    @Suppress("UNCHECKED_CAST")
                    f["stop"]?.let { return@walkFn it as Map<String, Any?> }
                    @Suppress("UNCHECKED_CAST")
                    val ji = f["joinInput"] as List<Map<String, Any?>>
                    safeEmit("join", linkedMapOf<String, Any?>("nodeId" to join, "gatewayId" to gateway["gatewayId"], "branches" to ji.map { it["branchId"] }).apply { if (tok.key.isNotEmpty()) put("branch", tok.key) })
                    tok.joinInput = ji
                    viaEdgeId = null
                    current = byId[join]
                    continue
                }
                val picked = try { gatewayPolicy.choose(gctx) } catch (e: Exception) {
                    return@walkFn stop("failure", "gateway error at '$nodeId': ${e.message}", "nodeId" to nodeId, "state" to "FAILED_SAFE", "message" to e.message)
                }
                if (picked == null) {
                    val reason = if (gateway != null) "gateway gap: no outcome matched at '${gateway["gatewayId"]}'" else if (outgoing.isNotEmpty()) "ambiguous outgoing edges at '$nodeId'" else "no outgoing edge"
                    return@walkFn stop("dead-end", reason, "nodeId" to nodeId, "gap" to (gateway != null))
                }
                if (gateway != null || outgoing.size > 1) {
                    safeEmit("gateway", linkedMapOf<String, Any?>(
                        "nodeId" to nodeId, "gatewayId" to gateway?.get("gatewayId"), "edgeId" to picked.edge["edgeId"], "label" to (picked.outcome?.get("label") ?: picked.edge["label"]),
                        "via" to picked.via, "alternatives" to outgoing.filter { it["edgeId"] != picked.edge["edgeId"] }.map { it["edgeId"] }, "toNodeId" to picked.edge["toNodeId"], "reason" to picked.reason,
                    ).apply { if (tok.key.isNotEmpty()) put("branch", tok.key) })
                }
                if (picked.edge["edgeId"] in backEdgeIds) {
                    if (limits.rounds != null && tok.rounds + 1 > limits.rounds!!) return@walkFn stop("budget", Budget.stopReasonFor("rounds"), "dimension" to "rounds", "nodeId" to nodeId, "edgeId" to picked.edge["edgeId"], "branch" to tok.key.ifEmpty { null })
                    tok.rounds++; meter.rounds = maxOf(meter.rounds, tok.rounds)
                }
                safeEmit("edge", linkedMapOf<String, Any?>("edgeId" to picked.edge["edgeId"], "fromNodeId" to nodeId, "toNodeId" to picked.edge["toNodeId"]).apply { if (tok.key.isNotEmpty()) put("branch", tok.key) })
                viaEdgeId = picked.edge["edgeId"]
                current = byId[picked.edge["toNodeId"]] ?: return@walkFn stop("dead-end", "edge '${picked.edge["edgeId"]}' points at unknown node", "nodeId" to nodeId)
            }
            stop("dead-end", "no outgoing edge")
        }

        val last = walk(makeToken(null), startNode, null)
        // a timeline replay ends the run when the recorded run ended
        timeline?.end()?.invoke()
        return finish(last)
    }

    /** Runs one node with timeout, retries and cancellation (graph-runner.js #attempt). */
    private suspend fun attempt(
        node: Map<*, *>, exec: Executor, input: Map<String, Any?>, tok: Token, attempts: MutableList<Attempt>,
        usageFn: () -> Map<String, Any?>, remainingFn: () -> Map<String, Any?>, outputs: Map<String, Any?>, o: Options,
        emit: (String, Map<String, Any?>) -> Unit, scope: CoroutineScope, wallSignal: AbortSignal, wallExpired: () -> Boolean, ctl: TokenControl,
        report: (Buf, Attempt) -> (Map<String, Any?>) -> Unit, charge: (Buf, Attempt) -> Unit, recheck: () -> UsageMeter.Exhausted?,
        addChildSteps: ((Long) -> Unit)? = null, beforeStart: (() -> (suspend () -> Unit)?)? = null, beforeRecheck: (() -> (suspend () -> Unit)?)? = null,
        gate: TurnGate, turnScope: String = "",
    ): AttemptRun {
        val now = clockNow
        val recordedTimeouts = o.timeline?.recordedTimeouts == true
        val nodeId = node["nodeId"] as String
        val rp = node["retryPolicy"] as? Map<*, *>
        val tp = node["timeoutPolicy"] as? Map<*, *>
        val maxRetries = (rp?.get("maxRetries") as? Number)?.toInt() ?: 0
        val timeoutS = (tp?.get("timeoutSeconds") as? Number)?.toDouble()
        val onTimeout = (tp?.get("onTimeout") as? String)?.ifEmpty { null } ?: "FAIL_SAFE"
        val graceS = (tp?.get("graceSeconds") as? Number)?.toDouble()
        val graceMs = if (graceS != null && !graceS.isNaN() && !graceS.isInfinite() && graceS >= 0) (minOf(graceS, Validate.MAX_GRACE_SECONDS.toDouble()) * 1000).toLong() else cancelGraceMs
        val signal = tok.signal
        val stopSignal = AbortSignal.any(signal, wallSignal)
        val baseDelay = (((rp?.get("baseDelaySeconds") as? Number)?.toDouble() ?: 0.0) * 1000).toLong()
        val retryClasses = (rp?.get("retryableFailureClasses") as? List<*>)?.map { it.toString() } ?: emptyList()
        val idem = (node["idempotencyMode"] as? String)?.ifEmpty { null } ?: "PURE"
        val sec = node["sideEffectClass"] as? String
        val sideEffecting = !sec.isNullOrEmpty() && sec != "NONE"
        val external = sec in EXTERNAL_SIDE_EFFECTS
        val visit = (input["round"] as? Int) ?: 0
        val idemKey = if (node["idempotencyMode"] == "IDEMPOTENT_WITH_KEY") "${o.idempotencyKeyBase}:$nodeId:$visit" else null
        val role = input["role"] as String
        var retriesUsed = 0
        var n = 0
        while (true) {
            if (tok.cancelled()) return AttemptRun(cancelled = true, settled = true)
            // a timeline replay dispatches the attempt when the recorded one started
            val startWait = beforeStart?.invoke()
            if (startWait != null) { startWait(); if (tok.cancelled()) return AttemptRun(cancelled = true, settled = true) }
            val rec = Attempt(nodeId, attempts.count { it.nodeId == nodeId } + 1, now(), node["category"], idempotencyKeyUsed = idemKey, sideEffectClass = node["sideEffectClass"])
            rec.branch = tok.key.ifEmpty { null }
            rec.startSeq = gate.seq()
            // the attempt's identity in turn ids
            rec.aid = "$turnScope$nodeId$SEP${tok.key}$SEP${rec.attemptNumber}"
            fun tid(k: String) = "$k$SEP${rec.aid}"
            attempts.add(rec)
            val buf = Buf()
            fun doCharge() { if (!buf.charged) charge(buf, rec) }
            val started = now()
            val attemptSignal = AbortSignal()
            // when the attempt's own signal aborted (before the executor's own abort listeners run)
            attemptSignal.onAbort { rec.abortSignalAtMs = now(); rec.abortSeq = gate.seq() }
            rec.isAborted = { attemptSignal.aborted }
            val unlink = signal?.onAbort { attemptSignal.abort(signal.reason) }
            // `settled` is the engine's view: the executor's end observed in a turn (settledD); settledAtMs/settleSeq record
            // when the executor itself settled
            var settled = false
            val settledD = CompletableDeferred<Unit>()
            val race = CompletableDeferred<Race>()
            val timedOut = { Race.Err(TimeoutError("node '$nodeId' timed out after ${Js.numberToString(timeoutS ?: 0.0)}s"), true) }
            val ctx = ExecContext(attemptSignal, o.params, input["objective"] as String, node, visit, role, idemKey, n + 1, o.subloopDepth, tok.key.ifEmpty { null },
                usageFn, remainingFn, outputs, emit, report(buf, rec), { info -> buf.subloop = info; rec.subloop = info },
                delta = { text -> if (!text.isNullOrEmpty()) emit("step:delta", linkedMapOf<String, Any?>("nodeId" to nodeId, "stepIndex" to input["stepIndex"], "text" to text).apply { if (tok.key.isNotEmpty()) put("branch", tok.key) }) },
                attemptRec = rec, addChildSteps = addChildSteps,
                // a timeline replay times the attempt out where the recording did (a timeout does not depend on the budget)
                timeoutNow = { if (recordedTimeouts && timeoutS != null && timeoutS > 0) gate.observe(tid("timeout"), true) { race.complete(timedOut()) } },
                cutUnknown = { reason, counts -> rec.cutUnknown = reason to counts })
            val job = scope.launch {
                val res: Race = try { Race.Value(exec.execute(node, input, ctx)) }
                    catch (e: kotlinx.coroutines.CancellationException) { Race.Err(AbortError("cancelled")) }
                    catch (e: Throwable) { Race.Err(e) }
                rec.settledAtMs = now(); rec.settleSeq = gate.seq()
                gate.observe(tid("settle")) { settled = true; settledD.complete(Unit); race.complete(res) }
            }
            var clockTimer: (() -> Unit)? = null
            if (timeoutS != null && timeoutS > 0 && !recordedTimeouts) {
                clockTimer = engineTimer(gate, (timeoutS * 1000).toLong(), tid("timeout"), "timeout", scope) { gate.observe(tid("timeout"), true) { race.complete(timedOut()) } }
            }
            val rmAbort = signal?.onAbort { gate.observe(tid("abort")) { race.complete(Race.Aborted) } }
            val rmWall = wallSignal.onAbort { gate.observe(tid("wall")) { race.complete(Race.Wall) } }
            var r = race.await()
            // replay (runtime-12): a recorded failure is re-raised as it ended live (timeout, unsettled)
            var replayUnsettled = false
            if (r is Race.Err && r.e is ReplayedAttemptError) { val x = r.e as ReplayedAttemptError; replayUnsettled = !x.settled; r = Race.Err(x.original, x.timeout) }
            if (r is Race.Aborted || r is Race.Wall || (r is Race.Err && (r.timeout || (isAbortError(r.e) && tok.cancelled())))) rec.abortedAtMs = now() else rec.raisedAtMs = now()
            clockTimer?.invoke(); rmAbort?.invoke(); rmWall()
            // runtime-10: the grace window yields to a cancel and to the wall-clock budget. An attempt that was stopped is
            // first given the rest of this turn (what its executor does at once when aborted counts, whatever the window)
            suspend fun waitSettle(ms: Long, s: AbortSignal?) {
                if (settled) return
                gate.turn(tid("cut"))
                if (settled) return
                val w = CompletableDeferred<Unit>()
                val sub = settledD.invokeOnCompletion { w.complete(Unit) }
                val stopSleep = gatedSleepStart(gate, ms, s, tid("grace"), scope) { w.complete(Unit) }
                try { w.await() } finally { stopSleep(); sub.dispose() }
            }
            if (r is Race.Aborted || (r is Race.Err && isAbortError(r.e) && tok.cancelled())) {
                waitSettle(cancelGraceMs, null)
                unlink?.invoke()
                rec.outcome = "FAILED"; rec.endedAtMs = now(); rec.settled = settled; rec.endedBy = "cancel"
                doCharge()
                return AttemptRun(cancelled = true, settled = settled)
            }
            if (r is Race.Wall) {
                attemptSignal.abort("wall-clock budget exhausted")
                waitSettle(cancelGraceMs, null)
                unlink?.invoke()
                rec.outcome = "FAILED"; rec.endedAtMs = now(); rec.settled = settled; rec.endedBy = "wall"
                doCharge()
                return AttemptRun(wall = true, timedOut = false, settled = settled, message = "wall-clock budget ran out while '$nodeId' was in flight")
            }
            if (r is Race.Value) {
                unlink?.invoke()
                rec.outcome = "SUCCEEDED"; rec.endedAtMs = now()
                return AttemptRun(output = r.v, durationMs = now() - started, attempt = n + 1, buf = buf, rec = rec)
            }
            r as Race.Err
            var lastError: Throwable = r.e
            val lastTimedOut = r.timeout
            if (r.timeout) attemptSignal.abort(r.e)
            waitSettle(graceMs, stopSignal)
            unlink?.invoke()
            if (replayUnsettled) settled = false
            rec.endedAtMs = now()
            rec.error = errorRecord(r.e)
            rec.settled = settled
            val nd = (lastError as? LoopError)?.notDispatched == true
            rec.dispatched = !nd
            rec.outcome = if (r.timeout) "TIMED_OUT" else "FAILED"
            doCharge()
            fun fail(outcome: String, settledOverride: Boolean? = null): AttemptRun {
                rec.outcome = outcome; rec.charge?.outcome = outcome
                return AttemptRun(error = lastError, timedOut = lastTimedOut, settled = settledOverride ?: settled, notDispatched = (lastError as? LoopError)?.notDispatched == true)
            }
            // a wait the wall clock ended reports the wall clock, even when a sibling branch's stop at that same instant has
            // also cancelled this token (which of the two this token sees first is the engine's turn order, not the run's)
            val siblingCut = { tok.cancelled() && !(wallExpired() && !tok.runCancelled()) }
            if (siblingCut()) { rec.outcome = "FAILED"; return AttemptRun(cancelled = true, settled = settled) }
            if (!settled && sideEffecting) {
                if (external) lastError = TargetStateUnknownError("node '$nodeId' ${if (r.timeout) "timed out" else "failed"} and its $sec attempt did not stop within ${graceMs}ms: ${r.e.message}")
                return fail(if (r.timeout) "TIMED_OUT" else "FAILED", false)
            }
            if (r.e is PolicyBoundaryError || r.e is TargetStateUnknownError || r.e is SideEffectsPossibleError || r.e is BudgetExhaustedError || r.e is SubloopError) return fail(if (r.timeout) "TIMED_OUT" else "FAILED")
            fun wallStop(): AttemptRun { if (rec.outcome == null) rec.outcome = if (r.timeout) "TIMED_OUT" else "FAILED"; return AttemptRun(wall = true, timedOut = lastTimedOut, settled = settled, message = r.e.message) }
            if (wallExpired()) return wallStop()

            suspend fun ask(kind: String): Any {
                val d = try {
                    ctl.acquire(tok)
                    try { o.control.decide(linkedMapOf("kind" to kind, "nodeId" to nodeId, "attempt" to n + 1, "message" to r.e.message, "options" to listOf("retry", "fail")), wallSignal) } finally { ctl.release(tok) }
                } catch (e: Throwable) { if (e is kotlinx.coroutines.CancellationException) throw e; "fail" }
                // the answer is observed in an engine turn of its own
                gate.turn(tid("decide$SEP$kind"))
                if (d == "cancelled" || siblingCut()) { rec.outcome = if (r.timeout) "TIMED_OUT" else "FAILED"; return AttemptRun(cancelled = true, settled = true) }
                if (d == "stopped" || wallExpired()) return wallStop()
                return d == "retry"
            }
            var retry = false
            if (r.timeout && onTimeout == "ESCALATE_TO_USER") {
                val a = ask("TIMEOUT_ESCALATION")
                if (a is AttemptRun) return a
                retry = a as Boolean
            } else {
                val classOk = if (r.timeout) onTimeout == "RETRY" else (retryClasses.isEmpty() || failureClassOf(r.e) in retryClasses)
                if (classOk && retriesUsed < maxRetries) {
                    if (idem == "NOT_IDEMPOTENT" && !nd) {
                        val a = ask("RETRY_NOT_IDEMPOTENT")
                        if (a is AttemptRun) return a
                        retry = a as Boolean
                    } else retry = true
                }
            }
            if (!retry) return fail(if (r.timeout) "TIMED_OUT" else "FAILED")
            rec.outcome = if (r.timeout) "TIMED_OUT" else "RETRIED"
            rec.charge?.outcome = rec.outcome
            beforeRecheck?.invoke()?.invoke()
            recheck()?.let { return AttemptRun(budget = it, settled = true) }
            retriesUsed++
            val backoff = rp?.get("backoff")
            val delayMs = if (backoff == "EXPONENTIAL") baseDelay * (1L shl (retriesUsed - 1)) else if (backoff == "FIXED") baseDelay else 0L
            emit("node:retry", linkedMapOf("nodeId" to nodeId, "stepIndex" to input["stepIndex"], "attempt" to n + 1, "delayMs" to delayMs, "message" to r.e.message, "idempotencyKey" to idemKey))
            gatedSleep(gate, delayMs, stopSignal, tid("backoff"), scope)
            if (siblingCut()) return AttemptRun(cancelled = true, settled = true)
            if (wallExpired()) return AttemptRun(wall = true, timedOut = false, settled = true, message = r.e.message)
            n++
        }
    }

    /** The terminal state a node failure maps to (§9). */
    private fun failureState(def: Map<*, *>, node: Map<*, *>, e: Throwable, notDispatched: Boolean): String {
        when (e) {
            is PolicyBoundaryError -> return "STOPPED_POLICY"
            is TargetStateUnknownError -> return "TARGET_STATE_UNKNOWN"
            is SideEffectsPossibleError -> return "FAILED_SIDE_EFFECTS_POSSIBLE"
            is BudgetExhaustedError -> return "STOPPED_BUDGET"
            is SubloopError -> if (e.state != null) return e.state
            is SubloopFailedError -> if (e.state != null) return e.state
        }
        val esc = maps((def["terminalStateMapping"] as? Map<*, *>)?.get("nodeFailureEscalations")).firstOrNull { it["nodeId"] == node["nodeId"] }?.get("onFailure") as String?
        val mapped = esc?.ifEmpty { null } ?: (node["onFailureTerminalState"] as? String)?.ifEmpty { null } ?: "FAILED_SAFE"
        if (mapped == "FAILED_SAFE" && node["sideEffectClass"] in EXTERNAL_SIDE_EFFECTS && !notDispatched) return "FAILED_SIDE_EFFECTS_POSSIBLE"
        return mapped
    }
}
