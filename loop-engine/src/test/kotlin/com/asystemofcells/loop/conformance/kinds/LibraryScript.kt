package com.asystemofcells.loop.conformance.kinds

import com.asystemofcells.loop.engine.Compat
import com.asystemofcells.loop.engine.Js
import com.asystemofcells.loop.engine.Library
import com.asystemofcells.loop.engine.Lineage
import com.asystemofcells.loop.engine.LoopLibrary

/** The `library` op of the roundtrip kind (web/loop-engine/test/conformance/kinds/roundtrip.js libraryScript). */
object LibraryScript {

    private fun tag(d: Map<*, *>) = "${Js.toStringValue(d["loopId"])}@${Js.toStringValue(d["semanticVersion"])}"

    @Suppress("UNCHECKED_CAST")
    fun run(input: Map<*, *>): Any? {
        val builtins = (input["builtins"] as? List<*>).orEmpty().map { it as Map<String, Any?> }
        val profile = input["profile"]?.let { Compat.profileFromServers(it) }
        val principal = input["principal"] as? String ?: "user:local"
        // input.stored (optional): library entries already in storage (key 'loops.v2') before the first library opens
        val stored = (input["stored"] as? List<*>)?.map { e0 ->
            val e = e0 as Map<*, *>
            linkedMapOf<Any?, Any?>("v" to 2L, "entryId" to "entry_" + Js.toStringValue((e["def"] as Map<*, *>)["loopId"]), "lineage" to null, "contributions" to emptyList<Any?>(), "createdAt" to 0L, "updatedAt" to 0L).apply { putAll(e) }
        }
        var first = true
        fun make(): LoopLibrary {
            var t = 1767225600000L
            val storage = LoopLibrary.MemoryStorage()
            if (first) { first = false; if (stored != null) storage.set("loops.v2", Js.stringify(stored)) }
            return LoopLibrary(storage, builtins, profile, principal = principal, now = { t += 1000; t })
        }
        val lib = make()
        val alias = HashMap<String, Any?>()
        fun id(x: Any?): Any? = if (x is String && x.startsWith("$")) alias[x.substring(1)] else x
        fun err(f: () -> Any?): Any? = try { f() } catch (e: LoopLibrary.LibraryError) { mapOf("error" to e.code) }
        val out = ArrayList<Any?>()
        for (s0 in (input["steps"] as? List<*>).orEmpty()) {
            val s = s0 as Map<*, *>
            when (s["do"]) {
                "import" -> {
                    val r = lib.importText(if (s.containsKey("text")) s["text"] else Js.stringify(s["file"]))
                    out.add(linkedMapOf("loops" to r.loops.map(::tag), "rejected" to r.rejected.map { linkedMapOf("stage" to it.stage, "code" to it.code) }, "alreadyInstalled" to r.alreadyInstalled.map(::tag)))
                }
                "edit" -> out.add(err { mapOf("saved" to tag(lib.save(LinkedHashMap<Any?, Any?>().apply { lib.get(id(s["loopId"]))?.let { putAll(it) }; putAll(s["set"] as Map<*, *>) }))) })
                "fork" -> {
                    val d = lib.fork(id(s["loopId"]), reason = s["reason"])
                    (s["as"] as? String)?.let { alias[it] = d["loopId"] }
                    val from = (d["provenance"] as Map<*, *>)["forkedFrom"] as Map<*, *>
                    val e = lib.entry(d["loopId"])!!
                    val parent = lib.entry(id(s["loopId"]), from["semanticVersion"])
                    val lin = e["lineage"] as Map<*, *>
                    out.add(linkedMapOf(
                        "parent" to "${from["loopId"]}@${from["semanticVersion"]}",
                        "parentDigestMatches" to (parent != null && Js.stringify((parent["identity"] as Map<*, *>)["packageDigest"]) == Js.stringify((lin["parentReleaseRef"] as Map<*, *>)["packageDigest"])),
                        "lineageSchemaValid" to Lineage.forkLineageIssues(lin).isEmpty(), "source" to e["source"], "state" to e["state"], "readOnly" to e["readOnly"],
                    ))
                }
                "trigger" -> out.add(err { mapOf("state" to lib.trigger(id(s["loopId"]))) })
                "retire" -> out.add(err { mapOf("state" to lib.retire(id(s["loopId"]))) })
                "entry" -> {
                    val e = lib.entry(id(s["loopId"]), s["version"])
                    out.add(if (e == null) mapOf("missing" to true) else linkedMapOf("source" to e["source"], "state" to e["state"], "readOnly" to e["readOnly"], "version" to (e["def"] as Map<*, *>)["semanticVersion"],
                        "installationSchemaValid" to e["installation"]?.let { Lineage.installationIssues(it).isEmpty() }))
                }
                "checkRun" -> {
                    val r = lib.checkRun(id(s["loopId"]))
                    out.add(linkedMapOf("ok" to r["ok"], "outcome" to (r["compat"] as? Map<*, *>)?.get("outcome"), "nodes" to ((r["def"] as? Map<*, *>)?.get("nodes") as? List<*>).orEmpty().map { (it as Map<*, *>)["nodeId"] }))
                }
                "exportImport" -> {
                    val mine = lib.list(listOf("yours", "imported"))
                    val other = make()
                    val r = other.importText(LoopLibrary.exportLoops(mine.map { it["def"] as Map<String, Any?> }))
                    out.add(linkedMapOf(
                        "loops" to r.loops.map(::tag),
                        "semanticDigestsEqual" to mine.all { x -> val d = x["def"] as Map<*, *>; val y = other.entry(d["loopId"], d["semanticVersion"]); y != null && (y["identity"] as Map<*, *>)["semanticDigest"] == (x["identity"] as Map<*, *>)["semanticDigest"] },
                        "definitionsEqual" to mine.all { x -> val d = x["def"] as Map<*, *>; Js.stringify(other.get(d["loopId"], d["semanticVersion"])) == Js.stringify(d) },
                    ))
                }
                "remove" -> out.add(err { lib.remove(id(s["loopId"]), s["version"]); mapOf("removed" to true) })
                "get" -> {
                    val d = lib.get(id(s["loopId"]), s["version"])
                    out.add(if (d == null) mapOf("missing" to true) else linkedMapOf("version" to d["semanticVersion"], "objective" to d["objective"], "builtin" to lib.isBuiltin(id(s["loopId"]))))
                }
                "mutateReturned" -> {
                    val before = Js.stringify(lib.get(id(s["loopId"])))
                    fun mutate(d: Any?) { try { (d as MutableMap<Any?, Any?>)["objective"] = "MUTATED"; (d["nodes"] as MutableList<Any?>).clear() } catch (_: Exception) { /* an unmodifiable copy is fine too */ } }
                    mutate(lib.get(id(s["loopId"])))
                    for (r in lib.list()) if (Js.strictEquals((r["def"] as Map<*, *>)["loopId"], id(s["loopId"]))) mutate(r["def"])
                    out.add(mapOf("unchanged" to (Js.stringify(lib.get(id(s["loopId"]))) == before)))
                }
                "installEdited" -> {
                    val p = lib.previewImport(Js.stringify(s["file"]))
                    val set = s["set"] as Map<*, *>
                    for (c in p.candidates) (c.def as MutableMap<Any?, Any?>).putAll(set)
                    for (d in p.loops) if (d is MutableMap<*, *>) (d as MutableMap<Any?, Any?>).putAll(set)
                    val (inst, rej) = lib.install(p.candidates)
                    out.add(linkedMapOf("loops" to inst.map(::tag), "rejected" to rej.map { linkedMapOf("stage" to it.stage, "code" to it.code) },
                        "storedDigestIsOwn" to inst.all { d -> val e = lib.entry(d["loopId"], d["semanticVersion"]); e != null && (e["identity"] as Map<*, *>)["semanticDigest"] == Library.releaseIdentity(e["def"] as Map<*, *>).semanticDigest }))
                }
                else -> throw IllegalArgumentException("roundtrip library: unknown step \"${s["do"]}\"")
            }
        }
        return mapOf("steps" to out)
    }
}
