package com.asystemofcells.security

import com.asystemofcells.presence.Fence
import com.asystemofcells.presence.Fix
import com.asystemofcells.presence.Flag
import com.asystemofcells.presence.Point
import com.asystemofcells.presence.Thresholds
import com.asystemofcells.presence.distanceM
import com.asystemofcells.presence.flags
import kotlin.math.PI
import kotlin.math.cos
import kotlin.math.hypot

enum class Action { ALLOW, FLAG, BLOCK }

/** A place a person may be, and what happens when they cannot be shown to be at it. */
data class Site(val id: String, val fence: Fence, val outside: Action = Action.FLAG) {
    init {
        require(id.isNotEmpty()) { "A site needs an id" }
        require(outside != Action.ALLOW) { "Site $id: outside must flag or block" }
        fun ok(p: Point) = p.lat.isFinite() && p.lng.isFinite() && kotlin.math.abs(p.lat) <= 90 && kotlin.math.abs(p.lng) <= 180
        val good = when (fence) {
            is Fence.Circle -> ok(fence.centre) && fence.radiusM.isFinite() && fence.radiusM > 0
            is Fence.Polygon -> fence.corners.all(::ok)
        }
        require(good) { "Site $id: the fence is not a usable circle or polygon" }
    }
}

enum class LocationFlag {
    DENIED, TIMEOUT, UNSUPPORTED, UNAVAILABLE, MOCK_LOCATION, INACCURATE, STALE, OUTSIDE_FENCE, CLOCK_SKEW, IMPOSSIBLE_TRAVEL
}

/** What the phone gave: a fix, or why there is none. */
sealed class Reading {
    data class Got(val fix: Fix) : Reading()
    data class Failed(val why: LocationFlag) : Reading()
}

data class Limits(
    /** A fix vaguer than this cannot show where anyone is. */
    val maxAccuracyM: Double = 150.0,
    val maxAgeMillis: Long = 2 * 60_000L,
    val thresholds: Thresholds = Thresholds(),
)

data class LocationResult(val action: Action, val flags: List<LocationFlag>, val siteId: String?)

/**
 * The same rule as `judgeLocation` in web/security-kit/fence.js. No fix, or a vague, old or mocked one, is treated
 * like being outside, with the expected site's action or else the strictest of all sites. Speed and clock problems
 * only flag. [onProblem] can override the action for a flag.
 */
fun judgeLocation(
    reading: Reading,
    sites: List<Site>,
    nowMillis: Long,
    siteId: String? = null,
    previous: Fix? = null,
    serverNowMillis: Long? = null,
    onProblem: Map<LocationFlag, Action> = emptyMap(),
    limits: Limits = Limits(),
): LocationResult {
    require(sites.isNotEmpty()) { "A location rule needs at least one site" }
    require(sites.map { it.id }.toSet().size == sites.size) { "Site ids must be different" }
    val pool = if (siteId == null) sites else listOf(requireNotNull(sites.find { it.id == siteId }) { "No site $siteId" })
    val strict = if (pool.any { it.outside == Action.BLOCK }) Action.BLOCK else Action.FLAG
    val found = mutableListOf<LocationFlag>()
    var at: String? = null

    when (reading) {
        is Reading.Failed -> found += reading.why
        is Reading.Got -> {
            val fix = reading.fix
            if (!fix.lat.isFinite() || !fix.lng.isFinite() || kotlin.math.abs(fix.lat) > 90 || kotlin.math.abs(fix.lng) > 180) {
                found += LocationFlag.UNAVAILABLE
            } else {
                if (fix.mockLocation) found += LocationFlag.MOCK_LOCATION
                if (!fix.accuracyM.isFinite() || fix.accuracyM < 0 || fix.accuracyM > limits.maxAccuracyM) found += LocationFlag.INACCURATE
                // Too old, or dated ahead of the clock.
                val age = nowMillis - fix.deviceAtEpochMillis
                if (age > limits.maxAgeMillis || -age > limits.thresholds.clockSkewMillis) found += LocationFlag.STALE
                // Of the sites the fix is within reach of, the nearest; ties go to the first listed.
                at = pool.filter { Flag.OUTSIDE_FENCE !in flags(fix, it.fence, thresholds = limits.thresholds) }
                    .minByOrNull { metresOutside(it.fence, fix) }?.id
                if (at == null) found += LocationFlag.OUTSIDE_FENCE
                // Clock and speed come from presence-core, with no fence so it is not counted twice.
                val other = flags(fix, fence = null, previous = previous, serverNowEpochMillis = serverNowMillis, thresholds = limits.thresholds)
                if (Flag.CLOCK_SKEW in other) found += LocationFlag.CLOCK_SKEW
                if (Flag.IMPOSSIBLE_TRAVEL in other) found += LocationFlag.IMPOSSIBLE_TRAVEL
            }
        }
    }

    val soft = setOf(LocationFlag.CLOCK_SKEW, LocationFlag.IMPOSSIBLE_TRAVEL)
    val action = found.map { onProblem[it] ?: if (it in soft) Action.FLAG else strict }.maxOrNull() ?: Action.ALLOW
    return LocationResult(action, found, at)
}

/** Metres from the fix to the fence, 0 when inside. As metresOutside in fence.js; only used to rank sites. */
private fun metresOutside(fence: Fence, fix: Fix): Double = when (fence) {
    is Fence.Circle -> maxOf(0.0, distanceM(fence.centre, Point(fix.lat, fix.lng)) - fence.radiusM)
    is Fence.Polygon -> {
        val earth = 6_371_008.8
        fun rad(d: Double) = d * PI / 180
        val xy = fence.corners.map { rad(it.lng - fix.lng) * earth * cos(rad(fix.lat)) to rad(it.lat - fix.lat) * earth }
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
        if (inside) 0.0 else nearest
    }
}

/** Convenience for a circle site. */
fun circleSite(id: String, lat: Double, lng: Double, radiusM: Double, outside: Action = Action.FLAG) =
    Site(id, Fence.Circle(Point(lat, lng), radiusM), outside)
