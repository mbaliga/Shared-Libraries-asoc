package com.asystemofcells.loop.conformance.kinds

import com.asystemofcells.loop.engine.Validate

/** JVM handler for the `validate` kind: input { definition } -> { valid, findings: [{code, severity, objectId}] },
 *  deduplicated and sorted by code|severity|objectId in UTF-16 order, as the JS handler. */
object ValidateKinds {
    fun validate(input: Any?): Any? {
        val r = Validate.validateDefinition((input as Map<*, *>)["definition"])
        val seen = LinkedHashMap<String, Map<String, Any?>>()
        for (f in r.findings) {
            val k = linkedMapOf("code" to f.code, "severity" to f.severity, "objectId" to f.objectId)
            seen["${f.code}|${f.severity}|${f.objectId ?: ""}"] = k
        }
        return linkedMapOf("valid" to r.valid, "findings" to seen.entries.sortedBy { it.key }.map { it.value })
    }
}
