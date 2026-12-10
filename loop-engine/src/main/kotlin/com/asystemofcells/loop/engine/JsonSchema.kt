package com.asystemofcells.loop.engine

import com.asystemofcells.loop.json.MiniJson

/**
 * A small JSON Schema (draft 2020-12 subset) validator, enough for the loop-definition.v2 and loop-run schemas.
 * Port of web/loop-engine/jsonschema.js: $ref (local), type, enum, const, required, properties, additionalProperties,
 * items, minItems, maxItems, contains, minLength, minimum, pattern, oneOf, anyOf, allOf, not, if/then/else, format date-time.
 */
object JsonSchema {

    data class SchemaError(val path: String, val message: String, val keyword: String)

    /** The contract files packed under loop-contracts/ (see build.gradle.kts). */
    fun resource(name: String): Any? {
        val stream = JsonSchema::class.java.getResourceAsStream("/loop-contracts/$name") ?: error("missing contract resource loop-contracts/$name")
        return MiniJson.parse(stream.use { it.readBytes().toString(Charsets.UTF_8) })
    }

    val loopDefinitionSchema: Map<*, *> by lazy { resource("loop-definition.v2.schema.json") as Map<*, *> }
    val loopRunSchema: Map<*, *> by lazy { resource("loop-run.schema.json") as Map<*, *> }
    val loopCompatibilityReportSchema: Map<*, *> by lazy { resource("loop-compatibility-report.schema.json") as Map<*, *> }
    val loopRunSummarySchema: Map<*, *> by lazy { resource("loop-run-summary.schema.json") as Map<*, *> }
    val loopForkLineageSchema: Map<*, *> by lazy { resource("loop-fork-lineage.schema.json") as Map<*, *> }
    val loopInstallationSchema: Map<*, *> by lazy { resource("loop-installation.schema.json") as Map<*, *> }
    val experimentSchema: Map<*, *> by lazy { resource("loop-experiment.schema.json") as Map<*, *> }

    fun typeOf(v: Any?): String = when (v) {
        null, Js.Undefined -> "null"
        is List<*> -> "array"
        is Number -> v.toDouble().let { if (!it.isInfinite() && !it.isNaN() && it == Math.floor(it)) "integer" else "number" }
        is String -> "string"
        is Boolean -> "boolean"
        is Map<*, *> -> "object"
        else -> "object"
    }

    private fun isType(v: Any?, t: Any?): Boolean { val a = typeOf(v); return a == t || (t == "number" && a == "integer") }

    private fun deepEqual(a: Any?, b: Any?): Boolean = Js.stringify(a) == Js.stringify(b)

    private val DATE_TIME = Regex("^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(\\.\\d+)?(Z|[+-]\\d{2}:\\d{2})$")
    private val patternCache = java.util.concurrent.ConcurrentHashMap<String, Regex>()

    fun validate(schema: Any?, value: Any?, root: Any? = schema): List<SchemaError> {
        val errors = ArrayList<SchemaError>()
        walk(schema, value, "", errors, root)
        return errors
    }

    private fun resolve(ref: String, root: Any?): Any? {
        if (ref == "#") return root
        if (!ref.startsWith("#/")) throw IllegalArgumentException("unsupported \$ref $ref")
        var cur = root
        for (part in ref.substring(2).split('/')) {
            val key = java.net.URLDecoder.decode(part.replace("~1", "/").replace("~0", "~"), "UTF-8")
            cur = (cur as? Map<*, *>)?.get(key)
        }
        return cur ?: throw IllegalArgumentException("unresolved \$ref $ref")
    }

    private fun walk(schema: Any?, value: Any?, path: String, errors: MutableList<SchemaError>, root: Any?) {
        if (schema == true || schema == null) return
        if (schema == false) { errors.add(SchemaError(path, "schema is false", "false")); return }
        schema as Map<*, *>
        fun err(message: String, keyword: String) = errors.add(SchemaError(path.ifEmpty { "/" }, message, keyword))

        (schema["\$ref"] as? String)?.let { walk(resolve(it, root), value, path, errors, root) }

        if (schema.containsKey("type")) {
            val t = schema["type"]
            val ts = if (t is List<*>) t else listOf(t)
            if (ts.none { isType(value, it) }) { err("expected ${ts.joinToString("|")}, got ${typeOf(value)}", "type"); return }
        }
        (schema["enum"] as? List<*>)?.let { e -> if (e.none { deepEqual(it, value) }) err("must be one of ${e.joinToString(", ") { Js.toStringValue(it) }}", "enum") }
        if (schema.containsKey("const") && !deepEqual(schema["const"], value)) err("must equal ${Js.stringify(schema["const"])}", "const")

        if (value is String) {
            (schema["minLength"] as? Number)?.let { if (value.codePointCount(0, value.length) < it.toDouble()) err("shorter than $it", "minLength") }
            (schema["pattern"] as? String)?.let { p -> if (!patternCache.getOrPut(p) { Regex(p) }.containsMatchIn(value)) err("does not match $p", "pattern") }
            if (schema["format"] == "date-time" && !DATE_TIME.matches(value)) err("not an RFC 3339 date-time", "format")
        }
        if (value is Number) {
            (schema["minimum"] as? Number)?.let { if (value.toDouble() < it.toDouble()) err("below minimum $it", "minimum") }
        }
        if (value is List<*>) {
            (schema["minItems"] as? Number)?.let { if (value.size < it.toDouble()) err("fewer than $it items", "minItems") }
            (schema["maxItems"] as? Number)?.let { if (value.size > it.toDouble()) err("more than $it items", "maxItems") }
            schema["items"]?.let { items -> value.forEachIndexed { i, v -> walk(items, v, "$path/$i", errors, root) } }
            if (schema.containsKey("contains") && value.none { validate(schema["contains"], it, root).isEmpty() }) err("contains no item of the required shape", "contains")
        }
        if (value is Map<*, *>) {
            for (r in (schema["required"] as? List<*>).orEmpty()) if (!value.containsKey(r)) err("missing required property '$r'", "required")
            val props = schema["properties"] as? Map<*, *> ?: emptyMap<String, Any?>()
            val ap = schema["additionalProperties"]
            for ((k, v) in value) {
                if (props.containsKey(k)) walk(props[k], v, "$path/$k", errors, root)
                else if (ap == false) errors.add(SchemaError("$path/$k", "additional property not allowed", "additionalProperties"))
                else if (ap is Map<*, *>) walk(ap, v, "$path/$k", errors, root)
            }
        }
        (schema["allOf"] as? List<*>)?.forEach { walk(it, value, path, errors, root) }
        (schema["anyOf"] as? List<*>)?.let { a -> if (a.none { validate(it, value, root).isEmpty() }) err("does not match any allowed shape", "anyOf") }
        (schema["oneOf"] as? List<*>)?.let { a ->
            val n = a.count { validate(it, value, root).isEmpty() }
            if (n != 1) err(if (n == 0) "does not match any allowed shape" else "matches more than one shape", "oneOf")
        }
        schema["not"]?.let { if (validate(it, value, root).isEmpty()) err("matches a forbidden shape", "not") }
        schema["if"]?.let { cond ->
            if (validate(cond, value, root).isEmpty()) schema["then"]?.let { walk(it, value, path, errors, root) }
            else schema["else"]?.let { walk(it, value, path, errors, root) }
        }
    }
}
