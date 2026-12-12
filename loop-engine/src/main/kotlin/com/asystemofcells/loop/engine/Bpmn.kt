package com.asystemofcells.loop.engine

import com.asystemofcells.loop.json.MiniJson

/**
 * LoopDefinition v2 <-> BPMN 2.0 XML: a port of web/loop-engine/bpmn.js (the layout, the extension namespace, the
 * synthetic start/end events, the read rules and the notes are the same; the header of bpmn.js documents them).
 * [toBpmn] writes byte-identical XML to the JS writer; [fromBpmn] reads both the v2 form and legacy BPMN (Fonebrew
 * BpmnArchive files, including the read-only https://aarso.dev/bpmn namespace) through [BpmnGraphMapper].
 * The XML reader ([Xml]) refuses DOCTYPE and ENTITY declarations; nothing is fetched or resolved.
 */
object Bpmn {

    const val BPMN_NS = "http://www.omg.org/spec/BPMN/20100524/MODEL"
    const val BPMNDI_NS = "http://www.omg.org/spec/BPMN/20100524/DI"
    const val DC_NS = "http://www.omg.org/spec/DD/20100524/DC"
    const val DI_NS = "http://www.omg.org/spec/DD/20100524/DI"
    const val XSI_NS = "http://www.w3.org/2001/XMLSchema-instance"
    const val LOOP_V2_NS = "https://fonebrew.dev/bpmn/loop-definition-v2"
    const val FONEBREW_BPMN_NS = "https://fonebrew.dev/bpmn"
    const val LEGACY_AARSO_BPMN_NS = "https://aarso.dev/bpmn"

    private const val PLACEHOLDER = "@bpmn"
    private const val MAX_SAFE_INTEGER = 9007199254740991.0
    private val ELEMENT_BY_CATEGORY = mapOf(
        "MODEL_INFERENCE" to "task", "TYPED_TOOL" to "serviceTask", "HUMAN_DECISION" to "userTask", "BOUNDED_SUBLOOP" to "callActivity", "VERIFIER" to "businessRuleTask",
        "WAIT_EVENT_GATE" to "receiveTask", "ARTIFACT_IMPORT_EXPORT" to "sendTask", "DETERMINISTIC_TRANSFORMATION" to "scriptTask",
    )
    private val GATEWAY_ELEMENT = mapOf("EXCLUSIVE" to "exclusiveGateway", "PARALLEL" to "parallelGateway", "INCLUSIVE" to "inclusiveGateway")
    val BPMN_ELEMENT_KINDS: Map<String, String> = linkedMapOf(
        "startEvent" to "START_EVENT", "endEvent" to "END_EVENT", "task" to "TASK", "userTask" to "USER_TASK", "serviceTask" to "SERVICE_TASK", "scriptTask" to "SCRIPT_TASK",
        "businessRuleTask" to "BUSINESS_RULE_TASK", "manualTask" to "MANUAL_TASK", "sendTask" to "SEND_TASK", "receiveTask" to "RECEIVE_TASK", "callActivity" to "CALL_ACTIVITY",
        "subProcess" to "SUBPROCESS", "exclusiveGateway" to "EXCLUSIVE_GATEWAY", "parallelGateway" to "PARALLEL_GATEWAY", "inclusiveGateway" to "INCLUSIVE_GATEWAY",
    )
    private val GATEWAY_ELEMENTS = setOf("exclusiveGateway", "parallelGateway", "inclusiveGateway", "complexGateway", "eventBasedGateway")

    class BpmnError(val code: String, message: String) : RuntimeException(message)

    class Note(val cls: String, val objectId: String?, val message: String)
    class Read(val definition: MutableMap<String, Any?>, val notes: List<Note>, val format: String)

    private fun m(o: Any?, k: String): Any? = Js.member(o, k)
    private fun nullish(v: Any?) = Js.isNullish(v)
    /** An attribute value from a JS value: null/undefined are not written, anything else is `String(v)`. */
    private fun av(v: Any?): String? = if (nullish(v)) null else Js.toStringValue(v)
    private fun json(v: Any?) = Js.stringify(v)
    private fun list(v: Any?): List<Any?> = v as? List<Any?> ?: emptyList()

    private fun withPlaceholders(obj: Map<*, *>, keys: List<String>): LinkedHashMap<String, Any?> {
        val out = LinkedHashMap<String, Any?>()
        for ((k, v) in obj) out[k as String] = if (k in keys) PLACEHOLDER else v
        return out
    }

    /** Key wrapper with JS Map key semantics for JSON values (SameValueZero on primitives). */
    private fun key(v: Any?): Any? = when (v) {
        is Number -> v.toDouble().let { if (it == 0.0) 0.0 else it }
        else -> v
    }

    private class Ids {
        val used = HashSet<String>()
        fun alloc(wanted: String, prefix: String): String {
            var base = if (Xml.isNCName(wanted)) wanted else "${prefix}_" + buildString { for (c in wanted) append(if (c in 'A'..'Z' || c in 'a'..'z' || c in '0'..'9' || c == '_' || c == '.' || c == '-') c else '_') }
            if (!Xml.isNCName(base)) base = "${prefix}_$base"
            var id = base
            var k = 2
            while (id in used) id = "${base}_${k++}"
            used.add(id)
            return id
        }
    }

    private class Flow(val id: String, val source: String, val target: String, var name: Any?, val edgeJson: Map<*, *>? = null, val synthetic: Boolean = false) {
        val children = ArrayList<Any>()
        var outcomeJson: Map<String, Any?>? = null
        var outcomeIndex: Int? = null
        var outcomeDefault = false
    }

    private fun ext(vararg children: Xml.Node) = Xml.Node("bpmn:extensionElements", emptyList(), children.toList())
    private fun loopEl(local: String, value: String?, attrs: List<Pair<String, String?>> = emptyList()) = Xml.Node("loop:$local", attrs, if (value == null) emptyList() else listOf(value))

    /** BPMN 2.0 XML for a LoopDefinition v2 (bpmn.js toBpmn). Throws [BpmnError] BPMN-NOT-A-LOOP or [Xml.XmlError] XML-CHAR. */
    fun toBpmn(def: Any?): String {
        if (def !is Map<*, *> || def["nodes"] !is List<*>) throw BpmnError("BPMN-NOT-A-LOOP", "toBpmn needs a LoopDefinition v2")
        val nodes = list(def["nodes"])
        val edges = list(def["edges"])
        val gateways = list(def["gateways"])
        val ids = Ids()
        val loopId = m(def, "loopId")
        val processId = ids.alloc(if (Js.truthy(loopId)) Js.toStringValue(loopId) else "loop", "loop")
        val nodeX = LinkedHashMap<Any?, String>()
        val gwX = LinkedHashMap<Any?, String>()
        val startX = ids.alloc("loop_start", "loop")
        for (n in nodes) nodeX[key(m(n, "nodeId"))] = ids.alloc(Js.toStringValue(m(n, "nodeId")), "node")
        for (g in gateways) gwX[key(m(g, "gatewayId"))] = ids.alloc(Js.toStringValue(m(g, "gatewayId")), "gateway")

        val flows = ArrayList<Flow>()
        val incoming = LinkedHashMap<String, MutableList<String>>()
        val outgoing = LinkedHashMap<String, MutableList<String>>()
        fun link(f: Flow): Flow {
            flows.add(f)
            outgoing.getOrPut(f.source) { ArrayList() }.add(f.id)
            incoming.getOrPut(f.target) { ArrayList() }.add(f.id)
            return f
        }
        if (nodeX.containsKey(key(m(def, "startNodeId")))) link(Flow(ids.alloc("loop_start_flow", "flow"), startX, nodeX[key(m(def, "startNodeId"))]!!, null, synthetic = true))
        val gwFlows = LinkedHashMap<Any?, MutableList<Flow>>()
        val gwSources = LinkedHashMap<Any?, LinkedHashSet<Any?>>()
        for (e in edges) {
            val gwId = m(e, "gatewayId")
            val gw = if (!nullish(gwId) && gwX.containsKey(key(gwId))) key(gwId) else null
            val to = nodeX[key(m(e, "toNodeId"))]
            val id = ids.alloc(Js.toStringValue(m(e, "edgeId")), "flow")
            val source = if (gw != null) gwX[gw] else nodeX[key(m(e, "fromNodeId"))]
            if (source == null || to == null) continue
            val f = link(Flow(id, source, to, m(e, "label").let { if (nullish(it)) null else it }, edgeJson = e as Map<*, *>))
            if (gw != null) {
                gwFlows.getOrPut(gw) { ArrayList() }.add(f)
                gwSources.getOrPut(gw) { LinkedHashSet() }.add(key(m(e, "fromNodeId")))
            }
        }
        val undrawn = edges.filter { e -> flows.none { it.edgeJson === e } }
        val gwDefaultFlow = HashMap<Any?, String>()
        val undrawnOutcomes = ArrayList<Any?>()
        for (g in gateways) {
            val gk = key(m(g, "gatewayId"))
            val gx = gwX[gk]!!
            for (src in gwSources[gk].orEmpty()) nodeX[src]?.let { link(Flow(ids.alloc("${Js.toStringValue(m(g, "gatewayId"))}_in", "flow"), it, gx, null, synthetic = true)) }
            val pool = ArrayList(gwFlows[gk].orEmpty())
            val used = HashSet<Flow>()
            fun place(o: Any?, index: Int?, isDefault: Boolean) {
                val target = m(o, "targetNodeId")
                var f = pool.firstOrNull { it !in used && Js.strictEquals(m(it.edgeJson, "toNodeId"), target) && Js.strictEquals(m(it.edgeJson, "label"), m(o, "label")) }
                    ?: pool.firstOrNull { it !in used && Js.strictEquals(m(it.edgeJson, "toNodeId"), target) }
                if (f == null) {
                    if (!nodeX.containsKey(key(target))) {
                        undrawnOutcomes.add(linkedMapOf("gatewayId" to m(g, "gatewayId"), "index" to index?.toLong(), "outcome" to o))
                        return
                    }
                    f = link(Flow(ids.alloc("${Js.toStringValue(m(g, "gatewayId"))}_${Js.toStringValue(m(o, "label"))}", "flow"), gx, nodeX[key(target)]!!, m(o, "label")))
                }
                used.add(f)
                val outcomeJson = withPlaceholders(o as Map<*, *>, listOf("conditionExpression", "targetNodeId"))
                val ce = m(o, "conditionExpression")
                if (!nullish(ce)) {
                    val text = Js.toStringValue(ce)
                    val lang = m(def, "conditionLanguage").let { if (Js.truthy(it)) Js.toStringValue(it) else "fb-cond-1" }
                    f.children.add(Xml.Node("bpmn:conditionExpression", listOf("xsi:type" to "bpmn:tFormalExpression", "language" to lang), if (text == "") emptyList() else listOf(text)))
                }
                f.outcomeJson = outcomeJson; f.outcomeIndex = index; f.outcomeDefault = isDefault
                if (nullish(f.name)) f.name = m(o, "label")
                if (isDefault) gwDefaultFlow[gk] = f.id
            }
            list(m(g, "outcomes").let { if (Js.truthy(it)) it else null }).forEachIndexed { i, o -> place(o, i, false) }
            val dp = m(g, "defaultOrTerminalFailurePath")
            if (Js.truthy(dp)) place(dp, null, true)
        }
        val ends = ArrayList<String>()
        for (t in list(def["terminalNodeIds"])) {
            val nx = nodeX[key(t)] ?: continue
            val ex = ids.alloc("loop_end_${Js.toStringValue(t)}", "end")
            ends.add(ex)
            link(Flow(ids.alloc("loop_end_flow_${Js.toStringValue(t)}", "flow"), nx, ex, null, synthetic = true))
        }

        val top = withPlaceholders(def, listOf("nodes", "edges", "gateways"))
        val extras = ArrayList<Xml.Node>()
        extras.add(loopEl("definition", json(top), listOf("format" to "loop-definition-v2")))
        if (undrawn.isNotEmpty()) extras.add(loopEl("undrawnEdges", json(undrawn)))
        if (undrawnOutcomes.isNotEmpty()) extras.add(loopEl("undrawnOutcomes", json(undrawnOutcomes)))

        fun refs(x: String): List<Xml.Node> = incoming[x].orEmpty().map { Xml.Node("bpmn:incoming", emptyList(), listOf(it)) } + outgoing[x].orEmpty().map { Xml.Node("bpmn:outgoing", emptyList(), listOf(it)) }
        fun nameOf(n: Any?): String? {
            val cfg = m(n, "config")
            val cn = if (Js.truthy(cfg)) m(cfg, "name") else null
            if (cn is String && cn.isNotEmpty()) return cn
            val ex = m(n, "explanation")
            return if (Js.truthy(ex)) Js.toStringValue(ex) else null
        }
        val processKids = ArrayList<Xml.Node>()
        processKids.add(ext(*extras.toTypedArray()))
        processKids.add(Xml.Node("bpmn:startEvent", listOf("id" to startX, "name" to "Start"), listOf(ext(loopEl("synthetic", null))) + refs(startX)))
        for (n in nodes) {
            val el = ELEMENT_BY_CATEGORY[m(n, "category")] ?: "task"
            val nx = nodeX[key(m(n, "nodeId"))]!!
            processKids.add(Xml.Node("bpmn:$el", listOf("id" to nx, "name" to nameOf(n)), listOf(ext(loopEl("node", json(n)))) + refs(nx)))
        }
        for (g in gateways) {
            val gt = m(g, "gatewayType").let { if (Js.truthy(it)) it else "EXCLUSIVE" }
            val el = GATEWAY_ELEMENT[gt] ?: "exclusiveGateway"
            val gk = key(m(g, "gatewayId"))
            val gx = gwX[gk]!!
            processKids.add(Xml.Node("bpmn:$el",
                listOf("id" to gx, "name" to av(m(g, "label")), "gatewayDirection" to "Diverging", "default" to gwDefaultFlow[gk]),
                listOf(ext(loopEl("gateway", json(withPlaceholders(g as Map<*, *>, listOf("outcomes", "defaultOrTerminalFailurePath")))))) + refs(gx)))
        }
        for (ex in ends) processKids.add(Xml.Node("bpmn:endEvent", listOf("id" to ex, "name" to "End"), listOf(ext(loopEl("synthetic", null))) + refs(ex)))
        for (f in flows) {
            val meta = ArrayList<Xml.Node>()
            if (f.synthetic) meta.add(loopEl("synthetic", null))
            if (f.edgeJson != null) meta.add(loopEl("edge", json(f.edgeJson)))
            if (f.outcomeJson != null) meta.add(loopEl("outcome", json(f.outcomeJson), listOf("index" to f.outcomeIndex?.toString(), "role" to (if (f.outcomeDefault) "default" else null))))
            processKids.add(Xml.Node("bpmn:sequenceFlow", listOf("id" to f.id, "name" to av(f.name), "sourceRef" to f.source, "targetRef" to f.target), listOf<Any>(ext(*meta.toTypedArray())) + f.children))
        }

        val shapes = ArrayList<Xml.Node>()
        fun num(v: Double) = Js.numberToString(v)
        fun shape(ref: String, x: Double, y: Double, w: Double, h: Double) = Xml.Node("bpmndi:BPMNShape", listOf("id" to "${ref}_di", "bpmnElement" to ref),
            listOf(Xml.Node("dc:Bounds", listOf("x" to num(x), "y" to num(y), "width" to num(w), "height" to num(h)))))
        fun coord(p: Any?, k: String, d: Double): Double { val v = m(p, k); return if (v is Number && v.toDouble().isFinite()) v.toDouble() else d }
        shapes.add(shape(startX, 40.0, 98.0, 36.0, 36.0))
        nodes.forEachIndexed { i, n ->
            val p = m(n, "presentation").let { if (Js.truthy(it)) it else null }
            shapes.add(shape(nodeX[key(m(n, "nodeId"))]!!, coord(p, "x", 160.0 + 180 * i), coord(p, "y", 80.0), 130.0, 64.0))
        }
        gateways.forEachIndexed { i, g -> shapes.add(shape(gwX[key(m(g, "gatewayId"))]!!, 160.0 + 180 * i, 240.0, 50.0, 50.0)) }
        ends.forEachIndexed { i, ex -> shapes.add(shape(ex, 160.0 + 180 * (nodes.size + i), 98.0, 36.0, 36.0)) }
        for (f in flows) shapes.add(Xml.Node("bpmndi:BPMNEdge", listOf("id" to "${f.id}_di", "bpmnElement" to f.id)))

        val root = Xml.Node("bpmn:definitions",
            listOf("xmlns:bpmn" to BPMN_NS, "xmlns:bpmndi" to BPMNDI_NS, "xmlns:dc" to DC_NS, "xmlns:di" to DI_NS, "xmlns:xsi" to XSI_NS, "xmlns:loop" to LOOP_V2_NS,
                "id" to "defs_$processId", "targetNamespace" to "https://fonebrew.dev/loops", "exporter" to "asoc-loop-engine", "exporterVersion" to ENGINE_VERSION),
            listOf(
                Xml.Node("bpmn:process", listOf("id" to processId, "name" to av(m(def, "name")), "isExecutable" to "false"), processKids),
                Xml.Node("bpmndi:BPMNDiagram", listOf("id" to "${processId}_diagram"), listOf(Xml.Node("bpmndi:BPMNPlane", listOf("id" to "${processId}_plane", "bpmnElement" to processId), shapes))),
            ))
        return Xml.write(root)
    }

    // ───────── read

    private fun loopChild(el: Xml.Element?, local: String): Xml.Element? {
        val ee = Xml.firstElement(el, BPMN_NS, "extensionElements") ?: return null
        return Xml.firstElement(ee, LOOP_V2_NS, local)
    }

    private fun readJson(el: Xml.Element, what: String): Any? = try { MiniJson.parse(Xml.textOf(el)) } catch (e: MiniJson.JsonSyntaxException) {
        throw BpmnError("BPMN-EXTENSION-JSON", "<loop:$what> is not JSON: ${e.message}")
    }

    private class Bounds(val x: Double, val y: Double, val width: Double, val height: Double)

    private fun boundsById(defs: Xml.Element): Map<String?, Bounds> {
        val out = LinkedHashMap<String?, Bounds>()
        for (d in Xml.elementsOf(defs, BPMNDI_NS, "BPMNDiagram", anyNs = false)) for (p in Xml.elementsOf(d, BPMNDI_NS, "BPMNPlane", anyNs = false)) for (s in Xml.elementsOf(p, BPMNDI_NS, "BPMNShape", anyNs = false)) {
            val b = Xml.firstElement(s, DC_NS, "Bounds") ?: continue
            fun num(k: String, d: Double): Double { val v = Js.toNumber(Xml.attrOf(b, k)); return if (v.isFinite()) v else d }
            out[Xml.attrOf(s, "bpmnElement")] = Bounds(num("x", 0.0), num("y", 0.0), num("width", 130.0), num("height", 64.0))
        }
        return out
    }

    /** A JSON number for a coordinate read from XML (kept as the JS value would print). */
    private fun jnum(d: Double): Any = if (d == Math.floor(d) && Math.abs(d) < 9.0e15) d.toLong() else d

    /**
     * Read BPMN 2.0 XML (bpmn.js fromBpmn). options: maxBytes, maxDepth for the XML reader; the rest goes to
     * [BpmnGraphMapper.map] for legacy files. Throws [Xml.XmlError] or [BpmnError].
     */
    fun fromBpmn(xml: String, options: Map<*, *> = emptyMap<String, Any?>()): Read {
        val maxBytes = (options["maxBytes"] as? Number)?.toInt()?.takeIf { it != 0 } ?: Xml.DEFAULT_MAX_BYTES
        val maxDepth = (options["maxDepth"] as? Number)?.toInt()?.takeIf { it != 0 } ?: Xml.DEFAULT_MAX_DEPTH
        val root = Xml.parse(xml, maxBytes, maxDepth)
        if (root.ns != BPMN_NS || root.local != "definitions") throw BpmnError("BPMN-NOT-BPMN", "not a BPMN 2.0 document (root must be bpmn:definitions)")
        val process = Xml.firstElement(root, BPMN_NS, "process") ?: throw BpmnError("BPMN-NO-PROCESS", "the BPMN document has no process")
        val bounds = boundsById(root)
        val defEl = loopChild(process, "definition")
        return if (defEl != null) readV2(process, defEl, bounds) else readLegacy(process, bounds, options)
    }

    @Suppress("UNCHECKED_CAST")
    private fun obj(v: Any?): MutableMap<String, Any?> = v as? MutableMap<String, Any?> ?: LinkedHashMap()

    private class Pending(val o: MutableMap<String, Any?>, val index: Double, val isDefault: Boolean, val order: Double)

    private fun readV2(process: Xml.Element, defEl: Xml.Element, bounds: Map<String?, Bounds>): Read {
        val notes = ArrayList<Note>()
        val top = obj(readJson(defEl, "definition"))
        val kids = Xml.elementsOf(process, BPMN_NS, anyNs = false)
        val flowEls = kids.filter { it.local == "sequenceFlow" }
        val xmlToNode = LinkedHashMap<String?, Any?>()
        val xmlToGateway = LinkedHashMap<String?, Pair<MutableMap<String, Any?>, Xml.Element>>()
        val nodes = ArrayList<Any?>()
        val gateways = ArrayList<MutableMap<String, Any?>>()
        for (el in kids) {
            if (el.local == "sequenceFlow" || el.local == "extensionElements") continue
            if (loopChild(el, "synthetic") != null) continue
            val id = Xml.attrOf(el, "id")
            if (el.local in GATEWAY_ELEMENTS) {
                val gj = loopChild(el, "gateway")
                val g: MutableMap<String, Any?> = if (gj != null) obj(readJson(gj, "gateway")) else linkedMapOf("gatewayId" to id, "exhaustive" to false)
                if (gj == null) notes.add(Note("bpmn-gateway-added", id, "Gateway '$id' has no loop data (added in another tool); it is read as a non-exhaustive exclusive gateway."))
                xmlToGateway[id] = g to el
                gateways.add(g)
                continue
            }
            val nj = loopChild(el, "node")
            if (nj == null) {
                notes.add(Note("bpmn-element-ignored", id, "<${el.name}> '$id' has no loop data (added in another tool) and is not part of the loop."))
                continue
            }
            val n = readJson(nj, "node")
            val b = bounds[id]
            if (n is MutableMap<*, *>) {
                val p = n["presentation"]
                if (b != null && Js.truthy(p) && p is Map<*, *> && p["x"] is Number && p["y"] is Number &&
                    ((p["x"] as Number).toDouble() != b.x || (p["y"] as Number).toDouble() != b.y)) {
                    val np = LinkedHashMap<String, Any?>()
                    for ((k, v) in p) np[k as String] = v
                    np["x"] = jnum(b.x); np["y"] = jnum(b.y)
                    (n as MutableMap<String, Any?>)["presentation"] = np
                }
            }
            xmlToNode[id] = m(n, "nodeId")
            nodes.add(n)
        }
        val edges = ArrayList<Any?>()
        val outcomesByGw = LinkedHashMap<Any?, MutableList<Pending>>()
        for (f in flowEls) {
            if (loopChild(f, "synthetic") != null) continue
            val id = Xml.attrOf(f, "id")
            val src = Xml.attrOf(f, "sourceRef")
            val tgt = Xml.attrOf(f, "targetRef")
            val ej = loopChild(f, "edge")
            val gw = xmlToGateway[src]
            val toNodeId: Any? = if (xmlToNode.containsKey(tgt)) xmlToNode[tgt] else null
            if (ej != null) {
                val e = obj(readJson(ej, "edge"))
                if (!nullish(toNodeId) && !Js.strictEquals(toNodeId, m(e, "toNodeId"))) e["toNodeId"] = toNodeId
                if (gw != null && !Js.strictEquals(m(e, "gatewayId"), m(gw.first, "gatewayId"))) e["gatewayId"] = m(gw.first, "gatewayId")
                if (gw == null && xmlToNode.containsKey(src) && !Js.strictEquals(xmlToNode[src], m(e, "fromNodeId"))) e["fromNodeId"] = xmlToNode[src]
                edges.add(e)
            } else if (loopChild(f, "outcome") == null) {
                notes.add(Note("bpmn-flow-ignored", id, "Sequence flow '$id' has no loop data (added in another tool) and is not part of the loop."))
            }
            if (gw != null) {
                val oj = loopChild(f, "outcome")
                val ce = Xml.firstElement(f, BPMN_NS, "conditionExpression")
                val gwDefault = Xml.attrOf(gw.second, "default")
                val isDefault = gwDefault == id || (gwDefault == null && oj != null && Xml.attrOf(oj, "role") == "default")
                val o: MutableMap<String, Any?> = when {
                    oj != null -> obj(readJson(oj, "outcome"))
                    isDefault || ce != null -> linkedMapOf("label" to (Xml.attrOf(f, "name")?.ifEmpty { null } ?: (if (isDefault) "default" else id)), "conditionExpression" to null, "priority" to null, "targetNodeId" to PLACEHOLDER)
                    else -> continue
                }
                if (o.containsKey("conditionExpression") || ce != null) o["conditionExpression"] = if (ce != null) Xml.textOf(ce) else null
                if (isDefault && !nullish(o["conditionExpression"])) {
                    notes.add(Note("bpmn-default-condition-dropped", id, "Flow '$id' is the gateway's default; its condition '${Js.toStringValue(o["conditionExpression"])}' is not evaluated (a default path is unconditional)."))
                    o["conditionExpression"] = null
                }
                if (!nullish(toNodeId)) o["targetNodeId"] = toNodeId
                val index = if (oj != null && Xml.attrOf(oj, "index") != null) Js.toNumber(Xml.attrOf(oj, "index")) else MAX_SAFE_INTEGER
                val gk = key(m(gw.first, "gatewayId"))
                val l = outcomesByGw.getOrPut(gk) { ArrayList() }
                l.add(Pending(o, index, isDefault, l.size.toDouble()))
            }
        }
        loopChild(process, "undrawnOutcomes")?.let { el ->
            for (u in list(readJson(el, "undrawnOutcomes"))) {
                val idx = m(u, "index")
                outcomesByGw.getOrPut(key(m(u, "gatewayId"))) { ArrayList() }.add(Pending(obj(m(u, "outcome")), if (nullish(idx)) MAX_SAFE_INTEGER else Js.toNumber(idx), nullish(idx), MAX_SAFE_INTEGER))
            }
        }
        for (g in gateways) {
            val l = outcomesByGw[key(m(g, "gatewayId"))].orEmpty()
            val defaults = l.filter { it.isDefault }
            val outs = l.filter { !it.isDefault }.sortedWith { a, b ->
                val d = a.index - b.index
                if (d != 0.0 && !d.isNaN()) (if (d < 0) -1 else 1) else (a.order - b.order).let { if (it < 0) -1 else if (it > 0) 1 else 0 }
            }.map { it.o }
            if (g.containsKey("outcomes") || outs.isNotEmpty()) g["outcomes"] = outs
            if (g.containsKey("defaultOrTerminalFailurePath") || defaults.isNotEmpty()) g["defaultOrTerminalFailurePath"] = defaults.firstOrNull()?.o
        }
        loopChild(process, "undrawnEdges")?.let { edges.addAll(list(readJson(it, "undrawnEdges"))) }
        val out = LinkedHashMap<String, Any?>()
        for ((k, v) in top) out[k] = if (v == PLACEHOLDER) when (k) { "nodes" -> nodes; "edges" -> edges; "gateways" -> gateways; else -> v } else v
        for ((k, v) in listOf("nodes" to nodes, "edges" to edges, "gateways" to gateways)) if (!out.containsKey(k) && v.isNotEmpty()) out[k] = v
        return Read(out, notes, "v2")
    }

    private fun readLegacy(process: Xml.Element, bounds: Map<String?, Bounds>, options: Map<*, *>): Read {
        val nodes = ArrayList<Any?>()
        val edges = ArrayList<Any?>()
        val defaultEdgeIds = ArrayList<Any?>()
        val kids = Xml.elementsOf(process, BPMN_NS, anyNs = false)
        for (c in kids) {
            if (c.local == "sequenceFlow") {
                val ce = Xml.firstElement(c, BPMN_NS, "conditionExpression")
                val cond = if (ce != null) Xml.textOf(ce).trim(::jsSpace) else ""
                edges.add(linkedMapOf("id" to Xml.attrOf(c, "id"), "sourceId" to Xml.attrOf(c, "sourceRef"), "targetId" to Xml.attrOf(c, "targetRef"),
                    "name" to Xml.attrOf(c, "name")?.ifEmpty { null }, "condition" to cond.ifEmpty { null }))
                continue
            }
            val kind = BPMN_ELEMENT_KINDS[c.local] ?: continue
            val ext = LinkedHashMap<String, Any?>()
            val ee = Xml.firstElement(c, BPMN_NS, "extensionElements")
            val meta = if (ee != null) Xml.firstElement(ee, FONEBREW_BPMN_NS, "meta") ?: Xml.firstElement(ee, LEGACY_AARSO_BPMN_NS, "meta") else null
            if (meta != null) for (a in meta.attrs) { if (a.name == "xmlns" || a.prefix == "xmlns") continue; ext[a.local] = a.value }
            val id = Xml.attrOf(c, "id")
            val b = bounds[id] ?: Bounds(0.0, 0.0, 130.0, 64.0)
            nodes.add(linkedMapOf("id" to id, "kind" to kind, "name" to (Xml.attrOf(c, "name") ?: ""), "x" to jnum(b.x), "y" to jnum(b.y), "width" to jnum(b.width), "height" to jnum(b.height), "ext" to ext))
            if (c.local in GATEWAY_ELEMENTS && !Xml.attrOf(c, "default").isNullOrEmpty()) defaultEdgeIds.add(Xml.attrOf(c, "default"))
        }
        for (c in kids) if (c.local in GATEWAY_ELEMENTS && !BPMN_ELEMENT_KINDS.containsKey(c.local)) throw BpmnError("BPMN-UNSUPPORTED", "<${c.name}> '${Xml.attrOf(c, "id")}' is not a gateway kind a loop can run")
        val graph = linkedMapOf("id" to Xml.attrOf(process, "id"), "name" to (Xml.attrOf(process, "name") ?: ""), "nodes" to nodes, "edges" to edges)
        val opts = LinkedHashMap<Any?, Any?>(options)
        opts["defaultEdgeIds"] = defaultEdgeIds + list(options["defaultEdgeIds"])
        val r = BpmnGraphMapper.map(graph, opts)
        return Read(r.definition, r.notes.map { Note(it.cls, it.objectId, it.message) }, "legacy")
    }

    /** JavaScript's String.prototype.trim whitespace set. */
    fun jsSpace(c: Char): Boolean = c == ' ' || c == '\t' || c == '\n' || c == '\r' || c == '\u000B' || c == '\u000C' || c == ' ' || c == '﻿' || c == ' ' || c == ' ' || Character.getType(c) == Character.SPACE_SEPARATOR.toInt()
}
