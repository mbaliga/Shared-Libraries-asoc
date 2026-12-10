package com.asystemofcells.loop.conformance.kinds

import com.asystemofcells.loop.engine.Executor
import com.asystemofcells.loop.engine.ExecutorError
import com.asystemofcells.loop.engine.Experiment
import com.asystemofcells.loop.engine.JsonSchema
import com.asystemofcells.loop.engine.LoopRunDriver
import com.asystemofcells.loop.engine.Pricing
import com.asystemofcells.loop.engine.Replay
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking

/** JVM handler for the `experiment` kind (web/loop-engine/test/conformance/kinds/experiment.js: same inputs and observations). */
object ExperimentKinds {

    private fun m(x: Any?): Map<*, *> = x as? Map<*, *> ?: emptyMap<String, Any?>()
    private fun l(x: Any?): List<*> = x as? List<*> ?: emptyList<Any?>()

    /** Scripted executors: attempt { delayMs?, usage?, return | throw }; the n-th call of a key uses entry n (the last repeats). */
    @Suppress("UNCHECKED_CAST")
    private fun scripted(executors: Any?): Map<String, Executor> = m(executors).entries.associate { (k, s) ->
        val script = l(s)
        var calls = 0
        k as String to Executor { _, _, ctx ->
            val n = ++calls
            val a = m(script.getOrNull(minOf(n - 1, script.size - 1)))
            delay((a["delayMs"] as? Number)?.toLong() ?: 0L)
            (a["usage"] as? Map<String, Any?>)?.let { ctx.reportUsage(it) }
            (a["throw"] as? Map<*, *>)?.let { t -> throw ExecutorError(t["message"] as? String ?: "scripted failure", name = (t["name"] as? String)?.ifEmpty { null } ?: "Error") }
            if (a.containsKey("return")) a["return"] else "ok"
        }
    }

    private fun bookOf(p: Any?): Pricing.PricingBook? = (p as? Map<*, *>)?.let { Pricing.PricingBook.fromJson(it) }

    private fun statsFrom(a: Map<*, *>): Experiment.ArmStats {
        val costs = l(a["costs"])
        val n = (a["n"] as Number).toInt(); val passed = (a["passed"] as Number).toInt()
        return Experiment.ArmStats(a["armId"] as String, n, passed, Experiment.wilsonInterval(passed.toDouble(), n.toDouble()), Experiment.meanInterval(l(a["scores"])),
            (a["unknownCost"] as? Number)?.toInt() ?: 0, Experiment.meanInterval(costs))
    }

    @Suppress("UNCHECKED_CAST")
    private suspend fun runOp(scope: CoroutineScope, input: Map<*, *>): Any? {
        val x = m(input["experiment"])
        val arms = l(x["arms"]).map { a0 ->
            val a = m(a0)
            LinkedHashMap<Any?, Any?>(a).apply {
                remove("executors"); remove("tiers"); remove("prices")
                put("binding", Experiment.Binding(a["bindingRef"], scripted(a["executors"]), (a["tiers"] as? Map<*, *>)?.let(ScenarioKinds::tierOfFrom), bookOf(a["prices"])))
            }
        }
        val loops = m(input["loops"])
        val r = Experiment.run(scope, LinkedHashMap<Any?, Any?>(x).apply { put("arms", arms) }, Experiment.Options(resolveLoop = { ref -> loops[ref] }, cancelGraceMs = 50))
        val record = r.record
        val runsValid = r.runs.all { JsonSchema.validate(JsonSchema.loopRunSchema, it.outcome.run).isEmpty() }
        val live = r.runs.associate { it.runId to it.outcome.run["runState"] }
        val recArms = record["arms"] as List<Map<String, Any?>>
        val realStates = recArms.all { a -> (a["runs"] as List<Map<String, Any?>>).all { rr -> live[rr["runId"]] == rr["runState"] } }
        val armsObs = LinkedHashMap<String, Any?>()
        for (a in recArms) {
            val runs = a["runs"] as List<Map<String, Any?>>
            val stats = a["stats"] as Map<*, *>
            armsObs[a["armId"] as String] = linkedMapOf(
                "status" to a["status"], "stopCategory" to a["stopCategory"], "runStates" to runs.map { it["runState"] }, "categories" to runs.map { it["terminalCategory"] },
                "counted" to runs.map { it["counted"] }, "stoppedByPool" to runs.map { it["stoppedByPool"] }, "notStarted" to a["notStarted"], "n" to stats["n"],
                "passRate" to stats["passRate"], "score" to stats["score"], "cost" to stats["cost"],
            )
        }
        val pf = record["preflight"] as Map<*, *>
        val cmp = record["comparison"] as Map<*, *>
        return linkedMapOf(
            "status" to record["status"],
            "preflight" to linkedMapOf("ok" to pf["ok"], "reasons" to pf["reasons"], "warnings" to pf["warnings"], "perArm" to pf["perArm"]),
            "spend" to record["spend"], "withinCap" to (record["spend"] as Map<*, *>)["withinCap"], "arms" to armsObs,
            "schedule" to (record["schedule"] as List<Map<*, *>>).map { listOf(it["armId"], it["trial"], it["started"]) },
            "ranking" to record["ranking"], "winner" to cmp["winner"], "clear" to cmp["clear"], "basis" to cmp["basis"],
            "reason" to cmp["reason"], "stoppedBecause" to record["stoppedBecause"],
            "schemaErrors" to Experiment.validateRecord(record).map { "${it.path} ${it.message}" }, "runsValid" to runsValid, "realStates" to realStates,
        )
    }

    @Suppress("UNCHECKED_CAST")
    private suspend fun whatIfOp(scope: CoroutineScope, input: Map<*, *>): Any? {
        val o = m(input["options"])
        val driver = LoopRunDriver(scripted(input["executors"]))
        val out = driver.start(scope, input["definition"] as Map<*, *>, input["objective"] as? String ?: "go", LoopRunDriver.StartOptions(
            params = (o["params"] as? Map<String, Any?>) ?: emptyMap(), budget = o["budget"] as? Map<*, *>, hardCap = (o["hardCap"] as? Number)?.toInt() ?: 24,
            tierOf = (o["tiers"] as? Map<*, *>)?.let(ScenarioKinds::tierOfFrom),
        )).promise.await()
        val runObs = linkedMapOf("runState" to out.run["runState"], "steps" to (out.result?.steps?.size ?: 0), "totalCostMinor" to out.result?.totalCostMinor)
        val w = m(input["whatIf"])
        return try {
            // (scripted executors run on when aborted: the 'runOn' assumption, wave-2 fix 5)
            linkedMapOf("run" to runObs, "whatIf" to Replay.replayWhatIf(scope, input["definition"] as Map<*, *>, out.recording, w["budget"] as? Map<*, *>, (w["hardCap"] as? Number)?.toInt(), (w["stoppedCalls"] as? String) ?: "runOn"))
        } catch (e: Exception) {
            linkedMapOf("run" to runObs, "whatIf" to linkedMapOf("error" to (if (e is com.asystemofcells.loop.engine.TimelineReplay.WhatIfUnanswerableError) "WhatIfUnanswerableError" else if (e is com.asystemofcells.loop.engine.Gateway.ReplayDivergenceError) "ReplayDivergenceError" else "Error"), "message" to e.message))
        }
    }

    fun experiment(input: Any?): Any? {
        val m = input as Map<*, *>
        return when (m["op"]) {
            "schedule" -> mapOf("schedule" to Experiment.schedule(l(m["armIds"]).map { it as String }, (m["trials"] as Number).toInt(), (m["seed"] as? Number)?.toLong() ?: 0L).map { listOf(it["armId"], it["trial"]) })
            "interval" -> when {
                m["wilson"] != null -> l(m["wilson"]).let { Experiment.wilsonInterval((it[0] as Number).toDouble(), (it[1] as Number).toDouble()).toJson() }
                m["percentile"] != null -> l(m["percentile"]).let { mapOf("value" to Experiment.percentile(l(it[0]), (it[1] as Number).toDouble())) }
                else -> Experiment.meanInterval(l(m["mean"])).toJson()
            }
            "compare" -> {
                val (ranking, c) = Experiment.compareArms(l(m["arms"]).map { statsFrom(it as Map<*, *>) })
                linkedMapOf("ranking" to ranking, "winner" to c["winner"], "clear" to c["clear"], "basis" to c["basis"], "reason" to c["reason"])
            }
            "whatIfLive" -> WhatIfLive.op(m)
            "whatIfRecorded" -> WhatIfLive.opRecorded(m)
            "validateRecord" -> { val errors = Experiment.validateRecord(m["record"]); linkedMapOf("valid" to errors.isEmpty(), "errors" to errors.map { it.path }) }
            "whatIf", null, "run" -> runBlocking {
                val scope = CoroutineScope(coroutineContext + SupervisorJob())
                try { if (m["op"] == "whatIf") whatIfOp(scope, m) else runOp(scope, m) } finally { scope.cancel() }
            }
            else -> runBlocking { val scope = CoroutineScope(coroutineContext + SupervisorJob()); try { runOp(scope, m) } finally { scope.cancel() } }
        }
    }
}
