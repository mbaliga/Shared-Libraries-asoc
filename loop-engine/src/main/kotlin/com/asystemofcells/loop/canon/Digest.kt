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
 * packageContentDigest (floop-container-format.v1) is not here yet: it is ported with the package codec
 * (WP-17), and its vectors carry `"jvm": "xfail:WP-17"` until then.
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
}
