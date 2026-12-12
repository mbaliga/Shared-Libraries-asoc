package com.asystemofcells.loop.engine

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.delay

/**
 * Runtime primitives shared by [GraphRunner] and [LoopRunDriver]: an abort signal with JavaScript AbortSignal
 * semantics (listeners, no implicit coroutine cancellation: an executor that ignores it keeps running, as a careless
 * or remote executor would), the executor seam, and the errors an executor throws to steer the terminal state (§9).
 */
class AbortSignal {
    @Volatile var aborted = false
        private set
    var reason: Any? = null
        private set
    private val listeners = ArrayList<() -> Unit>()
    private val done = CompletableDeferred<Unit>()

    fun abort(reason: Any? = null) {
        val fire: List<() -> Unit>
        synchronized(this) {
            if (aborted) return
            aborted = true; this.reason = reason
            fire = listeners.toList(); listeners.clear()
        }
        done.complete(Unit)
        for (f in fire) try { f() } catch (_: Throwable) { }
    }

    /** Calls [fn] once on abort (at once when already aborted). Returns a remover. */
    fun onAbort(fn: () -> Unit): () -> Unit {
        synchronized(this) {
            if (!aborted) { listeners.add(fn); return { synchronized(this) { listeners.remove(fn) } } }
        }
        fn()
        return {}
    }

    /** Suspends until aborted (forever, if never). */
    suspend fun await() = done.await()

    companion object {
        /** A signal that aborts when any of [signals] does (AbortSignal.any). */
        fun any(vararg signals: AbortSignal?): AbortSignal {
            val s = AbortSignal()
            for (x in signals) if (x != null) { if (x.aborted) { s.abort(x.reason); break }; x.onAbort { s.abort(x.reason) } }
            return s
        }
    }
}

/** A failure an executor (or the engine) raises; [failureClass] is matched against retryableFailureClasses. */
open class LoopError(message: String, failureClass: String? = null, val code: String? = null) : RuntimeException(message) {
    /** Settable, as JS executors set `e.failureClass` on any error. */
    var failureClass: String? = failureClass
    open val notDispatched: Boolean get() = false
    /** The JavaScript error name this error carries in recordings (errorRecord). */
    open val jsName: String get() = this::class.simpleName ?: "Error"
}
/** A generic executor failure with an optional failure class (JS name 'Error' unless given). */
class ExecutorError(m: String, failureClass: String? = null, code: String? = null, val name: String = "Error") : LoopError(m, failureClass, code) {
    override val jsName: String get() = name
}
/** Replay only (runtime-12): a replayed attempt that failed; [original] is the error the recorded attempt ended with. */
class ReplayedAttemptError(val original: Throwable, val timeout: Boolean = false, val settled: Boolean = true) : RuntimeException(original.message ?: "replayed failure")

/** What a failed attempt ended with, as recorded for replay (graph-runner.js errorRecord). */
fun errorRecord(e: Throwable?): Map<String, Any?>? {
    if (e == null) return null
    val out = linkedMapOf<String, Any?>("name" to jsErrorName(e), "message" to (e.message ?: e.toString()))
    if (e is LoopError) {
        e.failureClass?.let { out["failureClass"] = it }
        e.code?.let { out["code"] = it }
    }
    if (e is BudgetExhaustedError && e.dimension != null) out["dimension"] = e.dimension
    return out
}

/** The JavaScript `name` of an error. */
fun jsErrorName(e: Throwable): String = when (e) {
    is LoopError -> e.jsName
    is Gateway.ReplayDivergenceError -> "ReplayDivergenceError"
    else -> "Error"
}

/** The recorded error of a failed attempt as an instance of the class the runner reads (run-driver.js rebuildError). */
fun rebuildError(rec: Map<*, *>?): Throwable {
    val name = (rec?.get("name") as? String) ?: "Error"
    val msg = (rec?.get("message") as? String) ?: "replayed failure"
    val fc = rec?.get("failureClass") as? String
    val code = rec?.get("code") as? String
    val e: LoopError = when (name) {
        "BudgetExhaustedError" -> BudgetExhaustedError(msg, rec?.get("dimension") as? String)
        "PolicyBoundaryError" -> PolicyBoundaryError(msg)
        "SideEffectsPossibleError" -> SideEffectsPossibleError(msg)
        "TargetStateUnknownError" -> TargetStateUnknownError(msg)
        "TimeoutError" -> TimeoutError(msg)
        "NotDispatchedError" -> NotDispatchedError(msg)
        else -> ExecutorError(msg, null, code, name)
    }
    if (fc != null) e.failureClass = fc
    return e
}
class PolicyBoundaryError(m: String) : LoopError(m)
class SideEffectsPossibleError(m: String) : LoopError(m)
class TargetStateUnknownError(m: String) : LoopError(m)
class TimeoutError(m: String) : LoopError(m, "TIMEOUT")
/** States positively that nothing was dispatched: a side-effecting node keeps its declared failure state. */
class NotDispatchedError(m: String) : LoopError(m) { override val notDispatched get() = true }
/** A budget the executor enforces itself ran out; [dimension] is steps|wall|tokens|cost|toolCalls|rounds. */
class BudgetExhaustedError(m: String, val dimension: String? = null) : LoopError(m)
/** The attempt was aborted through its signal (the JS AbortError). */
class AbortError(m: String = "aborted") : LoopError(m)
/** A subloop that cannot run (depth, resolution, digest, definition, authority): never dispatched, never retried. */
class SubloopError(m: String, code: String, val state: String? = null) : LoopError(m, code, code) { override val notDispatched get() = true }
/** The child ran and failed; retryable, failure class SUBLOOP_FAILED. */
class SubloopFailedError(m: String, val state: String? = null) : LoopError(m, "SUBLOOP_FAILED")

/** What an executor sees of the run. */
class ExecContext(
    val signal: AbortSignal,
    val params: Map<String, Any?>,
    val objective: String,
    val node: Map<*, *>,
    val round: Int,
    val role: String,
    val idempotencyKey: String?,
    val attempt: Int,
    val subloopDepth: Int,
    val branch: String?,
    private val usageFn: () -> Map<String, Any?>,
    private val remainingFn: () -> Map<String, Any?>,
    val outputs: Map<String, Any?>,
    val emit: (String, Map<String, Any?>) -> Unit,
    /** Reports usage of this attempt: {tokensIn, tokensOut, tier, provider, model, measured, cost, toolCalls, hosts}. */
    val reportUsage: (Map<String, Any?>) -> Unit,
    internal val note: ((Map<String, Any?>) -> Unit)? = null,
    /** Streamed output (RunProgress step_delta, WP-16): a chunk of this step's text as it is produced. */
    val delta: (String?) -> Unit = {},
    /** The attempt record (the engine's subloop executor notes its carve and child steps on it). */
    internal val attemptRec: GraphRunner.Attempt? = null,
    /** Adds a subloop child's step count to the run's steps (the replay player re-applies a recorded one). */
    internal val addChildSteps: ((Long) -> Unit)? = null,
    /** Timeline replay: the recorded timeout of this attempt happens now. */
    internal val timeoutNow: (() -> Unit)? = null,
    /** What-if only (wave-2 fix 5): the attempt was stopped where the recorded run did not stop it, so what it spent is
     *  an upper bound: its charge is followed by an unknown cost (and, with counts, unknown token and tool-call counts). */
    internal val cutUnknown: ((String, Boolean) -> Unit)? = null,
) {
    val usage: Map<String, Any?> get() = usageFn()
    val remaining: Map<String, Any?> get() = remainingFn()
}

/** The executor seam: hosts bind one per nodeId, implementation ref or category. The engine never calls a model, tool
 *  or network itself. */
fun interface Executor {
    suspend fun execute(node: Map<*, *>, input: Map<String, Any?>, ctx: ExecContext): Any?
}

/** The failure class of an error, for RetryPolicy.retryableFailureClasses. */
fun failureClassOf(e: Throwable?): String = when {
    e == null -> "UNCLASSIFIED"
    e is LoopError && !e.failureClass.isNullOrEmpty() -> e.failureClass!!
    e is LoopError && !e.code.isNullOrEmpty() -> e.code!!
    e is TimeoutError -> "TIMEOUT"
    else -> "UNCLASSIFIED"
}

fun isAbortError(e: Throwable?): Boolean = e is AbortError

internal suspend fun sleepFor(ms: Long, signal: AbortSignal?) {
    if (ms <= 0 || signal?.aborted == true) return
    val done = CompletableDeferred<Unit>()
    val remove = signal?.onAbort { done.complete(Unit) }
    try {
        kotlinx.coroutines.withTimeoutOrNull(ms) { done.await() }
    } finally { remove?.invoke() }
}

/** Lets timers and other coroutines run (a macrotask turn in JS). */
internal suspend fun yieldTick() = kotlinx.coroutines.yield()
