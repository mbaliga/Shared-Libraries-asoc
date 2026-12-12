package com.asystemofcells.loop.engine

import com.asystemofcells.loop.canon.Canonical
import com.asystemofcells.loop.canon.CanonicalizationError
import com.asystemofcells.loop.canon.Digest
import com.asystemofcells.loop.json.MiniJson

/**
 * Loop import through one door: a port of web/loop-engine/library.js `importLoops` (the loop-file stages 1-5:
 * parse with the cap, scan all-or-nothing, rule validation, compatibility, identity) and `importAny` (WP-12: routes a
 * `.floop.json` package, a legacy Fonebrew package, BPMN 2.0 XML, a legacy BpmnGraph or a loop file to the same stages).
 * Nothing is stored here; a host library installs the candidates. No network, no clock.
 */
object Library {

    const val BUNDLE_FORMAT = "asoc.loops"
    const val BUNDLE_VERSION = 1

    /** A release identity (lineage.js releaseIdentity). */
    class Identity(val loopId: Any?, val semanticVersion: Any?, val semanticDigest: String, val packageDigest: Map<String, Any?>)

    /** An installed release as identityStatus sees it. */
    class Installed(val loopId: Any?, val semanticVersion: Any?, val semanticDigest: String?, val source: String? = null)

    class Rejected(val name: String, val stage: String, val errors: List<String>, val code: String? = null, val findings: List<Map<String, Any?>>? = null, val compat: Map<String, Any?>? = null) {
        fun toJson(): Map<String, Any?> = linkedMapOf("name" to name, "stage" to stage, "errors" to errors, "code" to code, "findings" to findings, "compat" to compat)
    }

    class Candidate(
        val def: Map<String, Any?>, val identity: Identity, val compat: Map<String, Any?>?, val status: String,
        val validation: Map<String, Any?> = emptyMap(), val scan: Map<String, Any?>? = null, val sourceDigest: Map<String, Any?>? = null, val warnings: List<String> = emptyList(),
    )

    class ImportResult(
        val loops: List<Map<String, Any?>>,
        val rejected: List<Rejected>,
        val alreadyInstalled: List<Map<String, Any?>>,
        val candidates: List<Candidate> = emptyList(),
        val format: String? = null,
        val notes: List<Bpmn.Note> = emptyList(),
        val findings: List<Map<String, Any?>> = emptyList(),
        val pkg: Map<String, Any?>? = null,
    )

    fun definitionPackageDigest(def: Any?): Map<String, Any?> {
        val bytes = Digest.utf8(Canonical.canonicalize(def))
        val list = Canonical.canonicalize(listOf(listOf("definition.json", bytes.size.toLong(), Digest.sha256Hex(bytes))))
        return linkedMapOf("algorithm" to "SHA-256", "digestHex" to Digest.sha256Hex(list), "byteLength" to Digest.utf8(list).size.toLong())
    }

    fun integrityOfText(text: String): Map<String, Any?> = linkedMapOf("algorithm" to "SHA-256", "digestHex" to Digest.sha256Hex(Digest.utf8(text)), "byteLength" to Digest.utf8(text).size.toLong())

    /** Throws [CanonicalizationError] on a definition the canonical profile cannot write. */
    fun releaseIdentity(def: Map<*, *>): Identity = Identity(Js.member(def, "loopId"), Js.member(def, "semanticVersion"), Digest.semanticDigest(def).digest, definitionPackageDigest(def))

    /** 'new' | 'update' | 'already-installed' | 'conflict'. */
    fun identityStatus(id: Identity, installed: List<Installed>): String {
        val same = installed.filter { Js.strictEquals(it.loopId, id.loopId) }
        if (same.isEmpty()) return "new"
        val sameVersion = same.filter { Js.strictEquals(it.semanticVersion, id.semanticVersion) }
        if (sameVersion.any { !it.semanticDigest.isNullOrEmpty() && it.semanticDigest == id.semanticDigest }) return "already-installed"
        if (sameVersion.isNotEmpty()) return "conflict"
        // a built-in's loopId belongs to the app: an import never installs beside it or takes it over (LOOP-ID-002)
        if (same.any { it.source == "built-in" }) return "conflict"
        if (same.any { it.source == "yours" || !Js.truthy(it.semanticVersion) }) return "conflict"
        return "update"
    }

    /** designer.js validateLoop(def, null): the rule validation plus the designer's step-count checks. */
    fun validateLoop(def: Any?, maxSteps: Int = 40): Pair<Boolean, List<Map<String, Any?>>> {
        val findings = ArrayList<Map<String, Any?>>()
        if (def !is Map<*, *> || def["nodes"] !is List<*>) {
            findings.add(linkedMapOf("code" to "DESIGNER-NOT-A-LOOP", "severity" to "ERROR", "message" to "this is not a loop definition", "objectId" to null))
            return false to findings
        }
        for (f in Validate.validateDefinition(def).findings) findings.add(linkedMapOf("code" to f.code, "severity" to f.severity, "message" to f.message, "objectId" to f.objectId))
        val n = (def["nodes"] as List<*>).size
        if (n > maxSteps) findings.add(linkedMapOf("code" to "DESIGNER-MAX-STEPS", "severity" to "ERROR", "message" to "a loop can have at most $maxSteps steps", "objectId" to null))
        val steps = (def["budgets"] as? Map<*, *>)?.get("steps")
        val want = n * 4 + 6
        if (steps is Number && steps.toDouble().let { it.isFinite() && it == Math.floor(it) } && steps.toDouble() < want)
            findings.add(linkedMapOf("code" to "DESIGNER-BUDGET-STEPS", "severity" to "WARNING", "message" to "budgets.steps is ${Js.numberToString(steps.toDouble())}", "objectId" to "budgets"))
        return findings.none { it["severity"] == "ERROR" } to findings
    }

    private fun clone(v: Any?): Any? = MiniJson.parse(Js.stringify(v))

    private class LoopFile(val list: List<Any?>, val warnings: List<PackageScan.Finding>, val fatal: Rejected?, val patternsVersion: String? = null, val sourceDigest: Map<String, Any?>? = null)

    private fun readLoopFile(input: Any?, limits: PackageScan.Limits): LoopFile {
        fun fail(stage: String, errors: List<String>, findings: List<PackageScan.Finding> = emptyList()) = LoopFile(emptyList(), emptyList(), Rejected("file", stage, errors, findings = findings.map { it.toJson() }))
        val scan = PackageScan.scanPackage(input, limits)
        if (scan.shape == null) {
            if (input is String && scan.findings.any { it.cls == "malformed-json" }) {
                val msg = try { MiniJson.parse(input); "malformed" } catch (e: MiniJson.JsonSyntaxException) { e.message ?: "malformed" }
                return fail("REJECTED_UNSAFE", listOf("this is not JSON: $msg"), scan.findings)
            }
            return fail("REJECTED_UNSAFE", listOf("the file is larger than ${limits.maxDocumentBytes} bytes, or could not be read (${scan.findings.joinToString(", ") { it.code + " " + it.cls }})"), scan.findings)
        }
        val j = if (input is String) MiniJson.parse(input) else input
        if (j is Map<*, *> && j.containsKey("format") && j["format"] != BUNDLE_FORMAT) return fail("REJECTED_POLICY", listOf("this is a \"${Js.toStringValue(j["format"])}\" file, not a loop file"))
        if ((j is Map<*, *>) && j["formatVersion"] != null && Js.compare(">", j["formatVersion"], BUNDLE_VERSION.toDouble())) return fail("REJECTED_POLICY", listOf("this file is loop format version ${Js.toStringValue(j["formatVersion"])}; this app reads up to $BUNDLE_VERSION"))
        if (scan.shape == "floop-json" || scan.shape == "legacy-package") return fail("REJECTED_POLICY", listOf("this is a loop package (.floop.json); it is read by importAny, not as a loop file"))
        if (!scan.ok) {
            val errs = scan.findings.filter { it.severity == "ERROR" }
            return fail("REJECTED_UNSAFE", errs.map { "${it.code}${if (it.path.isNotEmpty()) " at " + it.path else ""} (${it.cls})" }.distinct(), scan.findings)
        }
        val list = when {
            j is List<*> -> j
            j is Map<*, *> && j["loops"] is List<*> -> j["loops"] as List<*>
            else -> listOf(j)
        }
        return LoopFile(list, scan.findings.filter { it.severity != "ERROR" }, null, scan.patternsVersion, integrityOfText(if (input is String) input else Js.stringify(input)))
    }

    /**
     * library.js importLoops: loops out of imported text (or a parsed value) through stages 1-5, storing nothing.
     * [profile] is a compatibility profile ([Compat.profileFromServers]); null skips the compatibility stage.
     */
    @Suppress("UNCHECKED_CAST")
    fun importLoops(input: Any?, installedIn: List<Installed> = emptyList(), existingIds: List<String> = emptyList(), profile: Map<String, Any?>? = null, limits: PackageScan.Limits = PackageScan.DEFAULT_LIMITS): ImportResult {
        val loops = ArrayList<Map<String, Any?>>()
        val rejected = ArrayList<Rejected>()
        val already = ArrayList<Map<String, Any?>>()
        val candidates = ArrayList<Candidate>()
        val file = readLoopFile(input, limits)
        if (file.fatal != null) return ImportResult(loops, listOf(file.fatal), already)
        val installed = ArrayList(installedIn + existingIds.map { Installed(it, null, null) })
        for (raw in file.list) {
            val def = clone(raw ?: emptyMap<String, Any?>())
            val nm = (def as? Map<*, *>)?.let { d -> listOf(d["name"], d["loopId"]).firstOrNull { Js.truthy(it) } }?.let { Js.toStringValue(it) } ?: "loop"
            val (ok, findings) = validateLoop(def)
            if (!ok) {
                rejected.add(Rejected(nm, "REJECTED_POLICY", findings.filter { it["severity"] == "ERROR" }.map { "${it["code"]}: ${it["message"]}" }.distinct(), findings = findings))
                continue
            }
            def as Map<String, Any?>
            val id = try { releaseIdentity(def) } catch (e: CanonicalizationError) { rejected.add(Rejected(nm, "REJECTED_POLICY", listOf("${e.code}: ${e.message}"), e.code)); continue }
            val compat = if (profile != null) Compat.evaluate(def, profile) else null
            if (compat != null && (compat["outcome"] == "BLOCKED" || compat["outcome"] == "UNSUPPORTED")) {
                rejected.add(Rejected(nm, "BLOCKED_INCOMPATIBLE", Compat.errorsOf(compat), compat = compat)); continue
            }
            when (identityStatus(id, installed)) {
                "already-installed" -> { already.add(linkedMapOf("loopId" to id.loopId, "semanticVersion" to id.semanticVersion, "semanticDigest" to id.semanticDigest)); continue }
                "conflict" -> {
                    if (installed.any { Js.strictEquals(it.loopId, id.loopId) && it.source == "built-in" }) {
                        rejected.add(Rejected(nm, "REJECTED_POLICY", listOf("LOOP-ID-002: ${Js.toStringValue(id.loopId)} is the id of a loop built into this app; an imported loop can never take it over. Ask the author to publish it under its own loopId."), "LOOP-ID-002"))
                        continue
                    }
                    rejected.add(Rejected(nm, "REJECTED_POLICY", listOf("LOOP-ID-002: ${Js.toStringValue(id.loopId)}@${Js.toStringValue(id.semanticVersion)} is already here with different content (package digest ${(id.packageDigest["digestHex"] as String).take(12)}…); an installed release is never replaced in place. Ask the author for a new version."), "LOOP-ID-002"))
                    continue
                }
                else -> {}
            }
            val status = identityStatus(id, installed)
            installed.add(Installed(id.loopId, id.semanticVersion, id.semanticDigest, "imported"))
            loops.add(def)
            candidates.add(Candidate(def, id, compat, status,
                validation = linkedMapOf("rulesetVersion" to Validate.RULESET_VERSION, "findings" to findings.map { linkedMapOf("code" to it["code"], "severity" to it["severity"], "objectId" to it["objectId"]) }),
                scan = linkedMapOf("patternsVersion" to file.patternsVersion, "warnings" to file.warnings.map { it.code }), sourceDigest = file.sourceDigest,
                warnings = file.warnings.map { "${it.code}${if (it.path.isNotEmpty()) " at " + it.path else ""}" }))
        }
        return ImportResult(loops, rejected, already, candidates)
    }

    /** Options for [importAny]: the import stages' inputs, and `library` to hand the definition to a host library instead. */
    class AnyOptions(
        val limits: Map<*, *>? = null,
        val profile: Map<String, Any?>? = null,
        val installed: List<Installed> = emptyList(),
        val initiatingPrincipal: String? = null,
        val library: ((String) -> ImportResult)? = null,
    )

    /** library.js importAny: one door for every loop file a person picks. */
    fun importAny(text: Any?, name: String = "", options: AnyOptions = AnyOptions()): ImportResult {
        val fileName = name
        val limits = PackageScan.DEFAULT_LIMITS.with(options.limits)
        fun refuse(format: String?, errors: List<String>, findings: List<Map<String, Any?>> = emptyList(), notes: List<Bpmn.Note> = emptyList(), pkg: Map<String, Any?>? = null) =
            ImportResult(emptyList(), listOf(Rejected(fileName.ifEmpty { "file" }, "package", errors, findings.firstOrNull { it["severity"] == "ERROR" }?.get("code") as String?)), emptyList(), emptyList(), format, notes, findings, pkg)
        fun hand(def: Map<String, Any?>, format: String?, notes: List<Bpmn.Note>, findings: List<Map<String, Any?>> = emptyList(), pkg: Map<String, Any?>? = null): ImportResult {
            val r = options.library?.invoke(Js.stringify(def)) ?: importLoops(def, options.installed, profile = options.profile, limits = limits)
            return ImportResult(r.loops, r.rejected, r.alreadyInstalled, r.candidates, format, notes, findings, pkg)
        }
        val input = if (text is String) text else Js.stringify(text)
        val limit = limits.maxDocumentBytes
        if (Digest.utf8(input).size > limit) return refuse(null, listOf("this file is larger than $limit bytes"),
            listOf(linkedMapOf("code" to "LOOP-PKG-003", "severity" to "ERROR", "path" to "", "nonDismissible" to false, "class" to "size-limit", "message" to "The file is larger than the $limit-byte safety limit.")))
        fun scanOrRefuse(format: String, def: Map<String, Any?>, notes: List<Bpmn.Note>): ImportResult? {
            val scan = PackageScan.scanDefinition(def, limits)
            if (!scan.ok) return refuse(format, scan.findings.filter { it.severity == "ERROR" }.map { "${it.code}: ${it.message}" }, scan.findings.map { it.toJson() }, notes)
            return null
        }
        val trimmed = input.removePrefix("﻿").trimStart(Bpmn::jsSpace)
        if (trimmed.startsWith("<") || Regex("\\.(bpmn|bpmn20\\.xml|xml)$", RegexOption.IGNORE_CASE).containsMatchIn(fileName)) {
            val read = try {
                Bpmn.fromBpmn(input, linkedMapOf("maxBytes" to limit, "initiatingPrincipal" to options.initiatingPrincipal))
            } catch (e: Exception) {
                val cls = (e as? Xml.XmlError)?.code ?: (e as? Bpmn.BpmnError)?.code ?: "bpmn-unreadable"
                return refuse("bpmn", listOf("this BPMN file cannot be read: ${e.message}"), listOf(linkedMapOf("code" to "LOOP-PKG-003", "severity" to "ERROR", "path" to "", "nonDismissible" to false, "class" to cls, "message" to (e.message ?: ""))))
            }
            val format = if (read.format == "v2") "bpmn" else "bpmn-legacy"
            return scanOrRefuse(format, read.definition, read.notes) ?: hand(read.definition, format, read.notes)
        }
        val doc = try { MiniJson.parse(input) } catch (e: MiniJson.JsonSyntaxException) { return refuse(null, listOf("this is neither JSON nor BPMN XML: ${e.message}")) }
        val shape = PackageScan.packageShape(doc)
        if (shape == "floop-json" || shape == "legacy-package") {
            val r = Package.decode(input, linkedMapOf("limits" to options.limits, "initiatingPrincipal" to options.initiatingPrincipal))
            val pkg = linkedMapOf("manifest" to r.manifest, "semanticDigest" to r.semanticDigest, "packageContentDigest" to r.packageContentDigest, "signatureState" to r.signatureState, "integrity" to r.integrity)
            val findings = r.findings.map { it.toJson() }
            if (!r.ok) return refuse(r.format, r.findings.filter { it.severity == "ERROR" }.map { "${it.code}: ${it.message}" }, findings, r.notes, pkg)
            return hand(r.definition!!, r.format, r.notes, findings, pkg)
        }
        if (shape == "definition" && BpmnGraphMapper.isBpmnGraph(doc)) {
            val m = BpmnGraphMapper.map(doc, linkedMapOf("initiatingPrincipal" to options.initiatingPrincipal))
            val notes = m.notes.map { Bpmn.Note(it.cls, it.objectId, it.message) }
            return scanOrRefuse("bpmngraph", m.definition, notes) ?: hand(m.definition, "bpmngraph", notes)
        }
        val r = options.library?.invoke(input) ?: importLoops(input, options.installed, profile = options.profile, limits = limits)
        return ImportResult(r.loops, r.rejected, r.alreadyInstalled, r.candidates, "loop-file")
    }
}
