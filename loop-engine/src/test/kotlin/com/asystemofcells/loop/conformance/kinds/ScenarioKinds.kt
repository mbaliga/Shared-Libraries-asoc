package com.asystemofcells.loop.conformance.kinds

import com.asystemofcells.loop.conformance.Corpus
import com.asystemofcells.loop.engine.AbortError
import com.asystemofcells.loop.engine.AbortSignal
import com.asystemofcells.loop.engine.BudgetExhaustedError
import com.asystemofcells.loop.engine.Egress
import com.asystemofcells.loop.engine.Executor
import com.asystemofcells.loop.engine.ExecutorError
import com.asystemofcells.loop.engine.GraphRunner
import com.asystemofcells.loop.engine.JsonSchema
import com.asystemofcells.loop.engine.Js
import com.asystemofcells.loop.engine.Ledger
import com.asystemofcells.loop.engine.LoopError
import com.asystemofcells.loop.engine.LoopRunDriver
import com.asystemofcells.loop.engine.NotDispatchedError
import com.asystemofcells.loop.engine.PolicyBoundaryError
import com.asystemofcells.loop.engine.Pricing
import com.asystemofcells.loop.engine.SideEffectsPossibleError
import com.asystemofcells.loop.engine.States
import com.asystemofcells.loop.engine.TargetStateUnknownError
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeoutOrNull

/**
 * The JVM side of web/loop-engine/test/conformance/scenario-harness.js and scenario-v1.js: scripted executors on the
 * real clock, driven through the public GraphRunner / LoopRunDriver API, observed the same way. Used by the
 * `scenario`, `budget` (scripted), `replay` and `ledger` (scripted) kinds.
 */
object ScenarioKinds {

    private fun m(x: Any?): Map<*, *> = x as? Map<*, *> ?: emptyMap<String, Any?>()
    private fun l(x: Any?): List<*> = x as? List<*> ?: emptyList<Any?>()
    private fun long(x: Any?): Long? = (x as? Number)?.toLong()
    @Suppress("UNCHECKED_CAST")
    private fun sm(x: Any?): Map<String, Any?> = (x as? Map<String, Any?>) ?: emptyMap()

    /** options.tiers -> tierOf(node), keys resolved like executor keys. */
    fun tierOfFrom(tiers: Map<*, *>): (Map<*, *>) -> String? = { node ->
        val impl = m(node["implementation"])
        listOf(node["nodeId"], impl["capabilityId"], impl["slotId"], impl["subloopDefinitionRef"], node["category"]).firstOrNull { it is String && tiers.containsKey(it) }?.let { tiers[it] as String? }
    }

    /** options.toolPlan -> the driver's ToolPlan (scenario-harness.js toolPlanFrom). */
    fun toolPlanFrom(spec: Map<*, *>): LoopRunDriver.ToolPlan {
        val hostRe = Regex("^[a-z][a-z0-9+.-]*://([a-z0-9.-]+)(?=[/?#:]|$)", RegexOption.IGNORE_CASE)
        val tools = m(spec["tools"]).entries.associate { (id, t0) ->
            val t = m(t0)
            id as String to object : Egress.Tool {
                override val sideEffect = t["sideEffect"] as String? ?: "NONE"
                override fun hosts(args: Map<String, String>): List<String> {
                    val out = l(t["hosts"]).map { it as String }.toMutableList()
                    val ha = t["hostArg"] as String?
                    if (ha != null) args[ha]?.let { v -> hostRe.find(v)?.let { out.add(it.groupValues[1].lowercase()) } }
                    return out
                }
                override fun validate(args: Map<String, String>) = t["invalid"] as String?
                override fun summarize(args: Map<String, String>) = args.keys.sorted().joinToString(", ") { "$it=${args[it]}" }
            }
        }
        val c = spec["confirmation"] as? Map<*, *>
        return LoopRunDriver.ToolPlan({ tools[it] }, c?.let { Egress.Confirmation(l(it["toolIds"]).map { x -> x as String }.toSet(), l(it["hosts"]).map { x -> x as String }.toSet()) })
    }

    data class LedgerView(val rows: List<Map<String, Any?>>, val measured: Long, val agrees: Boolean)

    fun ledgerView(result: GraphRunner.Result): LedgerView {
        var n = 0
        val json = result.toJson()
        val nodes = Ledger.toTreeNodes("o", json, "run") { "n${n++}" }
        val rows = Ledger.toLedgerEntries(json, nodes, "run")
        val measured = Ledger.measuredTotalMinor(rows)
        return LedgerView(rows, measured, measured == result.totalCostMinor)
    }

    /** The generic matcher plus the WP-13 invariant "runner total = ledger measured sum". */
    fun matchWithLedgerInvariant(expected: Any?, actual: Any?): List<String>? {
        val diffs = ArrayList<String>()
        if (!Corpus.matches(expected, actual)) diffs.add("expected ${Js.stringify(expected).take(400)}\n  got ${Js.stringify(actual).take(600)}")
        if (actual is Map<*, *> && actual["ledgerAgrees"] == false) diffs.add("ledger invariant: runner totalCostMinor ${actual["totalCostMinor"]} != ledger measured sum ${actual["ledgerMeasuredMinor"]}")
        return diffs.ifEmpty { null }
    }

    /** Drops nulls the way JSON.parse(JSON.stringify(obs)) drops undefined: here only Js.Undefined values. */
    private fun clean(x: Any?): Any? = when (x) {
        is Map<*, *> -> LinkedHashMap<Any?, Any?>().apply { for ((k, v) in x) if (v !== Js.Undefined) put(k, clean(v)) }
        is List<*> -> x.map { clean(it) }
        else -> x
    }

    private class Counters {
        val invocations = LinkedHashMap<String, Long>(); val completed = LinkedHashMap<String, Long>()
        val concurrent = HashMap<String, Long>(); val maxConcurrent = LinkedHashMap<String, Long>()
        var callsAfterCancel = 0L; @Volatile var cancelIssued = false
    }

    private fun scriptedErrorDefault(t: Map<*, *>): Throwable {
        val msg = t["message"] as String? ?: "scripted failure"
        return if (t["name"] == "AbortError") AbortError(msg) else ExecutorError(msg, name = (t["name"] as? String)?.ifEmpty { null } ?: "Error")
    }

    /** scenario-harness.js scripted executors. */
    private fun harnessExecutors(spec: Map<*, *>, c: Counters, scope: CoroutineScope): Map<String, Executor> = spec.entries.associate { (k, s) ->
        val key = k as String
        val script = l(s)
        key to Executor { _, _, ctx ->
            val n = (c.invocations[key] ?: 0) + 1; c.invocations[key] = n
            if (c.cancelIssued) c.callsAfterCancel++
            c.concurrent[key] = (c.concurrent[key] ?: 0) + 1
            c.maxConcurrent[key] = maxOf(c.maxConcurrent[key] ?: 0, c.concurrent[key]!!)
            val a = m(script.getOrNull(minOf(n - 1, script.size - 1L).toInt()))
            val d = CompletableDeferred<Any?>()
            var done = false
            fun settle(block: () -> Unit) { if (done) return; done = true; c.concurrent[key] = c.concurrent[key]!! - 1; block() }
            if (a["abortable"] == true) ctx.signal.onAbort { settle { d.completeExceptionally(AbortError("aborted")) } }
            if (a["hang"] != true) scope.launch {
                delay(long(a["delayMs"]) ?: 0)
                settle {
                    a["usage"]?.let { u -> ctx.reportUsage(sm(u)) }
                    c.completed[key] = (c.completed[key] ?: 0) + 1
                    if (a["throw"] != null) d.completeExceptionally(scriptedErrorDefault(m(a["throw"]))) else d.complete(if (a.containsKey("return")) a["return"] else "ok")
                }
            }
            d.await()
        }
    }

    /** The usage meter's token total over every attempt (null when nothing was counted; scenario-harness.js usageTokens). */
    private fun usageTokens(u: Map<String, Any?>?): Long? {
        if (u == null) return null
        val i = (u["tokensIn"] as? Number)?.toLong(); val o = (u["tokensOut"] as? Number)?.toLong()
        return if (i == null && o == null) null else (i ?: 0) + (o ?: 0)
    }

    private val RUNNER_STOP_STATE = mapOf("budget" to "STOPPED_BUDGET", "cap" to "STOPPED_BUDGET", "cancelled" to "CANCELLED", "policy" to "STOPPED_POLICY", "dead-end" to "FAILED_SAFE", "params" to "FAILED_SAFE", "invalid" to "FAILED_SAFE", "end" to "REACHED_END")

    private fun subloopResolver(input: Map<*, *>): (suspend (String, Map<String, Any?>) -> Any?)? {
        val subs = input["subloops"] as? Map<*, *> ?: return null
        return { ref, _ -> if (subs[ref] == "SELF") input["definition"] else subs[ref] }
    }

    /** A scripted run (scenario-harness.js runScenario): the default input format. */
    fun runScenario(input: Map<*, *>): Any? = runBlocking {
        val scope = CoroutineScope(coroutineContext + SupervisorJob())
        try { runScenarioIn(scope, input) } finally { scope.cancel() }
    }

    private suspend fun runScenarioIn(scope: CoroutineScope, input: Map<*, *>): Map<String, Any?> {
        val objective = input["objective"] as String? ?: "go"
        val c = Counters()
        val executors = harnessExecutors(m(input["executors"]), c, scope)
        val o = m(input["options"])
        val ext = AbortSignal()
        val hasAbortAction = l(input["actions"]).any { m(it)["do"] == "abortSignal" }
        fun answer(v: Any?): (suspend () -> Boolean)? = when (v) {
            "never" -> { -> CompletableDeferred<Boolean>().await() }
            null -> null
            else -> { -> v == true }
        }
        val resolver = subloopResolver(input)
        if (input["surface"] == "runner") return runRunner(scope, input, executors, c, o, resolver)
        val driverCfg = m(input["driver"])
        val driver = LoopRunDriver(executors, cancelGraceMs = long(driverCfg["cancelGraceMs"]))
        val t0 = System.currentTimeMillis()
        val h = driver.start(scope, m(input["definition"]), objective, LoopRunDriver.StartOptions(
            params = sm(o["params"]), budget = o["budget"] as Map<*, *>?, hardCap = long(o["hardCap"])?.toInt() ?: 24,
            resolveBinding = answer(o["resolveBinding"]), resolveAuthority = answer(o["resolveAuthority"]),
            onStep = if (o["onStepThrows"] == true) { _ -> throw RuntimeException("scripted onStep failure") } else null,
            signal = if (hasAbortAction) ext else null, tierOf = (o["tiers"] as? Map<*, *>)?.let(::tierOfFrom),
            resolveSubloop = resolver, toolPlan = (o["toolPlan"] as? Map<*, *>)?.let(::toolPlanFrom),
            pricingBook = Pricing.PricingBook.fromJson(o["pricingBook"] as? Map<*, *>),
        ))
        fun act(what: Any?) {
            when (what) {
                "cancel" -> { c.cancelIssued = true; h.cancel() }
                "abortSignal" -> { c.cancelIssued = true; ext.abort() }
                "suspend" -> h.suspend()
                "resume" -> h.resume()
            }
        }
        val timers = ArrayList<kotlinx.coroutines.Job>()
        for (a0 in l(input["actions"])) {
            val a = m(a0)
            if (a["atMs"] != null) timers.add(scope.launch { delay(long(a["atMs"])!!); act(a["do"]) })
            else if (a["onState"] != null) { var fired = false; h.on("state") { e -> if (!fired && e["to"] == a["onState"]) { fired = true; scope.launch { act(a["do"]) } } } }
            else if (a["onEvent"] != null) { var n = 0; var fired = false; h.on(a["onEvent"] as String) { if (!fired && ++n >= (long(a["count"]) ?: 1L)) { fired = true; act(a["do"]) } } }
        }
        var rejected: String? = null
        val outcome = try { withTimeoutOrNull(long(input["settleMs"]) ?: 2000) { h.promise.await() } } catch (e: Exception) { rejected = e.message ?: e.toString(); null }
        val elapsed = System.currentTimeMillis() - t0
        delay(long(input["drainMs"]) ?: 150)
        timers.forEach { it.cancel() }
        val run = outcome?.run
        val result = outcome?.result
        val obs = linkedMapOf<String, Any?>(
            "settled" to (outcome != null), "runState" to (run?.get("runState") ?: h.state), "category" to m(run?.get("terminalReason"))["category"],
            "sideEffectState" to run?.get("sideEffectState"), "states" to (if (run != null) l(run["eventLog"]) else h.events).map { m(it)["toState"] },
            "interventions" to run?.let { r -> l(r["userInterventions"]).map { m(it)["kind"] } }, "stoppedBecause" to result?.stoppedBecause,
            "steps" to result?.steps?.size, "totalCost" to result?.totalCost, "totalTokensIn" to result?.totalTokensIn, "totalTokensOut" to result?.totalTokensOut,
            "elapsedMs" to elapsed, "invocations" to c.invocations, "completed" to c.completed, "maxConcurrent" to c.maxConcurrent, "callsAfterCancel" to c.callsAfterCancel,
            "detail" to m(run?.get("terminalReason"))["detail"], "totalCostMinor" to result?.totalCostMinor, "currency" to result?.currency,
            "costUnknown" to result?.costUnknown, "usageCost" to m(run?.get("usage"))["cost"],
            "usageOvershoot" to m(run?.get("usage"))["overshoot"], "usageTokens" to usageTokens(result?.usage), "usageRounds" to m(run?.get("usage"))["rounds"],
            "usageTokensUnknown" to result?.let { it.usage["tokensUnknown"] != null }, "usageToolCallsUnknown" to result?.let { it.usage["toolCallsUnknown"] != null }, "hookErrorCodes" to result?.let { r -> r.hookErrors.mapNotNull { it["code"] } },
        )
        if (result != null) {
            val lv = ledgerView(result)
            obs["ledgerMeasuredMinor"] = lv.measured; obs["ledgerAgrees"] = lv.agrees
            if (input["observeLedger"] == true) obs["ledger"] = LedgerKinds.ledgerRows(lv.rows)
        }
        if (rejected != null) obs["rejected"] = rejected
        if (input["replay"] == true && outcome != null) {
            obs["replay"] = try {
                val r = driver.replayRun(scope, m(input["definition"]), outcome.recording)
                linkedMapOf("ok" to true, "runState" to r.run["runState"], "error" to null)
            } catch (e: Exception) { linkedMapOf("ok" to false, "runState" to null, "error" to (e::class.simpleName ?: "Error")) }
        }
        @Suppress("UNCHECKED_CAST")
        return clean(obs) as Map<String, Any?>
    }

    private suspend fun runRunner(scope: CoroutineScope, input: Map<*, *>, executors: Map<String, Executor>, c: Counters, o: Map<*, *>, resolver: (suspend (String, Map<String, Any?>) -> Any?)?): Map<String, Any?> {
        val sig = AbortSignal()
        val runner = GraphRunner(executors, cancelGraceMs = long(m(input["driver"])["cancelGraceMs"]) ?: 25)
        val t0 = System.currentTimeMillis()
        val timers = l(input["actions"]).map { m(it) }.filter { it["atMs"] != null && (it["do"] == "cancel" || it["do"] == "abortSignal") }
            .map { a -> scope.launch { delay(long(a["atMs"])!!); c.cancelIssued = true; sig.abort() } }
        var rejected: String? = null
        val res = try {
            withTimeoutOrNull(long(input["settleMs"]) ?: 2000) {
                runner.run(m(input["definition"]), input["objective"] as String? ?: "go", GraphRunner.Options(
                    hardCap = long(o["hardCap"])?.toInt() ?: 24, params = sm(o["params"]), budget = o["budget"] as Map<*, *>?, signal = sig,
                    tierOf = (o["tiers"] as? Map<*, *>)?.let(::tierOfFrom), resolveSubloop = resolver,
                    pricingBook = Pricing.PricingBook.fromJson(o["pricingBook"] as? Map<*, *>),
                ))
            }
        } catch (e: Exception) { rejected = e.message; null }
        val elapsed = System.currentTimeMillis() - t0
        delay(long(input["drainMs"]) ?: 150)
        timers.forEach { it.cancel() }
        val st = res?.stop
        val obs = linkedMapOf<String, Any?>(
            "settled" to (res != null), "runState" to (if (res == null) null else if (st!!["kind"] == "failure") (st["state"] ?: "FAILED_SAFE") else RUNNER_STOP_STATE[st["kind"]]),
            "stopKind" to st?.get("kind"), "dimension" to st?.get("dimension"), "stoppedBecause" to res?.stoppedBecause, "steps" to res?.steps?.size, "totalVisits" to res?.totalVisits,
            "elapsedMs" to elapsed, "invocations" to c.invocations, "completed" to c.completed, "maxConcurrent" to c.maxConcurrent, "callsAfterCancel" to c.callsAfterCancel,
            "detail" to st?.get("detail"), "totalCostMinor" to res?.totalCostMinor, "totalCost" to res?.totalCost, "currency" to res?.currency,
            "costUnknown" to res?.costUnknown, "usageCost" to res?.usage?.get("cost"),
            "usageOvershoot" to res?.usage?.get("overshoot"), "usageTokens" to usageTokens(res?.usage), "usageRounds" to res?.usage?.get("rounds"),
            "usageTokensUnknown" to res?.let { it.usage["tokensUnknown"] != null }, "usageToolCallsUnknown" to res?.let { it.usage["toolCallsUnknown"] != null }, "hookErrorCodes" to res?.let { r -> r.hookErrors.mapNotNull { it["code"] } },
        )
        if (res != null) {
            val lv = ledgerView(res)
            obs["ledgerMeasuredMinor"] = lv.measured; obs["ledgerAgrees"] = lv.agrees
            if (input["observeLedger"] == true) obs["ledger"] = LedgerKinds.ledgerRows(lv.rows)
        }
        if (rejected != null) obs["rejected"] = rejected
        @Suppress("UNCHECKED_CAST")
        return clean(obs) as Map<String, Any?>
    }

    // ───────────────────────── loop-scenario/1 (scenario-v1.js)

    private fun makeError(spec: Map<*, *>): Throwable {
        val msg = spec["message"] as String? ?: "scripted failure"
        val e: LoopError = when (spec["name"]) {
            "PolicyBoundaryError" -> PolicyBoundaryError(msg)
            "SideEffectsPossibleError" -> SideEffectsPossibleError(msg)
            "TargetStateUnknownError" -> TargetStateUnknownError(msg)
            "NotDispatchedError" -> NotDispatchedError(msg)
            "BudgetExhaustedError" -> BudgetExhaustedError(msg, spec["dimension"] as String?)
            else -> ExecutorError(msg)
        }
        (spec["failureClass"] as String?)?.let { e.failureClass = it }
        return e
    }

    private class Meter {
        val calls = LinkedHashMap<String, Long>(); val maxConcurrent = LinkedHashMap<String, Long>(); val live = HashMap<String, Long>()
        var callsAfterCancel = 0L; @Volatile var cancelledAt: Long? = null
        val keys = ArrayList<Pair<String, String?>>()
    }

    private fun v1Executors(spec: Map<*, *>, meter: Meter, scope: CoroutineScope): Map<String, Executor> = spec.entries.associate { (k, s) ->
        val key = k as String
        val steps = l(s)
        var i = 0
        meter.calls[key] = 0; meter.maxConcurrent[key] = 0; meter.live[key] = 0
        key to Executor { node, _, ctx ->
            val step = m(steps[minOf(i++, steps.size - 1)])
            meter.calls[key] = meter.calls[key]!! + 1
            if (meter.cancelledAt != null) meter.callsAfterCancel++
            meter.live[key] = meter.live[key]!! + 1; meter.maxConcurrent[key] = maxOf(meter.maxConcurrent[key]!!, meter.live[key]!!)
            meter.keys.add((node["nodeId"] as String) to ctx.idempotencyKey)
            fun end() { meter.live[key] = meter.live[key]!! - 1 }
            val d = CompletableDeferred<Any?>()
            fun finish() {
                if (step["hang"] == true) return
                end()
                if (step["throw"] != null) d.completeExceptionally(makeError(m(step["throw"]))) else d.complete(step["return"] ?: "ok")
            }
            if (step["cooperative"] == true) ctx.signal.onAbort { if (!d.isCompleted) { end(); d.completeExceptionally(AbortError("aborted")) } }
            val delayMs = long(step["delayMs"]) ?: 0
            if (delayMs > 0) scope.launch { delay(delayMs); if (!d.isCompleted) finish() } else finish()
            d.await()
        }
    }

    /** observeScenarioV1: { observed, keys, problems }. */
    fun observeScenarioV1(inp: Map<*, *>): Map<String, Any?> = runBlocking {
        val scope = CoroutineScope(coroutineContext + SupervisorJob())
        try { observeV1In(scope, inp) } finally { scope.cancel() }
    }

    private suspend fun observeV1In(scope: CoroutineScope, inp: Map<*, *>): Map<String, Any?> {
        fun fail(msg: String) = linkedMapOf<String, Any?>("format" to "loop-scenario/1", "observed" to null, "keys" to emptyList<Any?>(), "problems" to listOf(msg))
        val meter = Meter()
        val executors = v1Executors(m(inp["executors"]), meter, scope)
        val hooks = m(inp["hooks"]); val opt = m(inp["options"])
        val t0 = System.currentTimeMillis()
        val settleWithin = long(inp["settleWithinMs"]) ?: 3000
        val timers = ArrayList<kotlinx.coroutines.Job>()
        val tokenCounter: (suspend (Map<*, *>, Map<String, Any?>, Any?) -> Map<String, Any?>?)? = if (hooks["tokenCounter"] == "throw") { _, _, _ -> throw RuntimeException("tokenCounter hook failure") } else null
        val onStep: (suspend (Map<String, Any?>) -> Unit)? = if (hooks["onStep"] == "throw") { _ -> throw RuntimeException("onStep hook failure") } else null
        val authorize: (suspend (Map<*, *>, Map<String, Any?>) -> Boolean)? = if (hooks["authorize"] == "throw") { _, _ -> throw RuntimeException("authorize hook failure") } else null
        val observed: Map<String, Any?>
        if (inp["surface"] == "runner") {
            val sig = AbortSignal()
            val runner = GraphRunner(executors, tokenCounter = tokenCounter, cancelGraceMs = long(opt["cancelGraceMs"]) ?: 25)
            for (a in l(inp["actions"]).map { m(it) }) if (a["afterMs"] != null) timers.add(scope.launch { delay(long(a["afterMs"])!!); if (a["do"] == "cancel" || a["do"] == "abortSignal") { meter.cancelledAt = System.currentTimeMillis() - t0; sig.abort() } })
            val res = withTimeoutOrNull(settleWithin) {
                runner.run(m(inp["definition"]), inp["objective"] as String? ?: "go", GraphRunner.Options(
                    hardCap = long(opt["hardCap"])?.toInt() ?: 24, params = sm(inp["params"]), budget = opt["budget"] as Map<*, *>?, signal = sig,
                    visitCap = long(opt["visitCap"]), nodeVisitCap = long(opt["nodeVisitCap"]), tierOf = (opt["tiers"] as? Map<*, *>)?.let(::tierOfFrom),
                    onStep = onStep, authorize = authorize,
                ))
            }
            timers.forEach { it.cancel() }
            if (res == null) return fail("HUNG: runner did not settle within ${settleWithin}ms")
            observed = linkedMapOf(
                "stopKind" to res.stop["kind"], "dimension" to res.stop["dimension"], "reachedEnd" to res.reachedEnd, "visits" to res.visits,
                "calls" to meter.calls, "maxConcurrent" to meter.maxConcurrent, "callsAfterCancel" to meter.callsAfterCancel, "elapsedMs" to System.currentTimeMillis() - t0,
                "hookErrors" to res.hookErrors.size, "attemptOutcomes" to res.attempts.map { it.outcome }, "detail" to res.stoppedBecause, "ledgerAgrees" to ledgerView(res).agrees,
            )
        } else {
            val ext = if (inp["signal"] != null && inp["signal"] != false) AbortSignal() else null
            if (inp["signal"] == "aborted") ext!!.abort()
            val driver = LoopRunDriver(executors, tokenCounter = tokenCounter, cancelGraceMs = long(opt["cancelGraceMs"]))
            fun seam(v: Any?): (suspend () -> Boolean)? = when (v) {
                "pending" -> { -> CompletableDeferred<Boolean>().await() }
                "throw" -> { -> throw RuntimeException("seam hook failure") }
                false -> { -> false }
                else -> null
            }
            val h = driver.start(scope, m(inp["definition"]), inp["objective"] as String? ?: "go", LoopRunDriver.StartOptions(
                params = sm(inp["params"]), budget = opt["budget"] as Map<*, *>?, hardCap = long(opt["hardCap"])?.toInt() ?: 24,
                visitCap = long(opt["visitCap"]), nodeVisitCap = long(opt["nodeVisitCap"]), tierOf = (opt["tiers"] as? Map<*, *>)?.let(::tierOfFrom),
                onStep = onStep, authorize = authorize, resolveBinding = seam(hooks["resolveBinding"]), resolveAuthority = seam(hooks["resolveAuthority"]), signal = ext,
            ))
            fun fire(a: Map<*, *>) {
                when (a["do"]) {
                    "cancel" -> { meter.cancelledAt = System.currentTimeMillis() - t0; h.cancel("scenario action") }
                    "abortSignal" -> { meter.cancelledAt = System.currentTimeMillis() - t0; ext?.abort() }
                    "suspend" -> h.suspend()
                    "resume" -> h.resume()
                }
            }
            fun later(a: Map<*, *>) { val d = long(a["delayMs"]) ?: 0; if (d > 0) timers.add(scope.launch { delay(d); fire(a) }) else fire(a) }
            for (a in l(inp["actions"]).map { m(it) }) {
                if (a["afterMs"] != null) timers.add(scope.launch { delay(long(a["afterMs"])!!); fire(a) })
                else if (a["on"] != null) {
                    var seen = 0L
                    h.on(a["on"] as String) { ev -> if (a["to"] != null && ev["to"] != a["to"]) return@on; if (++seen == (long(a["nth"]) ?: 1L)) later(a) }
                }
            }
            (inp["decisions"] as? List<*>)?.let { ds ->
                val answers = ArrayDeque(ds.map { it as String })
                h.on("decision") { val d = answers.removeFirstOrNull() ?: "fail"; scope.launch { h.decide(d) } }
            }
            var rejected: Throwable? = null
            val out = try { withTimeoutOrNull(settleWithin) { h.promise.await() } } catch (e: Exception) { rejected = e; null }
            timers.forEach { it.cancel() }
            if (rejected != null) return fail("run promise rejected: ${rejected.message}")
            if (out == null) return fail("HUNG: run did not settle within ${settleWithin}ms (state ${h.state})")
            val run = out.run; val result = out.result
            @Suppress("UNCHECKED_CAST")
            val eventLog = l(run["eventLog"]) as List<Map<String, Any?>>
            observed = linkedMapOf(
                "runState" to run["runState"], "category" to m(run["terminalReason"])["category"], "detail" to (m(run["terminalReason"])["detail"] ?: ""), "sideEffectState" to run["sideEffectState"],
                "interventions" to l(run["userInterventions"]).map { m(it)["kind"] }, "eventStates" to eventLog.map { it["toState"] }, "eventLog" to eventLog,
                "stopKind" to result?.stop?.get("kind"), "dimension" to result?.stop?.get("dimension"), "reachedEnd" to (result?.reachedEnd ?: false), "visits" to (result?.visits ?: emptyMap<String, Int>()),
                "calls" to meter.calls, "maxConcurrent" to meter.maxConcurrent, "callsAfterCancel" to meter.callsAfterCancel, "elapsedMs" to System.currentTimeMillis() - t0,
                "hookErrors" to (result?.hookErrors?.size ?: 0), "attemptOutcomes" to l(run["nodeAttempts"]).map { m(it)["outcome"] }, "nodeAttempts" to run["nodeAttempts"],
                "ledgerTypes" to h.ledgerEntries.map { it["type"] },
                "schemaProblems" to JsonSchema.validate(JsonSchema.loopRunSchema, run).map { linkedMapOf("path" to it.path, "message" to it.message) },
                "transitionProblems" to States.checkEventSequence(eventLog),
                "ledgerAgrees" to (result?.let { ledgerView(it).agrees } ?: true),
            )
        }
        return linkedMapOf("format" to "loop-scenario/1", "observed" to observed, "keys" to meter.keys.map { linkedMapOf("nodeId" to it.first, "key" to it.second) }, "problems" to emptyList<String>())
    }

    private fun subset(actual: Any?, exp: Map<*, *>): Boolean = exp.all { (k, v) -> Js.stringify((actual as? Map<*, *>)?.get(k) ?: Js.Undefined) == Js.stringify(v) }

    /** checkScenarioV1: the problems (empty = met). */
    fun checkScenarioV1(exp: Map<*, *>, obs: Map<*, *>?, inp: Map<*, *>): List<String> {
        val ps = l(obs?.get("problems"))
        if (obs == null || ps.isNotEmpty() || obs["observed"] == null) return if (ps.isNotEmpty()) ps.map { it.toString() } else listOf("no observation")
        val observed = m(obs["observed"])
        val keys = l(obs["keys"]).map { m(it) }
        val problems = ArrayList<String>()
        fun eq(k: String) { if (exp.containsKey(k) && Js.stringify(observed[k] ?: if (observed.containsKey(k)) null else Js.Undefined) != Js.stringify(exp[k])) problems.add("$k: expected ${Js.stringify(exp[k])}, got ${Js.stringify(observed[k])}") }
        for (k in listOf("runState", "category", "sideEffectState", "interventions", "eventStates", "stopKind", "dimension", "reachedEnd", "callsAfterCancel", "hookErrors", "attemptOutcomes")) eq(k)
        for (k in listOf("calls", "maxConcurrent", "visits")) { val e = exp[k] as? Map<*, *>; if (e != null && !subset(observed[k], e)) problems.add("$k: expected ${Js.stringify(e)} in ${Js.stringify(observed[k])}") }
        (exp["detailIncludes"] as? String)?.let { if (!Js.toStringValue(observed["detail"]).contains(it)) problems.add("detail '${observed["detail"]}' does not include '$it'") }
        (exp["maxElapsedMs"] as? Number)?.let { if ((observed["elapsedMs"] as Number).toDouble() > it.toDouble()) problems.add("elapsed ${observed["elapsedMs"]}ms > ${it}ms") }
        for (mm in l(exp["eventMetadata"]).map { m(it) }) {
            if (l(observed["eventLog"]).none { e -> val ev = m(e); ev["toState"] == mm["toState"] && ev["metadata"] != null && subset(ev["metadata"], m(mm["metadata"])) }) problems.add("no event into ${mm["toState"]} with metadata ${Js.stringify(mm["metadata"])}")
        }
        if (exp["sameIdempotencyKey"] == true) {
            val ks = keys.filter { it["nodeId"] == exp["idempotencyNode"] }.map { it["key"] }
            if (ks.size < 2 || ks.any { it == null || it != ks[0] }) problems.add("idempotency keys for '${exp["idempotencyNode"]}' differ or are missing: ${Js.stringify(ks)}")
            val used = l(observed["nodeAttempts"]).map { m(it) }.filter { it["nodeId"] == exp["idempotencyNode"] }.map { it["idempotencyKeyUsed"] }
            if (inp["surface"] != "runner" && (used.size != ks.size || used.any { it != ks[0] })) problems.add("nodeAttempts idempotencyKeyUsed ${Js.stringify(used)} does not match ${Js.stringify(ks)}")
        }
        for (t in l(exp["ledgerHas"])) if (t !in l(observed["ledgerTypes"])) problems.add("ledger has no '$t' event")
        if (l(observed["schemaProblems"]).isNotEmpty()) problems.add("LoopRun schema: ${Js.stringify(l(observed["schemaProblems"]).take(3))}")
        if (l(observed["transitionProblems"]).isNotEmpty()) problems.add("event sequence: ${l(observed["transitionProblems"]).joinToString("; ")}")
        if (observed["ledgerAgrees"] == false) problems.add("ledger invariant: runner totalCostMinor differs from the ledger measured sum")
        return problems
    }

    // ───────────────────────── kind entry points

    fun scenario(input: Any?): Any? {
        val m = input as Map<*, *>
        return if (m["format"] == "loop-scenario/1") observeScenarioV1(m) else runScenario(m)
    }

    fun scenarioMatch(expected: Any?, actual: Any?, input: Any?): List<String>? {
        val inp = input as Map<*, *>
        if (inp["format"] == "loop-scenario/1") {
            val a = actual as? Map<*, *>
            if (a == null || a["format"] != "loop-scenario/1") return listOf("no loop-scenario/1 observation: ${Js.stringify(actual).take(300)}")
            return checkScenarioV1(m(expected), a, inp).ifEmpty { null }
        }
        return matchWithLedgerInvariant(expected, actual)
    }

    fun replay(input: Any?): Any? = runScenario(input as Map<*, *>)
}
