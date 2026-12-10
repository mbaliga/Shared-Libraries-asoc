package com.asystemofcells.loop.engine

import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.cancel
import kotlinx.coroutines.suspendCancellableCoroutine
import java.util.PriorityQueue
import java.util.concurrent.ConcurrentLinkedDeque
import kotlin.coroutines.CoroutineContext
import kotlin.coroutines.resume

/**
 * The clock a run waits on (port of web/loop-engine/clock.js, wave-2 fix 4): the attempt timeout, the wall-clock
 * deadline, retry backoff, grace windows and the runner's periodic yield all go through it. Without one the engine
 * uses the real clock (System.currentTimeMillis and coroutine delays); a [VirtualClock] is a discrete-event timeline on
 * which a run is a deterministic simulation (replay and the what-if, and deterministic tests).
 */
interface LoopClock {
    fun now(): Long
    /** Returns after [ms], or when [signal] aborts; at once for a delay that is not positive. */
    suspend fun sleep(ms: Long, signal: AbortSignal? = null)
    /** Calls [fn] after [ms] (an engine timer). Returns a cancel function. */
    fun timer(ms: Long, tag: String? = null, fn: () -> Unit): () -> Unit
    /** A turn of the timeline without moving time. */
    suspend fun yieldTurn()
}

/**
 * A discrete-event clock (clock.js VirtualClock). Coroutines started by [run] are dispatched on this clock's own
 * queue, on the calling thread; time only moves when that queue is empty, straight to the next timer. Timers fire in
 * (time, priority, registration) order, one at a time, and every coroutine a timer resumes runs before the next one
 * fires. Priority [PRIO_EXEC] (an executor's report or end) comes before [PRIO_ENGINE] (timeout, wall deadline, cancel,
 * yield) at the same millisecond. [endOfInstant] callbacks run once every timer of the current millisecond has fired.
 */
class VirtualClock(start: Long = 0) : LoopClock {
    companion object {
        const val PRIO_EXEC = 0
        const val PRIO_ENGINE = 1
    }

    /** The value [run] gives when the simulation was halted ([halt]) before the run finished. */
    object Halted

    private class Entry(val at: Long, val prio: Int, val key: Double, val seq: Long, val fn: () -> Unit, val tag: String?) { var live = true }

    var time: Long = start
        private set
    private var seq = 0L
    private val q = PriorityQueue<Entry>(compareBy<Entry>({ it.at }, { it.prio }, { it.key }, { it.seq }))
    private val ready = ConcurrentLinkedDeque<Runnable>()
    private val eoi = ArrayDeque<() -> Unit>()
    private val imm = ArrayDeque<() -> Unit>()
    /** The key of the timer firing now (keyed timers, see [timerAt]); null for an unkeyed one. */
    var curKey: Double? = null
        private set
    var halted = false
        private set
    /** Instants at which tagged timers of two or more sources (tags) and the same priority fired together (their order is registration order). */
    var ties = 0
        private set

    val dispatcher: CoroutineDispatcher = object : CoroutineDispatcher() {
        override fun dispatch(context: CoroutineContext, block: Runnable) { ready.addLast(block) }
    }

    override fun now(): Long = time

    /** Calls [fn] at [at] (never earlier than now). At the same time and priority, keyed timers fire in [key] order (a
     *  replay keys recorded events by their sequence number), before unkeyed ones, which fire in registration order. */
    fun timerAt(at: Long, prio: Int = PRIO_ENGINE, tag: String? = null, key: Double? = null, fn: () -> Unit): () -> Unit {
        val e = Entry(maxOf(at, time), prio, key ?: Double.POSITIVE_INFINITY, seq++, fn, tag)
        q.add(e)
        return { e.live = false }
    }

    /** [fn] runs in a turn of its own before the next timer fires (first come first served): a deferred engine turn. */
    fun immediate(fn: () -> Unit) { imm.addLast(fn) }

    /** Moves time forward to [at] at once, inside the current turn, when no timer is due before it (none earlier than
     *  [at], none at [at] keyed before [key]). Returns whether it did (clock.js advanceTo). */
    fun advanceTo(at: Long, key: Double = Double.POSITIVE_INFINITY): Boolean {
        if (at <= time) return at == time
        for (e in q) if (e.live && (e.at < at || (e.at == at && e.key < key))) return false
        time = at
        return true
    }

    override fun timer(ms: Long, tag: String?, fn: () -> Unit): () -> Unit = timerAt(time + maxOf(0L, ms), PRIO_ENGINE, tag, null, fn)

    override suspend fun sleep(ms: Long, signal: AbortSignal?) = sleepFor(ms, signal, PRIO_ENGINE)

    suspend fun sleepFor(ms: Long, signal: AbortSignal?, prio: Int = PRIO_ENGINE) {
        if (ms <= 0 || signal?.aborted == true) return
        suspendCancellableCoroutine<Unit> { cont ->
            var rm: (() -> Unit)? = null
            val cancel = timerAt(time + ms, prio) { rm?.invoke(); if (cont.isActive) cont.resume(Unit) }
            rm = signal?.onAbort { cancel(); if (cont.isActive) cont.resume(Unit) }
            cont.invokeOnCancellation { cancel(); rm?.invoke() }
        }
    }

    suspend fun sleepUntil(at: Long, prio: Int = PRIO_ENGINE) = sleepFor(at - time, null, prio)

    override suspend fun yieldTurn() = suspendCancellableCoroutine<Unit> { cont ->
        val cancel = timerAt(time, PRIO_ENGINE) { if (cont.isActive) cont.resume(Unit) }
        cont.invokeOnCancellation { cancel() }
    }

    fun endOfInstant(fn: () -> Unit) { eoi.addLast(fn) }

    /** Stops the simulation: [run] returns [Halted] instead of waiting for the run. */
    fun halt() { halted = true }

    private fun drain() { while (true) (ready.pollFirst() ?: return).run() }

    /** Runs [block] to completion on this timeline and returns its value, or [Halted]. Blocks the calling thread. */
    fun run(block: suspend CoroutineScope.() -> Any?): Any? {
        val job = SupervisorJob()
        val scope = CoroutineScope(dispatcher + job)
        val d = scope.async { block() }
        try {
            while (true) {
                drain()
                if (d.isCompleted) break
                if (halted) return Halted
                if (imm.isNotEmpty()) { curKey = null; imm.removeFirst()(); continue }
                while (q.isNotEmpty() && !q.peek().live) q.poll()
                val next = q.peek()
                if (next != null && next.at <= time) { q.poll(); curKey = next.key.takeIf { it.isFinite() }; next.fn(); continue }
                if (eoi.isNotEmpty()) { curKey = null; eoi.removeFirst()(); continue }
                if (next == null) throw IllegalStateException("virtual clock stalled: the run waits for something that never happens on this timeline")
                if (q.filter { it.live && it.at == next.at && it.prio == next.prio && it.key.isInfinite() && it.tag != null }.map { it.tag }.toSet().size > 1) ties++
                time = next.at
                q.poll(); curKey = next.key.takeIf { it.isFinite() }; next.fn()
            }
            @OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)
            return d.getCompleted()
        } finally {
            scope.cancel()
            try { drain() } catch (_: Throwable) { }
        }
    }
}

/**
 * The turns of a run (clock.js TurnGate, wave-2 fix 5). Engine work runs one continuation per turn: [observe] runs its
 * function now when no engine work has run in the current turn (claiming it), else queues it for a later turn (first
 * come first served). A turn is released by [macro] (VirtualClock.immediate on a virtual clock; on the real clock a task
 * queued on the run's dispatcher behind the claiming continuation), which also starts the next queued continuation.
 * Every turn is logged ({ id, atMs, seq, timer? }), and [seq] numbers every other recorded event of the run (usage
 * reports, executor ends, check points, decisions, a cancel) on the same counter. A replay places turns itself
 * ([placer], [timerPlacer]).
 */
class TurnGate(private val now: () -> Long, private val macro: (() -> Unit) -> Unit) {
    var claimed = false
        private set
    private val q = ArrayDeque<() -> Unit>()
    var n = 0L
        private set
    val log = ArrayList<Map<String, Any?>>()
    /** A replay's placement of a turn: true when it has scheduled `run` itself. */
    var placer: ((String, () -> Unit) -> Boolean)? = null
    /** A replay's placement of an engine timer: (at, key) or null. */
    var timerPlacer: ((String, Long) -> Pair<Long, Double>?)? = null

    fun seq(): Long = ++n
    fun claim() { if (claimed) return; claimed = true; macro { release() } }
    private fun release() { claimed = false; val next = q.removeFirstOrNull(); if (next != null) { claim(); next() } }
    /** Runs [fn] as the engine turn [id] (see the class comment); [timer]: the turn is an engine timer firing. */
    fun observe(id: String, timer: Boolean = false, fn: () -> Unit) {
        val run = { log.add(linkedMapOf<String, Any?>("id" to id, "atMs" to now(), "seq" to seq()).apply { if (timer) put("timer", true) }); fn() }
        if (placer?.invoke(id, run) == true) return
        if (!claimed) { claim(); run() } else q.addLast(run)
    }
    /** Queues [run] (a turn) behind the turns already waiting. */
    fun enqueue(run: () -> Unit) { q.addLast(run); if (!claimed) claim() }
    /** Returns in the turn [id] (a deferred continuation). */
    suspend fun turn(id: String) = suspendCancellableCoroutine<Unit> { cont -> observe(id) { if (cont.isActive) cont.resume(Unit) } }
}
