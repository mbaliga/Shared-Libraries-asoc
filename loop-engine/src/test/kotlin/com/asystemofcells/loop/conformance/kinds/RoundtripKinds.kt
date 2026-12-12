package com.asystemofcells.loop.conformance.kinds

import com.asystemofcells.loop.canon.Digest
import com.asystemofcells.loop.engine.BpmnGraphMapper
import com.asystemofcells.loop.engine.Conditions
import com.asystemofcells.loop.engine.Gateway
import com.asystemofcells.loop.engine.GraphRunner
import com.asystemofcells.loop.engine.Validate
import com.asystemofcells.loop.canon.Canonical
import com.asystemofcells.loop.canon.CanonicalizationError
import com.asystemofcells.loop.engine.Bpmn
import com.asystemofcells.loop.engine.Compat
import com.asystemofcells.loop.engine.Js
import com.asystemofcells.loop.engine.Library
import com.asystemofcells.loop.engine.Package
import com.asystemofcells.loop.engine.Xml

/** JVM handler for the `roundtrip` kind: the codec ops of web/loop-engine/test/conformance/roundtrip-codec.js (package,
 *  decode, bpmn, bpmnRead, bpmngraph, importAny) and the library op of kinds/roundtrip.js ([LibraryScript]). */
object RoundtripKinds {

    private fun errorCodes(d: Map<*, *>) = Validate.validateDefinition(d).findings.filter { it.severity == "ERROR" }.map { it.code }.toSortedSet().toList()
    private fun digestOrNull(d: Any?) = try { Digest.semanticDigest(d).digest } catch (_: Exception) { null }

    @Suppress("UNCHECKED_CAST")
    private fun routeOf(def: Map<*, *>, nodeId: Any?, output: Any?): Any? {
        // a route from a node the definition does not have is "no route" (JS: def.nodes.find gives undefined)
        val node = GraphRunner.maps(def["nodes"]).firstOrNull { it["nodeId"] == nodeId } ?: emptyMap<String, Any?>()
        val outgoing = GraphRunner.maps(def["edges"]).filter { it["fromNodeId"] == nodeId } as List<Map<String, Any?>>
        val gwId = outgoing.firstOrNull { it["gatewayId"] != null && it["gatewayId"] != "" }?.get("gatewayId")
        val gateway = if (gwId != null) GraphRunner.maps(def["gateways"]).firstOrNull { it["gatewayId"] == gwId } else null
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
            "package" -> pkg(m)
            "decode" -> decode(m)
            "bpmn" -> bpmn(m)
            "bpmnRead" -> bpmnRead(m)
            "importAny" -> importAny(m)
            "library" -> LibraryScript.run(m)
            else -> throw IllegalArgumentException("roundtrip: unknown op \"${m["op"]}\"")
        }
    }

    /** The error observation { code, name, findings: [{ code, class }] } (roundtrip-codec.js errOf). */
    fun errOf(e: Throwable): Map<String, Any?> = when (e) {
        is Package.PackageError -> linkedMapOf("code" to e.code, "name" to "PackageError", "findings" to e.findings.map { linkedMapOf("code" to it.code, "class" to it.cls) })
        is Xml.XmlError -> linkedMapOf("code" to e.code, "name" to "XmlError", "findings" to emptyList<Any?>())
        is Bpmn.BpmnError -> linkedMapOf("code" to e.code, "name" to "BpmnError", "findings" to emptyList<Any?>())
        is CanonicalizationError -> linkedMapOf("code" to e.code, "name" to "CanonicalizationError", "findings" to emptyList<Any?>())
        else -> linkedMapOf("code" to null, "name" to (e::class.simpleName ?: "Error"), "findings" to emptyList<Any?>())
    }

    private fun findingClasses(fs: List<Map<String, Any?>>) = fs.filter { it["severity"] == "ERROR" }.map { linkedMapOf("code" to it["code"], "class" to it["class"]) }
    private fun noteClasses(ns: List<Bpmn.Note>) = ns.map { it.cls }.toSortedSet().toList()

    private fun pkg(m: Map<*, *>): Any? {
        val definition = m["definition"]
        val options = m["options"] as? Map<*, *> ?: emptyMap<String, Any?>()
        val first = try { Package.encode(definition, options) } catch (e: Exception) { return linkedMapOf("exported" to false, "error" to errOf(e)) }
        val back = Package.decode(first.text)
        val out = linkedMapOf<String, Any?>(
            "exported" to true,
            "inventory" to (first.manifest["packageInventory"] as List<*>).map { (it as Map<*, *>).let { e -> listOf(e["path"], e["classification"]) } },
            "decoded" to back.ok, "format" to back.format, "signatureState" to back.signatureState, "findings" to findingClasses(back.findings.map { it.toJson() }), "notes" to noteClasses(back.notes),
            "semanticDigest" to first.semanticDigest, "semanticDigestEqual" to (back.semanticDigest == first.semanticDigest),
        )
        if (!back.ok) return out
        val again = Package.encode(back.definition, options)
        @Suppress("UNCHECKED_CAST") fun fileOf(e: Package.Encoded) = (e.document["files"] as Map<String, Any?>)["definition.json"]
        out["definitionJsonIdentical"] = fileOf(again) == fileOf(first)
        val firstHex = first.manifest["packageContentDigest"].let { (it as Map<*, *>)["digestHex"] }
        out["packageContentDigestEqual"] = (again.manifest["packageContentDigest"] as Map<*, *>)["digestHex"] == firstHex && back.packageContentDigest?.get("digestHex") == firstHex
        out["reexportIdentical"] = again.text == first.text
        out["definitionEqualsCanonicalInput"] = Canonical.canonicalize(back.definition) == Canonical.canonicalize(definition)
        out["valid"] = Validate.validateDefinition(back.definition).valid
        return out
    }

    private fun decode(m: Map<*, *>): Any? {
        val r = Package.decode(if (m.containsKey("text")) m["text"] else m["document"], m["options"] as? Map<*, *> ?: emptyMap<String, Any?>())
        return linkedMapOf(
            "ok" to r.ok, "format" to r.format, "signatureState" to r.signatureState, "findings" to findingClasses(r.findings.map { it.toJson() }), "notes" to noteClasses(r.notes),
            "integrity" to r.integrity, "semanticDigest" to r.semanticDigest, "loopId" to r.definition?.get("loopId"),
            "errorCodes" to r.definition?.let { errorCodes(it) },
        )
    }

    private fun bpmn(m: Map<*, *>): Any? {
        val definition = m["definition"]
        val xml = try { Bpmn.toBpmn(definition) } catch (e: Exception) { return linkedMapOf("written" to false, "error" to errOf(e)) }
        val r = Bpmn.fromBpmn(xml)
        val a = digestOrNull(definition)
        val b = digestOrNull(r.definition)
        return linkedMapOf("written" to true, "format" to r.format, "notes" to noteClasses(r.notes), "definitionsEqual" to (Js.stringify(r.definition) == Js.stringify(definition)),
            "semanticDigestEqual" to (a != null && a == b), "semanticDigest" to b)
    }

    private fun bpmnRead(m: Map<*, *>): Any? {
        val r = try { Bpmn.fromBpmn(m["xml"] as String) } catch (e: Exception) { return linkedMapOf("error" to errOf(e)) }
        val d = r.definition
        return linkedMapOf(
            "format" to r.format, "notes" to noteClasses(r.notes), "loopId" to d["loopId"], "startNodeId" to d["startNodeId"], "terminalNodeIds" to d["terminalNodeIds"],
            "nodes" to GraphRunner.maps(d["nodes"]).map { linkedMapOf("nodeId" to it["nodeId"], "category" to it["category"], "config" to it["config"]) }, "errorCodes" to errorCodes(d),
            "routes" to (m["routes"] as? List<*>).orEmpty().map { q -> (q as Map<*, *>).let { routeOf(d, it["nodeId"], it["output"]) } },
        )
    }

    private fun importAny(m: Map<*, *>): Any? {
        val text = if (m.containsKey("text")) m["text"] as String else Js.stringify(m["document"])
        val r = Library.importAny(text, m["name"] as? String ?: "")
        return linkedMapOf(
            "format" to r.format, "loops" to r.loops.map { "${Js.toStringValue(it["loopId"])}@${Js.toStringValue(it["semanticVersion"])}" },
            "rejected" to r.rejected.map { linkedMapOf("code" to it.code) }, "notes" to noteClasses(r.notes), "findings" to findingClasses(r.findings),
            "signatureState" to r.pkg?.get("signatureState"),
        )
    }
}
