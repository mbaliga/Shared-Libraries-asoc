package com.asystemofcells.cellshell

import androidx.compose.runtime.Stable
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.PointerEventType
import androidx.compose.ui.input.pointer.isCtrlPressed
import androidx.compose.ui.input.pointer.pointerInput
import com.asystemofcells.zoomladder.MIN_PINCH_SPREAD_PX
import com.asystemofcells.zoomladder.PinchStepper
import com.asystemofcells.zoomladder.SCROLL_ZOOM_SENSITIVITY
import com.asystemofcells.zoomladder.SCROLL_ZOOM_SETTLE_MILLIS
import com.asystemofcells.zoomladder.ZoomCursor
import com.asystemofcells.zoomladder.wheelScaleFactor
import kotlinx.coroutines.Job
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlin.math.abs
import kotlin.math.hypot

/**
 * Carries the host's callbacks into the long-lived pointer-input coroutine of
 * [pinchLadderGestures]. That coroutine must survive a whole gesture, so it is not restarted when
 * the host recomposes and would otherwise keep calling the lambdas captured the first time it ran.
 * The host instead keeps ONE remembered bridge and reassigns these fields on every recomposition,
 * so the detector always calls the latest closure and nothing below it recomposes because the
 * bridge changed (Fotoz's `GridChromeBridge` and Fylz's `PinchGestureBridge`, merged).
 *
 * ```kotlin
 * val bridge = remember { PinchLadderBridge() }
 * val cursor = remember { ZoomCursor(ladder, startIndex = ladder.indexOfKeyOr(storedKey, 2)) }
 * var index by remember { mutableIntStateOf(cursor.index) }
 * bridge.driveCursor(cursor, onMoved = { _, _ -> index = cursor.index }, onSettled = { persist(ladder.rungs[it].key) })
 * Box(Modifier.fillMaxSize().pinchLadderGestures(bridge)) { ... draw ladder.rungs[index] ... }
 * ```
 */
@Stable
class PinchLadderBridge {
    /**
     * One pinch frame (or Ctrl+wheel tick): the multiplicative change in finger spread (greater
     * than 1 = fingers apart, zoom in; less than 1 = together, zoom out), and the fingers' centroid
     * in the modifier's local coordinates, so a host can zoom into the item under the fingers.
     */
    var onScale: (scaleFactor: Float, centroid: Offset) -> Unit = { _, _ -> }

    /** The gesture is over: fingers lifted after a pinch, or the wheel was still for a moment. */
    var onGestureEnd: () -> Unit = {}
}

/**
 * Wires [this] bridge to a [ZoomCursor]: each frame moves the cursor along its ladder (closed ends,
 * residual carried, motion against an end discarded) and [onMoved] hears about every frame that
 * changed the rung, with the signed number of rungs (positive = out). [onSettled] gets the index to
 * persist once the gesture ends -- persist there, not per step. Call on every recomposition.
 */
fun PinchLadderBridge.driveCursor(
    cursor: ZoomCursor<*>,
    onMoved: (moved: Int, centroid: Offset) -> Unit,
    onSettled: (index: Int) -> Unit = {},
) {
    onScale = { scale, centroid ->
        val moved = cursor.onScale(scale)
        if (moved != 0) onMoved(moved, centroid)
    }
    onGestureEnd = { onSettled(cursor.endGesture()) }
}

/**
 * Wires [this] bridge to a ladder-free [PinchStepper] for a host that turns pinches into discrete
 * events of its own (Fylz's PINCH_IN/PINCH_OUT gestures): [onStep] is called once per whole
 * step, +1 for each step out (fingers together) and -1 for each step in (fingers apart).
 */
fun PinchLadderBridge.driveSteps(stepper: PinchStepper, onStep: (direction: Int) -> Unit) {
    onScale = { scale, _ ->
        val steps = stepper.feed(scale)
        repeat(abs(steps)) { onStep(if (steps > 0) 1 else -1) }
    }
    onGestureEnd = { stepper.reset() }
}

/**
 * Two-finger pinch and (when [ctrlWheel]) Ctrl+wheel, folded into [bridge] -- and nothing else.
 *
 * Hand-rolled rather than `detectTransformGestures`: the stock detector consumes every pointer's
 * change on every frame, one finger included, which would eat the touch stream the host's own
 * vertical scroll and each item's tap/long-press need. This reads the pointer count itself and
 * only ever consumes on a frame with two or more fingers down (once a spread baseline exists), or
 * on a Ctrl-held wheel tick. A one-finger drag, an unmodified scroll and every tap pass through
 * untouched. Runs on [PointerEventPass.Initial] so the pinch is seen before children act on it.
 *
 * Whenever fewer than two fingers are down the spread baseline is dropped, so the frame that
 * brings the second finger down never reports a zoom against a one-finger "spread"; and if that
 * pinch reported anything, [PinchLadderBridge.onGestureEnd] fires (so the residual resets and the
 * host persists). A spread under [minSpreadPx] is not trusted as a baseline.
 *
 * Attach it to the ONE container that every rung draws inside (Fotoz TRAPS: a rung that draws
 * somewhere without the detector has no pinch back out of it).
 *
 * Ported from Fotoz `gridZoomGestures` (GalleryContent.kt) and Fylz `pinchDetailGesture`
 * (PinchGestureFlow.kt), which were line-for-line the same detector apart from the wheel. One
 * addition: a frame whose spread is exactly zero is skipped (both originals would have passed a
 * zero scale factor to an accumulator that throws on it).
 */
fun Modifier.pinchLadderGestures(
    bridge: PinchLadderBridge,
    ctrlWheel: Boolean = true,
    minSpreadPx: Float = MIN_PINCH_SPREAD_PX,
    wheelSensitivity: Float = SCROLL_ZOOM_SENSITIVITY,
): Modifier = pointerInput(ctrlWheel, minSpreadPx, wheelSensitivity) {
    coroutineScope {
        val gestureScope = this
        var previousSpread: Float? = null
        // Whether this pinch has reported any zoom yet, so lifting after a plain two-finger touch
        // (which reported nothing) does not announce an end with no beginning.
        var pinching = false
        var wheelSettle: Job? = null
        awaitPointerEventScope {
            while (true) {
                val event = awaitPointerEvent(PointerEventPass.Initial)
                if (event.type == PointerEventType.Scroll) {
                    val change = event.changes.firstOrNull()
                    if (ctrlWheel && change != null && event.keyboardModifiers.isCtrlPressed) {
                        change.consume()
                        val scrollY = change.scrollDelta.y
                        // A wheel tick is a unit, not a distance: no previous spread to compare
                        // against, so it maps straight onto the log scale.
                        if (scrollY != 0f) {
                            bridge.onScale(wheelScaleFactor(scrollY, wheelSensitivity), change.position)
                            wheelSettle?.cancel()
                            wheelSettle = gestureScope.launch {
                                delay(SCROLL_ZOOM_SETTLE_MILLIS)
                                bridge.onGestureEnd()
                            }
                        }
                    }
                    continue
                }
                val pressed = event.changes.filter { it.pressed }
                if (pressed.size < 2) {
                    previousSpread = null
                    if (pinching) {
                        pinching = false
                        bridge.onGestureEnd()
                    }
                    continue
                }
                val centroidX = pressed.sumOf { it.position.x.toDouble() }.toFloat() / pressed.size
                val centroidY = pressed.sumOf { it.position.y.toDouble() }.toFloat() / pressed.size
                val spread = pressed.sumOf {
                    hypot((it.position.x - centroidX).toDouble(), (it.position.y - centroidY).toDouble())
                }.toFloat() / pressed.size
                val previous = previousSpread
                // spread > 0: two fingers on exactly one point would make a zero scale factor,
                // which the ladder rejects; that frame is skipped rather than thrown on.
                if (previous != null && previous > minSpreadPx && spread > 0f) {
                    pressed.forEach { it.consume() }
                    pinching = true
                    bridge.onScale(spread / previous, Offset(centroidX, centroidY))
                }
                previousSpread = spread
            }
        }
    }
}
