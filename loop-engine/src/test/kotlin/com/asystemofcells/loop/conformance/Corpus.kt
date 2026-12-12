package com.asystemofcells.loop.conformance

import com.asystemofcells.loop.json.MiniJson
import java.io.File

/**
 * The shared loop conformance corpus (conformance/loops/, format fixed by WP-01: README.md and
 * vector.schema.json there). This is the JVM side of the corpus runner: it loads every vector, resolves
 * the `jvm` status, expands the input helpers and matches observations with the README's rules.
 */
object Corpus {

    /** The 18 kinds of vector.schema.json plus packageContentDigest (added by WP-02). Used when the schema file is absent. */
    private val FALLBACK_KINDS = listOf(
        "canonicalize", "semanticDigest", "validate", "packageScan", "condition", "gateway", "params", "budget",
        "scenario", "replay", "ledger", "loopConfig", "compat", "roundtrip", "progress", "editScript", "experiment",
        "summary", "packageContentDigest",
    )

    private val ID_PATTERN = Regex("^[A-Za-z][A-Za-z0-9]*/[A-Za-z0-9][A-Za-z0-9._-]*$")
    private val STATUS_PATTERN = Regex("^(pass|xfail:.+)$")

    val dir: File by lazy {
        val p = System.getProperty("loop.conformance.dir")
            ?: error("system property loop.conformance.dir is not set (run through Gradle: ./gradlew :loop-engine:test)")
        File(p)
    }

    /** conformance/loops/VERSION, or null before WP-01 adds it. */
    val version: String? by lazy { File(dir, "VERSION").takeIf { it.isFile }?.readText()?.trim() }

    /** Kinds the corpus knows: vector.schema.json `$defs.kind.enum` when present, else [FALLBACK_KINDS]. */
    val knownKinds: Set<String> by lazy {
        val schema = File(dir, "vector.schema.json")
        if (!schema.isFile) return@lazy FALLBACK_KINDS.toSet()
        val root = MiniJson.parse(schema.readText()) as Map<*, *>
        val defs = root["\$defs"] as? Map<*, *>
        val kind = defs?.get("kind") as? Map<*, *>
        val enum = kind?.get("enum") as? List<*> ?: error("vector.schema.json has no \$defs.kind.enum")
        enum.map { it as String }.toSet()
    }

    class Vector(
        val file: String,
        val id: String,
        val kind: String,
        val input: Any?,
        val expected: Any?,
        /** The resolved jvm status: "pass" or "xfail:<owner>". */
        val jvmStatus: String,
        /** Problems with the vector itself (shape, id, kind/directory mismatch): each one fails it. */
        val defects: List<String>,
    ) {
        override fun toString() = id
    }

    /** Every vector in the corpus, in file order. Files that do not parse become one defective vector each. */
    fun load(): List<Vector> {
        if (!dir.isDirectory) return emptyList()
        val out = ArrayList<Vector>()
        val kindDirs = dir.listFiles { f -> f.isDirectory }!!.sortedBy { it.name }
        for (kd in kindDirs) {
            val files = kd.walkTopDown().filter { it.isFile && it.name.endsWith(".json") }.sortedBy { it.path }.toList()
            for (f in files) {
                val rel = f.relativeTo(dir).invariantSeparatorsPath
                val parsed = try {
                    MiniJson.parse(f.readText(Charsets.UTF_8))
                } catch (e: Exception) {
                    out.add(Vector(rel, rel, kd.name, null, null, "pass", listOf("$rel does not parse: ${e.message}")))
                    continue
                }
                val items = if (parsed is List<*>) parsed else listOf(parsed)
                if (items.isEmpty()) out.add(Vector(rel, rel, kd.name, null, null, "pass", listOf("$rel holds an empty array")))
                items.forEachIndexed { i, item -> out.add(vectorOf(rel, i, kd.name, item)) }
            }
        }
        val seen = HashMap<String, String>()
        return out.map { v ->
            val prior = seen.put(v.id, v.file)
            if (prior != null) Vector(v.file, v.id + " (again in " + v.file + ")", v.kind, v.input, v.expected, v.jvmStatus, v.defects + "duplicate id '${v.id}' (also in $prior)")
            else v
        }
    }

    private val ALLOWED_FIELDS = setOf("id", "kind", "input", "expected", "status", "notes", "source", "findings")

    private fun vectorOf(file: String, index: Int, dirKind: String, item: Any?): Vector {
        val defects = ArrayList<String>()
        @Suppress("UNCHECKED_CAST")
        val m = item as? Map<String, Any?> ?: return Vector(file, "$file#$index", dirKind, null, null, "pass", listOf("$file[$index] is not an object"))
        val id = m["id"] as? String ?: "$file#$index".also { defects.add("missing string id") }
        val kind = m["kind"] as? String ?: dirKind.also { defects.add("missing string kind") }
        for (k in listOf("input", "expected", "status")) if (!m.containsKey(k)) defects.add("missing '$k'")
        for (k in m.keys) if (k !in ALLOWED_FIELDS) defects.add("unknown field '$k'")
        if (!ID_PATTERN.matches(id)) defects.add("id '$id' is not '<kind>/<name>'")
        if (!id.startsWith("$kind/")) defects.add("id '$id' does not start with its kind '$kind/'")
        if (kind != dirKind) defects.add("kind '$kind' is not the directory name '$dirKind'")
        val jvm = resolveJvmStatus(kind, m["status"], defects)
        return Vector(file, id, kind, m["input"], m["expected"], jvm, defects)
    }

    /**
     * README "Status rules": a bare string is the js status; absent jvm means 'xfail:WP-10' for canonicalize
     * and semanticDigest and 'xfail:WP-17' for every other kind.
     */
    fun resolveJvmStatus(kind: String, status: Any?, defects: MutableList<String> = ArrayList()): String {
        val default = if (kind == "canonicalize" || kind == "semanticDigest") "xfail:WP-10" else "xfail:WP-17"
        return when (status) {
            is String -> {
                if (!STATUS_PATTERN.matches(status)) defects.add("status '$status' is not pass or xfail:<owner>")
                default
            }
            is Map<*, *> -> {
                if (status["js"] == null) defects.add("status has no js entry")
                for ((k, v) in status) {
                    if (k !in setOf("js", "jvm", "forge")) defects.add("status has unknown surface '$k'")
                    if (v !is String || !STATUS_PATTERN.matches(v)) defects.add("status.$k '$v' is not pass or xfail:<owner>")
                }
                (status["jvm"] as? String) ?: default
            }
            else -> {
                defects.add("status is neither a string nor an object")
                default
            }
        }
    }

    // ───────────────────────── input helpers ($repeat, $concat)

    fun expandInput(v: Any?): Any? = when (v) {
        is Map<*, *> -> {
            if (v.size == 1 && v.containsKey("\$repeat")) {
                val args = v["\$repeat"] as List<*>
                val text = expandInput(args[0]) as String
                text.repeat((args[1] as Number).toInt())
            } else if (v.size == 1 && v.containsKey("\$concat")) {
                (v["\$concat"] as List<*>).joinToString("") { expandInput(it) as String }
            } else {
                val out = LinkedHashMap<Any?, Any?>()
                for ((k, x) in v) out[k] = expandInput(x)
                out
            }
        }
        is List<*> -> v.map(::expandInput)
        else -> v
    }

    // ───────────────────────── matching (README "Matching rules")

    private val OPERATORS = setOf(
        "\$in", "\$notIn", "\$lt", "\$lte", "\$gt", "\$gte", "\$any", "\$absent", "\$contains", "\$notContains", "\$exact", "\$setEquals",
    )

    /** True when [actual] matches [expected]. */
    fun matches(expected: Any?, actual: Any?): Boolean = match(expected, actual, present = true)

    private fun match(expected: Any?, actual: Any?, present: Boolean): Boolean {
        if (expected is Map<*, *> && expected.size == 1 && expected.keys.first() in OPERATORS) {
            val op = expected.keys.first() as String
            val arg = expected[op]
            return when (op) {
                "\$any" -> present
                "\$absent" -> !present || actual == null
                "\$in" -> present && (arg as List<*>).any { match(it, actual, true) }
                "\$notIn" -> !present || (arg as List<*>).none { match(it, actual, true) }
                "\$lt", "\$lte", "\$gt", "\$gte" -> {
                    if (!present || actual !is Number) return false
                    val a = actual.toDouble()
                    val n = (arg as Number).toDouble()
                    when (op) { "\$lt" -> a < n; "\$lte" -> a <= n; "\$gt" -> a > n; else -> a >= n }
                }
                "\$contains", "\$notContains" -> {
                    val has = when {
                        !present -> null
                        actual is List<*> -> actual.any { match(arg, it, true) }
                        actual is String -> arg is String && actual.contains(arg)
                        else -> null
                    }
                    if (op == "\$contains") has == true else has == false
                }
                "\$exact" -> present && deepEquals(arg, actual)
                "\$setEquals" -> present && actual is List<*> && setEquals(arg as List<*>, actual)
                else -> false
            }
        }
        if (!present) return false
        return when (expected) {
            null -> actual == null
            is Map<*, *> -> actual is Map<*, *> && expected.all { (k, v) ->
                match(v, actual[k], actual.containsKey(k))
            }
            is List<*> -> actual is List<*> && actual.size == expected.size &&
                expected.indices.all { match(expected[it], actual[it], true) }
            else -> scalarEquals(expected, actual)
        }
    }

    private fun scalarEquals(a: Any?, b: Any?): Boolean = when {
        a is Boolean || b is Boolean -> a == b
        a is Number && b is Number -> a.toDouble() == b.toDouble()
        a is Number || b is Number -> false
        else -> a == b
    }

    fun deepEquals(a: Any?, b: Any?): Boolean = when {
        a is Map<*, *> && b is Map<*, *> -> a.size == b.size && a.all { (k, v) -> b.containsKey(k) && deepEquals(v, b[k]) }
        a is List<*> && b is List<*> -> a.size == b.size && a.indices.all { deepEquals(a[it], b[it]) }
        a is Map<*, *> || b is Map<*, *> || a is List<*> || b is List<*> -> false
        else -> scalarEquals(a, b)
    }

    /** One-to-one matching in any order (a small bipartite search; vectors are small). */
    private fun setEquals(expected: List<*>, actual: List<*>): Boolean {
        if (expected.size != actual.size) return false
        val used = BooleanArray(actual.size)
        fun assign(i: Int): Boolean {
            if (i == expected.size) return true
            for (j in actual.indices) {
                if (!used[j] && match(expected[i], actual[j], true)) {
                    used[j] = true
                    if (assign(i + 1)) return true
                    used[j] = false
                }
            }
            return false
        }
        return assign(0)
    }
}
