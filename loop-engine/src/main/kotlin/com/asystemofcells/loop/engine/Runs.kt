package com.asystemofcells.loop.engine

import com.asystemofcells.loop.canon.Digest
import java.time.Instant
import java.time.ZoneOffset
import java.time.format.DateTimeFormatter

/**
 * Run records, aggregations and exportable reports (WP-16; analytics-10): a port of web/loop-engine/runs.js. A RunRecord
 * keeps the loop identity, a parameters hash (never the parameters), the limits, how the run ended and what it used
 * with provenance; never prompts, outputs or the objective. Money is integer minor units with a currency (D2): sums
 * never mix currencies and an unknown cost is counted, never summed as zero. Stores are the host's (Room on Fonebrew).
 */
object Runs {

    const val RUN_RECORD_FORMAT = "loop-run-record/1"
    const val RUN_RECORDS_EXPORT_FORMAT = "loop-run-records/1"
    val AGGREGATE_DIMENSIONS = listOf("loop", "version", "node", "model", "arm", "day")
    private val SUCCEEDED = setOf("SUCCEEDED_VERIFIED", "SUCCEEDED_UNVERIFIED")
    private val FAILED_OUTCOMES = setOf("FAILED", "TIMED_OUT")
    private const val MAX_SAFE = 9007199254740991.0

    private fun m(o: Any?, k: String): Any? = Js.member(o, k).let { if (it === Js.Undefined) null else it }
    fun msOf(iso: Any?): Long? = (iso as? String)?.let { try { Instant.parse(it).toEpochMilli() } catch (_: Exception) { null } }
    fun intOrNull(x: Any?): Long? = (x as? Number)?.toDouble()?.takeIf { it.isFinite() && it == Math.floor(it) && Math.abs(it) <= MAX_SAFE }?.toLong()
    fun jsRound(d: Double): Long = Math.floor(d + 0.5).toLong()

    /** Retries of a run: the 'node:retry' ledger events when the ledger is at hand, else the retried attempts. */
    fun retryCount(out: LoopRunDriver.Outcome?): Int {
        if (out == null) return 0
        return out.ledger.count { it["type"] == "node:retry" }
    }

    fun paramsHash(params: Any?): String = "sha256:" + Digest.sha256Hex(Digest.utf8(Progress.stableJson(params ?: emptyMap<String, Any?>())))

    private fun costOfCharge(c: UsageMeter.Charge?): Map<String, Any?> {
        val st = c?.cost?.state
        return linkedMapOf("costMinor" to (if (st == "priced") c!!.cost.minor else if (st == "free") 0L else null), "costState" to st, "costSource" to c?.cost?.source)
    }

    /** The RunRecord of one execute() result of [def] (runs.js buildRunRecord). */
    fun buildRunRecord(out: LoopRunDriver.Outcome, def: Map<*, *>?, experimentId: Any? = null, armId: Any? = null): Map<String, Any?> {
        val run = out.run
        val res = out.result
        val startedAtMs = msOf(run["createdAtUtc"]); val endedAtMs = msOf(run["updatedAtUtc"])
        val steps = res?.steps.orEmpty().map { s ->
            linkedMapOf(
                "index" to s["index"], "nodeId" to s["nodeId"], "category" to s["category"], "round" to s["round"], "attempt" to (s["attempt"] ?: 1L),
                "tier" to s["tier"], "provider" to s["provider"], "model" to s["model"],
                "tokensIn" to intOrNull(s["tokensIn"]), "tokensOut" to intOrNull(s["tokensOut"]),
                "tokenSource" to (if (s["tokensIn"] == null && s["tokensOut"] == null) "unreported" else if (Js.truthy(s["estimated"])) "estimated" else "measured"),
                "costMinor" to s["costMinor"], "costState" to s["costState"], "costSource" to s["costSource"],
                "latencyMs" to maxOf(0L, jsRound((s["durationMs"] as? Number)?.toDouble() ?: 0.0)),
            )
        }
        val charges = res?.attemptCharges.orEmpty()
        val attempts = res?.attempts.orEmpty().map { a ->
            val c = a.charge ?: charges.firstOrNull { it.nodeId == a.nodeId && it.attemptNumber == a.attemptNumber }
            linkedMapOf<String, Any?>(
                "nodeId" to a.nodeId, "attemptNumber" to a.attemptNumber, "category" to a.nodeCategory, "outcome" to a.outcome,
                "latencyMs" to (if (a.endedAtMs != null) maxOf(0L, a.endedAtMs!! - a.startedAtMs) else null),
                "tier" to c?.tier, "model" to c?.model, "tokensIn" to intOrNull(c?.tokensIn), "tokensOut" to intOrNull(c?.tokensOut),
            ) + costOfCharge(c)
        }
        val u = res?.usage
        val currency = res?.currency
        val unknownAttempts = attempts.count { it["costState"] == "unknown" || it["costState"] == "not-measured" }
        val lim = res?.limits
        val tIn = u?.get("tokensIn"); val tOut = u?.get("tokensOut")
        return linkedMapOf(
            "format" to RUN_RECORD_FORMAT, "runId" to run["runId"], "legacy" to false,
            "loopId" to m(def, "loopId"), "semanticVersion" to m(def, "semanticVersion"), "semanticDigest" to run["definitionDigest"],
            "paramsHash" to paramsHash(run["parameters"]), "experimentId" to experimentId, "armId" to armId,
            "limits" to lim?.let { linkedMapOf("steps" to it.steps, "wallMs" to it.wallMs, "tokens" to it.tokens, "costMinor" to it.cost, "currency" to it.currency, "toolCalls" to it.toolCalls, "rounds" to it.rounds) },
            "runState" to run["runState"], "category" to (run["terminalReason"] as? Map<*, *>)?.get("category"), "stoppedBecause" to res?.stoppedBecause,
            "succeeded" to (run["runState"] in SUCCEEDED), "verified" to (run["runState"] == "SUCCEEDED_VERIFIED"),
            "startedAtMs" to startedAtMs, "endedAtMs" to endedAtMs,
            "durationMs" to (if (res != null) res.elapsedMs else if (startedAtMs != null && endedAtMs != null) endedAtMs - startedAtMs else null),
            "usage" to linkedMapOf(
                "tokensIn" to tIn, "tokensOut" to tOut,
                "tokens" to (if (u != null && (tIn != null || tOut != null)) ((tIn as? Number)?.toLong() ?: 0L) + ((tOut as? Number)?.toLong() ?: 0L) else null),
                "tokenSteps" to linkedMapOf("measured" to steps.count { it["tokenSource"] == "measured" }, "estimated" to steps.count { it["tokenSource"] == "estimated" }, "unreported" to steps.count { it["tokenSource"] == "unreported" }),
                "cost" to linkedMapOf(
                    "amountMinor" to (if (res != null) res.totalCostMinor else null), "currency" to currency, "known" to (res != null && res.costUnknown == null),
                    "unknownReason" to res?.costUnknown, "unknownAttempts" to unknownAttempts, "placeholderMinor" to null,
                ),
                "toolCalls" to (u?.get("toolCalls") ?: 0L), "steps" to steps.size, "attempts" to attempts.size, "retries" to retryCount(out),
                "rounds" to u?.get("rounds"), "tierSplit" to u?.get("tierSplit"),
            ),
            "steps" to steps, "attempts" to attempts,
        )
    }

    /** RunRecords from legacy rows (library.record() history and Forge's activity log), as runs.js migrateLegacyRuns. */
    fun migrateLegacyRuns(rows: Any?): List<Map<String, Any?>> {
        val list = (rows as? List<*>).orEmpty().filterIsInstance<Map<*, *>>().filter { it["kind"] != "saved" && it["status"] != "running" && it["loopId"] is String }
        fun num(v: Any?): Double? = (v as? Number)?.toDouble()?.takeIf { it.isFinite() }
        fun isAct(r: Map<*, *>) = r.containsKey("endedAt") || r.containsKey("startedAt") || r.containsKey("id")
        val acts = list.filter(::isAct); val hist = list.filter { !isAct(it) }
        fun covered(h: Map<*, *>) = acts.any { a -> a["loopId"] == h["loopId"] && num(a["endedAt"]) != null && num(h["at"]) != null && Math.abs(num(a["endedAt"])!! - num(h["at"])!!) < 3000 }
        val out = ArrayList<Map<String, Any?>>()
        for (r in hist.filter { !covered(it) } + acts) {
            val endedAtMs = num(r["endedAt"]) ?: num(r["at"]); val startedAtMs = num(r["startedAt"])
            val state = (r["state"] as? String)?.takeIf { it in States.TERMINAL }
            fun jn(d: Double?): Any? = d?.let { if (it == Math.floor(it) && Math.abs(it) < 9e15) it.toLong() else it }
            out.add(linkedMapOf(
                "format" to RUN_RECORD_FORMAT, "runId" to "legacy:" + Digest.sha256Hex(Digest.utf8(Progress.stableJson(r))).take(24), "legacy" to true,
                "loopId" to r["loopId"], "semanticVersion" to null, "semanticDigest" to null, "paramsHash" to null, "experimentId" to null, "armId" to null, "limits" to null,
                "runState" to state, "category" to null, "stoppedBecause" to null,
                "succeeded" to (if (state != null) state in SUCCEEDED else Js.truthy(r["ok"]) || r["status"] == "done"), "verified" to (state == "SUCCEEDED_VERIFIED"),
                "startedAtMs" to jn(startedAtMs), "endedAtMs" to jn(endedAtMs), "durationMs" to (if (startedAtMs != null && endedAtMs != null) jn(endedAtMs - startedAtMs) else null),
                "usage" to linkedMapOf(
                    "tokensIn" to null, "tokensOut" to null, "tokens" to jn(num(r["tokens"])), "tokenSteps" to null,
                    "cost" to linkedMapOf("amountMinor" to null, "currency" to null, "known" to false, "unknownReason" to "legacy row: currency and provenance unknown", "unknownAttempts" to null, "placeholderMinor" to null, "legacyMajor" to jn(num(r["cost"]))),
                    "toolCalls" to null, "steps" to null, "attempts" to null, "retries" to null, "rounds" to jn(num(r["rounds"])), "tierSplit" to null,
                ),
                "steps" to emptyList<Any?>(), "attempts" to emptyList<Any?>(),
            ))
        }
        return out
    }

    /** Nearest-rank percentile (q in (0,1]); null for none. */
    fun percentile(values: List<*>, q: Double): Double? {
        val xs = values.mapNotNull { (it as? Number)?.toDouble()?.takeIf { d -> d.isFinite() } }.sorted()
        if (xs.isEmpty()) return null
        return xs[minOf(xs.size, maxOf(1, Math.ceil(q * xs.size).toInt())) - 1]
    }
    private fun latency(xs: List<Any?>) = linkedMapOf("p50" to percentile(xs, 0.5), "p95" to percentile(xs, 0.95), "n" to xs.count { it is Number })

    private class MoneyItem(val amountMinor: Any?, val currency: Any?, val known: Boolean, val legacyMajor: Any? = null)

    private fun moneyOf(items: List<MoneyItem>): Map<String, Any?> {
        val byCurrency = LinkedHashMap<String, Double>(); var unknown = 0; var legacyMajor = 0.0; var legacy = 0
        for (it in items) {
            if (it.legacyMajor != null) { legacy++; legacyMajor += (it.legacyMajor as Number).toDouble() }
            if (!it.known) { unknown++; continue }
            if (it.amountMinor == null) continue
            val c = (it.currency as? String) ?: "none"
            byCurrency[c] = (byCurrency[c] ?: 0.0) + (it.amountMinor as Number).toDouble()
        }
        val curs = byCurrency.keys.filter { c -> c != "none" || byCurrency["none"] != 0.0 }
        val single = curs.size <= 1
        return linkedMapOf<String, Any?>(
            "amountMinor" to (if (single) (if (curs.isNotEmpty()) byCurrency[curs[0]] else 0.0) else null),
            "currency" to (if (single) curs.firstOrNull()?.takeIf { it != "none" } else null),
            "byCurrency" to byCurrency, "unknown" to unknown, "complete" to (unknown == 0 && single),
        ).apply { if (legacy > 0) { put("legacyRuns", legacy); put("legacyMajor", legacyMajor) } }
    }

    private fun runGroup(key: String, recs: List<Map<*, *>>, extra: Map<String, Any?> = emptyMap()): Map<String, Any?> {
        val runs = recs.size; val succeeded = recs.count { it["succeeded"] == true }; val verified = recs.count { it["verified"] == true }
        val cost = moneyOf(recs.map { r -> val c = m(m(r, "usage"), "cost"); MoneyItem(m(c, "amountMinor"), m(c, "currency"), Js.truthy(m(c, "known")), m(c, "legacyMajor")) })
        val tokens = recs.sumOf { (m(m(it, "usage"), "tokens") as? Number)?.toDouble() ?: 0.0 }
        val states = LinkedHashMap<String, Int>(); for (r in recs) (r["runState"] as? String)?.let { states[it] = (states[it] ?: 0) + 1 }
        return linkedMapOf<String, Any?>("key" to key).apply {
            putAll(extra)
            put("runs", runs); put("succeeded", succeeded); put("verified", verified)
            put("passRate", if (runs > 0) succeeded.toDouble() / runs else null); put("verifiedRate", if (runs > 0) verified.toDouble() / runs else null)
            put("states", states); put("latencyMs", latency(recs.map { it["durationMs"] })); put("tokens", tokens); put("cost", cost)
            put("costPerVerifiedSuccessMinor", if (verified > 0 && cost["complete"] == true) jsRound((cost["amountMinor"] as Double) / verified) else null)
        }
    }

    private fun itemGroup(key: String, items: List<Map<String, Any?>>, extra: Map<String, Any?>): Map<String, Any?> {
        val failures = items.count { it["outcome"] in FAILED_OUTCOMES }
        val cost = moneyOf(items.map { MoneyItem(it["costMinor"], it["currency"], it["costState"] == "priced" || it["costState"] == "free") })
        return linkedMapOf<String, Any?>("key" to key).apply {
            putAll(extra)
            put("runs", items.map { it["runId"] }.toSet().size); put("attempts", items.size)
            put("succeeded", items.count { it["outcome"] == "SUCCEEDED" }); put("failures", failures); put("retries", items.count { it["outcome"] == "RETRIED" })
            put("latencyMs", latency(items.map { it["latencyMs"] }))
            put("tokensIn", items.sumOf { (it["tokensIn"] as? Number)?.toDouble() ?: 0.0 }); put("tokensOut", items.sumOf { (it["tokensOut"] as? Number)?.toDouble() ?: 0.0 }); put("cost", cost)
        }
    }

    private val DAY: DateTimeFormatter = DateTimeFormatter.ofPattern("yyyy-MM-dd").withZone(ZoneOffset.UTC)
    private fun dayOf(ms: Any?): String = (ms as? Number)?.let { DAY.format(Instant.ofEpochMilli(it.toLong())) } ?: "unknown"

    /** Aggregate rows over records, sorted by key (runs.js aggregateRuns; `by` one of [AGGREGATE_DIMENSIONS]). */
    fun aggregateRuns(records: List<*>?, by: String = "loop"): List<Map<String, Any?>> {
        val recs = records.orEmpty().filterIsInstance<Map<*, *>>()
        val sortKey = Comparator<Map<String, Any?>> { a, b -> (a["key"] as String).compareTo(b["key"] as String) }
        if (by == "node" || by == "model") {
            val items = recs.flatMap { r -> (r["attempts"] as? List<*>).orEmpty().filterIsInstance<Map<*, *>>().map { a ->
                LinkedHashMap<String, Any?>().apply { for ((k, v) in a) put(k as String, v); put("runId", r["runId"]); put("loopId", r["loopId"]); put("currency", m(m(r["usage"], "cost"), "currency")) } } }
            val groups = LinkedHashMap<String, MutableList<Map<String, Any?>>>()
            for (a in items) groups.getOrPut(if (by == "node") "${Js.toStringValue(a["loopId"])}#${Js.toStringValue(a["nodeId"])}" else (a["model"]?.let { Js.toStringValue(it) } ?: "(unknown model)")) { ArrayList() }.add(a)
            return groups.map { (k, xs) -> itemGroup(k, xs, if (by == "node") linkedMapOf("loopId" to xs[0]["loopId"], "nodeId" to xs[0]["nodeId"]) else linkedMapOf("model" to xs[0]["model"])) }.sortedWith(sortKey)
        }
        val keyOf: (Map<*, *>) -> String = when (by) {
            "loop" -> { r -> (r["loopId"] as? String) ?: "(unknown loop)" }
            "version" -> { r -> "${(r["loopId"] as? String) ?: "(unknown loop)"}@${(r["semanticVersion"] as? String) ?: "?"}" }
            "arm" -> { r -> "${r["experimentId"]?.let { Js.toStringValue(it) } ?: "(none)"}/${r["armId"]?.let { Js.toStringValue(it) } ?: "(none)"}" }
            "day" -> { r -> dayOf(r["endedAtMs"]) }
            else -> throw IllegalArgumentException("aggregateRuns: unknown dimension '$by' (one of ${AGGREGATE_DIMENSIONS.joinToString(", ")})")
        }
        val groups = LinkedHashMap<String, MutableList<Map<*, *>>>()
        for (r in recs) groups.getOrPut(keyOf(r)) { ArrayList() }.add(r)
        return groups.map { (k, xs) ->
            runGroup(k, xs, when (by) {
                "version" -> linkedMapOf("loopId" to xs[0]["loopId"], "semanticVersion" to xs[0]["semanticVersion"])
                "arm" -> linkedMapOf("experimentId" to xs[0]["experimentId"], "armId" to xs[0]["armId"])
                else -> emptyMap()
            })
        }.sortedWith(sortKey)
    }

    /** One CSV cell (RFC 4180; formula-like text gets an apostrophe). */
    fun csvCell(v: Any?): String {
        if (v == null || v === Js.Undefined) return ""
        if (v is Number) return v.toDouble().let { if (it.isFinite()) Js.numberToString(it) else "" }
        if (v is Boolean) return if (v) "true" else "false"
        var s = if (v is Map<*, *> || v is List<*>) Js.stringify(v) else Js.toStringValue(v)
        if (s.isNotEmpty() && s[0] in "=+-@\t\r") s = "'$s"
        return if (s.any { it == '"' || it == ',' || it == '\n' || it == '\r' }) "\"" + s.replace("\"", "\"\"") + "\"" else s
    }
    fun toCsv(header: List<Any?>, rows: List<List<Any?>>): String =
        (listOf(header.joinToString(",") { csvCell(it) }) + rows.map { r -> r.joinToString(",") { csvCell(it) } }).joinToString("\r\n") + "\r\n"

    val RUN_CSV_COLUMNS = listOf("runId", "loopId", "semanticVersion", "semanticDigest", "paramsHash", "experimentId", "armId", "runState", "category", "succeeded", "verified", "startedAtUtc", "endedAtUtc", "durationMs", "steps", "attempts", "retries", "tokensIn", "tokensOut", "tokens", "costMinor", "currency", "costKnown", "unknownCostAttempts", "toolCalls", "rounds", "legacy", "legacyCostMajor")
    private val ISO_MS: DateTimeFormatter = DateTimeFormatter.ofPattern("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'").withZone(ZoneOffset.UTC)
    private fun isoOrNull(ms: Any?): String? = (ms as? Number)?.let { ISO_MS.format(Instant.ofEpochMilli(it.toLong())) }

    /** Records as CSV, one row per run ([RUN_CSV_COLUMNS]). */
    fun exportRunsCsv(records: List<*>?): String = toCsv(RUN_CSV_COLUMNS, records.orEmpty().map { r ->
        val u = m(r, "usage"); val c = m(u, "cost")
        listOf(m(r, "runId"), m(r, "loopId"), m(r, "semanticVersion"), m(r, "semanticDigest"), m(r, "paramsHash"), m(r, "experimentId"), m(r, "armId"), m(r, "runState"), m(r, "category"), m(r, "succeeded"), m(r, "verified"),
            isoOrNull(m(r, "startedAtMs")), isoOrNull(m(r, "endedAtMs")), m(r, "durationMs"), m(u, "steps"), m(u, "attempts"), m(u, "retries"), m(u, "tokensIn"), m(u, "tokensOut"), m(u, "tokens"),
            m(c, "amountMinor"), m(c, "currency"), m(c, "known"), m(c, "unknownAttempts"), m(u, "toolCalls"), m(u, "rounds"), Js.truthy(m(r, "legacy")), m(c, "legacyMajor"))
    })
}
