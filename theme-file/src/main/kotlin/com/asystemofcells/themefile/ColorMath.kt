package com.asystemofcells.themefile

internal const val OPAQUE = 0xFF shl 24

/** [amount] of [top] over [bottom], both taken as opaque. For the in-between tones a theme file leaves out. */
fun mix(bottom: Int, top: Int, amount: Float): Int {
    fun channel(shift: Int): Int {
        val b = bottom ushr shift and 0xFF
        val t = top ushr shift and 0xFF
        return (b + (t - b) * amount + 0.5f).toInt().coerceIn(0, 255)
    }
    return OPAQUE or (channel(16) shl 16) or (channel(8) shl 8) or channel(0)
}

/** Relative luminance as WCAG defines it, 0 for black to 1 for white. Alpha is ignored. */
fun luminance(color: Int): Double {
    fun linear(shift: Int): Double {
        val c = (color ushr shift and 0xFF) / 255.0
        return if (c <= 0.03928) c / 12.92 else Math.pow((c + 0.055) / 1.055, 2.4)
    }
    return 0.2126 * linear(16) + 0.7152 * linear(8) + 0.0722 * linear(0)
}

/** WCAG contrast, 1 for the same colour to 21 for black on white. Alpha is ignored. */
fun contrast(a: Int, b: Int): Double {
    val la = luminance(a)
    val lb = luminance(b)
    return (maxOf(la, lb) + 0.05) / (minOf(la, lb) + 0.05)
}

/** Near-black or white, whichever reads better on [fill]. */
fun inkOn(fill: Int): Int {
    val dark = 0xFF111114.toInt()
    val white = 0xFFFFFFFF.toInt()
    return if (contrast(dark, fill) >= contrast(white, fill)) dark else white
}
