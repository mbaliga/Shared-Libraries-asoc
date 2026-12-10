package com.asystemofcells.loop.engine

import com.asystemofcells.loop.json.MiniJson
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

/**
 * w2fix-b (verify:parity minor 2): Validate.validateDefinition never throws on a field of the wrong type; it reports findings.
 * The same sweep as web/loop-engine/test/validate.test.js: every field of fixture valid/02 (with a target constraint, so
 * LOOP-COMPAT-001 runs) replaced in turn by 11 values of the wrong type.
 */
class ValidateRobustnessTest {
    private val root = File(System.getProperty("loop.repo.root") ?: "..")
    private val vals: List<Any?> = listOf(null, 1L, "x", true, emptyList<Any?>(), emptyMap<String, Any?>(), listOf(1L), listOf(null), listOf(emptyMap<String, Any?>()), listOf("x"), mapOf("a" to 1L))

    private fun deepCopy(x: Any?): Any? = when (x) {
        is Map<*, *> -> LinkedHashMap<String, Any?>().also { m -> for ((k, v) in x) m[k as String] = deepCopy(v) }
        is List<*> -> ArrayList<Any?>().also { l -> for (v in x) l.add(deepCopy(v)) }
        else -> x
    }
    private fun paths(o: Any?, p: List<Any>): List<List<Any>> = listOf(p) + when (o) {
        is Map<*, *> -> o.keys.flatMap { k -> paths(o[k], p + (k as String)) }
        is List<*> -> o.indices.flatMap { i -> paths(o[i], p + i) }
        else -> emptyList()
    }
    @Suppress("UNCHECKED_CAST")
    private fun set(root: Any?, p: List<Any>, v: Any?) {
        var o = root
        for (k in p.dropLast(1)) o = if (k is Int) (o as List<Any?>)[k] else (o as Map<String, Any?>)[k as String]
        val last = p.last()
        if (last is Int) (o as MutableList<Any?>)[last] = v else (o as MutableMap<String, Any?>)[last as String] = v
    }

    @Test
    fun `validateDefinition never throws on a field of the wrong type`() {
        val text = File(root, "web/loop-engine/schemas/fixtures/loop-definition.v2/valid/02-branching-subloop-gateway-verifier.json").readText()
        @Suppress("UNCHECKED_CAST")
        val base = deepCopy(MiniJson.parse(text)) as MutableMap<String, Any?>
        base["executionTargetConstraints"] = linkedMapOf("permittedTargetTypes" to listOf("LOCAL_ANDROID"))
        var n = 0
        for (p in paths(base, emptyList()).filter { it.isNotEmpty() }) for (v in vals) {
            val d = deepCopy(base)
            set(d, p, deepCopy(v))
            val r = try { Validate.validateDefinition(d) } catch (e: Throwable) { throw AssertionError("${p.joinToString("/")} = $v threw $e", e) }
            assertTrue(r.findings.isNotEmpty() || r.valid)
            n++
        }
        assertTrue(n > 1000)
    }
}
