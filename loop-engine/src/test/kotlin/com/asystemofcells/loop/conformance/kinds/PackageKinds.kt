package com.asystemofcells.loop.conformance.kinds

import com.asystemofcells.loop.canon.CanonicalizationError
import com.asystemofcells.loop.canon.Digest
import com.asystemofcells.loop.engine.PackageScan

/** JVM handlers for `packageContentDigest` and `packageScan` (same inputs and observations as the JS handlers). */
object PackageKinds {

    /** input { files: [{ path, text }] } -> { algorithm, digestHex, byteLength, fileList } | { error: { code, path, name } } */
    fun packageContentDigest(input: Any?): Any? {
        val files = ((input as Map<*, *>)["files"] as List<*>).map { f -> (f as Map<*, *>).let { Digest.PackageFile(it["path"] as String, it["text"] as String) } }
        return try {
            val r = Digest.packageContentDigest(files)
            linkedMapOf("algorithm" to r.algorithm, "digestHex" to r.digestHex, "byteLength" to r.byteLength, "fileList" to r.fileList)
        } catch (e: CanonicalizationError) {
            mapOf("error" to linkedMapOf("code" to e.code, "path" to e.path, "name" to "CanonicalizationError"))
        }
    }

    /** { package } | { definition } -> { findings: [{code, severity, nonDismissible}] } deduplicated, sorted by code;
     *  { mode, document | text, limits? } -> { ok, findings: [{code, severity, path, nonDismissible, class}] } */
    fun packageScan(input: Any?): Any? {
        val m = input as Map<*, *>
        if (m.containsKey("mode") || m.containsKey("document") || m.containsKey("text")) {
            val limits = PackageScan.DEFAULT_LIMITS.with(m["limits"] as Map<*, *>?)
            val subject = if (m.containsKey("text")) m["text"] else m["document"]
            val r = if (m["mode"] == "definition") PackageScan.scanDefinition(subject, limits) else PackageScan.scanPackage(subject, limits)
            return linkedMapOf("ok" to r.ok, "findings" to r.findings.map { linkedMapOf("code" to it.code, "severity" to it.severity, "path" to it.path, "nonDismissible" to it.nonDismissible, "class" to it.cls) })
        }
        val r = if (m.containsKey("package")) PackageScan.scanPackage(m["package"]) else PackageScan.scanDefinition(m["definition"])
        val seen = LinkedHashMap<String, Map<String, Any?>>()
        for (f in r.findings) seen["${f.code}|${f.severity}|${f.nonDismissible}"] = linkedMapOf("code" to f.code, "severity" to f.severity, "nonDismissible" to f.nonDismissible)
        return mapOf("findings" to seen.values.sortedBy { it["code"] as String })
    }
}
