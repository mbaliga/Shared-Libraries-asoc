package com.asystemofcells.loop.engine

/**
 * The legacy Fonebrew BpmnGraph -> LoopDefinition v2 mapper (read only). Port of web/loop-engine/bpmngraph.js: the
 * mapped definition routes the way Kotlin ConditionGatewayPolicy did wherever v2 can say it (closed-set conditions kept
 * verbatim under D1, approve/refine label sugar, the first conditionless edge as the explicit default) and carries a
 * note wherever it cannot (no first-edge fallback: a terminal-failure default plus a suggestion naming the edge Kotlin
 * would have taken). The rules are documented in bpmngraph.js.
 */
object BpmnGraphMapper {

    const val LEGACY_HARD_CAP = 24
    val LEGACY_DEFAULT_BUDGETS: Map<String, Any?> get() = linkedMapOf(
        "steps" to LEGACY_HARD_CAP.toLong(), "wallClockSeconds" to 600L, "tokens" to 200000L,
        "cost" to linkedMapOf("amount" to 5L, "currency" to "USD"), "toolCalls" to LEGACY_HARD_CAP.toLong(),
    )
    private val KINDS = listOf("START_EVENT", "END_EVENT", "TASK", "USER_TASK", "SERVICE_TASK", "SCRIPT_TASK", "BUSINESS_RULE_TASK", "MANUAL_TASK", "SEND_TASK", "RECEIVE_TASK", "CALL_ACTIVITY", "SUBPROCESS", "EXCLUSIVE_GATEWAY", "PARALLEL_GATEWAY", "INCLUSIVE_GATEWAY")
    private val GATEWAY_KINDS = setOf("EXCLUSIVE_GATEWAY", "PARALLEL_GATEWAY", "INCLUSIVE_GATEWAY")
    private val SIDE_EFFECTS = setOf("NONE", "REVERSIBLE_LOCAL", "PERSISTENT_LOCAL", "EXTERNAL_VISIBLE", "DESTRUCTIVE")
    private val APPROVE_LABELS = setOf("approve", "approved", "yes")
    private val REFINE_LABELS = setOf("refine", "reject", "no")

    data class Note(val cls: String, val objectId: String?, val message: String, val suggestion: Map<String, Any?>? = null)
    data class Mapped(val definition: MutableMap<String, Any?>, val notes: List<Note>)

    /** Whether a parsed JSON value looks like a Fonebrew BpmnGraph, not a LoopDefinition v2. */
    fun isBpmnGraph(o: Any?): Boolean {
        if (o !is Map<*, *> || o["nodes"] !is List<*>) return false
        val nodes = o["nodes"] as List<*>
        val n0 = nodes.firstOrNull() as? Map<*, *>
        if ((n0 ?: emptyMap<String, Any?>()).containsKey("nodeId") || o.containsKey("loopId") || o.containsKey("startNodeId")) return false
        return nodes.isEmpty() || (n0 != null && n0["id"] is String && n0["kind"] is String && n0["kind"] in KINDS)
    }

    private fun str(v: Any?): String = if (v == null || v === Js.Undefined) "" else Js.toStringValue(v)
    private fun layoutNum(v: Any?): Long = (v as? Number)?.toDouble()?.takeIf { !it.isNaN() && !it.isInfinite() }?.let { Math.floor(it + 0.5).toLong() } ?: 0L

    private fun baseNode(id: String, category: String, explanation: String?, extra: Map<String, Any?>): MutableMap<String, Any?> = linkedMapOf<String, Any?>(
        "nodeId" to id, "category" to category, "inputPorts" to emptyList<Any?>(), "outputPorts" to emptyList<Any?>(), "implementation" to linkedMapOf("kind" to "TYPED_SLOT", "slotId" to "marker"),
        "requestedCapabilities" to emptyList<Any?>(), "authorityClass" to "OBSERVE", "preferredExecutionTargets" to listOf("LOCAL_ANDROID"), "permittedExecutionTargets" to listOf("LOCAL_ANDROID"),
        "timeoutPolicy" to linkedMapOf("timeoutSeconds" to null, "onTimeout" to "FAIL_SAFE"), "retryPolicy" to linkedMapOf("maxRetries" to 0L, "backoff" to "NONE"), "idempotencyMode" to "PURE",
        "compensation" to linkedMapOf("compensable" to false, "nonCompensabilityAcknowledged" to true), "verificationRequirements" to linkedMapOf("requiredForSuccess" to false, "verifierIds" to emptyList<Any?>()),
        "sideEffectClass" to "NONE", "onFailureTerminalState" to "FAILED_SAFE", "explanation" to (explanation?.ifEmpty { null } ?: id),
    ).apply { putAll(extra) }

    /**
     * Map a legacy BpmnGraph. options: objective, loopId, semanticVersion, license, sourceLocation, initiatingPrincipal,
     * defaultEdgeIds (edges a BPMN file marked as its gateway's default flow).
     */
    fun map(graph: Any?, options: Map<*, *> = emptyMap<String, Any?>()): Mapped {
        val notes = ArrayList<Note>()
        fun note(cls: String, objectId: String?, message: String, suggestion: Map<String, Any?>? = null) = notes.add(Note(cls, objectId, message, suggestion))
        val g = graph as? Map<*, *> ?: emptyMap<String, Any?>()
        val nodesIn = (g["nodes"] as? List<*>).orEmpty().map { it as? Map<*, *> ?: emptyMap<String, Any?>() }
        val edgesIn = (g["edges"] as? List<*>).orEmpty().map { it as? Map<*, *> ?: emptyMap<String, Any?>() }
        val defaults = (options["defaultEdgeIds"] as? List<*>).orEmpty().map { str(it) }.toSet()
        val ids = nodesIn.map { str(it["id"]) }.toMutableSet()
        fun fresh(base: String): String { var id = base; var k = 2; while (id in ids) id = "$base-${k++}"; ids.add(id); return id }

        val startEvents = nodesIn.filter { it["kind"] == "START_EVENT" }
        val start = startEvents.firstOrNull()
        val objOpt = options["objective"] ?: g["objective"]
        val objective = if (str(objOpt).trim().isNotEmpty()) str(objOpt)
            else str((start?.get("ext") as? Map<*, *>)?.get("objective")).ifEmpty { null } ?: str(g["name"]).ifEmpty { null } ?: str(g["id"]).ifEmpty { null } ?: "Imported loop"
        if (start == null) note("legacy-no-start-event", null, "The graph has no start event; Kotlin GraphRunner refused to run it (\"no start event\"), and the mapped definition has no start node.")
        for (s in startEvents.drop(1)) note("legacy-extra-start-event", str(s["id"]), "Start event '${str(s["id"])}' is not the first one; Kotlin only ever started at '${str(start!!["id"])}', so it stays unreachable.")

        val nodes = ArrayList<MutableMap<String, Any?>>()
        val slots = ArrayList<Map<String, Any?>>()
        val usedParams = ArrayList<String>()
        fun addParams(t: String?) { for (p in Params.placeholdersIn(t)) if (p !in usedParams) usedParams.add(p) }
        addParams(objective)
        for (n in nodesIn) {
            val id = str(n["id"]); val kind = str(n["kind"]); val name = str(n["name"])
            val ext = n["ext"] as? Map<*, *> ?: emptyMap<String, Any?>()
            val bounds = n["bounds"] as? Map<*, *>
            val presentation = linkedMapOf<String, Any?>("x" to layoutNum(n["x"] ?: bounds?.get("x")), "y" to layoutNum(n["y"] ?: bounds?.get("y")))
            val legacyExt = LinkedHashMap<String, Any?>()
            if (kind !in KINDS) note("legacy-unknown-kind", id, "Node '$id' has kind '$kind', which Fonebrew does not define; it is mapped as a model step.")
            if (kind == "START_EVENT" || kind == "END_EVENT" || kind in GATEWAY_KINDS) {
                for ((k, v) in ext) legacyExt[k as String] = str(v)
                val config = linkedMapOf<String, Any?>("name" to name.ifEmpty { id }, "passthrough" to true, "legacyKind" to kind)
                if (legacyExt.isNotEmpty()) config["legacyExt"] = legacyExt
                nodes.add(baseNode(id, "DETERMINISTIC_TRANSFORMATION", name.ifEmpty { id }, mapOf("config" to config, "presentation" to presentation)))
                if (kind == "PARALLEL_GATEWAY" || kind == "INCLUSIVE_GATEWAY") {
                    note("legacy-parallel-as-exclusive", id, "'$id' is a ${if (kind == "PARALLEL_GATEWAY") "parallel" else "inclusive"} gateway. Kotlin GraphRunner ran exactly one of its branches (review finding runtime-07), so it is mapped as that one-branch choice; true fork/join is WP-14 (owner decision D7).")
                }
                continue
            }
            val prompt: String? = if (ext["systemPrompt"] != null && str(ext["systemPrompt"]) != "") str(ext["systemPrompt"]) else if (ext["prompt"] != null) str(ext["prompt"]) else null
            val tool = if (kind == "SERVICE_TASK" && str(ext["tool"]).trim().isNotEmpty()) str(ext["tool"]) else null
            val args = LinkedHashMap<String, Any?>()
            for ((k0, v) in ext) {
                val k = k0 as String
                if (k == "systemPrompt" || k == "role" || k == "model" || k == "sideEffectClass") continue
                if (k == "prompt" && (ext["systemPrompt"] == null || str(ext["systemPrompt"]) == "")) continue
                if (tool != null && (k == "tool" || k.startsWith("arg."))) { if (k != "tool") args[k.substring(4)] = str(v); continue }
                legacyExt[k] = str(v)
            }
            val config = linkedMapOf<String, Any?>("name" to name.ifEmpty { id })
            if (ext["role"] != null && str(ext["role"]) != "") config["role"] = str(ext["role"])
            if (prompt != null) config["systemPrompt"] = prompt
            if (ext["model"] != null && str(ext["model"]) != "") config["model"] = str(ext["model"])
            if (legacyExt.isNotEmpty()) config["legacyExt"] = legacyExt
            addParams(prompt)
            if (tool != null) {
                config["tool"] = tool; config["args"] = args
                for (v in args.values) addParams(v as String)
                val declared = str(ext["sideEffectClass"])
                val se = if (declared in SIDE_EFFECTS) declared else "EXTERNAL_VISIBLE"
                if (declared !in SIDE_EFFECTS) note("legacy-tool-side-effect-assumed", id, "Tool node '$id' ($tool) does not declare its side-effect class; it is treated as EXTERNAL_VISIBLE and not idempotent (never retried) until someone says otherwise.")
                nodes.add(baseNode(id, "TYPED_TOOL", name.ifEmpty { id }, mapOf(
                    "implementation" to linkedMapOf("kind" to "TYPED_SLOT", "slotId" to "tool:$tool"), "authorityClass" to (if (se == "NONE") "READ" else "EXECUTE_EXTERNAL"),
                    "idempotencyMode" to (if (se == "NONE") "PURE" else "NOT_IDEMPOTENT"), "sideEffectClass" to se, "config" to config, "presentation" to presentation,
                )))
                continue
            }
            val slotId = "$id-model"
            slots.add(linkedMapOf("slotId" to slotId, "kind" to "MODEL", "required" to false))
            if (ext["sideEffectClass"] != null && str(ext["sideEffectClass"]) != "NONE") {
                @Suppress("UNCHECKED_CAST")
                val le = (config["legacyExt"] as? MutableMap<String, Any?>) ?: LinkedHashMap<String, Any?>().also { config["legacyExt"] = it }
                le["sideEffectClass"] = str(ext["sideEffectClass"])
            }
            nodes.add(baseNode(id, "MODEL_INFERENCE", name.ifEmpty { id }, mapOf(
                "inputPorts" to listOf(linkedMapOf("portId" to "in", "mediaType" to "text/plain")), "outputPorts" to listOf(linkedMapOf("portId" to "out", "mediaType" to "text/plain")),
                "implementation" to linkedMapOf("kind" to "TYPED_SLOT", "slotId" to slotId), "authorityClass" to "PROPOSE", "config" to config, "presentation" to presentation,
            )))
        }

        // ---- edges and gateways
        val edges = ArrayList<MutableMap<String, Any?>>()
        val gateways = ArrayList<Map<String, Any?>>()
        val extraNodes = ArrayList<MutableMap<String, Any?>>()
        val bySource = LinkedHashMap<String, MutableList<Map<*, *>>>()
        for (e in edgesIn) bySource.getOrPut(str(e["sourceId"])) { ArrayList() }.add(e)
        val gatewayIds = nodesIn.map { str(it["id"]) }.toMutableSet()
        fun freshGw(base: String): String { var id = base; var k = 2; while (id in gatewayIds) id = "$base-${k++}"; gatewayIds.add(id); return id }
        fun edgeOut(e: Map<*, *>, gatewayId: String? = null): MutableMap<String, Any?> = linkedMapOf(
            "edgeId" to str(e["id"]), "fromNodeId" to str(e["sourceId"]), "toNodeId" to str(e["targetId"]),
            "label" to (if (e["name"] == null || e["name"] == "") null else str(e["name"])), "gatewayId" to gatewayId,
        )
        for (e in edgesIn) {
            val s = str(e["sourceId"])
            if (bySource[s]!!.size == 1) {
                val m = edgeOut(e)
                if (e["condition"] != null) {
                    m["legacyCondition"] = str(e["condition"])
                    note("legacy-condition-on-single-edge", str(e["id"]), "Edge '${str(e["id"])}' is the only way out of '$s', so Kotlin took it whatever its condition ('${str(e["condition"])}') said; it is still taken unconditionally (the text is kept as edge.legacyCondition).")
                }
                edges.add(m)
            }
        }
        class Outcome(var label: String, val conditionExpression: String?, var priority: Long?, val targetNodeId: String, val edge: Int, val sugar: Boolean = false)
        for ((src, out) in bySource) {
            if (out.size < 2) continue
            val gid = freshGw("gw.$src")
            val outcomes = ArrayList<Outcome>()
            val labels = HashSet<String>()
            fun uniq(l: String?): String { val b = l?.ifEmpty { null } ?: "branch"; var x = b; var k = 2; while (x in labels) x = "$b (${k++})"; labels.add(x); return x }
            var prio = 1L
            val edgeObjs = out.map { edgeOut(it, gid) }.toMutableList()
            out.forEachIndexed { i, e ->
                if (e["condition"] == null) return@forEachIndexed
                val raw = str(e["condition"])
                val cs = Conditions.parseClosedSet(raw)
                if (cs == null) {
                    edgeObjs[i]["legacyCondition"] = raw
                    note("legacy-condition-not-closed-set", str(e["id"]), "Edge '${str(e["id"])}' has the condition '$raw', which Kotlin's closed set does not parse, so Kotlin never took it by condition. It keeps its wire with the condition 'false' (the original text is kept as edge.legacyCondition); give it a condition fb-cond-1 reads if the branch should run.")
                    return@forEachIndexed
                }
                val text = Conditions.jsTrim(raw)
                val same = try { Conditions.parse(text) == cs } catch (_: Conditions.CondError) { false }
                if (!same) note("legacy-condition-reinterpreted", str(e["id"]), "fb-cond-1 reads '$text' differently from Kotlin's closed set; check the outcome.")
                outcomes.add(Outcome(uniq((edgeObjs[i]["label"] as String?) ?: "when $text"), text, prio++, str(e["targetId"]), i))
            }
            out.forEachIndexed { i, e ->
                val l = Conditions.jsTrim(str(e["name"])).lowercase()
                val cond = if (l in APPROVE_LABELS) "approved" else if (l in REFINE_LABELS) "!approved" else return@forEachIndexed
                outcomes.add(Outcome(uniq(str(e["name"])), cond, prio++, str(e["targetId"]), i, true))
            }
            var dIdx = out.indexOfFirst { str(it["id"]) in defaults }
            if (dIdx < 0) dIdx = out.indexOfFirst { it["condition"] == null }
            val defaultPath: Map<String, Any?>
            if (dIdx >= 0) {
                val k = outcomes.indexOfFirst { it.sugar && it.edge == dIdx }
                if (k >= 0 && outcomes.drop(k + 1).all { it.conditionExpression != outcomes[k].conditionExpression || it.targetNodeId == outcomes[k].targetNodeId }) {
                    labels.remove(outcomes[k].label); outcomes.removeAt(k)
                }
                defaultPath = linkedMapOf("label" to uniq((edgeObjs[dIdx]["label"] as String?) ?: "otherwise"), "conditionExpression" to null, "priority" to null, "targetNodeId" to str(out[dIdx]["targetId"]))
            } else {
                val failId = fresh("$src.no-route")
                extraNodes.add(baseNode(failId, "DETERMINISTIC_TRANSFORMATION", "No branch matched at '$src': the run stops here (FAILED_SAFE).", mapOf(
                    "config" to linkedMapOf("name" to "No route", "passthrough" to true, "legacyNoRoute" to true), "presentation" to linkedMapOf("x" to 0L, "y" to 0L),
                )))
                edgeObjs.add(linkedMapOf("edgeId" to fresh("$src.no-route-edge"), "fromNodeId" to src, "toNodeId" to failId, "label" to "no route", "gatewayId" to gid))
                defaultPath = linkedMapOf("label" to uniq("no route"), "conditionExpression" to null, "priority" to null, "targetNodeId" to failId)
                note("legacy-first-edge-fallback", src, "Every way out of '$src' has a condition. When none matched, Kotlin took the first edge ('${str(out[0]["id"])}' to '${str(out[0]["targetId"])}'); v2 never falls back silently, so the run now stops FAILED_SAFE there. If the fallback was intended, make '${str(out[0]["id"])}' the default path.",
                    linkedMapOf("defaultEdgeId" to str(out[0]["id"]), "targetNodeId" to str(out[0]["targetId"])))
            }
            out.forEachIndexed { i, e ->
                val t = str(e["targetId"])
                if (outcomes.any { it.targetNodeId == t } || defaultPath["targetNodeId"] == t) return@forEachIndexed
                outcomes.add(Outcome(uniq((edgeObjs[i]["label"] as String?) ?: "never ${str(e["id"])}"), "false", 0, t, i))
                if (edgeObjs[i]["legacyCondition"] == null) note("legacy-edge-never-taken", str(e["id"]), "Kotlin never took edge '${str(e["id"])}' (to '$t'): an earlier edge was always chosen first. It is kept with the condition 'false'; give it a real condition if the branch should run.")
            }
            outcomes.forEachIndexed { i, o -> o.priority = (i + 1).toLong() }
            gateways.add(linkedMapOf(
                "gatewayId" to gid, "outcomes" to outcomes.map { linkedMapOf("label" to it.label, "conditionExpression" to it.conditionExpression, "priority" to it.priority, "targetNodeId" to it.targetNodeId) },
                "exhaustive" to false, "defaultOrTerminalFailurePath" to defaultPath,
            ))
            edges.addAll(edgeObjs)
        }
        // a JS Map keeps the last index for a duplicate id; mirror that
        val order = HashMap<String, Int>()
        edgesIn.forEachIndexed { i, e -> order[str(e["id"])] = i }
        val sorted = edges.withIndex().sortedWith(compareBy<IndexedValue<MutableMap<String, Any?>>> { order[it.value["edgeId"]]?.toDouble() ?: Double.POSITIVE_INFINITY }.thenBy { it.index }).map { it.value }

        val terminals = nodesIn.filter { it["kind"] == "END_EVENT" }.map { str(it["id"]) }
        if (terminals.isEmpty()) note("legacy-no-end-event", null, "The graph has no end event; Kotlin could only stop it \"with no outgoing edge\" (not a success), and the mapped definition has no terminal node.")
        note("legacy-budgets-defaulted", null, "A BpmnGraph carries no budgets (Kotlin took them from the caller). Defaults: $LEGACY_HARD_CAP steps (Kotlin's step cap), 600 s, 200000 tokens, 5 USD, $LEGACY_HARD_CAP tool calls.")

        val definition = linkedMapOf<String, Any?>(
            "loopId" to (str(options["loopId"]).ifEmpty { str(g["id"]) }.ifEmpty { null } ?: "imported.loop"),
            "semanticVersion" to (str(options["semanticVersion"]).ifEmpty { null } ?: "1.0.0"),
            "name" to (str(g["name"]).ifEmpty { null } ?: str(g["id"])),
            "objective" to objective, "documentationRef" to null,
            "inputSchema" to linkedMapOf("location" to "INLINE", "inlineSchema" to linkedMapOf("type" to "object", "properties" to usedParams.associateWith { linkedMapOf("type" to "string") })),
            "outputSchema" to linkedMapOf("location" to "INLINE", "inlineSchema" to linkedMapOf("type" to "string")),
            "startNodeId" to (if (start != null) str(start["id"]) else ""), "terminalNodeIds" to terminals,
            "nodes" to (nodes + extraNodes), "edges" to sorted, "gateways" to gateways, "conditionLanguage" to Conditions.CONDITION_LANGUAGE,
            "budgets" to LEGACY_DEFAULT_BUDGETS, "bindingSlots" to slots, "requiredCapabilities" to emptyList<Any?>(),
            "executionTargetConstraints" to linkedMapOf("permittedTargetTypes" to listOf("LOCAL_ANDROID"), "preferredTargetTypes" to listOf("LOCAL_ANDROID"), "requiresAlwaysOnLocal" to false),
            "distributionConstraints" to linkedMapOf<String, Any?>(), "minEngineVersion" to "1.0.0", "maxEngineVersion" to null,
            "verificationPolicy" to linkedMapOf("requireVerificationForSuccess" to false, "verifiers" to emptyList<Any?>()),
            "terminalStateMapping" to linkedMapOf("unverifiedSuccessAllowed" to true, "nodeFailureEscalations" to emptyList<Any?>()),
            "provenance" to linkedMapOf("sourceLocation" to (str(options["sourceLocation"]).ifEmpty { null } ?: "legacy-bpmngraph"), "projectRevision" to "n/a", "initiatingPrincipal" to (str(options["initiatingPrincipal"]).ifEmpty { null } ?: "user:local")),
            "licenseRef" to linkedMapOf("spdxId" to (str(options["license"]).ifEmpty { null } ?: "NOASSERTION")),
        )
        return Mapped(definition, notes)
    }
}
