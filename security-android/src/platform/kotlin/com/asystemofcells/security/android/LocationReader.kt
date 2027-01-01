package com.asystemofcells.security.android

import android.annotation.SuppressLint
import android.content.Context
import android.content.pm.PackageManager
import android.location.Location
import android.location.LocationManager
import android.os.Build
import android.os.CancellationSignal
import android.os.Handler
import android.os.Looper
import androidx.core.content.ContextCompat
import androidx.core.location.LocationManagerCompat

/**
 * One location reading from Android's own location service (no Google Play services). The app must declare and
 * ask for the location permission first.
 */
object LocationReader {
    data class Fix(val lat: Double, val lng: Double, val accuracyM: Double, val atMillis: Long, val mock: Boolean)

    sealed class Reading {
        data class Got(val fix: Fix) : Reading()
        /** 'denied', 'timeout' or 'unavailable'. */
        data class Failed(val why: String) : Reading()
    }

    private fun has(context: Context, permission: String) =
        ContextCompat.checkSelfPermission(context, permission) == PackageManager.PERMISSION_GRANTED

    @SuppressLint("MissingPermission") // checked just above each use
    fun read(context: Context, highAccuracy: Boolean = true, timeoutMillis: Long = 10_000, done: (Reading) -> Unit) {
        val fine = has(context, android.Manifest.permission.ACCESS_FINE_LOCATION)
        if (!fine && !has(context, android.Manifest.permission.ACCESS_COARSE_LOCATION)) return done(Reading.Failed("denied"))
        val manager = context.getSystemService(LocationManager::class.java)
        // Android 12 has one fused provider. Before that GPS and network are asked together, because GPS alone
        // often gets nothing indoors.
        val enabled = { name: String -> runCatching { manager.isProviderEnabled(name) }.getOrDefault(false) }
        val providers = if (Build.VERSION.SDK_INT >= 31 && enabled(LocationManager.FUSED_PROVIDER)) {
            listOf(LocationManager.FUSED_PROVIDER)
        } else {
            listOfNotNull(LocationManager.GPS_PROVIDER.takeIf { highAccuracy && fine }, LocationManager.NETWORK_PROVIDER).filter(enabled)
        }
        if (providers.isEmpty()) return done(Reading.Failed("unavailable"))

        val cancel = CancellationSignal()
        val main = Handler(Looper.getMainLooper())
        var finished = false
        var waiting = providers.size
        fun finish(reading: Reading) {
            if (finished) return
            finished = true
            cancel.cancel()
            done(reading)
        }
        val giveUp = Runnable { finish(Reading.Failed("timeout")) }
        main.postDelayed(giveUp, timeoutMillis)
        try {
            for (provider in providers) {
                LocationManagerCompat.getCurrentLocation(manager, provider, cancel, ContextCompat.getMainExecutor(context)) { location: Location? ->
                    waiting--
                    if (location != null || waiting == 0) {
                        main.removeCallbacks(giveUp)
                        finish(if (location == null) Reading.Failed("unavailable") else Reading.Got(fixOf(location)))
                    }
                }
            }
        } catch (_: SecurityException) {
            main.removeCallbacks(giveUp)
            finish(Reading.Failed("denied"))
        }
    }

    @Suppress("DEPRECATION")
    private fun fixOf(l: Location) = Fix(
        l.latitude,
        l.longitude,
        if (l.hasAccuracy()) l.accuracy.toDouble() else 1_000_000.0,
        l.time,
        // Says whether Android knows the fix came from a mock provider. A rooted phone can hide that.
        if (Build.VERSION.SDK_INT >= 31) l.isMock else l.isFromMockProvider,
    )
}
