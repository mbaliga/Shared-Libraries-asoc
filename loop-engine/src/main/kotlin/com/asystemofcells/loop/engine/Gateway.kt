package com.asystemofcells.loop.engine

/**
 * Gateway policies over LoopDefinition v2 (port of web/loop-engine/gateway.js). Definitions are the JSON shapes
 * (Map / List), as the corpus gives them: `gateway` is a GatewayDefinition, `outgoing` the node's EdgeDefinitions.
 *
 * `choose` returns the exclusive decision `{edge, outcome, via, reason}` or null (no way on: the run stops
 * FAILED_SAFE; there is no label sugar and no first-edge fallback). PARALLEL and INCLUSIVE gateways (owner decision
 * D7) are never a single choice: `choose` throws [GatewayEvaluationError] at one, and [chooseAllOutcomes] forks.
 */
object Gateway {

    class GatewayEvaluationError(msg: String) : RuntimeException(msg)
    open class ReplayDivergenceError(msg: String) : RuntimeException(msg)

    val SUPPORTED_GATEWAY_TYPES = listOf("EXCLUSIVE", "PARALLEL", "INCLUSIVE")
    val FORK_GATEWAY_TYPES = listOf("PARALLEL", "INCLUSIVE")

    fun gatewayTypeOf(gateway: Map<*, *>?): String = (gateway?.get("gatewayType") as? String) ?: "EXCLUSIVE"
    fun isForkGateway(gateway: Map<*, *>?): Boolean = gatewayTypeOf(gateway) in FORK_GATEWAY_TYPES

    /** The decision: the edge taken, the outcome it came from (null for a plain edge), how and why. */
    data class Choice(val edge: Map<String, Any?>, val outcome: Map<*, *>?, val via: String, val reason: String?)
    data class Pick(val edge: Map<String, Any?>, val outcome: Map<*, *>?, val index: Int)
    data class Fork(val picks: List<Pick>, val via: String, val reason: String?)

    /** Everything a policy may read about the decision point. */
    data class Context(
        val node: Map<*, *>,
        val gateway: Map<*, *>?,
        val output: Any?,
        val outgoing: List<Map<String, Any?>>,
        val scope: Conditions.Scope?,
        val language: String? = null,
        val branch: String? = null,
    ) {
        val nodeId: String get() = node["nodeId"] as String
    }

    interface Policy {
        fun choose(ctx: Context): Choice?
        fun chooseAll(ctx: Context): Fork? = chooseAllOutcomes(ctx)
    }

    private fun outcomesOf(gateway: Map<*, *>): List<Map<*, *>> = (gateway["outcomes"] as? List<*>)?.filterIsInstance<Map<*, *>>() ?: emptyList()
    private fun label(o: Map<*, *>): Any? = o["label"]

    @Suppress("UNCHECKED_CAST")
    private fun edgeFor(outcome: Map<*, *>, gateway: Map<*, *>, outgoing: List<Map<String, Any?>>, node: Map<*, *>): Map<String, Any?> =
        outgoing.firstOrNull { it["gatewayId"] == gateway["gatewayId"] && it["toNodeId"] == outcome["targetNodeId"] && (it["label"] == null || it["label"] == label(outcome)) }
            ?: outgoing.firstOrNull { it["toNodeId"] == outcome["targetNodeId"] }
            ?: linkedMapOf(
                "edgeId" to "${gateway["gatewayId"]}:${Js.toStringValue(label(outcome) ?: Js.Undefined)}", "fromNodeId" to node["nodeId"],
                "toNodeId" to outcome["targetNodeId"], "label" to label(outcome), "gatewayId" to gateway["gatewayId"], "synthetic" to true,
            )

    /** Outcomes by ascending priority; a null priority sorts after every number; declaration order breaks ties. */
    fun orderedOutcomes(gateway: Map<*, *>): List<Map<*, *>> =
        outcomesOf(gateway).withIndex().sortedWith(compareBy<IndexedValue<Map<*, *>>> { (it.value["priority"] as? Number)?.toDouble() ?: Double.POSITIVE_INFINITY }.thenBy { it.index }).map { it.value }

    private fun unconditional(o: Map<*, *>): Boolean = o["conditionExpression"] == null || o["conditionExpression"] == ""

    private fun evalOutcome(o: Map<*, *>, gateway: Map<*, *>, sc: Conditions.Scope, language: String?): Boolean {
        if (unconditional(o)) return true
        return try {
            Conditions.evalCondition(o["conditionExpression"] as String, sc, language)
        } catch (e: Conditions.CondError) {
            throw GatewayEvaluationError("gateway '${gateway["gatewayId"]}' outcome '${label(o)}': ${e.message}")
        }
    }

    /** The fork decision of a PARALLEL or INCLUSIVE gateway; null = no branch and no default path. */
    fun chooseAllOutcomes(ctx: Context): Fork? {
        val gateway = ctx.gateway
        val type = gatewayTypeOf(gateway)
        if (type !in FORK_GATEWAY_TYPES) throw GatewayEvaluationError("gateway '${gateway?.get("gatewayId")}' is $type: only PARALLEL and INCLUSIVE gateways fork")
        gateway!!
        val outcomes = outcomesOf(gateway)
        if (type == "PARALLEL") {
            if (outcomes.isEmpty()) return null
            return Fork(outcomes.mapIndexed { i, o -> Pick(edgeFor(o, gateway, ctx.outgoing, ctx.node), o, i) }, "parallel", "parallel split: all ${outcomes.size} branches")
        }
        val sc = ctx.scope ?: Conditions.makeScope(ctx.output)
        val picks = ArrayList<Pick>()
        outcomes.forEachIndexed { i, o -> if (evalOutcome(o, gateway, sc, ctx.language)) picks.add(Pick(edgeFor(o, gateway, ctx.outgoing, ctx.node), o, i)) }
        if (picks.isNotEmpty()) return Fork(picks, "inclusive", "inclusive split: ${picks.joinToString(", ") { "'${it.outcome?.get("label")}'" }} matched")
        val d = gateway["defaultOrTerminalFailurePath"] as? Map<*, *>
        if (d != null) return Fork(listOf(Pick(edgeFor(d, gateway, ctx.outgoing, ctx.node), d, outcomes.size)), "default", "no condition matched - default path '${label(d)}'")
        return null
    }

    /** The default policy: typed conditions by priority, then the declared default path, else null. */
    object ConditionPolicy : Policy {
        override fun choose(ctx: Context): Choice? {
            val outgoing = ctx.outgoing
            if (outgoing.isEmpty()) return null
            val gateway = ctx.gateway ?: return if (outgoing.size == 1) Choice(outgoing[0], null, "single", "only one outgoing edge") else null
            val type = gatewayTypeOf(gateway)
            if (type != "EXCLUSIVE") throw GatewayEvaluationError(
                "gateway '${gateway["gatewayId"]}' is $type: " + if (type in FORK_GATEWAY_TYPES) "a parallel or inclusive gateway forks the token (chooseAll) and is never run as a single choice" else "not a gateway type this engine runs",
            )
            if (outgoing.size == 1 && outcomesOf(gateway).isEmpty()) return Choice(outgoing[0], null, "single", "only one outgoing edge")
            val sc = ctx.scope ?: Conditions.makeScope(ctx.output)
            for (o in orderedOutcomes(gateway)) {
                val unc = unconditional(o)
                if (evalOutcome(o, gateway, sc, ctx.language)) {
                    val reason = if (unc) "outcome '${label(o)}' has no condition (unvalidated definition): taken unconditionally"
                    else "outcome '${label(o)}' matched: ${Conditions.describe(o["conditionExpression"] as String)}"
                    return Choice(edgeFor(o, gateway, outgoing, ctx.node), o, "condition", reason)
                }
            }
            val d = gateway["defaultOrTerminalFailurePath"] as? Map<*, *>
            if (d != null) return Choice(edgeFor(d, gateway, outgoing, ctx.node), d, "default", "no condition matched - default path '${label(d)}'")
            return null
        }
    }

    /** The branch key of one token (gateway.js branchKey). */
    fun branchKey(parentKey: String?, gatewayId: String, visit: Int, index: Int): String = "${parentKey ?: ""}/$gatewayId@$visit:$index"

    private val SEGMENT = Regex("^(.*)@(\\d+):(\\d+)$")

    /** Orders branch keys: the top level first, then segment by segment (gateway id, visit, branch index). */
    fun compareBranchKeys(a: String?, b: String?): Int {
        val sa = (a ?: "").split('/').filter { it.isNotEmpty() }
        val sb = (b ?: "").split('/').filter { it.isNotEmpty() }
        for (i in 0 until minOf(sa.size, sb.size)) {
            val ma = SEGMENT.find(sa[i]); val mb = SEGMENT.find(sb[i])
            if (ma == null || mb == null) { if (sa[i] != sb[i]) return if (sa[i] < sb[i]) -1 else 1; continue }
            if (ma.groupValues[1] != mb.groupValues[1]) return if (ma.groupValues[1] < mb.groupValues[1]) -1 else 1
            val va = ma.groupValues[2].toLong(); val vb = mb.groupValues[2].toLong()
            if (va != vb) return va.compareTo(vb)
            val ia = ma.groupValues[3].toLong(); val ib = mb.groupValues[3].toLong()
            if (ia != ib) return ia.compareTo(ib)
        }
        return sa.size - sb.size
    }

    /** One recorded "choose for me" decision (RecordingGatewayPolicy). */
    data class Recorded(
        val nodeId: String,
        val gatewayId: String?,
        val chosenEdgeRef: String?,
        val alternativeRefs: List<String>,
        val reason: String?,
        val gatewayType: String? = null,
        val chosenEdgeRefs: List<String>? = null,
        val branch: String? = null,
    ) {
        fun toJson(): Map<String, Any?> = LinkedHashMap<String, Any?>().apply {
            put("nodeId", nodeId); put("gatewayId", gatewayId)
            if (gatewayType != null) put("gatewayType", gatewayType)
            put("chosenEdgeRef", chosenEdgeRef)
            if (chosenEdgeRefs != null) put("chosenEdgeRefs", chosenEdgeRefs)
            put("alternativeRefs", alternativeRefs); put("reason", reason)
            if (branch != null) put("branch", branch)
        }

        companion object {
            fun fromJson(m: Map<*, *>): Recorded = Recorded(
                m["nodeId"] as String, m["gatewayId"] as String?, m["chosenEdgeRef"] as String?,
                (m["alternativeRefs"] as? List<*>)?.map { it as String } ?: emptyList(), m["reason"] as String?,
                m["gatewayType"] as String?, (m["chosenEdgeRefs"] as? List<*>)?.map { it as String }, (m["branch"] as String?)?.ifEmpty { null },
            )
        }
    }

    /** Records every genuine decision: a node with more than one outgoing edge, and every fork. */
    class RecordingPolicy(val innerPolicy: Policy = ConditionPolicy) : Policy {
        private val log = ArrayList<Recorded>()
        val recorded: List<Recorded>
            @Synchronized get() = if (log.any { it.branch != null }) log.sortedWith { a, b -> compareBranchKeys(a.branch, b.branch) } else log.toList()

        override fun choose(ctx: Context): Choice? {
            val picked = innerPolicy.choose(ctx) ?: return null
            if (ctx.outgoing.size > 1) {
                val chosen = picked.edge["edgeId"] as String
                synchronized(this) {
                    log.add(Recorded(ctx.nodeId, ctx.gateway?.get("gatewayId") as String?, chosen, ctx.outgoing.map { it["edgeId"] as String }.filter { it != chosen }, picked.reason, branch = ctx.branch?.ifEmpty { null }))
                }
            }
            return picked
        }

        override fun chooseAll(ctx: Context): Fork? {
            val picked = innerPolicy.chooseAll(ctx) ?: return null
            val chosen = picked.picks.map { it.edge["edgeId"] as String }
            synchronized(this) {
                log.add(Recorded(ctx.nodeId, ctx.gateway!!["gatewayId"] as String?, null, ctx.outgoing.map { it["edgeId"] as String }.filter { it !in chosen }, picked.reason, gatewayTypeOf(ctx.gateway), chosen, ctx.branch?.ifEmpty { null }))
            }
            return picked
        }
    }

    /** Deterministic replay of recorded decisions, one queue per branch. */
    class ReplayPolicy(recorded: List<Recorded>, val innerPolicy: Policy = ConditionPolicy) : Policy {
        private val queues = LinkedHashMap<String, ArrayDeque<Recorded>>()
        var consumed = 0
            private set

        init {
            for (r in recorded) queues.getOrPut(r.branch ?: "") { ArrayDeque() }.addLast(r)
        }

        val exhausted: Boolean @Synchronized get() = queues.values.all { it.isEmpty() }

        /** The recorded decisions left for a branch ("" or null: the top level). */
        @Synchronized fun remaining(branch: String?): Int = queues[branch ?: ""]?.size ?: 0

        @Synchronized
        private fun next(ctx: Context): Recorded {
            val n = queues[ctx.branch ?: ""]?.removeFirstOrNull()
                ?: throw ReplayDivergenceError("replay: unexpected gateway decision at '${ctx.nodeId}'${if (!ctx.branch.isNullOrEmpty()) " in branch '${ctx.branch}'" else ""} (recording exhausted)")
            if (n.nodeId != ctx.nodeId) throw ReplayDivergenceError("replay: expected gateway at '${n.nodeId}', run reached '${ctx.nodeId}'")
            return n
        }

        private fun outcomeOf(ctx: Context, edge: Map<String, Any?>): Map<*, *>? {
            val g = ctx.gateway ?: return null
            val all = outcomesOf(g) + listOfNotNull(g["defaultOrTerminalFailurePath"] as? Map<*, *>)
            return all.firstOrNull { it["targetNodeId"] == edge["toNodeId"] && (edge["label"] == null || it["label"] == edge["label"]) }
        }

        override fun choose(ctx: Context): Choice? {
            if (ctx.outgoing.size <= 1) return innerPolicy.choose(ctx)
            val n = next(ctx)
            if (n.chosenEdgeRefs != null) throw ReplayDivergenceError("replay: the recording forks at '${n.nodeId}', the run made a single choice")
            val edge = ctx.outgoing.firstOrNull { it["edgeId"] == n.chosenEdgeRef }
                ?: throw ReplayDivergenceError("replay: recorded edge '${n.chosenEdgeRef}' is not an exit of '${ctx.nodeId}'")
            synchronized(this) { consumed++ }
            return Choice(edge, outcomeOf(ctx, edge), "replay", n.reason)
        }

        override fun chooseAll(ctx: Context): Fork? {
            val n = next(ctx)
            val refs = n.chosenEdgeRefs ?: throw ReplayDivergenceError("replay: the run forks at '${ctx.nodeId}', the recording made a single choice")
            val outcomes = outcomesOf(ctx.gateway!!)
            val picks = refs.map { ref ->
                val edge = ctx.outgoing.firstOrNull { it["edgeId"] == ref } ?: throw ReplayDivergenceError("replay: recorded branch edge '$ref' is not an exit of '${ctx.nodeId}'")
                val o = outcomeOf(ctx, edge)
                val i = outcomes.indexOf(o)
                Pick(edge, o, if (i >= 0) i else outcomes.size)
            }
            synchronized(this) { consumed++ }
            return Fork(picks, "replay", n.reason)
        }
    }
}
