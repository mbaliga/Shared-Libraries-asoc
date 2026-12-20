package com.asystemofcells.zoomladder

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import kotlin.math.ln

/**
 * The ladder: lookup, clamped stepping, the button's wrap, and pinching along it with closed ends.
 *
 * The pinch cases are Fotoz's `GridZoomTest` on Fotoz's own ladder expressed as rungs (index =
 * Fotoz rung - 1: one to six columns, then Stamps). The lookup and stepping cases are Fylz's
 * `DetailLevelLadderTest` on Fylz's ladder expressed as rungs with a density payload.
 */
class ZoomLadderTest {

    // A stand-in for Fylz's model.DensityMode, so the test shows the payload is the host's own type.
    private enum class Density { COMPACT, COMFORTABLE, DETAILED }

    private sealed interface FotozView {
        data class Columns(val count: Int) : FotozView
        data object Stamps : FotozView
    }

    private val fotoz: ZoomLadder<FotozView> = ZoomLadder(
        (1..6).map { Rung("columns-$it", RungKind.GRID, FotozView.Columns(it), if (it == 1) "1 column" else "$it columns") } +
            Rung("stamps", RungKind.GRID, FotozView.Stamps, "Stamps"),
    )
    private val lastGrid = 5 // Fotoz ZOOM_RUNG_LAST_GRID (6 columns) as an index
    private val stamps = 6 // Fotoz ZOOM_RUNG_STAMPS as an index
    private val noStamps = 0..lastGrid // Fotoz maxRung = ZOOM_RUNG_LAST_GRID

    /** The owner's order, zoomed-in to zoomed-out: Fylz's three densities then the list. */
    private val fylz: ZoomLadder<Density?> = ZoomLadder.of(
        Rung("grid-detailed", RungKind.GRID, Density.DETAILED),
        Rung("grid-comfortable", RungKind.GRID, Density.COMFORTABLE),
        Rung("grid-compact", RungKind.GRID, Density.COMPACT),
        Rung("list", RungKind.LIST, null),
    )

    // ---- shape and lookup ----

    @Test
    fun `a ladder needs at least one rung and unique keys`() {
        assertThrows { ZoomLadder<Int>(emptyList()) }
        assertThrows { ZoomLadder.of(Rung("a", RungKind.GRID, 1), Rung("a", RungKind.LIST, 2)) }
    }

    @Test
    fun `rungs are found by key, by payload and by predicate, and unknown keys fall back`() {
        assertEquals(2, fylz.indexOfKey("grid-compact"))
        assertEquals(-1, fylz.indexOfKey("nope"))
        assertEquals(1, fylz.indexOfPayload(Density.COMFORTABLE))
        assertEquals(3, fylz.indexOfFirst { it.kind == RungKind.LIST })
        assertEquals(3, fylz.indexOfKeyOr("list", 1))
        assertEquals(1, fylz.indexOfKeyOr("gone-in-a-later-version", 1))
        assertEquals(1, fylz.indexOfKeyOr(null, 1))
        assertEquals(3, fylz.indexOfKeyOr(null, 99))
    }

    @Test
    fun `rungAt clamps to the two closed ends rather than throwing`() {
        assertEquals("grid-detailed", fylz.rungAt(-5).key)
        assertEquals("list", fylz.rungAt(999).key)
        for (i in fylz.indices) assertEquals(i, fylz.indexOfKey(fylz.rungAt(i).key))
    }

    @Test
    fun `the owner's order is canonical and an out-of-order ladder says so`() {
        assertTrue(fylz.kindsInCanonicalOrder)
        val owner = ZoomLadder.of(
            Rung("detail", RungKind.DETAIL, Unit), Rung("carousel", RungKind.BESPOKE, Unit),
            Rung("grid", RungKind.GRID, Unit), Rung("list", RungKind.LIST, Unit),
        )
        assertTrue(owner.kindsInCanonicalOrder)
        // Fylz's shipped order put the list at the zoomed-IN end.
        val fylzShipped = ZoomLadder.of(Rung("list", RungKind.LIST, Unit), Rung("grid", RungKind.GRID, Unit))
        assertFalse(fylzShipped.kindsInCanonicalOrder)
    }

    // ---- stepping without a gesture ----

    @Test
    fun `step moves by delta and clamps at either end`() {
        val start = fylz.indexOfPayload(Density.COMFORTABLE)
        assertEquals("grid-compact", fylz.rungs[fylz.step(start, 1)].key)
        assertEquals("list", fylz.rungs[fylz.step(start, 2)].key)
        assertEquals("list", fylz.rungs[fylz.step(start, 99)].key)
        assertEquals("grid-detailed", fylz.rungs[fylz.step(start, -1)].key)
        assertEquals("grid-detailed", fylz.rungs[fylz.step(start, -99)].key)
        assertEquals(fylz.lastIndex, fylz.step(0, Int.MAX_VALUE))
        assertEquals(0, fylz.step(fylz.lastIndex, Int.MIN_VALUE))
    }

    @Test
    fun `step honours a narrowed range (Fotoz's grids without stamps)`() {
        assertEquals(0, fotoz.step(0, -1))
        assertEquals(stamps, fotoz.step(stamps, 1))
        assertEquals(3, fotoz.step(2, 1))
        assertEquals(lastGrid, fotoz.step(lastGrid, 1, noStamps))
        assertEquals(lastGrid, fotoz.step(stamps, 0, noStamps))
    }

    @Test
    fun `the density button wraps from the last rung back to the first`() {
        assertEquals(1, fotoz.wrapOut(0))
        assertEquals(stamps, fotoz.wrapOut(lastGrid))
        assertEquals(0, fotoz.wrapOut(stamps))
        assertEquals(0, fotoz.wrapOut(lastGrid, noStamps))
        assertEquals(0, fotoz.wrapOut(stamps, noStamps))
    }

    @Test
    fun `ends are reported per range`() {
        assertTrue(fotoz.isMostZoomedIn(0))
        assertTrue(fotoz.isMostZoomedOut(stamps))
        assertTrue(fotoz.isMostZoomedOut(lastGrid, noStamps))
        assertFalse(fotoz.isMostZoomedOut(lastGrid))
    }

    // ---- pinching along the ladder (Fotoz GridZoomTest) ----

    @Test
    fun `a small pinch changes nothing and just charges the residual`() {
        val r = fotoz.pinch(2, 0f, 1.02f)
        assertEquals(2, r.index)
        assertEquals(0, r.moved)
        assertTrue(r.residual != 0f)
    }

    @Test
    fun `crossing the threshold steps exactly one rung and keeps the leftover`() {
        val r = fotoz.pinch(3, 0f, 1.30f)
        assertEquals(2, r.index)
        assertEquals(-1, r.moved)
        assertEquals(-(ln(1.30f) - PINCH_STEP_THRESHOLD), r.residual, 1e-4f)
    }

    @Test
    fun `fingers apart zooms in to fewer columns and fingers together zooms out`() {
        assertEquals(1, fotoz.pinch(2, 0f, 1.5f).index)
        assertEquals(3, fotoz.pinch(2, 0f, 1f / 1.5f).index)
    }

    @Test
    fun `zooming out from the sparsest column grid reaches the stamps and back`() {
        assertEquals(stamps, fotoz.pinch(lastGrid, 0f, 1f / 1.5f).index)
        val first = fotoz.pinch(stamps, 0f, 1.30f)
        assertEquals(lastGrid, first.index)
        assertEquals(lastGrid - 1, fotoz.pinch(first.index, first.residual, 1.30f).index)
    }

    @Test
    fun `one very large pinch walks through every rung in a single call`() {
        assertEquals(stamps, fotoz.pinch(0, 0f, 0.001f).index)
        assertEquals(0, fotoz.pinch(stamps, 0f, 1000f).index)
        assertEquals(stamps, fotoz.pinch(0, 0f, 0.001f).moved)
    }

    @Test
    fun `the rungs do not step past either closed end`() {
        assertEquals(0, fotoz.pinch(0, 0f, 3f).index)
        assertEquals(stamps, fotoz.pinch(stamps, 0f, 0.1f).index)
    }

    @Test
    fun `motion pushed against an end is discarded so reversing needs a full threshold`() {
        val over = fotoz.pinch(stamps, 0f, 0.01f)
        assertEquals(stamps, over.index)
        assertEquals(0f, over.residual, 1e-6f)
        assertEquals("a tiny reversal must not step back at once", stamps, fotoz.pinch(over.index, over.residual, 1.02f).index)
        assertEquals(0f, fotoz.pinch(0, 0f, 100f).residual, 1e-6f)
    }

    @Test
    fun `a narrowed range stops at its own end and pulls an outside index in`() {
        val atTheEnd = fotoz.pinch(lastGrid, 0f, 0.1f, range = noStamps)
        assertEquals(lastGrid, atTheEnd.index)
        assertEquals(0f, atTheEnd.residual, 1e-6f)
        assertEquals(lastGrid, fotoz.pinch(stamps, 0f, 1f, range = noStamps).index)
    }

    @Test
    fun `a finger resting on a boundary does not flicker`() {
        var r = fotoz.pinch(2, 0f, 0.78f)
        assertEquals(3, r.index)
        repeat(10) {
            r = fotoz.pinch(r.index, r.residual, 1.03f)
            r = fotoz.pinch(r.index, r.residual, 1f / 1.03f)
        }
        assertEquals(3, r.index)
    }

    @Test
    fun `inside the ladder the residual is always under one threshold`() {
        var r = LadderStep(3, 0f, 0)
        for (f in listOf(0.9f, 1.4f, 0.7f, 1.01f, 0.95f, 1.2f, 0.85f, 1.6f)) {
            r = fotoz.pinch(r.index, r.residual, f)
            assertTrue("residual ${r.residual}", kotlin.math.abs(r.residual) < PINCH_STEP_THRESHOLD)
        }
    }

    @Test
    fun `a payload carries whatever the host draws -- Fotoz column counts survive the round trip`() {
        for (columns in 1..6) {
            val i = fotoz.indexOfPayload(FotozView.Columns(columns))
            assertEquals(columns - 1, i)
            assertEquals(FotozView.Columns(columns), fotoz.rungs[i].payload)
        }
        assertEquals("Stamps", fotoz.rungAt(stamps).label)
        assertEquals("3 columns", fotoz.rungAt(2).label)
    }

    @Test
    fun `invalid pinch inputs are rejected`() {
        assertThrows { fotoz.pinch(2, 0f, 0f) }
        assertThrows { fotoz.pinch(2, 0f, -1f) }
        assertThrows { fotoz.pinch(2, Float.NaN, 1f) }
        assertThrows { fotoz.pinch(2, 0f, 1f, threshold = 0f) }
    }

    private fun assertThrows(block: () -> Unit) {
        try {
            block()
        } catch (expected: IllegalArgumentException) {
            return
        }
        throw AssertionError("expected IllegalArgumentException")
    }
}
