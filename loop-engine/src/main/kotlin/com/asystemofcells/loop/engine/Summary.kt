package com.asystemofcells.loop.engine

import com.asystemofcells.loop.canon.Canonical
import com.asystemofcells.loop.canon.Digest
import java.time.Instant
import java.time.temporal.ChronoUnit

/**
 * LoopRunSummary (loop-run-summary.schema.json; LOOP_RESULT_SHARING_CONTRACT §3-§5, §8; analytics-11): a port of
 * web/loop-engine/summary.js. Built from the allowlist only; nothing on the §5 denylist (prompts, outputs, objective,
 * parameters, paths, hosts, error text) can reach it. The rules (node states, the local/cloud ratio, D2 money,
 * bucketing) are documented in summary.js and give the same values here.
 */
object Summary {

    const val SUMMARY_SCHEMA_VERSION = "1.0.0"
    const val RATIO_VERSION = "asoc-loop-engine.attempt-tier.1"
    const val BUCKETING_VERSION = "asoc-loop-engine.share-ranges.1"

    class SummaryError(val code: String, message: String) : RuntimeException(message)

    val SUMMARY_DETAIL = mapOf(
        "VALIDATION_FAILURE" to "The run did not pass preflight.",
        "CANCELLATION_REQUESTED" to "The run was cancelled.",
        "CANCELLATION_TARGET_UNCONFIRMED" to "The run was cancelled; an in-flight side effect could not be confirmed stopped.",
        "BUDGET_STEPS_EXHAUSTED" to "The step budget ran out.",
        "BUDGET_WALL_CLOCK_EXHAUSTED" to "The wall-clock budget ran out.",
        "BUDGET_TOKENS_EXHAUSTED" to "The token budget ran out.",
        "BUDGET_COST_EXHAUSTED" to "The money budget ran out or the cost could not be known.",
        "BUDGET_TOOL_CALLS_EXHAUSTED" to "The tool-call budget ran out.",
        "POLICY_BOUNDARY" to "The run stopped at a policy boundary.",
        "ALL_REQUIRED_VERIFIERS_PASSED" to "Every required verifier passed.",
        "REQUIRED_VERIFIER_INCOMPLETE" to "The run ended without complete verification.",
        "NODE_FAILURE_NO_SIDE_EFFECTS" to "A node failed; no side effects are possible.",
        "NODE_FAILURE_SIDE_EFFECTS_POSSIBLE" to "A node failed after side effects may have been applied.",
        "SIDE_EFFECT_OUTCOME_UNCONFIRMED" to "A side effect could not be confirmed.",
    )

    private val capabilityCategory: Map<Any?, Any?> by lazy {
        ((JsonSchema.resource("registries/capability-ids.v1.json") as Map<*, *>)["capabilities"] as? List<*>).orEmpty().filterIsInstance<Map<*, *>>().associate { it["id"] to it["category"] }
    }
    private val categoryOrder: List<Any?> by lazy {
        (((JsonSchema.loopRunSummarySchema["\$defs"] as Map<*, *>)["CapabilityCategory"] as Map<*, *>)["enum"] as List<*>)
    }

    private fun m(o: Any?, k: String): Any? = Js.member(o, k).let { if (it === Js.Undefined) null else it }

    fun definitionPackageDigest(def: Any?): Map<String, Any?> {
        val d = Digest.packageContentDigest(listOf(Digest.PackageFile("definition.json", Canonical.canonicalize(def))))
        return linkedMapOf("algorithm" to d.algorithm, "digestHex" to d.digestHex, "byteLength" to d.byteLength.toLong())
    }

    /**
     * LoopRunSummary of a terminal run ([out] an execute() result, [def] its definition). [isPublished] is the host's
     * answer from the real listing state; only `true` discloses node IDs. Throws [SummaryError] NOT_TERMINAL,
     * NO_RELEASE_IDENTITY, COST_UNKNOWN, COST_NOT_USD or SCHEMA.
     */
    fun summarizeRun(
        out: LoopRunDriver.Outcome?, def: Map<*, *>?, isPublished: ((Any?, Any?) -> Boolean)? = null, packageContentDigest: Map<*, *>? = null,
        summaryId: String? = null, producedAtUtc: String? = null, engineVersion: String? = null, scanState: String? = null,
    ): Map<String, Any?> {
        val run = out?.run
        val res = out?.result
        if (run == null || !States.isTerminal(run["runState"] as String?)) throw SummaryError("NOT_TERMINAL", "a LoopRunSummary needs a terminal run (state ${run?.get("runState") ?: "none"})")
        if (!Js.truthy(m(def, "loopId")) || !Js.truthy(m(def, "semanticVersion"))) throw SummaryError("NO_RELEASE_IDENTITY", "the definition has no loopId / semanticVersion")
        def!!
        val published = isPublished?.invoke(def["loopId"], def["semanticVersion"]) == true

        val last = LinkedHashMap<Any?, Any?>()
        for (a in (run["nodeAttempts"] as? List<*>).orEmpty().filterIsInstance<Map<*, *>>()) { last.remove(a["nodeId"]); last[a["nodeId"]] = a["outcome"] }
        val counts = LinkedHashMap<Any?, Int>()
        for (o in last.values) counts[o] = (counts[o] ?: 0) + 1
        val nodeOutcomeCounts = listOf("SUCCEEDED", "FAILED", "RETRIED", "SKIPPED", "TIMED_OUT").filter { counts.containsKey(it) }.map { linkedMapOf("outcome" to it, "count" to counts[it]!!.toLong()) }

        val usage = run["usage"] as? Map<*, *>
        val cost = usage?.get("cost") as? Map<*, *>
        var aggregateCostUsd: Any = 0L
        if (cost != null && Js.truthy(cost["unknown"])) throw SummaryError("COST_UNKNOWN", "the run's cost is unknown (${cost["reason"] ?: "unmeasured"}): no honest aggregateCostUsd")
        if (cost != null && Js.truthy(cost["amountMinor"])) {
            if (cost["currency"] != "USD") throw SummaryError("COST_NOT_USD", "the run spent ${Js.toStringValue(cost["amountMinor"])} minor units of ${cost["currency"] ?: "an unknown currency"}; aggregateCostUsd is never converted (owner decision D2)")
            aggregateCostUsd = (cost["amountMinor"] as Number).toDouble() / 100
        }
        // the same figure in integer minor units (D2 amendment, w2fix-b): the authority; aggregateCostUsd is derived from it
        val aggregateCost = linkedMapOf<String, Any?>("amountMinor" to (Budget.safeInt(cost?.get("amountMinor")) ?: 0L), "currency" to "USD")
        val tokens = ((usage?.get("tokensIn") as? Number)?.toLong() ?: 0L) + ((usage?.get("tokensOut") as? Number)?.toLong() ?: 0L)

        val ts = (res?.usage?.get("tierSplit") ?: usage?.get("tierSplit")) as? Map<*, *>
        val local = ((ts?.get("on-device") as? Map<*, *>)?.get("attempts") as? Number)?.toDouble() ?: 0.0
        val remote = ((ts?.get("cloud") as? Map<*, *>)?.get("attempts") as? Number)?.toDouble() ?: 0.0
        val ratio = if (local + remote > 0) linkedMapOf<String, Any?>("computed" to true, "ratioVersion" to RATIO_VERSION, "localFraction" to local / (local + remote), "remoteFraction" to 1 - local / (local + remote), "ciFraction" to 0L)
            else linkedMapOf<String, Any?>("computed" to false, "ratioVersion" to RATIO_VERSION, "localFraction" to null, "remoteFraction" to null, "ciFraction" to null)

        val ids = LinkedHashSet<Any?>((def["requiredCapabilities"] as? List<*>).orEmpty())
        val byId = (def["nodes"] as? List<*>).orEmpty().filterIsInstance<Map<*, *>>().associateBy { it["nodeId"] }
        for (nodeId in last.keys) ids.addAll((byId[nodeId]?.get("requestedCapabilities") as? List<*>).orEmpty())
        val cats = ids.mapNotNull { capabilityCategory[it] }.toSet()

        val created = Runs.msOf(run["createdAtUtc"]); val updated = Runs.msOf(run["updatedAtUtc"])
        val durationMs = res?.elapsedMs ?: if (created != null && updated != null) updated - created else 0L
        val category = (run["terminalReason"] as? Map<*, *>)?.get("category")
        val summary = linkedMapOf<String, Any?>(
            "schemaVersion" to SUMMARY_SCHEMA_VERSION,
            "summaryId" to (summaryId ?: "summary_${run["runId"]}"),
            "sourceRunRef" to linkedMapOf("objectId" to run["runId"]),
            "releaseIdentity" to linkedMapOf("loopId" to def["loopId"], "semanticVersion" to def["semanticVersion"], "packageContentDigest" to (packageContentDigest?.let(::pickIntegrity) ?: definitionPackageDigest(def))),
            "engineVersion" to (engineVersion ?: ENGINE_VERSION),
            "terminalState" to run["runState"],
            "terminalReason" to linkedMapOf("category" to category, "detail" to (SUMMARY_DETAIL[category] ?: "The run ended.")),
            "nodeStateSummary" to linkedMapOf("publishedLoop" to published, "totalNodeCount" to last.size.toLong(), "nodeOutcomeCounts" to nodeOutcomeCounts, "nodeIds" to (if (published) last.keys.toList() else emptyList())),
            "durationSeconds" to maxOf(0L, durationMs).toDouble() / 1000,
            "retryCount" to Runs.retryCount(out).toLong(),
            "aggregateCostUsd" to aggregateCostUsd,
            "aggregateCost" to aggregateCost,
            "aggregateTokens" to tokens,
            "localCloudRatio" to ratio,
            "capabilityCategories" to categoryOrder.filter { it in cats },
            "scanState" to (scanState ?: "NOT_YET_SCANNED"),
            "verificationClaim" to null,
            "producedAtUtc" to (producedAtUtc ?: Instant.now().truncatedTo(ChronoUnit.SECONDS).toString()),
        )
        val problems = checkSummary(summary) { _, _ -> published }
        if (problems.isNotEmpty()) throw SummaryError("SCHEMA", "summary failed its own checks: " + problems.joinToString("; ") { "${it["code"]} ${it["path"] ?: ""} ${it["message"]}" })
        return summary
    }

    private fun pickIntegrity(d: Map<*, *>): Map<String, Any?> {
        val bl = d["byteLength"]
        if (d["algorithm"] == null || d["digestHex"] !is String || !(bl is Number && bl.toDouble() == Math.floor(bl.toDouble()))) throw SummaryError("NO_RELEASE_IDENTITY", "packageContentDigest must be an IntegrityRef { algorithm, digestHex, byteLength }")
        return linkedMapOf("algorithm" to d["algorithm"], "digestHex" to d["digestHex"], "byteLength" to bl)
    }

    /** Schema problems plus the cross-field rules (summary.js checkSummary); [] = clean. */
    fun checkSummary(summary: Any?, isPublished: ((Any?, Any?) -> Boolean)? = null): List<Map<String, Any?>> {
        val out = ArrayList<Map<String, Any?>>()
        for (e in JsonSchema.validate(JsonSchema.loopRunSummarySchema, summary)) out.add(linkedMapOf("code" to "schema", "path" to e.path, "message" to e.message))
        val ns = m(summary, "nodeStateSummary")
        val counts = m(ns, "nodeOutcomeCounts")
        fun isInt(x: Any?) = x is Number && x.toDouble().let { it.isFinite() && it == Math.floor(it) }
        if (ns != null && counts is List<*>) {
            val sum = counts.sumOf { x -> m(x, "count").let { if (isInt(it)) (it as Number).toDouble() else 0.0 } }
            val total = m(ns, "totalNodeCount")
            if (isInt(total) && sum > (total as Number).toDouble()) out.add(linkedMapOf("code" to "node-counts-exceed-total", "path" to "/nodeStateSummary", "message" to "outcome counts sum to ${Js.numberToString(sum)}, above totalNodeCount ${Js.toStringValue(total)}"))
        }
        if (isPublished != null && m(ns, "publishedLoop") == true) {
            val ri = m(summary, "releaseIdentity")
            if (!isPublished(m(ri, "loopId"), m(ri, "semanticVersion"))) out.add(linkedMapOf("code" to "published-claim-unconfirmed", "path" to "/nodeStateSummary/publishedLoop", "message" to "publishedLoop is true but ${Js.toStringValue(m(ri, "loopId"))}@${Js.toStringValue(m(ri, "semanticVersion"))} is not a published release; node IDs must not be disclosed"))
        }
        return out
    }

    // ───────── bucketing (result-share stage, §4)

    private val DURATION_BOUNDS = listOf(10.0, 60.0, 300.0, 1800.0, 7200.0)
    private val DURATION_NAMES = listOf("UNDER_10_SECONDS", "TEN_SECONDS_TO_ONE_MINUTE", "ONE_TO_FIVE_MINUTES", "FIVE_TO_THIRTY_MINUTES", "THIRTY_MINUTES_TO_TWO_HOURS", "OVER_TWO_HOURS")
    fun bucketDuration(seconds: Double): String { val x = maxOf(0.0, seconds); for (i in DURATION_BOUNDS.indices.reversed()) if (x >= DURATION_BOUNDS[i]) return DURATION_NAMES[i + 1]; return DURATION_NAMES[0] }
    fun bucketRetries(n: Double) = if (n <= 0) "ZERO" else if (n <= 2) "ONE_TO_TWO" else if (n <= 5) "THREE_TO_FIVE" else if (n <= 10) "SIX_TO_TEN" else "OVER_TEN"
    fun bucketNodeCount(n: Double) = if (n <= 0) "ZERO" else if (n <= 5) "ONE_TO_FIVE" else if (n <= 20) "SIX_TO_TWENTY" else if (n <= 50) "TWENTY_ONE_TO_FIFTY" else "OVER_FIFTY"
    fun bucketTokens(n: Double) = if (n <= 0) "ZERO" else if (n < 1000) "UNDER_ONE_THOUSAND" else if (n < 10000) "ONE_THOUSAND_TO_TEN_THOUSAND" else if (n < 100000) "TEN_THOUSAND_TO_ONE_HUNDRED_THOUSAND" else if (n < 1000000) "ONE_HUNDRED_THOUSAND_TO_ONE_MILLION" else "OVER_ONE_MILLION"
    /** USD cents (summary.js bucketCostMinor). */
    fun bucketCostMinor(cents: Long): String = bucketCostUsd(maxOf(0L, cents).toDouble() / 100)
    fun bucketCostUsd(usd: Double): String {
        val x = Runs.jsRound(maxOf(0.0, usd) * 10000)
        return if (x == 0L) "ZERO" else if (x < 100) "UNDER_ONE_CENT" else if (x < 1000) "ONE_CENT_TO_TEN_CENTS" else if (x < 10000) "TEN_CENTS_TO_ONE_DOLLAR" else if (x < 100000) "ONE_TO_TEN_DOLLARS" else "OVER_TEN_DOLLARS"
    }

    private fun d(x: Any?): Double = Js.toNumber(x)

    /** The bucketed fields a LoopResultShare carries for this summary. */
    fun bucketSummary(summary: Map<*, *>): Map<String, Any?> {
        val ns = summary["nodeStateSummary"] as Map<*, *>
        return linkedMapOf(
            "bucketingVersion" to BUCKETING_VERSION,
            "durationBucket" to bucketDuration(d(summary["durationSeconds"])),
            "retryCountBucket" to bucketRetries(d(summary["retryCount"])),
            "aggregateCostBucket" to (Budget.safeInt(m(summary["aggregateCost"], "amountMinor"))?.let(::bucketCostMinor) ?: bucketCostUsd(d(summary["aggregateCostUsd"]))),
            "aggregateTokensBucket" to bucketTokens(d(summary["aggregateTokens"])),
            "nodeStateSummary" to linkedMapOf(
                "publishedLoop" to ns["publishedLoop"], "totalNodeCountBucket" to bucketNodeCount(d(ns["totalNodeCount"])),
                "nodeOutcomeCountBuckets" to (ns["nodeOutcomeCounts"] as? List<*>).orEmpty().map { x -> linkedMapOf("outcome" to m(x, "outcome"), "countBucket" to bucketNodeCount(d(m(x, "count")))) },
                "nodeIds" to (if (Js.truthy(ns["publishedLoop"])) (ns["nodeIds"] as? List<*>).orEmpty().toList() else emptyList()),
            ),
        )
    }
}
