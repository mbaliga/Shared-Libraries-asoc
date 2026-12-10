package com.asystemofcells.loop.engine

import com.asystemofcells.loop.json.MiniJson
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.io.File

/**
 * Wave-2 fix 3 (web/loop-engine/test/w2fix3-replay.test.js): toolCalls reports are validated like token counts (the JVM
 * truncated 0.6 to 0 and added negatives), recordings keep rejected usage reports, and a what-if whose own replay fails is a
 * divergence. The JSON-expressible cases are conformance vectors (budget/, replay/, experiment/ w2fix3-*); NaN and Infinity
 * and tampered recordings are pinned here.
 */
class W2Fix3Test {
    @Suppress("UNCHECKED_CAST")
    private fun seqDef(budgets: Map<String, Any?>? = null): MutableMap<String, Any?> {
        val root = File(System.getProperty("loop.repo.root") ?: error("loop.repo.root is not set"))
        val vectors = MiniJson.parse(File(root, "conformance/loops/budget/w2fix2-usage-inputs.json").readText()) as List<Map<String, Any?>>
        val def = MiniJson.parse(Js.stringify((vectors[0]["input"] as Map<*, *>)["definition"])) as MutableMap<String, Any?>
        if (budgets != null) def["budgets"] = budgets
        return def
    }

    @Test
    fun mergeUsageRejectsBadToolCalls() {
        for (bad in listOf<Any>(-100L, 0.6, "2", true, Double.NaN, Double.POSITIVE_INFINITY)) {
            val m = GraphRunner.mergeUsage(null, mapOf("toolCalls" to bad))
            assertNull("$bad", m["toolCalls"])
            assertTrue("$bad", (m["usageInvalid"] as String).startsWith("toolCalls "))
            assertEquals("$bad", m["usageInvalid"], m["toolCallsInvalid"])
        }
        assertEquals(2L, GraphRunner.mergeUsage(null, mapOf("toolCalls" to 2L))["toolCalls"])
    }

    @Test
    fun aRejectedToolCallCountFailsTheToolCapClosed() = runBlocking {
        for (bad in listOf<Any>(Double.NaN, Double.NEGATIVE_INFINITY, 0.6, -5L)) {
            val ex = mapOf("MODEL_INFERENCE" to Executor { _, _, ctx -> ctx.reportUsage(mapOf("tier" to "on-device", "toolCalls" to bad)); "ok" })
            val r = GraphRunner(ex).run(seqDef(mapOf("steps" to 20L, "wallClockSeconds" to 0L, "tokens" to 1000000L, "toolCalls" to 1L)), "q", GraphRunner.Options())
            assertEquals("$bad", "toolCalls", r.stop["dimension"])
            assertTrue("$bad", (r.stop["detail"] as String).contains(Budget.UNKNOWN_TOOL_CALLS_STOP_REASON))
            assertEquals("$bad", 1, r.steps.size)
            assertNotNull("$bad", r.usage["toolCallsUnknown"])
            assertNull("$bad", r.usage["tokensUnknown"])
            assertEquals("$bad", listOf("LOOP-USAGE-001"), r.hookErrors.map { it["registryCode"] })
        }
    }

    @Test
    fun aWhatIfWhoseReplayFailsIsADivergence() = runBlocking {
        val def = seqDef()
        val ex = mapOf("MODEL_INFERENCE" to Executor { node, _, ctx -> ctx.reportUsage(mapOf("tier" to "cloud", "cost" to mapOf("amountMinor" to 10L, "currency" to "USD"))); "o ${node["nodeId"]}" })
        val out = LoopRunDriver(executors = ex).start(this, def, "q", LoopRunDriver.StartOptions()).promise.await()
        @Suppress("UNCHECKED_CAST")
        val rec = MiniJson.parse(Js.stringify(out.recording)) as MutableMap<String, Any?>
        val w = Replay.replayWhatIf(this, def, rec, mapOf("maxCostMinor" to 15L))
        assertEquals(1, w["wouldStopAt"]); assertEquals("after-step", w["phase"])
        @Suppress("UNCHECKED_CAST")
        (rec["steps"] as MutableList<Any?>).removeAt(1)
        try {
            Replay.replayWhatIf(this, def, rec, mapOf("maxCostMinor" to 1000L))
            fail("expected a divergence")
        } catch (e: Gateway.ReplayDivergenceError) {
            assertTrue(e.message, e.message!!.contains("no recorded output left for node 't2'"))
        }
    }

    @Test
    fun aRecordingKeepsARejectedReportAndReplaysIt() = runBlocking {
        val def = seqDef()
        for (bad in listOf<Any>(Double.NaN, 0.5, -500L, "300")) {
            var i = 0
            val ex = mapOf("MODEL_INFERENCE" to Executor { _, _, ctx -> i++; ctx.reportUsage(mapOf("tier" to "on-device", "tokensIn" to (if (i == 2) bad else 300L), "tokensOut" to 0L)); "ok" })
            val out = LoopRunDriver(executors = ex).start(this, def, "q", LoopRunDriver.StartOptions()).promise.await()
            assertEquals("$bad", "STOPPED_BUDGET", out.run["runState"])
            val steps = out.recording!!["steps"] as List<*>
            assertTrue("$bad", ((steps[1] as Map<*, *>)["usageInvalid"] as String).contains("tokensIn"))
            val rr = Replay.replayRun(this, def, out.recording)
            assertEquals("$bad", out.result?.stoppedBecause, rr.result?.stoppedBecause)
            val w = Replay.replayWhatIf(this, def, out.recording, mapOf("maxTokensTotal" to 10000L))
            assertEquals("$bad", "tokens", w["dimension"]); assertEquals("$bad", 1, w["wouldStopAt"]); assertEquals("$bad", true, w["sameAsRecorded"])
        }
    }
}
