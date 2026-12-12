package com.asystemofcells.loop.engine

import com.asystemofcells.loop.json.MiniJson
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

/**
 * Wave-2 fix 2 (web/loop-engine/test/w2fix2-usage.test.js): token counts are non-negative integers. A fractional, negative,
 * string or non-finite report is rejected (LOOP-USAGE-INVALID), never truncated (the JVM used toLong()) or dropped: the step
 * is not measured, the run fails closed on money and tokens, and a hook error is recorded. NaN and Infinity cannot be written
 * in a JSON vector, so they are pinned here; the JSON-expressible cases are conformance vectors (budget/w2fix2-*).
 */
class UsageInputTest {
    @Suppress("UNCHECKED_CAST")
    private fun seqDef(): MutableMap<String, Any?> {
        val root = File(System.getProperty("loop.repo.root") ?: error("loop.repo.root is not set"))
        val vectors = MiniJson.parse(File(root, "conformance/loops/budget/w2fix2-usage-inputs.json").readText()) as List<Map<String, Any?>>
        val def = MiniJson.parse(Js.stringify((vectors[0]["input"] as Map<*, *>)["definition"])) as MutableMap<String, Any?>
        val b = (def["budgets"] as Map<String, Any?>).toMutableMap(); b["tokens"] = 500L; b.remove("cost"); def["budgets"] = b
        return def
    }

    @Test
    fun tokenCountIssueAcceptsOnlyNonNegativeSafeIntegers() {
        for (ok in listOf(null, 0L, 1L, 1000, 9007199254740991L, 5.0)) assertNull("$ok", Budget.tokenCountIssue(ok))
        for (bad in listOf(-1L, 0.5, 10.5, "10", true, emptyMap<String, Any?>(), Double.NaN, Double.POSITIVE_INFINITY, Double.NEGATIVE_INFINITY, 1.2e18)) assertNotNull("$bad", Budget.tokenCountIssue(bad))
    }

    @Test
    fun mergeUsageRejectsInsteadOfTruncating() {
        val m = GraphRunner.mergeUsage(GraphRunner.mergeUsage(null, mapOf("tokensIn" to 10L, "tokensOut" to 5L)), mapOf("tokensIn" to 0.5, "tokensOut" to "7"))
        assertEquals(10L, m["tokensIn"]); assertEquals(5L, m["tokensOut"])
        assertTrue(m["usageInvalid"].toString(), (m["usageInvalid"] as String).contains("tokensIn 0.5 is not a whole number; tokensOut \"7\" is a string"))
        assertEquals("not-measured", Pricing.resolveCost(m, "MODEL_INFERENCE", "on-device", null, "USD").cost.state)
    }

    @Test
    fun badReportsUnderATokenCapFailClosed() = runBlocking {
        for (bad in listOf<Any>(Double.NaN, Double.POSITIVE_INFINITY, -500L, 0.4, "300")) {
            var i = 0
            val ex = mapOf("MODEL_INFERENCE" to Executor { _, _, ctx -> i++; ctx.reportUsage(mapOf("tier" to "on-device", "tokensIn" to (if (i == 1) bad else 100L), "tokensOut" to 0L)); "ok" })
            val r = GraphRunner(ex).run(seqDef(), "q", GraphRunner.Options())
            assertEquals("$bad", "budget:tokens", r.stoppedBecause)
            assertEquals("$bad", 1, r.steps.size)
            assertNotNull("$bad", r.usage["tokensUnknown"])
            assertEquals("$bad", listOf("LOOP-USAGE-INVALID"), r.hookErrors.map { it["code"] })
            assertEquals("$bad", "not-measured", r.attemptCharges[0].cost.state)
        }
    }

    @Test
    fun theTokenCounterGoesThroughTheSameCheck() = runBlocking {
        val ex = mapOf("MODEL_INFERENCE" to Executor { _, _, _ -> "ok" })
        val r = GraphRunner(ex, tokenCounter = { _, _, _ -> mapOf("inputTokens" to 12.5, "outputTokens" to 3L, "estimated" to false) }).run(seqDef(), "q", GraphRunner.Options())
        assertEquals("budget:tokens", r.stoppedBecause)
        assertNull(r.steps[0]["tokensIn"])
        assertEquals(listOf("LOOP-USAGE-INVALID"), r.hookErrors.map { it["code"] })
    }

    @Test
    fun priceStepNeverTruncates() {
        val book = Pricing.PricingBook(mapOf("m" to Pricing.ModelPricing(1.0, 1.0)))
        for (bad in listOf<Any>("10", 10.5, -1L, Double.NaN, Double.POSITIVE_INFINITY)) assertEquals("$bad", "not-measured", Pricing.priceStepRaw(true, bad, 10L, "m", book).state)
        assertEquals("priced", Pricing.priceStepRaw(true, 1000L, 0L, "m", book).state)
    }

    @Test
    fun aSubloopReportWithTokensOnlyIsNotMeasured() {
        assertEquals("not-measured", Pricing.resolveCost(mapOf("tokensIn" to 100000L), "BOUNDED_SUBLOOP", null, null, "USD").cost.state)
        assertEquals("free", Pricing.resolveCost(mapOf("tokensIn" to 40L, "costKnownZero" to true), "BOUNDED_SUBLOOP", null, null, "USD").cost.state)
    }
}
