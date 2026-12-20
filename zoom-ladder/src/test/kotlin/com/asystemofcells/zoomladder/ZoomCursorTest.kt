package com.asystemofcells.zoomladder

import org.junit.Assert.assertEquals
import org.junit.Test

/**
 * The live cursor: what Fotoz's GalleryScreen did with `zoomRung`/`zoomResidual` across
 * onZoom/onZoomEnd/onZoomStep, and what Fylz's FylzV1App did in `stepDetailLevel`.
 */
class ZoomCursorTest {

    /** The owner's model for a music app: a disc, the carousel, three grids, the list. */
    private val ladder = ZoomLadder.of(
        Rung("detail", RungKind.DETAIL, 0),
        Rung("carousel", RungKind.BESPOKE, 0),
        Rung("grid-2", RungKind.GRID, 2),
        Rung("grid-3", RungKind.GRID, 3),
        Rung("grid-5", RungKind.GRID, 5),
        Rung("list", RungKind.LIST, 0),
    )

    @Test
    fun `fingers together walks from the bespoke view out to a grid and on to the list`() {
        val c = ZoomCursor(ladder, startIndex = ladder.indexOfKey("carousel"))
        assertEquals(1, c.onScale(0.78f))
        assertEquals(RungKind.GRID, c.rung.kind)
        assertEquals(3, c.onScale(0.4f)) // ln(0.4) = -0.92 = 4.2 thresholds, only 3 rungs left
        assertEquals("list", c.rung.key)
        assertEquals(0f, c.residual, 0f)
    }

    @Test
    fun `fingers apart from the bespoke view zooms in to the detail view and stops there`() {
        val c = ZoomCursor(ladder, startIndex = 1)
        assertEquals(-1, c.onScale(2f))
        assertEquals(RungKind.DETAIL, c.rung.kind)
        assertEquals(0, c.onScale(2f))
    }

    @Test
    fun `the residual carries between frames and is dropped when the gesture ends`() {
        val c = ZoomCursor(ladder, startIndex = 2)
        assertEquals(0, c.onScale(1f / 1.15f))
        assertEquals(2, c.endGesture())
        assertEquals(0f, c.residual, 0f)
        assertEquals(0, c.onScale(1f / 1.15f)) // would have stepped had the residual survived
        assertEquals(1, c.onScale(1f / 1.15f))
    }

    @Test
    fun `step, wrapOut and jumpTo clamp and drop the residual`() {
        val c = ZoomCursor(ladder, startIndex = 4)
        c.onScale(1f / 1.1f)
        assertEquals(1, c.step(5))
        assertEquals(0f, c.residual, 0f)
        assertEquals(0, c.step(1))
        assertEquals(0, c.wrapOut())
        c.jumpTo(99)
        assertEquals(ladder.lastIndex, c.index)
    }

    @Test
    fun `narrowing the range pulls the cursor inside it`() {
        val c = ZoomCursor(ladder, startIndex = 5)
        c.range = 1..4
        assertEquals(4, c.index)
        assertEquals(0, c.onScale(0.1f))
        assertEquals(-3, c.onScale(10f))
        assertEquals(1, c.index)
    }
}
