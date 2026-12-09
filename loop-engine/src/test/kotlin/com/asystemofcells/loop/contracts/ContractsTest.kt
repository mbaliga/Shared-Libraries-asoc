package com.asystemofcells.loop.contracts

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import java.time.Instant

/** The moved contracts compile here for the first time (upstream marks them UNVERIFIED); pin their invariants. */
class ContractsTest {

    @Test
    fun `seventeen run states, eight terminal, each mapped to TerminalRunState`() {
        assertEquals(17, RunState.entries.size)
        assertEquals(8, RunState.TERMINAL.size)
        assertEquals(RunState.entries.toSet(), RunState.TERMINAL + RunState.NON_TERMINAL)
        for (s in RunState.TERMINAL) assertEquals(s.name, s.toTerminalRunStateOrNull()!!.name)
        for (s in RunState.NON_TERMINAL) assertEquals(null, s.toTerminalRunStateOrNull())
    }

    @Test
    fun `transition table`() {
        assertTrue(RunState.isValidTransition(RunState.CREATED, RunState.PREFLIGHT))
        assertTrue(RunState.isValidTransition(RunState.WAITING_USER, RunState.RUNNING))
        assertTrue(RunState.isValidTransition(RunState.CANCELLING, RunState.TARGET_STATE_UNKNOWN))
        assertFalse(RunState.isValidTransition(RunState.CREATED, RunState.RUNNING))
        assertFalse(RunState.isValidTransition(RunState.CANCELLED, RunState.RUNNING))
        val legal = RunState.entries.sumOf { f -> RunState.entries.count { t -> RunState.isValidTransition(f, t) } }
        assertEquals(25, legal)
    }

    @Test
    fun `LoopRun requires a terminal reason exactly when terminal`() {
        val digest = "sha256:" + "0".repeat(64)
        val ref = BaseRevisionRef.DraftBase("d1", 0)
        val profile = DurableObjectRef("bp1")
        val now = Instant.EPOCH
        LoopRun("1.0.0", "r1", digest, ref, profile, RunState.RUNNING, now)
        LoopRun(
            "1.0.0", "r1", digest, ref, profile, RunState.CANCELLED, now,
            terminalReason = TerminalReason(TerminalReasonCategory.CANCELLATION_REQUESTED, "user"),
            sideEffectState = SideEffectState.NONE,
        )
        assertThrows(IllegalArgumentException::class.java) { LoopRun("1.0.0", "r1", digest, ref, profile, RunState.CANCELLED, now) }
        assertThrows(IllegalArgumentException::class.java) { LoopRun("1.0.0", "r1", "sha256:XYZ", ref, profile, RunState.RUNNING, now) }
        assertThrows(IllegalArgumentException::class.java) {
            RunEvent("e", now, RunState.RUNNING, "jump", fromState = RunState.CREATED)
        }
    }
}
