package com.asystemofcells.loop.engine

import com.asystemofcells.loop.json.MiniJson

/**
 * RunProgress v1: the live run-event stream as data, and its JSONL codec (WP-16). A port of web/loop-engine/progress.js
 * (the header there lists every event and field). Decoding follows Kotlin RunProgressCodec's rules: blank, malformed,
 * unknown-event and future-version lines decode to null; unknown fields are ignored; optional fields take the defaults.
 * decode(encode(e)) equals e for every well-formed event. Pure data.
 */
object Progress {

    const val PROGRESS_VERSION = 1
    const val ROOT_AGENT = "run"
    fun agentIdFor(stepIndex: Any?) = "step-${Js.toStringValue(stepIndex)}"

    val BPMN_NODE_KINDS = listOf("startEvent", "endEvent", "task", "userTask", "serviceTask", "scriptTask", "businessRuleTask", "manualTask", "sendTask", "receiveTask", "callActivity", "subProcess", "exclusiveGateway", "parallelGateway", "inclusiveGateway")
    val CATEGORY_BPMN_KIND = mapOf(
        "MODEL_INFERENCE" to "task", "HUMAN_DECISION" to "userTask", "TYPED_TOOL" to "serviceTask", "DETERMINISTIC_TRANSFORMATION" to "scriptTask",
        "VERIFIER" to "businessRuleTask", "WAIT_EVENT_GATE" to "receiveTask", "BOUNDED_SUBLOOP" to "callActivity", "EMBEDDED_SUBLOOP" to "subProcess",
    )
    val KOTLIN_EVENTS = listOf("run_started", "node_entered", "step_started", "step_delta", "step_completed", "step_failed", "gateway_decided", "edge_taken", "run_finished")
    val JS_EVENTS = listOf("step_retry", "verifier_result", "wait_started", "budget_snapshot")
    val EMIT_TO_PROGRESS = mapOf(
        "run:started" to "run_started", "node:entered" to "node_entered", "node:started" to "step_started", "step:delta" to "step_delta",
        "node:finished" to "step_completed", "node:failed" to "step_failed", "gateway" to "gateway_decided", "edge" to "edge_taken",
        "run:finished" to "run_finished", "done" to "run_finished", "node:retry" to "step_retry", "verifier" to "verifier_result", "wait" to "wait_started", "budget" to "budget_snapshot",
    )

    private class Bad(k: String) : RuntimeException(k)
    class ProgressError(message: String) : IllegalArgumentException(message)

    private const val MAX_SAFE = 9007199254740991.0
    fun isInt(x: Any?): Boolean = x is Number && x.toDouble().let { d -> d.isFinite() && d == Math.floor(d) && Math.abs(d) <= MAX_SAFE }
    private fun long(x: Any?): Long = (x as Number).toDouble().toLong()
    private fun g(o: Map<*, *>, k: String): Any? = o[k]

    private fun reqStr(o: Map<*, *>, k: String): String = g(o, k) as? String ?: throw Bad(k)
    private fun reqInt(o: Map<*, *>, k: String): Long { val v = g(o, k); if (!isInt(v)) throw Bad(k); return long(v) }
    private fun reqBool(o: Map<*, *>, k: String): Boolean = g(o, k) as? Boolean ?: throw Bad(k)
    private fun reqStrs(o: Map<*, *>, k: String): List<String> { val v = g(o, k); if (v !is List<*> || v.any { it !is String }) throw Bad(k); return v.map { it as String } }
    private fun optStr(o: Map<*, *>, k: String, d: String? = null): String? = if (g(o, k) == null) d else reqStr(o, k)
    private fun optInt(o: Map<*, *>, k: String, d: Long? = null): Long? = if (g(o, k) == null) d else reqInt(o, k)
    private fun optBool(o: Map<*, *>, k: String, d: Boolean?): Boolean? = if (g(o, k) == null) d else reqBool(o, k)

    private fun stepOf(s: Any?): Map<String, Any?> {
        if (s !is Map<*, *>) throw Bad("step")
        val out = s["output"]
        val output = if (out is String) out else Js.stringify(out ?: "")
        return linkedMapOf(
            "index" to reqInt(s, "index"), "nodeId" to reqStr(s, "nodeId"), "role" to reqStr(s, "role"), "model" to optStr(s, "model"), "output" to output,
            "tokensIn" to optInt(s, "tokensIn"), "tokensOut" to optInt(s, "tokensOut"), "durationMs" to (optInt(s, "durationMs", 0) ?: 0L), "estimated" to optBool(s, "estimated", false),
        )
    }

    private val BUILD: Map<String, (Map<*, *>) -> Map<String, Any?>> = mapOf(
        "run_started" to { o -> linkedMapOf("objective" to reqStr(o, "objective"), "nodeCount" to reqInt(o, "nodeCount"), "hardCap" to reqInt(o, "hardCap")) },
        "node_entered" to { o ->
            val kind = reqStr(o, "kind"); if (kind !in BPMN_NODE_KINDS) throw Bad("kind")
            linkedMapOf<String, Any?>("nodeId" to reqStr(o, "nodeId"), "kind" to kind, "viaEdgeId" to optStr(o, "viaEdgeId")).apply { if (o["category"] != null) put("category", reqStr(o, "category")) }
        },
        "step_started" to { o ->
            val si = reqInt(o, "stepIndex")
            linkedMapOf("stepIndex" to si, "nodeId" to reqStr(o, "nodeId"), "role" to reqStr(o, "role"), "model" to optStr(o, "model"), "agentId" to optStr(o, "agentId", agentIdFor(si)), "parentAgentId" to optStr(o, "parentAgentId", ROOT_AGENT))
        },
        "step_delta" to { o -> val si = reqInt(o, "stepIndex"); linkedMapOf("stepIndex" to si, "nodeId" to reqStr(o, "nodeId"), "text" to reqStr(o, "text"), "agentId" to optStr(o, "agentId", agentIdFor(si))) },
        "step_completed" to { o -> val st = stepOf(o["step"]); linkedMapOf("step" to st, "agentId" to optStr(o, "agentId", agentIdFor(st["index"]))) },
        "step_failed" to { o ->
            val si = reqInt(o, "stepIndex")
            linkedMapOf<String, Any?>("stepIndex" to si, "nodeId" to reqStr(o, "nodeId"), "message" to reqStr(o, "message"), "agentId" to optStr(o, "agentId", agentIdFor(si))).apply { if (o["state"] != null) put("state", reqStr(o, "state")) }
        },
        "gateway_decided" to { o -> linkedMapOf("nodeId" to reqStr(o, "nodeId"), "chosenEdgeId" to reqStr(o, "chosenEdgeId"), "chosenLabel" to optStr(o, "chosenLabel"), "alternativeEdgeIds" to reqStrs(o, "alternativeEdgeIds")) },
        "edge_taken" to { o -> linkedMapOf("edgeId" to reqStr(o, "edgeId"), "from" to reqStr(o, "from"), "to" to reqStr(o, "to")) },
        "run_finished" to { o ->
            linkedMapOf<String, Any?>("stoppedBecause" to reqStr(o, "stoppedBecause"), "reachedEnd" to reqBool(o, "reachedEnd"), "stepCount" to reqInt(o, "stepCount"), "elapsedMs" to reqInt(o, "elapsedMs")).apply {
                if (o["runState"] != null) put("runState", reqStr(o, "runState"))
                if (o["category"] != null) put("category", reqStr(o, "category"))
            }
        },
        "step_retry" to { o ->
            val si = reqInt(o, "stepIndex")
            linkedMapOf("stepIndex" to si, "nodeId" to reqStr(o, "nodeId"), "attempt" to reqInt(o, "attempt"), "delayMs" to (optInt(o, "delayMs", 0) ?: 0L), "message" to (optStr(o, "message", "") ?: ""), "agentId" to optStr(o, "agentId", agentIdFor(si)))
        },
        "verifier_result" to { o -> linkedMapOf("nodeId" to reqStr(o, "nodeId"), "passed" to reqBool(o, "passed")) },
        "wait_started" to { o -> linkedMapOf("nodeId" to reqStr(o, "nodeId")) },
        "budget_snapshot" to { o ->
            linkedMapOf("steps" to reqInt(o, "steps"), "tokens" to reqInt(o, "tokens"), "costMinor" to reqInt(o, "costMinor"), "currency" to optStr(o, "currency"),
                "costKnown" to optBool(o, "costKnown", true), "toolCalls" to (optInt(o, "toolCalls", 0) ?: 0L), "rounds" to (optInt(o, "rounds", 1) ?: 1L), "elapsedMs" to (optInt(o, "elapsedMs", 0) ?: 0L))
        },
    )

    /** A well-formed event from its parts; throws [ProgressError] naming the bad field. */
    fun event(e: String, t: Any?, fields: Map<*, *>): Map<String, Any?> {
        val build = BUILD[e] ?: throw ProgressError("unknown RunProgress event '$e'")
        if (!isInt(t)) throw ProgressError("t must be an integer epoch-millisecond time")
        return try { linkedMapOf<String, Any?>("v" to PROGRESS_VERSION.toLong(), "t" to long(t), "e" to e) + build(fields) } catch (x: Bad) { throw ProgressError("$e: bad or missing field '${x.message}'") }
    }

    /** One event -> one JSON line; null optional fields are left out. */
    fun encode(ev: Map<*, *>): String {
        val norm = event(ev["e"] as? String ?: throw ProgressError("unknown RunProgress event"), ev["t"], ev)
        fun drop(o: Map<*, *>): Map<String, Any?> = LinkedHashMap<String, Any?>().apply { for ((k, v) in o) if (v != null && v !== Js.Undefined) put(k as String, if (v is Map<*, *>) drop(v) else v) }
        return Js.stringify(drop(norm))
    }

    /** One line -> the event, or null (never throws). */
    fun decode(line: Any?): Map<String, Any?>? {
        if (line !is String || line.trim(Bpmn::jsSpace).isEmpty()) return null
        val o = try { MiniJson.parse(line) } catch (_: Exception) { return null }
        if (o !is Map<*, *>) return null
        if (o["v"] != null && !(isInt(o["v"]) && (o["v"] as Number).toDouble() <= PROGRESS_VERSION)) return null
        val e = o["e"]
        if (!isInt(o["t"]) || e !is String || !BUILD.containsKey(e)) return null
        return try { linkedMapOf<String, Any?>("v" to PROGRESS_VERSION.toLong(), "t" to long(o["t"]), "e" to e) + BUILD[e]!!(o) } catch (_: Bad) { null }
    }

    private fun jsRound(d: Double): Long = Math.floor(d + 0.5).toLong()
    private fun num(x: Any?): Double? = (x as? Number)?.toDouble()

    /** A stateful mapper from engine events to RunProgress v1 events (progress.js createProgressMapper). */
    class Mapper(private val now: () -> Long = System::currentTimeMillis, private val mode: String = "driver") {
        var finished = false
            private set
        private var started: Long? = null
        private var lastStepIndex: Any? = -1L
        private val lastStepOf = LinkedHashMap<Any?, Any?>()

        private fun out(e: String, t: Long, f: Map<String, Any?>): List<Map<String, Any?>> = try { listOf(event(e, t, f)) } catch (_: ProgressError) { emptyList() }
        private fun s(v: Any?) = Js.toStringValue(v)
        private fun stepIdx(d: Map<*, *>): Any? = d["stepIndex"] ?: lastStepOf[d["nodeId"]] ?: lastStepIndex

        fun push(type: String, d: Map<*, *> = emptyMap<String, Any?>()): List<Map<String, Any?>> {
            if (finished) return emptyList()
            val e = EMIT_TO_PROGRESS[type] ?: return emptyList()
            val t = if (isInt(d["atMs"])) long(d["atMs"]) else now()
            return when (type) {
                "run:started" -> { started = t; out(e, t, linkedMapOf("objective" to s(d["objective"] ?: ""), "nodeCount" to (d["nodeCount"] ?: 0L), "hardCap" to (d["hardCap"] ?: 0L))) }
                "node:entered" -> {
                    val kind = if (Js.truthy(d["start"])) "startEvent" else if (Js.truthy(d["terminal"])) "endEvent" else CATEGORY_BPMN_KIND[d["category"]] ?: "task"
                    out(e, t, linkedMapOf("nodeId" to d["nodeId"], "kind" to kind, "viaEdgeId" to d["viaEdgeId"], "category" to d["category"]))
                }
                "node:started" -> {
                    lastStepIndex = d["stepIndex"]; lastStepOf[d["nodeId"]] = d["stepIndex"]
                    out(e, t, linkedMapOf("stepIndex" to d["stepIndex"], "nodeId" to d["nodeId"], "role" to s(d["role"] ?: d["nodeId"]), "model" to d["model"]))
                }
                "step:delta" -> out(e, t, linkedMapOf("stepIndex" to stepIdx(d), "nodeId" to d["nodeId"], "text" to d["text"]))
                "node:finished" -> {
                    val st = d["step"] as? Map<*, *> ?: emptyMap<String, Any?>()
                    out(e, t, linkedMapOf("step" to linkedMapOf("index" to st["index"], "nodeId" to st["nodeId"], "role" to s(st["role"] ?: st["nodeId"]), "model" to st["model"], "output" to st["output"],
                        "tokensIn" to st["tokensIn"], "tokensOut" to st["tokensOut"], "durationMs" to jsRound(num(st["durationMs"]) ?: 0.0), "estimated" to Js.truthy(st["estimated"]))))
                }
                "node:failed" -> out(e, t, linkedMapOf("stepIndex" to stepIdx(d), "nodeId" to d["nodeId"], "message" to s(d["message"] ?: ""), "state" to d["state"]))
                "gateway" -> out(e, t, linkedMapOf("nodeId" to d["nodeId"], "chosenEdgeId" to d["edgeId"], "chosenLabel" to d["label"], "alternativeEdgeIds" to (d["alternatives"] ?: emptyList<Any?>())))
                "edge" -> out(e, t, linkedMapOf("edgeId" to d["edgeId"], "from" to d["fromNodeId"], "to" to d["toNodeId"]))
                "node:retry" -> out(e, t, linkedMapOf("stepIndex" to stepIdx(d), "nodeId" to d["nodeId"], "attempt" to d["attempt"], "delayMs" to jsRound(num(d["delayMs"]) ?: 0.0), "message" to s(d["message"] ?: "")))
                "verifier" -> out(e, t, linkedMapOf("nodeId" to d["nodeId"], "passed" to Js.truthy(d["passed"])))
                "wait" -> out(e, t, linkedMapOf("nodeId" to (d["nodeId"] ?: "")))
                "budget" -> out(e, t, linkedMapOf("steps" to (d["steps"] ?: 0L), "tokens" to (d["tokens"] ?: 0L), "costMinor" to (d["costMinor"] ?: 0L), "currency" to (d["limits"] as? Map<*, *>)?.get("currency"),
                    "costKnown" to (d["costKnown"] != false), "toolCalls" to (d["toolCalls"] ?: 0L), "rounds" to (d["rounds"] ?: 1L), "elapsedMs" to jsRound(num(d["elapsedMs"]) ?: 0.0)))
                "run:finished" -> {
                    if (mode == "driver") emptyList() else {
                        finished = true
                        out(e, t, linkedMapOf("stoppedBecause" to s(d["stoppedBecause"] ?: ""), "reachedEnd" to Js.truthy(d["reachedEnd"]), "stepCount" to (d["stepCount"] ?: 0L), "elapsedMs" to jsRound(num(d["elapsedMs"]) ?: 0.0)))
                    }
                }
                "done" -> {
                    if (mode != "driver") emptyList() else {
                        finished = true
                        val tr = d["terminalReason"] as? Map<*, *>
                        out(e, t, linkedMapOf(
                            "stoppedBecause" to s(d["stoppedBecause"] ?: tr?.get("detail") ?: d["runState"] ?: ""), "reachedEnd" to Js.truthy(d["reachedEnd"]), "stepCount" to (d["stepCount"] ?: 0L),
                            "elapsedMs" to jsRound(num(d["elapsedMs"]) ?: (if (started != null) (t - started!!).toDouble() else 0.0)), "runState" to d["runState"], "category" to tr?.get("category"),
                        ))
                    }
                }
                else -> emptyList()
            }
        }
    }

    /** RunProgress v1 events of a finished run, from its ledger entries (entry atMs is the time). */
    fun fromLedger(ledger: List<Map<*, *>>, mode: String = "driver"): List<Map<String, Any?>> {
        val m = Mapper({ 0L }, mode)
        return ledger.flatMap { x -> m.push(x["type"] as String, x) }
    }

    /** runs.js stableJson: JSON with object keys sorted (UTF-16 order), undefined members left out. */
    fun stableJson(v: Any?): String = when (v) {
        is Map<*, *> -> v.entries.filter { it.value !== Js.Undefined }.sortedWith { a, b -> (a.key as String).compareTo(b.key as String) }
            .joinToString(",", "{", "}") { Js.quote(it.key as String) + ":" + stableJson(it.value) }
        is List<*> -> v.joinToString(",", "[", "]") { stableJson(it) }
        else -> Js.stringify(v)
    }
}
