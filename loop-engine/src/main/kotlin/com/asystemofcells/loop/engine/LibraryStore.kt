package com.asystemofcells.loop.engine

import com.asystemofcells.loop.canon.Canonical
import com.asystemofcells.loop.json.MiniJson
import java.time.Instant
import java.time.ZoneOffset
import java.time.format.DateTimeFormatter

/**
 * Release lineage (web/loop-engine/lineage.js): version order, ForkLineage records, licence references.
 */
object Lineage {
    const val LINEAGE_SCHEMA_VERSION = "1.0.0"
    const val INSTALLATION_SCHEMA_VERSION = "1.0.0"
    val ACTOR_CLASSES = listOf("USER", "DISTILLER", "AI_PROPOSAL", "IMPORT_MIGRATION", "UPSTREAM_APPLY")
    private val SEMVER = Regex("^(\\d+)\\.(\\d+)\\.(\\d+)(-[0-9A-Za-z.-]+)?(\\+[0-9A-Za-z.-]+)?$")
    private val SPDX_ID = Regex("^(?:LicenseRef-[A-Za-z0-9.-]+|[A-Za-z0-9][A-Za-z0-9.+-]*)(?:\\s+(?:AND|OR|WITH)\\s+(?:LicenseRef-[A-Za-z0-9.-]+|[A-Za-z0-9][A-Za-z0-9.+-]*))*$")
    private val ISO: DateTimeFormatter = DateTimeFormatter.ofPattern("yyyy-MM-dd'T'HH:mm:ss'Z'").withZone(ZoneOffset.UTC)
    fun iso(ms: Long): String = ISO.format(Instant.ofEpochMilli(ms))
    private var seq = 0L

    private fun str(v: Any?) = if (v == null || !Js.truthy(v)) "" else Js.toStringValue(v)

    /** MAJOR.MINOR.PATCH, then a release above its pre-releases; unparseable versions sort first. */
    fun compareVersions(a: Any?, b: Any?): Int {
        val pa = SEMVER.matchEntire(str(a)); val pb = SEMVER.matchEntire(str(b))
        if (pa == null || pb == null) return if (pa != null) 1 else if (pb != null) -1 else 0
        for (i in 1..3) { val d = pa.groupValues[i].toDouble() - pb.groupValues[i].toDouble(); if (d != 0.0) return if (d < 0) -1 else 1 }
        val ra = pa.groups[4]?.value; val rb = pb.groups[4]?.value
        if ((ra == null) != (rb == null)) return if (ra != null) -1 else 1
        return if (ra == rb) 0 else if (ra!! < rb!!) -1 else 1
    }

    fun bumpVersion(v: Any?, part: String = "patch"): String {
        val m = SEMVER.matchEntire(str(v)) ?: return "1.0.0"
        val (maj, min, pat) = (1..3).map { m.groupValues[it].toLong() }
        return when (part) { "major" -> "${maj + 1}.0.0"; "minor" -> "$maj.${min + 1}.0"; else -> "$maj.$min.${pat + 1}" }
    }

    /** A licenceRef that still means something outside its repo: Pair(licenseRef, issue). */
    fun resolveLicenseRef(ref: Any?, licenses: Map<*, *> = emptyMap<String, Any?>()): Pair<Map<String, Any?>, String?> {
        if (ref !is Map<*, *>) return linkedMapOf<String, Any?>("spdxId" to "NOASSERTION") to "the loop declares no licence"
        val spdx = ref["spdxId"]
        if (spdx is String && spdx.trim(Bpmn::jsSpace).isNotEmpty()) { val t = spdx.trim(Bpmn::jsSpace); return linkedMapOf<String, Any?>("spdxId" to t) to (if (SPDX_ID.matches(t)) null else "\"$spdx\" is not an SPDX expression or LicenseRef id") }
        val custom = ref["customLicenseText"]
        if (custom is String && custom.trim(Bpmn::jsSpace).isNotEmpty()) return linkedMapOf<String, Any?>("customLicenseText" to custom) to null
        val file = ref["licenseFileRef"] as? String
        if (!file.isNullOrEmpty()) {
            val mapped = if (licenses.containsKey(file)) licenses[file] else null
            if (mapped is String) return linkedMapOf<String, Any?>("spdxId" to mapped) to null
            if (mapped is Map<*, *> && (Js.truthy(mapped["spdxId"]) || Js.truthy(mapped["customLicenseText"]))) return (if (Js.truthy(mapped["spdxId"])) linkedMapOf<String, Any?>("spdxId" to mapped["spdxId"]) else linkedMapOf<String, Any?>("customLicenseText" to mapped["customLicenseText"])) to null
            val dangling = file.startsWith("../") || file.startsWith("/") || Regex("^[A-Za-z][A-Za-z0-9+.-]*:").containsMatchIn(file)
            return linkedMapOf<String, Any?>("licenseFileRef" to file) to (if (dangling) "licenseFileRef \"$file\" points outside the package; map it to an SPDX or LicenseRef id" else null)
        }
        return linkedMapOf<String, Any?>("spdxId" to "NOASSERTION") to "the loop declares no licence"
    }

    /** A ForkLineage record (loop-fork-lineage.schema.json) for a fork of [parent] (loopId, semanticVersion, packageDigest). */
    fun forkLineage(parent: Map<*, *>, now: Long, actor: String = "USER", principal: String? = null, reason: Any? = null, parentLicenseRef: Any? = null,
                    licenses: Map<*, *> = emptyMap<String, Any?>(), parentContributions: List<*> = emptyList<Any?>(), forkId: String? = null): Map<String, Any?> {
        require(actor in ACTOR_CLASSES) { "actor must be one of ${ACTOR_CLASSES.joinToString(", ")}" }
        val id = forkId ?: "fork_${java.lang.Long.toString(now, 36)}_${java.lang.Long.toString(++seq, 36)}"
        val contributions = parentContributions.filterIsInstance<Map<*, *>>().filter { Js.truthy(it["contributorId"]) && Js.truthy(it["contributionDescription"]) }.map { LinkedHashMap(it) }.toMutableList<Map<*, *>>()
        contributions.add(linkedMapOf("contributorId" to (principal ?: "user:local"), "contributionDescription" to "forked ${Js.toStringValue(parent["loopId"])}@${Js.toStringValue(parent["semanticVersion"])}${if (Js.truthy(reason)) ": " + Js.toStringValue(reason) else ""}"))
        val (licenseRef, _) = resolveLicenseRef(parentLicenseRef, licenses)
        return linkedMapOf(
            "schemaVersion" to LINEAGE_SCHEMA_VERSION, "forkId" to id,
            "parentReleaseRef" to linkedMapOf("loopId" to parent["loopId"], "semanticVersion" to parent["semanticVersion"], "packageDigest" to LinkedHashMap(parent["packageDigest"] as Map<*, *>)),
            "forkReason" to reason?.let { Js.toStringValue(it) }, "initiatingActor" to actor, "createdAtUtc" to iso(now),
            "authorshipContributions" to contributions, "licenseRef" to licenseRef, "attributionRequired" to true, "upstreamRelationship" to "TRACKING",
            "lastComparedAgainstUpstream" to null, "authorityDiffSinceFork" to null, "appliedUpstreamOperations" to emptyList<Any?>(),
            "lineageEvents" to listOf(linkedMapOf("eventId" to "$id-created", "eventType" to "FORK_CREATED", "occurredAtUtc" to iso(now), "actor" to actor)),
            "licenseCompatibilityFinding" to null, "publication" to null, "unknownFields" to LinkedHashMap<String, Any?>(),
        )
    }

    fun forkLineageIssues(rec: Any?) = JsonSchema.validate(JsonSchema.loopForkLineageSchema, rec)
    fun installationIssues(rec: Any?) = JsonSchema.validate(JsonSchema.loopInstallationSchema, rec)
}

/**
 * The loops an app has (built-in, a person's own, imported): a port of web/loop-engine/library.js createLibrary.
 * Storage is injected ([Storage]); built-ins are read-only with fork-to-edit, a person's loops have the lifecycle
 * UNUSED -> RUNNING -> RETIRED (owner decision D6), and an installed release is never replaced in place (LOOP-ID-002).
 * The run history (record()) and the registry client are not part of this port.
 */
@Suppress("UNCHECKED_CAST")
class LoopLibrary(
    private val storage: Storage,
    builtins: List<Map<String, Any?>> = emptyList(),
    val profile: Map<String, Any?>? = null,
    private val licenses: Map<*, *>? = null,
    private val principal: String = "user:local",
    private val now: () -> Long = System::currentTimeMillis,
    private val keyEntries: String = "loops.v2",
) {
    interface Storage { fun get(key: String): String?; fun set(key: String, value: String) }
    class MemoryStorage : Storage { private val m = HashMap<String, String>(); override fun get(key: String) = m[key]; override fun set(key: String, value: String) { m[key] = value } }

    class LibraryError(val code: String, message: String) : RuntimeException(message)

    private var counter = 0L
    private fun newId(prefix: String) = prefix + java.lang.Long.toString(now(), 36) + java.lang.Long.toString(counter++, 36)
    private fun identityOr(def: Map<*, *>): Library.Identity? = try { Library.releaseIdentity(def) } catch (_: Exception) { null }
    private fun slim(id: Library.Identity?): Map<String, Any?>? = id?.let { linkedMapOf("semanticDigest" to it.semanticDigest, "packageDigest" to it.packageDigest) }
    private fun clone(v: Any?): Any? = MiniJson.parse(Js.stringify(v))
    private val builtinIds = builtins.map { it["loopId"] }.toSet()
    // built-ins are copied once here, and every read returns a copy: nothing a caller does to a returned map reaches them (library.js)
    private val builtinRows = builtins.map { d0 -> val d = clone(d0) as Map<String, Any?>; linkedMapOf<String, Any?>("source" to "built-in", "def" to d, "identity" to slim(identityOr(d)), "readOnly" to true, "state" to null, "lineage" to null) }
    private val pendingLineage = HashMap<Any?, Map<String, Any?>>()
    private var entries: MutableList<MutableMap<String, Any?>> = try {
        (MiniJson.parse(storage.get(keyEntries) ?: "null") as? List<*>)?.map { (it as Map<String, Any?>).toMutableMap() }?.toMutableList() ?: ArrayList()
    } catch (_: Exception) { ArrayList() }
    private fun persist() { try { storage.set(keyEntries, Js.stringify(entries)) } catch (_: Exception) { } }

    private fun validate(d: Any?): Triple<Boolean, List<String>, List<Map<String, Any?>>> {
        val (ok, findings) = Library.validateLoop(d)
        return Triple(ok, findings.filter { it["severity"] == "ERROR" }.map { "${it["code"]}: ${it["message"]}" }.distinct(), findings)
    }

    private fun rowOf(e: Map<String, Any?>): MutableMap<String, Any?> = LinkedHashMap(e).apply {
        put("readOnly", e["source"] != "yours" || (e["lifecycle"] ?: "UNUSED") != "UNUSED")
        put("state", if (e["source"] == "yours") e["lifecycle"] ?: "UNUSED" else null)
        if ((e["def"] as? Map<*, *>)?.get("loopId") in builtinIds) put("shadowsBuiltin", true)
    }
    private fun allRows(): List<MutableMap<String, Any?>> = builtinRows.map { LinkedHashMap(it) } + entries.map(::rowOf)
    private fun defOf(r: Map<String, Any?>) = r["def"] as Map<String, Any?>
    private fun newest(rows: List<MutableMap<String, Any?>>) = rows.sortedWith { a, b -> Lineage.compareVersions(defOf(b)["semanticVersion"], defOf(a)["semanticVersion"]) }.firstOrNull()
    // A built-in's id resolves only to the built-in, never to a stored row that shares it (one imported before LOOP-ID-002 covered
    // built-ins): such a row is listed (shadowsBuiltin) so it can be removed, and nothing else ever reads it (library.js rowFor).
    private fun rowFor(id: Any?, version: Any? = null) = newest(allRows().filter {
        Js.strictEquals(defOf(it)["loopId"], id) && (version == null || Js.strictEquals(defOf(it)["semanticVersion"], version)) && (id !in builtinIds || it["source"] == "built-in")
    })
    private fun installedList() = allRows().map { r -> Library.Installed(defOf(r)["loopId"], defOf(r)["semanticVersion"], (r["identity"] as? Map<*, *>)?.get("semanticDigest") as String?, r["source"] as String?) }

    private fun readOnlyError(def: Map<*, *>, r: Map<String, Any?>?): LibraryError {
        if (def["loopId"] in builtinIds) return LibraryError("LOOP-ID-002", "built-in loops cannot be changed: duplicate it first (LOOP-ID-002: ${def["loopId"]} ships with the app)")
        val digest = ((r?.get("identity") as? Map<*, *>)?.get("packageDigest") as? Map<*, *>)?.get("digestHex") ?: "unknown"
        return LibraryError("LOOP-ID-002", "LOOP-ID-002: ${def["loopId"]}@${r?.let { defOf(it)["semanticVersion"] } ?: def["semanticVersion"]} (digest $digest) is an installed release and cannot be changed: duplicate it first (fork to edit)")
    }

    private fun installRecords(def: Map<*, *>, id: Library.Identity?, compat: Map<String, Any?>?, channel: String, description: String, sourceDigest: Map<String, Any?>, validation: Map<String, Any?>, warnings: List<String>, at: Long, scan: Map<String, Any?>?): Map<String, Any?> {
        val installationId = newId("install_"); val receiptId = newId("receipt_")
        val compatSummary = if (compat != null) linkedMapOf("outcome" to compat["outcome"], "runnable" to compat["runnable"], "perNode" to compat["perNode"], "codes" to (compat["findings"] as List<Map<*, *>>).map { it["registryCode"] ?: it["code"] }) else linkedMapOf<String, Any?>("outcome" to "NOT_EVALUATED")
        val bindingProfile = linkedMapOf("profile" to profile?.let { linkedMapOf("app" to it["app"], "slots" to (it["slots"] as? List<*>).orEmpty().map { s -> Js.toStringValue(s) }.sorted(), "models" to (it["models"] == true)) }, "bindings" to emptyList<Any?>())
        val compatRef = linkedMapOf("objectId" to "compat_" + installationId.substring(8), "digest" to Library.integrityOfText(Canonical.canonicalize(compatSummary)))
        val bindingRef = linkedMapOf("objectId" to "binding_" + installationId.substring(8), "digest" to Library.integrityOfText(Canonical.canonicalize(bindingProfile)))
        val pkg = id?.packageDigest ?: Library.integrityOfText(Js.stringify(def))
        val installation = linkedMapOf(
            "schemaVersion" to Lineage.INSTALLATION_SCHEMA_VERSION, "installationId" to installationId,
            "releaseIdentity" to linkedMapOf("loopId" to def["loopId"], "semanticVersion" to def["semanticVersion"], "packageContentDigest" to LinkedHashMap(pkg)),
            "source" to linkedMapOf("transferChannel" to channel, "expectedMediaType" to "application/json", "expectedDigest" to LinkedHashMap(sourceDigest), "sourceDescription" to description, "initiatedByUser" to true),
            "signatureState" to "IMPORTED_UNSIGNED_NARROWED_GRANTS", "compatibilityReportRef" to compatRef, "bindingProfileRef" to bindingRef, "authorityGrants" to emptyList<Any?>(),
            "installationState" to "INSTALLED", "receipts" to listOf(linkedMapOf("objectId" to receiptId)), "createdAtUtc" to Lineage.iso(at), "updatedAtUtc" to null, "unknownFields" to LinkedHashMap<String, Any?>(),
        )
        val contribution = linkedMapOf("contributorId" to principal, "contributionDescription" to "imported ${def["loopId"]}@${def["semanticVersion"]} from $description")
        val receipt = linkedMapOf(
            "receiptId" to receiptId, "kind" to "loop-activation-receipt", "release" to linkedMapOf("loopId" to def["loopId"], "semanticVersion" to def["semanticVersion"], "packageContentDigest" to LinkedHashMap(pkg), "semanticDigest" to id?.semanticDigest),
            "source" to linkedMapOf("transferChannel" to channel, "description" to description, "digest" to LinkedHashMap(sourceDigest)), "validation" to validation, "scan" to scan,
            "signature" to "UNSIGNED", "compatibility" to (compatSummary + ("reportRef" to compatRef)), "bindingProfileDigest" to bindingRef["digest"], "authorityGrantIds" to emptyList<Any?>(),
            "simulation" to "NOT_RUN", "installedAtUtc" to Lineage.iso(at), "engineVersion" to ENGINE_VERSION, "acknowledgedWarnings" to warnings, "contribution" to contribution,
        )
        return linkedMapOf("installation" to installation, "receipt" to receipt, "contributions" to listOf(contribution))
    }

    private fun nameOf(def: Map<*, *>): String = (def["name"]?.takeIf { Js.truthy(it) }?.let { Js.toStringValue(it) })
        ?: ((def["loopId"]?.takeIf { Js.truthy(it) }?.let { Js.toStringValue(it) } ?: "loop").replace(Regex("^[a-z]+\\."), "").replace(Regex("[-_.]+"), " "))
    private fun slug(s: Any?): String = (if (Js.truthy(s)) Js.toStringValue(s) else "loop").lowercase().replace(Regex("[^a-z0-9]+"), "-").replace(Regex("^-|-$"), "").take(30).ifEmpty { "loop" }

    private fun forkDef(id: Any?, name: String? = null, reason: Any? = null, version: Any? = null, actor: String = "USER"): MutableMap<String, Any?> {
        val r = rowFor(id, version) ?: throw LibraryError("LIBRARY-NO-SUCH-LOOP", "no such loop")
        val src = defOf(r)
        val d = clone(src) as MutableMap<String, Any?>
        d["name"] = name?.ifEmpty { null } ?: (nameOf(src) + " copy")
        var loopId: String
        do loopId = "user." + slug(d["name"]) + "-" + newId("") while (rowFor(loopId) != null)
        d["loopId"] = loopId
        val parentId = r["identity"] as? Map<*, *>
        val forkedFrom = linkedMapOf("loopId" to src["loopId"], "semanticVersion" to src["semanticVersion"], "packageDigest" to (parentId?.get("packageDigest") as? Map<*, *>)?.let { LinkedHashMap(it) })
        val p = src["provenance"] as? Map<*, *> ?: emptyMap<String, Any?>()
        d["provenance"] = LinkedHashMap<Any?, Any?>(p).apply {
            put("sourceLocation", p["sourceLocation"]?.takeIf { Js.truthy(it) } ?: "canvas"); put("projectRevision", p["projectRevision"]?.takeIf { Js.truthy(it) } ?: "n/a")
            put("initiatingPrincipal", p["initiatingPrincipal"]?.takeIf { Js.truthy(it) } ?: principal); put("copiedFrom", src["loopId"]); put("forkedFrom", forkedFrom)
        }
        if (parentId != null) {
            val lin = r["lineage"] as? Map<*, *>
            pendingLineage[loopId] = Lineage.forkLineage(linkedMapOf("loopId" to src["loopId"], "semanticVersion" to src["semanticVersion"], "packageDigest" to parentId["packageDigest"]), now(), actor, principal, reason,
                src["licenseRef"], licenses ?: emptyMap<String, Any?>(), (lin?.get("authorshipContributions") ?: r["contributions"]) as? List<*> ?: emptyList<Any?>())
        }
        return d
    }

    private fun transition(id: Any?, from: String, to: String): String {
        if (id in builtinIds) throw LibraryError("LOOP-ID-002", "built-in loops have no lifecycle: duplicate one first")
        val e = entries.firstOrNull { it["source"] == "yours" && defOf(it)["loopId"] == id } ?: throw LibraryError("LIBRARY-NO-SUCH-LOOP", "no such loop of yours")
        val cur = e["lifecycle"] as String? ?: "UNUSED"
        if (cur != from) throw LibraryError("LIBRARY-NOT-EDITABLE", "only ${if (from == "UNUSED") "an Unused loop can be triggered" else "a Running loop can retire"}; this one is $cur")
        e["lifecycle"] = to; e["updatedAt"] = now(); persist(); return to
    }

    /** Rows filtered by source (one or a list); deep copies, as library.js list(). */
    fun list(source: List<String>? = null): List<Map<String, Any?>> = allRows().filter { source == null || it["source"] in source }.map { clone(it) as Map<String, Any?> }
    /** The definition (the newest version unless [version] is given), a deep copy, or null. */
    fun get(id: Any?, version: Any? = null): Map<String, Any?>? = rowFor(id, version)?.let { clone(defOf(it)) as Map<String, Any?> }
    fun entry(id: Any?, version: Any? = null): Map<String, Any?>? = rowFor(id, version)?.let { clone(it) as Map<String, Any?> }
    fun isBuiltin(id: Any?) = id in builtinIds
    fun isReadOnly(id: Any?, version: Any? = null) = rowFor(id, version)?.get("readOnly") == true

    /** Save a person's loop (library.js save): built-in and installed loops are refused (LOOP-ID-002), loops past UNUSED too. */
    fun save(def: Map<*, *>): Map<String, Any?> {
        val (ok, errors, _) = validate(def)
        if (!ok) throw LibraryError("LIBRARY-INVALID", errors.firstOrNull() ?: "invalid")
        if (def["loopId"] in builtinIds) throw readOnlyError(def, rowFor(def["loopId"]))
        entries.firstOrNull { it["source"] == "imported" && defOf(it)["loopId"] == def["loopId"] }?.let { throw readOnlyError(def, rowOf(it)) }
        val i = entries.indexOfFirst { it["source"] == "yours" && defOf(it)["loopId"] == def["loopId"] }
        val t = now()
        val d = clone(def) as MutableMap<String, Any?>
        var id = identityOr(d)
        if (i >= 0) {
            val e = entries[i]
            if ((e["lifecycle"] ?: "UNUSED") != "UNUSED") throw LibraryError("LIBRARY-NOT-EDITABLE", "only an Unused loop can be edited; \"${nameOf(defOf(e))}\" is ${(e["lifecycle"] as String).lowercase()}: duplicate it first")
            val prev = e["identity"] as? Map<*, *>
            val changed = prev == null || id == null || id.semanticDigest != prev["semanticDigest"]
            if (changed && Lineage.compareVersions(d["semanticVersion"], defOf(e)["semanticVersion"]) <= 0) { d["semanticVersion"] = Lineage.bumpVersion(defOf(e)["semanticVersion"]); id = identityOr(d) }
            entries[i] = LinkedHashMap(e).apply { put("def", d); put("identity", slim(id)); put("updatedAt", t) }
        } else {
            var lineage = pendingLineage[d["loopId"]]
            val from = (d["provenance"] as? Map<*, *>)?.get("forkedFrom") as? Map<*, *>
            if (lineage == null && from != null && Js.truthy(from["loopId"]) && Js.truthy(from["semanticVersion"]) && Js.truthy(from["packageDigest"])) lineage = Lineage.forkLineage(from, t, principal = principal, parentLicenseRef = d["licenseRef"], licenses = licenses ?: emptyMap<String, Any?>())
            pendingLineage.remove(d["loopId"])
            entries.add(linkedMapOf("v" to 2L, "entryId" to newId("entry_"), "source" to "yours", "def" to d, "identity" to slim(id), "lifecycle" to "UNUSED", "lineage" to lineage,
                "contributions" to (lineage?.get("authorshipContributions") ?: listOf(linkedMapOf("contributorId" to principal, "contributionDescription" to "created"))), "createdAt" to t, "updatedAt" to t))
        }
        persist()
        return clone(d) as Map<String, Any?>
    }

    fun fork(id: Any?, name: String? = null, reason: Any? = null, version: Any? = null): Map<String, Any?> = save(forkDef(id, name, reason, version))
    fun draft(id: Any?, name: String = "New loop"): Map<String, Any?> = forkDef(id, name, "new loop from ${Js.toStringValue(id)}")
    fun trigger(id: Any?) = transition(id, "UNUSED", "RUNNING")
    fun retire(id: Any?) = transition(id, "RUNNING", "RETIRED")
    /** Remove a person's loop, or uninstall an imported one (every version, or one). Built-ins cannot be removed; a stored row that
     *  shares a built-in's id (imported before such imports were refused) is removed, and the built-in stays (library.js remove). */
    fun remove(id: Any?, version: Any? = null) {
        val hit = { e: Map<String, Any?> -> Js.strictEquals(defOf(e)["loopId"], id) && (version == null || Js.strictEquals(defOf(e)["semanticVersion"], version)) }
        if (id in builtinIds && entries.none(hit)) throw LibraryError("LOOP-ID-002", "built-in loops cannot be removed")
        entries = entries.filterNot(hit).toMutableList(); persist()
    }

    fun previewImport(text: Any?): Library.ImportResult = Library.importLoops(text, installedList(), profile = profile)

    fun install(candidates: List<Library.Candidate>, channel: String = "FILE", sourceName: String? = null): Pair<List<Map<String, Any?>>, List<Library.Rejected>> {
        val installed = ArrayList<Map<String, Any?>>(); val rejected = ArrayList<Library.Rejected>()
        for (c0 in candidates) {
            // nothing in a candidate is trusted (library.js install): the definition is copied, then scanned, validated and identified
            // again here, so a candidate changed after previewImport installs only what passes, under the identity of what is stored
            val def = (clone(c0.def) as? Map<String, Any?>) ?: emptyMap()
            val nm = Js.toStringValue(def["loopId"]?.takeIf { Js.truthy(it) } ?: "loop")
            val scan = PackageScan.scanPackage(def)
            if (!scan.ok) {
                val errs = scan.findings.filter { it.severity == "ERROR" }
                rejected.add(Library.Rejected(nm, "REJECTED_UNSAFE", errs.map { "${it.code}${if (it.path.isNotEmpty()) " at " + it.path else ""}" }.distinct(), errs.firstOrNull()?.code)); continue
            }
            val (ok, errors, findings) = validate(def)
            if (!ok) { rejected.add(Library.Rejected(nm, "REJECTED_POLICY", errors, findings = findings)); continue }
            val identity = try { Library.releaseIdentity(def) } catch (e: com.asystemofcells.loop.canon.CanonicalizationError) { rejected.add(Library.Rejected(nm, "REJECTED_POLICY", listOf("${e.code}: ${e.message}"), e.code)); continue }
            val compat = profile?.let { Compat.evaluate(def, it) }
            if (compat != null && (compat["outcome"] == "BLOCKED" || compat["outcome"] == "UNSUPPORTED")) { rejected.add(Library.Rejected(nm, "BLOCKED_INCOMPATIBLE", Compat.errorsOf(compat), compat = compat)); continue }
            val validation = linkedMapOf<String, Any?>("rulesetVersion" to Validate.RULESET_VERSION, "findings" to findings.map { linkedMapOf("code" to it["code"], "severity" to it["severity"], "objectId" to it["objectId"]) })
            when (Library.identityStatus(identity, installedList())) {
                "already-installed" -> continue
                "conflict" -> {
                    val msg = if (def["loopId"] in builtinIds) "LOOP-ID-002: ${Js.toStringValue(def["loopId"])} is the id of a loop built into this app; an imported loop can never take it over"
                        else "LOOP-ID-002: ${Js.toStringValue(def["loopId"])}@${Js.toStringValue(def["semanticVersion"])} is already here with different content"
                    rejected.add(Library.Rejected(nm, "REJECTED_POLICY", listOf(msg), "LOOP-ID-002")); continue
                }
            }
            val t = now()
            val scanRec = linkedMapOf<String, Any?>("patternsVersion" to scan.patternsVersion, "warnings" to scan.findings.filter { it.severity != "ERROR" }.map { it.code })
            val c = Library.Candidate(def, identity, compat, c0.status, validation, scanRec, c0.sourceDigest, c0.warnings)
            val recs = installRecords(c.def, c.identity, c.compat, channel, sourceName ?: "a loop file", c.sourceDigest ?: c.identity.packageDigest, c.validation, c.warnings, t, c.scan)
            entries.add((linkedMapOf<String, Any?>("v" to 2L, "entryId" to newId("entry_"), "source" to "imported", "def" to clone(c.def), "identity" to slim(c.identity), "lineage" to null) + recs + mapOf("createdAt" to t, "updatedAt" to t)).toMutableMap())
            installed.add(clone(c.def) as Map<String, Any?>)
        }
        if (installed.isNotEmpty()) persist()
        return installed to rejected
    }

    fun importText(text: Any?): Library.ImportResult {
        val p = previewImport(text)
        val (inst, rej) = install(p.candidates)
        return Library.ImportResult(inst, p.rejected + rej, p.alreadyInstalled, p.candidates)
    }

    /** The run-time check: { ok, def (without unavailable optional steps when DEGRADED), compat, errors }. */
    fun checkRun(id: Any?, p: Map<String, Any?>? = profile, version: Any? = null): Map<String, Any?> {
        val r = rowFor(id, version) ?: throw LibraryError("LIBRARY-NO-SUCH-LOOP", "no such loop")
        val compat = p?.let { Compat.evaluate(defOf(r), it) }
        if (compat != null && compat["runnable"] != true) return linkedMapOf("ok" to false, "def" to null, "compat" to compat, "errors" to Compat.errorsOf(compat))
        val def = if (compat != null && compat["outcome"] == "DEGRADED") Compat.withoutUnavailable(defOf(r), compat) else clone(defOf(r)) as Map<String, Any?>
        val (ok, errors, findings) = validate(def)
        return linkedMapOf("ok" to ok, "def" to (if (ok) def else null), "compat" to compat, "errors" to errors, "findings" to findings)
    }

    companion object {
        /** Text of one loop (bare) or several (an asoc.loops bundle), as library.js exportLoops (without licence mapping). */
        fun exportLoops(defs: List<Map<String, Any?>>): String = Js.stringifyPretty(if (defs.size == 1) defs[0] else linkedMapOf("format" to Library.BUNDLE_FORMAT, "formatVersion" to Library.BUNDLE_VERSION.toLong(), "loops" to defs))
    }
}
