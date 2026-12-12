package com.asystemofcells.loop.engine

/**
 * The ledger projection and the run log (port of web/loop-engine/ledger.js; Kotlin GraphRunLedger / GraphRunLog
 * semantics). Results and rows are JSON-shaped maps so they read the same on both surfaces; Fonebrew's
 * LedgerEntry / MessageNode adapters stay app-side.
 */
object Ledger {

    private val TIER_OF_STEP = mapOf("cloud" to "CLOUD", "on-device" to "ON_DEVICE")
    private fun long(x: Any?): Long? = (x as? Number)?.toDouble()?.toLong()
    private fun nn(x: Long?): Long = maxOf(0L, x ?: 0L)

    /** One row per completed step (correlated with [treeNodes]: objective root first), then one per charged attempt that
     *  did not become a step. A typed-tool step is a tool row; a placeholder price is never measured. */
    fun toLedgerEntries(
        result: Map<*, *>,
        treeNodes: List<Map<String, Any?>>,
        runId: String,
        loopId: String? = null,
        projectId: String? = null,
        timestampMillis: Long = 0,
        pricingBook: Pricing.PricingBook = Pricing.PricingBook(),
        resolveTokenizerId: (String?) -> String? = { it },
    ): List<Map<String, Any?>> {
        val stepNodes = treeNodes.drop(1)
        val currency = result["currency"] as String?
        fun base(nodeId: String): LinkedHashMap<String, Any?> = linkedMapOf(
            "timestampMillis" to timestampMillis, "projectId" to projectId, "chatId" to runId, "nodeId" to nodeId, "surface" to "loop", "loopId" to loopId, "currency" to currency,
        )
        val rows = ArrayList<Map<String, Any?>>()
        (result["steps"] as List<*>).forEachIndexed { i, s ->
            val step = s as Map<*, *>
            val rowId = stepNodes.getOrNull(i)?.get("id") as String? ?: "$runId:${Js.toStringValue(step["index"])}"
            if (step["category"] == "TYPED_TOOL") {
                val hosts = (step["hosts"] as? List<*>).orEmpty().map { Js.toStringValue(it) }
                val measured = if (step["costState"] == "priced") long(step["costMinor"]) ?: 0 else 0
                rows.add(base(rowId).apply {
                    put("model", "tool:${Js.toStringValue(step["toolId"] ?: step["nodeId"])}${if (hosts.isNotEmpty()) "@" + hosts.joinToString(",") else ""}")
                    put("provider", if (hosts.isNotEmpty()) "network" else "tool"); put("tier", "ON_DEVICE"); put("inputTokens", 0L); put("outputTokens", 0L)
                    put("estCostMinor", measured); put("measuredCostMinor", measured); if (step["costState"] == "priced") put("measuredCostMicro", stepMicro(step))
                    put("costSource", if (step["costState"] == "priced") "measured" else "free")
                    put("latencyMs", nn(long(step["durationMs"]))); put("estimated", false); put("status", "COMPLETE"); put("attempt", long(step["attempt"]) ?: 1L)
                })
                return@forEachIndexed
            }
            val tier = TIER_OF_STEP[step["tier"]] ?: "UNKNOWN"
            var est = 0L; var measured = 0L
            val costSource: String
            if (step["costState"] == "priced") { est = long(step["costMinor"]) ?: 0; measured = est; costSource = "measured" }
            else if (step["costState"] == "free" || tier == "ON_DEVICE") costSource = "free"
            else if (tier == "CLOUD") {
                val tid = resolveTokenizerId(step["model"] as String?)
                val src = if (tid != null) pricingBook.sourceFor(tid) else "on-device"
                est = if (src == "on-device") 0 else Pricing.moneyMinor(long(step["tokensIn"]) ?: 0, long(step["tokensOut"]) ?: 0, pricingBook.priceFor(tid!!))
                costSource = when (src) { "explicit" -> "explicit"; "placeholder" -> "placeholder"; else -> "unknown" }
            } else costSource = "unknown"
            rows.add(base(rowId).apply {
                put("model", step["model"] ?: step["role"])
                put("provider", step["provider"] ?: when (tier) { "ON_DEVICE" -> "on-device"; "CLOUD" -> "cloud"; else -> "unknown" })
                put("tier", tier); put("inputTokens", nn(long(step["tokensIn"]))); put("outputTokens", nn(long(step["tokensOut"])))
                put("estCostMinor", maxOf(0L, est)); put("measuredCostMinor", maxOf(0L, measured)); if (step["costState"] == "priced") put("measuredCostMicro", stepMicro(step))
                put("costSource", costSource)
                put("latencyMs", nn(long(step["durationMs"]))); put("estimated", step["estimated"]); put("status", "COMPLETE"); put("attempt", long(step["attempt"]) ?: 1L)
            })
        }
        for (cc in (result["attemptCharges"] as? List<*>).orEmpty()) {
            val c = cc as Map<*, *>
            if (c["stepIndex"] != null) continue
            val cost = c["cost"] as? Map<*, *>
            val priced = cost?.get("state") == "priced"
            val tier = TIER_OF_STEP[c["tier"]] ?: if (c["category"] == "TYPED_TOOL") "ON_DEVICE" else "UNKNOWN"
            val minor = if (priced) long(cost!!["minor"]) ?: 0 else 0
            rows.add(base("$runId:attempt:${Js.toStringValue(c["nodeId"])}:${long(c["attemptNumber"]) ?: 0}${if (c["late"] == true) ":late" else ""}").apply {
                put("model", c["model"] ?: c["nodeId"])
                put("provider", c["provider"] ?: when (tier) { "ON_DEVICE" -> "on-device"; "CLOUD" -> "cloud"; else -> "unknown" })
                put("tier", tier); put("inputTokens", nn(long(c["tokensIn"]))); put("outputTokens", nn(long(c["tokensOut"])))
                put("estCostMinor", minor); put("measuredCostMinor", minor)
                if (priced) put("measuredCostMicro", Budget.costMicroOf(Pricing.StepCost("priced", minor = minor, micro = long(cost!!["micro"]))))
                put("costSource", if (priced) "measured" else if (cost?.get("state") == "free") "free" else "unknown")
                put("latencyMs", 0L); put("estimated", null)
                put("status", when (c["outcome"]) { "RETRIED" -> "RETRIED"; "TIMED_OUT" -> "TIMED_OUT"; else -> "FAILED" })
                put("attempt", long(c["attemptNumber"]))
            })
        }
        return rows
    }

    /** The exact micro-minor amount of a priced step (its costMicro, else its costMinor). */
    private fun stepMicro(step: Map<*, *>): Long = Budget.costMicroOf(Pricing.StepCost("priced", minor = long(step["costMinor"]) ?: 0, micro = long(step["costMicro"])))

    /** Measured money over ledger rows: the CEILING of the exact micro-minor sum (rows without measuredCostMicro count
     *  their measuredCostMinor), so it equals the runner's totalCostMinor (ledger.js measuredTotalMinor). */
    fun measuredTotalMinor(rows: List<Map<String, Any?>>): Long = Budget.microToMinor(rows.sumOf {
        val minor = (it["measuredCostMinor"] as? Number)?.toLong() ?: 0L
        val micro = (it["measuredCostMicro"] as? Number)?.toLong()
        if (micro != null && Budget.microToMinor(micro) == minor) micro else minor * Budget.MICRO_PER_MINOR
    })

    const val TAG_RUN = "loopRunId"
    const val TAG_LOOP = "loopId"
    const val TAG_ROLE = "nodeRole"
    const val TAG_STEP = "stepIndex"
    const val TAG_NODE = "nodeId"
    const val TAG_STOPPED = "stoppedBecause"
    /** Read aliases (owner decision D3: emit nodeId, read nodeId and Kotlin's bpmnNodeId). */
    val TAG_READ_ALIASES: Map<String, List<String>> = mapOf(TAG_NODE to listOf("nodeId", "bpmnNodeId"))

    fun readTag(metadata: Map<*, *>?, tag: String): Any? {
        if (metadata == null) return null
        for (k in TAG_READ_ALIASES[tag] ?: listOf(tag)) if (metadata.containsKey(k)) return metadata[k]
        return null
    }

    /** Detached sub-tree: objective root (parentId null) then one assistant node per step, chained in order. */
    fun toTreeNodes(objective: String, result: Map<*, *>, loopRunId: String, loopId: String? = null, now: Long = 0, idGen: () -> String): List<Map<String, Any?>> {
        fun tag(role: Any?, vararg extra: Pair<String, Any?>): Map<String, Any?> = LinkedHashMap<String, Any?>().apply {
            put(TAG_RUN, loopRunId); if (loopId != null) put(TAG_LOOP, loopId); put(TAG_ROLE, role); extra.forEach { put(it.first, it.second) }
        }
        val nodes = ArrayList<Map<String, Any?>>()
        val rootId = idGen()
        nodes.add(linkedMapOf("id" to rootId, "parentId" to null, "role" to "user", "content" to objective, "createdAt" to now, "metadata" to tag("objective", TAG_STOPPED to result["stoppedBecause"])))
        var parent = rootId
        for (s in (result["steps"] as List<*>)) {
            val step = s as Map<*, *>
            val id = idGen()
            val out = step["output"]
            nodes.add(linkedMapOf(
                "id" to id, "parentId" to parent, "role" to "assistant", "content" to (out as? String ?: Js.stringify(out)), "modelId" to step["model"], "createdAt" to now,
                "metadata" to tag(step["role"], TAG_STEP to Js.toStringValue(step["index"]), TAG_NODE to step["nodeId"]),
            ))
            parent = id
        }
        return nodes
    }
}
