package com.asystemofcells.loop.conformance.kinds

import com.asystemofcells.loop.engine.Runs
import com.asystemofcells.loop.engine.Summary

/** JVM handler for the `summary` kind (web/loop-engine/test/conformance/kinds/summary.js). */
object SummaryKinds {

    fun summary(input: Any?): Any? {
        val m = input as Map<*, *>
        return when (m["op"]) {
            "check" -> mapOf("problems" to Summary.checkSummary(m["summary"], if (m["isPublished"] == null) null else { _, _ -> m["isPublished"] == true }).map { it["code"] })
            "summarize" -> {
                val run = m["run"] as Map<*, *>
                ScriptedDriver.run(run) { out ->
                    try {
                        val s = Summary.summarizeRun(out, run["definition"] as Map<*, *>, { _, _ -> m["isPublished"] == true }, producedAtUtc = m["producedAtUtc"] as? String ?: "2026-12-09T00:00:00Z")
                        linkedMapOf("summary" to s, "problems" to Summary.checkSummary(s).map { it["code"] })
                    } catch (e: Summary.SummaryError) { mapOf("error" to e.code) }
                }
            }
            "bucket" -> Summary.bucketSummary(m["summary"] as Map<*, *>)
            "aggregate" -> mapOf("rows" to Runs.aggregateRuns(m["records"] as List<*>, m["by"] as? String ?: "loop"))
            "record" -> {
                val run = m["run"] as Map<*, *>
                ScriptedDriver.run(run) { out -> Runs.buildRunRecord(out, run["definition"] as Map<*, *>, m["experimentId"], m["armId"]) }
            }
            "migrate" -> mapOf("records" to Runs.migrateLegacyRuns(m["rows"]))
            "exportCsv" -> mapOf("csv" to Runs.exportRunsCsv(m["records"] as List<*>))
            "percentile" -> mapOf("value" to Runs.percentile(m["values"] as List<*>, (m["q"] as Number).toDouble()))
            else -> mapOf("harnessError" to "unknown summary op '${m["op"]}'")
        }
    }
}
