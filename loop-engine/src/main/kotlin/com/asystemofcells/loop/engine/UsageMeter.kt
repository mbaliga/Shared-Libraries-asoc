package com.asystemofcells.loop.engine

/**
 * Run-level usage and budget accounting (port of budget.js UsageMeter). One instance per run; the runner charges
 * every attempt through [charge] and asks [exhausted] before dispatch ('pre'), after each step receipt ('post') and
 * between retries ('pre'). A [pool] is a shared budget above this run (experiments): charged with every attempt and
 * consulted on every check; a pool that throws is exhausted (fail closed).
 */
class UsageMeter(
    val limits: Budget.Limits,
    private val pool: BudgetPool? = null,
    private val now: () -> Long = System::currentTimeMillis,
    private val runStart: Long = now(),
    private val stepCount: () -> Long = { 0L },
) {
    /** A shared budget above one run. Every member is optional in JS; here each has a do-nothing default. */
    interface BudgetPool {
        fun reserve(estimate: Map<String, Any?>): Any? = null
        fun charge(usage: Map<String, Any?>) {}
        fun remaining(): Map<String, Any?>? = null
        val hasReserve: Boolean get() = false
        val hasRemaining: Boolean get() = false
    }

    /** One attempt's charge as the runner resolved it. */
    data class Charge(
        val nodeId: String, var attemptNumber: Int?, val category: String?, val tokensIn: Long?, val tokensOut: Long?, val toolCalls: Long,
        val tier: String?, val provider: Any?, val model: Any?, val hosts: List<String>, val cost: Pricing.StepCost, var outcome: String?,
        var stepIndex: Int? = null, val late: Boolean = false, val branch: String? = null, val usageInvalid: String? = null,
        val toolCallsInvalid: String? = null,
    ) {
        fun toJson(): Map<String, Any?> = LinkedHashMap<String, Any?>().apply {
            put("nodeId", nodeId); put("attemptNumber", attemptNumber); put("category", category); put("tokensIn", tokensIn); put("tokensOut", tokensOut)
            put("toolCalls", toolCalls); put("tier", tier); put("provider", provider); put("model", model); put("hosts", hosts); put("cost", cost.toJson())
            put("outcome", outcome); put("stepIndex", stepIndex); if (late) put("late", true); if (branch != null) put("branch", branch)
            if (usageInvalid != null) put("usageInvalid", usageInvalid)
            if (toolCallsInvalid != null) put("toolCallsInvalid", toolCallsInvalid)
        }
    }

    data class Exhausted(val dimension: String, val detail: String? = null, val costUnknown: Boolean = false, val pool: Boolean = false, val branch: String? = null, val tokensUnknown: Boolean = false, val toolCallsUnknown: Boolean = false)

    var tokensIn = 0L; var tokensOut = 0L; var tokensCounted = false
    /** Set by a rejected usage report (LOOP-USAGE-INVALID): the token count is unknown, so a token cap cannot be enforced. */
    var unknownTokens: String? = null
    /** Set by a rejected tool-call count (LOOP-USAGE-INVALID): a toolCalls cap cannot be enforced. */
    var unknownToolCalls: String? = null
    /** Known spend, exact, in micro-minor units; [costMinor] is its ceiling (D2 rounding ruling). */
    var costMicro = 0L; var unknownCost: String? = null; var unknownCostCount = 0
    val costMinor: Long get() = Budget.microToMinor(costMicro)
    var toolCalls = 0L; var rounds = 1L; var attempts = 0L
    val poolErrors = ArrayList<String>()
    private val tierSplit = linkedMapOf("cloud" to blank(), "on-device" to blank(), "unknown" to blank())
    private val tierMicro = linkedMapOf("cloud" to 0L, "on-device" to 0L, "unknown" to 0L)
    private fun blank() = linkedMapOf<String, Long>("attempts" to 0, "tokensIn" to 0, "tokensOut" to 0, "costMinor" to 0, "unknownCostAttempts" to 0)

    val tokens: Long get() = tokensIn + tokensOut
    fun elapsed(): Long = now() - runStart

    fun charge(c: Charge) {
        // a report whose only rejected field is toolCalls leaves the token count known (usageInvalid is then toolCallsInvalid)
        if (c.usageInvalid != null && c.usageInvalid != c.toolCallsInvalid && unknownTokens == null) unknownTokens = c.usageInvalid
        if (c.toolCallsInvalid != null && unknownToolCalls == null) unknownToolCalls = c.toolCallsInvalid
        if (c.tokensIn != null) { tokensIn += c.tokensIn; tokensCounted = true }
        if (c.tokensOut != null) { tokensOut += c.tokensOut; tokensCounted = true }
        toolCalls += c.toolCalls
        val st = c.cost.state
        if (st == "priced") {
            costMicro += Budget.costMicroOf(c.cost)
            // beyond 2^53 micro-minor units the JS surface can no longer count exactly: fail closed on both surfaces
            if (costMicro > Budget.MAX_SAFE_INTEGER) { unknownCostCount++; if (unknownCost == null) unknownCost = "spend too large to count exactly" }
        } else if (st == "unknown" || st == "not-measured") { unknownCostCount++; if (unknownCost == null) unknownCost = c.cost.reason ?: "cost unknown" }
        val tk = if (c.tier == "cloud" || c.tier == "on-device") c.tier else "unknown"
        val t = tierSplit[tk]!!
        t["attempts"] = t["attempts"]!! + 1; t["tokensIn"] = t["tokensIn"]!! + (c.tokensIn ?: 0); t["tokensOut"] = t["tokensOut"]!! + (c.tokensOut ?: 0)
        if (st == "priced") { tierMicro[tk] = tierMicro[tk]!! + Budget.costMicroOf(c.cost); t["costMinor"] = Budget.microToMinor(tierMicro[tk]!!) }
        if (st == "unknown" || st == "not-measured") t["unknownCostAttempts"] = t["unknownCostAttempts"]!! + 1
        if (pool != null) {
            try {
                pool.charge(linkedMapOf("tokensIn" to (c.tokensIn ?: 0L), "tokensOut" to (c.tokensOut ?: 0L), "toolCalls" to c.toolCalls, "tier" to c.tier, "cost" to c.cost.toJson(), "currency" to limits.currency))
            } catch (e: Exception) { poolErrors.add(e.message ?: e.toString()) }
        }
    }

    private fun poolRemaining(): Map<String, Any?>? {
        if (pool == null || !pool.hasRemaining) return null
        return try { pool.remaining() } catch (e: Exception) {
            poolErrors.add(e.message ?: e.toString()); mapOf("tokens" to 0L, "costMinor" to 0L, "toolCalls" to 0L, "steps" to 0L, "failed" to true)
        }
    }

    private fun minN(a: Long?, b: Long?): Long? = if (a == null) b else if (b == null) a else minOf(a, b)
    private fun num(x: Any?): Long? = (x as? Number)?.toLong()

    /** What is left in each dimension (null = no limit), the pool included: ctx.remaining. */
    fun remaining(): MutableMap<String, Any?> {
        val p = poolRemaining() ?: emptyMap()
        fun left(lim: Long?, used: Long) = if (lim == null) null else maxOf(0L, lim - used)
        val out = linkedMapOf<String, Any?>(
            "steps" to minN(left(limits.steps, stepCount()), num(p["steps"])),
            "wallMs" to (if (limits.wallMs == null) null else maxOf(0L, limits.wallMs - elapsed())),
            "tokens" to minN(left(limits.tokens, tokens), num(p["tokens"])),
            "costMinor" to minN(left(limits.cost, costMinor), num(p["costMinor"])),
            "toolCalls" to minN(left(limits.toolCalls, toolCalls), num(p["toolCalls"])),
            "rounds" to (if (limits.rounds == null) null else maxOf(0L, limits.rounds - rounds)),
            "currency" to limits.currency, "costKnown" to (unknownCost == null),
        )
        out["cost"] = if (out["costMinor"] != null && limits.currency != null) linkedMapOf("amountMinor" to out["costMinor"], "currency" to limits.currency) else null
        return out
    }

    /** The exhausted dimension, or null (budget.js UsageMeter.exhausted). */
    fun exhausted(phase: String, blockTokens: Boolean = false, blockCost: Boolean = false, blockToolCalls: Boolean = false): Exhausted? {
        val pre = phase == "pre"
        fun over(lim: Long?, used: Long, blocking: Boolean) = if (lim == null) false else if (pre) (if (lim == 0L) used > 0 || blocking else used >= lim) else used > lim
        if (pre && limits.steps != null && stepCount() >= limits.steps) return Exhausted("steps")
        if (limits.wallMs != null && elapsed() >= limits.wallMs) return Exhausted("wall")
        if (over(limits.tokens, tokens, blockTokens)) return Exhausted("tokens")
        if (limits.tokens != null && unknownTokens != null) return Exhausted("tokens", "${Budget.UNKNOWN_TOKENS_STOP_REASON} ($unknownTokens)", tokensUnknown = true)
        if (limits.cost != null) {
            if (over(limits.cost, costMinor, blockCost)) return Exhausted("cost")
            if (unknownCost != null) return Exhausted("cost", "${Budget.UNKNOWN_COST_STOP_REASON} ($unknownCost)", costUnknown = true)
        }
        if (over(limits.toolCalls, toolCalls, blockToolCalls)) return Exhausted("toolCalls")
        if (limits.toolCalls != null && unknownToolCalls != null) return Exhausted("toolCalls", "${Budget.UNKNOWN_TOOL_CALLS_STOP_REASON} ($unknownToolCalls)", toolCallsUnknown = true)
        val p = poolRemaining()
        if (p != null) {
            fun pover(left: Long?) = left != null && (if (pre) left <= 0 else left < 0)
            for ((k, dim) in listOf("steps" to "steps", "tokens" to "tokens", "costMinor" to "cost", "toolCalls" to "toolCalls")) {
                if (k == "steps" && !pre) continue
                if (pover(num(p[k]))) return Exhausted(dim, if (p["failed"] == true) "the shared budget pool failed" else "the shared budget pool is exhausted", pool = true)
            }
        }
        return null
    }

    /** Before a dispatch: the pool may refuse the reservation. */
    fun reserve(estimate: Map<String, Any?>): Exhausted? {
        if (pool == null || !pool.hasReserve) return null
        val r = try { pool.reserve(estimate) } catch (e: Exception) {
            poolErrors.add(e.message ?: e.toString()); return Exhausted("cost", "the shared budget pool failed: ${e.message}", pool = true)
        }
        if (r == false) return Exhausted("cost", "the shared budget pool refused the reservation", pool = true)
        if (r is Map<*, *> && r["ok"] == false) return Exhausted((r["dimension"] as? String)?.takeIf { it in Budget.BUDGET_DIMENSIONS } ?: "cost", r["reason"] as String? ?: "the shared budget pool refused the reservation", pool = true)
        return null
    }

    /** How far the run went past a limit (steps, tokens, cost, toolCalls); empty when within every one (budget.js overshoot). */
    fun overshoot(): List<Map<String, Any?>> {
        val out = ArrayList<Map<String, Any?>>()
        for ((dim, lim, used) in listOf(Triple("steps", limits.steps, stepCount()), Triple("tokens", limits.tokens, tokens), Triple("cost", limits.cost, costMinor), Triple("toolCalls", limits.toolCalls, toolCalls))) {
            if (lim != null && used > lim) out.add(linkedMapOf("dimension" to dim, "limit" to lim, "used" to used, "by" to used - lim))
        }
        return out
    }

    fun summary(): Map<String, Any?> {
        val cur = limits.currency
        val known = linkedMapOf<String, Any?>("amountMinor" to costMinor, "currency" to cur)
        return linkedMapOf(
            "tokensIn" to (if (tokensCounted) tokensIn else null), "tokensOut" to (if (tokensCounted) tokensOut else null),
            "cost" to (if (unknownCost == null) known else linkedMapOf("unknown" to true, "reason" to unknownCost, "atLeast" to known)),
            "costMicroMinor" to costMicro,
            "toolCalls" to toolCalls, "steps" to stepCount(), "attempts" to attempts, "rounds" to rounds,
            "tierSplit" to tierSplit.mapValues { LinkedHashMap(it.value) }, "overshoot" to overshoot(),
        ).apply { if (unknownTokens != null) put("tokensUnknown", unknownTokens); if (unknownToolCalls != null) put("toolCallsUnknown", unknownToolCalls) }
    }
}
