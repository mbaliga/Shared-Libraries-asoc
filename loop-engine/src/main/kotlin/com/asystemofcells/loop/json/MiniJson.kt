package com.asystemofcells.loop.json

/**
 * A small, dependency-free JSON reader and writer for the loop engine (loop-engine plan §2.2: the main
 * code carries no JSON library; org.json is Android-only and kotlinx-serialization has no canonical mode).
 *
 * Parsed values use plain Kotlin types:
 *   object -> [LinkedHashMap]<String, Any?> (member order as written), array -> [List]<Any?>,
 *   string -> [String], true/false -> [Boolean], null -> null, number -> [JsonNumber] (the literal as written).
 *
 * Numbers keep their literal so a caller can apply a text-level number policy (fb-loop-canon-1 rejects
 * `1.0` although its value is the integer 1); [JsonNumber.toDouble] gives the same IEEE-754 value as
 * JavaScript's JSON.parse, which is what the value-level canonicalizer works on.
 *
 * Strings are decoded exactly: `\uXXXX` escapes may produce lone surrogates (a JSON text may contain them;
 * it is the canonicalizer's job to reject them). Raw control characters inside strings are a syntax error,
 * as in JSON.parse. A leading U+FEFF is skipped.
 */
object MiniJson {

    /** A JSON number literal, kept verbatim. */
    class JsonNumber(val literal: String) : Number() {
        /** True when the literal has a fraction or an exponent ('.', 'e' or 'E'). */
        val hasFractionOrExponent: Boolean get() = literal.any { it == '.' || it == 'e' || it == 'E' }
        override fun toDouble(): Double = literal.toDouble()
        override fun toFloat(): Float = toDouble().toFloat()
        override fun toLong(): Long = toDouble().toLong()
        override fun toInt(): Int = toDouble().toInt()
        override fun toShort(): Short = toInt().toShort()
        override fun toByte(): Byte = toInt().toByte()
        override fun equals(other: Any?): Boolean = other is JsonNumber && other.toDouble() == toDouble()
        override fun hashCode(): Int = toDouble().hashCode()
        override fun toString(): String = literal
    }

    class JsonSyntaxException(message: String, val offset: Int) : IllegalArgumentException("not JSON: $message at offset $offset")

    /**
     * Hooks for a stricter reader (the canonical-JSON text reader). [onMember] is called for each member
     * name before its value is read, with the JSON Pointer of the containing object; [onNumber] for each
     * number literal with its pointer. Either may throw.
     */
    interface Hooks {
        fun onMember(objectPath: String, name: String, seenBefore: Boolean) {}
        fun onNumber(path: String, number: JsonNumber) {}
    }

    private object NoHooks : Hooks

    /** Parses JSON text. Duplicate member names: the last one wins (as JSON.parse) unless [hooks] objects. */
    fun parse(text: String, hooks: Hooks = NoHooks): Any? = Parser(text, hooks).parseDocument()

    /** RFC 6901 JSON Pointer segment for an object key or array index. */
    fun pointerSegment(key: String): String = "/" + key.replace("~", "~0").replace("/", "~1")

    /**
     * Serializes a value (Map, List/Array, String, Boolean, Number, null) as compact JSON with
     * JSON.stringify's string escaping. Member order is the map's order. Intended for messages and test
     * output; use [com.asystemofcells.loop.canon.Canonical] for anything that is hashed.
     */
    fun write(value: Any?): String = StringBuilder().also { writeTo(it, value) }.toString()

    fun quote(s: String): String = StringBuilder(s.length + 2).also { quoteTo(it, s) }.toString()

    internal fun quoteTo(sb: StringBuilder, s: String) {
        sb.append('"')
        for (c in s) {
            when (c) {
                '"' -> sb.append("\\\"")
                '\\' -> sb.append("\\\\")
                '\b' -> sb.append("\\b")
                '\u000C' -> sb.append("\\f")
                '\n' -> sb.append("\\n")
                '\r' -> sb.append("\\r")
                '\t' -> sb.append("\\t")
                else -> if (c < ' ') {
                    sb.append("\\u00").append(HEX[c.code shr 4]).append(HEX[c.code and 0xF])
                } else {
                    sb.append(c)
                }
            }
        }
        sb.append('"')
    }

    private const val HEX = "0123456789abcdef"

    private fun writeTo(sb: StringBuilder, value: Any?) {
        when (value) {
            null -> sb.append("null")
            is Boolean -> sb.append(value)
            is String -> quoteTo(sb, value)
            is JsonNumber -> sb.append(value.literal)
            is Double -> if (value == Math.floor(value) && !value.isInfinite() && Math.abs(value) < 1e15) {
                sb.append(value.toLong())
            } else {
                sb.append(value)
            }
            is Float -> writeTo(sb, value.toDouble())
            is Number -> sb.append(value)
            is Map<*, *> -> {
                sb.append('{')
                var first = true
                for ((k, v) in value) {
                    if (!first) sb.append(',')
                    first = false
                    quoteTo(sb, k.toString())
                    sb.append(':')
                    writeTo(sb, v)
                }
                sb.append('}')
            }
            is Iterable<*> -> {
                sb.append('[')
                var first = true
                for (v in value) {
                    if (!first) sb.append(',')
                    first = false
                    writeTo(sb, v)
                }
                sb.append(']')
            }
            is Array<*> -> writeTo(sb, value.asList())
            else -> quoteTo(sb, value.toString())
        }
    }

    private class Parser(private val s: String, private val hooks: Hooks) {
        private var i = if (s.isNotEmpty() && s[0] == '﻿') 1 else 0

        fun parseDocument(): Any? {
            val v = value("")
            ws()
            if (i != s.length) bad("trailing characters")
            return v
        }

        private fun bad(what: String): Nothing = throw JsonSyntaxException(what, i)

        private fun ws() {
            while (i < s.length && (s[i] == ' ' || s[i] == '\t' || s[i] == '\n' || s[i] == '\r')) i++
        }

        private fun value(path: String): Any? {
            ws()
            if (i >= s.length) bad("unexpected end of input")
            return when (val c = s[i]) {
                '{' -> obj(path)
                '[' -> arr(path)
                '"' -> str()
                't' -> literal("true", true)
                'f' -> literal("false", false)
                'n' -> literal("null", null)
                else -> if (c == '-' || c in '0'..'9') num(path) else bad("unexpected character '$c'")
            }
        }

        private fun literal(word: String, v: Any?): Any? {
            if (!s.startsWith(word, i)) bad("unexpected character")
            i += word.length
            return v
        }

        private fun obj(path: String): Map<String, Any?> {
            i++ // {
            val out = LinkedHashMap<String, Any?>()
            ws()
            if (i < s.length && s[i] == '}') { i++; return out }
            while (true) {
                ws()
                if (i >= s.length || s[i] != '"') bad("expected a member name")
                val k = str()
                hooks.onMember(path, k, out.containsKey(k))
                ws()
                if (i >= s.length || s[i] != ':') bad("expected ':'")
                i++
                val v = value(path + pointerSegment(k))
                out[k] = v // a repeated name keeps its first position and takes the last value, as JSON.parse
                ws()
                if (i < s.length && s[i] == ',') { i++; continue }
                if (i < s.length && s[i] == '}') { i++; return out }
                bad("expected ',' or '}'")
            }
        }

        private fun arr(path: String): List<Any?> {
            i++ // [
            val out = ArrayList<Any?>()
            ws()
            if (i < s.length && s[i] == ']') { i++; return out }
            while (true) {
                out.add(value(path + pointerSegment(out.size.toString())))
                ws()
                if (i < s.length && s[i] == ',') { i++; continue }
                if (i < s.length && s[i] == ']') { i++; return out }
                bad("expected ',' or ']'")
            }
        }

        private fun num(path: String): JsonNumber {
            val start = i
            if (s[i] == '-') i++
            if (i >= s.length) bad("bad number")
            if (s[i] == '0') {
                i++
            } else if (s[i] in '1'..'9') {
                while (i < s.length && s[i] in '0'..'9') i++
            } else {
                bad("bad number")
            }
            if (i < s.length && s[i] == '.') {
                i++
                if (i >= s.length || s[i] !in '0'..'9') bad("bad number")
                while (i < s.length && s[i] in '0'..'9') i++
            }
            if (i < s.length && (s[i] == 'e' || s[i] == 'E')) {
                i++
                if (i < s.length && (s[i] == '+' || s[i] == '-')) i++
                if (i >= s.length || s[i] !in '0'..'9') bad("bad number")
                while (i < s.length && s[i] in '0'..'9') i++
            }
            val n = JsonNumber(s.substring(start, i))
            hooks.onNumber(path, n)
            return n
        }

        private fun str(): String {
            i++ // opening quote
            val sb = StringBuilder()
            while (true) {
                if (i >= s.length) bad("unterminated string")
                val c = s[i++]
                when {
                    c == '"' -> return sb.toString()
                    c == '\\' -> {
                        if (i >= s.length) bad("unterminated string")
                        when (val e = s[i++]) {
                            '"' -> sb.append('"')
                            '\\' -> sb.append('\\')
                            '/' -> sb.append('/')
                            'b' -> sb.append('\b')
                            'f' -> sb.append('\u000C')
                            'n' -> sb.append('\n')
                            'r' -> sb.append('\r')
                            't' -> sb.append('\t')
                            'u' -> {
                                if (i + 4 > s.length) bad("bad \\u escape")
                                val hex = s.substring(i, i + 4)
                                if (!hex.all { it in '0'..'9' || it in 'a'..'f' || it in 'A'..'F' }) bad("bad \\u escape")
                                sb.append(hex.toInt(16).toChar())
                                i += 4
                            }
                            else -> bad("bad escape '\\$e'")
                        }
                    }
                    c < ' ' -> bad("control character in string")
                    else -> sb.append(c)
                }
            }
        }
    }
}
