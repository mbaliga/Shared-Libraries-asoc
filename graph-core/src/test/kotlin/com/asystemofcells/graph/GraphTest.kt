package com.asystemofcells.graph

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class GraphTest {
    private fun node(id: String, kind: String) = Node(id, kind)

    private val graph = Graph(
        listOf(
            node("asha", "person"), node("goal", "goal"), node("trip", "travel"),
            node("pay", "pay"), node("band", "band"), node("letter", "letter"),
        ),
        listOf(
            Edge("asha", "OWNS", "goal"), Edge("asha", "GOES", "trip"), Edge("trip", "IS_FOR", "goal"),
            Edge("asha", "PAID", "pay"), Edge("pay", "IN", "band"), Edge("letter", "USES", "pay"),
            Edge("asha", "HOLDS", "gone"),
        ),
    )

    private fun manager() = graph.viewFor({
        when (it.kind) {
            "pay" -> Sight.LOCKED
            "letter" -> Sight.ABSENT
            else -> Sight.OPEN
        }
    })

    @Test fun anAbsentNodeLeavesNoTrace() {
        val view = manager()
        assertFalse("letter" in view.nodes)
        assertTrue(view.edges.none { it.from == "letter" || it.to == "letter" })
    }

    @Test fun aLockedNodeIsReachedButNeverWalkedThrough() {
        val ends = manager().touches("asha").map { it.end }
        assertEquals(listOf("goal", "trip", "pay"), ends)
    }

    @Test fun aLockedNodeCannotBeTheStart() {
        assertEquals(emptyList<Path>(), manager().touches("pay"))
    }

    @Test fun aLinkBetweenTwoLockedNodesIsDropped() {
        val view = graph.viewFor({ if (it.kind == "pay" || it.kind == "band") Sight.LOCKED else Sight.OPEN })
        assertTrue(view.edges.none { it.type == "IN" })
    }

    @Test fun aLinkCanBeHeldBackWhileBothEndsShow() {
        val view = graph.viewFor({ Sight.OPEN }, shows = { it.type != "IS_FOR" })
        assertTrue("trip" in view.nodes && "goal" in view.nodes)
        assertTrue(view.edges.none { it.type == "IS_FOR" })
    }

    @Test fun eachThingComesWithItsShortestPath() {
        val band = graph.viewFor({ Sight.OPEN }).touches("asha").single { it.end == "band" }
        assertEquals(listOf("PAID", "IN"), band.steps.map { it.type })
    }

    @Test fun theStepLimitHolds() {
        val ends = graph.viewFor({ Sight.OPEN }).touches("asha", maxSteps = 1).map { it.end }
        assertEquals(listOf("goal", "trip", "pay"), ends)
    }
}
