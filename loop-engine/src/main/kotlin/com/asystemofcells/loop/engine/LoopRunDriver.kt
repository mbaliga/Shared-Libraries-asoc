package com.asystemofcells.loop.engine

import com.asystemofcells.loop.canon.Digest
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.launch
import java.time.Instant
import java.time.ZoneOffset
import java.time.format.DateTimeFormatter

/** The §9 run state table (port of states.js; Kotlin RunState). */
object States {
    val NON_TERMINAL = listOf("CREATED", "PREFLIGHT", "WAITING_BINDING", "WAITING_AUTHORITY", "READY", "RUNNING", "WAITING_USER", "SUSPENDED", "CANCELLING")
    val TERMINAL = listOf("SUCCEEDED_VERIFIED", "SUCCEEDED_UNVERIFIED", "STOPPED_BUDGET", "STOPPED_POLICY", "FAILED_SAFE", "FAILED_SIDE_EFFECTS_POSSIBLE", "TARGET_STATE_UNKNOWN", "CANCELLED")
    private val TRANSITIONS = mapOf(
        "CREATED" to listOf("PREFLIGHT"),
        "PREFLIGHT" to listOf("WAITING_BINDING", "WAITING_AUTHORITY", "FAILED_SAFE"),
        "WAITING_BINDING" to listOf("WAITING_AUTHORITY", "CANCELLING"),
        "WAITING_AUTHORITY" to listOf("READY", "CANCELLING"),
        "READY" to listOf("RUNNING"),
        "RUNNING" to listOf("WAITING_USER", "SUSPENDED", "CANCELLING", "STOPPED_BUDGET", "STOPPED_POLICY", "SUCCEEDED_VERIFIED", "SUCCEEDED_UNVERIFIED", "FAILED_SAFE", "FAILED_SIDE_EFFECTS_POSSIBLE", "TARGET_STATE_UNKNOWN"),
        "WAITING_USER" to listOf("RUNNING", "CANCELLING"),
        "SUSPENDED" to listOf("RUNNING", "CANCELLING"),
        "CANCELLING" to listOf("CANCELLED", "TARGET_STATE_UNKNOWN"),
    )
    fun isTerminal(s: String?) = s in TERMINAL
    fun isValidTransition(from: String?, to: String) = !isTerminal(from) && TRANSITIONS[from].orEmpty().contains(to)

    /** Problems with a whole event log (states.js checkEventSequence); empty = legal. */
    fun checkEventSequence(events: List<Map<String, Any?>>): List<String> {
        if (events.isEmpty()) return listOf("event log is empty")
        val p = ArrayList<String>()
        if (events[0]["toState"] != "CREATED") p.add("first event must enter CREATED")
        if (events[0]["fromState"] != null) p.add("initiating event must have no fromState")
        for (i in 1 until events.size) {
            val e = events[i]
            if (e["fromState"] != events[i - 1]["toState"]) p.add("event $i: fromState ${e["fromState"]} does not follow ${events[i - 1]["toState"]}")
            if (!isValidTransition(e["fromState"] as String?, e["toState"] as String)) p.add("event $i: illegal transition ${e["fromState"]} -> ${e["toState"]}")
        }
        return p
    }
}

class IllegalTransitionError(a: String?, b: String) : IllegalStateException("'$a' -> '$b' is not a valid LOOP_ENGINEERING_SPEC_V2.1 §9 transition")

/**
 * The §9 lifecycle around [GraphRunner] (port of web/loop-engine/run-driver.js): the state machine is live (states
 * are entered as they happen, so a UI sees WAITING_USER, SUSPENDED and CANCELLING), every transition is checked, and
 * the result is a LoopRun that validates against loop-run.schema.json with real per-attempt timestamps. Preflight
 * runs static validation, params, executor binding and the TYPED_TOOL egress plan (WP-17b) before anything runs.
 */
class LoopRunDriver(
    val executors: Map<String, Executor> = emptyMap(),
    val gatewayPolicy: Gateway.Policy = Gateway.ConditionPolicy,
    val tokenCounter: (suspend (Map<*, *>, Map<String, Any?>, Any?) -> Map<String, Any?>?)? = null,
    val idGenerator: () -> String = { "run_" + java.util.UUID.randomUUID().toString().replace("-", "").take(20) },
    val now: () -> Long = System::currentTimeMillis,
    val cancelGraceMs: Long? = null,
    val pricingBook: Pricing.PricingBook? = null,
    val tierOf: ((Map<*, *>) -> String?)? = null,
    /** clock.js: a clock (a [VirtualClock]) for every wait of the run; its now() is the run's clock. */
    val clock: LoopClock? = null,
) {
    private val clockNow: () -> Long = if (clock != null) ({ clock.now() }) else now

    companion object {
        private val ISO = DateTimeFormatter.ofPattern("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'").withZone(ZoneOffset.UTC)
        fun iso(ms: Long): String = ISO.format(Instant.ofEpochMilli(ms))
        val UNKNOWN_DIGEST = "sha256:" + "0".repeat(64)
        private val BUDGET_CATEGORY = mapOf(
            "steps" to "BUDGET_STEPS_EXHAUSTED", "wall" to "BUDGET_WALL_CLOCK_EXHAUSTED", "tokens" to "BUDGET_TOKENS_EXHAUSTED",
            "cost" to "BUDGET_COST_EXHAUSTED", "toolCalls" to "BUDGET_TOOL_CALLS_EXHAUSTED", "visits" to "BUDGET_STEPS_EXHAUSTED",
        )
        private val FAILURE_CATEGORY = mapOf(
            "FAILED_SAFE" to "NODE_FAILURE_NO_SIDE_EFFECTS", "FAILED_SIDE_EFFECTS_POSSIBLE" to "NODE_FAILURE_SIDE_EFFECTS_POSSIBLE",
            "TARGET_STATE_UNKNOWN" to "SIDE_EFFECT_OUTCOME_UNCONFIRMED", "STOPPED_POLICY" to "POLICY_BOUNDARY", "CANCELLED" to "CANCELLATION_REQUESTED",
        )
        private val SIDE_EFFECT_STATE = mapOf("FAILED_SIDE_EFFECTS_POSSIBLE" to "PARTIAL", "TARGET_STATE_UNKNOWN" to "UNKNOWN")
        private val SIDE_EFFECT_RANK = mapOf("NONE" to 0, "PARTIAL" to 1, "UNKNOWN" to 2)
        private val FORCED_PATH = mapOf(
            "CREATED" to listOf("PREFLIGHT", "FAILED_SAFE"), "PREFLIGHT" to listOf("FAILED_SAFE"), "WAITING_BINDING" to listOf("CANCELLING", "CANCELLED"),
            "WAITING_AUTHORITY" to listOf("CANCELLING", "CANCELLED"), "READY" to listOf("RUNNING", "FAILED_SAFE"), "RUNNING" to listOf("FAILED_SAFE"),
            "WAITING_USER" to listOf("RUNNING", "FAILED_SAFE"), "SUSPENDED" to listOf("RUNNING", "FAILED_SAFE"), "CANCELLING" to listOf("CANCELLED"),
        )

        /** The terminal reason category for a structured stop (classification never parses the detail string). */
        fun stopCategory(stop: Map<String, Any?>): String? = when (stop["kind"]) {
            "end" -> null
            "budget", "cap" -> BUDGET_CATEGORY[stop["dimension"]] ?: "BUDGET_STEPS_EXHAUSTED"
            "policy" -> "POLICY_BOUNDARY"
            "cancelled" -> "CANCELLATION_REQUESTED"
            "dead-end" -> "NODE_FAILURE_NO_SIDE_EFFECTS"
            "failure" -> {
                val st = stop["state"] as String? ?: "FAILED_SAFE"
                if (st == "STOPPED_BUDGET") BUDGET_CATEGORY[stop["dimension"]] ?: "NODE_FAILURE_NO_SIDE_EFFECTS" else FAILURE_CATEGORY[st] ?: "NODE_FAILURE_NO_SIDE_EFFECTS"
            }
            else -> "VALIDATION_FAILURE"
        }

        /** LoopRun.sideEffectState from what actually happened (run-driver.js deriveSideEffectState). */
        fun deriveSideEffectState(runState: String?, res: GraphRunner.Result?, floor: String?): String {
            if (runState == "SUCCEEDED_VERIFIED" || runState == "SUCCEEDED_UNVERIFIED") return "COMPLETED"
            var level = SIDE_EFFECT_STATE[runState] ?: "NONE"
            fun raise(v: String) { if (SIDE_EFFECT_RANK[v]!! > SIDE_EFFECT_RANK[level]!!) level = v }
            if (floor != null && floor in SIDE_EFFECT_RANK) raise(floor)
            for (a in res?.attempts.orEmpty()) {
                if (a.sideEffectClass !in GraphRunner.EXTERNAL_SIDE_EFFECTS || !a.dispatched) continue
                raise(if (!a.settled && a.outcome != "SUCCEEDED") "UNKNOWN" else "PARTIAL")
            }
            return level
        }
    }

    /** The host's tool registry and the user's confirmation: turns on the egress preflight (WP-17b). */
    class ToolPlan(val registry: Egress.ToolRegistry, val confirmation: Egress.Confirmation?)

    class StartOptions(
        val params: Map<String, Any?> = emptyMap(),
        val budget: Map<*, *>? = null,
        val hardCap: Int = 24,
        val visitCap: Long? = null,
        val nodeVisitCap: Long? = null,
        val resolveBinding: (suspend () -> Boolean)? = null,
        val resolveAuthority: (suspend () -> Boolean)? = null,
        val authorize: (suspend (Map<*, *>, Map<String, Any?>) -> Boolean)? = null,
        val onStep: (suspend (Map<String, Any?>) -> Unit)? = null,
        val onDecision: (suspend (Map<String, Any?>) -> String?)? = null,
        val signal: AbortSignal? = null,
        val replay: Map<*, *>? = null,
        val sourceRef: Map<String, Any?>? = null,
        val bindingProfileRef: Map<String, Any?>? = null,
        val pricingBook: Pricing.PricingBook? = null,
        val tierOf: ((Map<*, *>) -> String?)? = null,
        val budgetPool: UsageMeter.BudgetPool? = null,
        val maxParallel: Int? = null,
        val resolveSubloop: (suspend (String, Map<String, Any?>) -> Any?)? = null,
        val toolPlan: ToolPlan? = null,
        /** A timeline recording replays as 'recorded' (replayRun) or 'whatIf' (replayWhatIf) on this driver's VirtualClock. */
        val replayMode: String? = null,
        val onReplayControl: ((TimelineReplay.Controller) -> Unit)? = null,
        /** A what-if's model of a call it stops where the recorded run did not: 'upperBound' (the default: charged everything
         *  the recorded call reported, its cost then unknown) or 'runOn' (it goes on as recorded). */
        val stoppedCalls: String = "upperBound",
    )

    /** What a finished run produced. */
    class Outcome(val run: Map<String, Any?>, val result: GraphRunner.Result?, val ledger: List<Map<String, Any?>>, val recording: Map<String, Any?>?)

    /** A live run. */
    inner class Handle internal constructor(val runId: String) {
        internal val listeners = LinkedHashMap<String, MutableList<(Map<String, Any?>) -> Unit>>()
        internal val ledger = ArrayList<Map<String, Any?>>()
        internal val eventLog = ArrayList<MutableMap<String, Any?>>()
        internal val userInterventions = ArrayList<Map<String, Any?>>()
        @Volatile var state: String? = null
            internal set
        internal var cancelRequested = false
        internal var suspendRequested = false
        internal var resumeWaiter: CompletableDeferred<Unit>? = null
        internal var decisionWaiter: Pair<CompletableDeferred<String>, Map<String, Any?>>? = null
        internal val ac = AbortSignal()
        // when a cancel was requested and how far the run had got (a timeline replay re-applies it there)
        internal var cancelAtMs: Long? = null
        internal var cancelMark: Pair<Int, Int>? = null
        internal var cancelSeq: Long? = null
        internal var gate: TurnGate? = null
        internal var runnerCounts: (() -> Pair<Int, Int>)? = null
        lateinit var promise: Deferred<Outcome>
            internal set

        fun on(type: String, fn: (Map<String, Any?>) -> Unit): () -> Unit { listeners.getOrPut(type) { ArrayList() }.add(fn); return { listeners[type]?.remove(fn) } }
        val events: List<Map<String, Any?>> get() = eventLog.toList()
        val ledgerEntries: List<Map<String, Any?>> get() = ledger.toList()
        val pendingDecision: Boolean get() = decisionWaiter != null
        val decisionRequest: Map<String, Any?>? get() = decisionWaiter?.second

        internal fun intervene(kind: String, extra: Map<String, Any?> = emptyMap()) {
            userInterventions.add(linkedMapOf<String, Any?>("interventionId" to "int_${userInterventions.size + 1}", "occurredAtUtc" to iso(clockNow()), "kind" to kind) + extra)
        }

        fun cancel(reason: String = "cancelled by user") {
            if (States.isTerminal(state) || cancelRequested) return
            cancelRequested = true
            cancelAtMs = clockNow(); cancelSeq = gate?.seq(); cancelMark = runnerCounts?.invoke()
            intervene("CANCELLATION_REQUESTED", mapOf("details" to reason))
            ac.abort(reason); resumeWaiter?.complete(Unit); decisionWaiter?.first?.complete("cancelled")
        }

        /** Answers a pending WAITING_USER decision ('retry' or 'fail'); false when none is pending. */
        fun decide(action: String): Boolean { val w = decisionWaiter ?: return false; w.first.complete(if (action == "retry") "retry" else "fail"); return true }

        fun suspend() { if (state == "RUNNING") { suspendRequested = true; intervene("SUSPEND_REQUESTED") } }
        fun resume() { if (suspendRequested) { suspendRequested = false; intervene("RESUME_REQUESTED"); resumeWaiter?.complete(Unit) } }
    }

    private object Aborted

    /** Starts a run in [scope] and returns its live handle. */
    fun start(scope: CoroutineScope, def: Map<*, *>, objective: String, opts: StartOptions = StartOptions()): Handle {
        val runId = idGenerator()
        val h = Handle(runId)
        var evtN = 0
        var doneEmitted = false
        // the run's coroutines are children of the caller's job (cancelling the caller's scope cancels the run), and what is
        // left of them once the run has finished is cancelled (wave-2 fix 5: nothing of it stays on the caller's dispatcher)
        val runJob = SupervisorJob(scope.coroutineContext[Job])
        val runScope = CoroutineScope(scope.coroutineContext + runJob)
        // the run's engine turns and event sequence (TurnGate), shared with the runner
        val gate = TurnGate({ clockNow() }, if (clock is VirtualClock) ({ fn -> clock.immediate(fn) }) else ({ fn -> runScope.launch { fn() } }))
        h.gate = gate
        // every WAITING_USER decision and how it ended, for the recording (runtime-12)
        val decisions = ArrayList<Map<String, Any?>>()
        // replay (runtime-12): the recorded run's own stop (wall clock, cancel, decisions, authorize) is replayed, not
        // re-derived from the live clock or a live host
        // a recording with the attempt timeline (version 2) is re-executed on this driver's VirtualClock (TimelineReplay.kt);
        // without one it replays the earlier way: per node, the recorded stop replayed in place
        val timelineCtl = if (opts.replay != null && TimelineReplay.isTimelineRecording(opts.replay) && clock is VirtualClock)
            TimelineReplay.Controller(opts.replay, clock, if (opts.replayMode == "whatIf") "whatIf" else "recorded", gate, opts.stoppedCalls) { r -> h.cancel(r) } else null
        timelineCtl?.let { opts.onReplayControl?.invoke(it) }
        val replayCtl = if (timelineCtl != null) null else opts.replay?.let { Replay.Control(it) { h.cancel("replayed cancellation") } }

        fun emitEvent(type: String, data: Map<String, Any?> = emptyMap()) {
            if (doneEmitted) {
                val lateData = if (type == "hook:late") data else mapOf("hook" to "emit", "eventType" to type)
                for (fn in h.listeners["hook:late"].orEmpty() + h.listeners["*"].orEmpty()) try { fn(linkedMapOf<String, Any?>("type" to "hook:late", "runId" to runId) + lateData) } catch (_: Throwable) { }
                return
            }
            h.ledger.add(linkedMapOf<String, Any?>("seq" to h.ledger.size, "atMs" to clockNow(), "type" to type) + data)
            if (type == "done") doneEmitted = true
            for (fn in h.listeners[type].orEmpty().toList() + h.listeners["*"].orEmpty().toList()) try { fn(linkedMapOf<String, Any?>("type" to type, "runId" to runId) + data) } catch (_: Throwable) { }
        }
        fun enter(to: String, description: String, nodeId: String? = null, metadata: Map<String, Any?>? = null) {
            val st = h.state
            if (st != null && !States.isValidTransition(st, to)) throw IllegalTransitionError(st, to)
            if (st == null && to != "CREATED") throw IllegalTransitionError("(none)", to)
            val ev = linkedMapOf<String, Any?>("eventId" to "evt_${runId}_${++evtN}", "occurredAtUtc" to iso(clockNow()), "toState" to to, "description" to description, "fromState" to st, "nodeId" to nodeId)
            if (metadata != null) ev["metadata"] = LinkedHashMap(metadata)
            h.eventLog.add(ev)
            h.state = to
            emitEvent("state", linkedMapOf("from" to st, "to" to to, "description" to description, "nodeId" to nodeId))
        }

        val control = object : GraphRunner.Control {
            override fun enter(to: String, description: String, nodeId: String?, metadata: Map<String, Any?>?) {
                if (to == "WAITING_USER") emitEvent("wait", mapOf("nodeId" to nodeId))
                enter(to, description, nodeId, metadata)
                if (to == "RUNNING" && nodeId != null && metadata?.get("humanDecision") == "SUPPLIED") {
                    h.intervene(if (metadata["category"] == "WAIT_EVENT_GATE") "WAIT_EVENT_SUPPLIED" else "HUMAN_DECISION_SUPPLIED", mapOf("nodeId" to nodeId))
                }
            }
            override fun isCancelled() = h.cancelRequested
            override suspend fun decide(request: Map<String, Any?>, signal: AbortSignal?): String {
                if (h.cancelRequested) return "cancelled"
                val entered = h.state != "WAITING_USER"
                val nodeId = request["nodeId"] as String?
                if (entered) enter("WAITING_USER", "Waiting for a decision at '$nodeId': ${request["kind"]}.", nodeId, mapOf("decisionKind" to request["kind"]))
                val answer = CompletableDeferred<String>()
                h.decisionWaiter = answer to LinkedHashMap(request)
                val rm = signal?.onAbort { answer.complete("stopped") }
                emitEvent("decision", request)
                val onDecision: (suspend (Map<String, Any?>) -> String?)? = if (timelineCtl != null) { r -> timelineCtl.onDecision(r) } else if (replayCtl != null) { r -> replayCtl.onDecision(r) } else opts.onDecision
                val asker = if (onDecision != null) runScope.launch {
                    val x = try { onDecision.invoke(LinkedHashMap(request)) } catch (e: Throwable) { if (e is kotlinx.coroutines.CancellationException) throw e; "fail" }
                    answer.complete(x ?: "fail")
                } else null
                val d = answer.await()
                asker?.cancel()
                rm?.invoke()
                h.decisionWaiter = null
                timelineCtl?.decided()
                val outcome = if (h.cancelRequested || d == "cancelled") "cancelled" else if (d == "stopped") "stopped" else if (d == "retry") "retry" else "fail"
                decisions.add(linkedMapOf("nodeId" to nodeId, "kind" to request["kind"], "attempt" to request["attempt"], "action" to outcome, "atMs" to clockNow(), "seq" to gate.seq()))
                if (h.cancelRequested || d == "cancelled") return "cancelled"
                if (d == "stopped") {
                    if (entered) enter("RUNNING", "No decision at '$nodeId' before the wall-clock budget ran out.", nodeId, mapOf("decisionKind" to request["kind"], "decision" to "NOT_SUPPLIED"))
                    return "stopped"
                }
                val action = if (d == "retry") "retry" else "fail"
                h.intervene("HUMAN_DECISION_SUPPLIED", mapOf("nodeId" to nodeId, "details" to "${request["kind"]}: $action"))
                if (entered) enter("RUNNING", "Decision supplied at '$nodeId': $action.", nodeId, mapOf("decisionKind" to request["kind"], "decision" to action))
                return action
            }
            override suspend fun checkpoint() {
                if (h.suspendRequested && !h.cancelRequested) {
                    enter("SUSPENDED", "Operational pause requested.")
                    val w = CompletableDeferred<Unit>()
                    h.resumeWaiter = w
                    if (!h.suspendRequested || h.cancelRequested) w.complete(Unit)
                    w.await()
                    h.resumeWaiter = null
                    if (!h.cancelRequested) enter("RUNNING", "Run resumed.")
                }
            }
        }
        opts.signal?.let { s -> if (s.aborted) h.cancel("external signal aborted") else s.onAbort { h.cancel("external signal aborted") } }

        suspend fun <T> raceAbort(block: suspend () -> T): Any? {
            val d = CompletableDeferred<Any?>()
            val rm = h.ac.onAbort { d.complete(Aborted) }
            val j = runScope.launch { try { d.complete(block()) } catch (e: Throwable) { d.completeExceptionally(e) } }
            try { return d.await() } finally { rm(); if (!j.isCompleted) j.cancel() }
        }

        h.promise = runScope.async {
            val params = opts.params
            val sourceRef = opts.sourceRef ?: linkedMapOf("draftId" to "draft-local", "draftRevisionNumber" to 0)
            val bindingProfileRef = opts.bindingProfileRef ?: linkedMapOf("objectId" to "binding-local")
            val createdAt = iso(clockNow())
            var recorder: Gateway.RecordingPolicy? = null
            var digest: String? = null
            var result: GraphRunner.Result? = null
            // what the run was bound to, for the recording (the tier of each node, the prices, which host hooks ran)
            var runTierOf: ((Map<*, *>) -> String?)? = null; var runBook: Pricing.PricingBook? = null; var runAuthorize = false; var runTokenCounter = false

            fun build(terminalReason: Map<String, Any?>, res: GraphRunner.Result?, floor: String?): Map<String, Any?> {
                val run = linkedMapOf<String, Any?>(
                    "schemaVersion" to "1.0.0", "runId" to runId, "definitionDigest" to (digest ?: UNKNOWN_DIGEST), "sourceRef" to sourceRef,
                    "bindingProfileRef" to bindingProfileRef, "runState" to h.state, "createdAtUtc" to createdAt, "parameters" to params, "targetDecisions" to emptyList<Any?>(),
                    "eventLog" to h.eventLog.map { LinkedHashMap(it) },
                    "nodeAttempts" to res?.attempts.orEmpty().map { a ->
                        linkedMapOf<String, Any?>("nodeId" to a.nodeId, "attemptNumber" to a.attemptNumber, "startedAtUtc" to iso(a.startedAtMs), "endedAtUtc" to a.endedAtMs?.let(::iso),
                            "outcome" to a.outcome, "nodeCategory" to a.nodeCategory).apply {
                            if (a.idempotencyKeyUsed != null) put("idempotencyKeyUsed", a.idempotencyKeyUsed)
                            a.charge?.let { c -> put("usage", linkedMapOf("tokensIn" to c.tokensIn, "tokensOut" to c.tokensOut, "toolCalls" to c.toolCalls, "tier" to c.tier,
                                "cost" to when (c.cost.state) { "priced" -> linkedMapOf("amountMinor" to c.cost.minor, "currency" to res?.currency).apply { if (Budget.costMicroOf(c.cost) % Budget.MICRO_PER_MINOR != 0L) put("microMinor", Budget.costMicroOf(c.cost)) }; "free" -> linkedMapOf("amountMinor" to 0L, "currency" to res?.currency); else -> linkedMapOf("unknown" to true, "reason" to c.cost.reason) })) }
                        }
                    },
                    "userInterventions" to h.userInterventions.toList(),
                    "outputs" to (if (res != null && (res.reachedEnd || res.steps.isNotEmpty())) {
                        val fo = res.finalOutput
                        val text = (if (fo is String) fo else Js.stringify(fo ?: "")).let { if (it.length > 500) it.substring(0, 500) else it }
                        linkedMapOf("primaryResult" to fo, "artifacts" to emptyList<Any?>(), "receipts" to emptyList<Any?>(), "warnings" to emptyList<Any?>(), "humanReadableSummary" to text.ifEmpty { null })
                    } else null),
                    "terminalReason" to terminalReason, "authorityGrants" to emptyList<Any?>(),
                    "sideEffectState" to deriveSideEffectState(h.state, res, floor), "updatedAtUtc" to iso(clockNow()),
                    "usage" to res?.usage?.let { u -> linkedMapOf("tokensIn" to u["tokensIn"], "tokensOut" to u["tokensOut"], "cost" to u["cost"], "costMicroMinor" to u["costMicroMinor"], "toolCalls" to u["toolCalls"], "steps" to u["steps"], "attempts" to u["attempts"], "rounds" to u["rounds"], "tierSplit" to u["tierSplit"], "overshoot" to (u["overshoot"] ?: emptyList<Any?>())) },
                )
                return run
            }
            fun done(terminalReason: Map<String, Any?>, res: GraphRunner.Result?, floor: String? = null): Outcome {
                val run = build(terminalReason, res, floor)
                val recording = try {
                    if (recorder != null && res != null) makeRecording(digest ?: UNKNOWN_DIGEST, opts, objective, res, recorder!!, decisions,
                        RecordingExtra(def, h.cancelAtMs, h.cancelMark, cancelGraceMs, runTierOf, runBook, runAuthorize, runTokenCounter, h.cancelSeq, opts.onStep != null, if (clock != null) "virtual" else "real")) else null
                } catch (_: Throwable) { null }
                // RunProgress v1 run_finished (WP-16) reads the runner's stop alongside the §9 state
                emitEvent("done", linkedMapOf("runState" to h.state, "terminalReason" to terminalReason, "stoppedBecause" to (res?.stoppedBecause ?: terminalReason["detail"]),
                    "reachedEnd" to (res?.reachedEnd == true), "stepCount" to (res?.steps?.size ?: 0), "elapsedMs" to (res?.elapsedMs ?: 0L)))
                return Outcome(run, res, h.ledger.toList(), recording)
            }
            fun tr(category: String?, detail: String) = linkedMapOf<String, Any?>("category" to category, "detail" to detail)
            fun cancelBeforeRun(detail: String): Outcome {
                if (h.state != "CANCELLING") enter("CANCELLING", "Cancellation requested before execution started.")
                enter("CANCELLED", "Run cancelled before execution started.")
                return done(tr("CANCELLATION_REQUESTED", detail), null)
            }

            try {
                // a definition the canonicalizer refuses (a legacy fractional cost.amount, LOOP-PKG-003) is a validation
                // failure reported at preflight, not an internal error (run-driver.js; review MINOR 4)
                var digestProblem: String? = null
                try { digest = Digest.semanticDigest(def).digest } catch (e: com.asystemofcells.loop.canon.CanonicalizationError) { digestProblem = e.message }
                enter("CREATED", "Run initiated.")
                enter("PREFLIGHT", "Preflight: static validation, budget declaration, parameters, executors.")
                val report = Validate.validateDefinition(def)
                val problems = ArrayList<String>()
                if (digestProblem != null && report.findings.none { it.severity == "ERROR" && digestProblem.startsWith("${it.code}:") }) problems.add(digestProblem)
                if (!report.valid) problems.addAll(report.findings.filter { it.severity == "ERROR" }.map { "${it.code}: ${it.message}" })
                val missing = Params.missing(def, objective, params)
                if (missing.isNotEmpty()) problems.add("Missing params: ${missing.joinToString(", ")}")
                val execs = if (opts.replay == null) executors else timelineCtl?.executors(def) ?: Replay.executors(def, opts.replay, replayCtl)
                val resolver = if (opts.replay != null) null else opts.resolveSubloop
                for (n in GraphRunner.maps(def["nodes"])) {
                    if (!Js.truthy((n["config"] as? Map<*, *>)?.get("passthrough")) && GraphRunner.resolveExecutorKey(n, execs) == null && !(resolver != null && Subloop.isSubloopNode(n))) problems.add("No executor bound for node '${n["nodeId"]}'")
                }
                var egress: Egress.Verdict? = null
                if (opts.toolPlan != null) {
                    val plan = Egress.planRun(def, opts.toolPlan.registry, params)
                    egress = Egress.preflight(plan, opts.toolPlan.confirmation)
                    emitEvent("preflight:tools", linkedMapOf("plan" to plan, "verdict" to egress))
                }
                emitEvent("preflight", linkedMapOf("findings" to report.findings.map { it.toJson() }, "missing" to missing))
                if (problems.isEmpty() && egress != null) {
                    enter("FAILED_SAFE", "Preflight failed: ${egress.reason}.", egress.nodeId)
                    return@async done(tr(if (egress.code == "unconfirmed") "POLICY_BOUNDARY" else "VALIDATION_FAILURE", egress.reason), null)
                }
                if (problems.isNotEmpty()) {
                    enter("FAILED_SAFE", "Preflight failed: ${problems.size} problem(s).")
                    return@async done(tr("VALIDATION_FAILURE", if (missing.isNotEmpty() && problems.size == 1) "Missing params: ${missing.joinToString(", ")}" else problems.joinToString("; ")), null)
                }
                enter("WAITING_BINDING", "Awaiting execution-target binding.")
                if (h.cancelRequested) return@async cancelBeforeRun("Cancelled while awaiting execution-target binding.")
                val bound = raceAbort { opts.resolveBinding?.invoke() ?: true }
                if (bound === Aborted || h.cancelRequested) return@async cancelBeforeRun("Cancelled while awaiting execution-target binding.")
                if (bound != true) {
                    enter("CANCELLING", "Binding could not be resolved; cancelling.")
                    enter("CANCELLED", "Run cancelled: no execution target bound.")
                    return@async done(tr("CANCELLATION_REQUESTED", "Execution-target binding was not resolved."), null)
                }
                enter("WAITING_AUTHORITY", "Awaiting authority grant.")
                if (h.cancelRequested) return@async cancelBeforeRun("Cancelled while awaiting the authority grant.")
                val granted = raceAbort { opts.resolveAuthority?.invoke() ?: true }
                if (granted === Aborted || h.cancelRequested) return@async cancelBeforeRun("Cancelled while awaiting the authority grant.")
                if (granted != true) {
                    h.userInterventions.add(linkedMapOf("interventionId" to "int_authority", "occurredAtUtc" to iso(clockNow()), "kind" to "AUTHORITY_GRANT_DECLINED"))
                    enter("CANCELLING", "Authority not granted; cancelling.")
                    enter("CANCELLED", "Run cancelled: authority grant declined.")
                    return@async done(tr("CANCELLATION_REQUESTED", "Authority grant was declined."), null)
                }
                h.userInterventions.add(linkedMapOf("interventionId" to "int_authority", "occurredAtUtc" to iso(clockNow()), "kind" to "AUTHORITY_GRANT_APPROVED"))
                enter("READY", "Ready to run.")
                enter("RUNNING", "Execution started.")
                replayCtl?.started()

                var policy: Gateway.Policy = if (opts.replay != null) Gateway.ReplayPolicy(GraphRunner.maps(opts.replay["gateways"]).map(Gateway.Recorded::fromJson), gatewayPolicy) else gatewayPolicy
                if (timelineCtl != null) policy = timelineCtl.gatewayPolicy(policy as Gateway.ReplayPolicy, gatewayPolicy)
                recorder = Gateway.RecordingPolicy(policy)
                runBook = if (timelineCtl != null) timelineCtl.pricingBook else opts.pricingBook ?: pricingBook
                runTierOf = if (timelineCtl != null) timelineCtl.tierOf else if (replayCtl != null) replayCtl.tierOf else (opts.tierOf ?: tierOf)
                val tc = if (timelineCtl != null) timelineCtl.tokenCounter else if (replayCtl != null) replayCtl.tokenCounter else tokenCounter
                runTokenCounter = tc != null
                val runner = GraphRunner(execs, recorder!!, tc, now, cancelGraceMs ?: 25, runBook, runTierOf, clock = clock)
                val toolPlan = opts.toolPlan
                val authorize: (suspend (Map<*, *>, Map<String, Any?>) -> Boolean)? = if (timelineCtl != null) timelineCtl.authorize else if (replayCtl != null) replayCtl.authorize else if (toolPlan == null) opts.authorize else { node, ctx ->
                    if (Egress.isToolNode(node)) {
                        val gaps = Egress.callTimeGaps(node, toolPlan.registry, toolPlan.confirmation, params)
                        if (gaps.isNotEmpty()) throw IllegalStateException("${Egress.EGRESS_NOT_CONFIRMED}: ${gaps.joinToString(", ")}")
                    }
                    opts.authorize?.invoke(node, ctx) ?: true
                }
                runAuthorize = authorize != null
                timelineCtl?.started()
                result = runner.run(def, objective, GraphRunner.Options(
                    opts.hardCap, params, opts.budget, if (timelineCtl != null) timelineCtl.onStep else opts.onStep, h.ac, control, { t, d -> emitEvent(t, d); replayCtl?.onEmit(t, d) }, authorize, opts.visitCap, opts.nodeVisitCap,
                    runId, null, null, opts.budgetPool, opts.maxParallel, resolver, replayWall = timelineCtl?.replayWall ?: replayCtl?.wallSignal,
                    timeline = timelineCtl?.timeline, observe = { c -> h.runnerCounts = c }, gate = gate,
                ))
                val res = result!!
                val st = res.stop
                val detail = res.stoppedBecause
                when (st["kind"]) {
                    "end" -> {
                        val v = Validate.evaluateVerification(def, res.verifierResults)
                        if (v.allPassed) { enter("SUCCEEDED_VERIFIED", "Run stopped: reached end; every required verifier passed."); return@async done(tr("ALL_REQUIRED_VERIFIERS_PASSED", detail), res, "COMPLETED") }
                        val vp = def["verificationPolicy"] as? Map<*, *>
                        if (Js.truthy(vp?.get("requireVerificationForSuccess")) && (def["terminalStateMapping"] as? Map<*, *>)?.get("unverifiedSuccessAllowed") == false) {
                            enter("FAILED_SAFE", "Run reached its end but required verification is incomplete and unverified success is not allowed.")
                            return@async done(tr("REQUIRED_VERIFIER_INCOMPLETE", "$detail; verification incomplete"), res)
                        }
                        enter("SUCCEEDED_UNVERIFIED", "Run stopped: reached end; verification incomplete or none required.")
                        return@async done(tr("REQUIRED_VERIFIER_INCOMPLETE", detail), res, "COMPLETED")
                    }
                    "cancelled" -> {
                        enter("CANCELLING", "Cancellation requested; stopping in-flight work.")
                        val inf = st["inFlight"] as? Map<*, *>
                        if (inf != null && inf["settled"] == false && inf["sideEffectClass"] in GraphRunner.EXTERNAL_SIDE_EFFECTS) {
                            enter("TARGET_STATE_UNKNOWN", "In-flight node '${inf["nodeId"]}' could not be confirmed stopped.", inf["nodeId"] as String?)
                            return@async done(tr("CANCELLATION_TARGET_UNCONFIRMED", "node '${inf["nodeId"]}' (${inf["sideEffectClass"]}) still in flight"), res, "UNKNOWN")
                        }
                        enter("CANCELLED", "Run cancelled mid-execution.")
                        return@async done(tr("CANCELLATION_REQUESTED", detail), res)
                    }
                    "budget", "cap" -> {
                        val d = (st["detail"] as String?)?.let { "$detail: $it" } ?: detail
                        enter("STOPPED_BUDGET", "Run stopped: $d.")
                        return@async done(tr(stopCategory(st), d), res)
                    }
                    "policy" -> { enter("STOPPED_POLICY", "Run stopped: $detail."); return@async done(tr("POLICY_BOUNDARY", detail), res) }
                    "failure" -> {
                        val s = st["state"] as String? ?: "FAILED_SAFE"
                        val nid = st["nodeId"] as String?
                        if (s == "CANCELLED") { enter("CANCELLING", "Node '$nid' failed; mapped to cancellation.", nid); enter("CANCELLED", "Run stopped: $detail.", nid) }
                        else enter(s, "Run stopped: $detail.", nid)
                        return@async done(tr(stopCategory(st), detail), res, SIDE_EFFECT_STATE[s] ?: "NONE")
                    }
                }
                enter("FAILED_SAFE", "Run stopped: $detail.", st["nodeId"] as String?)
                done(tr(stopCategory(st), detail), res)
            } catch (e: Throwable) {
                if (e is kotlinx.coroutines.CancellationException) throw e
                val message = e.message ?: e.toString()
                emitEvent("internal:error", mapOf("message" to message))
                try {
                    if (h.state == null) enter("CREATED", "Run initiated.")
                    if (!States.isTerminal(h.state)) for (to in FORCED_PATH[h.state].orEmpty()) enter(to, if (to == "FAILED_SAFE" || to == "CANCELLED") "Run stopped: internal error: $message." else "Leaving to stop after an internal error.")
                } catch (_: Throwable) { }
                done(tr(if (h.state == "CANCELLED") "CANCELLATION_REQUESTED" else "NODE_FAILURE_NO_SIDE_EFFECTS", "internal error: $message"), result)
            }
        }
        h.promise.invokeOnCompletion { runJob.cancel() }
        return h
    }

    private class RecordingExtra(
        val def: Map<*, *>, val cancelAtMs: Long?, val cancelMark: Pair<Int, Int>?, val cancelGraceMs: Long?, val tierOf: ((Map<*, *>) -> String?)?,
        val book: Pricing.PricingBook?, val authorize: Boolean, val tokenCounter: Boolean, val cancelSeq: Long? = null, val onStep: Boolean = false,
        val clockKind: String? = null,
    )

    private fun makeRecording(digest: String, opts: StartOptions, objective: String, result: GraphRunner.Result, recorder: Gateway.RecordingPolicy, decisions: List<Map<String, Any?>>, x: RecordingExtra): Map<String, Any?> {
        val stop = result.stop
        // version 2: the run's timeline on its own clock, relative to the run's start (TimelineReplay.kt)
        val base = result.runStartMs
        fun rel(t: Any?): Long? = (t as? Number)?.toLong()?.let { it - base }
        val tiers = LinkedHashMap<String, Any?>()
        for (n in GraphRunner.maps(x.def["nodes"])) tiers[Js.toStringValue(n["nodeId"])] = try { x.tierOf?.invoke(n) } catch (_: Throwable) { null }
        return linkedMapOf(
            "format" to "loop-recording/1", "version" to TimelineReplay.RECORDING_VERSION,
            // the clock the run ran on: 'virtual' (a VirtualClock) or 'real' (time also passes inside an engine turn)
            "clock" to x.clockKind, "definitionDigest" to digest, "objective" to objective, "params" to opts.params,
            "steps" to result.steps.map { s ->
                linkedMapOf("nodeId" to s["nodeId"], "branch" to s["branch"], "output" to s["output"], "tokensIn" to s["tokensIn"], "tokensOut" to s["tokensOut"], "cost" to s["cost"], "toolCalls" to s["toolCalls"],
                    "estimated" to s["estimated"], "durationMs" to s["durationMs"], "tier" to s["tier"], "costState" to s["costState"], "costMinor" to s["costMinor"], "currency" to s["currency"], "costSource" to s["costSource"]).apply {
                    s["costMicro"]?.let { put("costMicro", it) }
                    // a usage report rejected when the run was made (its message names the rejected values) replays as rejected
                    s["usageInvalid"]?.let { put("usageInvalid", it) }; s["toolCallsInvalid"]?.let { put("toolCallsInvalid", it) }
                }
            },
            "gateways" to recorder.recorded.map { it.toJson() }, "stoppedBecause" to result.stoppedBecause, "verifierResults" to result.verifierResults,
            // runtime-12: every attempt with how it ended, every WAITING_USER decision, the structured stop and the run options
            "attempts" to result.attempts.map { a ->
                linkedMapOf("nodeId" to a.nodeId, "attemptNumber" to a.attemptNumber, "outcome" to a.outcome, "error" to a.error, "endedBy" to a.endedBy, "settled" to a.settled,
                    "branch" to a.branch, "startedAtMs" to rel(a.startedAtMs), "endedAtMs" to rel(a.endedAtMs), "raisedAtMs" to rel(a.raisedAtMs), "abortedAtMs" to rel(a.abortedAtMs), "settledAtMs" to rel(a.settledAtMs),
                    // version 3: the run's event sequence numbers (when it started, when its signal aborted, when its executor settled)
                    "startSeq" to a.startSeq, "abortSignalAtMs" to rel(a.abortSignalAtMs), "abortSeq" to a.abortSeq, "settleSeq" to a.settleSeq,
                    "reports" to a.reports.map { r -> LinkedHashMap(r).apply { put("atMs", rel(r["atMs"])) } },
                    "usage" to a.charge?.let { c -> linkedMapOf<String, Any?>("tokensIn" to c.tokensIn, "tokensOut" to c.tokensOut, "toolCalls" to c.toolCalls, "tier" to c.tier, "costState" to c.cost.state, "costMinor" to c.cost.minor)
                        .apply {
                        if (c.cost.state == "priced") put("costMicro", Budget.costMicroOf(c.cost)); put("currency", result.currency)
                        c.usageInvalid?.let { put("usageInvalid", it) }; c.toolCallsInvalid?.let { put("toolCallsInvalid", it) }
                    } }).apply {
                    if (a.onStepAsync) put("onStepAsync", true)
                    a.counted?.let { put("counted", it) }; a.remaining?.let { put("remaining", it) }
                    a.childSteps?.let { put("childSteps", it); put("childStop", a.childStop) }; a.subloop?.let { put("subloop", it) }
                }
            },
            "decisions" to decisions.map { d -> LinkedHashMap(d).apply { put("atMs", rel(d["atMs"])) } },
            "stop" to linkedMapOf("kind" to stop["kind"], "reason" to stop["reason"], "dimension" to stop["dimension"], "nodeId" to stop["nodeId"], "state" to stop["state"], "hook" to stop["hook"], "message" to stop["message"]),
            "options" to linkedMapOf("hardCap" to opts.hardCap, "budget" to opts.budget, "visitCap" to opts.visitCap, "nodeVisitCap" to opts.nodeVisitCap, "maxParallel" to opts.maxParallel, "cancelGraceMs" to x.cancelGraceMs),
            // version 2: check points, a cancel, the host's tier per node, prices and which host hooks ran
            "checks" to result.checks.map { c -> LinkedHashMap(c).apply { put("atMs", rel(c["atMs"])) } },
            "budgetStops" to result.budgetStops.map { c -> LinkedHashMap(c).apply { put("atMs", rel(c["atMs"])) } }, "runEndMs" to result.elapsedMs,
            "wallFiredAtMs" to rel(result.wallFiredAtMs), "wallFiredSeq" to result.wallFiredSeq, "wallLimitMs" to result.wallLimitMs,
            "cancelAtMs" to rel(x.cancelAtMs), "cancelSeq" to x.cancelSeq,
        ).apply {
            x.cancelMark?.let { put("cancelMark", linkedMapOf("checks" to it.first, "attempts" to it.second)) }
            put("tiers", tiers)
            put("pricing", x.book?.let { b -> linkedMapOf("byModel" to b.byModel.mapValues { (_, p) -> linkedMapOf("centsPer1kInput" to p.centsPer1kInput, "centsPer1kOutput" to p.centsPer1kOutput) }, "fallback" to linkedMapOf("centsPer1kInput" to b.fallback.centsPer1kInput, "centsPer1kOutput" to b.fallback.centsPer1kOutput), "currency" to b.currency) })
            put("hooks", linkedMapOf("authorize" to x.authorize, "tokenCounter" to x.tokenCounter, "onStep" to x.onStep))
            // version 3: every engine turn of the run in order ({ id, atMs, seq, timer? }, TurnGate)
            put("turns", result.turns.orEmpty().map { t -> linkedMapOf<String, Any?>("id" to t["id"], "atMs" to rel(t["atMs"]), "seq" to t["seq"]).apply { if (t["timer"] == true) put("timer", true) } })
        }
    }

    /** Re-runs [def] from a recording (replay.js replayRun); throws [Gateway.ReplayDivergenceError] on divergence. */
    suspend fun replayRun(scope: CoroutineScope, def: Map<*, *>, recording: Map<*, *>?): Outcome = Replay.replayRun(scope, def, recording)
}
