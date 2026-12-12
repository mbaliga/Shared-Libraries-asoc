package com.asystemofcells.loop.conformance

import com.asystemofcells.loop.json.MiniJson
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** The runner's own rules (status defaults, matching operators, input helpers), so a runner bug cannot hide a vector failure. */
class CorpusRunnerTest {

    private fun j(text: String): Any? = MiniJson.parse(text)

    @Test
    fun `the corpus directory exists and holds jvm-pass vectors for both implemented kinds`() {
        assertTrue("corpus dir ${Corpus.dir}", Corpus.dir.isDirectory)
        val vectors = Corpus.load()
        for (kind in listOf("canonicalize", "semanticDigest")) {
            assertTrue("a jvm-pass $kind vector", vectors.any { it.kind == kind && it.jvmStatus == "pass" })
        }
    }

    @Test
    fun `jvm status defaults follow the README`() {
        assertEquals("xfail:WP-10", Corpus.resolveJvmStatus("canonicalize", "pass"))
        assertEquals("xfail:WP-10", Corpus.resolveJvmStatus("semanticDigest", j("""{"js":"pass"}""")))
        assertEquals("xfail:WP-17", Corpus.resolveJvmStatus("validate", "pass"))
        assertEquals("pass", Corpus.resolveJvmStatus("canonicalize", j("""{"js":"xfail:WP-02","jvm":"pass"}""")))
        val defects = ArrayList<String>()
        Corpus.resolveJvmStatus("canonicalize", j("""{"js":"maybe","jvm":"pass"}"""), defects)
        assertEquals(1, defects.size)
    }

    @Test
    fun `objects match as subsets, arrays and scalars exactly`() {
        assertTrue(Corpus.matches(j("""{"a":1}"""), j("""{"a":1,"b":2}""")))
        assertFalse(Corpus.matches(j("""{"a":1,"c":null}"""), j("""{"a":1}""")))
        assertTrue(Corpus.matches(j("""{"a":1,"c":null}"""), j("""{"a":1,"c":null}""")))
        assertFalse(Corpus.matches(j("""[1,2]"""), j("""[1,2,3]""")))
        assertFalse(Corpus.matches(j("0"), j("\"0\"")))
        assertFalse(Corpus.matches(j("true"), j("1")))
        assertTrue(Corpus.matches(j("1"), j("1.0")))
    }

    @Test
    fun `operators`() {
        assertTrue(Corpus.matches(j("""{"a":{"${'$'}in":["x","y"]}}"""), j("""{"a":"y"}""")))
        assertFalse(Corpus.matches(j("""{"a":{"${'$'}notIn":["x","y"]}}"""), j("""{"a":"y"}""")))
        assertTrue(Corpus.matches(j("""{"a":{"${'$'}lte":3}}"""), j("""{"a":3}""")))
        assertFalse(Corpus.matches(j("""{"a":{"${'$'}lt":3}}"""), j("""{"a":"2"}""")))
        assertTrue(Corpus.matches(j("""{"a":{"${'$'}any":true}}"""), j("""{"a":null}""")))
        assertFalse(Corpus.matches(j("""{"a":{"${'$'}any":true}}"""), j("""{}""")))
        assertTrue(Corpus.matches(j("""{"a":{"${'$'}absent":true}}"""), j("""{}""")))
        assertTrue(Corpus.matches(j("""{"a":{"${'$'}absent":true}}"""), j("""{"a":null}""")))
        assertTrue(Corpus.matches(j("""{"a":{"${'$'}contains":"ell"}}"""), j("""{"a":"hello"}""")))
        assertTrue(Corpus.matches(j("""{"a":{"${'$'}contains":{"k":1}}}"""), j("""{"a":[{"k":2},{"k":1,"z":0}]}""")))
        assertTrue(Corpus.matches(j("""{"a":{"${'$'}notContains":"x"}}"""), j("""{"a":"hello"}""")))
        assertFalse(Corpus.matches(j("""{"a":{"${'$'}notContains":"x"}}"""), j("""{"a":5}""")))
        assertFalse(Corpus.matches(j("""{"a":{"${'$'}exact":{"k":1}}}"""), j("""{"a":{"k":1,"z":0}}""")))
        assertTrue(Corpus.matches(j("""{"a":{"${'$'}setEquals":[{"c":"A"},{"c":"B"}]}}"""), j("""{"a":[{"c":"B","s":1},{"c":"A"}]}""")))
        assertFalse(Corpus.matches(j("""{"a":{"${'$'}setEquals":[{"c":"A"},{"c":"A"}]}}"""), j("""{"a":[{"c":"B"},{"c":"A"}]}""")))
    }

    @Test
    fun `input helpers expand at any depth`() {
        val v = Corpus.expandInput(j("""{"x":[{"${'$'}repeat":["ab",3]}],"y":{"${'$'}concat":["a",{"${'$'}repeat":["b",2]},"c"]}}""")) as Map<*, *>
        assertEquals(listOf("ababab"), v["x"])
        assertEquals("abbc", v["y"])
    }
}
