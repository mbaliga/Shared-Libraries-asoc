package com.asystemofcells.loop.engine

import com.asystemofcells.loop.json.MiniJson
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Wave-2 fix 5 on the JVM (web/loop-engine/test/w2fix5-ordered-replay.test.js): engine turns and the run's event
 * sequence ([TurnGate]); usage reported in the instant an attempt is aborted replays before the attempt settles; and a
 * finished run leaves nothing on the caller's dispatcher, so runBlocking never spins (verify:parity MAJOR 2, the case
 * below: a 3-way fork, p2 retries, an invalid usage report stops the run while p0 and p1 are in flight). The hang tests
 * have a hard timeout: on the code before this fix they hang (runBlocking spinning in EventLoopImplBase.shutdown).
 */
class W2Fix5Test {
    private fun m(x: Any?): Map<*, *> = x as? Map<*, *> ?: emptyMap<String, Any?>()

    private fun case(): Map<*, *> = MiniJson.parse(W2Fix5Test::class.java.getResource("/w2fix5/moa-retry-invalid-usage.json")!!.readText()) as Map<*, *>

    /** The case's executors: the k-th call of a node plays its k-th entry (delayMs, usage, return | throw). */
    @Suppress("UNCHECKED_CAST")
    private fun scripted(executors: Any?, scale: Long = 1): Map<String, Executor> = m(executors).entries.associate { (k, s) ->
        val script = s as List<*>; var calls = 0
        k as String to Executor { _, _, ctx ->
            val n = ++calls; val a = m(script[minOf(n - 1, script.size - 1)])
            delay(((a["delayMs"] as? Number)?.toLong() ?: 0L) * scale)
            (a["usage"] as? Map<String, Any?>)?.let { ctx.reportUsage(it) }
            (a["throw"] as? Map<*, *>)?.let { t -> throw ExecutorError(t["message"] as? String ?: "x") }
            a["return"] ?: "ok"
        }
    }

    @Test(timeout = 120_000)
    fun aFinishedRunLeavesNothingOnTheCallersDispatcher() {
        val c = case()
        val def = c["definition"] as Map<*, *>
        repeat(80) {
            runBlocking {
                val scope = CoroutineScope(coroutineContext + SupervisorJob())
                try {
                    val out = LoopRunDriver(scripted(c["executors"])).start(scope, def, "go", LoopRunDriver.StartOptions(hardCap = 24)).promise.await()
                    assertEquals("STOPPED_BUDGET", out.run["runState"])
                    Replay.replayWhatIf(scope, def, out.recording, mapOf("maxCostMinor" to 200L))
                } finally { scope.cancel() }
            }
        }
    }

    @Test(timeout = 60_000)
    fun cancellingTheCallersScopeEndsTheRunAndRunBlockingReturns() {
        val c = case()
        val def = c["definition"] as Map<*, *>
        repeat(20) {
            runBlocking {
                val scope = CoroutineScope(coroutineContext + SupervisorJob())
                // the executors take 50 times longer: the scope is cancelled while the fork is in flight, with retries pending
                val h = LoopRunDriver(scripted(c["executors"], 50)).start(scope, def, "go", LoopRunDriver.StartOptions(hardCap = 24))
                launch { delay(120); scope.cancel() }
                try { h.promise.await() } catch (_: kotlinx.coroutines.CancellationException) { }
            }
        }
    }

    @Test(timeout = 60_000)
    fun aReportMadeWhenTheTimeoutAbortsTheAttemptReplaysBeforeItSettles() = runBlocking {
        @Suppress("UNCHECKED_CAST")
        val base = MiniJson.parse(Js.stringify(case()["definition"])) as MutableMap<String, Any?>
        // start -> t1 -> end, t1 times out after 1 s and retries; its first call reports 900 tokens / 90 cents when aborted
        val nodes = (base["nodes"] as List<*>).map { MiniJson.parse(Js.stringify(it)) as MutableMap<String, Any?> }
        val start = nodes.first { it["nodeId"] == "start" }; val end = nodes.first { it["nodeId"] == "end" }
        val t1 = nodes.first { it["nodeId"] == "agg" }.apply {
            put("nodeId", "t1"); put("timeoutPolicy", linkedMapOf("timeoutSeconds" to 1L, "onTimeout" to "RETRY", "graceSeconds" to 0L))
            put("retryPolicy", linkedMapOf("maxRetries" to 2L, "backoff" to "NONE", "baseDelaySeconds" to 0L))
        }
        base["nodes"] = listOf(start, t1, end); base["gateways"] = emptyList<Any?>()
        base["edges"] = listOf(linkedMapOf("edgeId" to "e0", "fromNodeId" to "start", "toNodeId" to "t1"), linkedMapOf("edgeId" to "e1", "fromNodeId" to "t1", "toNodeId" to "end"))
        val money = { t: Long, c: Long -> linkedMapOf<String, Any?>("tokensIn" to t, "tokensOut" to 0L, "tier" to "cloud", "cost" to linkedMapOf("amountMinor" to c, "currency" to "USD")) }
        var n = 0
        val ex = mapOf("t1" to Executor { _, _, ctx ->
            if (++n == 1) {
                val d = CompletableDeferred<Any?>()
                ctx.signal.onAbort { ctx.reportUsage(money(900, 90)); d.completeExceptionally(AbortError("aborted")) }
                d.await()
            } else { ctx.reportUsage(money(10, 1)); "ok" }
        })
        val scope = CoroutineScope(coroutineContext + SupervisorJob())
        try {
            val out = LoopRunDriver(ex).start(scope, base, "go", LoopRunDriver.StartOptions()).promise.await()
            assertEquals(91L, out.result!!.totalCostMinor)
            val rec = MiniJson.parse(Js.stringify(out.recording)) as Map<*, *>
            assertEquals(3L, (rec["version"] as Number).toLong()); assertEquals("real", rec["clock"])
            val a1 = (rec["attempts"] as List<*>)[0] as Map<*, *>
            val rep = (a1["reports"] as List<*>)[0] as Map<*, *>
            fun l(x: Any?) = (x as Number).toLong()
            assertTrue(Js.stringify(a1), l(a1["abortSeq"]) < l(rep["seq"]) && l(rep["seq"]) < l(a1["settleSeq"]))
            val r = Replay.replayRun(scope, base, rec)
            assertEquals(listOf("SUCCEEDED_UNVERIFIED", 91L), listOf(r.run["runState"], r.result!!.totalCostMinor))
            for (b in listOf(emptyMap<String, Any?>(), mapOf("maxCostMinor" to 1000L))) {
                val w = Replay.replayWhatIf(scope, base, rec, b)
                assertEquals(listOf(false, "SUCCEEDED_UNVERIFIED", 91L, true), listOf(w["wouldStop"], w["runState"], ((w["spendAtStop"] as Map<*, *>)["costMinor"] as Number).toLong(), (w["spendAtStop"] as Map<*, *>)["costKnown"]))
            }
            val w = Replay.replayWhatIf(scope, base, rec, mapOf("maxCostMinor" to 50L))
            assertEquals(listOf(true, "cost", 90L), listOf(w["wouldStop"], w["dimension"], ((w["spendAtStop"] as Map<*, *>)["costMinor"] as Number).toLong()))
        } finally { scope.cancel() }
    }

    @Test
    fun theTurnGateRunsOneContinuationPerTurnAndLogsEveryTurn() {
        val clock = VirtualClock()
        val order = ArrayList<String>()
        clock.run {
            val gate = TurnGate({ clock.now() }) { fn -> clock.immediate(fn) }
            gate.claim()
            gate.observe("a") { order.add("a") }
            gate.observe("b") { order.add("b") }
            order.add("first")
            gate.turn("c")
            order.add("c")
            assertEquals(listOf("a", "b", "c"), gate.log.map { it["id"] })
            assertEquals(listOf(1L, 2L, 3L), gate.log.map { it["seq"] })
        }
        assertEquals(listOf("first", "a", "b", "c"), order)
    }
}
