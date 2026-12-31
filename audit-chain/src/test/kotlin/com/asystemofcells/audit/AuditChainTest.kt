package com.asystemofcells.audit

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Test

class AuditChainTest {
    private fun entry(n: Int, action: String = "letter.sign", detail: Map<String, String> = emptyMap()) =
        Entry(1_000L + n, 0, "u1", "hr", action, "letter", "l$n", null, detail)

    private fun chain(): List<Link> {
        val links = mutableListOf<Link>()
        for (n in 0 until 4) links += append(links.lastOrNull(), entry(n))
        return links
    }

    @Test fun anUntouchedChainHolds() {
        assertNull(firstBroken(chain()))
    }

    @Test fun aChangedEntryShows() {
        val links = chain().toMutableList()
        links[2] = Link(entry(2, action = "letter.delete"), links[2].previousHash, links[2].hash)
        assertEquals(2, firstBroken(links))
    }

    @Test fun aRemovedEntryShows() {
        val links = chain().toMutableList()
        links.removeAt(1)
        assertEquals(1, firstBroken(links))
    }

    @Test fun detailOrderDoesNotMatterButItsContentDoes() {
        val one = entryHash(genesisHash(), entry(0, detail = mapOf("a" to "1", "b" to "2")))
        val same = entryHash(genesisHash(), entry(0, detail = mapOf("b" to "2", "a" to "1")))
        val other = entryHash(genesisHash(), entry(0, detail = mapOf("a" to "12", "b" to "")))
        assertEquals(one.toList(), same.toList())
        assertFalse(one.toList() == other.toList())
    }
}
