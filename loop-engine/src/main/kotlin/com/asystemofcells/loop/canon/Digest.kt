package com.asystemofcells.loop.canon

import java.security.MessageDigest

/**
 * The semantic digest (registries/semantic-digest.v1.json, fb-semantic-digest-1) and the SHA-256 helpers.
 * A port of web/loop-engine/digest.js `stripExcluded`, `semanticDigest` and `sha256Hex`.
 *
 * semanticDigest(definition) = "sha256:" + hex(SHA-256(UTF-8(canonicalize(stripExcluded(definition))))).
 * Exclusion runs first (registry steps 2-3), so a fractional `x` inside `presentation` never reaches the
 * number policy, while one anywhere else is a LOOP-PKG-003 error.
 *
 * packageContentDigest (floop-container-format.v1) is the WP-17 port of digest.js `packageContentDigest`,
 * `normalizePackagePath` and `classifyPackagePath`.
 */
object Digest {

    const val SEMANTIC_DIGEST_VERSION = "fb-semantic-digest-1"

    /**
     * exclusionListV1 of semantic-digest.v1.json, copied. DigestTest checks it against the registry copies
     * in this repository, so a registry change cannot pass unnoticed.
     */
    val EXCLUDED_KEYS: List<String> = listOf("presentation", "layout", "x", "y", "notes")
    private val EXCLUDED: Set<String> = EXCLUDED_KEYS.toSet()

    data class SemanticDigest(
        /** "sha256:<64 lowercase hex>" */
        val digest: String,
        val version: String = SEMANTIC_DIGEST_VERSION,
        val canonicalizationVersion: String = Canonical.VERSION,
    )

    /** Throws [CanonicalizationError] (LOOP-PKG-003) when the definition, minus the excluded keys, breaks the profile. */
    fun semanticDigest(definition: Any?): SemanticDigest {
        val text = Canonical.canonicalize(stripExcluded(definition))
        return SemanticDigest("sha256:" + sha256Hex(text))
    }

    /** A copy without the exclusionListV1 keys (exact name, at any depth, with their whole subtree). */
    fun stripExcluded(value: Any?): Any? = when (value) {
        is Map<*, *> -> {
            val out = LinkedHashMap<Any?, Any?>()
            for ((k, v) in value) if (k !in EXCLUDED) out[k] = stripExcluded(v)
            out
        }
        is List<*> -> value.map(::stripExcluded)
        is Array<*> -> value.map(::stripExcluded)
        else -> value
    }

    /** Lowercase hex SHA-256 of the UTF-8 bytes of [text]. */
    fun sha256Hex(text: String): String = sha256Hex(text.toByteArray(Charsets.UTF_8))

    /** Lowercase hex SHA-256 of [bytes]. */
    fun sha256Hex(bytes: ByteArray): String {
        val d = MessageDigest.getInstance("SHA-256").digest(bytes)
        val sb = StringBuilder(64)
        for (b in d) {
            val v = b.toInt() and 0xFF
            sb.append(HEX[v shr 4]).append(HEX[v and 0xF])
        }
        return sb.toString()
    }

    private const val HEX = "0123456789abcdef"

    /** UTF-8 bytes as the WHATWG TextEncoder writes them: a lone surrogate becomes U+FFFD (not '?', as the JDK writes). */
    fun utf8(s: String): ByteArray {
        if (!Canonical.hasLoneSurrogate(s)) return s.toByteArray(Charsets.UTF_8)
        val sb = StringBuilder(s.length)
        var i = 0
        while (i < s.length) {
            val c = s[i]
            if (Character.isHighSurrogate(c) && i + 1 < s.length && Character.isLowSurrogate(s[i + 1])) { sb.append(c).append(s[i + 1]); i += 2; continue }
            sb.append(if (Character.isSurrogate(c)) '\uFFFD' else c)
            i++
        }
        return sb.toString().toByteArray(Charsets.UTF_8)
    }

    private val DRIVE = Regex("^[A-Za-z]:")
    private val CONTROL = Regex("[\\u0000-\\u001f\\u007f]")

    /** floop-container-format.v1 path rules; throws [CanonicalizationError] (LOOP-PKG-003) with the raw path. */
    fun normalizePackagePath(path: String): String {
        fun fail(d: String): Nothing = throw CanonicalizationError(d, path)
        if (Canonical.hasLoneSurrogate(path)) fail("path contains a lone surrogate")
        val p = java.text.Normalizer.normalize(path, java.text.Normalizer.Form.NFC)
        if (p.isEmpty()) fail("empty path")
        if (p.contains('\\')) fail("path uses '\\'; the separator is '/' only")
        if (p.startsWith("/")) fail("absolute path")
        if (DRIVE.containsMatchIn(p)) fail("drive prefix")
        if (CONTROL.containsMatchIn(p)) fail("control character in path")
        val parts = p.split('/')
        if (parts.any { it == "." || it == ".." }) fail("'.' or '..' segment")
        if (parts.any { it.isEmpty() }) fail("empty path segment")
        if (utf8(p).size > 255) fail("path longer than 255 bytes")
        return p
    }

    /** The inventory classification floop-container-format.v1 gives a path when the caller does not say. */
    fun classifyPackagePath(path: String): String = when {
        path == "definition.bpmn" -> "derivedFile"
        path.startsWith("signatures/") -> "signatureFile"
        else -> "semanticFile"
    }

    /** One package file: its path, its bytes and (optionally) the caller's classification. */
    class PackageFile(val path: String, val bytes: ByteArray, val classification: String? = null) {
        constructor(path: String, text: String, classification: String? = null) : this(path, utf8(text), classification)
    }

    data class PackageContentDigest(val algorithm: String, val digestHex: String, val byteLength: Int, val digest: String, val fileList: List<List<Any>>)

    /**
     * packageContentDigest per floop-container-format.v1: SHA-256 over the canonical list of
     * [normalizedPath, byteLength, sha256Hex(bytes)] for every semantic file (manifest.json, derived files and
     * signatures/ left out), sorted by path in UTF-16 order. Path-rule violations and case-insensitive collisions
     * throw LOOP-PKG-003.
     */
    fun packageContentDigest(files: List<PackageFile>): PackageContentDigest {
        val seen = HashMap<String, String>()
        val tuples = ArrayList<List<Any>>()
        for (f in files) {
            val path = normalizePackagePath(f.path)
            val folded = path.lowercase(java.util.Locale.ROOT)
            seen[folded]?.let { throw CanonicalizationError("duplicate normalized path (collides with '$it')", path) }
            seen[folded] = path
            if (path == "manifest.json") continue
            if ((f.classification ?: classifyPackagePath(path)) != "semanticFile") continue
            tuples.add(listOf(path, f.bytes.size.toLong(), sha256Hex(f.bytes)))
        }
        tuples.sortWith { a, b -> (a[0] as String).compareTo(b[0] as String) }
        val canonical = Canonical.canonicalize(tuples)
        val hex = sha256Hex(canonical)
        return PackageContentDigest("SHA-256", hex, utf8(canonical).size, "sha256:$hex", tuples)
    }
}
