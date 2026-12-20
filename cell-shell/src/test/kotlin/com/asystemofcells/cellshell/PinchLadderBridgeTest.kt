package com.asystemofcells.cellshell

import androidx.compose.ui.geometry.Offset
import com.asystemofcells.zoomladder.PinchStepper
import com.asystemofcells.zoomladder.Rung
import com.asystemofcells.zoomladder.RungKind
import com.asystemofcells.zoomladder.ZoomCursor
import com.asystemofcells.zoomladder.ZoomLadder
import org.junit.Assert.assertEquals
import org.junit.Test

/**
 * The bridge wiring only (the pointer loop itself needs a live PointerInputScope, as in both apps,
 * so it is a device check). Written without an Android SDK in the authoring container: NOT RUN
 * there; CI's `:cell-shell:test` is its first run.
 */
class PinchLadderBridgeTest {

    private val ladder = ZoomLadder.of(
        Rung("detail", RungKind.DETAIL, Unit),
        Rung("grid", RungKind.GRID, Unit),
        Rung("list", RungKind.LIST, Unit),
    )

    @Test
    fun `driveCursor reports only frames that moved, and settles with the index to persist`() {
        val bridge = PinchLadderBridge()
        val cursor = ZoomCursor(ladder, startIndex = 1)
        val moves = mutableListOf<Int>()
        var settled = -1
        bridge.driveCursor(cursor, onMoved = { moved, _ -> moves += moved }, onSettled = { settled = it })

        bridge.onScale(1.02f, Offset.Zero)
        bridge.onScale(0.5f, Offset(10f, 20f))
        bridge.onGestureEnd()

        assertEquals(listOf(1), moves)
        assertEquals(2, settled)
        assertEquals(0f, cursor.residual, 0f)
    }

    @Test
    fun `driveSteps emits one event per whole step, out positive, and resets on end`() {
        val bridge = PinchLadderBridge()
        val stepper = PinchStepper()
        val events = mutableListOf<Int>()
        bridge.driveSteps(stepper) { events += it }

        bridge.onScale(0.5f, Offset.Zero) // ln 2 = 0.69: three steps out
        bridge.onScale(2.5f, Offset.Zero) // net apart
        bridge.onGestureEnd()

        assertEquals(listOf(1, 1, 1, -1, -1, -1, -1), events)
        assertEquals(0f, stepper.residual, 0f)
    }
}
