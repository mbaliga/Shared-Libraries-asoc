package com.asystemofcells.loop.conformance.kinds

import com.asystemofcells.loop.engine.Progress

/** JVM handler for the `progress` kind (web/loop-engine/test/conformance/kinds/progress.js). */
object ProgressKinds {

    private fun withoutT(e: Map<String, Any?>) = LinkedHashMap(e).apply { remove("t") }

    fun progress(input: Any?): Any? {
        val m = input as Map<*, *>
        return when (m["op"]) {
            "decode" -> mapOf("events" to (m["lines"] as List<*>).map { Progress.decode(it) })
            "roundtrip" -> {
                val events = (m["events"] as List<*>).map { Progress.decode(Progress.encode(it as Map<*, *>)) }
                linkedMapOf("identical" to (Progress.stableJson(events) == Progress.stableJson(m["events"])), "events" to events)
            }
            "map" -> {
                val mp = Progress.Mapper({ 0L }, m["mode"] as? String ?: "driver")
                mapOf("events" to (m["emits"] as List<*>).flatMap { x0 ->
                    val x = x0 as Map<*, *>
                    val d = LinkedHashMap<Any?, Any?>((x["data"] as? Map<*, *>).orEmpty())
                    d["atMs"] = x["atMs"] ?: 0L
                    mp.push(x["type"] as String, d)
                })
            }
            "run" -> ScriptedDriver.run(m) { out ->
                val events = Progress.fromLedger(out.ledger)
                val lines = events.map { Progress.encode(it) }
                linkedMapOf(
                    "runState" to out.run["runState"], "types" to events.map { it["e"] }, "events" to events.map(::withoutT),
                    "codecIdentity" to (Progress.stableJson(lines.map { Progress.decode(it) }) == Progress.stableJson(events)),
                )
            }
            else -> mapOf("harnessError" to "unknown progress op '${m["op"]}'")
        }
    }
}
