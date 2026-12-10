package com.asystemofcells.loop.engine

/**
 * Gateway conditions, language fb-cond-1 (owner decision D1): the typed expression language plus Fonebrew's closed
 * set (ConditionSyntax / ConditionEvaluator) as sugar with identical meaning. Port of web/loop-engine/conditions.js;
 * the grammar, scope and sugar rules are documented there and pinned by conformance/loops/condition.
 */
object Conditions {

    const val CONDITION_LANGUAGE = "fb-cond-1"
    val CONDITION_LANGUAGES: List<String> = listOf(CONDITION_LANGUAGE)
    /** Output text beyond this many UTF-16 units is ignored (Kotlin ConditionEvaluator.INPUT_CAP). */
    const val INPUT_CAP = 65536
    /** Longest literal a closed-set condition may carry (ConditionSyntax.MAX_TEXT). */
    const val MAX_TEXT = 200
    const val MAX_LENGTH_N = INPUT_CAP
    /** Roots that resolve to the run, never to output fields (runtime-13). */
    val RESERVED_ROOTS: List<String> = listOf("output", "text", "params", "round", "usage")
    private val SUGAR_ROOTS = setOf("length", "contains", "equals", "startsWith", "is")
    private val CALL_SUGAR = Regex("^(contains|equals|startsWith)(-ci)?\\(")

    class CondError(msg: String, val at: Int) : IllegalArgumentException("$msg at $at")

    fun isSupportedLanguage(language: String?): Boolean = language == null || language in CONDITION_LANGUAGES

    // ───────────────────────── AST

    sealed class Node
    data class Lit(val v: Any?, val ty: String) : Node()
    data class Path(val path: List<Any>) : Node()
    data class Sugar(val op: String, val ci: Boolean = false, val text: String = "", val n: Int = 0) : Node()
    data class Not(val e: Node) : Node()
    data class And(val l: Node, val r: Node) : Node()
    data class Or(val l: Node, val r: Node) : Node()
    data class In(val l: Node, val items: List<Node>) : Node()
    data class Infix(val op: String, val l: Node, val r: Node) : Node() // contains | startsWith
    data class Cmp(val op: String, val l: Node, val r: Node) : Node()

    // ───────────────────────── Kotlin's text rules

    private fun trimStartK(s: String): String { var i = 0; while (i < s.length && s[i].isWhitespace()) i++; return s.substring(i) }
    private fun trimK(s: String): String { var j = s.length; while (j > 0 && s[j - 1].isWhitespace()) j--; return trimStartK(s.substring(0, j)) }
    private fun isBlankK(s: String) = trimK(s).isEmpty()
    private fun regionMatches(s: String, off: Int, t: String, ci: Boolean): Boolean {
        if (off < 0 || off + t.length > s.length) return false
        for (i in t.indices) if (!charEq(s[off + i], t[i], ci)) return false
        return true
    }
    /** The -ci forms use Unicode simple case folding per UTF-16 unit, as conditions.js does (w2fix-b): Char.equals(ignoreCase),
     *  except U+0130 and U+0131, which simple folding leaves alone (Turkic-only foldings), so each matches only itself. */
    private fun charEq(a: Char, b: Char, ci: Boolean): Boolean {
        if (a == b) return true
        if (!ci) return false
        if (a == '\u0130' || a == '\u0131' || b == '\u0130' || b == '\u0131') return false
        return a.equals(b, ignoreCase = true)
    }
    private fun containsK(s: String, t: String, ci: Boolean): Boolean {
        if (!ci) return s.contains(t)
        var off = 0
        while (off + t.length <= s.length) { if (regionMatches(s, off, t, true)) return true; off++ }
        return false
    }
    /** Code points in [s] (a lone surrogate counts as one), as String.codePointCount. */
    fun codePointCount(s: String): Int = s.codePointCount(0, s.length)
    fun capText(s: String): String = if (s.length > INPUT_CAP) s.substring(0, INPUT_CAP) else s
    private fun approvedText(t: String) = regionMatches(trimStartK(t), 0, "APPROVE", true)

    /** JavaScript's `\s` (WhiteSpace and LineTerminator). */
    private fun isJsSpace(c: Char): Boolean = c == '\t' || c == '\n' || c == '\u000B' || c == '\u000C' || c == '\r' || c == ' ' ||
        c == ' ' || c == ' ' || c in ' '..' ' || c == ' ' || c == ' ' || c == ' ' ||
        c == ' ' || c == '　' || c == '﻿'
    /** JavaScript String.prototype.trim. */
    fun jsTrim(s: String): String = s.trim(::isJsSpace)

    private fun sugarCall(name: String, ci: Boolean, text: String, at: Int): Sugar {
        val full = name + if (ci) "-ci" else ""
        if (text.isEmpty()) throw CondError("$full() needs a non-empty text", at)
        if (text.length > MAX_TEXT) throw CondError("$full(...) text is longer than $MAX_TEXT", at)
        return Sugar(name, ci, text)
    }
    private val DIGITS_1_9 = Regex("^[0-9]{1,9}$")
    private fun lengthSugar(cmp: Char, digits: String, at: Int): Sugar {
        if (!DIGITS_1_9.matches(digits)) throw CondError("length${cmp}N needs a whole number N of at most 9 digits", at)
        val n = digits.toInt()
        if (n > MAX_LENGTH_N) throw CondError("length${cmp}N: N must be at most $MAX_LENGTH_N", at)
        return Sugar(if (cmp == '>') "length>" else "length<", n = n)
    }

    // ───────────────────────── tokenizer and parser

    private class Tok(val t: String, val v: Any?, val at: Int)

    private val IS_EMPTY = Regex("^is-(not-)?empty(?![A-Za-z0-9_$-])")
    private val LENGTH_PREFIX = Regex("^length[<>]")
    private val LENGTH_FORM = Regex("^length([<>])([^\\s()&|!]*)")
    private val NUMBER = Regex("^-?\\d+(\\.\\d+)?")
    private val IDENT = Regex("^[A-Za-z_$][A-Za-z0-9_$]*")

    private fun tokenize(s: String): List<Tok> {
        val toks = ArrayList<Tok>()
        var i = 0
        fun atAtomStart(): Boolean {
            val p = toks.lastOrNull() ?: return true
            return (p.t == "op" && p.v != ")" && p.v != "]") || (p.t == "id" && p.v == "not")
        }
        while (i < s.length) {
            val c = s[i]
            if (isJsSpace(c)) { i++; continue }
            val rest = s.substring(i)
            var m = IS_EMPTY.find(rest)
            if (m != null) { toks.add(Tok("sugar", Sugar(if (m.groupValues[1].isNotEmpty()) "is-not-empty" else "is-empty"), i)); i += m.value.length; continue }
            if (LENGTH_PREFIX.containsMatchIn(rest)) {
                val lm = LENGTH_FORM.find(rest)!!
                toks.add(Tok("sugar", lengthSugar(lm.groupValues[1][0], lm.groupValues[2], i), i)); i += lm.value.length; continue
            }
            if (atAtomStart()) {
                m = CALL_SUGAR.find(rest)
                if (m != null) {
                    var j = i + m.value.length
                    var depth = 1
                    while (j < s.length) {
                        if (s[j] == '(') depth++ else if (s[j] == ')') { depth--; if (depth == 0) break }
                        j++
                    }
                    if (j >= s.length) throw CondError("unterminated ${m.groupValues[1]}${m.groupValues[2]}(", i)
                    toks.add(Tok("sugar", sugarCall(m.groupValues[1], m.groupValues[2].isNotEmpty(), s.substring(i + m.value.length, j), i), i))
                    i = j + 1
                    continue
                }
            }
            val two = if (i + 2 <= s.length) s.substring(i, i + 2) else ""
            if (two in setOf("==", "!=", "<=", ">=", "&&", "||")) { toks.add(Tok("op", two, i)); i += 2; continue }
            if (c in "<>!()[],.") { toks.add(Tok(if (c == '.') "dot" else "op", c.toString(), i)); i++; continue }
            if (c == '"' || c == '\'') {
                var j = i + 1
                val out = StringBuilder()
                while (j < s.length && s[j] != c) { if (s[j] == '\\' && j + 1 < s.length) j++; out.append(s[j]); j++ }
                if (j >= s.length) throw CondError("unterminated string", i)
                toks.add(Tok("str", out.toString(), i)); i = j + 1; continue
            }
            if (c in '0'..'9' || (c == '-' && i + 1 < s.length && s[i + 1] in '0'..'9')) {
                m = NUMBER.find(rest)!!
                toks.add(Tok("num", m.value.toDouble(), i)); i += m.value.length; continue
            }
            if (c in 'A'..'Z' || c in 'a'..'z' || c == '_' || c == '$') {
                m = IDENT.find(rest)!!
                toks.add(Tok("id", m.value, i)); i += m.value.length; continue
            }
            throw CondError("unexpected character '$c'", i)
        }
        return toks
    }

    private fun parseExpression(src: String): Node {
        val toks = tokenize(src)
        var p = 0
        fun peek() = toks.getOrNull(p)
        fun next() = toks.getOrNull(p++)
        fun isOp(v: String) = peek()?.let { it.t == "op" && it.v == v } == true
        fun isId(v: String) = peek()?.let { it.t == "id" && it.v == v } == true
        fun startsAtom(t: Tok?) = t != null && (t.t == "id" || t.t == "sugar" || t.t == "num" || t.t == "str" || (t.t == "op" && (t.v == "(" || t.v == "!")))
        fun expect(v: String) { if (!isOp(v)) throw CondError("expected '$v'", peek()?.at ?: src.length); next() }
        lateinit var or: () -> Node
        fun atom(): Node {
            val t = next() ?: throw CondError("unexpected end", src.length)
            when (t.t) {
                "num" -> return Lit(t.v, "number")
                "str" -> return Lit(t.v, "string")
                "sugar" -> return t.v as Node
            }
            if (t.t == "op" && t.v == "(") { val e = or(); expect(")"); return e }
            if (t.t == "id") {
                val name = t.v as String
                when (name) {
                    "true" -> return Lit(true, "boolean")
                    "false" -> return Lit(false, "boolean")
                    "null" -> return Lit(null, "null")
                }
                if (name in SUGAR_ROOTS) throw CondError("'$name' is not a value (closed-set forms: length>N, length<N, contains(text), equals(text), startsWith(text), is-empty)", t.at)
                val path = ArrayList<Any>(); path.add(name)
                while (true) {
                    if (peek()?.t == "dot") {
                        next(); val id = next()
                        if (id == null || id.t != "id") throw CondError("expected identifier after .", t.at)
                        path.add(id.v as String)
                    } else if (isOp("[")) {
                        next(); val n = next()
                        if (n == null || n.t != "num") throw CondError("expected index", t.at)
                        expect("]"); path.add(n.v as Double)
                    } else break
                }
                return Path(path)
            }
            throw CondError("unexpected '${t.v}'", t.at)
        }
        fun cmp(): Node {
            val l = atom()
            val t = peek()
            if (t != null && t.t == "op" && t.v in setOf("==", "!=", "<", "<=", ">", ">=")) { next(); return Cmp(t.v as String, l, atom()) }
            if (isId("in")) {
                next(); expect("[")
                val items = arrayListOf(atom())
                while (isOp(",")) { next(); items.add(atom()) }
                expect("]"); return In(l, items)
            }
            if (isId("contains") || isId("startsWith")) { val op = next()!!.v as String; return Infix(op, l, atom()) }
            return l
        }
        fun not(): Node {
            if (isOp("!")) { next(); return Not(not()) }
            if (isId("not") && startsAtom(toks.getOrNull(p + 1))) { next(); return Not(not()) }
            return cmp()
        }
        fun and(): Node { var l = not(); while (isOp("&&")) { next(); l = And(l, not()) }; return l }
        or = { var l = and(); while (isOp("||")) { next(); l = Or(l, and()) }; l }
        val ast = or()
        if (p < toks.size) throw CondError("unexpected '${toks[p].v.let { if (it is Double) Js.numberToString(it) else it }}'", toks[p].at)
        return ast
    }

    private val CLOSED_NAME = Regex("^(!?)(contains|equals|startsWith)(-ci)?$")

    /** Kotlin ConditionSyntax.parse, verbatim: the whole (trimmed) string as one closed-set form, or null. */
    fun parseClosedSet(raw: String?): Node? {
        if (raw == null) return null
        val s = jsTrim(raw)
        when (s.lowercase()) {
            "approved" -> return Path(listOf("approved"))
            "!approved", "not approved" -> return Not(Path(listOf("approved")))
            "is-empty" -> return Sugar("is-empty")
            "is-not-empty" -> return Sugar("is-not-empty")
        }
        if (s.startsWith("length>") || s.startsWith("length<")) {
            return try { lengthSugar(s[6], s.substring(7), 0) } catch (_: CondError) { null }
        }
        val open = s.indexOf('(')
        if (open <= 0 || !s.endsWith(")")) return null
        val name = s.substring(0, open)
        val text = s.substring(open + 1, s.length - 1)
        if (text.isEmpty() || text.length > MAX_TEXT) return null
        val m = CLOSED_NAME.find(name) ?: return null
        if (m.groupValues[1].isNotEmpty() && m.groupValues[2] != "contains") return null
        val node = Sugar(m.groupValues[2], m.groupValues[3].isNotEmpty(), text)
        return if (m.groupValues[1].isNotEmpty()) Not(node) else node
    }

    /** Parse a condition: keyword forms first (ignoring case), then the expression grammar, then the whole string as one
     *  closed-set form; otherwise the grammar's error is thrown. */
    fun parse(src: String?): Node {
        val s = src ?: ""
        val t = jsTrim(s).lowercase()
        if (t == "approved" || t == "!approved" || t == "not approved" || t == "is-empty" || t == "is-not-empty") return parseClosedSet(s)!!
        return try {
            parseExpression(s)
        } catch (e: CondError) {
            parseClosedSet(s) ?: throw e
        }
    }

    data class Check(val ok: Boolean, val error: String?, val identifiers: List<String>, val warnings: List<String>)

    /** Static check (conditions.js `check`). */
    fun check(src: String?, language: String? = null, fields: List<String>? = null): Check {
        if (!isSupportedLanguage(language)) return Check(false, "unknown condition language '$language' (this engine evaluates ${CONDITION_LANGUAGES.joinToString(", ")})", emptyList(), emptyList())
        val ast = try { parse(src) } catch (e: CondError) { return Check(false, e.message, emptyList(), emptyList()) }
        val ids = LinkedHashSet<String>()
        var error: String? = null
        fun ty(n: Node): String = when (n) {
            is Lit -> n.ty
            is Path -> { ids.add(n.path[0].let { if (it is Double) Js.numberToString(it) else it.toString() }); "any" }
            is Sugar -> "boolean"
            is Not -> { ty(n.e); "boolean" }
            is And -> { ty(n.l); ty(n.r); "boolean" }
            is Or -> { ty(n.l); ty(n.r); "boolean" }
            is In -> { ty(n.l); n.items.forEach { ty(it) }; "boolean" }
            is Infix -> { ty(n.l); ty(n.r); "boolean" }
            is Cmp -> {
                val a = ty(n.l); val b = ty(n.r)
                val ordering = n.op in setOf("<", "<=", ">", ">=")
                if (a != "any" && b != "any" && a != b && (ordering || (a != "null" && b != "null"))) error = error ?: "type mismatch: $a ${n.op} $b"
                if (ordering && (a == "boolean" || b == "boolean" || a == "null" || b == "null")) error = error ?: "operator ${n.op} needs number or string operands"
                "boolean"
            }
        }
        val root = ty(ast)
        if (error == null && root != "boolean" && root != "any") error = "condition must be boolean, got $root"
        val warnings = ArrayList<String>()
        if (fields != null) {
            val known = fields.toSet()
            for (id in ids) {
                if (id in RESERVED_ROOTS || id == "approved") continue
                if (id !in known) error = error ?: "unknown identifier '$id': not a reserved root (${RESERVED_ROOTS.joinToString(", ")}, approved) and not an output field"
            }
            for (f in fields) if (f in RESERVED_ROOTS && f in ids) warnings.add("'$f' reads the run's $f, not the output field of that name; use output.$f for the field")
        }
        return Check(error == null, error, ids.toList(), warnings)
    }

    /** The text a condition reads from a node output: a string as is, anything else as JSON.stringify. */
    fun textOf(output: Any?): String = when {
        Js.isNullish(output) -> ""
        output is String -> output
        else -> Js.stringify(output)
    }

    class Scope(val fields: Map<*, *>, val output: Any?, val text: String, val params: Any?, val round: Any?, val usage: Any?)

    fun makeScope(output: Any?, params: Any? = emptyMap<String, Any?>(), round: Any? = 0.0, usage: Any? = emptyMap<String, Any?>()): Scope {
        val fields = if (output is Map<*, *>) output else emptyMap<String, Any?>()
        return Scope(fields, output, capText(textOf(output)), if (Js.isNullish(params)) emptyMap<String, Any?>() else params, round, if (Js.isNullish(usage)) emptyMap<String, Any?>() else usage)
    }

    private fun lookup(scope: Scope, path: List<Any>): Any? {
        val head = path[0]
        var v: Any? = when {
            head == "output" -> scope.output
            head == "text" -> scope.text
            head == "params" -> scope.params
            head == "round" -> scope.round
            head == "usage" -> scope.usage
            head is String && scope.fields.containsKey(head) -> scope.fields[head]
            head == "approved" -> approvedText(scope.text)
            else -> Js.Undefined
        }
        for (k in path.drop(1)) {
            if (Js.isNullish(v)) return Js.Undefined
            v = Js.member(v, k)
        }
        return v
    }

    private fun evalSugar(n: Sugar, t: String): Boolean = when (n.op) {
        "contains" -> containsK(t, n.text, n.ci)
        "equals" -> trimK(t).let { it.length == n.text.length && regionMatches(it, 0, n.text, n.ci) }
        "startsWith" -> regionMatches(trimStartK(t), 0, n.text, n.ci)
        "length>" -> codePointCount(t) > n.n
        "length<" -> codePointCount(t) < n.n
        "is-empty" -> isBlankK(t)
        "is-not-empty" -> !isBlankK(t)
        else -> false
    }

    fun evaluate(ast: Node, scope: Scope): Boolean {
        val text = capText(scope.text)
        fun ev(n: Node): Any? = when (n) {
            is Lit -> n.v
            is Path -> lookup(scope, n.path)
            is Sugar -> evalSugar(n, text)
            is Not -> !Js.truthy(ev(n.e))
            is And -> Js.truthy(ev(n.l)) && Js.truthy(ev(n.r))
            is Or -> Js.truthy(ev(n.l)) || Js.truthy(ev(n.r))
            is In -> { val v = ev(n.l); n.items.any { Js.strictEquals(ev(it), v) } }
            is Infix -> {
                val l = ev(n.l); val r = ev(n.r)
                if (n.op == "contains") {
                    when (l) {
                        is List<*> -> l.any { Js.strictEquals(it, r) || (it is Number && r is Number && it.toDouble().isNaN() && r.toDouble().isNaN()) }
                        is String -> l.contains(Js.toStringValue(r))
                        else -> false
                    }
                } else l is String && l.startsWith(Js.toStringValue(r))
            }
            is Cmp -> {
                val a = ev(n.l); val b = ev(n.r)
                when (n.op) {
                    "==" -> Js.strictEquals(a, b) || (Js.isNullish(a) && Js.isNullish(b))
                    "!=" -> !(Js.strictEquals(a, b) || (Js.isNullish(a) && Js.isNullish(b)))
                    else -> Js.compare(n.op, a, b)
                }
            }
        }
        return Js.truthy(ev(ast))
    }

    /** Human-readable meaning of a condition, for gateway decision reasons. */
    fun describe(src: String): String {
        val ast = try { parse(src) } catch (_: CondError) { return src }
        fun isApproved(n: Node) = n is Path && n.path.size == 1 && n.path[0] == "approved"
        if (isApproved(ast)) return "output is approved"
        if (ast is Not && isApproved(ast.e)) return "output is not approved"
        val neg = ast is Not && ast.e is Sugar
        val n = if (neg) (ast as Not).e else ast
        if (n !is Sugar) return jsTrim(src)
        val cs = if (n.ci) "ignoring case" else "case-sensitive"
        val not = if (neg) "not: " else ""
        return when (n.op) {
            "contains" -> "output ${if (neg) "does not contain" else "contains"} \"${n.text}\" ($cs)"
            "equals" -> "${not}output equals \"${n.text}\" ($cs)"
            "startsWith" -> "${not}output starts with \"${n.text}\" ($cs)"
            "length>" -> "${not}output is longer than ${n.n} characters"
            "length<" -> "${not}output is shorter than ${n.n} characters"
            "is-empty" -> if (neg) "output is not empty" else "output is empty"
            "is-not-empty" -> if (neg) "output is empty" else "output is not empty"
            else -> jsTrim(src)
        }
    }

    private val cache = java.util.concurrent.ConcurrentHashMap<String, Node>()

    /** Parse (cached) and evaluate [src]. Throws [CondError] on a malformed expression or an unknown language. */
    fun evalCondition(src: String, scope: Scope, language: String? = null): Boolean {
        if (!isSupportedLanguage(language)) throw CondError("unknown condition language '$language'", 0)
        val ast = cache[src] ?: parse(src).also { if (cache.size > 4096) cache.clear(); cache[src] = it }
        return evaluate(ast, scope)
    }
}
