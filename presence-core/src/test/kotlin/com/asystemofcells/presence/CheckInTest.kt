package com.asystemofcells.presence

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class CheckInTest {
    // A square of roughly 110 m a side; the numbers are arbitrary.
    private val office = Fence.Polygon(
        listOf(Point(10.0000, 20.0000), Point(10.0000, 20.0010), Point(10.0010, 20.0010), Point(10.0010, 20.0000)),
    )

    private fun fix(lat: Double, lng: Double, acc: Double = 5.0, at: Long = 0, mock: Boolean = false) = Fix(lat, lng, acc, at, mock)

    @Test fun insideAndFarOutside() {
        assertTrue(isInside(office, fix(10.0005, 20.0005)))
        assertFalse(isInside(office, fix(10.0100, 20.0005)))
    }

    @Test fun accuracyWidensTheFenceButNotWithoutLimit() {
        // About 55 m north of the top edge.
        assertFalse(isInside(office, fix(10.0015, 20.0005, acc = 10.0)))
        assertTrue(isInside(office, fix(10.0015, 20.0005, acc = 80.0)))
        // About 330 m out: a very vague fix still does not count.
        assertFalse(isInside(office, fix(10.0040, 20.0005, acc = 5000.0)))
    }

    @Test fun circleFence() {
        val gate = Fence.Circle(Point(10.0, 20.0), 50.0)
        assertTrue(isInside(gate, fix(10.0003, 20.0)))
        assertFalse(isInside(gate, fix(10.0020, 20.0)))
    }

    @Test fun flagsAreRaisedTogether() {
        val before = fix(10.0005, 20.0005, at = 0)
        val after = fix(10.5, 20.0005, at = 600_000, mock = true)
        assertEquals(
            setOf(Flag.CLOCK_SKEW, Flag.MOCK_LOCATION, Flag.OUTSIDE_FENCE, Flag.IMPOSSIBLE_TRAVEL),
            flags(after, office, before, serverNowEpochMillis = 1_200_000),
        )
    }

    @Test fun anOrdinaryCheckInHasNone() {
        val before = fix(10.0005, 20.0005, at = 0)
        assertEquals(emptySet<Flag>(), flags(fix(10.0006, 20.0004, at = 30_000), office, before, serverNowEpochMillis = 31_000))
    }

    @Test fun anOlderDeliveryIsNotComparedForTravel() {
        val later = fix(10.5, 20.0005, at = 600_000)
        assertFalse(Flag.IMPOSSIBLE_TRAVEL in flags(fix(10.0005, 20.0005, at = 0), null, later))
    }
}
