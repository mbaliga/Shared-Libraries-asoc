package com.asystemofcells.presence

import kotlin.math.PI
import kotlin.math.asin
import kotlin.math.cos
import kotlin.math.hypot
import kotlin.math.sin
import kotlin.math.sqrt

/**
 * Check-in rules, carried over from the migrant-worker welfare platform's shift check-in (there: PostGIS plus `ShiftRules`).
 * Written as plain functions so a phone can apply them offline and a server can apply them again.
 *
 * A flagged check-in is ACCEPTED and flagged. These rules never refuse one; a person looks at the flag.
 */
data class Fix(
    val lat: Double,
    val lng: Double,
    val accuracyM: Double,
    val deviceAtEpochMillis: Long,
    val mockLocation: Boolean = false,
)

data class Point(val lat: Double, val lng: Double)

sealed class Fence {
    data class Circle(val centre: Point, val radiusM: Double) : Fence()

    /** Corners in order; the last joins back to the first. Meant for a site, not a region: it is flattened locally. */
    data class Polygon(val corners: List<Point>) : Fence() {
        init { require(corners.size >= 3) { "A fence needs at least three corners" } }
    }
}

enum class Flag { CLOCK_SKEW, MOCK_LOCATION, OUTSIDE_FENCE, IMPOSSIBLE_TRAVEL }

data class Thresholds(
    val clockSkewMillis: Long = 5 * 60_000L,
    /** Raise this, or switch the flag off, for people who fly between check-ins. */
    val maxSpeedKmh: Double = 120.0,
    val minTravelIntervalMillis: Long = 60_000L,
    /** The reported accuracy widens the fence by at most this much. */
    val maxAccuracyBufferM: Double = 100.0,
)

private const val EARTH_M = 6_371_008.8
private fun rad(deg: Double) = deg * PI / 180

fun distanceM(a: Point, b: Point): Double {
    val dLat = rad(b.lat - a.lat)
    val dLng = rad(b.lng - a.lng)
    val h = sin(dLat / 2) * sin(dLat / 2) + cos(rad(a.lat)) * cos(rad(b.lat)) * sin(dLng / 2) * sin(dLng / 2)
    return 2 * EARTH_M * asin(sqrt(h.coerceIn(0.0, 1.0)))
}

/** Inside the fence, or within the fix's accuracy (capped) of it. */
fun isInside(fence: Fence, fix: Fix, thresholds: Thresholds = Thresholds()): Boolean {
    val buffer = fix.accuracyM.coerceIn(0.0, thresholds.maxAccuracyBufferM)
    return when (fence) {
        is Fence.Circle -> distanceM(fence.centre, Point(fix.lat, fix.lng)) <= fence.radiusM + buffer
        is Fence.Polygon -> {
            // Metres east and north of the fix, which therefore sits at the origin.
            val xy = fence.corners.map { rad(it.lng - fix.lng) * EARTH_M * cos(rad(fix.lat)) to rad(it.lat - fix.lat) * EARTH_M }
            var inside = false
            var nearest = Double.MAX_VALUE
            for (i in xy.indices) {
                val (ax, ay) = xy[i]
                val (bx, by) = xy[(i + 1) % xy.size]
                if ((ay > 0) != (by > 0) && ax + (0 - ay) / (by - ay) * (bx - ax) > 0) inside = !inside
                val dx = bx - ax
                val dy = by - ay
                val length = dx * dx + dy * dy
                val t = if (length == 0.0) 0.0 else (-(ax * dx + ay * dy) / length).coerceIn(0.0, 1.0)
                nearest = minOf(nearest, hypot(ax + t * dx, ay + t * dy))
            }
            inside || nearest <= buffer
        }
    }
}

/** Speed needed between two fixes, after giving both fixes the benefit of their accuracy. */
fun impliedSpeedKmh(previous: Fix, now: Fix, thresholds: Thresholds = Thresholds()): Double {
    val metres = (distanceM(Point(previous.lat, previous.lng), Point(now.lat, now.lng)) - previous.accuracyM - now.accuracyM).coerceAtLeast(0.0)
    val millis = maxOf(now.deviceAtEpochMillis - previous.deviceAtEpochMillis, thresholds.minTravelIntervalMillis)
    return metres * 3600.0 / millis
}

/**
 * The flags for one check-in or check-out.
 *
 * @param fence null when the place has none.
 * @param previous the person's latest earlier fix; a fix delivered out of order is not compared.
 * @param serverNowEpochMillis null while offline: the clock is then checked when the event reaches the server.
 */
fun flags(
    fix: Fix,
    fence: Fence?,
    previous: Fix? = null,
    serverNowEpochMillis: Long? = null,
    thresholds: Thresholds = Thresholds(),
): Set<Flag> = buildSet {
    if (serverNowEpochMillis != null && kotlin.math.abs(serverNowEpochMillis - fix.deviceAtEpochMillis) > thresholds.clockSkewMillis) add(Flag.CLOCK_SKEW)
    if (fix.mockLocation) add(Flag.MOCK_LOCATION)
    if (fence != null && !isInside(fence, fix, thresholds)) add(Flag.OUTSIDE_FENCE)
    if (previous != null && previous.deviceAtEpochMillis <= fix.deviceAtEpochMillis &&
        impliedSpeedKmh(previous, fix, thresholds) > thresholds.maxSpeedKmh
    ) add(Flag.IMPOSSIBLE_TRAVEL)
}
