package com.asystemofcells.zoomladder

import kotlin.math.exp
import kotlin.math.ln

/*
 * The pinch arithmetic both apps already agreed on, in one place.
 *
 * DIRECTION, once and for all. Every signed number in this module counts ZOOM-OUT steps:
 *
 *  - fingers moving TOGETHER (scale factor < 1) -> positive -> towards the overview end of a ladder
 *    (more, smaller things: denser grid, then the list);
 *  - fingers moving APART (scale factor > 1) -> negative -> towards the detail end (fewer, bigger
 *    things: sparser grid, bespoke view, the detail view).
 *
 * That is Fotoz's sign (`GridZoom.kt`: `acc = residual - ln(scaleFactor)`). Fylz's `stepPinch` used
 * the opposite sign (positive for spreading); MIGRATION-zoom-ladder.md says where that flips.
 * "Pinch in"/"pinch out" are deliberately not used as names: people use both words for both
 * motions, so [PinchDirection] names the fingers and [ZoomLadder] names the ends.
 */

/**
 * How much accumulated pinch it takes to move one rung, in natural-log-of-scale units.
 *
 * Shared verbatim by Fylz and Fotoz: about `ln(1.25)`, so a pinch that has changed the distance
 * between the fingers by roughly 25% steps once. Chosen, not tuned on a device, but it gives the
 * owner's "deliberate, not twitchy": a percent or two of finger jitter changes nothing, a real
 * "one more notch" pinch crosses it cleanly.
 */
const val PINCH_STEP_THRESHOLD: Float = 0.22f

/**
 * A pinch must hold the fingers at least this many px from their centroid (on average) before its
 * spread is trusted as a zoom signal rather than two fingers landing at nearly the same point.
 * Both apps' detectors used 8 px.
 */
const val MIN_PINCH_SPREAD_PX: Float = 8f

/**
 * Ctrl+wheel as a pinch on Android/Compose: log-scale units per unit of Compose's
 * `PointerInputChange.scrollDelta.y` (about one per wheel notch on Android). Fotoz's value.
 */
const val SCROLL_ZOOM_SENSITIVITY: Float = 0.02f

/** A wheel has no "fingers up": this long without a tick ends its gesture. Fotoz's value. */
const val SCROLL_ZOOM_SETTLE_MILLIS: Long = 250L

/**
 * One wheel tick as a pinch scale factor: scrolling down (positive [scrollDeltaY]) is fingers
 * together, i.e. zoom out, as in Fotoz's `gridZoomGestures`.
 */
fun wheelScaleFactor(scrollDeltaY: Float, sensitivity: Float = SCROLL_ZOOM_SENSITIVITY): Float =
    exp(-scrollDeltaY * sensitivity)

/** One gesture frame folded into whole steps (signed, positive = zoom out) plus the unspent rest. */
data class PinchAccumulation(val steps: Int, val residual: Float)

/**
 * Folds one frame's multiplicative [scaleFactor] into whole zoom-out steps, carrying the leftover in
 * the returned residual. Ladder-free: it knows nothing about ends, so it is the right tool when the
 * host turns steps into discrete events (Fylz's PINCH_IN/PINCH_OUT gestures). For a ladder with
 * closed ends use [ZoomLadder.pinch], which also discards motion pushed against an end.
 *
 * `ln` makes the noisy-near-1 multiplicative signal additive, so summing frames is exact
 * (`ln(a) + ln(b) == ln(a*b)`), where multiplying raw ratios drifts over hundreds of frames.
 * Exactly one [threshold] is consumed per step, so |residual| < [threshold] on return whatever the
 * caller does with the steps: a later small reversal can never spend a large banked charge.
 */
fun accumulatePinch(
    residual: Float,
    scaleFactor: Float,
    threshold: Float = PINCH_STEP_THRESHOLD,
): PinchAccumulation {
    requireScale(scaleFactor)
    requireThreshold(threshold)
    require(residual.isFinite()) { "residual must be finite, was $residual" }

    var acc = residual - ln(scaleFactor)
    // Whole steps first (one division, not one loop pass per step), then settle float edges.
    var steps = (acc / threshold).toInt()
    acc -= steps * threshold
    while (acc >= threshold) { steps += 1; acc -= threshold }
    while (acc <= -threshold) { steps -= 1; acc += threshold }
    return PinchAccumulation(steps, acc)
}

/** Which way the fingers went over a whole gesture. */
enum class PinchDirection {
    /** Fingers moved together (net negative log scale): zooms OUT, towards the overview. */
    TOGETHER,

    /** Fingers moved apart (net positive log scale): zooms IN, towards detail. */
    APART,
}

/**
 * A whole gesture's accumulated log scale as a direction, or null if it never crossed [threshold]
 * either way -- Fotoz's viewer "panel shortcut" judgement (`resolvePinchDirection`), where the
 * whole pinch is read once at the end. Exactly [threshold] counts. Fotoz's `PinchDirection.IN` is
 * [TOGETHER] and its `OUT` is [APART].
 */
fun resolvePinchDirection(
    accumulatedLogScale: Float,
    threshold: Float = PINCH_STEP_THRESHOLD,
): PinchDirection? {
    requireThreshold(threshold)
    return when {
        accumulatedLogScale <= -threshold -> PinchDirection.TOGETHER
        accumulatedLogScale >= threshold -> PinchDirection.APART
        else -> null
    }
}

/**
 * A ladder-free stepper with its own residual: feed it scale factors, get signed zoom-out steps,
 * reset it when the gesture ends. What Fylz's detector kept in two local vars.
 */
class PinchStepper(val threshold: Float = PINCH_STEP_THRESHOLD) {
    init { requireThreshold(threshold) }

    var residual: Float = 0f
        private set

    /** Folds one frame in; returns the whole zoom-out steps it crossed (often 0). */
    fun feed(scaleFactor: Float): Int {
        val next = accumulatePinch(residual, scaleFactor, threshold)
        residual = next.residual
        return next.steps
    }

    /** The gesture ended: the next, unrelated pinch starts with nothing banked. */
    fun reset() { residual = 0f }
}

internal fun requireScale(scaleFactor: Float) =
    require(scaleFactor > 0f && scaleFactor.isFinite()) { "scaleFactor must be positive and finite, was $scaleFactor" }

internal fun requireThreshold(threshold: Float) =
    require(threshold > 0f && threshold.isFinite()) { "threshold must be positive and finite, was $threshold" }
