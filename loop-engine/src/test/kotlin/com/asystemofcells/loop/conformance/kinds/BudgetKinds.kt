package com.asystemofcells.loop.conformance.kinds

import com.asystemofcells.loop.engine.Budget
import com.asystemofcells.loop.engine.Pricing

/** JVM handler for the `budget` kind: the pure money and budget operations (input.op); scripted runs go to [scripted]. */
object BudgetKinds {

    /** Scripted runs (budget, scenario, replay, ledger) once the runtime is ported; until then the observation says so. */
    var scripted: (Map<*, *>) -> Any? = { mapOf("harnessError" to "scripted runs are not implemented on the JVM") }

    private fun long(x: Any?): Long? = (x as? Number)?.toDouble()?.toLong()

    /** A MoneyError (a fractional override or pricing rate, w2fix-b) is { error: true, code, message }, as the JS handler gives. */
    private fun moneyErr(f: () -> Any?): Any? = try { f() } catch (e: Budget.MoneyError) { linkedMapOf("error" to true, "code" to e.code, "message" to e.message) }

    @Suppress("UNCHECKED_CAST")
    fun budget(input: Any?): Any? {
        val m = input as Map<*, *>
        return when (m["op"]) {
            "toMinor" -> try {
                mapOf("amountMinor" to Budget.toMinor(m["amount"], m["currency"], (m["rounding"] as String?) ?: "exact"))
            } catch (e: Budget.MoneyError) {
                linkedMapOf("error" to true, "message" to e.message)
            }
            "limits" -> moneyErr { Budget.effectiveLimits(m["definition"] as Map<*, *>?, m["budget"] as Map<*, *>?).toJson() }
            "stopReason" -> mapOf("stop" to Budget.parseStopReason(m["reason"]))
            "price" -> moneyErr {
                val u = m["usage"] as Map<*, *>?
                Pricing.priceStep(m["isCloud"] == true, long(u?.get("tokensIn")), long(u?.get("tokensOut")), m["tokenizerId"] as String?, Pricing.PricingBook.fromJson(m["book"] as Map<*, *>?)).toJson()
            }
            "resolveCost" -> moneyErr { Pricing.resolveCost(m["usage"] as Map<*, *>?, m["category"] as String?, m["declaredTier"], Pricing.PricingBook.fromJson(m["book"] as Map<*, *>?), m["currency"] as String?).toJson() }
            else -> scripted(m)
        }
    }
}
