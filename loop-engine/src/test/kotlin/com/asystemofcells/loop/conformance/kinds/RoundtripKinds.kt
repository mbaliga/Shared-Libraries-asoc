package com.asystemofcells.loop.conformance.kinds

import com.asystemofcells.loop.canon.Digest
import com.asystemofcells.loop.engine.BpmnGraphMapper
import com.asystemofcells.loop.engine.Conditions
import com.asystemofcells.loop.engine.Gateway
import com.asystemofcells.loop.engine.GraphRunner
import com.asystemofcells.loop.engine.Validate

/** JVM handler for the `roundtrip` kind (web/loop-engine/test/conformance/roundtrip-codec.js). Only `bpmngraph` is
 *  ported so far; the XML, BPMN, .floop.json and importAny ops report that they are not implemented on the JVM. */
object RoundtripKinds {

    private fun errorCodes(d: Map<*, *>) = Validate.validateDefinition(d).findings.filter { it.severity == "ERROR" }.map { it.code }.toSortedSet().toList()
    private fun digestOrNull(d: Any?) = try { Digest.semanticDigest(d).digest } catch (_: Exception) { null }

    @Suppress("UNCHECKED_CAST")
    private fun routeOf(def: Map<*, *>, nodeId: Any?, output: Any?): Any? {
        val node = GraphRunner.maps(def["nodes"]).first { it["nodeId"] == nodeId }
        val outgoing = GraphRunner.maps(def["edges"]).filter { it["fromNodeId"] == nodeId } as List<Map<String, Any?>>
        val gwId = outgoing.firstOrNull { it["gatewayId"] != null && it["gatewayId"] != "" }?.get("gatewayId")
        val gateway = if (gwId != null) GraphRunner.maps(def["gateways"]).first { it["gatewayId"] == gwId } else null
        val picked = Gateway.ConditionPolicy.choose(Gateway.Context(node, gateway, output, outgoing, Conditions.makeScope(output), def["conditionLanguage"] as String?))
        return picked?.edge?.get("toNodeId")
    }

    fun roundtrip(input: Any?): Any? {
        val m = input as Map<*, *>
        return when (m["op"]) {
            "bpmngraph" -> {
                val r = BpmnGraphMapper.map(m["graph"], m["options"] as Map<*, *>? ?: emptyMap<String, Any?>())
                val d = r.definition
                linkedMapOf(
                    "notes" to r.notes.map { it.cls }.toSortedSet().toList(),
                    "suggestions" to r.notes.filter { it.suggestion != null }.map { linkedMapOf<String, Any?>("class" to it.cls, "objectId" to it.objectId) + it.suggestion!! },
                    "startNodeId" to d["startNodeId"], "terminalNodeIds" to d["terminalNodeIds"],
                    "nodes" to GraphRunner.maps(d["nodes"]).map { linkedMapOf("nodeId" to it["nodeId"], "category" to it["category"], "config" to it["config"]) },
                    "gateways" to d["gateways"], "errorCodes" to errorCodes(d), "semanticDigest" to digestOrNull(d),
                    "routes" to (m["routes"] as? List<*>).orEmpty().map { q -> (q as Map<*, *>).let { routeOf(d, it["nodeId"], it["output"]) } },
                )
            }
            else -> mapOf("harnessError" to "roundtrip op '${m["op"]}' is not implemented on the JVM yet")
        }
    }
}
