package com.asystemofcells.loop.engine

/**
 * Bounded subloops (WP-14; runtime-11; §17). Port of web/loop-engine/subloop.js: depth limits, child resolution with
 * package-digest pinning, non-transitive authority, the budget carve, input/output and terminal-state mappings.
 */
object Subloop {
    const val MAX_SUBLOOP_DEPTH = 8
    private val AUTHORITY_RUNGS = listOf("OBSERVE", "READ", "PROPOSE", "MODIFY_DRAFT", "EXECUTE_REVERSIBLE", "EXECUTE_EXTERNAL", "EXECUTE_DESTRUCTIVE", "PUBLISH_OR_RELEASE")
    private val SIDE_EFFECT_ORDER = listOf("NONE", "REVERSIBLE_LOCAL", "PERSISTENT_LOCAL", "EXTERNAL_VISIBLE", "DESTRUCTIVE")
    private val FAILURE_STATES = setOf("STOPPED_BUDGET", "STOPPED_POLICY", "FAILED_SAFE", "FAILED_SIDE_EFFECTS_POSSIBLE", "TARGET_STATE_UNKNOWN", "CANCELLED")
    private val UNMAPPABLE = setOf("FAILED_SIDE_EFFECTS_POSSIBLE", "TARGET_STATE_UNKNOWN", "CANCELLED")

    fun isSubloopNode(node: Map<*, *>?) = node?.get("category") == "BOUNDED_SUBLOOP"

    fun subloopRefOf(node: Map<*, *>): Map<String, Any?> {
        val impl = node["implementation"] as? Map<*, *> ?: emptyMap<String, Any?>()
        val kind = impl["kind"] as String?
        fun s(k: String) = (impl[k] as? String)?.ifEmpty { null }
        val ref = if (kind == "REFERENCED_SUBLOOP") s("referencedLoopId") ?: s("subloopDefinitionRef") else s("subloopDefinitionRef") ?: s("referencedLoopId")
        return linkedMapOf("ref" to ref, "kind" to kind, "loopId" to s("referencedLoopId"), "semanticVersion" to s("referencedSemanticVersion"), "packageDigest" to s("referencedPackageDigest"))
    }

    fun depthLimitFor(node: Map<*, *>, inherited: Int = Int.MAX_VALUE): Int {
        val m = (node["maxRecursionDepth"] as? Number)?.toDouble()
        val own = if (m != null && m == Math.floor(m) && m >= 1) m.toInt() else MAX_SUBLOOP_DEPTH
        return minOf(own, inherited, MAX_SUBLOOP_DEPTH)
    }

    /** (definition, ref) or null when the resolver does not know the child. */
    suspend fun resolveChild(resolver: (suspend (String, Map<String, Any?>) -> Any?)?, node: Map<*, *>, depth: Int): Pair<Map<*, *>, String>? {
        val r = subloopRefOf(node)
        val ref = r["ref"] as String?
        if (resolver == null || ref == null) return null
        val got = resolver(ref, linkedMapOf("nodeId" to node["nodeId"], "kind" to r["kind"], "loopId" to r["loopId"], "semanticVersion" to r["semanticVersion"], "packageDigest" to r["packageDigest"], "depth" to depth)) ?: return null
        val wrapped = got is Map<*, *> && got["definition"] is Map<*, *>
        val definition = if (wrapped) (got as Map<*, *>)["definition"] as Map<*, *> else got as? Map<*, *>
        if (definition == null || definition["nodes"] !is List<*>) throw SubloopError("subloop '$ref' at '${node["nodeId"]}' did not resolve to a loop definition", "SUBLOOP_UNRESOLVED")
        val pin = r["packageDigest"] as String?
        if (r["kind"] == "REFERENCED_SUBLOOP" && pin != null) {
            val pd = if (wrapped) (got as Map<*, *>)["packageDigest"] as String? else null
            if (pd != pin) throw SubloopError("subloop '$ref' at '${node["nodeId"]}' is pinned to $pin, the resolver gave ${pd ?: "no package digest"}", "SUBLOOP_DIGEST", "STOPPED_POLICY")
        }
        return definition to ref
    }

    fun checkChild(node: Map<*, *>, child: Map<*, *>) {
        val report = Validate.validateDefinition(child)
        if (!report.valid) {
            val errs = report.findings.filter { it.severity == "ERROR" }.take(3).map { "${it.code}: ${it.message}" }
            throw SubloopError("subloop at '${node["nodeId"]}' is not a valid loop definition: ${errs.joinToString("; ")}", "SUBLOOP_INVALID")
        }
        val caps = (node["requestedCapabilities"] as? List<*>).orEmpty().toSet()
        val rung = AUTHORITY_RUNGS.indexOf(node["authorityClass"])
        val effect = SIDE_EFFECT_ORDER.indexOf((node["sideEffectClass"] as? String)?.ifEmpty { null } ?: "NONE")
        for (n in GraphRunner.maps(child["nodes"])) {
            val extra = (n["requestedCapabilities"] as? List<*>).orEmpty().filter { it !in caps }
            if (extra.isNotEmpty()) throw SubloopError("subloop at '${node["nodeId"]}': child node '${n["nodeId"]}' requests ${extra.joinToString(", ")}, which the subloop node does not (authority is not inherited)", "SUBLOOP_AUTHORITY", "STOPPED_POLICY")
            if (rung >= 0 && AUTHORITY_RUNGS.indexOf(n["authorityClass"]) > rung) throw SubloopError("subloop at '${node["nodeId"]}': child node '${n["nodeId"]}' needs authority ${n["authorityClass"]}, above the subloop node's ${node["authorityClass"]}", "SUBLOOP_AUTHORITY", "STOPPED_POLICY")
            if (SIDE_EFFECT_ORDER.indexOf((n["sideEffectClass"] as? String)?.ifEmpty { null } ?: "NONE") > effect) throw SubloopError("subloop at '${node["nodeId"]}': child node '${n["nodeId"]}' is ${n["sideEffectClass"]}, above the subloop node's ${(node["sideEffectClass"] as? String)?.ifEmpty { null } ?: "NONE"}", "SUBLOOP_AUTHORITY", "STOPPED_POLICY")
        }
    }

    private fun minN(a: Long?, b: Long?) = if (a == null) b else if (b == null) a else minOf(a, b)
    private fun intOf(x: Any?) = (x as? Number)?.toDouble()?.takeIf { it == Math.floor(it) && !it.isInfinite() }?.toLong()

    /** The child's run budget override; {"refused": reason} when the currencies differ under a money cap. */
    fun childBudget(node: Map<*, *>, child: Map<*, *>, remaining: Map<String, Any?>, parentCurrency: String?): MutableMap<String, Any?> {
        val share = ((node["subloop"] as? Map<*, *>)?.get("budget") as? Map<*, *>) ?: emptyMap<String, Any?>()
        val childCurrency = Budget.budgetCostOf(child)?.currency
        fun rem(k: String) = (remaining[k] as? Number)?.toLong()
        if (rem("costMinor") != null && childCurrency != null && parentCurrency != null && childCurrency != parentCurrency) {
            return linkedMapOf("refused" to "the child's money budget is in $childCurrency, the parent's in $parentCurrency; there is no exchange rate")
        }
        val ws = (share["wallClockSeconds"] as? Number)?.toDouble()?.takeIf { !it.isInfinite() && !it.isNaN() && it > 0 }?.let { (it * 1000).toLong() }
        val o = linkedMapOf<String, Any?>(
            "maxSteps" to minN(intOf(share["steps"]), rem("steps")), "maxTokensTotal" to minN(intOf(share["tokens"]), rem("tokens")),
            "maxCostMinor" to minN(Budget.safeInt(share["costMinor"]), rem("costMinor")), "maxToolCalls" to minN(intOf(share["toolCalls"]), rem("toolCalls")),
            "maxWallMs" to minN(ws, rem("wallMs")), "currency" to parentCurrency,
        )
        o.entries.removeIf { it.value == null }
        return o
    }

    fun childInput(node: Map<*, *>, parentObjective: String, parentParams: Map<String, Any?>): Pair<String, Map<String, Any?>> {
        val m = node["subloop"] as? Map<*, *> ?: emptyMap<String, Any?>()
        val objective = (m["objective"] as? String)?.let { Params.substitute(it, parentParams) } ?: parentObjective
        val p = m["params"] as? Map<*, *> ?: return objective to parentParams
        return objective to p.entries.associate { (k, v) -> k as String to (if (v is String) Params.substitute(v, parentParams) else v) }
    }

    fun childOutput(node: Map<*, *>, result: GraphRunner.Result): Any? =
        if ((node["subloop"] as? Map<*, *>)?.get("output") == "outputs") LinkedHashMap(result.outputs) else result.finalOutput

    fun childTerminalState(def: Map<*, *>, result: GraphRunner.Result): String {
        val stop = result.stop
        return when (stop["kind"]) {
            "end" -> {
                val v = Validate.evaluateVerification(def, result.verifierResults)
                val vp = def["verificationPolicy"] as? Map<*, *>
                if (v.allPassed) "SUCCEEDED_VERIFIED"
                else if (Js.truthy(vp?.get("requireVerificationForSuccess")) && (def["terminalStateMapping"] as? Map<*, *>)?.get("unverifiedSuccessAllowed") == false) "FAILED_SAFE"
                else "SUCCEEDED_UNVERIFIED"
            }
            "budget", "cap" -> "STOPPED_BUDGET"
            "policy" -> "STOPPED_POLICY"
            "cancelled" -> (stop["inFlight"] as? Map<*, *>).let { f -> if (f != null && f["settled"] == false && f["sideEffectClass"] in GraphRunner.EXTERNAL_SIDE_EFFECTS) "TARGET_STATE_UNKNOWN" else "CANCELLED" }
            "failure" -> (stop["state"] as String?) ?: "FAILED_SAFE"
            else -> "FAILED_SAFE"
        }
    }

    fun mapChildState(node: Map<*, *>, state: String): String? {
        val success = state == "SUCCEEDED_VERIFIED" || state == "SUCCEEDED_UNVERIFIED"
        val declared = ((node["subloop"] as? Map<*, *>)?.get("terminalStateMapping") as? Map<*, *>)?.get(state) as? String
        if (state !in UNMAPPABLE && (declared == "SUCCEEDED" || declared in FAILURE_STATES)) return declared
        if (success) return "SUCCEEDED"
        if (state == "FAILED_SAFE") return null
        return state
    }

    /** The child's totals over EVERY attempt (its usage meter: failed and retried attempts included), not only its
     *  completed steps; money carries the exact micro-minor amount (subloop.js childUsage). */
    fun childUsage(result: GraphRunner.Result): Map<String, Any?> {
        val u = LinkedHashMap<String, Any?>()
        ((result.usage["tokensIn"] as? Number)?.toLong() ?: result.totalTokensIn)?.let { u["tokensIn"] = it }
        ((result.usage["tokensOut"] as? Number)?.toLong() ?: result.totalTokensOut)?.let { u["tokensOut"] = it }
        u["toolCalls"] = result.toolCalls
        @Suppress("UNCHECKED_CAST")
        val split = result.usage["tierSplit"] as? Map<String, Map<String, Long>>
        if (split != null) {
            val used = listOf("cloud", "on-device", "unknown").filter { (split[it]?.get("attempts") ?: 0) > 0 }
            if (used.size == 1 && used[0] != "unknown") u["tier"] = used[0]
        }
        (result.usage["tokensUnknown"] as? String)?.let { u["usageInvalid"] = "subloop: $it" }
        (result.usage["toolCallsUnknown"] as? String)?.let { u["toolCallsInvalid"] = "subloop: $it"; if (u["usageInvalid"] == null) u["usageInvalid"] = u["toolCallsInvalid"] }
        if (result.costUnknown != null) u["costUnknown"] = "subloop cost unknown: ${result.costUnknown}"
        else if (result.totalCostMinor <= 0) u["costKnownZero"] = true // the child's meter knows it spent nothing (never free by default)
        else {
            if (result.currency != null) u["cost"] = linkedMapOf("amountMinor" to result.totalCostMinor, "currency" to result.currency, "microMinor" to result.totalCostMicro)
            else u["costUnknown"] = "subloop spent money with no currency"
        }
        return u
    }
}
