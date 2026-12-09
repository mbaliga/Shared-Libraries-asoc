package com.asystemofcells.loop.engine

/**
 * The TYPED_TOOL egress preflight (port of web/loop-engine/egress.js, WP-17b; Fonebrew RunPlan / RunConfirmation /
 * EgressNotice and GraphRunner's call-time host re-check, on LoopDefinition v2). The engine never calls a tool or the
 * network: the host supplies a [ToolRegistry] describing what each tool would do, and the user's [Confirmation].
 */
object Egress {

    const val EGRESS_NOT_CONFIRMED = "egress not confirmed"
    const val UNSUPPORTED_TOOL = "unsupported in this version"

    /** What a tool would do with given arguments. All pure. */
    interface Tool {
        val sideEffect: String
        fun hosts(args: Map<String, String>): List<String>
        fun validate(args: Map<String, String>): String? = null
        fun summarize(args: Map<String, String>): String = ""
    }

    fun interface ToolRegistry {
        fun find(toolId: String): Tool?
    }

    data class Confirmation(val toolIds: Set<String>, val hosts: Set<String>) {
        companion object { val NONE = Confirmation(emptySet(), emptySet()) }
    }

    data class ToolUse(val nodeId: String, val nodeName: String, val toolId: String, val sideEffect: String, val hosts: List<String>, val argsSummary: String)
    data class Unsupported(val nodeId: String, val toolId: String)
    data class Invalid(val nodeId: String, val message: String)

    data class Plan(val toolUses: List<ToolUse>, val unsupported: List<Unsupported>, val invalid: List<Invalid>) {
        val toolIds: List<String> get() = toolUses.map { it.toolId }.distinct()
        val hosts: List<String> get() = toolUses.flatMap { it.hosts }.distinct()
        val usesNetwork: Boolean get() = toolUses.any { it.sideEffect == "NETWORK" }
        val isEmpty: Boolean get() = toolUses.isEmpty() && unsupported.isEmpty() && invalid.isEmpty()
    }

    data class Verdict(val code: String, val reason: String, val nodeId: String? = null)

    fun isToolNode(node: Map<*, *>?): Boolean = node?.get("category") == "TYPED_TOOL"

    /** config.tool, else implementation.capabilityId, else a `tool:` slot id, else the nodeId. */
    fun toolIdOf(node: Map<*, *>): String? {
        val tool = (node["config"] as? Map<*, *>)?.get("tool")
        if (tool is String && tool.isNotBlank()) return tool
        val impl = node["implementation"] as? Map<*, *> ?: emptyMap<String, Any?>()
        (impl["capabilityId"] as? String)?.takeIf { it.isNotEmpty() }?.let { return it }
        (impl["slotId"] as? String)?.takeIf { it.isNotEmpty() }?.let { return if (it.startsWith("tool:")) it.substring(5) else it }
        return node["nodeId"] as String?
    }

    fun rawToolArgs(node: Map<*, *>): Map<String, String> {
        val a = (node["config"] as? Map<*, *>)?.get("args") as? Map<*, *> ?: return emptyMap()
        return a.entries.associate { (k, v) -> k as String to if (v == null) "" else Js.toStringValue(v) }
    }

    fun toolArgs(node: Map<*, *>, params: Map<*, *>): Map<String, String> = rawToolArgs(node).mapValues { Params.substitute(it.value, params) }

    /** RunPlan.of over a v2 definition. */
    fun planRun(def: Map<*, *>, registry: ToolRegistry, params: Map<*, *> = emptyMap<String, Any?>()): Plan {
        val uses = ArrayList<ToolUse>(); val unsupported = ArrayList<Unsupported>(); val invalid = ArrayList<Invalid>()
        for (n in (def["nodes"] as? List<*>).orEmpty().filterIsInstance<Map<*, *>>()) {
            if (!isToolNode(n)) continue
            val nodeId = n["nodeId"] as String
            val toolId = toolIdOf(n) ?: nodeId
            val tool = registry.find(toolId)
            if (tool == null) { unsupported.add(Unsupported(nodeId, toolId)); continue }
            val args = toolArgs(n, params)
            val err = try { tool.validate(args) } catch (e: Exception) { "arguments rejected (${e.javaClass.simpleName})" }
            if (err != null) { invalid.add(Invalid(nodeId, err)); continue }
            val name = ((n["config"] as? Map<*, *>)?.get("name") as? String)?.trim()?.ifEmpty { null } ?: nodeId
            uses.add(ToolUse(nodeId, name, toolId, tool.sideEffect, tool.hosts(args), tool.summarize(args)))
        }
        return Plan(uses, unsupported, invalid)
    }

    /** RunPlan.uncovered: 'tool <id>' then 'host <h>' for everything [confirmation] does not cover. */
    fun uncovered(plan: Plan, confirmation: Confirmation?): List<String> {
        val have = confirmation ?: Confirmation.NONE
        return plan.toolIds.filter { it !in have.toolIds }.map { "tool $it" } + plan.hosts.filter { it !in have.hosts }.map { "host $it" }
    }

    fun accepting(plan: Plan) = Confirmation(plan.toolIds.toSet(), plan.hosts.toSet())

    /** Kotlin's order: the first unsupported tool, then the first invalid node, then the uncovered egress; null = may start. */
    fun preflight(plan: Plan, confirmation: Confirmation?): Verdict? {
        plan.unsupported.firstOrNull()?.let { return Verdict("unsupported", "$UNSUPPORTED_TOOL: node \"${it.nodeId}\" uses tool \"${it.toolId}\"", it.nodeId) }
        plan.invalid.firstOrNull()?.let { return Verdict("invalid", "tool node \"${it.nodeId}\" is invalid: ${it.message}", it.nodeId) }
        val gaps = uncovered(plan, confirmation)
        return if (gaps.isEmpty()) null else Verdict("unconfirmed", "$EGRESS_NOT_CONFIRMED: ${gaps.joinToString(", ")}")
    }

    /** The call-time re-check: the hosts this node is about to contact (then its tool id) that are not confirmed. */
    fun callTimeGaps(node: Map<*, *>, registry: ToolRegistry, confirmation: Confirmation?, params: Map<*, *>): List<String> {
        val toolId = toolIdOf(node) ?: return listOf("$UNSUPPORTED_TOOL: tool null")
        val tool = registry.find(toolId) ?: return listOf("$UNSUPPORTED_TOOL: tool $toolId")
        val have = confirmation ?: Confirmation.NONE
        return tool.hosts(toolArgs(node, params)).filter { it !in have.hosts } + if (toolId in have.toolIds) emptyList() else listOf(toolId)
    }

    data class Notice(val hosts: List<String>, val toolIds: List<String>) { val present: Boolean get() = toolIds.isNotEmpty() }

    /** EgressNotice.of: from the RAW arguments, so unknown tools still show up by id. */
    fun notice(def: Map<*, *>, registry: ToolRegistry): Notice {
        val nodes = (def["nodes"] as? List<*>).orEmpty().filterIsInstance<Map<*, *>>().filter(::isToolNode)
        val ids = nodes.mapNotNull(::toolIdOf).distinct()
        val hosts = LinkedHashSet<String>()
        for (n in nodes) {
            val t = toolIdOf(n)?.let(registry::find)
            val raw = rawToolArgs(n)
            if (t == null) { if (raw.containsKey("url")) hosts.add("(unrecognised tool with a url)"); continue }
            val h = t.hosts(raw)
            if (h.isNotEmpty()) hosts.addAll(h) else if (t.sideEffect == "NETWORK") hosts.add("(host set by a parameter)")
        }
        return Notice(hosts.toList(), ids)
    }
}
