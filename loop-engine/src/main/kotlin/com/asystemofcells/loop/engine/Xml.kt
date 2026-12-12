package com.asystemofcells.loop.engine

/**
 * The minimal XML 1.0 reader and writer the BPMN codec needs: a port of web/loop-engine/xml.js (same codes, same rules).
 *
 * Reader: namespace-aware; NO document type declarations ('<!DOCTYPE' is XML-DOCTYPE, any other '<!' construct except a
 * comment or CDATA is XML-ENTITY), so there are no external entities and no entity expansion; only the five predefined
 * entities and character references; line ends normalized; attribute values normalized (tab, LF become a space); characters
 * XML 1.0 forbids are XML-CHAR; limits maxBytes (UTF-16 length) and maxDepth give XML-LIMIT.
 * Writer: escapeText / escapeAttr and a tiny serializer for [Node] trees.
 */
object Xml {

    class XmlError(val code: String, msg: String, val offset: Int? = null) :
        RuntimeException("$code: $msg${if (offset != null) " (offset $offset)" else ""}")

    const val XML_NS = "http://www.w3.org/XML/1998/namespace"
    const val XMLNS_NS = "http://www.w3.org/2000/xmlns/"
    const val DEFAULT_MAX_BYTES = 8 * 1024 * 1024
    const val DEFAULT_MAX_DEPTH = 256

    class Attr(val name: String, val prefix: String?, val local: String, val ns: String?, val value: String)
    sealed class Child
    class Text(val value: String) : Child()
    class Element(val name: String, val prefix: String?, val local: String, val ns: String?, val attrs: MutableList<Attr> = ArrayList(), val children: MutableList<Child> = ArrayList()) : Child()

    // ───────── character classes (UTF-16 code units, as the JS regexes without the u flag)

    /** Index of the first character XML 1.0 forbids, or -1. */
    fun forbiddenIndex(s: String): Int {
        var i = 0
        while (i < s.length) {
            val c = s[i]
            val code = c.code
            if (code <= 0x08 || code == 0x0B || code == 0x0C || (code in 0x0E..0x1F) || code == 0xFFFE || code == 0xFFFF) return i
            if (c.isHighSurrogate()) {
                if (i + 1 < s.length && s[i + 1].isLowSurrogate()) { i += 2; continue }
                return i
            }
            if (c.isLowSurrogate()) return i
            i++
        }
        return -1
    }

    private fun nameStartBase(c: Char): Boolean {
        val x = c.code
        return (c in 'A'..'Z') || (c in 'a'..'z') || c == '_' || c == ':' ||
            x in 0xC0..0xD6 || x in 0xD8..0xF6 || x in 0xF8..0x2FF || x in 0x370..0x37D || x in 0x37F..0x1FFF ||
            x in 0x200C..0x200D || x in 0x2070..0x218F || x in 0x2C00..0x2FEF || x in 0x3001..0xD7FF ||
            x in 0xF900..0xFDCF || x in 0xFDF0..0xFFFD
    }
    private fun isNameStart(c: Char) = nameStartBase(c) || c.code in 0xD800..0xDBFF
    private fun isNameChar(c: Char) = nameStartBase(c) || c.code in 0xD800..0xDFFF || c == '.' || c == '-' || (c in '0'..'9') ||
        c.code == 0xB7 || c.code in 0x300..0x36F || c.code in 0x203F..0x2040
    private fun ncStart(c: Char) = nameStartBase(c) && c != ':'
    private fun ncChar(c: Char) = ncStart(c) || c == '.' || c == '-' || (c in '0'..'9') || c.code == 0xB7 || c.code in 0x300..0x36F || c.code in 0x203F..0x2040

    /** Whether [s] is an XML NCName (as xml.js isNCName; non-BMP characters are not accepted). */
    fun isNCName(s: Any?): Boolean = s is String && s.isNotEmpty() && ncStart(s[0]) && s.all { ncChar(it) }

    private val PREDEFINED = mapOf("lt" to "<", "gt" to ">", "amp" to "&", "quot" to "\"", "apos" to "'")

    private fun hex4(code: Int) = code.toString(16).uppercase().padStart(4, '0')

    private fun charRef(body: String, offset: Int): String {
        val hex = body.length > 1 && body[1] == 'x'
        val digits = body.substring(if (hex) 2 else 1)
        val ok = digits.isNotEmpty() && digits.all { if (hex) it in '0'..'9' || it in 'a'..'f' || it in 'A'..'F' else it in '0'..'9' }
        if (!ok) throw XmlError("XML-SYNTAX", "bad character reference '&$body;'", offset)
        val cp = digits.toBigInteger(if (hex) 16 else 10).let { if (it > 0x7FFFFFFF.toBigInteger()) Int.MAX_VALUE else it.toInt() }
        if (!(cp == 0x9 || cp == 0xA || cp == 0xD || (cp in 0x20..0xD7FF) || (cp in 0xE000..0xFFFD) || (cp in 0x10000..0x10FFFF))) {
            throw XmlError("XML-CHAR", "character reference '&$body;' names a character XML 1.0 forbids", offset)
        }
        return String(Character.toChars(cp))
    }

    /** Parses an XML 1.0 document and returns its root element. */
    fun parse(input: String, maxBytes: Int = DEFAULT_MAX_BYTES, maxDepth: Int = DEFAULT_MAX_DEPTH): Element = Parser(input, maxBytes, maxDepth).document()

    private class Parser(input: String, val maxBytes: Int, val maxDepth: Int) {
        var s: String = input
        var i = 0

        fun fail(msg: String, code: String = "XML-SYNTAX"): Nothing = throw XmlError(code, msg, i)
        fun startsWith(t: String) = s.startsWith(t, i)
        fun ws() { while (i < s.length && (s[i] == ' ' || s[i] == '\t' || s[i] == '\n')) i++ }
        fun name(): String {
            val start = i
            if (i >= s.length || !isNameStart(s[i])) fail("expected a name")
            i++
            while (i < s.length && isNameChar(s[i])) i++
            return s.substring(start, i)
        }

        fun decode(raw: String, at: Int, attr: Boolean): String {
            val out = StringBuilder()
            var j = 0
            while (j < raw.length) {
                val c = raw[j]
                if (c == '&') {
                    val end = raw.indexOf(';', j)
                    if (end < 0) throw XmlError("XML-SYNTAX", "unterminated '&' reference", at + j)
                    val body = raw.substring(j + 1, end)
                    if (body.startsWith("#")) out.append(charRef(body, at + j))
                    else if (PREDEFINED.containsKey(body)) out.append(PREDEFINED[body])
                    else throw XmlError("XML-ENTITY", "undefined entity '&$body;' (only the five predefined entities and character references are accepted)", at + j)
                    j = end
                } else if (attr && (c == '\t' || c == '\n')) out.append(' ')
                else if (attr && c == '<') throw XmlError("XML-SYNTAX", "'<' in an attribute value", at + j)
                else out.append(c)
                j++
            }
            return out.toString()
        }

        fun skipComment() { val end = s.indexOf("-->", i + 4); if (end < 0) fail("unterminated comment"); i = end + 3 }
        fun skipPI() { val end = s.indexOf("?>", i + 2); if (end < 0) fail("unterminated processing instruction"); i = end + 2 }
        fun misc() {
            while (true) {
                ws()
                if (startsWith("<!--")) skipComment() else if (startsWith("<?")) skipPI() else return
            }
        }
        fun split(qn: String): Pair<String?, String> { val k = qn.indexOf(':'); return if (k < 0) null to qn else qn.substring(0, k) to qn.substring(k + 1) }
        fun resolve(prefix: String?, scope: Map<String, String>, isAttr: Boolean): String? = when {
            prefix == "xml" -> XML_NS
            prefix == "xmlns" -> XMLNS_NS
            prefix == null -> if (isAttr) null else scope[""]?.ifEmpty { null }
            !scope.containsKey(prefix) -> fail("namespace prefix '$prefix' is not bound", "XML-NAMESPACE")
            else -> scope[prefix]
        }

        fun element(parentScope: Map<String, String>, depth: Int): Element {
            if (depth > maxDepth) fail("elements nest deeper than $maxDepth", "XML-LIMIT")
            i++
            val qn = name()
            val rawAttrs = ArrayList<Pair<String, String>>()
            while (true) {
                val before = i; ws()
                if (startsWith("/>") || (i < s.length && s[i] == '>')) break
                if (i == before) fail("expected whitespace, '>' or '/>'")
                val an = name(); ws()
                if (i >= s.length || s[i] != '=') fail("expected '='"); i++; ws()
                val q = if (i < s.length) s[i] else ' '
                if (q != '"' && q != '\'') fail("expected a quoted attribute value")
                val end = s.indexOf(q, i + 1)
                if (end < 0) fail("unterminated attribute value")
                val at = i + 1
                val value = decode(s.substring(at, end), at, true)
                i = end + 1
                if (rawAttrs.any { it.first == an }) fail("duplicate attribute '$an'")
                rawAttrs.add(an to value)
            }
            val scope = LinkedHashMap(parentScope)
            for ((an, v) in rawAttrs) {
                if (an == "xmlns") scope[""] = v
                else if (an.startsWith("xmlns:")) {
                    val p = an.substring(6)
                    if (v.isEmpty()) fail("namespace prefix '$p' bound to an empty name", "XML-NAMESPACE")
                    scope[p] = v
                }
            }
            val (prefix, local) = split(qn)
            val el = Element(qn, prefix, local, resolve(prefix, scope, false))
            val seen = HashSet<String>()
            for ((an, v) in rawAttrs) {
                val (ap, al) = split(an)
                val ns = if (an == "xmlns") XMLNS_NS else resolve(ap, scope, true)
                val key = "$ns\u0000$al"
                if (!seen.add(key)) fail("attribute '$an' repeats an expanded name", "XML-NAMESPACE")
                el.attrs.add(Attr(an, ap, if (an == "xmlns") "xmlns" else al, ns, v))
            }
            if (startsWith("/>")) { i += 2; return el }
            i++
            val text = StringBuilder()
            fun flush() { if (text.isNotEmpty()) { el.children.add(Text(text.toString())); text.setLength(0) } }
            while (true) {
                if (i >= s.length) fail("element '$qn' is not closed")
                if (startsWith("</")) {
                    i += 2
                    val en = name(); ws()
                    if (en != qn) fail("'</$en>' closes '<$qn>'")
                    if (i >= s.length || s[i] != '>') fail("expected '>'"); i++
                    flush()
                    return el
                }
                if (startsWith("<!--")) { skipComment(); continue }
                if (startsWith("<?")) { skipPI(); continue }
                if (startsWith("<![CDATA[")) {
                    val end = s.indexOf("]]>", i + 9)
                    if (end < 0) fail("unterminated CDATA section")
                    text.append(s, i + 9, end); i = end + 3; continue
                }
                if (s[i] == '<') { flush(); el.children.add(element(scope, depth + 1)); continue }
                var j = s.indexOf('<', i); if (j < 0) j = s.length
                val raw = s.substring(i, j)
                if (raw.contains("]]>")) fail("']]>' in text")
                text.append(decode(raw, i, false))
                i = j
            }
        }

        fun document(): Element {
            if (s.length > maxBytes) throw XmlError("XML-LIMIT", "document is longer than $maxBytes characters")
            if (s.isNotEmpty() && s[0] == '\uFEFF') s = s.substring(1)
            s = s.replace("\r\n", "\n").replace('\r', '\n')
            val bad = forbiddenIndex(s)
            if (bad >= 0) throw XmlError("XML-CHAR", "character U+${hex4(s[bad].code)} is not allowed in XML 1.0", bad)
            var k = s.indexOf("<!")
            while (k >= 0) {
                if (!s.startsWith("<!--", k) && !s.startsWith("<![CDATA[", k)) {
                    val doctype = s.regionMatches(k, "<!DOCTYPE", 0, 9, ignoreCase = true)
                    throw XmlError(if (doctype) "XML-DOCTYPE" else "XML-ENTITY",
                        if (doctype) "document type declarations are not accepted (no DTD, no external entities)" else "'${s.substring(k, minOf(s.length, k + 10))}...' declarations are not accepted", k)
                }
                k = s.indexOf("<!", k + 1)
            }
            if (startsWith("<?xml")) {
                val end = s.indexOf("?>", i)
                if (end < 0) fail("unterminated XML declaration")
                val decl = s.substring(i, end)
                val v = Regex("version\\s*=\\s*[\"']([^\"']*)[\"']").find(decl)
                if (v != null && v.groupValues[1] != "1.0") fail("XML version ${v.groupValues[1]} is not supported (1.0 only)")
                i = end + 2
            }
            misc()
            if (i >= s.length || s[i] != '<') fail("expected the root element")
            val root = element(emptyMap(), 1)
            misc()
            if (i != s.length) fail("content after the root element")
            return root
        }
    }

    // ───────── navigation

    fun elementsOf(el: Element?, ns: String? = null, local: String? = null, anyNs: Boolean = ns == null): List<Element> =
        el?.children?.filterIsInstance<Element>()?.filter { (anyNs || it.ns == ns) && (local == null || it.local == local) } ?: emptyList()
    fun firstElement(el: Element?, ns: String?, local: String): Element? = elementsOf(el, ns, local, anyNs = false).firstOrNull()
    fun textOf(el: Element?): String = el?.children?.filterIsInstance<Text>()?.joinToString("") { it.value } ?: ""
    fun attrOf(el: Element?, local: String, ns: String? = null): String? = el?.attrs?.firstOrNull { it.local == local && it.ns == ns }?.value

    // ───────── writer

    private fun checkChars(s: String) {
        val bad = forbiddenIndex(s)
        if (bad >= 0) throw XmlError("XML-CHAR", "character U+${hex4(s[bad].code)} cannot be written in XML 1.0")
    }

    fun escapeText(s: String): String {
        checkChars(s)
        return s.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;").replace("\r", "&#13;")
    }

    fun escapeAttr(s: String): String {
        checkChars(s)
        return s.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;").replace("\"", "&quot;")
            .replace("\t", "&#9;").replace("\n", "&#10;").replace("\r", "&#13;")
    }

    /** A tree to write: children are [Node] or String (text). A null attribute value is not written. */
    class Node(val name: String, val attrs: List<Pair<String, String?>> = emptyList(), val children: List<Any> = emptyList())

    fun write(root: Node, declaration: Boolean = true): String {
        val out = StringBuilder()
        if (declaration) out.append("<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n")
        fun qname(n: String): String {
            val parts = n.split(':')
            if (parts.size > 2 || !parts.all { isNCName(it) }) throw XmlError("XML-NAME", "'$n' is not an XML name")
            return n
        }
        fun open(node: Node): String {
            val sb = StringBuilder("<").append(qname(node.name))
            for ((k, v) in node.attrs) if (v != null) sb.append(' ').append(qname(k)).append("=\"").append(escapeAttr(v)).append('"')
            return sb.toString()
        }
        fun inline(node: Node): String {
            val o = open(node)
            if (node.children.isEmpty()) return "$o/>"
            return "$o>${node.children.joinToString("") { if (it is String) escapeText(it) else inline(it as Node) }}</${node.name}>"
        }
        fun emit(node: Node, depth: Int) {
            val pad = "  ".repeat(depth)
            val o = open(node)
            val kids = node.children
            if (kids.isEmpty()) { out.append(pad).append(o).append("/>\n"); return }
            if (kids.any { it is String }) {
                out.append(pad).append(o).append('>').append(kids.joinToString("") { if (it is String) escapeText(it) else inline(it as Node) }).append("</").append(node.name).append(">\n")
                return
            }
            out.append(pad).append(o).append(">\n")
            for (k in kids) emit(k as Node, depth + 1)
            out.append(pad).append("</").append(node.name).append(">\n")
        }
        emit(root, 0)
        return out.toString()
    }
}
