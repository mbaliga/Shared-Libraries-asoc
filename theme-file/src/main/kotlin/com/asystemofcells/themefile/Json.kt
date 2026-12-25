package com.asystemofcells.themefile

internal class JsonProblem(message: String) : Exception(message)

/**
 * A small strict JSON reader, so this module needs no JSON library.
 *
 * Strict on purpose: `org.json` lets single quotes, bare words and comments through, and the
 * browser's `JSON.parse` does not, so a file could open in one app and be refused by the next.
 *
 * Objects come back as `Map<String, Any?>`, arrays as `List<Any?>`, numbers as `Double`. When a key
 * appears twice the last one wins, as in `JSON.parse`.
 */
internal class Json private constructor(private val text: String) {
    private var at = 0

    private fun document(): Any? {
        space()
        val value = value(0)
        space()
        if (at != text.length) fail("text after the end")
        return value
    }

    private fun value(depth: Int): Any? {
        // Each level is a call, so text that only nests would otherwise run the stack out.
        if (depth > MAX_DEPTH) fail("nested too deeply")
        return when (peek()) {
            '{' -> obj(depth)
            '[' -> array(depth)
            '"' -> string()
            't' -> word("true", true)
            'f' -> word("false", false)
            'n' -> word("null", null)
            else -> number()
        }
    }

    private fun obj(depth: Int): Map<String, Any?> {
        val out = LinkedHashMap<String, Any?>()
        at++
        space()
        if (take('}')) return out
        while (true) {
            space()
            if (peek() != '"') fail("a key should be in double quotes")
            val key = string()
            space()
            if (!take(':')) fail("expected :")
            space()
            out[key] = value(depth + 1)
            space()
            if (take('}')) return out
            if (!take(',')) fail("expected , or }")
        }
    }

    private fun array(depth: Int): List<Any?> {
        val out = ArrayList<Any?>()
        at++
        space()
        if (take(']')) return out
        while (true) {
            space()
            out += value(depth + 1)
            space()
            if (take(']')) return out
            if (!take(',')) fail("expected , or ]")
        }
    }

    private fun string(): String {
        at++
        val out = StringBuilder()
        while (true) {
            val c = next()
            when {
                c == '"' -> return out.toString()
                c == '\\' -> out.append(escape())
                c < ' ' -> fail("a control character in text")
                else -> out.append(c)
            }
        }
    }

    private fun escape(): Char = when (val c = next()) {
        '"', '\\', '/' -> c
        'b' -> '\b'
        'f' -> '\u000C'
        'n' -> '\n'
        'r' -> '\r'
        't' -> '\t'
        'u' -> {
            var code = 0
            repeat(4) {
                val digit = HEX_DIGITS.indexOf(next().lowercaseChar())
                if (digit < 0) fail("a bad \\u escape")
                code = code * 16 + digit
            }
            code.toChar()
        }
        else -> fail("a bad escape")
    }

    private fun number(): Double {
        val match = NUMBER.find(text, at)
        if (match == null || match.range.first != at) fail("not a value")
        at = match.range.last + 1
        return match.value.toDouble()
    }

    private fun word(word: String, value: Any?): Any? {
        if (!text.startsWith(word, at)) fail("not a value")
        at += word.length
        return value
    }

    private fun space() {
        while (at < text.length && text[at] in " \t\r\n") at++
    }

    private fun take(c: Char): Boolean = (peek() == c).also { if (it) at++ }

    private fun peek(): Char = if (at < text.length) text[at] else fail("it ends too early")

    private fun next(): Char = peek().also { at++ }

    private fun fail(why: String): Nothing = throw JsonProblem("$why, at character $at")

    companion object {
        private const val MAX_DEPTH = 100
        private const val HEX_DIGITS = "0123456789abcdef"
        private val NUMBER = Regex("-?(0|[1-9][0-9]*)(\\.[0-9]+)?([eE][+-]?[0-9]+)?")

        /** @throws JsonProblem when [text] is not one JSON value. */
        fun read(text: String): Any? = Json(text).document()
    }
}
