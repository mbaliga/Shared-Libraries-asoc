package com.asystemofcells.loop.conformance.kinds

import com.asystemofcells.loop.engine.Compat
import com.asystemofcells.loop.engine.JsonSchema

/** JVM handler for the `compat` kind (web/loop-engine/test/conformance/kinds/compat.js: same input and observation). */
object CompatKinds {

    @Suppress("UNCHECKED_CAST")
    fun compat(input: Any?): Any? {
        val m = input as Map<*, *>
        val opts = LinkedHashMap<Any?, Any?>(m["options"] as? Map<*, *> ?: emptyMap<String, Any?>())
        opts["manifest"] = m["manifest"]
        val r = try { Compat.report(m["definition"], Compat.profileFromServers(m["profile"]), opts) } catch (e: Compat.JsTypeError) {
            return mapOf("error" to linkedMapOf("name" to "TypeError", "message" to e.message))
        }
        val axes = r["axisOutcomes"] as List<Map<String, Any?>>
        fun by(f: (Map<String, Any?>) -> Any?) = LinkedHashMap<String, Any?>().apply { for (a in axes) put(a["axis"] as String, f(a)) }
        val errs = JsonSchema.validate(JsonSchema.loopCompatibilityReportSchema, r)
        val findings = r["findings"] as List<Map<String, Any?>>
        val cacheKey = r["cacheKey"] as Map<String, Any?>
        return linkedMapOf(
            "outcome" to r["outcome"], "runnable" to r["runnable"], "perNode" to r["perNode"],
            "axes" to by { it["outcome"] }, "axisRemediation" to by { it["remediationType"] }, "evaluated" to by { it["evaluated"] },
            "codes" to findings.map { it["registryCode"] as String }.toSortedSet().toList(),
            "findings" to findings.map { linkedMapOf("code" to it["code"], "registryCode" to it["registryCode"], "axis" to it["axis"], "severity" to it["severity"], "node" to it["node"], "remediationType" to it["remediationType"]) },
            "report" to linkedMapOf(
                "schemaValid" to errs.isEmpty(), "schemaErrorPaths" to errs.map { it.path }.toSortedSet().toList(), "phoneAuthoritative" to r["phoneAuthoritative"], "preview" to (r["preview"] == true),
                "overallOutcome" to r["overallOutcome"], "packageDigestBasis" to r["packageDigestBasis"], "profileDefaults" to r["profileDefaults"],
                "cacheKey" to linkedMapOf("engineVersion" to cacheKey["engineVersion"], "deviceOsProfile" to cacheKey["deviceOsProfile"], "distributionFlavor" to cacheKey["distributionFlavor"]),
                "loopId" to r["loopId"], "semanticVersion" to r["semanticVersion"],
            ),
        )
    }
}
