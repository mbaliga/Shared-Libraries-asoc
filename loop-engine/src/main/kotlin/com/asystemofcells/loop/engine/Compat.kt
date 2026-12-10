package com.asystemofcells.loop.engine

import com.asystemofcells.loop.canon.Canonical
import com.asystemofcells.loop.canon.Digest
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneOffset
import java.time.format.DateTimeFormatter

/**
 * Can THIS app run THIS loop? A port of web/loop-engine/compat.js (LOOP_COMPATIBILITY_CONTRACT outcomes per axis, the
 * fb-engine-range-1 grammar, the D4 codes, the report in loop-compatibility-report.schema.json shape). The header of
 * compat.js documents the rules; the outcomes, findings and report fields are the same. No network call.
 */
object Compat {

    /** JavaScript's TypeError, for inputs the JS engine refuses with one (the compat kind observes the error name). */
    class JsTypeError(message: String) : IllegalArgumentException(message)

    val COMPAT_AXES = listOf("SCHEMA", "ENGINE", "NODE_TYPE", "CAPABILITY", "MODEL_CLASS", "EXECUTION_TARGET", "PLATFORM_DISTRIBUTION", "DEVICE", "RESOURCE", "POLICY")
    val AXES_COVERED = listOf("schema", "engine", "node-type", "capability", "model-class (binding presence only)", "platform-distribution (flavor only, when the profile names it)")
    val COMPAT_CODES = mapOf(
        "LOOP-COMPAT-SCHEMA" to "LOOP-COMPAT-003", "LOOP-COMPAT-ENGINE" to "LOOP-COMPAT-004", "LOOP-COMPAT-NODE" to "LOOP-COMPAT-005",
        "LOOP-COMPAT-CAPABILITY" to "LOOP-COMPAT-006", "LOOP-COMPAT-BINDING" to "LOOP-COMPAT-007", "LOOP-COMPAT-DISTRIBUTION" to "LOOP-COMPAT-008",
    )
    const val ENGINE_RANGE_GRAMMAR = "fb-engine-range-1"
    const val COMPAT_REPORT_SCHEMA_VERSION = "1.0.0"
    private val RANK = mapOf("COMPATIBLE" to 0, "COMPATIBLE_WITH_BINDINGS" to 1, "DEGRADED" to 2, "BLOCKED" to 3, "UNSUPPORTED" to 4)
    private val VERSION_RE = Regex("^(\\d+)\\.(\\d+)\\.(\\d+)$")

    private fun m(o: Any?, k: String): Any? = Js.member(o, k)
    private fun s(v: Any?): String = Js.toStringValue(v)
    private fun list(v: Any?): List<Any?> = v as? List<Any?> ?: emptyList()

    private fun parseVersion(v: Any?): List<Double>? {
        if (v !is String) return null
        val r = VERSION_RE.matchEntire(v.trim(Bpmn::jsSpace)) ?: return null
        return r.groupValues.drop(1).map { it.toDouble() }
    }
    private fun cmpV(a: List<Double>, b: List<Double>): Int { for (i in 0 until 3) if (a[i] != b[i]) return if (a[i] < b[i]) -1 else 1; return 0 }
    class Comparator(val op: String, val version: List<Double>)
    private fun holds(v: List<Double>, c: Comparator): Boolean { val x = cmpV(v, c.version); return when (c.op) { ">=" -> x >= 0; ">" -> x > 0; "<=" -> x <= 0; "<" -> x < 0; else -> x == 0 } }

    private val RANGE_RE = Regex("\\G\\s*(>=|<=|>|<|=)?(\\d+)\\.(\\d+)\\.(\\d+)(?=\\s|$|[<>=])")

    /** fb-engine-range-1 comparators, or null when [text] is not in the grammar. */
    fun parseEngineRange(text: Any?): List<Comparator>? {
        if (text !is String || text.trim(Bpmn::jsSpace).isEmpty()) return null
        val s = text.trim(Bpmn::jsSpace)
        val out = ArrayList<Comparator>()
        var at = 0
        while (at < s.length) {
            val r = RANGE_RE.find(s, at)?.takeIf { it.range.first == at } ?: return null
            out.add(Comparator(r.groupValues[1].ifEmpty { "=" }, listOf(r.groupValues[2].toDouble(), r.groupValues[3].toDouble(), r.groupValues[4].toDouble())))
            at = r.range.last + 1
        }
        return out.ifEmpty { null }
    }

    /** compat.js profileFromServers (input keys as there; JS destructuring defaults apply only to absent keys). */
    fun profileFromServers(input: Any?): Map<String, Any?> {
        if (input !is Map<*, *>) throw JsTypeError("Cannot destructure the profile")
        fun opt(k: String, d: Any?): Any? = if (input.containsKey(k)) input[k] else d
        val categories = input["categories"] as? List<*> ?: throw JsTypeError("categories is not iterable")
        val slots = input["slots"] as? List<*> ?: throw JsTypeError("slots is not iterable")
        val provided = LinkedHashSet<Any?>((opt("capabilities", emptyList<Any?>()) as? List<*>).orEmpty())
        val byCap = LinkedHashMap<String, MutableList<Any?>>()
        val servers = opt("servers", emptyList<Any?>()) as? List<*> ?: throw JsTypeError("servers is not iterable")
        for (sv in servers) for (c in list(m(sv, "provides").let { if (Js.truthy(it)) it else null })) { provided.add(c); byCap.getOrPut(s(c)) { ArrayList() }.add(m(sv, "id")) }
        val p = LinkedHashMap<String, Any?>()
        p["app"] = if (input.containsKey("app")) input["app"] else Js.Undefined
        p["engineVersion"] = opt("engineVersion", ENGINE_VERSION)
        p["categories"] = categories.toList()
        p["slots"] = slots.toList()
        p["capabilities"] = provided.toList().sortedWith { a, b -> s(a).compareTo(s(b)) }
        p["models"] = opt("models", false)
        p["loopSchemas"] = opt("loopSchemas", listOf(2L))
        p["providers"] = byCap
        p["authoritative"] = opt("authoritative", false) == true
        for (k in listOf("distributionFlavor", "deviceOsProfile", "policy", "policyDigest")) if (input.containsKey(k)) p[k] = input[k]
        return p
    }

    private fun finding(alias: String, severity: String, node: Any?, requirement: String, observed: String, remediation: String, vararg extra: Pair<String, Any?>): LinkedHashMap<String, Any?> =
        linkedMapOf<String, Any?>("code" to alias, "registryCode" to COMPAT_CODES[alias], "severity" to severity, "node" to node, "requirement" to requirement, "observed" to observed, "remediation" to remediation).apply { putAll(extra) }

    private class Range(val source: String, val text: String, val comparators: List<Comparator>?)

    private fun declaredEngineRanges(def: Map<*, *>, manifest: Any?): List<Range> {
        val out = ArrayList<Range>()
        fun bound(source: String, value: Any?, op: String) { val v = parseVersion(value); out.add(Range(source, s(value), v?.let { listOf(Comparator(op, it)) })) }
        if (!Js.isNullish(m(def, "minEngineVersion"))) bound("definition.minEngineVersion", def["minEngineVersion"], ">=")
        if (!Js.isNullish(m(def, "maxEngineVersion"))) bound("definition.maxEngineVersion", def["maxEngineVersion"], "<=")
        if (manifest is Map<*, *>) {
            val cd = manifest["compatibilityDeclaration"]
            if (cd is Map<*, *> && cd.containsKey("engineVersionRange")) out.add(Range("manifest.compatibilityDeclaration.engineVersionRange", s(cd["engineVersionRange"]), parseEngineRange(cd["engineVersionRange"])))
            if (manifest.containsKey("engineVersionRange")) out.add(Range("manifest.engineVersionRange", s(manifest["engineVersionRange"]), parseEngineRange(manifest["engineVersionRange"])))
        }
        return out
    }

    private fun appName(p: Map<String, Any?>): String = p["app"].let { if (Js.truthy(it)) s(it) else "this app" }
    private val NOT_EVALUATED = mapOf(
        "EXECUTION_TARGET" to "not evaluated: the profile has no execution-target inventory (the definition's own target constraints are checked by validateDefinition, LOOP-COMPAT-001)",
        "PLATFORM_DISTRIBUTION" to "not evaluated: the profile does not name its distribution flavor",
        "DEVICE" to "not evaluated: the profile has no device inventory",
        "RESOURCE" to "not evaluated: the profile has no resource limits",
        "POLICY" to "not evaluated: the profile has no policy or grant state; authority is reviewed at activation",
    )
    private fun passReason(axis: String, p: Map<String, Any?>): String = when (axis) {
        "SCHEMA" -> "the document is a LoopDefinition v2 (nodes and edges present); rule validation is a separate import step"
        "NODE_TYPE" -> "every node category and typed step is one ${appName(p)} can run"
        "CAPABILITY" -> "every requested capability is provided by ${appName(p)} or a connected provider"
        else -> "every required model binding slot has a model (presence only; model capability tags are not evaluated)"
    }

    private fun has(arr: Any?, v: Any?) = list(arr).any { Js.strictEquals(it, v) }

    /** compat.js evaluateCompatibility: { outcome, overallOutcome, axisOutcomes, findings, perNode, runnable, axes, engineVersion, phoneAuthoritative }. */
    fun evaluate(def: Any?, profile: Map<String, Any?>, manifest: Any? = null): Map<String, Any?> {
        val engineVersion = if (profile.containsKey("engineVersion") && profile["engineVersion"] !== Js.Undefined) profile["engineVersion"] else ENGINE_VERSION
        val ev = parseVersion(engineVersion) ?: throw JsTypeError("profile.engineVersion must be MAJOR.MINOR.PATCH, got ${Js.stringify(engineVersion)}")
        val findings = ArrayList<LinkedHashMap<String, Any?>>()
        val perNode = LinkedHashMap<String, Any?>()
        val app = s(profile["app"])
        val schemaOk = def is Map<*, *> && def["nodes"] is List<*> && def["edges"] is List<*>
        if (!schemaOk) {
            findings.add(finding("LOOP-COMPAT-SCHEMA", "ERROR", null, "a LoopDefinition v2", "not a loop definition", "ask for a loop file exported from an app",
                "remediationType" to "REBUILD_PACKAGE", "axis" to "SCHEMA", "level" to "UNSUPPORTED", "axisRemediation" to "ABANDON_IMPORT"))
            return assemble(findings, perNode, profile, s(engineVersion), false, emptyList())
        }
        def as Map<*, *>
        val ranges = declaredEngineRanges(def, manifest)
        for (r in ranges) {
            if (r.comparators == null) {
                findings.add(finding("LOOP-COMPAT-ENGINE", "ERROR", null, "an engine range this engine can read (${r.source} = \"${r.text}\")", "\"${r.text}\" is not a MAJOR.MINOR.PATCH version or $ENGINE_RANGE_GRAMMAR range", "ask the author to declare the engine range as e.g. \">=1.0.0 <2.0.0\"",
                    "remediationType" to "REBUILD_PACKAGE", "axis" to "ENGINE", "level" to "UNSUPPORTED", "axisRemediation" to "CONTACT_PUBLISHER", "source" to r.source))
                continue
            }
            val failing = r.comparators.filter { !holds(ev, it) }
            if (failing.isEmpty()) continue
            val tooOld = failing.any { it.op == ">=" || it.op == ">" || (it.op == "=" && cmpV(ev, it.version) < 0) }
            val need = when (r.source) { "definition.minEngineVersion" -> "engine ${r.text} or newer"; "definition.maxEngineVersion" -> "engine up to ${r.text}"; else -> "engine in ${r.text}" }
            findings.add(if (tooOld) finding("LOOP-COMPAT-ENGINE", "ERROR", null, need, "this app has engine ${s(engineVersion)}", "update the app", "remediationType" to "UPDATE_APP", "axis" to "ENGINE", "level" to "BLOCKED", "axisRemediation" to "UPDATE_ENGINE", "source" to r.source)
                else finding("LOOP-COMPAT-ENGINE", "ERROR", null, need, "this app has engine ${s(engineVersion)}", "ask the author for a version built for this engine", "remediationType" to "REBUILD_PACKAGE", "axis" to "ENGINE", "level" to "BLOCKED", "axisRemediation" to "CHOOSE_ALTERNATE_RELEASE", "source" to r.source))
        }
        val edges = list(def["edges"])
        for (n in list(def["nodes"])) {
            val nodeId = m(n, "nodeId")
            perNode[s(nodeId)] = "ok"
            val fanOut = edges.count { Js.strictEquals(m(it, "fromNodeId"), nodeId) } > 1
            val cfg = m(n, "config")
            val optional = Js.truthy(cfg) && Js.truthy(m(cfg, "optional")) && !fanOut
            val name = (if (Js.truthy(cfg)) m(cfg, "name") else null).let { if (Js.truthy(it)) s(it) else s(nodeId) }
            val impl = m(n, "implementation")
            val slot = if (Js.truthy(impl)) m(impl, "slotId") else impl
            val category = m(n, "category")
            var missing: LinkedHashMap<String, Any?>? = null
            if (!has(profile["categories"], category)) missing = finding("LOOP-COMPAT-NODE", "ERROR", nodeId, "node category ${s(category)}", "$app has no ${s(category)} nodes", "use this loop in an app that has them",
                "remediationType" to "USE_OTHER_APP", "unrecoverable" to true, "axis" to "NODE_TYPE", "level" to "UNSUPPORTED", "axisRemediation" to "ABANDON_IMPORT")
            else if (Js.truthy(impl) && m(impl, "kind") == "TYPED_SLOT" && !has(profile["slots"], slot)) missing = finding("LOOP-COMPAT-NODE", "ERROR", nodeId, "the step \"${s(slot)}\" ($name)", "$app cannot run that step", "the loop was made for another app; use it there",
                "remediationType" to "USE_OTHER_APP", "unrecoverable" to true, "axis" to "NODE_TYPE", "level" to "UNSUPPORTED", "axisRemediation" to "ABANDON_IMPORT")
            val lacking = list(m(n, "requestedCapabilities").let { if (Js.truthy(it)) it else null }).filter { !has(profile["capabilities"], it) }
            if (missing == null && lacking.isNotEmpty()) {
                val names = lacking.joinToString(", ") { s(it) }
                missing = finding("LOOP-COMPAT-CAPABILITY", "ERROR", nodeId, "capabilities $names ($name)", "$app does not provide ${if (lacking.size == 1) "it" else "them"}", "connect a server or provider that provides $names",
                    "remediationType" to "CONNECT_PROVIDER", "capabilities" to lacking, "axis" to "CAPABILITY", "level" to "BLOCKED", "axisRemediation" to "INSTALL_TRUSTED_CAPABILITY")
            }
            if (missing != null) {
                if (optional) {
                    perNode[s(nodeId)] = "degraded"
                    val d = LinkedHashMap(missing)
                    d["severity"] = "WARNING"; d["degraded"] = true; d["level"] = "DEGRADED"
                    d["axisRemediation"] = if (missing["axis"] == "NODE_TYPE") "CHOOSE_ALTERNATE_RELEASE" else missing["axisRemediation"]
                    d["remediation"] = "$name is optional: the loop runs without it. ${missing["remediation"]}"
                    findings.add(d)
                } else { perNode[s(nodeId)] = "missing"; findings.add(missing) }
            }
        }
        for (c in list(m(def, "requiredCapabilities").let { if (Js.truthy(it)) it else null })) if (!has(profile["capabilities"], c)) findings.add(finding("LOOP-COMPAT-CAPABILITY", "ERROR", null, "capability ${s(c)}", "$app does not provide it", "connect a server or provider that provides ${s(c)}",
            "remediationType" to "CONNECT_PROVIDER", "capabilities" to listOf(c), "axis" to "CAPABILITY", "level" to "BLOCKED", "axisRemediation" to "INSTALL_TRUSTED_CAPABILITY"))
        for (b in list(m(def, "bindingSlots").let { if (Js.truthy(it)) it else null })) if (m(b, "kind") == "MODEL" && Js.truthy(m(b, "required"))) {
            val models = profile["models"]
            val bound = models == true || (Js.truthy(models) && Js.truthy(m(models, s(m(b, "slotId")))))
            if (!bound) findings.add(finding("LOOP-COMPAT-BINDING", "WARNING", null, "a model for \"${s(m(b, "slotId"))}\"", "none is set up", "pick a model in Settings (a key, a local server or the device model)",
                "remediationType" to "BIND_SLOT", "slotId" to m(b, "slotId"), "axis" to "MODEL_CLASS", "level" to "COMPATIBLE_WITH_BINDINGS", "axisRemediation" to "BIND_RESOURCE"))
        }
        val dc = m(def, "distributionConstraints")
        val allowed = if (Js.truthy(dc) && m(dc, "allowedDistFlavors") is List<*>) m(dc, "allowedDistFlavors") as List<*> else null
        if (profile.containsKey("distributionFlavor") && allowed != null && allowed.none { Js.strictEquals(it, profile["distributionFlavor"]) })
            findings.add(finding("LOOP-COMPAT-DISTRIBUTION", "ERROR", null, "a ${allowed.joinToString(" or ") { s(it) }} build", "this app is the ${s(profile["distributionFlavor"])} build", "run the steps that need it on an explicit remote target, or use a build that allows it",
                "remediationType" to "SELECT_REMOTE_TARGET", "axis" to "PLATFORM_DISTRIBUTION", "level" to "BLOCKED", "axisRemediation" to "SELECT_REMOTE_TARGET"))
        return assemble(findings, perNode, profile, s(engineVersion), true, ranges)
    }

    private fun assemble(findings: List<Map<String, Any?>>, perNode: Map<String, Any?>, profile: Map<String, Any?>, engineVersion: String, schemaOk: Boolean, ranges: List<Range>): Map<String, Any?> {
        val axisOutcomes = COMPAT_AXES.map { axis ->
            val fs = findings.filter { it["axis"] == axis }
            if (!schemaOk && axis != "SCHEMA") return@map linkedMapOf<String, Any?>("axis" to axis, "outcome" to "COMPATIBLE", "reason" to "not evaluated: the document is not a loop definition (see the SCHEMA axis)", "remediationType" to null, "findings" to emptyList<Any?>(), "evaluated" to false)
            val evaluated = if (axis == "PLATFORM_DISTRIBUTION") profile.containsKey("distributionFlavor") else !NOT_EVALUATED.containsKey(axis)
            if (fs.isEmpty()) {
                val reason = when {
                    axis == "ENGINE" -> if (ranges.isNotEmpty()) "engine $engineVersion is within every declared range (${ranges.joinToString("; ") { "${it.source} ${it.text}" }})" else "the loop declares no engine range; engine $engineVersion accepted"
                    axis == "PLATFORM_DISTRIBUTION" && evaluated -> "the ${s(profile["distributionFlavor"])} build is allowed by the loop"
                    evaluated -> passReason(axis, profile)
                    else -> NOT_EVALUATED[axis]!!
                }
                return@map linkedMapOf<String, Any?>("axis" to axis, "outcome" to "COMPATIBLE", "reason" to reason, "remediationType" to null, "findings" to emptyList<Any?>(), "evaluated" to evaluated)
            }
            val worst = fs.reduce { a, f -> if (RANK[f["level"]]!! > RANK[a["level"]]!!) f else a }
            linkedMapOf<String, Any?>(
                "axis" to axis, "outcome" to worst["level"],
                "reason" to fs.joinToString(". ") { "${if (Js.truthy(it["node"])) s(it["node"]) + ": " else ""}needs ${it["requirement"]}; ${it["observed"]}" },
                "remediationType" to worst["axisRemediation"], "evaluated" to true,
                "findings" to fs.map { linkedMapOf("code" to it["registryCode"], "alias" to it["code"], "severity" to it["severity"], "message" to "needs ${it["requirement"]}; ${it["observed"]}. ${it["remediation"]}", "objectId" to it["node"], "remediationType" to it["axisRemediation"]) },
            )
        }
        val outcome = axisOutcomes.fold("COMPATIBLE") { a, x -> val o = x["outcome"] as String; if (RANK[o]!! > RANK[a]!!) o else a }
        val flat = findings.map { f -> LinkedHashMap(f).apply { remove("level"); remove("axisRemediation") } }
        return linkedMapOf(
            "outcome" to outcome, "overallOutcome" to outcome, "axisOutcomes" to axisOutcomes, "findings" to flat, "perNode" to perNode,
            "runnable" to (outcome == "COMPATIBLE" || outcome == "COMPATIBLE_WITH_BINDINGS" || outcome == "DEGRADED"), "axes" to AXES_COVERED,
            "engineVersion" to engineVersion, "phoneAuthoritative" to (profile["authoritative"] == true),
        )
    }

    /** library.js compatErrors: one line per ERROR finding. */
    fun errorsOf(c: Map<String, Any?>): List<String> = list(c["findings"]).filter { m(it, "severity") == "ERROR" }.map { f ->
        val req = s(m(f, "requirement"))
        if (m(f, "axis") == "NODE_TYPE" && Js.truthy(m(f, "node")) && req.startsWith("the step \"")) "step \"${s(m(f, "node"))}\" is not a step this app can run (slot ${req.substring(10, req.indexOf('"', 10).let { if (it < 0) req.length else it })})"
        else "${if (Js.truthy(m(f, "node"))) "step \"${s(m(f, "node"))}\": " else ""}needs $req; ${s(m(f, "observed"))}. ${s(m(f, "remediation"))}"
    }

    /** §8/§10: the reason a deviceOsProfile value is refused, or null. */
    fun deviceOsProfileIssue(value: Any?): String? {
        if (value !is String || value.trim(Bpmn::jsSpace).isEmpty()) return "not a non-empty string"
        if (Regex("serial|imei|meid|\\bmac\\b|android[_-]?id|uuid", RegexOption.IGNORE_CASE).containsMatchIn(value)) return "names a device identifier"
        if (Regex("\\d{8,}").containsMatchIn(value) || Regex("[0-9a-f]{12,}", RegexOption.IGNORE_CASE).containsMatchIn(value)) return "carries a long number that could identify one device"
        return null
    }

    private fun integrityOf(text: String): Map<String, Any?> = linkedMapOf("algorithm" to "SHA-256", "digestHex" to Digest.sha256Hex(Digest.utf8(text)), "byteLength" to Digest.utf8(text).size.toLong())
    private fun isIntegrityRef(x: Any?) = x is Map<*, *> && x["algorithm"] is String && x["digestHex"] is String && x["byteLength"].let { it is Number && it.toDouble().let { d -> d.isFinite() && d == Math.floor(d) } }
    private fun integrityCopy(x: Map<*, *>): Map<String, Any?> = linkedMapOf("algorithm" to x["algorithm"], "digestHex" to x["digestHex"], "byteLength" to x["byteLength"])
    private val ISO_MS: DateTimeFormatter = DateTimeFormatter.ofPattern("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'").withZone(ZoneOffset.UTC)

    private fun isoOf(now: Any?): String {
        val t: Instant = when {
            now == null || now === Js.Undefined -> Instant.now()
            now is Number -> now.toDouble().let { if (it.isNaN()) throw JsTypeError("opts.now is not a time: $now") else Instant.ofEpochMilli(it.toLong()) }
            now is String -> try { Instant.parse(now) } catch (_: Exception) {
                try { LocalDate.parse(now).atStartOfDay(ZoneOffset.UTC).toInstant() } catch (_: Exception) { throw JsTypeError("opts.now is not a time: $now") }
            }
            else -> throw JsTypeError("opts.now is not a time: $now")
        }
        return ISO_MS.format(t)
    }

    /** compat.js compatibilityReport. opts: manifest, files (map path -> text, or [{path, content, classification}]), packageDigest, now, reportId. */
    fun report(def: Any?, profile: Map<String, Any?>, opts: Map<*, *> = emptyMap<String, Any?>()): Map<String, Any?> {
        val r = evaluate(def, profile, opts["manifest"])
        val packageDigest: Map<String, Any?>
        val basis: String
        val files = opts["files"]
        if (isIntegrityRef(opts["packageDigest"])) { packageDigest = integrityCopy(opts["packageDigest"] as Map<*, *>); basis = "given" }
        else if (Js.truthy(files)) {
            val pf = if (files is List<*>) files.map { f -> Digest.PackageFile(s(m(f, "path")), s(m(f, "content").let { if (Js.isNullish(it)) m(f, "bytes") else it }), m(f, "classification") as String?) }
                else (files as Map<*, *>).map { (k, v) -> Digest.PackageFile(k as String, s(v)) }
            val d = Digest.packageContentDigest(pf)
            packageDigest = linkedMapOf("algorithm" to d.algorithm, "digestHex" to d.digestHex, "byteLength" to d.byteLength.toLong()); basis = "package-files"
        } else {
            val text = try { Canonical.canonicalize(def) } catch (_: Exception) { null }
            if (text != null) {
                val d = Digest.packageContentDigest(listOf(Digest.PackageFile("definition.json", text)))
                packageDigest = linkedMapOf("algorithm" to d.algorithm, "digestHex" to d.digestHex, "byteLength" to d.byteLength.toLong()); basis = "definition-only"
            } else { packageDigest = integrityOf(if (def === Js.Undefined) "null" else Js.stringify(def)); basis = "definition-noncanonical-json" }
        }
        val defaults = ArrayList<String>()
        val models = profile["models"]
        val modelsInv: Any? = if (models == true || models == false) models else (models as? Map<*, *>)?.filter { Js.truthy(it.value) }?.keys?.map { it as String }?.sorted() ?: emptyList<String>()
        fun sortedOf(k: String) = list(profile[k]).sortedWith { a, b -> s(a).compareTo(s(b)) }
        val inventory = linkedMapOf("categories" to sortedOf("categories"), "slots" to sortedOf("slots"), "capabilities" to sortedOf("capabilities"), "models" to modelsInv)
        val policyDigest = if (isIntegrityRef(profile["policyDigest"])) integrityCopy(profile["policyDigest"] as Map<*, *>) else {
            if (!profile.containsKey("policy")) defaults.add("policy")
            integrityOf(Canonical.canonicalize(if (!profile.containsKey("policy")) LinkedHashMap<String, Any?>() else profile["policy"]))
        }
        if (!profile.containsKey("deviceOsProfile")) defaults.add("deviceOsProfile")
        else deviceOsProfileIssue(profile["deviceOsProfile"])?.let { throw JsTypeError("profile.deviceOsProfile is refused ($it): use a family/board/OS classification such as \"arm64-v8a-android16\"") }
        if (!profile.containsKey("distributionFlavor")) defaults.add("distributionFlavor")
        val cacheKey = linkedMapOf(
            "packageDigest" to packageDigest, "engineVersion" to r["engineVersion"], "capabilityInventoryDigest" to integrityOf(Canonical.canonicalize(inventory)), "policyDigest" to policyDigest,
            "deviceOsProfile" to (if (!profile.containsKey("deviceOsProfile")) "unspecified" else s(profile["deviceOsProfile"])),
            "distributionFlavor" to (if (!profile.containsKey("distributionFlavor")) "full" else profile["distributionFlavor"]),
        )
        val evaluatedAtUtc = isoOf(opts["now"])
        val loopId = m(def, "loopId").let { if (it is String && it.isNotEmpty()) it else "unknown" }
        val sv = m(def, "semanticVersion").let { if (it is String && Regex("^\\d+\\.\\d+\\.\\d+(-[0-9A-Za-z.-]+)?(\\+[0-9A-Za-z.-]+)?$").matches(it)) it else "0.0.0" }
        val reportId = opts["reportId"]?.takeIf { Js.truthy(it) } ?: ("compat_" + Digest.sha256Hex(Canonical.canonicalize(linkedMapOf("loopId" to loopId, "semanticVersion" to sv, "cacheKey" to cacheKey, "evaluatedAtUtc" to evaluatedAtUtc))).take(32))
        val report = linkedMapOf<String, Any?>(
            "schemaVersion" to COMPAT_REPORT_SCHEMA_VERSION, "reportId" to reportId, "loopId" to loopId, "semanticVersion" to sv, "packageDigest" to packageDigest,
            "phoneAuthoritative" to r["phoneAuthoritative"], "axisOutcomes" to r["axisOutcomes"], "overallOutcome" to r["overallOutcome"], "cacheKey" to cacheKey, "evaluatedAtUtc" to evaluatedAtUtc,
            "producer" to linkedMapOf("name" to "@asoc/loop-engine", "version" to ENGINE_VERSION, "instanceId" to null), "unknownFields" to LinkedHashMap<String, Any?>(),
            "packageDigestBasis" to basis, "profileDefaults" to defaults, "engineRangeGrammar" to ENGINE_RANGE_GRAMMAR,
            "outcome" to r["outcome"], "findings" to r["findings"], "perNode" to r["perNode"], "runnable" to r["runnable"], "axes" to r["axes"],
        )
        if (r["phoneAuthoritative"] != true) report["preview"] = true
        return report
    }

    /** The loop that would actually run on this app: optional nodes the app cannot run are removed and the wires through
     *  them closed up (compat.js withoutUnavailable). Throws when a required node is missing. The original is untouched. */
    @Suppress("UNCHECKED_CAST")
    fun withoutUnavailable(def: Map<*, *>, report: Map<String, Any?>): MutableMap<String, Any?> {
        val out = com.asystemofcells.loop.json.MiniJson.parse(Js.stringify(def)) as MutableMap<String, Any?>
        val perNode = report["perNode"] as Map<*, *>
        if (perNode.values.contains("missing")) throw IllegalStateException("a required step is not available in this app")
        for ((id, st) in perNode) {
            if (st != "degraded") continue
            var edges = (out["edges"] as List<*>).map { it as MutableMap<String, Any?> }
            val ins = edges.filter { s(it["toNodeId"]) == id }
            val outs = edges.filter { s(it["fromNodeId"]) == id && s(it["toNodeId"]) != id }
            edges = edges.filter { s(it["fromNodeId"]) != id && s(it["toNodeId"]) != id }.toMutableList()
            val next = outs.firstOrNull()?.get("toNodeId")
            for (g in list(out["gateways"]).map { it as MutableMap<String, Any?> }) {
                for (o in list(g["outcomes"]).map { it as MutableMap<String, Any?> }) if (s(o["targetNodeId"]) == id && Js.truthy(next)) o["targetNodeId"] = next
                (g["defaultOrTerminalFailurePath"] as? MutableMap<String, Any?>)?.let { d -> if (s(d["targetNodeId"]) == id && Js.truthy(next)) d["targetNodeId"] = next }
            }
            for (a in ins) for (b in outs.take(1)) edges.add(linkedMapOf("edgeId" to "${s(a["edgeId"])}-${s(b["edgeId"])}", "fromNodeId" to a["fromNodeId"], "toNodeId" to b["toNodeId"], "label" to a["label"], "gatewayId" to (a["gatewayId"]?.takeIf { Js.truthy(it) })))
            out["edges"] = edges
            out["nodes"] = list(out["nodes"]).filter { s(m(it, "nodeId")) != id }
            val used = edges.mapNotNull { it["gatewayId"]?.takeIf { g -> Js.truthy(g) } }.toSet()
            out["gateways"] = list(out["gateways"]).filter { m(it, "gatewayId") in used }
        }
        return out
    }
}
