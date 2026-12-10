package com.asystemofcells.loop.conformance.kinds

import com.asystemofcells.loop.engine.Conditions
import com.asystemofcells.loop.engine.Gateway
import com.asystemofcells.loop.engine.Js
import com.asystemofcells.loop.engine.Params

/** JVM handlers for the `condition`, `gateway` and `params` kinds (same inputs and observations as the JS handlers). */
object ConditionKinds {

    // as a JS destructuring default: only an absent key takes the default; an explicit null stays null (w2fix-b, verify:parity minor 4)
    private fun Map<*, *>.opt(k: String, default: Any?): Any? = if (containsKey(k)) this[k] else default

    /** input { expression, output, params?, round?, usage?, language?, fields? } -> { value, warnings? } | { rejected, error } */
    fun condition(input: Any?): Any? {
        val m = input as Map<*, *>
        val expression = m["expression"] as String?
        val language = m["language"] as String?
        val fields = (m["fields"] as? List<*>)?.map { it as String }
        val c = Conditions.check(expression, language, fields)
        if (!c.ok) return linkedMapOf("rejected" to true, "error" to c.error)
        return try {
            val scope = Conditions.makeScope(m.opt("output", ""), m.opt("params", emptyMap<String, Any?>()), m.opt("round", 0.0), m.opt("usage", emptyMap<String, Any?>()))
            val value = Conditions.evalCondition(expression ?: "", scope, language)
            if (fields != null) linkedMapOf("value" to value, "warnings" to c.warnings) else linkedMapOf("value" to value)
        } catch (e: Conditions.CondError) {
            linkedMapOf("rejected" to true, "error" to e.message)
        }
    }

    /** input { gateway, outgoing, output, params?, round?, usage?, nodeId?, language? } -> { edgeId, targetNodeId, via, reason } | { noRoute } | { evaluationError } */
    @Suppress("UNCHECKED_CAST")
    fun gateway(input: Any?): Any? {
        val m = input as Map<*, *>
        val output = m.opt("output", "")
        val scope = Conditions.makeScope(output, m.opt("params", emptyMap<String, Any?>()), m.opt("round", 0.0), m.opt("usage", emptyMap<String, Any?>()))
        val ctx = Gateway.Context(
            node = mapOf("nodeId" to (m["nodeId"] as String? ?: "source")), gateway = m["gateway"] as Map<*, *>?, output = output,
            outgoing = (m["outgoing"] as List<*>).map { it as Map<String, Any?> }, scope = scope, language = m["language"] as String?,
        )
        return try {
            val picked = Gateway.ConditionPolicy.choose(ctx) ?: return mapOf("noRoute" to true)
            linkedMapOf("edgeId" to picked.edge["edgeId"], "targetNodeId" to picked.edge["toNodeId"], "via" to picked.via, "reason" to picked.reason)
        } catch (e: Gateway.GatewayEvaluationError) {
            mapOf("evaluationError" to true)
        }
    }

    /** input { op, text?, definition?, objective?, params? } -> { result } */
    fun params(input: Any?): Any? {
        val m = input as Map<*, *>
        val def = m["definition"] as Map<*, *>? ?: mapOf("nodes" to emptyList<Any?>())
        val objective = m["objective"] as String? ?: ""
        val params = m["params"] as Map<*, *>? ?: emptyMap<String, Any?>()
        return when (m["op"]) {
            "placeholdersIn" -> mapOf("result" to Params.placeholdersIn(m["text"] as String?))
            "scan" -> mapOf("result" to Params.scan(def, objective))
            "missing" -> mapOf("result" to Params.missing(def, objective, params))
            "substitute" -> mapOf("result" to Params.substitute(m["text"]?.let { Js.toStringValue(it) }, params))
            else -> mapOf("error" to "unknown params op '${m["op"]}'")
        }
    }
}
