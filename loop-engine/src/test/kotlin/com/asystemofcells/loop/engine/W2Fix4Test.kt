package com.asystemofcells.loop.engine

import com.asystemofcells.loop.json.MiniJson
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.io.File

/**
 * Wave-2 fix 4 (web/loop-engine/test/w2fix4-timeline-replay.test.js): recordings carry the attempt timeline (version
 * 2) and replay re-executes it on a [VirtualClock]; an older recording is refused for what-if with a clear error, and a
 * budget looser than the recording's answers beyondRecording. The bulk of the proof is WhatIfFuzzTest and the
 * `experiment/w2fix4-*` vectors.
 */
class W2Fix4Test {
    @Suppress("UNCHECKED_CAST")
    private fun seqDef(): MutableMap<String, Any?> {
        val root = File(System.getProperty("loop.repo.root") ?: error("loop.repo.root is not set"))
        val vectors = MiniJson.parse(File(root, "conformance/loops/budget/w2fix2-usage-inputs.json").readText()) as List<Map<String, Any?>>
        return MiniJson.parse(Js.stringify((vectors[0]["input"] as Map<*, *>)["definition"])) as MutableMap<String, Any?>
    }

    @Test
    fun aRecordingCarriesTheTimelineAndAnOlderOneIsRefusedForWhatIf() = runBlocking {
        val def = seqDef()
        val ex = mapOf("MODEL_INFERENCE" to Executor { _, _, ctx -> ctx.reportUsage(mapOf("tier" to "on-device", "toolCalls" to 2L)); "x" })
        val out = LoopRunDriver(executors = ex).start(this, def, "go", LoopRunDriver.StartOptions()).promise.await()
        @Suppress("UNCHECKED_CAST")
        val rec = MiniJson.parse(Js.stringify(out.recording)) as MutableMap<String, Any?>
        assertEquals(3L, (rec["version"] as Number).toLong()) // wave-2 fix 5: the event sequence (version 3)
        assertTrue(TimelineReplay.isTimelineRecording(rec))
        val steps = (rec["steps"] as List<*>).size
        // the tool calls of successful steps replay (verify:replay MAJOR 1)
        val r = Replay.replayRun(this, def, rec)
        assertEquals(List(steps) { 2L }, r.result!!.steps.map { (it["toolCalls"] as Number).toLong() })
        val w = Replay.replayWhatIf(this, def, rec, mapOf("maxToolCalls" to 1L))
        assertEquals(listOf(true, "toolCalls", 1, 2L), listOf(w["wouldStop"], w["dimension"], w["stepsRun"], (w["spendAtStop"] as Map<*, *>)["toolCalls"]))
        val old = LinkedHashMap(rec).apply { remove("version"); remove("checks") }
        try { Replay.replayWhatIf(this, def, old, mapOf("maxToolCalls" to 1L)); fail("an older recording was answered") } catch (e: TimelineReplay.WhatIfUnanswerableError) {
            assertEquals("RECORDING_TOO_OLD", e.code); assertTrue(e.message!!.contains("recording too old for what-if"))
        }
        assertEquals(out.run["runState"], Replay.replayRun(this, def, old).run["runState"])
    }

    @Test
    fun aLooserBudgetAnswersBeyondTheRecording() {
        val clock = VirtualClock()
        val def = seqDef()
        val ex = mapOf("MODEL_INFERENCE" to Executor { _, _, ctx ->
            val d = CompletableDeferred<Any?>()
            clock.timerAt(clock.now() + 100, VirtualClock.PRIO_EXEC) { ctx.reportUsage(mapOf("tier" to "cloud", "cost" to mapOf("amountMinor" to 10L, "currency" to "USD"))); d.complete("x") }
            d.await()
        })
        val out = clock.run { LoopRunDriver(executors = ex, clock = clock).start(this, def, "go", LoopRunDriver.StartOptions(budget = mapOf("maxCostMinor" to 15L))).promise.await() } as LoopRunDriver.Outcome
        assertEquals("STOPPED_BUDGET", out.run["runState"])
        val rec = MiniJson.parse(Js.stringify(out.recording)) as Map<*, *>
        val w = runBlocking { Replay.replayWhatIf(this, def, rec, mapOf("maxCostMinor" to 1000L)) }
        assertEquals(listOf(true, false, "RUNNING"), listOf(w["beyondRecording"], w["wouldStop"], w["runState"]))
        val at = w["beyondAt"] as Map<*, *>
        assertEquals(200L, (at["atMs"] as Number).toLong())
        assertEquals(20L, ((w["spendAtStop"] as Map<*, *>)["costMinor"] as Number).toLong())
    }
}
