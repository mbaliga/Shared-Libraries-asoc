package com.asystemofcells.loop.engine

/**
 * Pricing: the one path that turns reported usage into money (port of web/loop-engine/pricing.js; Kotlin
 * PricingBook / StepPricing semantics). Executors report usage, not money; [resolveCost] gives each attempt a
 * [StepCost]. The book's fallback rate is a labelled placeholder: the budget never uses it.
 */
object Pricing {

    data class ModelPricing(val centsPer1kInput: Long, val centsPer1kOutput: Long)

    val ON_DEVICE_PRICING = ModelPricing(0, 0)
    val CONSERVATIVE_DEFAULT_PRICING = ModelPricing(1, 3)

    /** state: priced | free | unknown | not-measured. */
    data class StepCost(val state: String, val minor: Long? = null, val source: String? = null, val reason: String? = null) {
        fun toJson(): Map<String, Any?> = LinkedHashMap<String, Any?>().apply {
            put("state", state)
            if (minor != null) put("minor", minor)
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
            /** A rate is whole minor units per 1000 tokens: a fractional, negative or non-number rate throws MoneyError
             *  LOOP-PRICING-RATE, as pricing.js PricingBook does (it used to be truncated here; w2fix-b, verify:parity minor 3). */
            fun rate(x: Any?, name: String): Long {
                val i = Budget.safeInt(x)
                if (i == null || i < 0) throw Budget.MoneyError("pricing $name must be a whole number of minor units per 1000 tokens, at least 0, got ${Js.stringify(x)}", "LOOP-PRICING-RATE")
                return i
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

    /** Integer minor units, each direction floored separately. */
    fun moneyMinor(tokensIn: Long, tokensOut: Long, p: ModelPricing): Long =
        Math.floorDiv(tokensIn * p.centsPer1kInput, 1000L) + Math.floorDiv(tokensOut * p.centsPer1kOutput, 1000L)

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
        if (tokensIn == null && tokensOut == null) return StepCost("unknown", reason = "the provider reported no usage")
        val total = (tokensIn ?: 0) + (tokensOut ?: 0)
        if (total <= 0) return StepCost("unknown", reason = "the provider reported no usage")
        if (tokenizerId == null || book == null || !book.isExplicit(tokenizerId)) return StepCost("unknown", reason = "no price is set for this model")
        return StepCost("priced", minor = moneyMinor(tokensIn ?: 0, tokensOut ?: 0, book.priceFor(tokenizerId)), source = "explicit-price")
    }

    data class Resolved(val tier: String?, val cost: StepCost, val deprecated: Boolean = false) {
        fun toJson(): Map<String, Any?> = LinkedHashMap<String, Any?>().apply {
            put("tier", tier)
            if (deprecated) put("deprecated", true)
            put("cost", cost.toJson())
        }
    }

    private fun long(x: Any?): Long? = (x as? Number)?.toDouble()?.toLong()

    /** The StepCost of one attempt (pricing.js resolveCost); [u] is the accumulated usage report or null. */
    fun resolveCost(u: Map<*, *>?, category: String?, declaredTier: Any?, book: PricingBook?, currency: String?): Resolved {
        val tier = Budget.normalizeTier(u?.get("tier")) ?: Budget.normalizeTier(declaredTier)
        val cu = u?.get("costUnknown")
        if (cu is String && cu.isNotEmpty()) return Resolved(tier, StepCost("unknown", reason = cu))
        val cost = u?.get("cost")
        if (u != null && cost != null) {
            if (Budget.isMoney(cost)) {
                cost as Map<*, *>
                if (currency != null && cost["currency"] != currency) return Resolved(tier, StepCost("unknown", reason = "cost reported in ${cost["currency"]}, budget is in $currency; there is no exchange rate"))
                return Resolved(tier, StepCost("priced", minor = Budget.safeInt(cost["amountMinor"]), source = "measured"))
            }
            if (cost is Number) {
                if (currency == null) return Resolved(tier, StepCost("unknown", reason = "a bare cost number has no currency"), true)
                return try {
                    Resolved(tier, StepCost("priced", minor = Budget.toMinor(cost, currency, "up"), source = "measured"), true)
                } catch (e: Budget.MoneyError) {
                    Resolved(tier, StepCost("unknown", reason = "unreadable cost: ${e.message}"), true)
                }
            }
            return Resolved(tier, StepCost("unknown", reason = "unreadable cost (expected { amountMinor, currency })"))
        }
        if (tier == "on-device") return Resolved(tier, StepCost("free", reason = "on-device"))
        if (category != "MODEL_INFERENCE" && tier != "cloud") return Resolved(tier, StepCost("free", reason = "${category?.ifEmpty { null } ?: "node"} reports no spend"))
        if (u == null) return Resolved(tier, StepCost("not-measured", reason = "money was not measured for this step"))
        if (u["measured"] == false || (u["measured"] == null && u["estimated"] == true)) return Resolved(tier, StepCost("unknown", reason = "usage is an estimate, not provider-reported"))
        if (book != null && currency != null && book.currency != currency) return Resolved(tier, StepCost("unknown", reason = "prices are in ${book.currency}, budget is in $currency; there is no exchange rate"))
        val keys = pricingKeys(u)
        val key = keys.firstOrNull { book?.isExplicit(it) == true } ?: keys.firstOrNull()
        val p = priceStep(true, long(u["tokensIn"]), long(u["tokensOut"]), key, book)
        return Resolved(if (p.state == "priced") tier ?: "cloud" else tier, p)
    }
}
