package com.asystemofcells.loop.engine

/**
 * Pricing: the one path that turns reported usage into money (port of web/loop-engine/pricing.js; Kotlin
 * PricingBook / StepPricing semantics). Executors report usage, not money; [resolveCost] gives each attempt a
 * [StepCost]. The book's fallback rate is a labelled placeholder: the budget never uses it.
 */
object Pricing {

    /** Rates in minor units per 1000 tokens. A rate with at most three decimals is exact; a finer one is rounded up. */
    data class ModelPricing(val centsPer1kInput: Double, val centsPer1kOutput: Double) {
        constructor(centsPer1kInput: Long, centsPer1kOutput: Long) : this(centsPer1kInput.toDouble(), centsPer1kOutput.toDouble())
    }

    val ON_DEVICE_PRICING = ModelPricing(0, 0)
    val CONSERVATIVE_DEFAULT_PRICING = ModelPricing(1, 3)

    /** state: priced | free | unknown | not-measured. */
    /** [micro]: the exact amount in micro-minor units when priced ([minor] is its ceiling; D2 rounding ruling). */
    data class StepCost(val state: String, val minor: Long? = null, val source: String? = null, val reason: String? = null, val micro: Long? = null) {
        fun toJson(): Map<String, Any?> = LinkedHashMap<String, Any?>().apply {
            put("state", state)
            if (minor != null) put("minor", minor)
            if (micro != null) put("micro", micro)
            if (source != null) put("source", source)
            if (reason != null) put("reason", reason)
        }
    }

    /** Per-model rates in minor units of [currency] per 1000 tokens. */
    class PricingBook(byModel: Map<String, ModelPricing> = emptyMap(), val fallback: ModelPricing = CONSERVATIVE_DEFAULT_PRICING, val currency: String = "USD") {
        val byModel: Map<String, ModelPricing> = LinkedHashMap(byModel)
        fun priceFor(modelId: String): ModelPricing = byModel[modelId] ?: if (modelId.startsWith("cloud:")) fallback else ON_DEVICE_PRICING
        fun isExplicit(modelId: String?): Boolean = modelId != null && byModel.containsKey(modelId)
        fun sourceFor(modelId: String): String = if (isExplicit(modelId)) "explicit" else if (modelId.startsWith("cloud:")) "placeholder" else "on-device"

        companion object {
            /** A rate is a finite number of minor units per 1000 tokens, at least 0: a negative or non-number rate throws
             *  MoneyError LOOP-PRICING-RATE, as pricing.js PricingBook does (w2fix-b, verify:parity minor 3). A fractional rate
             *  is allowed: exact to three decimals, rounded up beyond (D2 rounding ruling, w2fix-a). */
            fun rate(x: Any?, name: String): Double {
                val d = (x as? Number)?.toDouble()
                if (d == null || d.isNaN() || d.isInfinite() || d < 0) throw Budget.MoneyError("pricing $name must be a finite number of minor units per 1000 tokens, at least 0, got ${Js.stringify(x)}", "LOOP-PRICING-RATE")
                return d
            }
            /** From the corpus shape {entries: {model: {centsPer1kInput, centsPer1kOutput}}, fallback?, currency?}. */
            fun fromJson(b: Map<*, *>?): PricingBook? {
                if (b == null) return null
                fun mp(x: Any?) = (x as Map<*, *>).let { ModelPricing(rate(it["centsPer1kInput"], "centsPer1kInput"), rate(it["centsPer1kOutput"], "centsPer1kOutput")) }
                val entries = (b["entries"] as? Map<*, *>).orEmpty().entries.associate { (k, v) -> k as String to mp(v) }
                return PricingBook(entries, b["fallback"]?.let(::mp) ?: CONSERVATIVE_DEFAULT_PRICING, b["currency"] as String? ?: "USD")
            }
        }
    }

    /** A per-1000-token rate as integer micro-minor units per token (rate x 1000), read through its shortest decimal
     *  text: exact with at most three decimals, rounded UP beyond (pricing.js rateMicroPerToken). */
    fun rateMicroPerToken(rate: Double): Long {
        if (rate.isNaN() || rate.isInfinite() || rate < 0) throw IllegalArgumentException("a price must be a finite non-negative number of minor units per 1000 tokens, got ${Js.numberToString(rate)}")
        val x6 = Budget.toMicroMinor(rate, "XAF") // a 0-exponent currency: the value x 10^6
        return Math.floorDiv(x6 + 999, 1000L)
    }

    /** The exact price of a token count in micro-minor units (no per-direction or per-attempt floor). */
    fun moneyMicro(tokensIn: Long, tokensOut: Long, p: ModelPricing): Long {
        val m = Math.addExact(Math.multiplyExact(tokensIn, rateMicroPerToken(p.centsPer1kInput)), Math.multiplyExact(tokensOut, rateMicroPerToken(p.centsPer1kOutput)))
        if (m > Budget.MAX_SAFE_INTEGER) throw IllegalArgumentException("price too large to count exactly")
        return m
    }

    /** Integer minor units: the CEILING of the exact price (D2 rounding ruling; the old per-direction floor under-counted). */
    fun moneyMinor(tokensIn: Long, tokensOut: Long, p: ModelPricing): Long = Budget.microToMinor(moneyMicro(tokensIn, tokensOut, p))

    /** The book keys for a usage report: pricingKey, else model, else provider:model. */
    fun pricingKeys(u: Map<*, *>): List<String> {
        val keys = ArrayList<String>()
        (u["pricingKey"] as? String)?.takeIf { it.isNotEmpty() }?.let { keys.add(it) }
        val model = (u["model"] as? String)?.takeIf { it.isNotEmpty() }
        if (model != null) keys.add(model)
        val provider = (u["provider"] as? String)?.takeIf { it.isNotEmpty() }
        if (provider != null && model != null) keys.add("$provider:$model")
        return keys
    }

    /** Kotlin StepPricing.price: never a guess. */
    fun priceStep(isCloud: Boolean, tokensIn: Long?, tokensOut: Long?, tokenizerId: String?, book: PricingBook?): StepCost {
        if (!isCloud) return StepCost("free", reason = "on-device")
        if ((tokensIn ?: 0L) < 0L || (tokensOut ?: 0L) < 0L) return StepCost("not-measured", reason = "usage report rejected: ${if ((tokensIn ?: 0L) < 0L) "tokensIn" else "tokensOut"} is negative")
        if (tokensIn == null && tokensOut == null) return StepCost("unknown", reason = "the provider reported no usage")
        val total = (tokensIn ?: 0) + (tokensOut ?: 0)
        if (total <= 0) return StepCost("unknown", reason = "the provider reported no usage")
        if (tokenizerId == null || book == null || !book.isExplicit(tokenizerId)) return StepCost("unknown", reason = "no price is set for this model")
        val micro = try { moneyMicro(tokensIn ?: 0, tokensOut ?: 0, book.priceFor(tokenizerId)) } catch (e: Exception) { return StepCost("unknown", reason = "unreadable price: ${e.message}") }
        return StepCost("priced", minor = Budget.microToMinor(micro), source = "explicit-price", micro = micro)
    }

    data class Resolved(val tier: String?, val cost: StepCost, val deprecated: Boolean = false) {
        fun toJson(): Map<String, Any?> = LinkedHashMap<String, Any?>().apply {
            put("tier", tier)
            if (deprecated) put("deprecated", true)
            put("cost", cost.toJson())
        }
    }

    /** priceStep over raw reported counts (pricing.js priceStep): a count that is not a non-negative integer is never
     *  truncated or coerced (a "10" string, 10.5, -1, NaN): the step is not measured (LOOP-USAGE-INVALID). */
    fun priceStepRaw(isCloud: Boolean, tokensIn: Any?, tokensOut: Any?, tokenizerId: String?, book: PricingBook?): StepCost {
        if (!isCloud) return StepCost("free", reason = "on-device")
        for ((k, v) in listOf("tokensIn" to tokensIn, "tokensOut" to tokensOut)) Budget.tokenCountIssue(v)?.let { return StepCost("not-measured", reason = "usage report rejected: $k is $it") }
        return priceStep(true, (tokensIn as? Number)?.toLong(), (tokensOut as? Number)?.toLong(), tokenizerId, book)
    }

    /** The StepCost of one attempt (pricing.js resolveCost); [u] is the accumulated usage report or null. */
    fun resolveCost(u: Map<*, *>?, category: String?, declaredTier: Any?, book: PricingBook?, currency: String?, dispatched: Boolean = true): Resolved {
        val tier = Budget.normalizeTier(u?.get("tier")) ?: Budget.normalizeTier(declaredTier)
        // a rejected usage report (LOOP-USAGE-INVALID): nothing it says is measured, so its money is not either (fail closed)
        val inv = u?.get("usageInvalid")
        if (inv is String && inv.isNotEmpty()) return Resolved(tier, StepCost("not-measured", reason = "usage report rejected: $inv"))
        val cu = u?.get("costUnknown")
        if (cu is String && cu.isNotEmpty()) return Resolved(tier, StepCost("unknown", reason = cu))
        val cost = u?.get("cost")
        if (u != null && cost != null) {
            if (Budget.isMoney(cost)) {
                cost as Map<*, *>
                if (currency != null && cost["currency"] != currency) return Resolved(tier, StepCost("unknown", reason = "cost reported in ${cost["currency"]}, budget is in $currency; there is no exchange rate"))
                return Resolved(tier, StepCost("priced", minor = Budget.safeInt(cost["amountMinor"]), source = "measured", micro = Budget.moneyMicroOf(cost)))
            }
            if (cost is Number) {
                if (currency == null) return Resolved(tier, StepCost("unknown", reason = "a bare cost number has no currency"), true)
                return try {
                    val micro = Budget.toMicroMinor(cost, currency)
                    Resolved(tier, StepCost("priced", minor = Budget.microToMinor(micro), source = "measured", micro = micro), true)
                } catch (e: Budget.MoneyError) {
                    Resolved(tier, StepCost("unknown", reason = "unreadable cost: ${e.message}"), true)
                }
            }
            return Resolved(tier, StepCost("unknown", reason = "unreadable cost (expected { amountMinor, currency })"))
        }
        if (tier == "on-device") return Resolved(tier, StepCost("free", reason = "on-device"))
        // a subloop (host-run or engine-run) bills whatever its child spent (pricing.js): free only when it says its child spent
        // nothing (costKnownZero, Subloop.childUsage) or ran on-device; tokens without a cost or a tier are not a known zero,
        // and a subloop attempt that reported nothing (cut off before its child finished) may have spent: not measured
        if (category == "BOUNDED_SUBLOOP" && u?.get("costKnownZero") == true) return Resolved(tier, StepCost("free", reason = "the subloop's child run spent no money"))
        if (category == "BOUNDED_SUBLOOP" && tier != "cloud") {
            if (u != null) return Resolved(tier, StepCost("not-measured", reason = "the subloop reported usage without a cost or a tier (its child run may have spent)"))
            if (dispatched) return Resolved(tier, StepCost("not-measured", reason = "the subloop reported no usage (its child run may have spent)"))
        }
        if (category != "MODEL_INFERENCE" && tier != "cloud") return Resolved(tier, StepCost("free", reason = "${category?.ifEmpty { null } ?: "node"} reports no spend"))
        if (u == null) return Resolved(tier, StepCost("not-measured", reason = "money was not measured for this step"))
        if (u["measured"] == false || (u["measured"] == null && u["estimated"] == true)) return Resolved(tier, StepCost("unknown", reason = "usage is an estimate, not provider-reported"))
        if (book != null && currency != null && book.currency != currency) return Resolved(tier, StepCost("unknown", reason = "prices are in ${book.currency}, budget is in $currency; there is no exchange rate"))
        val keys = pricingKeys(u)
        val key = keys.firstOrNull { book?.isExplicit(it) == true } ?: keys.firstOrNull()
        val p = priceStepRaw(true, u["tokensIn"], u["tokensOut"], key, book)
        return Resolved(if (p.state == "priced") tier ?: "cloud" else tier, p)
    }
}
