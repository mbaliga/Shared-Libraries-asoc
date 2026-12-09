package com.asystemofcells.loop.canon

import com.asystemofcells.loop.json.MiniJson
import java.text.Normalizer

/**
 * fb-loop-canon-1 (registries/canonicalization.v1.json): the canonical JSON profile both digests are
 * built on. A port of web/loop-engine/digest.js (`canonicalize`, `canonicalizationIssues`,
 * `parseCanonicalJson`, `canonicalizeJson`); the shared vectors in conformance/loops/canonicalize pin both.
 *
 * The profile:
 *  - numbers: integers within ±(2^53-1) only. A fractional, non-finite or out-of-range number is a
 *    LOOP-PKG-003 [CanonicalizationError] with its JSON Pointer. Decimals travel as strings ("0.75").
 *    Doubles are never formatted: an integral value is written as a Long, so the JVM never meets the
 *    ECMA-262 number-formatting problem the registry's numberPolicy deletes.
 *  - strings and object keys are NFC-normalized; members are sorted on the NFC key by UTF-16 code unit
 *    (Kotlin's String.compareTo); two keys equal after NFC are an error.
 *  - a lone surrogate in a string or key is an error (I-JSON); escaping is JSON.stringify's
 *    (RFC 8785 §3.2.2): \" \\ \b \f \n \r \t, other C0 controls as \u00xx, nothing else.
 *  - arrays keep source order; no insignificant whitespace; no trailing newline.
 *  - every key is kept (x, y, presentation, ... are removed only by the semantic digest, see [Digest]).
 *
 * Value semantics match JavaScript's: the value-level entry point [canonicalize] sees a parsed number by its
 * IEEE-754 value (as JSON.parse would give it), so `1.0` read into a value is the integer 1. Text that must
 * be held to the literal rule (`1.0`, `0.00` and `1e3` are errors) goes through [parseCanonicalJson].
 *
 * Accepted value types: null, Boolean, String, Number (Int, Long, Short, Byte, Double, Float, BigInteger,
 * BigDecimal, [MiniJson.JsonNumber]), Map<String, *> and List / Array. Anything else is an error.
 *
 * Error order follows digest.js, which walks a JavaScript object's keys in Object.keys order (integer-like
 * keys first, ascending, then insertion order) for key checks, then the values in sorted order. Map order
 * here is the map's iteration order (MiniJson keeps the order as written), with the same integer-key rule.
 *
 * Unicode version: java.text.Normalizer on JDK 17 implements Unicode 13; Node 20/22 ship a newer ICU. NFC is
 * stable for every character assigned in both, so the two only differ on characters assigned after
 * Unicode 13 that have decompositions; none appears in any loop vocabulary or vector.
 */
object Canonical {

    const val VERSION = "fb-loop-canon-1"

    /** 2^53-1, the registry's integer range. */
    const val MAX_SAFE_INTEGER: Long = 9_007_199_254_740_991L

    /** The canonical text of a JSON value. Throws [CanonicalizationError] (LOOP-PKG-003) on the first violation. */
    fun canonicalize(value: Any?): String {
        val sb = StringBuilder()
        walk(value, "", sb) { detail, path -> throw CanonicalizationError(detail, path) }
        return sb.toString()
    }

    /** Every fb-loop-canon-1 violation in a value (empty when it canonicalizes). */
    fun issues(value: Any?): List<CanonicalizationIssue> {
        val out = ArrayList<CanonicalizationIssue>()
        walk(value, "", StringBuilder()) { detail, path -> out.add(CanonicalizationIssue(path, detail)) }
        return out
    }

    /** The canonical UTF-8 bytes (the form the digests hash). */
    fun canonicalBytes(value: Any?): ByteArray = canonicalize(value).toByteArray(Charsets.UTF_8)

    /**
     * Reads JSON text under the profile's text-level rules: a number literal with '.', 'e' or 'E' (even
     * 1.0 or 0.00), an integer literal outside ±(2^53-1) and a duplicate member name are LOOP-PKG-003
     * errors with their JSON Pointer. Text that is not JSON throws [MiniJson.JsonSyntaxException].
     */
    fun parseCanonicalJson(text: String): Any? = MiniJson.parse(text, StrictHooks)

    /** [parseCanonicalJson], then [canonicalize]. */
    fun canonicalizeJson(text: String): String = canonicalize(parseCanonicalJson(text))

    private object StrictHooks : MiniJson.Hooks {
        override fun onMember(objectPath: String, name: String, seenBefore: Boolean) {
            if (seenBefore) throw CanonicalizationError("duplicate member name '$name'", objectPath + MiniJson.pointerSegment(name))
        }

        override fun onNumber(path: String, number: MiniJson.JsonNumber) {
            if (number.hasFractionOrExponent) {
                throw CanonicalizationError(
                    "number literal ${number.literal} has a fraction or exponent (write decimals as a string such as \"0.05\")",
                    path,
                )
            }
            if (Math.abs(number.toDouble()) > MAX_SAFE_INTEGER.toDouble()) {
                throw CanonicalizationError("integer ${number.literal} is outside ±(2^53-1)", path)
            }
        }
    }

    // ───────────────────────── the walk

    private fun walk(value: Any?, path: String, out: StringBuilder, fail: (String, String) -> Unit) {
        when (value) {
            null -> out.append("null")
            true -> out.append("true")
            false -> out.append("false")
            is String -> {
                if (hasLoneSurrogate(value)) {
                    fail("string contains a lone surrogate", path)
                    out.append("\"\"")
                } else {
                    MiniJson.quoteTo(out, nfc(value))
                }
            }
            is Number -> {
                val text = numberText(value)
                if (text == null) {
                    fail(numberIssue(value), path)
                    out.append('0')
                } else {
                    out.append(text)
                }
            }
            is Map<*, *> -> walkObject(value, path, out, fail)
            is List<*> -> walkArray(value, path, out, fail)
            is Array<*> -> walkArray(value.asList(), path, out, fail)
            else -> {
                fail("${value::class.java.simpleName} is not a JSON value", path)
                out.append("null")
            }
        }
    }

    private fun walkArray(list: List<*>, path: String, out: StringBuilder, fail: (String, String) -> Unit) {
        out.append('[')
        list.forEachIndexed { i, v ->
            if (i > 0) out.append(',')
            walk(v, path + MiniJson.pointerSegment(i.toString()), out, fail)
        }
        out.append(']')
    }

    private fun walkObject(map: Map<*, *>, path: String, out: StringBuilder, fail: (String, String) -> Unit) {
        val members = LinkedHashMap<String, Pair<String, Any?>>() // NFC key -> (raw key, value)
        for (rawKey in jsKeyOrder(map.keys)) {
            val k = rawKey as? String ?: run {
                fail("object key ${rawKey.toString()} is not a string", path)
                null
            } ?: continue
            if (hasLoneSurrogate(k)) {
                fail("object key contains a lone surrogate", path + MiniJson.pointerSegment(k))
                continue
            }
            val nk = nfc(k)
            val prior = members[nk]
            if (prior != null) {
                fail("object keys '${prior.first}' and '$k' are the same after NFC normalization", path + MiniJson.pointerSegment(nk))
                continue
            }
            members[nk] = k to map[rawKey]
        }
        val keys = members.keys.sorted() // String.compareTo: UTF-16 code-unit order (RFC 8785 §3.2.3)
        out.append('{')
        keys.forEachIndexed { i, nk ->
            if (i > 0) out.append(',')
            MiniJson.quoteTo(out, nk)
            out.append(':')
            walk(members.getValue(nk).second, path + MiniJson.pointerSegment(nk), out, fail)
        }
        out.append('}')
    }

    /** JavaScript's Object.keys order: array-index keys ascending, then the rest in iteration order. */
    private fun jsKeyOrder(keys: Collection<Any?>): List<Any?> {
        val index = ArrayList<Pair<Long, Any?>>()
        val rest = ArrayList<Any?>()
        for (k in keys) {
            val n = (k as? String)?.let(::arrayIndexOrNull)
            if (n != null) index.add(n to k) else rest.add(k)
        }
        if (index.isEmpty()) return rest
        index.sortBy { it.first }
        return index.map { it.second } + rest
    }

    private fun arrayIndexOrNull(k: String): Long? {
        if (k.isEmpty() || k.length > 10) return null
        if (k != "0" && (k[0] == '0' || !k.all { it in '0'..'9' })) return null
        if (k == "0") return 0
        val n = k.toLong()
        return if (n < 4_294_967_295L) n else null
    }

    // ───────────────────────── numbers

    /** The canonical text of a number, or null when the profile forbids it. */
    private fun numberText(n: Number): String? = when (n) {
        is Int, is Short, is Byte -> n.toLong().toString()
        is Long -> if (n in -MAX_SAFE_INTEGER..MAX_SAFE_INTEGER) n.toString() else null
        is java.math.BigInteger -> if (n.bitLength() <= 53 && n.abs() <= java.math.BigInteger.valueOf(MAX_SAFE_INTEGER)) n.toString() else null
        else -> doubleText(n.toDouble()) // Double, Float, BigDecimal, JsonNumber: by IEEE-754 value, as JS
    }

    private fun doubleText(d: Double): String? {
        if (d.isNaN() || d.isInfinite()) return null
        if (d != Math.floor(d)) return null
        if (Math.abs(d) > MAX_SAFE_INTEGER.toDouble()) return null
        return d.toLong().toString() // -0.0 -> 0
    }

    private fun numberIssue(n: Number): String {
        if (n is Long || n is java.math.BigInteger) return "integer $n is outside ±(2^53-1)"
        val d = n.toDouble()
        return when {
            d.isNaN() || d.isInfinite() -> "non-finite number $n"
            d != Math.floor(d) -> "fractional number $n (write decimals as a string such as \"0.05\")"
            else -> "integer $n is outside ±(2^53-1)"
        }
    }

    // ───────────────────────── strings

    private fun nfc(s: String): String =
        if (Normalizer.isNormalized(s, Normalizer.Form.NFC)) s else Normalizer.normalize(s, Normalizer.Form.NFC)

    internal fun hasLoneSurrogate(s: String): Boolean {
        var i = 0
        while (i < s.length) {
            val c = s[i]
            if (Character.isHighSurrogate(c)) {
                if (i + 1 >= s.length || !Character.isLowSurrogate(s[i + 1])) return true
                i += 2
                continue
            }
            if (Character.isLowSurrogate(c)) return true
            i++
        }
        return false
    }
}

/** A LOOP-PKG-003 path or canonicalization error (loop-validation-rules.v1), as digest.js's CanonicalizationError. */
class CanonicalizationError(val detail: String, val path: String) :
    IllegalArgumentException("LOOP-PKG-003: path or canonicalization error at '${path.ifEmpty { "/" }}': $detail") {
    val code: String get() = CODE

    companion object {
        const val CODE = "LOOP-PKG-003"
    }
}

data class CanonicalizationIssue(val path: String, val detail: String) {
    val code: String get() = CanonicalizationError.CODE
}
