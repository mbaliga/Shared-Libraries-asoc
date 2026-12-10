package com.asystemofcells.loop.engine

import com.asystemofcells.loop.canon.Canonical
import com.asystemofcells.loop.canon.CanonicalizationError
import com.asystemofcells.loop.canon.Digest
import com.asystemofcells.loop.json.MiniJson

/**
 * The loop package codec, `.floop.json`: a port of web/loop-engine/package.js (its header documents the format, the
 * decode steps and the legacy Fonebrew package rules). [encode] writes the same bytes as the JS encoder; [decode] never
 * throws for bad input and reports findings in package-scan's shape. Pure and local: no network, no storage, no clock.
 */
object Package {

    const val PACKAGE_FORMAT = "floop-json"
    const val PACKAGE_FORMAT_VERSION = 1
    const val PACKAGE_FILE_EXTENSION = ".floop.json"
    const val MANIFEST_SCHEMA_VERSION = "1.0.0"
    val DEFAULT_ENGINE_VERSION_RANGE: String = ENGINE_VERSION.split('.')[0].let { ">=$it.0.0 <${it.toInt() + 1}.0.0" }
    private const val EGRESS = "fb.network.egress"

    class Finding(val code: String, val severity: String, val path: String, val nonDismissible: Boolean, val cls: String, val message: String) {
        fun toJson(): Map<String, Any?> = linkedMapOf("code" to code, "severity" to severity, "path" to path, "nonDismissible" to nonDismissible, "class" to cls, "message" to message)
        companion object {
            fun of(f: PackageScan.Finding) = Finding(f.code, f.severity, f.path, f.nonDismissible, f.cls, f.message)
        }
    }

    class PackageError(message: String, val findings: List<Finding> = emptyList()) : RuntimeException(message) {
        val code: String get() = findings.firstOrNull()?.code ?: "LOOP-PKG-003"
    }

    class Encoded(val text: String, val document: Map<String, Any?>, val manifest: Map<String, Any?>, val semanticDigest: String, val packageContentDigest: Map<String, Any?>)

    class Decoded {
        var ok = false
        var format: String? = null
        var definition: Map<String, Any?>? = null
        var manifest: Any? = null
        val findings = ArrayList<Finding>()
        val notes = ArrayList<Bpmn.Note>()
        var integrity: Map<String, Any?>? = null
        var signatureState: String? = null
        var semanticDigest: String? = null
        var packageContentDigest: Map<String, Any?>? = null
    }

    private fun ptrEscape(k: String) = k.replace("~", "~0").replace("/", "~1")
    private val MESSAGES: Map<String, (String?) -> String> = mapOf(
        "manifest-missing" to { d -> "The package has no manifest object${if (!d.isNullOrEmpty()) " ($d)" else ""}." },
        "manifest-invalid" to { d -> "The manifest is not a valid LoopPackageManifest: $d." },
        "unknown-schema-major" to { d -> "Manifest schemaVersion '$d' has a major version this engine does not read (1.x only)." },
        "definition-missing" to { _ -> "The package has no definition.json." },
        "definition-unreadable" to { d -> "definition.json cannot be read: $d." },
        "file-not-text" to { d -> "File '$d' is neither text nor a JSON value." },
        "file-not-in-inventory" to { d -> "File '$d' is carried but not listed in the manifest inventory." },
        "inventory-file-missing" to { d -> "The inventory lists '$d', which the package does not carry." },
        "declared-length-mismatch" to { d -> "The inventory's byteLength for '$d' is not the length of the bytes carried." },
        "declared-digest-mismatch" to { d -> "The inventory's sha256 for '$d' is not the digest of the bytes carried." },
        "classification-mismatch" to { d -> "The inventory classifies '$d' differently from the container format." },
        "content-digest-mismatch" to { _ -> "The manifest's packageContentDigest is not the digest of the package's semantic files." },
        "identity-mismatch" to { d -> "The manifest's packageIdentity does not match definition.json ($d)." },
        "signature-ref-mismatch" to { d -> "signatureRef '$d' does not match a carried signature file." },
        "derived-bpmn-unreadable" to { d -> "definition.bpmn is not safe, readable BPMN: $d." },
        "egress-allowlist-missing" to { d -> "Capability request '$d' asks for network egress without a destination host allowlist." },
        "not-a-package" to { _ -> "This is not a loop package (.floop.json)." },
    )

    private class Collector {
        val findings = ArrayList<Finding>()
        fun add(code: String, cls: String, path: String, detail: String? = null) {
            findings.add(Finding(code, if (code == "LOOP-PKG-008") "WARNING" else "ERROR", path, code == "LOOP-PKG-006", cls, (MESSAGES[cls] ?: { _ -> cls })(detail)))
        }
        val ok get() = findings.none { it.severity == "ERROR" }
    }

    // ───────── manifest

    private fun isObj(v: Any?) = v is Map<*, *>
    private val SEMVER = Regex("^\\d+\\.\\d+\\.\\d+(-[0-9A-Za-z.-]+)?(\\+[0-9A-Za-z.-]+)?$")
    private val HEX64 = Regex("^[0-9a-f]{64}$")
    private val XYZ = Regex("^\\d+\\.\\d+\\.\\d+$")
    private fun isInteger(v: Any?) = v is Number && v.toDouble().let { it.isFinite() && it == Math.floor(it) }
    private fun m(o: Any?, k: String): Any? = Js.member(o, k)

    private fun checkManifest(mf: Any?, col: Collector): Boolean {
        if (mf !is Map<*, *>) { col.add("LOOP-PKG-003", "manifest-missing", "/manifest"); return false }
        val sv = mf["schemaVersion"] as? String
        if (sv == null || !XYZ.matches(sv)) { col.add("LOOP-PKG-003", "manifest-invalid", "/manifest/schemaVersion", "schemaVersion must be a x.y.z string"); return false }
        if (sv.split('.')[0] != "1") { col.add("LOOP-PKG-003", "unknown-schema-major", "/manifest/schemaVersion", sv); return false }
        val pi = mf["packageIdentity"]
        if (pi !is Map<*, *> || pi["loopId"] !is String || (pi["loopId"] as String).isEmpty() || pi["semanticVersion"] !is String || !SEMVER.matches(pi["semanticVersion"] as String))
            col.add("LOOP-PKG-003", "manifest-invalid", "/manifest/packageIdentity", "packageIdentity needs a loopId and a SemVer semanticVersion")
        val cd = mf["compatibilityDeclaration"]
        if (cd !is Map<*, *> || cd["engineVersionRange"] !is String || (cd["engineVersionRange"] as String).isEmpty())
            col.add("LOOP-PKG-003", "manifest-invalid", "/manifest/compatibilityDeclaration", "compatibilityDeclaration.engineVersionRange is required")
        val caps = mf["capabilityRequests"]
        if (caps !is List<*>) col.add("LOOP-PKG-003", "manifest-invalid", "/manifest/capabilityRequests", "capabilityRequests must be an array")
        else caps.forEachIndexed { i, c ->
            if (c !is Map<*, *> || c["capabilityId"] !is String) { col.add("LOOP-PKG-003", "manifest-invalid", "/manifest/capabilityRequests/$i", "a capability request needs a capabilityId"); return@forEachIndexed }
            val al = c["egressAllowlist"]
            if (c["capabilityId"] == EGRESS && !(al is List<*> && al.isNotEmpty() && al.all { it is String && it.isNotEmpty() })) col.add("LOOP-PKG-007", "egress-allowlist-missing", "/manifest/capabilityRequests/$i", c["capabilityId"] as String)
        }
        val inv = mf["packageInventory"]
        if (inv !is List<*> || inv.isEmpty()) { col.add("LOOP-PKG-003", "manifest-invalid", "/manifest/packageInventory", "packageInventory must list the files"); return false }
        var shapeOk = true
        inv.forEachIndexed { i, e ->
            if (e !is Map<*, *> || e["path"] !is String || !isInteger(e["byteLength"]) || (e["byteLength"] as Number).toDouble() < 0 || e["sha256"] !is String || !HEX64.matches(e["sha256"] as String) ||
                e["classification"] !in listOf("semanticFile", "derivedFile", "signatureFile")) {
                col.add("LOOP-PKG-003", "manifest-invalid", "/manifest/packageInventory/$i", "an inventory entry needs path, byteLength, a lowercase hex sha256 and a classification"); shapeOk = false
            }
        }
        val d = mf["packageContentDigest"]
        if (d !is Map<*, *> || d["algorithm"] != "SHA-256" || d["digestHex"] !is String || !HEX64.matches(d["digestHex"] as String) || !isInteger(d["byteLength"])) {
            col.add("LOOP-PKG-003", "manifest-invalid", "/manifest/packageContentDigest", "packageContentDigest must be a SHA-256 IntegrityRef"); shapeOk = false
        }
        val sr = mf["signatureRef"]
        if (sr != null && !(sr is Map<*, *> && sr["path"] is String && (sr["path"] as String).startsWith("signatures/") && HEX64.matches(Js.toStringValue(m(sr, "sha256")))))
            col.add("LOOP-PKG-003", "manifest-invalid", "/manifest/signatureRef", "signatureRef needs a signatures/ path and a sha256")
        return shapeOk
    }

    private class Facts(val byteLength: Int, val sha256: String)
    private fun fileFacts(text: String): Facts { val b = Digest.utf8(text); return Facts(b.size, Digest.sha256Hex(b)) }

    private fun checkInventory(manifest: Map<*, *>, files: LinkedHashMap<String, List<String>>, col: Collector): LinkedHashMap<String, Facts> {
        val facts = LinkedHashMap<String, Facts>()
        val inv = manifest["packageInventory"] as List<*>
        val listed = HashSet<String>()
        inv.forEachIndexed { i, x ->
            val e = x as Map<*, *>
            val path = e["path"] as String
            val at = "/manifest/packageInventory/$i"
            listed.add(path)
            if (path == "manifest.json") return@forEachIndexed
            if (e["classification"] != Digest.classifyPackagePath(path)) col.add("LOOP-PKG-003", "classification-mismatch", at, path)
            val cands = files[path]
            if (cands == null) { col.add("LOOP-PKG-003", "inventory-file-missing", at, path); return@forEachIndexed }
            val declaredLen = (e["byteLength"] as Number).toDouble()
            var hit: Facts? = null
            var lenOk = false
            for (t in cands) {
                val f = fileFacts(t)
                if (f.byteLength.toDouble() == declaredLen) lenOk = true
                if (f.sha256 == e["sha256"] && f.byteLength.toDouble() == declaredLen) { hit = f; break }
            }
            if (hit == null) { col.add("LOOP-PKG-003", if (lenOk) "declared-digest-mismatch" else "declared-length-mismatch", at, path); return@forEachIndexed }
            facts[path] = hit
        }
        for (p in files.keys) if (p !in listed) col.add("LOOP-PKG-003", "file-not-in-inventory", "/files/${ptrEscape(p)}", p)
        return facts
    }

    private fun signatureState(manifest: Map<*, *>, facts: Map<String, Facts>, col: Collector): String {
        val sr = manifest["signatureRef"] as? Map<*, *> ?: return "UNSIGNED"
        val f = facts[sr["path"]]
        if (f == null || f.sha256 != sr["sha256"]) col.add("LOOP-PKG-003", "signature-ref-mismatch", "/manifest/signatureRef", sr["path"] as String?)
        return "SIGNED_UNVERIFIED"
    }

    // ───────── encode

    private fun pf(f: PackageScan.Finding) = Finding.of(f)

    /** Build a `.floop.json` package (package.js encodePackage; same options). Throws [PackageError], or [Xml.XmlError] when a
     *  string cannot be written in the derived BPMN. */
    fun encode(def: Any?, options: Map<*, *> = emptyMap<String, Any?>()): Encoded {
        if (def !is Map<*, *> || def["nodes"] !is List<*>) throw PackageError("encodePackage needs a LoopDefinition v2", listOf(Finding("LOOP-PKG-003", "ERROR", "", false, "not-a-loop", "This is not a loop definition.")))
        val limits = PackageScan.DEFAULT_LIMITS.with(options["limits"] as? Map<*, *>)
        val scan = PackageScan.scanDefinition(def, limits, "/files/${ptrEscape("definition.json")}")
        val extra = ArrayList<PackageScan.Finding>()
        val readme = options["readme"]
        val licenseText = options["licenseText"]
        if (Js.truthy(readme)) extra.addAll(PackageScan.scanText(readme as String, "/files/${ptrEscape("docs/README.md")}").findings)
        if (Js.truthy(licenseText)) extra.addAll(PackageScan.scanText(licenseText as String, "/files/LICENSE").findings)
        val scanErrors = (scan.findings + extra).filter { it.severity == "ERROR" }
        if (scanErrors.isNotEmpty()) throw PackageError("the loop failed the export safety scan (${scanErrors.joinToString(", ") { it.code }})", scanErrors.map(::pf))
        val definitionText = try { Canonical.canonicalize(def) } catch (e: CanonicalizationError) {
            throw PackageError(e.message ?: "", listOf(Finding(e.code, "ERROR", "/files/${ptrEscape("definition.json")}${e.path}", false, "canonicalization", e.message ?: "")))
        }
        val files = LinkedHashMap<String, String>()
        files["definition.json"] = definitionText
        if (options["bpmn"] != false) files["definition.bpmn"] = Bpmn.toBpmn(Canonical.parseCanonicalJson(definitionText))
        if (Js.truthy(readme) && Js.toStringValue(readme).trim(Bpmn::jsSpace).isNotEmpty()) files["docs/README.md"] = Js.toStringValue(readme)
        if (Js.truthy(licenseText) && Js.toStringValue(licenseText).trim(Bpmn::jsSpace).isNotEmpty()) files["LICENSE"] = Js.toStringValue(licenseText)

        val inventory = files.map { (path, text) -> val f = fileFacts(text); linkedMapOf<String, Any?>("path" to path, "byteLength" to f.byteLength.toLong(), "sha256" to f.sha256, "classification" to Digest.classifyPackagePath(path)) }
        val pcd = Digest.packageContentDigest(inventory.map { Digest.PackageFile(it["path"] as String, files[it["path"]]!!, it["classification"] as String) })
        val caps: List<Any?> = (options["capabilityRequests"] as? List<*>)?.map { c -> LinkedHashMap<Any?, Any?>(c as Map<*, *>) }
            ?: (def["requiredCapabilities"] as? List<*>).orEmpty().map { id ->
                linkedMapOf("capabilityId" to id, "justification" to null, "egressAllowlist" to (if (id == EGRESS) (options["egressAllowlist"] as? List<*>).orEmpty().toList() else emptyList()))
            }
        val lr = def["licenseRef"]
        val license = if (options.containsKey("license") && !Js.isNullish(options["license"])) options["license"]
            else if (Js.truthy(lr) && m(lr, "spdxId") is String && m(lr, "spdxId") != "NOASSERTION") m(lr, "spdxId") else null
        val producer = options["producer"] as? Map<*, *>
        val pdx = pcd
        val manifest = linkedMapOf<String, Any?>(
            "schemaVersion" to MANIFEST_SCHEMA_VERSION,
            "packageIdentity" to linkedMapOf("loopId" to m(def, "loopId"), "semanticVersion" to m(def, "semanticVersion")),
            "capabilityRequests" to caps,
            "compatibilityDeclaration" to linkedMapOf("engineVersionRange" to (options["engineVersionRange"]?.takeIf { Js.truthy(it) } ?: DEFAULT_ENGINE_VERSION_RANGE)),
            "packageInventory" to inventory,
            "packageContentDigest" to linkedMapOf("algorithm" to pdx.algorithm, "digestHex" to pdx.digestHex, "byteLength" to pdx.byteLength.toLong()),
            "signatureRef" to null,
            "license" to license,
            "provenance" to linkedMapOf(
                "producer" to linkedMapOf(
                    "name" to (producer?.get("name")?.takeIf { Js.truthy(it) } ?: "asoc-loop-engine"),
                    "version" to (producer?.get("version")?.takeIf { Js.truthy(it) } ?: ENGINE_VERSION),
                    "instanceId" to producer?.get("instanceId"),
                ),
                "sourceDraftRevision" to options["sourceDraftRevision"],
                "createdAtUtc" to options["createdAtUtc"],
            ),
        )
        val col = Collector()
        checkManifest(manifest, col)
        if (!col.ok) throw PackageError(col.findings.joinToString(" ") { it.message }, col.findings)
        val document = linkedMapOf<String, Any?>("packageFormat" to PACKAGE_FORMAT, "packageFormatVersion" to PACKAGE_FORMAT_VERSION.toLong(), "manifest" to manifest, "files" to files)
        return Encoded(Js.stringifyPretty(document) + "\n", document, manifest, Digest.semanticDigest(def).digest, manifest["packageContentDigest"] as Map<String, Any?>)
    }

    // ───────── decode

    /** Read a `.floop.json` or legacy Fonebrew package (text or parsed value). Never throws for bad input. */
    fun decode(input: Any?, options: Map<*, *> = emptyMap<String, Any?>()): Decoded {
        val result = Decoded()
        val scan = PackageScan.scanPackage(input, PackageScan.DEFAULT_LIMITS.with(options["limits"] as? Map<*, *>))
        result.findings.addAll(scan.findings.map(::pf))
        if (!scan.ok) return result
        val col = Collector()
        val doc: Any? = if (input is String) try { MiniJson.parse(input) } catch (e: MiniJson.JsonSyntaxException) { col.add("LOOP-PKG-003", "not-a-package", "", e.message); null } else input
        val shape = if (doc == null) null else PackageScan.packageShape(doc)
        if (shape != "floop-json" && shape != "legacy-package") {
            col.add("LOOP-PKG-003", "not-a-package", "")
            result.findings.addAll(col.findings)
            return result
        }
        doc as Map<*, *>
        result.format = if (shape == "legacy-package") "legacy-package" else PACKAGE_FORMAT
        result.manifest = doc["manifest"]
        val manifestOk = checkManifest(doc["manifest"], col)
        if (shape == "floop-json") decodeFloopJson(doc, col, result, manifestOk) else decodeLegacy(doc, col, result, manifestOk, options)
        result.findings.addAll(col.findings)
        result.ok = result.findings.none { it.severity == "ERROR" } && result.definition != null
        if (!result.ok) result.definition = null
        return result
    }

    private fun errPath(e: Throwable) = if (e is CanonicalizationError) e.path else ""

    @Suppress("UNCHECKED_CAST")
    private fun decodeFloopJson(doc: Map<*, *>, col: Collector, result: Decoded, manifestOk: Boolean) {
        val pfv = doc["packageFormatVersion"]
        if (pfv != null && !(pfv is Number && pfv.toDouble() == PACKAGE_FORMAT_VERSION.toDouble())) {
            col.add("LOOP-PKG-003", "manifest-invalid", "/packageFormatVersion", "packageFormatVersion ${Js.toStringValue(pfv)} is not $PACKAGE_FORMAT_VERSION"); return
        }
        val fs = doc["files"]
        if (fs !is Map<*, *>) { col.add("LOOP-PKG-003", "definition-missing", "/files"); return }
        val files = LinkedHashMap<String, List<String>>()
        for ((p, v) in fs) {
            val path = p as String
            if (v is String) files[path] = listOf(v)
            else if (path.endsWith(".json")) {
                try { files[path] = listOf(Canonical.canonicalize(v)) } catch (e: CanonicalizationError) { col.add("LOOP-PKG-003", "definition-unreadable", "/files/${ptrEscape(path)}${e.path}", e.message) }
            } else col.add("LOOP-PKG-003", "file-not-text", "/files/${ptrEscape(path)}", path)
        }
        if (!files.containsKey("definition.json")) { col.add("LOOP-PKG-003", "definition-missing", "/files"); return }
        if (!manifestOk) return
        val manifest = doc["manifest"] as Map<*, *>
        val facts = checkInventory(manifest, files, col)
        val inv = (manifest["packageInventory"] as List<*>).map { it as Map<*, *> }
        if (inv.none { it["path"] == "definition.json" && it["classification"] == "semanticFile" }) col.add("LOOP-PKG-003", "manifest-invalid", "/manifest/packageInventory", "the inventory must list definition.json as a semanticFile")
        val pcd = try {
            Digest.packageContentDigest(inv.filter { it["path"] != "manifest.json" && files.containsKey(it["path"]) }.map { Digest.PackageFile(it["path"] as String, files[it["path"]]!![0], it["classification"] as String) })
        } catch (e: CanonicalizationError) { col.add("LOOP-PKG-003", "content-digest-mismatch", "/manifest/packageInventory", e.message); null }
        val declared = manifest["packageContentDigest"] as Map<*, *>
        if (pcd != null && (pcd.digestHex != declared["digestHex"] || pcd.byteLength.toDouble() != (declared["byteLength"] as Number).toDouble())) col.add("LOOP-PKG-003", "content-digest-mismatch", "/manifest/packageContentDigest")
        result.packageContentDigest = pcd?.let { linkedMapOf("algorithm" to it.algorithm, "digestHex" to it.digestHex, "byteLength" to it.byteLength.toLong()) }
        result.integrity = linkedMapOf("inventory" to facts.keys.sorted(), "verified" to true, "contentDigest" to (pcd != null && pcd.digestHex == declared["digestHex"]))
        result.signatureState = signatureState(manifest, facts, col)
        val def = try { Canonical.parseCanonicalJson(files["definition.json"]!![0]) } catch (e: Exception) {
            col.add("LOOP-PKG-003", "definition-unreadable", "/files/${ptrEscape("definition.json")}${errPath(e)}", e.message); return
        }
        if (def !is Map<*, *>) { col.add("LOOP-PKG-003", "definition-unreadable", "/files/${ptrEscape("definition.json")}", "not a JSON object"); return }
        checkIdentity(manifest, def, col)
        files["definition.bpmn"]?.let { bpmn ->
            try {
                val back = Bpmn.fromBpmn(bpmn[0])
                val same = try { Digest.semanticDigest(back.definition).digest == Digest.semanticDigest(def).digest } catch (_: Exception) { false }
                if (!same) result.notes.add(Bpmn.Note("derived-bpmn-stale", "definition.bpmn", "definition.bpmn does not describe the same loop as definition.json; definition.json is the loop (the BPMN is derived and is regenerated on export)."))
            } catch (e: Exception) {
                col.add("LOOP-PKG-003", "derived-bpmn-unreadable", "/files/${ptrEscape("definition.bpmn")}", e.message)
            }
        }
        result.semanticDigest = try { Digest.semanticDigest(def).digest } catch (e: CanonicalizationError) {
            col.add("LOOP-PKG-003", "definition-unreadable", "/files/${ptrEscape("definition.json")}${e.path}", e.message); return
        }
        result.definition = def as Map<String, Any?>
    }

    private fun checkIdentity(manifest: Map<*, *>, def: Map<*, *>, col: Collector) {
        val pi = manifest["packageIdentity"] as? Map<*, *> ?: emptyMap<String, Any?>()
        val diffs = ArrayList<String>()
        if (!Js.strictEquals(m(pi, "loopId"), m(def, "loopId"))) diffs.add("loopId '${Js.toStringValue(m(pi, "loopId"))}' vs '${Js.toStringValue(m(def, "loopId"))}'")
        if (!Js.strictEquals(m(pi, "semanticVersion"), m(def, "semanticVersion"))) diffs.add("semanticVersion '${Js.toStringValue(m(pi, "semanticVersion"))}' vs '${Js.toStringValue(m(def, "semanticVersion"))}'")
        if (diffs.isNotEmpty()) col.add("LOOP-PKG-003", "identity-mismatch", "/manifest/packageIdentity", diffs.joinToString(", "))
    }

    // ───────── legacy Fonebrew package document (read only)

    private fun hex4(c: Int) = c.toString(16).padStart(4, '0')

    /** org.json string quoting ('jvm': JSONObject.quote; 'android': JSONStringer). */
    fun orgQuote(s: String, dialect: String): String {
        val out = StringBuilder("\"")
        var prev = ""
        var i = 0
        while (i < s.length) {
            val code = s.codePointAt(i)
            val c = String(Character.toChars(code))
            i += Character.charCount(code)
            when {
                c == "\"" || c == "\\" -> out.append('\\').append(c)
                c == "/" -> out.append(if (dialect == "android" || prev == "<") "\\/" else "/")
                c == "\b" -> out.append("\\b")
                c == "\t" -> out.append("\\t")
                c == "\n" -> out.append("\\n")
                c == "\u000C" -> out.append("\\f")
                c == "\r" -> out.append("\\r")
                code < 0x20 -> out.append("\\u").append(hex4(code))
                dialect == "jvm" && ((code in 0x80 until 0xA0) || (code in 0x2000 until 0x2100)) -> out.append("\\u").append(hex4(code))
                else -> out.append(c)
            }
            prev = c
        }
        return out.append('"').toString()
    }

    fun orgJson(v: Any?, dialect: String): String = when (v) {
        null -> "null"
        is String -> orgQuote(v, dialect)
        is Number -> Js.numberToString(v.toDouble())
        is Boolean -> v.toString()
        is List<*> -> v.joinToString(",", "[", "]") { orgJson(it, dialect) }
        is Map<*, *> -> v.entries.joinToString(",", "{", "}") { orgQuote(it.key as String, dialect) + ":" + orgJson(it.value, dialect) }
        else -> orgQuote(v.toString(), dialect)
    }

    private class LegacyDigest(val dialect: String, val digestHex: String, val byteLength: Int)

    private fun legacyContentDigests(inventory: List<Map<*, *>>): List<LegacyDigest> {
        val semantic = inventory.filter { it["classification"] == "semanticFile" }.sortedWith { a, b -> (a["path"] as String).compareTo(b["path"] as String) }
        return listOf("jvm" to listOf("path", "sha256", "byteLength"), "android" to listOf("path", "byteLength", "sha256")).map { (dialect, order) ->
            val text = semantic.joinToString(",", "[", "]") { e -> order.joinToString(",", "{", "}") { k -> orgQuote(k, dialect) + ":" + orgJson(e[k], dialect) } }
            LegacyDigest(dialect, Digest.sha256Hex(Digest.utf8(text)), Digest.utf8(text).size)
        }
    }

    private fun decodeLegacy(doc: Map<*, *>, col: Collector, result: Decoded, manifestOk: Boolean, options: Map<*, *>) {
        val g = doc["definition"]
        if (g !is Map<*, *>) { col.add("LOOP-PKG-003", "definition-missing", "/definition"); return }
        if (!manifestOk) return
        val manifest = doc["manifest"] as Map<*, *>
        val files = LinkedHashMap<String, List<String>>()
        files["definition.json"] = listOf(orgJson(g, "jvm"), orgJson(g, "android"))
        val xml = doc["definitionBpmnXml"]
        if (xml is String) files["definition.bpmn"] = listOf(xml)
        (doc["readme"] as? String)?.takeIf { it.trim(Bpmn::jsSpace).isNotEmpty() }?.let { files["docs/README.md"] = listOf(it) }
        (doc["licenseText"] as? String)?.takeIf { it.trim(Bpmn::jsSpace).isNotEmpty() }?.let { files["LICENSE"] = listOf(it) }
        val facts = checkInventory(manifest, files, col)
        val declared = manifest["packageContentDigest"] as Map<*, *>
        val cands = legacyContentDigests((manifest["packageInventory"] as List<*>).map { it as Map<*, *> })
        val hit = cands.firstOrNull { it.digestHex == declared["digestHex"] && it.byteLength.toDouble() == (declared["byteLength"] as Number).toDouble() }
        if (hit == null) col.add("LOOP-PKG-003", "content-digest-mismatch", "/manifest/packageContentDigest")
        result.packageContentDigest = linkedMapOf("algorithm" to "SHA-256", "digestHex" to declared["digestHex"], "byteLength" to declared["byteLength"])
        result.integrity = linkedMapOf("inventory" to facts.keys.sorted(), "verified" to true, "contentDigest" to (hit != null), "legacyDialect" to hit?.dialect)
        result.signatureState = signatureState(manifest, facts, col)
        if (xml is String) {
            try { Bpmn.fromBpmn(xml) } catch (e: Exception) { col.add("LOOP-PKG-003", "derived-bpmn-unreadable", "/definitionBpmnXml", e.message) }
        }
        val edges = g["edges"]
        if (g["nodes"] !is List<*> || !(edges == null || edges is List<*>)) { col.add("LOOP-PKG-003", "definition-unreadable", "/definition", "not a BpmnGraph"); return }
        val pi = manifest["packageIdentity"] as Map<*, *>
        val mapped = BpmnGraphMapper.map(g, linkedMapOf(
            "objective" to g["objective"], "loopId" to pi["loopId"], "semanticVersion" to pi["semanticVersion"], "license" to manifest["license"]?.takeIf { Js.truthy(it) },
            "sourceLocation" to "legacy-floop-json", "initiatingPrincipal" to options["initiatingPrincipal"],
        ))
        result.notes.addAll(mapped.notes.map { Bpmn.Note(it.cls, it.objectId, it.message) })
        result.semanticDigest = try { Digest.semanticDigest(mapped.definition).digest } catch (e: CanonicalizationError) {
            col.add("LOOP-PKG-003", "definition-unreadable", "/definition", e.message); return
        }
        result.definition = mapped.definition
    }
}
