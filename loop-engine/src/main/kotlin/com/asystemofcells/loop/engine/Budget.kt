package com.asystemofcells.loop.engine

import java.math.BigDecimal
import java.math.BigInteger

/**
 * Money and budgets (owner decision D2; port of web/loop-engine/budget.js). Money is `{amountMinor, currency}` in
 * ISO 4217 minor units. There is no exchange rate anywhere: a charge in another currency is an unknown cost.
 * The definition's cap is `budgets.cost.amountMinor`, else the legacy `amount` (integer major units or a decimal
 * string, converted exactly; a legacy bare fraction is read through its shortest decimal form).
 *
 * Rounding (orchestrator ruling under D2, 2026-12-09): money is never under-counted. A run accumulates its spend exactly
 * in integer micro-minor units ([MICRO_PER_MINOR] per minor unit) and every total, cap check and report is the CEILING
 * of that exact sum in minor units; one attempt's own minor amount is the ceiling of that attempt alone.
 */
object Budget {

    /** ISO 4217 minor-unit exponents that differ from 2. */
    val ISO4217_EXPONENTS: Map<String, Int> = mapOf(
        "BIF" to 0, "CLP" to 0, "DJF" to 0, "GNF" to 0, "ISK" to 0, "JPY" to 0, "KMF" to 0, "KRW" to 0, "PYG" to 0, "RWF" to 0,
        "UGX" to 0, "UYI" to 0, "VND" to 0, "VUV" to 0, "XAF" to 0, "XOF" to 0, "XPF" to 0,
        "BHD" to 3, "IQD" to 3, "JOD" to 3, "KWD" to 3, "LYD" to 3, "OMR" to 3, "TND" to 3,
        "CLF" to 4, "UYW" to 4,
    )
    private val CURRENCY_RE = Regex("^[A-Z]{3}$")
    const val MAX_SAFE_INTEGER = 9007199254740991L

    class MoneyError(msg: String, val code: String = "LOOP-MONEY") : IllegalArgumentException(msg)

    data class Money(val amountMinor: Long, val currency: String) {
        fun toJson(): Map<String, Any?> = linkedMapOf("amountMinor" to amountMinor, "currency" to currency)
    }

    fun isCurrency(c: Any?): Boolean = c is String && CURRENCY_RE.matches(c)

    fun currencyExponent(currency: Any?): Int {
        if (!isCurrency(currency)) throw MoneyError("'${Js.toStringValue(currency ?: "null")}' is not an ISO 4217 currency code")
        return ISO4217_EXPONENTS[currency as String] ?: 2
    }

    /** A JS safe integer (an integral Number within ±(2^53-1)), as a Long, or null. */
    fun safeInt(x: Any?): Long? {
        if (x !is Number) return null
        val d = x.toDouble()
        if (d.isNaN() || d.isInfinite() || d != Math.floor(d) || Math.abs(d) > MAX_SAFE_INTEGER) return null
        return d.toLong()
    }

    fun money(amountMinor: Any?, currency: Any?): Money {
        val a = safeInt(amountMinor)
        if (a == null || a < 0) throw MoneyError("amountMinor must be a non-negative integer, got ${Js.toStringValue(amountMinor)}")
        currencyExponent(currency)
        return Money(a, currency as String)
    }

    fun isMoney(x: Any?): Boolean = x is Map<*, *> && safeInt(x["amountMinor"])?.let { it >= 0 } == true && isCurrency(x["currency"])

    private val DECIMAL_RE = Regex("^(\\d+)(?:\\.(\\d+))?$")

    /**
     * Major units to integer minor units. [rounding] applies only when the value has more decimals than the currency
     * allows: "exact" throws, "up" rounds a charge up, "down" rounds a cap down.
     */
    fun toMinor(amount: Any?, currency: Any?, rounding: String = "exact"): Long {
        val exp = currencyExponent(currency)
        val text: String = when (amount) {
            is Number -> {
                val d = amount.toDouble()
                if (d.isNaN() || d.isInfinite() || d < 0) throw MoneyError("money amount must be a finite non-negative number, got ${Js.toStringValue(amount)}")
                if (d == Math.floor(d)) BigDecimal(d).toBigInteger().toString() else BigDecimal(Js.numberToString(d)).toPlainString()
            }
            is String -> Conditions.jsTrim(amount)
            else -> throw MoneyError("money amount must be a number or a decimal string, got ${jsTypeOf(amount)}")
        }
        val m = DECIMAL_RE.find(text) ?: throw MoneyError("'${Js.toStringValue(amount)}' is not a decimal amount")
        val whole = m.groupValues[1]
        val frac = m.groupValues[2]
        val kept = frac.take(exp).padEnd(exp, '0')
        val dropped = frac.drop(exp)
        var minor = BigInteger(whole).multiply(BigInteger.TEN.pow(exp)).add(BigInteger(kept.ifEmpty { "0" }))
        if (dropped.any { it in '1'..'9' }) {
            if (rounding == "up") minor = minor.add(BigInteger.ONE)
            else if (rounding != "down") throw MoneyError("${Js.toStringValue(amount)} $currency has more than $exp decimal places")
        }
        if (minor > BigInteger.valueOf(MAX_SAFE_INTEGER)) throw MoneyError("${Js.toStringValue(amount)} $currency is too large")
        return minor.toLong()
    }

    private fun jsTypeOf(v: Any?): String = when (v) {
        null -> "object"; Js.Undefined -> "undefined"; is Boolean -> "boolean"; is Map<*, *>, is List<*> -> "object"; else -> "object"
    }

    /** Micro-minor units per minor unit: the exact unit a run accumulates money in (D2 rounding ruling). */
    const val MICRO_PER_MINOR = 1_000_000L

    /** The ceiling, in minor units, of an exact micro-minor amount. */
    fun microToMinor(micro: Long): Long = if (micro <= 0) 0 else Math.floorDiv(micro + MICRO_PER_MINOR - 1, MICRO_PER_MINOR)

    /** The exact micro-minor amount of a priced StepCost (its micro when consistent with its minor, else minor x 10^6). */
    fun costMicroOf(c: Pricing.StepCost?): Long {
        if (c == null || c.state != "priced") return 0
        val minor = c.minor ?: return 0
        if (minor < 0) return 0
        val micro = c.micro
        return if (micro != null && micro >= 0 && microToMinor(micro) == minor) micro else minor * MICRO_PER_MINOR
    }

    /** The exact micro-minor amount of a Money map ({amountMinor, currency, microMinor?}). */
    fun moneyMicroOf(m: Map<*, *>): Long {
        val minor = safeInt(m["amountMinor"]) ?: return 0
        if (minor < 0) return 0
        val micro = safeInt(m["microMinor"])
        return if (micro != null && micro >= 0 && microToMinor(micro) == minor) micro else minor * MICRO_PER_MINOR
    }

    /** Major units to integer micro-minor units: exact to six decimals beyond the currency's exponent, rounded UP beyond. */
    fun toMicroMinor(amount: Any?, currency: Any?): Long {
        val exp = currencyExponent(currency) + 6
        val text: String = when (amount) {
            is Number -> {
                val d = amount.toDouble()
                if (d.isNaN() || d.isInfinite() || d < 0) throw MoneyError("money amount must be a finite non-negative number, got ${Js.toStringValue(amount)}")
                if (d == Math.floor(d)) BigDecimal(d).toBigInteger().toString() else BigDecimal(Js.numberToString(d)).toPlainString()
            }
            is String -> Conditions.jsTrim(amount)
            else -> throw MoneyError("money amount must be a number or a decimal string, got ${jsTypeOf(amount)}")
        }
        val m = DECIMAL_RE.find(text) ?: throw MoneyError("'${Js.toStringValue(amount)}' is not a decimal amount")
        val frac = m.groupValues[2]
        var micro = BigInteger(m.groupValues[1]).multiply(BigInteger.TEN.pow(exp)).add(BigInteger(frac.take(exp).padEnd(exp, '0').ifEmpty { "0" }))
        if (frac.drop(exp).any { it in '1'..'9' }) micro = micro.add(BigInteger.ONE)
        if (micro > BigInteger.valueOf(MAX_SAFE_INTEGER)) throw MoneyError("${Js.toStringValue(amount)} $currency is too large")
        return micro.toLong()
    }

    /** Minor units to a major-unit number (display only). */
    fun toMajor(amountMinor: Long, currency: String): Double = amountMinor / Math.pow(10.0, currencyExponent(currency).toDouble())

    private fun costOf(def: Map<*, *>?): Map<*, *>? = ((def?.get("budgets") as? Map<*, *>)?.get("cost")) as? Map<*, *>

    /** The definition's money budget, or null when it declares none (or an unreadable one). When amountMinor and the
     *  legacy amount are both given and disagree, the STRICTER (smaller) cap wins (validation reports LOOP-BUDGET-003). */
    fun budgetCostOf(def: Map<*, *>?): Money? {
        val c = costOf(def) ?: return null
        val fromMinor = try { if (c["amountMinor"] != null) money(c["amountMinor"], c["currency"]) else null } catch (_: MoneyError) { return null }
        val fromAmount = try { if (c["amount"] != null) money(toMinor(c["amount"], c["currency"], "down"), c["currency"]) else null } catch (_: MoneyError) { if (fromMinor == null) return null else null }
        if (fromMinor != null && fromAmount != null) return if (fromAmount.amountMinor < fromMinor.amountMinor) fromAmount else fromMinor
        return fromMinor ?: fromAmount
    }

    /** amountMinor and the legacy amount both given, readable and different (budget.js moneyBudgetConflict), else null. */
    data class MoneyConflict(val amountMinor: Long, val amountAsMinor: Long, val currency: String) { val effective: Long get() = minOf(amountMinor, amountAsMinor) }
    fun moneyBudgetConflict(def: Map<*, *>?): MoneyConflict? {
        val c = costOf(def) ?: return null
        if (c["amountMinor"] == null || c["amount"] == null) return null
        return try {
            val a = money(c["amountMinor"], c["currency"]).amountMinor
            val b = toMinor(c["amount"], c["currency"], "down")
            if (a == b) null else MoneyConflict(a, b, c["currency"] as String)
        } catch (_: MoneyError) { null }
    }

    /** Why the definition's money budget cannot be read (null when it can, or when there is none). */
    fun moneyBudgetIssue(def: Map<*, *>?): String? {
        val c = costOf(def) ?: return null
        return try {
            when {
                c["amountMinor"] != null -> { money(c["amountMinor"], c["currency"]); null }
                c["amount"] != null -> { toMinor(c["amount"], c["currency"], "down"); null }
                else -> null
            }
        } catch (e: MoneyError) { e.message }
    }

    val BUDGET_DIMENSIONS = listOf("steps", "wall", "tokens", "cost", "toolCalls", "rounds")
    const val UNKNOWN_COST_STOP_REASON = "cost unknown - cannot enforce the money budget"
    /** The stop detail when a token cap cannot be enforced because a usage report was rejected (budget.js). */
    const val UNKNOWN_TOKENS_STOP_REASON = "token count unknown - cannot enforce the token budget"
    /** The stop detail when a tool-call cap cannot be enforced because a tool-call count was rejected (budget.js). */
    const val UNKNOWN_TOOL_CALLS_STOP_REASON = "tool-call count unknown - cannot enforce the tool-call budget"
    /** The code of a rejected usage report (proposed v1.1 LOOP-USAGE-001; budget.js USAGE_INVALID_CODE). */
    const val USAGE_INVALID_CODE = "LOOP-USAGE-INVALID"

    /** Why a reported token count is unusable, or null when it is absent or a non-negative safe integer (budget.js
     *  tokenCountIssue): a fractional, negative, string, boolean or non-finite count is rejected, never truncated or dropped. */
    fun tokenCountIssue(v: Any?): String? {
        if (v == null) return null
        if (v is Number) {
            val d = v.toDouble()
            if (d.isNaN() || d.isInfinite()) return "not finite"
            if (d < 0) return "negative"
            if (d != Math.floor(d) || d > MAX_SAFE_INTEGER.toDouble()) return "not a whole number"
            return null
        }
        return "a ${when (v) { is String -> "string"; is Boolean -> "boolean"; else -> "object" }}, not a number"
    }
    val STOP_REASON_ALIASES: Map<String, String> = mapOf(
        "budget:steps" to "steps", "budget:wall" to "wall", "budget:tokens" to "tokens", "budget:cost" to "cost",
        "budget:toolCalls" to "toolCalls", "budget:rounds" to "rounds", "budget:spend" to "cost", UNKNOWN_COST_STOP_REASON to "cost",
    )

    /** The structured budget stop for a stop-reason string, or null. */
    fun parseStopReason(reason: Any?): Map<String, Any?>? {
        val s = if (Js.isNullish(reason)) "" else Js.toStringValue(reason)
        val dim = STOP_REASON_ALIASES[s] ?: return null
        return LinkedHashMap<String, Any?>().apply {
            put("kind", "budget"); put("dimension", dim)
            if (s == UNKNOWN_COST_STOP_REASON) put("costUnknown", true)
        }
    }

    fun stopReasonFor(dimension: String) = "budget:$dimension"

    /** Effective limits; null = no limit. */
    data class Limits(
        val steps: Long?, val wallMs: Long?, val tokens: Long?, val cost: Long?, val currency: String?, val toolCalls: Long?, val rounds: Long?,
    ) {
        val costMajor: Double? get() = if (cost != null && currency != null) toMajor(cost, currency) else null
        fun toJson(): Map<String, Any?> = linkedMapOf(
            "steps" to steps, "wallMs" to wallMs, "tokens" to tokens, "cost" to cost, "currency" to currency,
            "toolCalls" to toolCalls, "rounds" to rounds, "costMajor" to costMajor,
        )
    }

    private fun minOf2(a: Long?, c: Long?): Long? = if (a == null) c else if (c == null) a else minOf(a, c)
    private fun finite(x: Any?): Long? = (x as? Number)?.toDouble()?.takeIf { !it.isNaN() && !it.isInfinite() }?.toLong()
    private fun num(x: Any?): Long? = if (x is Number) x.toDouble().toLong() else null

    /** Limits from the definition's budgets tightened by an optional per-run override (budget.js effectiveLimits). */
    /** Override keys that must be whole numbers (budget.js OVERRIDE_INT_KEYS). */
    val OVERRIDE_INT_KEYS: List<String> = listOf("maxSteps", "maxWallMs", "maxTokensTotal", "maxToolCalls", "maxCostMinor", "maxSpendMinor", "maxRounds")

    fun effectiveLimits(def: Map<*, *>?, override: Map<*, *>?): Limits {
        // A per-run override is a whole number: a fractional or non-number value throws MoneyError LOOP-BUDGET-OVERRIDE on every
        // surface (it used to be truncated here and kept as given in JS); w2fix-b, verify:parity minor 3.
        if (override != null) for (k in OVERRIDE_INT_KEYS) {
            val v = override[k] ?: continue
            if (safeInt(v) == null) throw MoneyError("budget override $k must be a whole number, got ${Js.stringify(v)}", "LOOP-BUDGET-OVERRIDE")
        }
        val b = def?.get("budgets") as? Map<*, *> ?: emptyMap<String, Any?>()
        val declared = budgetCostOf(def)
        val currency = declared?.currency ?: (override?.get("currency")?.takeIf { isCurrency(it) } as String?)
        var overrideCost: Any? = override?.get("maxCostMinor") ?: override?.get("maxSpendMinor")
        val legacy = override?.get("maxCost")
        if (overrideCost == null && legacy is Number && legacy.toDouble() >= 0) {
            overrideCost = if (currency != null) toMinor(legacy, currency, "down") else null
        }
        val cost = minOf2(declared?.amountMinor, safeInt(overrideCost)?.takeIf { it >= 0 })
        val wall = (b["wallClockSeconds"] as? Number)?.toDouble()?.takeIf { it > 0 }?.let { (it * 1000).toLong() }
        val rounds = safeInt(b["rounds"])?.takeIf { it >= 1 }
        val oRounds = safeInt(override?.get("maxRounds"))?.takeIf { it >= 1 }
        return Limits(
            steps = minOf2(finite(b["steps"]), num(override?.get("maxSteps"))),
            wallMs = minOf2(wall, num(override?.get("maxWallMs"))),
            tokens = minOf2(finite(b["tokens"]), num(override?.get("maxTokensTotal"))),
            cost = cost, currency = currency,
            toolCalls = minOf2(finite(b["toolCalls"]), num(override?.get("maxToolCalls"))),
            rounds = minOf2(rounds, oRounds),
        )
    }

    fun normalizeTier(t: Any?): String? = when (t) {
        "cloud", "on-device" -> t as String
        "ON_DEVICE", "onDevice", "local" -> "on-device"
        "CLOUD" -> "cloud"
        else -> null
    }
}
