package com.asystemofcells.zoomladder

import kotlin.math.ln

/**
 * What kind of view a rung is. The owner's model, from most zoomed-in to most zoomed-out:
 * DETAIL (one item), BESPOKE (the app's own surface: a disc carousel, a cassette stack, a tuner),
 * GRID (tiles, any density), LIST (rows). Hosts may use any subset; the ladder does not insist on
 * this order (see [ZoomLadder.kindsInCanonicalOrder]) because an app may still need its old order
 * while it migrates.
 */
enum class RungKind { DETAIL, BESPOKE, GRID, LIST }

/**
 * One rung. [key] is stable and unique on its ladder (persist it, not the index: a later ladder
 * may gain rungs). [payload] is whatever the host draws from: Fylz's `DensityMode`, a Fotoz column
 * count, a "Stamps" marker. [label] is what a screen reader or stepper says.
 */
data class Rung<out T>(
    val key: String,
    val kind: RungKind,
    val payload: T,
    val label: String = key,
)

/** Where one pinch frame left the ladder: the index, the motion not yet spent, how far it moved. */
data class LadderStep(val index: Int, val residual: Float, val moved: Int)

/**
 * An ordered list of rungs, index 0 the MOST ZOOMED-IN, the last index the MOST ZOOMED-OUT, with
 * two closed ends (stepping clamps; nothing wraps except [wrapOut], which is for a button).
 * Positive deltas zoom out, matching [accumulatePinch].
 *
 * Every stepping call takes an optional [IntRange] that narrows the reachable rungs without
 * building a new ladder -- Fotoz's `maxRung` (the photo picker and the masonry grid have no
 * stamps), or a screen with no detail rung. The range is clamped into the ladder; an index outside
 * it is first pulled inside, as Fotoz does with a rung stored by a grid that had stamps.
 *
 * Immutable and pure: the live index belongs to the host (or a [ZoomCursor]).
 */
class ZoomLadder<out T>(rungs: List<Rung<T>>) {
    val rungs: List<Rung<T>> = rungs.toList()

    init {
        require(this.rungs.isNotEmpty()) { "a ladder needs at least one rung" }
        val dupes = this.rungs.groupBy { it.key }.filterValues { it.size > 1 }.keys
        require(dupes.isEmpty()) { "rung keys must be unique, repeated: $dupes" }
    }

    val size: Int get() = rungs.size
    val indices: IntRange get() = rungs.indices
    val lastIndex: Int get() = rungs.lastIndex

    /** True when the kinds never go backwards along DETAIL, BESPOKE, GRID, LIST. */
    val kindsInCanonicalOrder: Boolean
        get() = rungs.zipWithNext().all { (a, b) -> a.kind.ordinal <= b.kind.ordinal }

    /** [index] held inside [range] (itself held inside the ladder). */
    fun clamp(index: Int, range: IntRange = indices): Int {
        val r = bounded(range)
        return index.coerceIn(r.first, r.last)
    }

    /** The rung at [index], clamped to the closed ends rather than throwing. */
    fun rungAt(index: Int): Rung<T> = rungs[clamp(index)]

    /** The index of the rung with [key], or -1. */
    fun indexOfKey(key: String): Int = rungs.indexOfFirst { it.key == key }

    /** The first index whose payload equals [payload], or -1. */
    fun indexOfPayload(payload: @UnsafeVariance T): Int = rungs.indexOfFirst { it.payload == payload }

    /** The first index matching [predicate], or -1. */
    fun indexOfFirst(predicate: (Rung<T>) -> Boolean): Int = rungs.indexOfFirst(predicate)

    /** A stored key back to an index, or [fallback] (clamped) when the key is unknown or null. */
    fun indexOfKeyOr(key: String?, fallback: Int): Int =
        key?.let(::indexOfKey)?.takeIf { it >= 0 } ?: clamp(fallback)

    fun isMostZoomedIn(index: Int, range: IntRange = indices): Boolean = clamp(index, range) == bounded(range).first
    fun isMostZoomedOut(index: Int, range: IntRange = indices): Boolean = clamp(index, range) == bounded(range).last

    /** [index] moved [delta] rungs (positive zooms out), clamped at both ends. Keys, steppers, a11y. */
    fun step(index: Int, delta: Int, range: IntRange = indices): Int {
        val r = bounded(range)
        val from = index.coerceIn(r.first, r.last)
        // Long arithmetic so a delta of Int.MAX_VALUE cannot overflow past the clamp.
        return (from.toLong() + delta).coerceIn(r.first.toLong(), r.last.toLong()).toInt()
    }

    /**
     * One rung out, wrapping from the most zoomed-out back to the most zoomed-in: a density BUTTON,
     * which has no gesture to come back with (Fotoz's `wrapRung`).
     */
    fun wrapOut(index: Int, range: IntRange = indices): Int {
        val r = bounded(range)
        return if (index >= r.last) r.first else index.coerceAtLeast(r.first) + 1
    }

    /**
     * Folds one pinch frame into the ladder: steps at most as many rungs as the accumulated motion
     * crossed, and never past [range]'s ends. Motion pushed against a closed end is thrown away
     * rather than banked, so reversing moves at once instead of first paying back a debt nobody can
     * see (Fotoz's rule; Fylz's ladder-free accumulator never banked more than one threshold, and
     * this is the stricter of the two). Inside the ladder |residual| < [threshold] on return.
     */
    fun pinch(
        index: Int,
        residual: Float,
        scaleFactor: Float,
        range: IntRange = indices,
        threshold: Float = PINCH_STEP_THRESHOLD,
    ): LadderStep {
        requireScale(scaleFactor)
        requireThreshold(threshold)
        require(residual.isFinite()) { "residual must be finite, was $residual" }
        val r = bounded(range)
        val start = index.coerceIn(r.first, r.last)
        var current = start
        var acc = residual - ln(scaleFactor)
        while (acc >= threshold && current < r.last) { current += 1; acc -= threshold }
        while (acc <= -threshold && current > r.first) { current -= 1; acc += threshold }
        if (current == r.first && acc < 0f) acc = 0f
        if (current == r.last && acc > 0f) acc = 0f
        return LadderStep(current, acc, current - start)
    }

    private fun bounded(range: IntRange): IntRange {
        val first = range.first.coerceIn(0, lastIndex)
        val last = range.last.coerceIn(first, lastIndex)
        return first..last
    }

    companion object {
        fun <T> of(vararg rungs: Rung<T>): ZoomLadder<T> = ZoomLadder(rungs.toList())
    }
}
