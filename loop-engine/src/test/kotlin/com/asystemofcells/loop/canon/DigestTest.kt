package com.asystemofcells.loop.canon

import com.asystemofcells.loop.json.MiniJson
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

/** Unit tests around the canonicalizer and the semantic digest; the golden values are in conformance/loops. */
class DigestTest {

    private fun j(text: String): Any? = MiniJson.parse(text)

    @Test
    fun `exclusion list equals the registry copies in this repository`() {
        val root = File(System.getProperty("loop.repo.root") ?: error("loop.repo.root not set"))
        val copies = listOf("contracts/loops/registries/semantic-digest.v1.json", "web/loop-engine/schemas/registries/semantic-digest.v1.json")
            .map { File(root, it) }.filter { it.isFile }
        assertTrue("at least one semantic-digest.v1.json copy", copies.isNotEmpty())
        for (f in copies) {
            val reg = MiniJson.parse(f.readText()) as Map<*, *>
            assertEquals(f.path, reg["exclusionListV1"], Digest.EXCLUDED_KEYS)
            assertEquals(f.path, reg["semanticDigestVersion"], Digest.SEMANTIC_DIGEST_VERSION)
        }
    }

    @Test
    fun `canonicalization is deterministic over 1000 runs`() {
        val v = j("""{"z":{"y":1,"x":[3,"Café",{"b":null,"a":true}]},"a":-0}""")
        val first = Canonical.canonicalize(v)
        repeat(1000) { assertEquals(first, Canonical.canonicalize(v)) }
        assertEquals("""{"a":0,"z":{"x":[3,"Café",{"a":true,"b":null}],"y":1}}""", first)
    }

    @Test
    fun `kotlin number types follow the profile`() {
        assertEquals("[1,2,3,9007199254740991,0,4]", Canonical.canonicalize(listOf(1, 2L, 3.toShort(), 9_007_199_254_740_991L, -0.0, 4.0)))
        assertThrows(CanonicalizationError::class.java) { Canonical.canonicalize(listOf(9_007_199_254_740_992L)) }
        assertThrows(CanonicalizationError::class.java) { Canonical.canonicalize(listOf(0.5)) }
        assertThrows(CanonicalizationError::class.java) { Canonical.canonicalize(listOf(Double.NaN)) }
        assertThrows(CanonicalizationError::class.java) { Canonical.canonicalize(listOf(java.math.BigInteger.TEN.pow(20))) }
        assertThrows(CanonicalizationError::class.java) { Canonical.canonicalize(mapOf("a" to Any())) }
    }

    @Test
    fun `issues lists every violation with its pointer`() {
        val issues = Canonical.issues(j("""{"b":[1.5,2],"a~/":{"c":0.25}}"""))
        assertEquals(listOf("/a~0~1/c", "/b/0"), issues.map { it.path })
        assertTrue(issues.all { it.code == "LOOP-PKG-003" })
    }

    @Test
    fun `key checks run before value checks, values in sorted key order`() {
        val e = assertThrows(CanonicalizationError::class.java) { Canonical.canonicalize(j("{\"a\":1.5,\"b\ud800\":1}")) }
        assertEquals("/b\ud800", e.path) // the lone-surrogate key is found before the fraction under "a"
        val e2 = assertThrows(CanonicalizationError::class.java) { Canonical.canonicalize(j("{\"b\":1.5,\"1\":2.5}")) }
        assertEquals("/1", e2.path)
    }

    @Test
    fun `text reader enforces the literal rules that a value cannot show`() {
        assertEquals("""{"n":1}""", Canonical.canonicalize(j("""{"n":1.0}""")))
        val e = assertThrows(CanonicalizationError::class.java) { Canonical.canonicalizeJson("""{"n":1.0}""") }
        assertEquals("/n", e.path)
        assertThrows(MiniJson.JsonSyntaxException::class.java) { Canonical.canonicalizeJson("""{"n":01}""") }
        assertThrows(MiniJson.JsonSyntaxException::class.java) { Canonical.canonicalizeJson("{\"n\":\"a\u0001\"}") }
        assertEquals("""{"a":1}""", Canonical.canonicalizeJson("﻿ { \"a\" : 1 } "))
    }

    @Test
    fun `layout-only edits keep the semantic digest and semantic edits change it`() {
        val base = j(
            """{"loopId":"t","nodes":[{"nodeId":"a","presentation":{"x":1,"y":2},"notes":"n"}],"layout":{"zoom":2},"x":5}""",
        )
        val moved = j(
            """{"x":900,"layout":{"zoom":1},"nodes":[{"notes":"other","nodeId":"a","presentation":{"x":7.5,"y":-3}}],"loopId":"t"}""",
        )
        val renamed = j("""{"loopId":"t","nodes":[{"nodeId":"b"}]}""")
        val d = Digest.semanticDigest(base)
        assertEquals(d, Digest.semanticDigest(moved))
        assertNotEquals(d.digest, Digest.semanticDigest(renamed).digest)
        assertEquals("fb-semantic-digest-1", d.version)
        assertEquals("fb-loop-canon-1", d.canonicalizationVersion)
        assertTrue(d.digest.matches(Regex("^sha256:[0-9a-f]{64}$")))
    }

    @Test
    fun `sha256 of the empty string`() {
        assertEquals("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855", Digest.sha256Hex(""))
    }
}
