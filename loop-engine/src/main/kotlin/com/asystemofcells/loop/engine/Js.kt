package com.asystemofcells.loop.engine

import com.asystemofcells.loop.json.MiniJson
import java.math.BigDecimal

/**
 * The few JavaScript value semantics the reference engine (web/loop-engine) leans on, so the JVM port answers
 * every corpus vector the same way: `undefined` distinct from `null`, truthiness, strict equality, the relational
 * operators' coercions, `Number.prototype.toString` and `JSON.stringify`.
 *
 * Values are the MiniJson shapes: Map<String, Any?>, List<Any?>, String, Boolean, Number (JsonNumber, Double,
 * Long, Int), null; plus [Undefined] for a missing member.
 */
object Js {

    /** JavaScript `undefined`: a missing member or index. Never written to JSON. */
    object Undefined {
        override fun toString() = "undefined"
    }

    fun isNullish(v: Any?): Boolean = v == null || v === Undefined

    /** Own member [key] of a JSON object, or [Undefined]. */
    fun member(o: Any?, key: Any?): Any? = when {
        o is Map<*, *> && key is String -> if (o.containsKey(key)) o[key] else Undefined
        o is Map<*, *> && key is Number -> numberToString(key.toDouble()).let { if (o.containsKey(it)) o[it] else Undefined }
        o is List<*> && key is Number -> {
            val d = key.toDouble()
            val i = d.toInt()
            if (d == i.toDouble() && i >= 0 && i < o.size) o[i] else if (d == i.toDouble() && i >= 0) Undefined else Undefined
        }
        o is List<*> && key == "length" -> o.size.toDouble()
        o is String && key == "length" -> o.length.toDouble()
        o is String && key is Number -> {
            val d = key.toDouble()
            val i = d.toInt()
            if (d == i.toDouble() && i >= 0 && i < o.length) o[i].toString() else Undefined
        }
        else -> Undefined
    }

    fun truthy(v: Any?): Boolean = when (v) {
        null, Undefined -> false
        is Boolean -> v
        is String -> v.isNotEmpty()
        is Number -> v.toDouble().let { !it.isNaN() && it != 0.0 }
        else -> true
    }

    /** `a === b` (objects by identity, as JS). */
    fun strictEquals(a: Any?, b: Any?): Boolean = when {
        a == null || b == null -> a == null && b == null
        a === Undefined || b === Undefined -> a === b
        a is Number && b is Number -> a.toDouble() == b.toDouble()
        a is String && b is String -> a == b
        a is Boolean && b is Boolean -> a == b
        a is Number || b is Number || a is String || b is String || a is Boolean || b is Boolean -> false
        else -> a === b
    }

    /** ToPrimitive (hint number) for JSON values: arrays and objects become their string form. */
    private fun toPrimitive(v: Any?): Any? = when (v) {
        is Map<*, *> -> "[object Object]"
        is List<*> -> v.joinToString(",") { if (isNullish(it)) "" else toStringValue(it) }
        else -> v
    }

    fun toNumber(v: Any?): Double = when (val p = toPrimitive(v)) {
        null -> 0.0
        Undefined -> Double.NaN
        is Boolean -> if (p) 1.0 else 0.0
        is Number -> p.toDouble()
        is String -> stringToNumber(p)
        else -> Double.NaN
    }

    private fun stringToNumber(s: String): Double {
        val t = s.trim { it == ' ' || it == '\t' || it == '\n' || it == '\r' || it == '\u000B' || it == '\u000C' || it == ' ' || it == '﻿' || Character.isSpaceChar(it) }
        if (t.isEmpty()) return 0.0
        if (t == "Infinity" || t == "+Infinity") return Double.POSITIVE_INFINITY
        if (t == "-Infinity") return Double.NEGATIVE_INFINITY
        if (t.startsWith("0x") || t.startsWith("0X")) return t.substring(2).toLongOrNull(16)?.toDouble() ?: Double.NaN
        if (!Regex("^[+-]?(\\d+\\.?\\d*|\\.\\d+)([eE][+-]?\\d+)?$").matches(t)) return Double.NaN
        return t.toDouble()
    }

    /** `String(v)` for JSON values. */
    fun toStringValue(v: Any?): String = when (v) {
        null -> "null"
        Undefined -> "undefined"
        is String -> v
        is Boolean -> v.toString()
        is Number -> numberToString(v.toDouble())
        else -> toPrimitive(v) as String
    }

    /** The relational operators `<`, `<=`, `>`, `>=` with JavaScript's coercions (op is one of those four). */
    fun compare(op: String, a: Any?, b: Any?): Boolean {
        val pa = toPrimitive(a)
        val pb = toPrimitive(b)
        if (pa is String && pb is String) {
            val c = pa.compareTo(pb) // UTF-16 code unit order, as JS
            return when (op) { "<" -> c < 0; "<=" -> c <= 0; ">" -> c > 0; else -> c >= 0 }
        }
        val x = toNumber(pa)
        val y = toNumber(pb)
        if (x.isNaN() || y.isNaN()) return false
        return when (op) { "<" -> x < y; "<=" -> x <= y; ">" -> x > y; else -> x >= y }
    }

    /** `Number.prototype.toString()` (radix 10). */
    fun numberToString(d: Double): String {
        if (d.isNaN()) return "NaN"
        if (d == Double.POSITIVE_INFINITY) return "Infinity"
        if (d == Double.NEGATIVE_INFINITY) return "-Infinity"
        if (d == 0.0) return "0"
        if (d < 0) return "-" + numberToString(-d)
        val bd = BigDecimal(shortestRepr(d)).stripTrailingZeros()
        val digits = bd.unscaledValue().toString()
        val k = digits.length
        val n = k - bd.scale() // decimal point position: value = 0.digits * 10^n
        return when {
            n in k..21 -> digits + "0".repeat(n - k)
            n in 1..21 -> digits.substring(0, n) + "." + digits.substring(n)
            n in -5..0 -> "0." + "0".repeat(-n) + digits
            else -> {
                val e = n - 1
                val sign = if (e >= 0) "+" else "-"
                val m = if (k == 1) digits else digits[0] + "." + digits.substring(1)
                m + "e" + sign + Math.abs(e)
            }
        }
    }

    /** The shortest decimal that round-trips to [d] (JDK 17's Double.toString is not always the shortest). */
    private fun shortestRepr(d: Double): String {
        val s = d.toString()
        val bd = BigDecimal(s)
        // try fewer significant digits while the value still round-trips
        val prec = bd.precision()
        for (p in 1 until prec) {
            val r = bd.round(java.math.MathContext(p, java.math.RoundingMode.HALF_EVEN))
            if (r.toDouble() == d) return r.toPlainString()
        }
        return bd.toPlainString()
    }

    /** `JSON.stringify(v)` (no indentation); undefined members are skipped, an undefined array item is `null`. */
    fun stringify(v: Any?): String = StringBuilder().also { write(it, v, null, "") }.toString()

    /** `JSON.stringify(v, null, indent)`. */
    fun stringifyPretty(v: Any?, indent: Int = 2): String = StringBuilder().also { write(it, v, " ".repeat(indent), "") }.toString()

    /** JSON.stringify's string quoting (well-formed: a lone surrogate is written as a \\uXXXX escape). */
    fun quote(s: String): String {
        val sb = StringBuilder(s.length + 2)
        sb.append('"')
        var i = 0
        while (i < s.length) {
            val c = s[i]
            when {
                c == '"' -> sb.append("\\\"")
                c == '\\' -> sb.append("\\\\")
                c == '\b' -> sb.append("\\b")
                c == '\u000C' -> sb.append("\\f")
                c == '\n' -> sb.append("\\n")
                c == '\r' -> sb.append("\\r")
                c == '\t' -> sb.append("\\t")
                c < ' ' -> sb.append("\\u").append(c.code.toString(16).padStart(4, '0'))
                c.isHighSurrogate() && i + 1 < s.length && s[i + 1].isLowSurrogate() -> { sb.append(c).append(s[i + 1]); i++ }
                c.isSurrogate() -> sb.append("\\u").append(c.code.toString(16).padStart(4, '0'))
                else -> sb.append(c)
            }
            i++
        }
        return sb.append('"').toString()
    }

    private fun write(sb: StringBuilder, v: Any?, gap: String?, ind: String) {
        when (v) {
            null, Undefined -> sb.append("null")
            is Boolean -> sb.append(v)
            is String -> sb.append(quote(v))
            is Number -> v.toDouble().let { if (it.isNaN() || it.isInfinite()) sb.append("null") else sb.append(numberToString(it)) }
            is Map<*, *> -> {
                val entries = v.entries.filter { it.value !== Undefined }
                if (entries.isEmpty()) { sb.append("{}"); return }
                val inner = if (gap != null) ind + gap else ind
                sb.append('{')
                entries.forEachIndexed { k, (key, x) ->
                    if (k > 0) sb.append(',')
                    if (gap != null) sb.append('\n').append(inner)
                    sb.append(quote(key.toString())).append(':')
                    if (gap != null) sb.append(' ')
                    write(sb, x, gap, inner)
                }
                if (gap != null) sb.append('\n').append(ind)
                sb.append('}')
            }
            is List<*> -> {
                if (v.isEmpty()) { sb.append("[]"); return }
                val inner = if (gap != null) ind + gap else ind
                sb.append('[')
                v.forEachIndexed { k, x ->
                    if (k > 0) sb.append(',')
                    if (gap != null) sb.append('\n').append(inner)
                    write(sb, x, gap, inner)
                }
                if (gap != null) sb.append('\n').append(ind)
                sb.append(']')
            }
            else -> sb.append(quote(v.toString()))
        }
    }
}
