package com.asystemofcells.loop.engine

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** WP-17: the Kotlin TYPED_TOOL egress preflight, the same cases as web/loop-engine/test/egress.test.js. */
class EgressTest {

    private val hostRe = Regex("^https?://([a-z0-9.-]+)(?=[/?#:]|$)", RegexOption.IGNORE_CASE)
    private val http = object : Egress.Tool {
        override val sideEffect = "NETWORK"
        override fun hosts(args: Map<String, String>) = hostRe.find(args["url"] ?: "")?.let { listOf(it.groupValues[1].lowercase()) } ?: emptyList()
        override fun validate(args: Map<String, String>) = if ((args["url"] ?: "").startsWith("https:")) null else "url must be https"
        override fun summarize(args: Map<String, String>) = "GET ${args["url"]}"
    }
    private val registry = Egress.ToolRegistry { if (it == "http.get") http else null }

    private fun toolNode(id: String, tool: String, args: Map<String, String>) = mapOf(
        "nodeId" to id, "category" to "TYPED_TOOL", "implementation" to mapOf("kind" to "TYPED_SLOT", "slotId" to "tool:$tool"),
        "config" to mapOf("name" to id, "tool" to tool, "args" to args),
    )
    private fun def(vararg nodes: Map<String, Any?>) = mapOf("nodes" to nodes.toList())

    @Test
    fun `tool ids resolve config tool, capability, tool slot`() {
        assertEquals("http.get", Egress.toolIdOf(toolNode("a", "http.get", emptyMap())))
        assertEquals("fb.repo.write_draft", Egress.toolIdOf(mapOf("nodeId" to "b", "category" to "TYPED_TOOL", "implementation" to mapOf("kind" to "CAPABILITY_BINDING", "capabilityId" to "fb.repo.write_draft"))))
        assertEquals("x.y", Egress.toolIdOf(mapOf("nodeId" to "c", "implementation" to mapOf("slotId" to "tool:x.y"))))
        assertEquals(mapOf("url" to "https://example.com/p"), Egress.toolArgs(toolNode("a", "http.get", mapOf("url" to "https://\${h}/p")), mapOf("h" to "example.com")))
    }

    @Test
    fun `plan lists uses, unsupported and invalid in node order and preflight keeps Kotlin's order`() {
        val d = def(toolNode("a", "http.get", mapOf("url" to "https://\${h}/p")), toolNode("b", "nope", emptyMap()), toolNode("c", "http.get", mapOf("url" to "http://plain")), toolNode("d", "http.get", mapOf("url" to "https://two.example/")))
        val plan = Egress.planRun(d, registry, mapOf("h" to "one.example"))
        assertEquals(listOf("a", "d"), plan.toolUses.map { it.nodeId })
        assertEquals(listOf("one.example", "two.example"), plan.hosts)
        assertEquals(listOf(Egress.Unsupported("b", "nope")), plan.unsupported)
        assertEquals(listOf(Egress.Invalid("c", "url must be https")), plan.invalid)
        assertEquals("unsupported in this version: node \"b\" uses tool \"nope\"", Egress.preflight(plan, null)!!.reason)
        val clean = Egress.planRun(def(toolNode("a", "http.get", mapOf("url" to "https://x.example/"))), registry)
        assertEquals(listOf("tool http.get", "host x.example"), Egress.uncovered(clean, null))
        assertEquals("egress not confirmed: host x.example", Egress.preflight(clean, Egress.Confirmation(setOf("http.get"), emptySet()))!!.reason)
        assertNull(Egress.preflight(clean, Egress.accepting(clean)))
        assertTrue(Egress.planRun(def(), registry).isEmpty)
    }

    @Test
    fun `call-time re-check and the import notice`() {
        val n = toolNode("t", "http.get", mapOf("url" to "https://k.example/"))
        assertEquals(listOf("k.example", "http.get"), Egress.callTimeGaps(n, registry, null, emptyMap<String, Any?>()))
        assertEquals(emptyList<String>(), Egress.callTimeGaps(n, registry, Egress.Confirmation(setOf("http.get"), setOf("k.example")), emptyMap<String, Any?>()))
        val notice = Egress.notice(def(toolNode("a", "http.get", mapOf("url" to "https://\${h}/p")), toolNode("b", "other", mapOf("url" to "https://z.example")), n), registry)
        assertEquals(listOf("http.get", "other"), notice.toolIds)
        assertEquals(listOf("(host set by a parameter)", "(unrecognised tool with a url)", "k.example"), notice.hosts)
    }
}
