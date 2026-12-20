package com.asystemofcells.zoomladder

/**
 * The live position on a [ZoomLadder] plus the pinch motion not yet spent: what Fotoz's
 * GalleryScreen kept as `zoomRung` + `zoomResidual`, as one small plain object so every host
 * (Compose, a View, the web twin) steps the same way.
 *
 * - [onScale] for every pinch frame (or wheel tick turned into a scale factor);
 * - [endGesture] when the fingers lift or the wheel settles: drops the residual, returns the index
 *   to persist (persist on settle, not per step);
 * - [step] for a step with no gesture behind it (keys, a screen reader's actions, a stepper);
 * - [wrapOut] for a density button.
 *
 * Not thread-safe; drive it from the UI thread. In Compose, hold it in `remember` and mirror
 * [index] into state (or wrap it) so a change recomposes.
 */
class ZoomCursor<T>(
    val ladder: ZoomLadder<T>,
    startIndex: Int = 0,
    range: IntRange = ladder.indices,
    val threshold: Float = PINCH_STEP_THRESHOLD,
) {
    init { requireThreshold(threshold) }

    /** The reachable rungs. Narrowing it pulls [index] inside (Fotoz's masonry/picker grids). */
    var range: IntRange = range
        set(value) {
            field = value
            index = ladder.clamp(index, value)
        }

    var index: Int = ladder.clamp(startIndex, range)
        private set

    var residual: Float = 0f
        private set

    val rung: Rung<T> get() = ladder.rungs[index]

    /** One pinch frame. Returns how many rungs it moved (signed, positive = out; usually 0). */
    fun onScale(scaleFactor: Float): Int {
        val next = ladder.pinch(index, residual, scaleFactor, range, threshold)
        index = next.index
        residual = next.residual
        return next.moved
    }

    /** The gesture is over: nothing carries into the next one. Returns the index to persist. */
    fun endGesture(): Int {
        residual = 0f
        return index
    }

    /** [delta] rungs with no gesture (positive = out), clamped. Returns how far it actually moved. */
    fun step(delta: Int): Int {
        val before = index
        index = ladder.step(index, delta, range)
        residual = 0f
        return index - before
    }

    /** One rung out, wrapping to the most zoomed-in after the end. Returns the new index. */
    fun wrapOut(): Int {
        index = ladder.wrapOut(index, range)
        residual = 0f
        return index
    }

    /** Jump to [target] (clamped), e.g. a stored value changed elsewhere. */
    fun jumpTo(target: Int) {
        index = ladder.clamp(target, range)
        residual = 0f
    }
}
