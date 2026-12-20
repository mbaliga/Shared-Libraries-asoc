package com.asystemofcells.zoomladder

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import kotlin.math.abs
import kotlin.math.ln

/**
 * The ladder-free accumulator, the whole-gesture direction and the wheel mapping.
 *
 * Ported from Fylz's `DetailLevelLadderTest` (its `stepPinch` half) with the sign flipped to this
 * module's convention (positive = zoom out = fingers together), and from Fotoz's
 * `PinchDirectionTest`, with its IN/OUT renamed TOGETHER/APART.
 */
class PinchTest {

    @Test
    fun `the threshold is the value both apps shipped`() {
        assertEquals(0.22f, PINCH_STEP_THRESHOLD, 0f)
        assertEquals(8f, MIN_PINCH_SPREAD_PX, 0f)
    }

    @Test
    fun `a small pinch well under the threshold changes nothing and just charges the residual`() {
        val result = accumulatePinch(residual = 0f, scaleFactor = 1.02f)
        assertEquals(0, result.steps)
        assertTrue("expected a nonzero charge, got ${result.residual}", result.residual != 0f)
    }

    @Test
    fun `crossing the threshold registers exactly one step and keeps only the leftover`() {
        val result = accumulatePinch(residual = 0f, scaleFactor = 1.30f)
        assertEquals(-1, result.steps)
        assertEquals(-(ln(1.30f) - PINCH_STEP_THRESHOLD), result.residual, 1e-4f)
    }

    @Test
    fun `fingers apart zooms in (negative) and fingers together zooms out (positive)`() {
        assertTrue(accumulatePinch(0f, 1.5f).steps < 0)
        assertTrue(accumulatePinch(0f, 1f / 1.5f).steps > 0)
    }

    @Test
    fun `a single huge pinch can register several steps in one frame`() {
        val result = accumulatePinch(0f, 0.01f)
        assertTrue("expected several zoom-out steps, got ${result.steps}", result.steps >= 3)
        // ln(100) / 0.22 = 20.9...
        assertEquals(20, result.steps)
    }

    @Test
    fun `residual never reaches a threshold so a later small reversal cannot jump`() {
        val over = accumulatePinch(0f, 0.0001f)
        assertTrue(abs(over.residual) < PINCH_STEP_THRESHOLD)
        assertEquals(0, accumulatePinch(over.residual, 1.02f).steps)
        val apart = accumulatePinch(0f, 10_000f)
        assertTrue(abs(apart.residual) < PINCH_STEP_THRESHOLD)
    }

    @Test
    fun `many small frames add up to the same steps as one big frame`() {
        var residual = 0f
        var steps = 0
        repeat(100) {
            val r = accumulatePinch(residual, 0.99f)
            residual = r.residual
            steps += r.steps
        }
        val once = accumulatePinch(0f, Math.pow(0.99, 100.0).toFloat())
        assertEquals(once.steps, steps)
        assertEquals(once.residual, residual, 1e-3f)
    }

    @Test
    fun `the stepper carries the residual between frames and drops it on reset`() {
        val stepper = PinchStepper()
        assertEquals(0, stepper.feed(1f / 1.15f))
        assertEquals(1, stepper.feed(1f / 1.15f)) // ln(1.15)*2 = 0.28 > 0.22
        stepper.reset()
        assertEquals(0f, stepper.residual, 0f)
        assertEquals(0, stepper.feed(1f / 1.15f))
    }

    @Test(expected = IllegalArgumentException::class)
    fun `a zero scale factor is rejected -- it cannot come from a real gesture`() {
        accumulatePinch(0f, 0f)
    }

    @Test(expected = IllegalArgumentException::class)
    fun `an infinite scale factor is rejected rather than looping forever`() {
        accumulatePinch(0f, Float.POSITIVE_INFINITY)
    }

    @Test(expected = IllegalArgumentException::class)
    fun `a non-positive threshold is rejected`() {
        accumulatePinch(0f, 1.1f, threshold = 0f)
    }

    // ---- whole-gesture direction (Fotoz PinchDirectionTest) ----

    @Test
    fun `fingers moved together nets a negative log and means TOGETHER`() {
        assertEquals(PinchDirection.TOGETHER, resolvePinchDirection(ln(0.5f)))
    }

    @Test
    fun `fingers spread apart nets a positive log and means APART`() {
        assertEquals(PinchDirection.APART, resolvePinchDirection(ln(2f)))
    }

    @Test
    fun `a pinch too small to cross the threshold either way means nothing`() {
        assertNull(resolvePinchDirection(0f))
        assertNull(resolvePinchDirection(PINCH_STEP_THRESHOLD * 0.5f))
        assertNull(resolvePinchDirection(-PINCH_STEP_THRESHOLD * 0.5f))
    }

    @Test
    fun `crossing the threshold exactly counts in both directions`() {
        assertEquals(PinchDirection.APART, resolvePinchDirection(PINCH_STEP_THRESHOLD))
        assertEquals(PinchDirection.TOGETHER, resolvePinchDirection(-PINCH_STEP_THRESHOLD))
    }

    @Test
    fun `a custom threshold is honoured`() {
        assertNull(resolvePinchDirection(0.05f, threshold = 0.1f))
        assertEquals(PinchDirection.APART, resolvePinchDirection(0.2f, threshold = 0.1f))
        assertEquals(PinchDirection.TOGETHER, resolvePinchDirection(-0.2f, threshold = 0.1f))
    }

    // ---- the wheel ----

    @Test
    fun `scrolling down is fingers together and scrolling up is fingers apart`() {
        assertTrue(wheelScaleFactor(1f) < 1f)
        assertTrue(wheelScaleFactor(-1f) > 1f)
        assertEquals(1f, wheelScaleFactor(0f), 0f)
        assertEquals(-0.02f * 3f, ln(wheelScaleFactor(3f)), 1e-6f)
    }
}
