package com.asystemofcells.security

import kotlin.math.sqrt

/**
 * Face and voice templates: short lists of numbers made by a model. A threshold belongs to one model.
 * Nothing here runs a model; the host does that and hands the numbers in.
 */
enum class Model(val id: String, val size: Int, val maxDistance: Float, private val cosine: Boolean) {
    FACE("dlib-resnet-v1", 128, 0.45f, false),
    VOICE("resemblyzer-ge2e-0.1.4", 256, 0.2f, true);

    private fun distance(a: FloatArray, b: FloatArray): Float {
        var sum = 0.0
        if (!cosine) {
            for (i in a.indices) sum += (a[i] - b[i]).toDouble() * (a[i] - b[i])
            return sqrt(sum).toFloat()
        }
        var na = 0.0
        var nb = 0.0
        for (i in a.indices) {
            sum += a[i].toDouble() * b[i]
            na += a[i].toDouble() * a[i]
            nb += b[i].toDouble() * b[i]
        }
        return if (na > 0 && nb > 0) (1 - sum / sqrt(na * nb)).toFloat() else 2f
    }

    private fun check(e: FloatArray) = require(e.size == size && e.all { it.isFinite() }) { "Not a $id template" }

    fun matches(templates: List<FloatArray>, probe: FloatArray): Boolean {
        check(probe)
        templates.forEach(::check)
        return templates.isNotEmpty() && templates.map { distance(it, probe) }.average() <= maxDistance
    }

    /** Every sample close to every other, so one enrolment cannot hold two people. */
    fun consistent(samples: List<FloatArray>): Boolean {
        samples.forEach(::check)
        return samples.indices.all { i -> (i + 1 until samples.size).all { j -> distance(samples[i], samples[j]) <= maxDistance } }
    }
}
