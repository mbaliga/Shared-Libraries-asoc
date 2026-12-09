package com.asystemofcells.loop.engine

import com.asystemofcells.loop.json.MiniJson
import java.text.Normalizer

/**
 * The local content-safety scan every loop import and export runs (LOOP-PKG-001/002/003/005/006/008). Port of
 * web/loop-engine/package-scan.js over the same pattern registry: scan-patterns.js exported as
 * loop-contracts/scan-patterns.json (a JS test fails while that copy is stale). Pure and local.
 *
 * The registry's regular expressions are ECMAScript sources (no `u` flag); [jsRegex] compiles them to
 * java.util.regex with ECMAScript's meaning of `\s`, `\b` and `$`.
 */
object PackageScan {

    const val LEGACY_PACKAGE_FORMAT = "fonebrew-loop-package-document"

    data class Finding(val code: String, val severity: String, val path: String, val nonDismissible: Boolean, val cls: String, val message: String) {
        fun toJson(): Map<String, Any?> = linkedMapOf("code" to code, "severity" to severity, "path" to path, "nonDismissible" to nonDismissible, "class" to cls, "message" to message)
    }

    data class Result(val ok: Boolean, val findings: List<Finding>, val patternsVersion: String, val shape: String? = null)

    data class Limits(val maxDocumentBytes: Long, val maxPathBytes: Long, val maxDepth: Long) {
        fun with(m: Map<*, *>?): Limits = if (m == null) this else Limits(
            (m["maxDocumentBytes"] as? Number)?.toLong() ?: maxDocumentBytes,
            (m["maxPathBytes"] as? Number)?.toLong() ?: maxPathBytes,
            (m["maxDepth"] as? Number)?.toLong() ?: maxDepth,
        )
    }

    private val registry: Map<*, *> by lazy {
        val stream = PackageScan::class.java.getResourceAsStream("/loop-contracts/scan-patterns.json") ?: error("missing loop-contracts/scan-patterns.json")
        MiniJson.parse(stream.use { it.readBytes().toString(Charsets.UTF_8) }) as Map<*, *>
    }
    val SCAN_PATTERNS_VERSION: String by lazy { registry["version"] as String }
    val DEFAULT_LIMITS: Limits by lazy { Limits(0, 0, 0).with(registry["limits"] as Map<*, *>) }

    private class Pat(val id: String, val cls: String?, val re: Regex)

    private fun pat(m: Map<*, *>) = Pat(m["id"] as String, m["class"] as String?, jsRegex(m["source"] as String, m["flags"] as String? ?: ""))
    private val SECRET_RES by lazy { (registry["secretPatterns"] as List<*>).map { pat(it as Map<*, *>) } }
    private val PROMPT_RES by lazy { (registry["promptRiskPatterns"] as List<*>).map { pat(it as Map<*, *>) } }
    private val secretKey: Map<*, *> by lazy { registry["secretKeyName"] as Map<*, *> }
    private val SECRET_KEY_RE by lazy { jsRegex(secretKey["source"] as String, secretKey["flags"] as String? ?: "") }
    private val FORBIDDEN_EXTENSIONS by lazy { (registry["forbiddenExtensions"] as List<*>).map { it as String } }
    private val INVISIBLE_RANGES by lazy { (registry["invisibleRanges"] as List<*>).map { r -> (r as List<*>).let { Triple((it[0] as Number).toInt(), (it[1] as Number).toInt(), it[2] as String) } } }

    private const val JS_SPACE = "\\t\\n\\u000B\\f\\r \\u00A0\\u1680\\u2000-\\u200A\\u2028\\u2029\\u202F\\u205F\\u3000\\uFEFF"
    private const val JS_WORD = "A-Za-z0-9_"

    /** Compiles an ECMAScript regex source (flags '' or 'i', no `u`) with ECMAScript's `\s`, `\b` and `$`. */
    fun jsRegex(source: String, flags: String): Regex {
        val sb = StringBuilder()
        var inClass = false
        var i = 0
        while (i < source.length) {
            val c = source[i]
            if (c == '\\' && i + 1 < source.length) {
                val n = source[i + 1]
                when {
                    n == 's' -> sb.append(if (inClass) JS_SPACE else "[$JS_SPACE]")
                    n == 'S' && !inClass -> sb.append("[^$JS_SPACE]")
                    n == 'b' && !inClass -> sb.append("(?:(?<=[$JS_WORD])(?![$JS_WORD])|(?<![$JS_WORD])(?=[$JS_WORD]))")
                    else -> sb.append(c).append(n)
                }
                i += 2
                continue
            }
            if (inClass) { if (c == ']') inClass = false; sb.append(c) }
            else when (c) {
                '[' -> { inClass = true; sb.append(c); if (source.getOrNull(i + 1) == '^') { sb.append('^'); i++ }; if (source.getOrNull(i + 1) == ']') { sb.append("\\]"); i++ } }
                '$' -> sb.append("(?![\\s\\S])")
                else -> sb.append(c)
            }
            i++
        }
        return if ('i' in flags) Regex(sb.toString(), RegexOption.IGNORE_CASE) else Regex(sb.toString())
    }

    private fun ptrEscape(k: String) = k.replace("~", "~0").replace("/", "~1")
    private fun ptr(base: String, k: Any?) = "$base/${ptrEscape(Js.toStringValue(k))}"
    fun utf8Bytes(s: String): Long {
        var n = 0L
        var i = 0
        while (i < s.length) {
            val cp = s.codePointAt(i)
            n += if (cp < 0x80) 1 else if (cp < 0x800) 2 else if (cp < 0x10000) 3 else 4
            i += Character.charCount(cp)
        }
        return n
    }

    private val MESSAGES: Map<String, (String, String, String?) -> String> = mapOf(
        "LOOP-PKG-001" to { p, c, _ -> "String at '$p' matches a secret-like pattern ($c). Remove the secret; secrets are resolved by reference at runtime, never embedded." },
        "LOOP-PKG-002" to { _, c, d -> "File '$d' is a forbidden executable payload ($c). Packages are declarative-only." },
        "LOOP-PKG-003" to { p, c, d -> "Path or canonicalization error at '${d ?: p}': $c." },
        "LOOP-PKG-005" to { _, _, _ -> "Part of this file failed the safety scan, so none of it is imported: partial import is unsupported." },
        "LOOP-PKG-006" to { p, c, _ -> "Model- or human-visible string at '$p' contains disallowed invisible/control Unicode ($c) not individually declared and justified in the manifest." },
        "LOOP-PKG-008" to { p, c, _ -> "Heuristic prompt-risk scan flagged '$p': $c. Human review required; this is a heuristic flag, not proof of malice." },
    )

    private class Collector {
        private val seen = HashSet<String>()
        val list = ArrayList<Finding>()
        fun add(code: String, path: String, cls: String, detail: String? = null) {
            if (!seen.add("$code\u0000$path\u0000$cls")) return
            list.add(Finding(code, if (code == "LOOP-PKG-008") "WARNING" else "ERROR", path, code == "LOOP-PKG-006", cls, MESSAGES[code]!!(path, cls, detail)))
        }
        fun hasErrorUnder(prefix: String) = list.any { it.severity == "ERROR" && (it.path == prefix || it.path.startsWith("$prefix/")) }
        fun result(shape: String? = null): Result {
            val findings = list.sortedWith(compareBy<Finding> { it.path }.thenBy { it.code }.thenBy { it.cls })
            return Result(findings.none { it.severity == "ERROR" }, findings, SCAN_PATTERNS_VERSION, shape)
        }
    }

    /** The invisible-Unicode classes present in [s] (LOOP-PKG-006), sorted. */
    fun invisibleClasses(s: String): List<String> {
        val out = sortedSetOf<String>()
        var i = 0
        while (i < s.length) {
            val cp = s.codePointAt(i)
            i += Character.charCount(cp)
            if (cp < 0x061C) continue
            for ((from, to, cls) in INVISIBLE_RANGES) if (cp in from..to) { out.add(cls); break }
        }
        return out.toList()
    }

    private fun scanStringInto(col: Collector, s: Any?, path: String) {
        if (s !is String || s.isEmpty()) return
        for (cls in invisibleClasses(s)) col.add("LOOP-PKG-006", path, cls)
        for (p in SECRET_RES) if (p.re.containsMatchIn(s)) col.add("LOOP-PKG-001", path, p.id)
        for (p in PROMPT_RES) if (p.re.containsMatchIn(s)) col.add("LOOP-PKG-008", path, p.cls!!)
    }

    fun scanText(text: String, path: String = ""): Result = Collector().also { scanStringInto(it, text, path) }.result()

    private fun isLiteralSecretValue(v: Any?): Boolean =
        v is String && v.length >= (secretKey["minValueLength"] as Number).toInt() && (secretKey["placeholderChars"] as String).none { v.contains(it) }

    /** Object.keys order: integer-like keys ascending, then the rest in insertion order. */
    private fun jsKeys(m: Map<*, *>): List<String> {
        val keys = m.keys.map { it as String }
        val ints = keys.filter { k -> k.isNotEmpty() && k.all { it in '0'..'9' } && (k == "0" || k[0] != '0') && k.length <= 10 && k.toLong() < 4294967295L }.sortedBy { it.toLong() }
        return ints + keys.filter { it !in ints }
    }

    private fun walk(col: Collector, value: Any?, path: String, depth: Int, limits: Limits) {
        if (value is String) { scanStringInto(col, value, path); return }
        if (value !is Map<*, *> && value !is List<*>) return
        if (depth >= limits.maxDepth) { col.add("LOOP-PKG-003", path, "depth-limit"); return }
        if (value is List<*>) { value.forEachIndexed { i, v -> walk(col, v, ptr(path, i.toDouble()), depth + 1, limits) }; return }
        value as Map<*, *>
        for (k in jsKeys(value)) {
            val p = ptr(path, k); val v = value[k]
            for (cls in invisibleClasses(k)) col.add("LOOP-PKG-006", p, cls)
            if (SECRET_KEY_RE.containsMatchIn(k) && isLiteralSecretValue(v)) col.add("LOOP-PKG-001", p, secretKey["id"] as String)
            walk(col, v, p, depth + 1, limits)
        }
    }

    private val CONTROL = Regex("[\\u0000-\\u001F\\u007F]")
    private val DRIVE = Regex("^[A-Za-z]:")
    private val UNC = Regex("^[\\\\/]{2}")

    /** The pathRules violations of one package path, as class names. */
    fun pathIssues(path: Any?, maxPathBytes: Long = DEFAULT_LIMITS.maxPathBytes): List<String> {
        if (path !is String) return listOf("not-a-string")
        if (path.isEmpty()) return listOf("empty-path")
        val out = LinkedHashSet<String>()
        val nfc = Normalizer.normalize(path, Normalizer.Form.NFC)
        if (CONTROL.containsMatchIn(nfc)) out.add("control-character")
        if (nfc.contains('\\')) out.add("backslash-separator")
        if (DRIVE.containsMatchIn(nfc) || UNC.containsMatchIn(nfc)) out.add("drive-or-unc-prefix")
        if (nfc.startsWith("/") || nfc.startsWith("\\")) out.add("absolute-path")
        val segs = nfc.replace('\\', '/').split('/')
        if (".." in segs) out.add("path-traversal")
        if ("." in segs) out.add("dot-segment")
        if ((segs.size > 2 && segs.subList(1, segs.size - 1).contains("")) || (segs.size > 1 && segs.last() == "")) out.add("empty-segment")
        if (utf8Bytes(nfc) > maxPathBytes) out.add("path-too-long")
        return out.toList()
    }

    /** The forbidden extension [path] ends with, or null (LOOP-PKG-002). */
    fun forbiddenExtension(path: Any?): String? {
        if (path !is String) return null
        val low = Normalizer.normalize(path, Normalizer.Form.NFC).lowercase(java.util.Locale.ROOT)
        var best: String? = null
        for (ext in FORBIDDEN_EXTENSIONS) if (low.endsWith(ext) && (best == null || ext.length > best.length)) best = ext
        return best
    }

    private fun scanPathsInto(col: Collector, entries: List<Pair<Any?, String>>, limits: Limits) {
        val seen = HashMap<String, Any?>()
        for ((path, at) in entries) {
            for (cls in pathIssues(path, limits.maxPathBytes)) col.add("LOOP-PKG-003", at, cls, if (path is String) path else at)
            if (forbiddenExtension(path) != null) col.add("LOOP-PKG-002", at, "executable-payload", Js.toStringValue(path))
            if (path !is String) continue
            val norm = Normalizer.normalize(path, Normalizer.Form.NFC).lowercase(java.util.Locale.ROOT)
            if (seen.containsKey(norm)) col.add("LOOP-PKG-003", at, "duplicate-normalized-path", path) else seen[norm] = path
        }
    }

    private fun sizeOk(col: Collector, bytes: Long, limits: Limits): Boolean {
        if (bytes <= limits.maxDocumentBytes) return true
        col.add("LOOP-PKG-003", "", "size-limit", "document ($bytes bytes > ${limits.maxDocumentBytes})")
        return false
    }

    /** 'floop-json' | 'legacy-package' | 'bundle' | 'array' | 'definition'. */
    fun packageShape(doc: Any?): String {
        if (doc is List<*>) return "array"
        if (doc is Map<*, *>) {
            if (doc["packageFormat"] == LEGACY_PACKAGE_FORMAT) return "legacy-package"
            if (doc["manifest"] is Map<*, *> && (doc.containsKey("files") || !doc.containsKey("nodes"))) return "floop-json"
            if (doc["loops"] is List<*>) return "bundle"
        }
        return "definition"
    }

    /** Scan one LoopDefinition (any version, any shape): every string and member name, plus the size cap. */
    fun scanDefinition(def: Any?, limits: Limits = DEFAULT_LIMITS, basePath: String = ""): Result {
        val col = Collector()
        if (!sizeOk(col, utf8Bytes(Js.stringify(def)), limits)) return col.result()
        walk(col, def, basePath, 0, limits)
        return col.result()
    }

    /** Scan a whole import or export unit, all-or-nothing (LOOP-PKG-005). [input] is the file text or a parsed value. */
    fun scanPackage(input: Any?, limits: Limits = DEFAULT_LIMITS): Result {
        val col = Collector()
        val doc: Any?
        if (input is String) {
            if (!sizeOk(col, utf8Bytes(input), limits)) return col.result()
            doc = try { MiniJson.parse(input) } catch (_: MiniJson.JsonSyntaxException) { col.add("LOOP-PKG-003", "", "malformed-json", "document"); return col.result() }
        } else {
            if (!sizeOk(col, utf8Bytes(Js.stringify(input)), limits)) return col.result()
            doc = input
        }
        val shape = packageShape(doc)
        if (shape == "floop-json" || shape == "legacy-package") {
            doc as Map<*, *>
            val inv = ((doc["manifest"] as? Map<*, *>)?.get("packageInventory") as? List<*>).orEmpty()
            scanPathsInto(col, inv.mapIndexed { i, e -> (e as? Map<*, *>)?.get("path") to "/manifest/packageInventory/$i/path" }, limits)
            val files = doc["files"]
            if (files is Map<*, *>) scanPathsInto(col, jsKeys(files).map { it to ptr("/files", it) }, limits)
        }
        walk(col, doc, "", 0, limits)
        val roots = when (shape) {
            "array" -> (doc as List<*>).indices.map { "/$it" }
            "bundle" -> ((doc as Map<*, *>)["loops"] as List<*>).indices.map { "/loops/$it" }
            else -> emptyList()
        }
        if (roots.size > 1) {
            val bad = roots.count { col.hasErrorUnder(it) }
            if (bad > 0 && bad < roots.size) col.add("LOOP-PKG-005", "", "partial-import-refused")
        }
        return col.result(shape)
    }
}
