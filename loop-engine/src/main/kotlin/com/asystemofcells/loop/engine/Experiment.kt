package com.asystemofcells.loop.engine

import com.asystemofcells.loop.canon.Canonical
import com.asystemofcells.loop.canon.Digest
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.launch
import kotlinx.coroutines.joinAll
import java.time.Instant
import java.time.ZoneOffset
import java.time.format.DateTimeFormatter

/**
 * Experiments (WP-15; owner decision D8): a port of web/loop-engine/experiment.js. N arms run for a number of trials
 * under ONE hard cap shared across every arm, enforced by a [SharedBudgetPool] handed to every run as its budget pool;
 * pre-flight refuses what the cap cannot guarantee; the record (contracts/loops/loop-experiment.schema.json, proposed
 * for Fonebrew ratification) keeps every run's real terminal state, per-arm statistics with 95% intervals, the ranking
 * and the comparison. The header of experiment.js documents every rule; the values are the same here.
 * No network, no keys, no telemetry: executors, pricing and storage are injected.
 */
object Experiment {

    const val EXPERIMENT_FORMAT = "loop-experiment/1"
    const val EXPERIMENT_SCHEMA_VERSION = "1.0.0"
    private val PREFLIGHT_REQUIRE = listOf("any-run", "one-trial-per-arm", "all-trials")
    private val STOP_RULES = setOf("exhaust", "early-winner")
    private val POOL_DIMS = listOf("cost", "tokens", "toolCalls")
    private val CATEGORY = mapOf("cost" to "BUDGET_COST_EXHAUSTED", "tokens" to "BUDGET_TOKENS_EXHAUSTED", "toolCalls" to "BUDGET_TOOL_CALLS_EXHAUSTED", "wall" to "BUDGET_WALL_CLOCK_EXHAUSTED", "steps" to "BUDGET_STEPS_EXHAUSTED")
    private val DIMS = listOf("costMinor", "tokens", "toolCalls")
    private val DIM_NAMES = listOf("costMinor" to "cost", "tokens" to "tokens", "toolCalls" to "toolCalls")
    private const val MAX_SAFE = 9007199254740991.0
    private val ISO_MS: DateTimeFormatter = DateTimeFormatter.ofPattern("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'").withZone(ZoneOffset.UTC)
    private fun iso(ms: Long) = ISO_MS.format(Instant.ofEpochMilli(ms))

    private fun m(o: Any?, k: String): Any? = Js.member(o, k).let { if (it === Js.Undefined) null else it }
    private fun isSafeInt(x: Any?) = x is Number && x.toDouble().let { it.isFinite() && it == Math.floor(it) && Math.abs(it) <= MAX_SAFE }
    fun nonNegInt(x: Any?): Long? = if (isSafeInt(x) && (x as Number).toDouble() >= 0) x.toLong() else null
    private fun ns(v: Any?): String = if (v == null) "null" else Js.toStringValue(v)
    private fun fmtNum(d: Double?): String = if (d == null) "null" else Js.numberToString(d)

    // ───────── seeded schedule

    /** mulberry32: a 32-bit seeded PRNG (the same algorithm on every surface). */
    fun mulberry32(seed: Long): () -> Double {
        var a = (seed and 0xffffffffL).toInt()
        return {
            a += 0x6d2b79f5
            var t = (a xor (a ushr 15)) * (1 or a)
            t = (t + ((t xor (t ushr 7)) * (61 or t))) xor t
            ((t xor (t ushr 14)).toLong() and 0xffffffffL).toDouble() / 4294967296.0
        }
    }

    /** For trial round r = 1..trials, the arm ids (sorted by UTF-16 code units) shuffled by Fisher-Yates with mulberry32(seed + r - 1). */
    fun schedule(armIds: List<String>, trials: Int, seed: Long = 0): List<MutableMap<String, Any?>> {
        val sorted = armIds.sorted()
        val out = ArrayList<MutableMap<String, Any?>>()
        for (r in 1..trials) {
            val rand = mulberry32(seed + r - 1)
            val order = sorted.toMutableList()
            for (i in order.size - 1 downTo 1) { val j = Math.floor(rand() * (i + 1)).toInt(); val x = order[i]; order[i] = order[j]; order[j] = x }
            for (armId in order) out.add(linkedMapOf("armId" to armId, "trial" to r.toLong()))
        }
        return out
    }

    // ───────── statistics

    private val T95 = doubleArrayOf(12.706, 4.303, 3.182, 2.776, 2.571, 2.447, 2.365, 2.306, 2.262, 2.228, 2.201, 2.179, 2.160, 2.145, 2.131, 2.120, 2.110, 2.101, 2.093, 2.086, 2.080, 2.074, 2.069, 2.064, 2.060, 2.056, 2.052, 2.048, 2.045, 2.042)
    private const val Z95 = 1.96
    private fun round6(x: Double?): Double? = x?.let { Math.floor(it * 1e6 + 0.5) / 1e6 }

    class Interval(val value: Double?, val low: Double?, val high: Double?, val n: Int) {
        fun toJson(): Map<String, Any?> = linkedMapOf("value" to value, "low" to low, "high" to high, "n" to n.toLong())
    }

    fun wilsonInterval(k: Double, n: Double): Interval {
        if (n == 0.0 || n.isNaN()) return Interval(null, null, null, 0)
        val p = k / n; val z2 = Z95 * Z95
        val centre = (p + z2 / (2 * n)) / (1 + z2 / n)
        val half = (Z95 * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n))) / (1 + z2 / n)
        return Interval(round6(p), round6(maxOf(0.0, centre - half)), round6(minOf(1.0, centre + half)), n.toInt())
    }

    fun meanInterval(xs: List<*>): Interval {
        val v = xs.mapNotNull { (it as? Number)?.toDouble()?.takeIf { d -> d.isFinite() } }
        val n = v.size
        if (n == 0) return Interval(null, null, null, 0)
        val mean = v.sum() / n
        if (n < 2) return Interval(round6(mean), null, null, n)
        val sd = Math.sqrt(v.sumOf { (it - mean) * (it - mean) } / (n - 1))
        val half = (if (n - 1 <= 30) T95[n - 2] else Z95) * sd / Math.sqrt(n.toDouble())
        return Interval(round6(mean), round6(mean - half), round6(mean + half), n)
    }

    /** Nearest-rank percentile (p in 0..100), or null when empty. */
    fun percentile(xs: List<*>, p: Double): Double? {
        val v = xs.mapNotNull { (it as? Number)?.toDouble()?.takeIf { d -> d.isFinite() } }.sorted()
        if (v.isEmpty()) return null
        return v[maxOf(0, Math.ceil((p / 100) * v.size).toInt() - 1)]
    }

    // ───────── the shared pool

    private fun blank() = linkedMapOf("costMinor" to 0L, "tokens" to 0L, "toolCalls" to 0L)

    private class Lease(val armId: String?, val runKey: String?, val est: Map<String, Long>)

    /** One hard cap shared by every run of an experiment, with an optional per-arm cap inside it. */
    class SharedBudgetPool(cap: Map<*, *>, perArm: Map<*, *>? = null, currency: String? = null) {
        val cap: Map<String, Long?> = linkedMapOf("costMinor" to (m(cap["cost"], "amountMinor") as? Number)?.toLong(), "tokens" to nonNegInt(cap["tokens"]), "toolCalls" to nonNegInt(cap["toolCalls"]))
        val perArm: Map<String, Long?>? = perArm?.let { linkedMapOf("costMinor" to (m(it["cost"], "amountMinor") as? Number)?.toLong(), "tokens" to nonNegInt(it["tokens"]), "toolCalls" to nonNegInt(it["toolCalls"])) }
        var currency: String? = (m(cap["cost"], "currency") as? String) ?: currency
        val spent = blank()
        var unknownCount = 0
        var firstUnknown: String? = null
        var spentMicro = 0L
        private val armSpentMicro = LinkedHashMap<String?, Long>()
        private val armSpent = LinkedHashMap<String?, MutableMap<String, Long>>()
        private val leases = ArrayList<Lease>()
        var overrun: Map<String, Any?>? = null
        var lateCharges = 0
        var refusals = 0
        val costKnown get() = unknownCount == 0

        private fun reservedBy(pred: (Lease) -> Boolean): Map<String, Long> {
            val r = blank()
            for (l in leases) if (pred(l)) for (d in DIMS) r[d] = r[d]!! + (l.est[d] ?: 0L)
            return r
        }

        fun remainingFor(armId: String? = null, runKey: String? = null): MutableMap<String, Long?> {
            val all = reservedBy { true }
            val own = if (runKey == null) blank() else reservedBy { it.runKey == runKey }
            val armRes = if (armId == null) blank() else reservedBy { it.armId == armId }
            val asp = armSpent[armId] ?: blank()
            val out = LinkedHashMap<String, Long?>()
            for (d in DIMS) {
                var left: Long? = cap[d]?.let { it - spent[d]!! - all[d]!! + own[d]!! }
                if (perArm != null && perArm[d] != null && armId != null) {
                    val a = perArm[d]!! - asp[d]!! - armRes[d]!! + own[d]!!
                    left = if (left == null) a else minOf(left, a)
                }
                out[d] = left
            }
            if (cap["costMinor"] != null && unknownCount > 0) out["costMinor"] = 0L
            return out
        }

        fun admits(armId: String?, est: Map<String, Long?>, runKey: String? = null): Pair<String, String>? {
            val left = remainingFor(armId, runKey)
            for ((d, dim) in DIM_NAMES) {
                val l = left[d] ?: continue
                val e = est[d] ?: return dim to "no $dim estimate: the shared cap cannot be guaranteed"
                if (dim == "cost" && unknownCount > 0) return "cost" to "cost unknown ($firstUnknown): the shared money cap can no longer be guaranteed"
                if (e > l) return dim to "the shared cap cannot cover it ($dim estimate $e, left ${maxOf(0L, l)})"
            }
            return null
        }

        private fun unknown(reason: String) { unknownCount++; if (firstUnknown == null) firstUnknown = reason }

        fun charge(armId: String?, runKey: String?, u: Map<*, *>) {
            val i = leases.indexOfFirst { it.runKey == runKey }
            if (i >= 0) leases.removeAt(i) else lateCharges++
            val tokens = ((u["tokensIn"] as? Number)?.toLong() ?: 0L) + ((u["tokensOut"] as? Number)?.toLong() ?: 0L)
            var costMicro = 0L
            val c = u["cost"] as? Map<*, *>
            val st = c?.get("state")
            val cur = u["currency"] as? String
            if (st == "priced") {
                if (currency == null && !cur.isNullOrEmpty()) currency = cur
                if (!cur.isNullOrEmpty() && cur == currency) costMicro = Budget.costMicroOf(Pricing.StepCost("priced", (c["minor"] as? Number)?.toLong(), c["source"] as? String, c["reason"] as? String, (c["micro"] as? Number)?.toLong()))
                else unknown("a cost in ${cur ?: "no currency"} against a cap in $currency")
            } else if (st == "unknown" || st == "not-measured") unknown((c["reason"] as? String)?.ifEmpty { null } ?: "cost unknown")
            val asp = armSpent[armId] ?: blank()
            val tc = (u["toolCalls"] as? Number)?.toLong() ?: 0L
            spent["tokens"] = spent["tokens"]!! + tokens; asp["tokens"] = asp["tokens"]!! + tokens
            spent["toolCalls"] = spent["toolCalls"]!! + tc; asp["toolCalls"] = asp["toolCalls"]!! + tc
            spentMicro += costMicro; spent["costMinor"] = Budget.microToMinor(spentMicro)
            val am = (armSpentMicro[armId] ?: 0L) + costMicro; armSpentMicro[armId] = am; asp["costMinor"] = Budget.microToMinor(am)
            armSpent[armId] = asp
            for ((d, dim) in DIM_NAMES) { val cp = cap[d]; if (cp != null && spent[d]!! > cp) overrun = linkedMapOf("dimension" to dim, "by" to spent[d]!! - cp) }
        }

        /** The budget-pool hook for one run. */
        fun view(armId: String?, runKey: String?, estimateFor: (Map<String, Any?>) -> Map<String, Long?>): View = View(armId, runKey, estimateFor)

        inner class View(private val armId: String?, private val runKey: String?, private val estimateFor: (Map<String, Any?>) -> Map<String, Long?>) : UsageMeter.BudgetPool {
            override val hasReserve get() = true
            override val hasRemaining get() = true
            override fun reserve(estimate: Map<String, Any?>): Any? {
                val est = try { estimateFor(estimate) } catch (e: Exception) { refusals++; return linkedMapOf("ok" to false, "dimension" to "cost", "reason" to "estimate failed: ${e.message}") }
                val no = admits(armId, est, runKey)
                if (no != null) { refusals++; return linkedMapOf("ok" to false, "dimension" to no.first, "reason" to no.second) }
                leases.add(Lease(armId, runKey, linkedMapOf("costMinor" to (est["costMinor"] ?: 0L), "tokens" to (est["tokens"] ?: 0L), "toolCalls" to (est["toolCalls"] ?: 0L))))
                return true
            }
            override fun charge(usage: Map<String, Any?>) = this@SharedBudgetPool.charge(armId, runKey, usage)
            override fun remaining(): Map<String, Any?> = remainingFor(armId, runKey)
            fun close() { leases.removeAll { it.runKey == runKey } }
        }
    }

    // ───────── estimates

    /** Per-step spend estimate of a node in an arm: costMinor, tokens, toolCalls (null where it cannot be estimated). */
    fun stepEstimate(node: Map<*, *>?, estimates: List<Any?>, tierOf: ((Map<*, *>) -> String?)?, pricingBook: Pricing.PricingBook?, currency: String?): Map<String, Long?> {
        if (node == null || Js.truthy(m(node["config"], "passthrough"))) return linkedMapOf("costMinor" to 0L, "tokens" to 0L, "toolCalls" to 0L)
        val tier = try { Budget.normalizeTier(tierOf?.invoke(node)) } catch (_: Exception) { null }
        val toolCalls = if (node["category"] == "TYPED_TOOL") 1L else 0L
        val spends = node["category"] == "MODEL_INFERENCE" || node["category"] == "BOUNDED_SUBLOOP" || tier == "cloud"
        if (!spends) return linkedMapOf("costMinor" to 0L, "tokens" to 0L, "toolCalls" to toolCalls)
        val e = pickEstimate(node["nodeId"], estimates)
        val tokens: Long? = if (e != null) nonNegInt(e["tokens"]) ?: (if (e["tokensIn"] != null || e["tokensOut"] != null) (nonNegInt(e["tokensIn"]) ?: 0L) + (nonNegInt(e["tokensOut"]) ?: 0L) else null) else null
        if (tier == "on-device") return linkedMapOf("costMinor" to 0L, "tokens" to tokens, "toolCalls" to toolCalls)
        if (e != null && nonNegInt(e["costMinor"]) != null) return linkedMapOf("costMinor" to nonNegInt(e["costMinor"]), "tokens" to tokens, "toolCalls" to toolCalls)
        val key = (e?.get("model") ?: m(node["config"], "model")) as? String
        if (e != null && tokens != null && key != null && pricingBook != null && pricingBook.isExplicit(key) && (currency == null || pricingBook.currency == currency)) {
            val p = pricingBook.priceFor(key)
            val tin = nonNegInt(e["tokensIn"]); val tout = nonNegInt(e["tokensOut"])
            val costMinor = if (tin != null || tout != null) Pricing.moneyMinor(tin ?: 0L, tout ?: 0L, p)
                else Pricing.moneyMinor(tokens, 0L, Pricing.ModelPricing(maxOf(p.centsPer1kInput, p.centsPer1kOutput), 0.0))
            return linkedMapOf("costMinor" to costMinor, "tokens" to tokens, "toolCalls" to toolCalls)
        }
        return linkedMapOf("costMinor" to null, "tokens" to tokens, "toolCalls" to toolCalls)
    }

    private fun pickEstimate(nodeId: Any?, layers: List<Any?>): Map<*, *>? {
        for (l in layers) { val nodes = m(l, "nodes"); if (nodes is Map<*, *> && nodeId is String && nodes.containsKey(nodeId)) return nodes[nodeId] as? Map<*, *> }
        for (l in layers) { val d = m(l, "default"); if (Js.truthy(d)) return d as? Map<*, *> }
        return null
    }

    private fun nodesOf(def: Map<*, *>) = (def["nodes"] as? List<*>).orEmpty().filterIsInstance<Map<*, *>>()
    private fun edgesOf(def: Map<*, *>) = (def["edges"] as? List<*>).orEmpty().filterIsInstance<Map<*, *>>()

    private fun reachable(def: Map<*, *>): LinkedHashMap<Any?, Map<*, *>> {
        val out = LinkedHashMap<Any?, Map<*, *>>()
        val byId = nodesOf(def).associateBy { it["nodeId"] }
        val stack = ArrayDeque<Any?>(listOf(def["startNodeId"]))
        while (stack.isNotEmpty()) {
            val id = stack.removeLast()
            if (out.containsKey(id) || !byId.containsKey(id)) continue
            out[id] = byId[id]!!
            for (e in edgesOf(def)) if (e["fromNodeId"] == id) stack.addLast(e["toNodeId"])
        }
        return out
    }

    private class Dist(val w: Long, val unknown: Boolean)

    private fun cheapestPath(def: Map<*, *>, weightOf: (Any?) -> Long?): Long? {
        val nodes = reachable(def)
        val terminals = (def["terminalNodeIds"] as? List<*>).orEmpty().toSet()
        val start = def["startNodeId"]
        val dist = LinkedHashMap<Any?, Dist>().apply { put(start, Dist(weightOf(start) ?: 0L, weightOf(start) == null)) }
        val done = HashSet<Any?>()
        while (true) {
            var best: Any? = null; var found = false
            for ((id, d) in dist) if (id !in done && (!found || d.w < dist[best]!!.w)) { best = id; found = true }
            if (!found) return null
            val d = dist[best]!!
            if (best in terminals) return if (d.unknown) null else d.w
            done.add(best)
            for (e in edgesOf(def)) {
                if (e["fromNodeId"] != best || !nodes.containsKey(e["toNodeId"]) || e["toNodeId"] in done) continue
                val w = weightOf(e["toNodeId"])
                val cand = Dist(d.w + (w ?: 0L), d.unknown || w == null)
                val cur = dist[e["toNodeId"]]
                if (cur == null || cand.w < cur.w) dist[e["toNodeId"]] = cand
            }
        }
    }

    // ───────── comparison

    /** An arm as the comparison sees it. */
    class ArmStats(val armId: String, val n: Int, val passed: Int, val passRate: Interval, val score: Interval, val costUnknownCount: Int, val costPerRun: Interval)

    private fun knownCost(a: ArmStats) = if (a.costUnknownCount > 0) Interval(null, null, null, 0) else a.costPerRun
    private fun fmtI(i: Interval) = if (i.value == null) "none" else if (i.low == null) "${fmtNum(i.value)} (n=${i.n}, unbounded)" else "${fmtNum(i.value)} [${fmtNum(i.low)}, ${fmtNum(i.high)}] (n=${i.n})"

    fun rankArms(arms: List<ArmStats>): List<String> {
        fun desc(a: Double?, b: Double?): Int = if (a == null && b == null) 0 else if (a == null) 1 else if (b == null) -1 else b.compareTo(a).let { if (b - a == 0.0) 0 else it }
        fun asc(a: Double?, b: Double?): Int = if (a == null && b == null) 0 else if (a == null) 1 else if (b == null) -1 else if (a - b == 0.0) 0 else a.compareTo(b)
        return arms.sortedWith { x, y ->
            if ((x.n > 0) != (y.n > 0)) (if (x.n > 0) -1 else 1)
            else desc(x.passRate.value, y.passRate.value).takeIf { it != 0 } ?: desc(x.score.value, y.score.value).takeIf { it != 0 }
                ?: asc(knownCost(x).value, knownCost(y).value).takeIf { it != 0 } ?: x.armId.compareTo(y.armId)
        }.map { it.armId }
    }

    private fun beats(l: ArmStats, o: ArmStats): Pair<String?, String> {
        val lp = l.passRate; val op = o.passRate
        if (o.n == 0) return null to "arm '${o.armId}' has no counted run, so it cannot be compared"
        if (lp.low != null && op.high != null && lp.low > op.high) return "passRate" to "pass rate ${fmtI(lp)} clears ${fmtI(op)}"
        if (l.passed.toLong() * o.n != o.passed.toLong() * l.n) return null to "pass rates overlap: '${l.armId}' ${fmtI(lp)} vs '${o.armId}' ${fmtI(op)}"
        val ls = l.score; val os = o.score
        if (ls.value != null && os.value != null && ls.value != os.value) {
            if (ls.low != null && os.high != null && ls.low > os.high) return "score" to "pass rates tie; score ${fmtI(ls)} clears ${fmtI(os)}"
            return null to "pass rates tie; scores overlap: '${l.armId}' ${fmtI(ls)} vs '${o.armId}' ${fmtI(os)}"
        }
        if ((ls.value == null) != (os.value == null)) return null to "pass rates tie; only one of '${l.armId}' and '${o.armId}' has a score"
        val lc = knownCost(l); val oc = knownCost(o)
        if (l.costUnknownCount > 0 || o.costUnknownCount > 0) return null to "pass rate and score tie; a cost is unknown, so cost cannot decide"
        if (lc.high != null && oc.low != null && lc.high < oc.low) return "cost" to "pass rate and score tie; cost per run ${fmtI(lc)} is below ${fmtI(oc)}"
        return null to "pass rate and score tie; cost per run overlaps: '${l.armId}' ${fmtI(lc)} vs '${o.armId}' ${fmtI(oc)}"
    }

    /** { ranking, comparison: { clear, winner, basis, reason, pairs } }. */
    fun compareArms(arms: List<ArmStats>): Pair<List<String>, Map<String, Any?>> {
        val ranking = rankArms(arms)
        val byId = arms.associateBy { it.armId }
        fun none(reason: String, pairs: List<Any?> = emptyList()) = ranking to linkedMapOf<String, Any?>("clear" to false, "winner" to null, "basis" to null, "reason" to reason, "pairs" to pairs)
        if (arms.size < 2) return none("no clear winner: an experiment needs at least two arms")
        if (arms.none { it.n > 0 }) return none("no clear winner: no arm has a counted run")
        val l = byId[ranking[0]]!!
        val pairs = ranking.drop(1).map { id -> val (d, why) = beats(l, byId[id]!!); linkedMapOf("leader" to l.armId, "other" to id, "decidedBy" to d, "why" to why) }
        pairs.firstOrNull { it["decidedBy"] == null }?.let { return none("no clear winner: ${it["why"]}", pairs) }
        val order = listOf("passRate", "score", "cost")
        val basis = pairs.map { it["decidedBy"] as String }.maxByOrNull { order.indexOf(it) }
        return ranking to linkedMapOf("clear" to true, "winner" to l.armId, "basis" to basis,
            "reason" to "'${l.armId}' clearly beats every other arm: ${pairs.joinToString("; ") { "${it["other"]}: ${it["why"]}" }}", "pairs" to pairs)
    }

    /** Schema problems of an experiment record ([] when valid). */
    fun validateRecord(record: Any?): List<JsonSchema.SchemaError> = JsonSchema.validate(JsonSchema.experimentSchema, record)

    // ───────── runExperiment

    /** An arm's binding: its executors, tier rule and prices (experiment.js `binding`). */
    class Binding(val ref: Any? = null, val executors: Map<String, Executor>? = null, val tierOf: ((Map<*, *>) -> String?)? = null, val pricingBook: Pricing.PricingBook? = null)

    class Options(
        val executors: Map<String, Executor> = emptyMap(),
        val pricingBook: Pricing.PricingBook? = null,
        val tierOf: ((Map<*, *>) -> String?)? = null,
        val resolveLoop: (suspend (Any?) -> Any?)? = null,
        val now: () -> Long = System::currentTimeMillis,
        val cancelGraceMs: Long? = null,
        val signal: AbortSignal? = null,
        val onEvent: ((Map<String, Any?>) -> Unit)? = null,
    )

    class RunOut(val armId: String, val trial: Long, val runId: Any?, val outcome: LoopRunDriver.Outcome, val counted: Boolean)
    class Result(val record: Map<String, Any?>, val runs: List<RunOut>)

    private class Arm(val spec: Map<*, *>, val armId: String) {
        var label: Any? = null; var loopRef: Any? = null; var bindingRef: Any? = null
        var params: Map<String, Any?> = emptyMap(); var objective: String = "go"
        var def: Map<*, *>? = null; var digest: String? = null; var paramsHash: String? = null
        var executors: Map<String, Executor> = emptyMap(); var tierOf: ((Map<*, *>) -> String?)? = null; var pricingBook: Pricing.PricingBook? = null
        val runs = ArrayList<MutableMap<String, Any?>>()
        var notStarted = 0; var status = "NOT_STARTED"; var stopCategory: Any? = null; var stopDetail: Any? = null; var closed = false
        lateinit var estOf: (Any?) -> Map<String, Long?>
        var cheapest: Map<String, Long?> = emptyMap()
        var ownLimits: Budget.Limits? = null
        var stats: Map<String, Any?> = emptyMap()
        var cmp: ArmStats? = null
    }

    private fun runCost(c: Any?, currency: String?): Map<String, Any?> {
        if (c is Map<*, *> && Js.truthy(c["unknown"])) {
            val al = c["atLeast"] as? Map<*, *>
            return linkedMapOf("unknown" to true, "reason" to c["reason"], "atLeast" to al?.let { linkedMapOf("amountMinor" to (it["amountMinor"] ?: 0L), "currency" to (it["currency"] ?: currency ?: "XXX")) })
        }
        if (c is Map<*, *> && isSafeInt(c["amountMinor"])) return linkedMapOf("amountMinor" to c["amountMinor"], "currency" to (c["currency"] ?: currency ?: "XXX"))
        return linkedMapOf("amountMinor" to 0L, "currency" to (currency ?: "XXX"))
    }

    private fun stoppedByInjectedCap(stop: Map<*, *>, result: GraphRunner.Result?, own: Budget.Limits?): Boolean {
        if (Js.truthy(stop["costUnknown"])) return false
        val used = mapOf("cost" to (result?.totalCostMinor ?: 0L).toDouble(),
            "tokens" to (((result?.usage?.get("tokensIn") as? Number)?.toDouble() ?: 0.0) + ((result?.usage?.get("tokensOut") as? Number)?.toDouble() ?: 0.0)),
            "toolCalls" to (result?.toolCalls ?: 0L).toDouble(), "wall" to (result?.elapsedMs ?: 0L).toDouble())
        val dim = stop["dimension"] as? String ?: return false
        if (dim !in used) return false
        val lim = when (dim) { "cost" -> own?.cost; "tokens" -> own?.tokens; "toolCalls" -> own?.toolCalls; else -> own?.wallMs }
        return lim == null || used[dim]!! < lim
    }

    private fun scoreOf(metric: Any?, outcome: Map<String, Any?>): Double? {
        if (metric !is String) return null
        var v: Any? = outcome
        for (k in metric.split('.')) v = if (v is Map<*, *>) (if (v.containsKey(k)) v[k] else null) else null
        return (v as? Number)?.toDouble()?.takeIf { it.isFinite() }
    }

    private fun describeMetrics(mm: Any?): Map<String, Any?> {
        if (mm !is Map<*, *>) return linkedMapOf()
        fun d(x: Any?): String? = x as? String
        return linkedMapOf("score" to d(mm["score"]), "passed" to (d(mm["passed"]) ?: "runState is SUCCEEDED_*"))
    }

    private fun armStats(arm: Arm, currency: String?): Map<String, Any?> {
        val runs = arm.runs.filter { it["counted"] == true }
        val passed = runs.count { it["passed"] == true }
        val verified = runs.count { it["verified"] == true }
        val known = runs.filter { Budget.isMoney(it["cost"]) }
        val passRate = wilsonInterval(passed.toDouble(), runs.size.toDouble())
        val score = meanInterval(runs.map { it["score"] })
        val perRun = meanInterval(known.map { (it["cost"] as Map<*, *>)["amountMinor"] })
        arm.cmp = ArmStats(arm.armId, runs.size, passed, passRate, score, runs.size - known.size, perRun)
        return linkedMapOf(
            "n" to runs.size.toLong(), "passed" to passed.toLong(),
            "passRate" to passRate.toJson(), "verifiedRate" to wilsonInterval(verified.toDouble(), runs.size.toDouble()).toJson(), "score" to score.toJson(),
            "cost" to linkedMapOf(
                "measuredMinor" to arm.runs.sumOf { r -> val c = r["cost"]; if (Budget.isMoney(c)) ((c as Map<*, *>)["amountMinor"] as Number).toLong() else ((m(m(c, "atLeast"), "amountMinor") as? Number)?.toLong() ?: 0L) },
                "currency" to currency, "unknownCount" to (runs.size - known.size).toLong(), "perRun" to perRun.toJson(),
            ),
            "tokens" to linkedMapOf("in" to arm.runs.sumOf { (it["tokensIn"] as? Number)?.toLong() ?: 0L }, "out" to arm.runs.sumOf { (it["tokensOut"] as? Number)?.toLong() ?: 0L }),
            "latencyMs" to linkedMapOf("p50" to percentile(runs.map { it["elapsedMs"] }, 50.0), "p95" to percentile(runs.map { it["elapsedMs"] }, 95.0)),
        )
    }

    /** Runs an experiment (experiment.js runExperiment; the spec keys are the same, an arm's `binding` is a [Binding]). */
    @Suppress("UNCHECKED_CAST")
    suspend fun run(scope: CoroutineScope, spec: Map<*, *>, opts: Options = Options()): Result {
        val now = opts.now
        val startedAt = now()
        val seed = if (isSafeInt(spec["seed"]) && (spec["seed"] as Number).toDouble() >= 0) (spec["seed"] as Number).toLong() else 0L
        val trials = if (isSafeInt(spec["trials"]) && (spec["trials"] as Number).toDouble() >= 1) (spec["trials"] as Number).toInt() else 1
        val concurrency = if (isSafeInt(spec["concurrency"]) && (spec["concurrency"] as Number).toDouble() >= 1) (spec["concurrency"] as Number).toInt() else 1
        val stopRule = spec["stopRule"] ?: "exhaust"
        val minTrials = if (isSafeInt(spec["minTrials"]) && (spec["minTrials"] as Number).toDouble() >= 1) (spec["minTrials"] as Number).toLong() else 2L
        val require = m(spec["preflight"], "require") ?: "one-trial-per-arm"
        val hardCap = (spec["hardCap"] as? Number)?.toInt() ?: 24
        val experimentId = (spec["experimentId"] as? String)?.ifEmpty { null } ?: "exp_" + java.util.UUID.randomUUID().toString().replace("-", "").take(20)
        fun emit(type: String, data: Map<String, Any?> = emptyMap()) { try { opts.onEvent?.invoke(linkedMapOf<String, Any?>("type" to type, "experimentId" to experimentId) + data) } catch (_: Exception) { } }
        val reasons = ArrayList<String>(); val warnings = ArrayList<String>()

        val tb = spec["totalBudget"] as? Map<*, *> ?: emptyMap<String, Any?>()
        var capCost: Map<String, Any?>? = null
        if (tb["cost"] != null) {
            val c = tb["cost"]
            val ok = try { Budget.currencyExponent(m(c, "currency")); Budget.isMoney(c) } catch (_: Exception) { false }
            if (ok) capCost = linkedMapOf("amountMinor" to m(c, "amountMinor"), "currency" to m(c, "currency"))
            else reasons.add("totalBudget.cost must be Money { amountMinor: integer >= 0, currency: ISO 4217 } (owner decision D2)")
        }
        val cap = linkedMapOf<String, Any?>("cost" to capCost, "tokens" to nonNegInt(tb["tokens"]), "toolCalls" to nonNegInt(tb["toolCalls"]), "wallMs" to nonNegInt(tb["wallMs"]))
        val pab = spec["perArmBudget"] as? Map<*, *>
        if (pab != null) cap["perArm"] = linkedMapOf("cost" to (if (Budget.isMoney(pab["cost"])) linkedMapOf("amountMinor" to m(pab["cost"], "amountMinor"), "currency" to m(pab["cost"], "currency")) else null), "tokens" to nonNegInt(pab["tokens"]), "toolCalls" to nonNegInt(pab["toolCalls"]))
        val capPerArm = cap["perArm"] as? Map<*, *>
        if (cap["cost"] == null && cap["tokens"] == null && cap["toolCalls"] == null && cap["wallMs"] == null && reasons.isEmpty()) reasons.add("an experiment needs a hard cap: totalBudget.cost, tokens, toolCalls or wallMs")
        if (capPerArm?.get("cost") != null && capCost != null && m(capPerArm["cost"], "currency") != capCost["currency"]) reasons.add("perArmBudget.cost is in ${ns(m(capPerArm["cost"], "currency"))}, the cap in ${ns(capCost["currency"])}; there is no exchange rate")
        val currency: String? = (capCost?.get("currency") ?: spec["currency"]) as? String
        if (stopRule !in STOP_RULES) reasons.add("stopRule must be 'exhaust' or 'early-winner', got '${Js.toStringValue(stopRule)}'")
        if (require !in PREFLIGHT_REQUIRE) reasons.add("preflight.require must be one of ${PREFLIGHT_REQUIRE.joinToString(", ")}")

        val specArms = (spec["arms"] as? List<*>).orEmpty()
        if (specArms.size < 2) reasons.add("an experiment needs at least two arms")
        val seen = HashSet<String>()
        val arms = ArrayList<Arm>()
        for (a0 in specArms) {
            val a = a0 as? Map<*, *> ?: emptyMap<String, Any?>()
            val armId = (a["armId"] as? String)?.ifEmpty { null }
            if (armId == null) { reasons.add("every arm needs a non-empty armId"); continue }
            if (!seen.add(armId)) { reasons.add("duplicate armId '$armId'"); continue }
            val b = a["binding"] as? Binding
            val arm = Arm(a, armId).apply {
                label = a["label"]; loopRef = a["loopRef"]; bindingRef = b?.ref
                params = (a["params"] as? Map<String, Any?>) ?: emptyMap()
                objective = (a["objective"] ?: spec["objective"] ?: "go") as String
                executors = opts.executors + (b?.executors ?: emptyMap())
                tierOf = b?.tierOf ?: opts.tierOf; pricingBook = b?.pricingBook ?: opts.pricingBook
            }
            try {
                arm.def = (a["definition"] ?: (if (a["loopRef"] != null && opts.resolveLoop != null) opts.resolveLoop.invoke(a["loopRef"]) else null)) as? Map<*, *>
            } catch (e: Exception) { reasons.add("arm '$armId': loop '${ns(a["loopRef"])}' could not be resolved: ${e.message}") }
            val def = arm.def
            if (def == null) {
                if (reasons.none { it.startsWith("arm '$armId'") }) reasons.add("arm '$armId' has no definition${if (Js.truthy(a["loopRef"])) " (loopRef '${ns(a["loopRef"])}' did not resolve)" else ""}")
                arms.add(arm); continue
            }
            try { arm.digest = Digest.semanticDigest(def).digest } catch (e: Exception) { reasons.add("arm '$armId': the definition has no semantic digest: ${e.message}") }
            if (Js.truthy(a["digest"]) && arm.digest != null && a["digest"] != arm.digest) reasons.add("arm '$armId': the loop's digest ${arm.digest} is not the pinned ${a["digest"]}")
            arm.paramsHash = try { "sha256:" + Digest.sha256Hex(Canonical.canonicalize(arm.params)) } catch (_: Exception) { null }
            val report = Validate.validateDefinition(def)
            if (!report.valid) reasons.add("arm '$armId': invalid definition (${report.findings.filter { it.severity == "ERROR" }.map { it.code }.distinct().joinToString(", ")})")
            val missing = Params.missing(def, arm.objective, arm.params)
            if (missing.isNotEmpty()) reasons.add("arm '$armId': missing params ${missing.joinToString(", ")}")
            val declared = Budget.budgetCostOf(def)
            if (currency != null && declared != null && declared.currency != currency) reasons.add("arm '$armId': its budget is in ${declared.currency}, the cap in $currency; there is no exchange rate")
            if (currency != null && arm.pricingBook != null && arm.pricingBook!!.currency != currency) warnings.add("arm '$armId': prices are in ${arm.pricingBook!!.currency}, the cap in $currency; they are not used for estimates")
            arms.add(arm)
        }

        val perArm = ArrayList<Map<String, Any?>>()
        for (arm in arms) {
            val def = arm.def ?: continue
            val layers = listOf(arm.spec["estimates"], spec["estimates"])
            val ests = HashMap<Any?, Map<String, Long?>>()
            arm.estOf = { id -> ests.getOrPut(id) { stepEstimate(nodesOf(def).firstOrNull { it["nodeId"] == id }, layers, arm.tierOf, arm.pricingBook, currency) } }
            val nodes = reachable(def).values.filter { !Js.truthy(m(it["config"], "passthrough")) }
            val unestimated = nodes.filter { n -> val e = arm.estOf(n["nodeId"]); (capCost != null && e["costMinor"] == null) || (cap["tokens"] != null && e["tokens"] == null) }.map { Js.toStringValue(it["nodeId"]) }
            val cheapest = linkedMapOf("costMinor" to cheapestPath(def) { arm.estOf(it)["costMinor"] }, "tokens" to cheapestPath(def) { arm.estOf(it)["tokens"] }, "toolCalls" to cheapestPath(def) { arm.estOf(it)["toolCalls"] })
            val lim = Budget.effectiveLimits(def, arm.spec["budget"] as? Map<*, *>)
            val steps = minOf(lim.steps ?: hardCap.toLong(), hardCap.toLong())
            fun dearest(d: String): Long? { var mx = 0L; for (n in nodes) { val v = arm.estOf(n["nodeId"])[d] ?: return null; mx = maxOf(mx, v) }; return mx }
            fun bound(v: Long?, l: Long?): Long? = if (v == null) null else if (l == null) v else minOf(v, l)
            val worst = linkedMapOf(
                "costMinor" to bound(dearest("costMinor")?.let { it * steps }, if (lim.currency == currency) lim.cost else null),
                "tokens" to bound(dearest("tokens")?.let { it * steps }, lim.tokens),
                "toolCalls" to bound(dearest("toolCalls")?.let { it * steps }, lim.toolCalls),
            )
            arm.cheapest = cheapest; arm.ownLimits = lim
            perArm.add(linkedMapOf("armId" to arm.armId, "cheapestRun" to cheapest, "worstRun" to worst, "unestimated" to unestimated))
            if (unestimated.isNotEmpty()) reasons.add("arm '${arm.armId}': no ${if (capCost != null) "cost" else "token"} estimate for node(s) ${unestimated.joinToString(", ")} (give estimates, or explicit prices for their models): the shared cap cannot be guaranteed")
            val capped = listOf("costMinor" to (capCost != null), "tokens" to (cap["tokens"] != null), "toolCalls" to (cap["toolCalls"] != null))
            if (unestimated.isEmpty() && capped.any { (d, on) -> on && cheapest[d] == null }) reasons.add("arm '${arm.armId}': no terminal node is reachable from the start, so no run can be estimated")
        }
        fun sum(d: String, k: String): Long? = if (perArm.any { (it[k] as Map<*, *>)[d] == null }) null else perArm.sumOf { ((it[k] as Map<*, *>)[d] as Long) }
        val cheapestTotal = linkedMapOf("costMinor" to sum("costMinor", "cheapestRun"), "tokens" to sum("tokens", "cheapestRun"), "toolCalls" to sum("toolCalls", "cheapestRun"))
        val worstTotal = LinkedHashMap<String, Long?>(); for (d in DIMS) worstTotal[d] = sum(d, "worstRun")?.let { it * trials }
        if (reasons.isEmpty()) {
            val capOf = mapOf("costMinor" to (capCost?.get("amountMinor") as? Number)?.toLong(), "tokens" to cap["tokens"] as Long?, "toolCalls" to cap["toolCalls"] as Long?)
            fun need(d: String): Long {
                val vals = perArm.map { ((it["cheapestRun"] as Map<*, *>)[d] as Long) }
                if (require == "any-run") return vals.minOrNull() ?: Long.MAX_VALUE
                val one = vals.sum()
                return if (require == "all-trials") one * trials else one
            }
            val what = mapOf("any-run" to "one run of the cheapest arm", "one-trial-per-arm" to "one trial of every arm", "all-trials" to "all $trials trial(s) of every arm")[require]
            for ((d, dim) in DIM_NAMES) {
                val c = capOf[d] ?: continue
                val n = need(d)
                if (n > c) reasons.add("the $dim cap $c cannot cover $what (estimated $n along the cheapest paths)")
                else if (worstTotal[d] != null && worstTotal[d]!! > c) warnings.add("the worst case ($dim ${worstTotal[d]}) exceeds the cap $c: the cap may stop the experiment before every trial runs")
            }
            if (capPerArm != null) for (p in perArm) for ((d, dim) in DIM_NAMES) {
                val l = if (d == "costMinor") (m(capPerArm["cost"], "amountMinor") as? Number)?.toLong() else capPerArm[d] as Long?
                val cr = (p["cheapestRun"] as Map<*, *>)[d] as Long?
                if (l != null && cr != null && cr > l) reasons.add("arm '${p["armId"]}': the per-arm $dim cap $l cannot cover one run (estimated $cr)")
            }
        }
        val preflight = linkedMapOf("ok" to reasons.isEmpty(), "reasons" to reasons, "warnings" to warnings, "currency" to currency, "perArm" to perArm, "cheapestTotal" to cheapestTotal, "worstTotal" to worstTotal)
        emit("preflight", linkedMapOf("ok" to reasons.isEmpty(), "reasons" to reasons.toList()))

        val sched = schedule(arms.map { it.armId }, trials, seed)
        val pool = SharedBudgetPool(linkedMapOf("cost" to capCost, "tokens" to cap["tokens"], "toolCalls" to cap["toolCalls"]), capPerArm, currency)
        val outRuns = ArrayList<RunOut>()
        var stopped: MutableMap<String, Any?>? = null
        val byArm = arms.associateBy { it.armId }
        val deadline = (cap["wallMs"] as Long?)?.let { startedAt + it }

        fun finishRecord(status: String): Result {
            for (arm in arms) arm.stats = armStats(arm, currency)
            val (ranking, comparison) = compareArms(arms.map { it.cmp!! })
            val record = linkedMapOf<String, Any?>(
                "schemaVersion" to EXPERIMENT_SCHEMA_VERSION, "format" to EXPERIMENT_FORMAT, "experimentId" to experimentId, "label" to spec["label"], "status" to status,
                "createdAtUtc" to iso(startedAt), "endedAtUtc" to iso(now()), "engineVersion" to ENGINE_VERSION, "seed" to seed,
                "design" to linkedMapOf("trials" to trials.toLong(), "concurrency" to concurrency.toLong(), "stopRule" to stopRule, "minTrials" to minTrials, "confidence" to 0.95, "preflightRequire" to require, "metrics" to describeMetrics(spec["metrics"])),
                "cap" to linkedMapOf("cost" to capCost, "tokens" to cap["tokens"], "toolCalls" to cap["toolCalls"], "wallMs" to cap["wallMs"], "perArm" to capPerArm),
                "preflight" to preflight,
                "arms" to arms.map { a ->
                    linkedMapOf(
                        "armId" to a.armId, "label" to a.label, "loopId" to a.def?.get("loopId"), "semanticVersion" to a.def?.get("semanticVersion"), "definitionDigest" to a.digest,
                        "loopRef" to a.loopRef, "paramsHash" to a.paramsHash, "bindingRef" to a.bindingRef, "status" to a.status, "stopCategory" to a.stopCategory, "stopDetail" to a.stopDetail,
                        "runs" to a.runs.map { r -> LinkedHashMap(r).apply { val c = remove("counted"); put("counted", c) } }, "notStarted" to a.notStarted.toLong(), "stats" to a.stats,
                    )
                },
                "schedule" to sched.map { LinkedHashMap(it) },
                "spend" to linkedMapOf(
                    "cost" to linkedMapOf("amountMinor" to pool.spent["costMinor"], "currency" to (pool.currency ?: currency ?: "XXX")), "costKnown" to pool.costKnown, "unknownCount" to pool.unknownCount.toLong(),
                    "tokens" to pool.spent["tokens"], "toolCalls" to pool.spent["toolCalls"], "elapsedMs" to now() - startedAt,
                    "withinCap" to (pool.overrun == null), "overrun" to pool.overrun,
                ),
                "ranking" to ranking, "comparison" to comparison, "stoppedBecause" to stopped, "warnings" to warnings.toList(),
            )
            emit("done", linkedMapOf("status" to status))
            return Result(record, outRuns)
        }

        if (reasons.isNotEmpty()) {
            for (s in sched) s["started"] = false
            for (a in arms) { a.notStarted = trials; a.status = "NOT_STARTED" }
            return finishRecord("REFUSED")
        }

        val inflight = LinkedHashSet<LoopRunDriver.Handle>()
        var cancelled = false
        fun cancelAll(why: String) { for (h in inflight.toList()) try { h.cancel(why) } catch (_: Exception) { } }
        opts.signal?.let { sig ->
            val onAbort = { cancelled = true; if (stopped == null) stopped = linkedMapOf("kind" to "cancelled", "detail" to "the host cancelled the experiment"); cancelAll("experiment cancelled") }
            if (sig.aborted) onAbort() else sig.onAbort { onAbort() }
        }
        fun closeArm(arm: Arm, status: String, category: Any?, detail: Any?) { if (arm.closed) return; arm.closed = true; arm.status = status; arm.stopCategory = category; arm.stopDetail = detail }
        val roundDone = LinkedHashMap<Long, Int>()
        var earlyStop = false

        suspend fun runOne(item: MutableMap<String, Any?>) {
            val arm = byArm[item["armId"]]!!
            val trial = item["trial"] as Long
            if (arm.closed || earlyStop || cancelled) { item["started"] = false; return }
            if (deadline != null && now() >= deadline) {
                item["started"] = false
                if (stopped == null) stopped = linkedMapOf("kind" to "budget", "dimension" to "wall", "category" to CATEGORY["wall"], "detail" to "the experiment wall-clock cap ran out")
                closeArm(arm, "CANCELLED", CATEGORY["wall"], "the experiment wall-clock cap ran out"); return
            }
            pool.admits(arm.armId, arm.cheapest)?.let { (dim, detail) ->
                item["started"] = false
                if (stopped == null) stopped = linkedMapOf("kind" to "budget", "dimension" to dim, "category" to CATEGORY[dim], "detail" to "arm '${arm.armId}': $detail")
                closeArm(arm, "CANCELLED", CATEGORY[dim], "the shared cap cannot cover another run: $detail"); return
            }
            item["started"] = true
            val runId = "$experimentId.${arm.armId}.t$trial"
            val runBudget = LinkedHashMap<Any?, Any?>((arm.spec["budget"] as? Map<*, *>).orEmpty())
            if (currency != null) runBudget["currency"] = currency
            fun minIn(k: String, v: Long) { val cur = (runBudget[k] as? Number)?.toDouble() ?: Double.POSITIVE_INFINITY; runBudget[k] = if (cur <= v) runBudget[k] else v }
            capCost?.let { minIn("maxCostMinor", (it["amountMinor"] as Number).toLong()) }
            (cap["tokens"] as Long?)?.let { minIn("maxTokensTotal", it) }
            (cap["toolCalls"] as Long?)?.let { minIn("maxToolCalls", it) }
            if (deadline != null) minIn("maxWallMs", maxOf(1L, deadline - now()))
            val view = pool.view(arm.armId, runId) { req -> arm.estOf(req["nodeId"]) }
            val driver = LoopRunDriver(arm.executors, now = now, cancelGraceMs = opts.cancelGraceMs, pricingBook = arm.pricingBook, tierOf = arm.tierOf, idGenerator = { runId })
            emit("run:started", linkedMapOf("armId" to arm.armId, "trial" to trial, "runId" to runId))
            val h = driver.start(scope, arm.def!!, arm.objective, LoopRunDriver.StartOptions(params = arm.params, budget = runBudget, hardCap = hardCap, budgetPool = view))
            inflight.add(h)
            val out = try { h.promise.await() } finally { inflight.remove(h); view.close() }
            val run = out.run; val result = out.result
            val stop = result?.stop
            val byPool = stop != null && stop["kind"] == "budget" && (Js.truthy(stop["pool"]) || stoppedByInjectedCap(stop, result, arm.ownLimits))
            val byExperiment = run["runState"] == "CANCELLED" && (earlyStop || cancelled)
            val outcome = linkedMapOf<String, Any?>("output" to result?.finalOutput, "run" to run, "result" to result?.toJson(), "armId" to arm.armId, "trial" to trial)
            val passed = run["runState"] == "SUCCEEDED_VERIFIED" || run["runState"] == "SUCCEEDED_UNVERIFIED"
            val usage = run["usage"] as? Map<*, *> ?: emptyMap<String, Any?>()
            val summary = linkedMapOf<String, Any?>(
                "runId" to run["runId"], "trial" to trial, "runState" to run["runState"], "terminalCategory" to (run["terminalReason"] as? Map<*, *>)?.get("category"),
                "stoppedByPool" to byPool, "passed" to passed, "verified" to (run["runState"] == "SUCCEEDED_VERIFIED"), "score" to scoreOf(m(spec["metrics"], "score"), outcome),
                "cost" to runCost(usage["cost"], currency),
                "tokensIn" to usage["tokensIn"], "tokensOut" to usage["tokensOut"], "toolCalls" to usage["toolCalls"], "steps" to (result?.steps?.size ?: 0).toLong(),
                "elapsedMs" to (result?.elapsedMs ?: 0L), "definitionDigest" to run["definitionDigest"],
                "counted" to (!byPool && !byExperiment),
            )
            arm.runs.add(summary)
            outRuns.add(RunOut(arm.armId, trial, run["runId"], out, summary["counted"] == true))
            emit("run:finished", linkedMapOf("armId" to arm.armId, "trial" to trial, "runId" to run["runId"], "runState" to run["runState"]))
            if (byPool) {
                val dim = stop!!["dimension"] as String?
                val cat = LoopRunDriver.stopCategory(stop as Map<String, Any?>)
                if (stopped == null) stopped = linkedMapOf("kind" to "budget", "dimension" to (if (dim in POOL_DIMS || dim == "wall") dim else "cost"), "category" to cat, "detail" to ((stop["detail"] as? String)?.ifEmpty { null } ?: "budget:$dim"))
                closeArm(arm, "CANCELLED", cat, "run ${run["runId"]} was stopped by the shared cap (${(stop["detail"] as? String)?.ifEmpty { null } ?: dim})")
            }
        }

        val queue = ArrayDeque(sched)
        fun finishedInRound(trial: Long) {
            roundDone[trial] = (roundDone[trial] ?: 0) + 1
            if (stopRule != "early-winner" || earlyStop || trial < minTrials) return
            val due = sched.count { (it["trial"] as Long) <= trial }
            val fin = roundDone.filter { it.key <= trial }.values.sum()
            if (fin < due) return
            for (a in arms) a.stats = armStats(a, currency)
            val (_, comparison) = compareArms(arms.map { it.cmp!! })
            if (comparison["clear"] == true) {
                earlyStop = true
                stopped = linkedMapOf("kind" to "early-winner", "detail" to "after round $trial: ${comparison["reason"]}")
                cancelAll("experiment stopped early: clear winner")
            }
        }
        val workers = (0 until minOf(concurrency, sched.size)).map {
            scope.launch {
                while (queue.isNotEmpty()) {
                    val item = queue.removeFirst()
                    try { runOne(item) } catch (e: Exception) {
                        if (e is kotlinx.coroutines.CancellationException) throw e
                        warnings.add("run of arm '${item["armId"]}' trial ${item["trial"]} failed to start: ${e.message}"); if (item["started"] == null) item["started"] = false
                    }
                    finishedInRound(item["trial"] as Long)
                }
            }
        }
        workers.joinAll()

        for (arm in arms) {
            arm.notStarted = sched.count { it["armId"] == arm.armId && it["started"] != true }
            if (arm.closed) continue
            if (arm.notStarted == 0) { arm.status = "COMPLETED"; continue }
            if (cancelled) closeArm(arm, "CANCELLED", "CANCELLATION_REQUESTED", "the host cancelled the experiment")
            else if (earlyStop) closeArm(arm, "STOPPED_EARLY", null, "a clear winner stopped the experiment early")
            else if (stopped?.get("kind") == "budget") closeArm(arm, "CANCELLED", stopped!!["category"], "the shared cap ran out: ${stopped!!["detail"]}")
            else arm.status = "COMPLETED"
        }
        if (pool.lateCharges > 0) warnings.add("${pool.lateCharges} charge(s) arrived after their run ended (late usage reports); they are in the spend")
        pool.overrun?.let { warnings.add("spend passed the ${it["dimension"]} cap by ${it["by"]}: an executor spent more than its reserved estimate") }
        val status = if (cancelled) "CANCELLED" else if (earlyStop) "STOPPED_EARLY" else if (sched.all { it["started"] == true } && arms.none { a -> a.runs.any { it["stoppedByPool"] == true } }) "COMPLETED" else "STOPPED_BUDGET"
        return finishRecord(status)
    }
}
