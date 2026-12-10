package com.asystemofcells.loop.conformance.kinds

import com.asystemofcells.loop.engine.Executor
import com.asystemofcells.loop.engine.ExecutorError
import com.asystemofcells.loop.engine.Gateway
import com.asystemofcells.loop.engine.Js
import com.asystemofcells.loop.engine.LoopRunDriver
import com.asystemofcells.loop.engine.Pricing
import com.asystemofcells.loop.engine.Replay
import com.asystemofcells.loop.engine.TimelineReplay
import com.asystemofcells.loop.engine.VirtualClock
import com.asystemofcells.loop.json.MiniJson
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.runBlocking

/**
 * The timeline what-if cases on the JVM (web/loop-engine/test/differential/whatif-fuzz.mjs and the `experiment` op
 * whatIfLive): scripted executors on a [VirtualClock], a live run under a budget, the run's fingerprint and the
 * whatIfLive observation. The same inputs give the same observations as on JS.
 */
object WhatIfLive {
    private fun m(x: Any?): Map<*, *> = x as? Map<*, *> ?: emptyMap<String, Any?>()
    private fun l(x: Any?): List<*> = x as? List<*> ?: emptyList<Any?>()
    private fun json(x: Any?): Any? = MiniJson.parse(Js.stringify(x))

    /** The k-th call of a node plays script[node][k] (the last repeats): reports at their times, the end after `dur`;
     *  like a provider call it does not stop when aborted. */
    @Suppress("UNCHECKED_CAST")
    fun scriptedExecutors(script: Map<*, *>, clock: VirtualClock): Map<String, Executor> {
        val calls = HashMap<String, Int>()
        val ex = LinkedHashMap<String, Executor>()
        for ((id0, steps0) in script) {
            val id = id0 as String
            val steps = l(steps0)
            ex[id] = Executor { _, _, ctx ->
                val n = (calls[id] ?: 0) + 1; calls[id] = n
                val a = m(steps[minOf(n - 1, steps.size - 1)])
                val t0 = clock.now()
                val d = CompletableDeferred<Any?>()
                val tag = "exec:$id:$n"
                for (r0 in l(a["reports"])) { val r = m(r0); clock.timerAt(t0 + (r["at"] as Number).toLong(), VirtualClock.PRIO_EXEC, tag) { ctx.reportUsage(r["usage"] as Map<String, Any?>) } }
                if (a["hang"] != true) clock.timerAt(t0 + (a["dur"] as Number).toLong(), VirtualClock.PRIO_EXEC, tag) {
                    val t = a["throw"] as? Map<*, *>
                    if (t != null) d.completeExceptionally(ExecutorError(t["message"] as String).apply { (t["failureClass"] as? String)?.let { failureClass = it } })
                    else d.complete(a["return"])
                }
                d.await()
            }
        }
        return ex
    }

    class Case(input: Map<*, *>) {
        val definition = m(input["definition"])
        val children = m(input["children"])
        val script = m(input["script"])
        val tiers = m(input["tiers"])
        val pricing: Map<*, *> = (input["pricing"] as? Map<*, *>) ?: mapOf("byModel" to emptyMap<String, Any?>(), "fallback" to mapOf("centsPer1kInput" to 1, "centsPer1kOutput" to 3), "currency" to "USD")
        private val o = m(input["options"])
        val hardCap = (o["hardCap"] as? Number)?.toInt() ?: 60
        val maxParallel = (o["maxParallel"] as? Number)?.toInt()
        val cancelGraceMs = (o["cancelGraceMs"] as? Number)?.toLong() ?: 25L
        val book: Pricing.PricingBook = Pricing.PricingBook.fromJson(mapOf("entries" to pricing["byModel"], "fallback" to pricing["fallback"], "currency" to pricing["currency"]))!!
    }

    class Live(val out: LoopRunDriver.Outcome, val ties: Int)

    fun liveRun(c: Case, budget: Map<*, *>?): Live {
        val clock = VirtualClock()
        val drv = LoopRunDriver(scriptedExecutors(c.script, clock), idGenerator = { "run_live" }, pricingBook = c.book, tierOf = { n -> c.tiers[n["nodeId"]] as? String }, cancelGraceMs = c.cancelGraceMs, clock = clock)
        val out = clock.run {
            drv.start(this, c.definition, "go", LoopRunDriver.StartOptions(budget = budget, hardCap = c.hardCap, maxParallel = c.maxParallel, resolveSubloop = { ref, _ -> c.children[ref] })).promise.await()
        } as LoopRunDriver.Outcome
        return Live(out, clock.ties)
    }

    private fun pick(o: Map<*, *>, ks: List<String>) = linkedMapOf<String, Any?>().apply { for (k in ks) put(k, o[k]) }

    /** What a run did, as compared between a live run and its replay or what-if (whatif-fuzz.mjs fingerprint). */
    fun fingerprint(out: LoopRunDriver.Outcome): Any? {
        val r = out.result ?: return json(linkedMapOf("runState" to out.run["runState"], "terminalReason" to out.run["terminalReason"], "result" to null))
        val base = r.runStartMs
        return json(linkedMapOf(
            "runState" to out.run["runState"], "terminalReason" to out.run["terminalReason"], "sideEffectState" to out.run["sideEffectState"],
            "stop" to pick(r.stop, listOf("kind", "reason", "dimension", "nodeId", "detail", "branch", "state", "message")),
            "steps" to r.steps.map { s -> listOf(s["nodeId"], s["branch"], s["output"], s["tokensIn"], s["tokensOut"], s["toolCalls"], s["costMinor"], s["costState"], s["tier"], s["durationMs"], s["attempt"], s["round"], s["usageInvalid"], (s["subloop"] as? Map<*, *>)?.get("steps")) },
            "usage" to r.usage, "totalCostMinor" to r.totalCostMinor, "totalCostMicro" to r.totalCostMicro, "costUnknown" to r.costUnknown, "toolCalls" to r.toolCalls, "elapsedMs" to r.elapsedMs,
            "attempts" to r.attempts.map { a -> listOf(a.nodeId, a.branch, a.attemptNumber, a.outcome, a.startedAtMs - base, a.endedAtMs?.let { it - base }, a.settled, a.endedBy,
                a.charge?.let { ch -> listOf(ch.tokensIn, ch.tokensOut, ch.toolCalls, ch.cost.state, ch.cost.minor, ch.tier) }) },
            "hookErrors" to r.hookErrors.map { it["code"] ?: it["hook"] },
        ))
    }

    class WhatIfResult(val answer: Any?, val fingerprint: Any?, val error: Throwable?)

    fun whatIf(c: Case, recording: Map<*, *>, budget: Map<*, *>?): WhatIfResult = try {
        val (a, out) = Replay.simulateWhatIf(c.definition, recording, budget)
        WhatIfResult(json(a), out?.let(::fingerprint), null)
    } catch (e: Gateway.ReplayDivergenceError) { WhatIfResult(null, null, e) }

    fun replayFingerprint(c: Case, recording: Map<*, *>): Any? = try {
        runBlocking { fingerprint(Replay.replayRun(this, c.definition, recording)) }
    } catch (e: Exception) { mapOf("error" to (if (e is TimelineReplay.WhatIfUnanswerableError) "WhatIfUnanswerableError" else if (e is Gateway.ReplayDivergenceError) "ReplayDivergenceError" else "Error"), "message" to e.message) }

    /** The `experiment` op whatIfLive (experiment.js whatIfLiveOp). */
    fun op(input: Map<*, *>): Any? {
        val c = Case(input)
        val loose = liveRun(c, input["looseBudget"] as? Map<*, *>)
        val recording = json(loose.out.recording) as Map<*, *>
        val replayExact = Js.stringify(replayFingerprint(c, recording)) == Js.stringify(fingerprint(loose.out))
        val answers = l(input["budgets"]).map { b0 ->
            val budget = b0 as Map<*, *>
            val live = liveRun(c, budget)
            val liveAnswer = json(Replay.whatIfAnswer(recording, live.out))
            val wi = whatIf(c, recording, budget)
            val refused = wi.error is TimelineReplay.WhatIfUnanswerableError
            val beyond = (wi.answer as? Map<*, *>)?.get("beyondRecording") == true
            val agree = wi.error == null && !beyond && Js.stringify(wi.answer) == Js.stringify(liveAnswer) && Js.stringify(wi.fingerprint) == Js.stringify(fingerprint(live.out))
            linkedMapOf<String, Any?>("budget" to budget, "agree" to agree, "refused" to refused, "beyond" to beyond).apply {
                if (input["observeAnswers"] != false) {
                    put("whatIf", if (wi.error != null) linkedMapOf("error" to (if (refused) "WhatIfUnanswerableError" else "ReplayDivergenceError"), "code" to (wi.error as? TimelineReplay.WhatIfUnanswerableError)?.code) else wi.answer)
                    put("live", liveAnswer)
                }
            }
        }
        return linkedMapOf("replayExact" to replayExact, "answers" to answers)
    }
}
