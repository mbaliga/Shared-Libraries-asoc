package com.asystemofcells.loop.engine

import org.junit.Assert.assertEquals
import org.junit.Test
import java.io.File

/** ENGINE_VERSION (written into BPMN exports, packages, compatibility reports and summaries) equals the JS reference's. */
class EngineVersionTest {
    @Test
    fun engineVersionEqualsTheJsReference() {
        val root = File(System.getProperty("loop.repo.root") ?: error("loop.repo.root is not set"))
        val js = File(root, "web/loop-engine/version.js").readText()
        val v = Regex("ENGINE_VERSION\\s*=\\s*'([^']+)'").find(js)?.groupValues?.get(1) ?: error("no ENGINE_VERSION in version.js")
        assertEquals(v, ENGINE_VERSION)
    }
}
