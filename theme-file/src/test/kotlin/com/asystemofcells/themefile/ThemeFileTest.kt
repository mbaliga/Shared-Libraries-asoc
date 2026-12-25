package com.asystemofcells.themefile

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ThemeFileTest {

    /** The cases web/theme-file runs too, so an app and a web page never disagree about a file. */
    private val cases: List<Map<*, *>> = run {
        val text = checkNotNull(javaClass.getResource("/theme-cases.json")).readText()
        (Json.read(text) as List<*>).map { it as Map<*, *> }
    }
    private val pond = cases.first()["text"] as String

    @Test
    fun `every shared case gives the answer it names`() {
        assertTrue("the shared cases were not found", cases.size > 40)
        for (case in cases) {
            val what = case["case"] as String
            val result = ThemeFile.parse(case["text"] as String)
            if ("reason" in case) {
                assertEquals(what, ThemeFile.Result.Invalid(case["reason"] as String, case["field"] as String?), result)
                continue
            }
            assertTrue("$what: $result", result is ThemeFile.Result.Valid)
            val theme = (result as ThemeFile.Result.Valid).theme
            assertEquals(what, case["name"], theme.name)
            assertEquals(what, case["hardToRead"], theme.hardToRead)
            for ((path, want) in (case["argb"] as? Map<*, *>).orEmpty()) {
                assertEquals("$what, $path", want, "#%08X".format(theme.colorAt(path as String)))
            }
        }
    }

    private fun ThemeFile.colorAt(path: String): Int {
        val half = if (path.startsWith("light.")) light else dark
        return when (path.substringAfter('.')) {
            "primary" -> half.primary
            "secondary" -> half.secondary
            "tertiary" -> half.tertiary
            "background" -> half.background
            "surface" -> half.surface
            "surfaceVariant" -> half.surfaceVariant
            "onBackground" -> half.onBackground
            "onSurface" -> half.onSurface
            else -> error("no colour called $path")
        }
    }

    @Test
    fun `each colour lands in its own place`() {
        val theme = checkNotNull(ThemeFile.parseOrNull(pond))
        val light = listOf(0x2F6B4F, 0x4F7A8C, 0x8A6D1F, 0xF5F8F4, 0xFFFFFF, 0xE6EDE6, 0x16201B, 0x16201B)
        assertEquals(light.map { it or OPAQUE }, theme.light.run {
            listOf(primary, secondary, tertiary, background, surface, surfaceVariant, onBackground, onSurface)
        })
    }

    @Test
    fun `a file too big to be a theme`() {
        val result = ThemeFile.parse(pond + " ".repeat(ThemeFile.MAX_BYTES))
        assertEquals(ThemeFile.Result.Invalid("This file is too big to be a theme.", null), result)
    }

    @Test
    fun `text that only nests is refused, not a crash`() {
        for (nest in listOf("[", "{\"a\":")) {
            val result = ThemeFile.parse(nest.repeat(10_000))
            assertTrue(result.toString(), result is ThemeFile.Result.Invalid)
        }
    }

    @Test
    fun `a stored value that no longer reads gives no theme`() {
        for (stored in listOf(null, "", " ", "{broken")) assertNull(ThemeFile.parseOrNull(stored))
        assertEquals("Pond", ThemeFile.parseOrNull(pond)?.name)
    }

    @Test
    fun `colour arithmetic`() {
        val black = 0xFF000000.toInt()
        val white = 0xFFFFFFFF.toInt()
        assertEquals(21.0, contrast(black, white), 0.001)
        assertEquals(black, mix(black, white, 0f))
        assertEquals(white, mix(black, white, 1f))
        assertEquals(0xFF808080.toInt(), mix(black, white, 0.5f))
        assertEquals(white, inkOn(0xFF1F3354.toInt()))
        assertEquals(0xFF111114.toInt(), inkOn(0xFF8FD9B0.toInt()))
    }
}
