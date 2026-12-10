package com.asystemofcells.loop.engine

import com.asystemofcells.loop.canon.Canonical

/**
 * Static validation of a LoopDefinition v2 (LOOP_ENGINEERING_SPEC_V2.1 §7, §19). Port of web/loop-engine/validate.js:
 * layer 1 is the JSON Schema, layer 2 the semantic rules with their registry codes (the rule list is documented in
 * validate.js). Findings carry {code, severity, message, objectType?, objectId?, path?}.
 */
object Validate {

    const val MAX_GRACE_SECONDS = 60

    data class Finding(
        val code: String,
        val severity: String,
        val message: String,
        val objectType: String? = null,
        val objectId: String? = null,
        val path: String? = null,
        val layer: String? = null,
    ) {
        fun toJson(): Map<String, Any?> = LinkedHashMap<String, Any?>().apply {
            put("code", code); put("severity", severity); put("message", message)
            if (layer != null) put("layer", layer)
            if (objectType != null) put("objectType", objectType)
            if (objectId != null) put("objectId", objectId)
            if (path != null) put("path", path)
        }
    }

    data class Report(val valid: Boolean, val rulesetVersion: String, val findings: List<Finding>) {
        val errors: Int get() = findings.count { it.severity == "ERROR" }
        val warnings: Int get() = findings.count { it.severity == "WARNING" }
    }

    private val rulesRegistry: Map<*, *> by lazy { JsonSchema.resource("registries/loop-validation-rules.v1.json") as Map<*, *> }
    val RULESET_VERSION: String by lazy { rulesRegistry["rulesetVersion"] as String }
    /** Codes proposed for the v1.1 rule registry (owner decision D4; validate.js PROPOSED_RULES). */
    val PROPOSED_RULES: Map<String, Map<String, Any?>> = mapOf(
        "LOOP-BUDGET-003" to mapOf("code" to "LOOP-BUDGET-003", "severity" to "WARNING", "remediation" to "Keep one money field: budgets.cost.amountMinor (D2). The engine enforces the smaller of the two caps."),
    )
    private val RULES: Map<String, Map<*, *>> by lazy { PROPOSED_RULES + (rulesRegistry["rules"] as List<*>).map { it as Map<*, *> }.associateBy { it["code"] as String } }
    private val EXTERNAL_EFFECTS = setOf("PERSISTENT_LOCAL", "EXTERNAL_VISIBLE", "DESTRUCTIVE")
    private val SEV_ORDER = mapOf("ERROR" to 0, "WARNING" to 1, "INFO" to 2)

    private fun finding(code: String, message: String, objectType: String? = null, objectId: String? = null, path: String? = null) =
        Finding(code, (RULES[code]?.get("severity") as String?) ?: "ERROR", message, objectType, objectId, path)

    private fun str(x: Any?): String = Js.toStringValue(x)
    private fun maps(x: Any?): List<Map<*, *>> = (x as? List<*>).orEmpty().filterIsInstance<Map<*, *>>()
    private fun isInt(x: Any?): Boolean = x is Number && x.toDouble().let { !it.isInfinite() && it == Math.floor(it) }
    private fun intAtLeast1(x: Any?): Boolean = isInt(x) && (x as Number).toDouble() >= 1

    /** Every edge the runner can follow (plain edges; gateway outcome targets are added by the caller). */
    fun successors(edges: List<Map<*, *>>): LinkedHashMap<Any?, LinkedHashSet<Any?>> {
        val map = LinkedHashMap<Any?, LinkedHashSet<Any?>>()
        for (e in edges) map.getOrPut(e["fromNodeId"]) { LinkedHashSet() }.add(e["toNodeId"])
        return map
    }

    private fun reachableFrom(start: Any?, succ: Map<Any?, Set<Any?>>): Set<Any?> {
        val seen = LinkedHashSet<Any?>()
        val stack = ArrayDeque<Any?>(); stack.addLast(start)
        while (stack.isNotEmpty()) {
            val n = stack.removeLast()
            if (!seen.add(n)) continue
            for (m in succ[n].orEmpty()) stack.addLast(m)
        }
        return seen
    }

    /** Tarjan SCCs that contain a cycle (size > 1, or a self-loop), each in JS order. */
    private fun cyclicComponents(nodeIds: List<Any?>, succ: Map<Any?, Set<Any?>>): List<List<Any?>> {
        var index = 0
        val idx = HashMap<Any?, Int>(); val low = HashMap<Any?, Int>(); val on = HashSet<Any?>(); val stack = ArrayList<Any?>()
        val out = ArrayList<List<Any?>>()
        fun strong(v: Any?) {
            idx[v] = index; low[v] = index; index++; stack.add(v); on.add(v)
            for (w in succ[v].orEmpty()) {
                if (!idx.containsKey(w)) { strong(w); low[v] = minOf(low[v]!!, low[w]!!) }
                else if (w in on) low[v] = minOf(low[v]!!, idx[w]!!)
            }
            if (low[v] == idx[v]) {
                val comp = ArrayList<Any?>()
                do { val w = stack.removeAt(stack.size - 1); on.remove(w); comp.add(w) } while (w != v)
                if (comp.size > 1 || succ[v].orEmpty().contains(v)) out.add(comp.reversed())
            }
        }
        for (v in nodeIds) if (!idx.containsKey(v)) strong(v)
        return out
    }

    private fun passthroughOnlyCycles(nodes: List<Map<*, *>>, succ: Map<Any?, Set<Any?>>, out: MutableList<Finding>) {
        val pass = LinkedHashSet<Any?>(nodes.filter { Js.truthy((it["config"] as? Map<*, *>)?.get("passthrough")) }.map { it["nodeId"] })
        if (pass.isEmpty()) return
        val sub = LinkedHashMap<Any?, Set<Any?>>()
        for ((a, bs) in succ) if (a in pass) sub[a] = bs.filter { it in pass }.toCollection(LinkedHashSet())
        for (comp in cyclicComponents(pass.toList(), sub)) {
            val path = (comp + comp[0]).joinToString(" -> ") { str(it) }
            out.add(finding("LOOP-GRAPH-004", "Cycle $path is made only of passthrough nodes: it executes no step, so no step budget bounds it.", "edge", str(comp[0])))
        }
    }

    private fun gatewayConditionRules(def: Map<*, *>, gateways: List<Map<*, *>>, out: MutableList<Finding>, succ: Map<Any?, Set<Any?>>, edges: List<Map<*, *>>) {
        val lang = def["conditionLanguage"]
        if (lang != null && !(lang is String && Conditions.isSupportedLanguage(lang))) {
            out.add(finding("LOOP-GRAPH-003", "Condition language '${str(lang)}' is not supported (this engine evaluates ${Conditions.CONDITION_LANGUAGES.joinToString(", ")}).", "definition", "conditionLanguage"))
        }
        for (g in gateways) {
            val gid = str(g["gatewayId"])
            val type = g["gatewayType"]?.let { str(it) } ?: "EXCLUSIVE"
            if (type !in Gateway.SUPPORTED_GATEWAY_TYPES) out.add(finding("LOOP-GRAPH-003", "Gateway '$gid' has gatewayType '$type': the types are ${Gateway.SUPPORTED_GATEWAY_TYPES.joinToString(", ")}.", "gateway", gid))
            for (o in maps(g["outcomes"])) {
                val c = o["conditionExpression"]
                val blank = c == null || (c is String && Conditions.jsTrim(c).isEmpty())
                if (type == "PARALLEL") {
                    if (!blank) out.add(finding("LOOP-GRAPH-003", "Gateway '$gid' is PARALLEL: every branch is taken, so outcome '${str(o["label"])}' must not have a condition (use INCLUSIVE to take the branches whose condition holds).", "gateway", gid))
                } else if (blank) out.add(finding("LOOP-GRAPH-003", "Gateway '$gid' outcome '${str(o["label"])}' has no condition: only the default path may be unconditional.", "gateway", gid))
            }
            if (type in Gateway.FORK_GATEWAY_TYPES) forkJoinRules(def, g, type, out, succ, edges)
        }
    }

    private fun forkJoinRules(def: Map<*, *>, g: Map<*, *>, type: String, out: MutableList<Finding>, succ: Map<Any?, Set<Any?>>, edges: List<Map<*, *>>) {
        val gid = str(g["gatewayId"])
        fun f(msg: String) = out.add(finding("LOOP-GRAPH-003", msg, "gateway", gid))
        val nodeIds = maps(def["nodes"]).map { it["nodeId"] }.toSet()
        val terminals = (def["terminalNodeIds"] as? List<*>).orEmpty().toSet()
        val src = edges.firstOrNull { it["gatewayId"] == g["gatewayId"] }?.get("fromNodeId")
        val join = g["joinNodeId"]
        if (g.containsKey("maxParallel") && g["maxParallel"] != null && !intAtLeast1(g["maxParallel"])) f("Gateway '$gid' has maxParallel ${Js.stringify(g["maxParallel"])}: it must be a whole number of at least 1.")
        if (join !is String || join !in nodeIds) { f("Gateway '$gid' is $type but declares no joinNodeId that is a node: the branches have nowhere to meet."); return }
        if (join == src) { f("Gateway '$gid' joins at its own forking node '$join'."); return }
        val branches = (maps(g["outcomes"]) + if (type == "INCLUSIVE") listOfNotNull(g["defaultOrTerminalFailurePath"] as? Map<*, *>) else emptyList())
            .filter { it["targetNodeId"] in nodeIds }
        val owner = HashMap<Any?, Any?>()
        for (o in branches) {
            val region = LinkedHashSet<Any?>(); var reachesJoin = false
            val stack = ArrayList<Any?>(); stack.add(o["targetNodeId"])
            while (stack.isNotEmpty()) {
                val id = stack.removeAt(stack.size - 1)
                if (id == join) { reachesJoin = true; continue }
                if (!region.add(id)) continue
                for (nx in succ[id].orEmpty()) stack.add(nx)
            }
            val label = "'${str(o["label"])}'"
            if (!reachesJoin) f("Gateway '$gid' branch $label never reaches its join '$join'.")
            region.firstOrNull { it in terminals }?.let { f("Gateway '$gid' branch $label reaches terminal '${str(it)}' before its join '$join'.") }
            if (src != null && src in region) f("Gateway '$gid' branch $label loops back to the forking node '${str(src)}' without passing its join '$join'.")
            for (id in region) {
                if (owner.containsKey(id) && owner[id] != o["label"]) { f("Gateway '$gid' branches '${str(owner[id])}' and '${str(o["label"])}' share node '${str(id)}' before the join."); break }
                owner[id] = o["label"]
            }
        }
    }

    private fun schemaExtras(def: Map<*, *>, out: MutableList<Finding>) {
        (def["nodes"] as List<*>).forEachIndexed { i, n ->
            if (n !is Map<*, *>) return@forEachIndexed
            val tp = n["timeoutPolicy"]
            if (tp is Map<*, *> && tp.containsKey("graceSeconds") && tp["graceSeconds"] != null) {
                val g = tp["graceSeconds"]
                val path = "/nodes/$i/timeoutPolicy/graceSeconds"
                if (g !is Number || g.toDouble().isNaN() || g.toDouble().isInfinite() || g.toDouble() < 0 || g.toDouble() > MAX_GRACE_SECONDS) {
                    out.add(Finding("SCHEMA", "ERROR", "$path: graceSeconds must be a number from 0 to $MAX_GRACE_SECONDS (got ${Js.stringify(g)}); a long grace window delays a timed-out attempt's retry or stop.", "node", n["nodeId"]?.let(::str), path, "schema"))
                }
            }
            if (n["idempotencyMode"] == "PURE" && n["sideEffectClass"] in EXTERNAL_EFFECTS) {
                val path = "/nodes/$i/idempotencyMode"
                out.add(Finding("SCHEMA", "WARNING", "$path: node '${str(n["nodeId"])}' declares idempotencyMode PURE but sideEffectClass ${str(n["sideEffectClass"])}; a PURE node is retried freely, so its external effect may be repeated. Use IDEMPOTENT_WITH_KEY or NOT_IDEMPOTENT.", "node", n["nodeId"]?.let(::str), path, "schema"))
            }
        }
    }

    private val SCHEMA_TYPES = listOf("string", "number", "integer", "boolean", "object", "array", "null")

    private fun plausibleSchema(s: Any?, path: String, out: MutableList<String>) {
        if (s == true || s == false) return
        if (s !is Map<*, *>) { out.add("$path: not an object"); return }
        if (s.containsKey("type")) {
            val t = s["type"]
            for (x in if (t is List<*>) t else listOf(t)) if (x !in SCHEMA_TYPES) out.add("$path/type: unknown type '${str(x)}'")
        }
        if (s.containsKey("required") && !(s["required"] is List<*> && (s["required"] as List<*>).all { it is String })) out.add("$path/required: must be an array of strings")
        if (s.containsKey("properties")) {
            val p = s["properties"]
            if (p !is Map<*, *>) out.add("$path/properties: must be an object")
            else for ((k, v) in p) plausibleSchema(v, "$path/properties/$k", out)
        }
        if (s.containsKey("items")) plausibleSchema(s["items"], "$path/items", out)
    }

    /** Validates [def]; [availableCapabilities] enables LOOP-CAP-001. */
    fun validateDefinition(def: Any?, availableCapabilities: Collection<String>? = null, schemaOnly: Boolean = false): Report {
        val findings = ArrayList<Finding>()
        for (e in JsonSchema.validate(JsonSchema.loopDefinitionSchema, def)) findings.add(Finding("SCHEMA", "ERROR", "${e.path}: ${e.message}", path = e.path, layer = "schema"))
        val usable = def is Map<*, *> && def["nodes"] is List<*> && (def["edges"] == null || def["edges"] is List<*>)
        if (usable) schemaExtras(def as Map<*, *>, findings)
        if (usable && !schemaOnly) semantic(def as Map<*, *>, availableCapabilities, findings)
        if (!schemaOnly) for (i in Canonical.issues(def)) {
            val p = i.path.ifEmpty { "/" }
            findings.add(finding("LOOP-PKG-003", "Path or canonicalization error at '$p': ${i.detail}.", "definition", p, p))
        }
        findings.sortWith(compareBy<Finding> { SEV_ORDER[it.severity] ?: 9 }.thenBy { it.code }.thenBy { it.objectId ?: it.path ?: "" }.thenBy { it.message })
        val errors = findings.count { it.severity == "ERROR" }
        return Report(errors == 0, RULESET_VERSION, findings)
    }

    private fun semantic(def: Map<*, *>, availableCapabilities: Collection<String>?, out: MutableList<Finding>) {
        val nodes = maps(def["nodes"])
        val edges = maps(def["edges"])
        val gateways = maps(def["gateways"])
        val nodeIds = nodes.map { it["nodeId"] }.toCollection(LinkedHashSet())

        // LOOP-ID-001
        fun dup(items: List<Map<*, *>>, key: String, objectType: String) {
            val seen = HashSet<Any?>()
            for (it in items) {
                val id = it[key] ?: continue
                if (id in seen) out.add(finding("LOOP-ID-001", "Duplicate identity '${str(id)}' used by more than one $objectType.", objectType, str(id)))
                seen.add(id)
            }
        }
        dup(nodes, "nodeId", "node"); dup(edges, "edgeId", "edge"); dup(gateways, "gatewayId", "gateway")
        dup(maps(def["bindingSlots"]), "slotId", "slot"); dup(maps((def["verificationPolicy"] as? Map<*, *>)?.get("verifiers")), "verifierId", "verifier")

        // LOOP-GRAPH-001
        var startOk = true
        if (def["startNodeId"] !in nodeIds) { startOk = false; out.add(finding("LOOP-GRAPH-001", "Missing explicit start node: startNodeId '${str(def["startNodeId"] ?: Js.Undefined)}' is not a node.", "definition", str(def["startNodeId"] ?: Js.Undefined))) }
        val terminals = (def["terminalNodeIds"] as? List<*>).orEmpty().filterIsInstance<String>()
        for (t in terminals) if (t !in nodeIds) out.add(finding("LOOP-GRAPH-001", "Terminal node '$t' is not a node.", "definition", t))
        for (e in edges) {
            if (e["fromNodeId"] !in nodeIds) out.add(finding("LOOP-GRAPH-001", "Edge '${str(e["edgeId"])}' starts at unknown node '${str(e["fromNodeId"])}'.", "edge", e["edgeId"]?.let(::str)))
            if (e["toNodeId"] !in nodeIds) out.add(finding("LOOP-GRAPH-001", "Edge '${str(e["edgeId"])}' points at unknown node '${str(e["toNodeId"])}'.", "edge", e["edgeId"]?.let(::str)))
        }
        val succ = successors(edges)
        for (g in gateways) {
            val src = edges.firstOrNull { it["gatewayId"] == g["gatewayId"] }?.get("fromNodeId") ?: continue
            for (o in maps(g["outcomes"]) + listOfNotNull(g["defaultOrTerminalFailurePath"] as? Map<*, *>)) succ.getOrPut(src) { LinkedHashSet() }.add(o["targetNodeId"])
        }
        if (startOk) {
            val reach = reachableFrom(def["startNodeId"], succ)
            if (terminals.isNotEmpty() && terminals.none { it in reach }) out.add(finding("LOOP-GRAPH-001", "No terminal node is reachable from the start node.", "definition"))
            for (n in nodes) if (n["nodeId"] !in reach) out.add(finding("LOOP-GRAPH-002", "Node '${str(n["nodeId"])}' is unreachable from the start node.", "node", n["nodeId"]?.let(::str)))
        }

        // LOOP-GRAPH-003
        val gwIds = gateways.map { it["gatewayId"] }.toSet()
        val bySource = LinkedHashMap<Any?, MutableList<Map<*, *>>>()
        for (e in edges) bySource.getOrPut(e["fromNodeId"]) { ArrayList() }.add(e)
        for ((src, es) in bySource) {
            val gated = es.filter { Js.truthy(it["gatewayId"]) }
            val plain = es.filter { !Js.truthy(it["gatewayId"]) }
            if (gated.isNotEmpty() && plain.isNotEmpty()) out.add(finding("LOOP-GRAPH-003", "Node '${str(src)}' mixes gateway edges and plain edges: ambiguous exits.", "node", str(src)))
            else if (plain.size > 1) out.add(finding("LOOP-GRAPH-003", "Node '${str(src)}' has ${plain.size} plain outgoing edges with no gateway: ambiguous exits.", "node", str(src)))
            val gids = gated.map { it["gatewayId"] }.distinct()
            if (gids.size > 1) out.add(finding("LOOP-GRAPH-003", "Node '${str(src)}' routes through more than one gateway (${gids.joinToString(", ") { str(it) }}).", "node", str(src)))
        }
        for (e in edges) if (Js.truthy(e["gatewayId"]) && e["gatewayId"] !in gwIds) out.add(finding("LOOP-GRAPH-003", "Edge '${str(e["edgeId"])}' references undefined gateway '${str(e["gatewayId"])}'.", "edge", e["edgeId"]?.let(::str)))
        for (g in gateways) {
            val gid = str(g["gatewayId"])
            fun f(msg: String) = out.add(finding("LOOP-GRAPH-003", msg, "gateway", gid))
            val gEdges = edges.filter { it["gatewayId"] == g["gatewayId"] }
            if (gEdges.isEmpty()) f("Gateway '$gid' is not attached to any edge.")
            if (gEdges.map { it["fromNodeId"] }.toSet().size > 1) f("Gateway '$gid' is attached to edges from more than one node.")
            if (g["exhaustive"] == false && !Js.truthy(g["defaultOrTerminalFailurePath"])) f("Gateway '$gid' is not exhaustive and declares no default or terminal-failure path.")
            val outs = maps(g["outcomes"])
            val labels = HashSet<Any?>()
            for (o in outs + listOfNotNull(g["defaultOrTerminalFailurePath"] as? Map<*, *>)) {
                val label = str(o["label"] ?: Js.Undefined)
                if (o["label"] in labels) f("Gateway '$gid' has two outcomes labelled '$label'.")
                labels.add(o["label"])
                if (o["targetNodeId"] !in nodeIds) f("Gateway '$gid' outcome '$label' targets unknown node '${str(o["targetNodeId"] ?: Js.Undefined)}'.")
                else if (gEdges.isNotEmpty() && gEdges.none { it["toNodeId"] == o["targetNodeId"] }) f("Gateway '$gid' outcome '$label' has no matching edge to '${str(o["targetNodeId"])}'.")
                val c = o["conditionExpression"]
                if (c != null && c != "") {
                    val r = Conditions.check(c as? String ?: str(c))
                    if (!r.ok) f("Gateway '$gid' outcome '$label' has an invalid condition: ${r.error}.")
                }
            }
            if (outs.size > 1 && !Gateway.isForkGateway(g)) {
                val prios = outs.map { o -> o["priority"]?.let { (it as? Number)?.toDouble() ?: it } }
                if (prios.any { it == null }) f("Gateway '$gid' has several outcomes but not all declare a priority: ambiguous order.")
                else if (prios.toSet().size != prios.size) f("Gateway '$gid' has outcomes sharing a priority: ambiguous order.")
            }
        }
        gatewayConditionRules(def, gateways, out, succ, edges)

        // LOOP-GRAPH-004
        val budgets = def["budgets"] as? Map<*, *>
        val stepsBound = intAtLeast1(budgets?.get("steps"))
        for (comp in cyclicComponents(nodeIds.toList(), succ)) {
            val path = (comp + comp[0]).joinToString(" -> ") { str(it) }
            if (!stepsBound) out.add(finding("LOOP-GRAPH-004", "Cycle $path has no statically visible bound (budgets.steps is missing or invalid).", "edge", str(comp[0])))
            else if (comp.none { from -> reachableFrom(from, succ).let { r -> terminals.any { it in r } } }) out.add(finding("LOOP-GRAPH-004", "Cycle $path has no way out: no node on it can reach a terminal node.", "edge", str(comp[0])))
        }
        passthroughOnlyCycles(nodes, succ, out)

        // LOOP-SCHEMA-001 / 002
        val input = def["inputSchema"] as? Map<*, *>
        val inline = input?.get("inlineSchema") as? Map<*, *>
        val declared = if (input?.get("location") == "INLINE" && inline != null && inline["properties"] is Map<*, *>) (inline["properties"] as Map<*, *>).keys.map { it as String }.toSet() else null
        if (declared != null) {
            val used = listOf("objective" to def["objective"]) + nodes.map { "node ${str(it["nodeId"])}" to ((it["config"] as? Map<*, *>)?.get("systemPrompt")) }
            for ((where, text) in used) for (k in Params.placeholdersIn(text as? String ?: if (text == null) null else str(text))) {
                if (k !in declared) out.add(finding("LOOP-SCHEMA-001", "Required parameter '$k' is unbound at $where.", if (where == "objective") "definition" else "node", k))
            }
        }
        for (key in listOf("inputSchema", "outputSchema")) {
            val ref = def[key] as? Map<*, *> ?: continue
            if (ref["location"] == "INLINE" && ref["inlineSchema"] != null) {
                val probs = ArrayList<String>(); plausibleSchema(ref["inlineSchema"], key, probs)
                for (p in probs) out.add(finding("LOOP-SCHEMA-002", "Schema at '$p' is not valid JSON Schema.", "schema", key))
            }
        }

        // LOOP-CAP-001
        if (availableCapabilities != null) {
            val avail = availableCapabilities.toSet()
            for (n in nodes) for (c in (n["requestedCapabilities"] as? List<*>).orEmpty()) {
                if (c !in avail) out.add(finding("LOOP-CAP-001", "Node '${str(n["nodeId"])}' requests capability '${str(c)}', which is unavailable or prohibited on this target/flavor.", "node", str(n["nodeId"])))
            }
        }

        // LOOP-BUDGET-001 / 002
        val b = budgets ?: emptyMap<String, Any?>()
        val missingDims = ArrayList<String>()
        if (!intAtLeast1(b["steps"])) missingDims.add("steps")
        if (b["wallClockSeconds"] !is Number) missingDims.add("wallClockSeconds")
        if (b["tokens"] !is Number) missingDims.add("tokens")
        val cost = b["cost"] as? Map<*, *> // D2: amountMinor, or the legacy amount (number or decimal string)
        if (cost == null || !(Budget.safeInt(cost["amountMinor"]) != null || cost["amount"] is Number || cost["amount"] is String)) missingDims.add("cost")
        if (b["toolCalls"] !is Number) missingDims.add("toolCalls")
        for (n in nodes) {
            if (n["sideEffectClass"] in EXTERNAL_EFFECTS && missingDims.isNotEmpty()) out.add(finding("LOOP-BUDGET-001", "External-effect node '${str(n["nodeId"])}' declares no budget dimension (missing: ${missingDims.joinToString(", ")}).", "node", str(n["nodeId"])))
            if (n["category"] == "BOUNDED_SUBLOOP" && !intAtLeast1(n["maxRecursionDepth"])) out.add(finding("LOOP-BUDGET-002", "Recursive subloop at '${str(n["nodeId"])}' has no statically visible depth limit.", "node", str(n["nodeId"])))
        }

        // LOOP-BUDGET-003 (proposed v1.1, D2): amountMinor and the legacy amount disagree; the stricter cap is enforced
        Budget.moneyBudgetConflict(def)?.let { c ->
            out.add(finding("LOOP-BUDGET-003", "budgets.cost declares amountMinor ${c.amountMinor} and amount ${Js.toStringValue((b["cost"] as Map<*, *>)["amount"])} (${c.amountAsMinor} minor units of ${c.currency}); they disagree, so the stricter cap of ${c.effective} is enforced.", "definition", "budgets"))
        }

        // LOOP-VERIFY-001 / 002
        for (n in nodes) {
            val c = n["compensation"] as? Map<*, *>
            if (n["sideEffectClass"] == "DESTRUCTIVE" && !(c != null && (c["compensable"] == true || c["nonCompensabilityAcknowledged"] == true))) {
                out.add(finding("LOOP-VERIFY-001", "Destructive path through '${str(n["nodeId"])}' has no compensation behavior and no explicit non-compensability acknowledgement.", "node", str(n["nodeId"])))
            }
        }
        val vp = def["verificationPolicy"] as? Map<*, *>
        if (vp != null) {
            val verifierNodes = nodes.filter { it["category"] == "VERIFIER" }
            val requiredRefs = maps(vp["verifiers"]).filter { Js.truthy(it["requiredForSuccess"]) }
            if (Js.truthy(vp["requireVerificationForSuccess"]) && requiredRefs.isEmpty() && verifierNodes.none { Js.truthy((it["verificationRequirements"] as? Map<*, *>)?.get("requiredForSuccess")) }) {
                out.add(finding("LOOP-VERIFY-002", "Verified success is required but no verifier is marked requiredForSuccess.", "definition", "verificationPolicy"))
            }
            for (v in requiredRefs) if (verifierNodes.none { verifierMatches(v, it) }) {
                out.add(finding("LOOP-VERIFY-002", "Verifier '${str(v["verifierId"])}' (requiredForSuccess=true) has no VERIFIER node that can produce a result for it.", "definition", str(v["verifierId"])))
            }
        }

        // LOOP-COMPAT-001
        val permitted = ((def["executionTargetConstraints"] as? Map<*, *>)?.get("permittedTargetTypes") as? List<*>).orEmpty().toSet()
        if (permitted.isNotEmpty()) for (n in nodes) {
            val nt = (n["permittedExecutionTargets"] as? List<*>).orEmpty()
            if (nt.isNotEmpty() && nt.none { it in permitted }) out.add(finding("LOOP-COMPAT-001", "Target constraint at node '${str(n["nodeId"])}' cannot be satisfied by any declared execution target class.", "node", str(n["nodeId"])))
        }
    }

    /** A VERIFIER node can satisfy verifier reference [v] (validate.js verifierMatches). */
    fun verifierMatches(v: Map<*, *>, node: Map<*, *>): Boolean =
        node["nodeId"] == v["verifierId"] || (v["appliesToNodeIds"] as? List<*>).orEmpty().contains(node["nodeId"]) ||
            ((node["verificationRequirements"] as? Map<*, *>)?.get("verifierIds") as? List<*>).orEmpty().contains(v["verifierId"])

    data class Verification(val required: List<Map<String, Any?>>, val allPassed: Boolean)

    /** Required-verifier evaluation for a run that reached a terminal node (§9 rows SUCCEEDED_*). */
    fun evaluateVerification(def: Map<*, *>, verifierResults: Map<String, Any?>): Verification {
        val nodes = maps(def["nodes"])
        val required = ArrayList<Pair<String, List<String>>>()
        for (v in maps((def["verificationPolicy"] as? Map<*, *>)?.get("verifiers"))) if (Js.truthy(v["requiredForSuccess"])) {
            required.add(str(v["verifierId"]) to nodes.filter { it["category"] == "VERIFIER" && verifierMatches(v, it) }.map { str(it["nodeId"]) })
        }
        for (n in nodes) if (n["category"] == "VERIFIER" && Js.truthy((n["verificationRequirements"] as? Map<*, *>)?.get("requiredForSuccess")) && required.none { str(n["nodeId"]) in it.second }) {
            required.add(str(n["nodeId"]) to listOf(str(n["nodeId"])))
        }
        val results = required.map { (id, ids) ->
            linkedMapOf("id" to id, "nodeIds" to ids, "passed" to (ids.isNotEmpty() && ids.any { Js.truthy((verifierResults[it] as? Map<*, *>)?.get("passed")) }))
        }
        return Verification(results, results.isNotEmpty() && results.all { it["passed"] == true })
    }
}
