package com.asystemofcells.themefile

/**
 * A theme made outside the app: one colour file that works in every asoc app. The format is
 * documented at https://asystemofcells.dev/themes/.
 *
 * ```
 * { "version": 1, "name": "Pond", "colors": {
 *     "light": { "primary": "#2F6B4F", "secondary": …, "tertiary": …, "background": …, "surface": …,
 *                "surfaceVariant": …, "onBackground": …, "onSurface": … },
 *     "dark":  { the same eight } } }
 * ```
 *
 * Colours are `#RRGGBB` or `#AARRGGBB`. Fields this version does not know are left alone, so a
 * file may carry an author or a licence.
 */
data class ThemeFile(val name: String, val light: ThemeColors, val dark: ThemeColors) {

    /** True when the file's own text is hard to read on its own grounds, in either half. */
    val hardToRead: Boolean
        get() = listOf(light, dark).any {
            contrast(it.onBackground, it.background) < READABLE || contrast(it.onSurface, it.surface) < READABLE
        }

    sealed interface Result {
        data class Valid(val theme: ThemeFile) : Result

        /**
         * [reason] is one plain English sentence that names what is wrong, so the person can fix
         * that one thing. [field] is the same place as a path, like `colors.dark.primary`, for an
         * app that writes its own sentence in another language. It is null when the text is not
         * JSON at all.
         */
        data class Invalid(val reason: String, val field: String?) : Result
    }

    companion object {
        const val VERSION = 1

        /**
         * Far more than eight colours twice need; anything larger is not a theme. Stop reading a
         * picked file here instead of loading all of it. [parse] refuses longer text as well.
         */
        const val MAX_BYTES = 64 * 1024

        /** WCAG AA for body text. */
        const val READABLE = 4.5

        private const val MAX_NAME = 80

        /** Never throws: every way a file can be wrong comes back as [Result.Invalid]. */
        fun parse(raw: String): Result = try {
            Result.Valid(read(raw))
        } catch (e: Refused) {
            Result.Invalid(e.reason, e.field)
        } catch (_: JsonProblem) {
            Result.Invalid("This isn't a theme file. It should be JSON.", null)
        }

        /** The theme in [raw], or null: for a stored value, where there is nobody to tell why. */
        fun parseOrNull(raw: String?): ThemeFile? =
            raw?.takeIf { it.isNotBlank() }?.let { (parse(it) as? Result.Valid)?.theme }

        private class Refused(val reason: String, val field: String?) : Exception(reason)

        private val HEX = Regex("#([0-9A-Fa-f]{6}|[0-9A-Fa-f]{8})")

        private fun read(raw: String): ThemeFile {
            if (raw.length > MAX_BYTES) throw Refused("This file is too big to be a theme.", null)
            // Some Windows editors put a byte order mark in front.
            val root = Json.read(raw.removePrefix("\uFEFF")) as? Map<*, *>
                ?: throw Refused("This isn't a theme file. It should be one JSON object.", null)

            if (!root.containsKey("version")) throw missing("version")
            val version = root["version"] as? Double
            if (version != VERSION.toDouble()) throw Refused(wrongVersion(version), "version")

            val name = (root["name"] as? String)?.trim().orEmpty()
            if (name.isEmpty()) throw missing("name")
            val colors = root["colors"] as? Map<*, *> ?: throw missing("colors")
            return ThemeFile(shorten(name), half(colors, "light"), half(colors, "dark"))
        }

        private fun wrongVersion(version: Double?): String =
            if (version != null && version == Math.rint(version) && Math.abs(version) < 1e9) {
                "This file is version ${version.toLong()}. This app reads version $VERSION."
            } else {
                "\"version\" should be the number $VERSION."
            }

        private fun missing(field: String) = Refused("\"$field\" is missing.", field)

        /** Cuts a long name without leaving half an emoji at the end. */
        private fun shorten(text: String, most: Int = MAX_NAME): String {
            val cut = text.take(most)
            return if (cut.length < text.length && cut.last().isHighSurrogate()) cut.dropLast(1) else cut
        }

        private fun half(colors: Map<*, *>, half: String): ThemeColors {
            val values = colors[half] as? Map<*, *> ?: throw missing("colors.$half")
            fun color(key: String): Int {
                val field = "colors.$half.$key"
                val value = values[key] ?: throw missing(field)
                if (value !is String) throw Refused("\"$field\" should be text like \"#2F6B4F\".", field)
                if (!HEX.matches(value)) {
                    throw Refused("\"$field\" is \"${shorten(value, 20)}\". Write it as #RRGGBB.", field)
                }
                val digits = value.drop(1)
                return if (digits.length == 6) digits.toInt(16) or OPAQUE else digits.toLong(16).toInt()
            }
            return ThemeColors(
                primary = color("primary"),
                secondary = color("secondary"),
                tertiary = color("tertiary"),
                // What everything else is drawn on can't be see-through.
                background = color("background") or OPAQUE,
                surface = color("surface") or OPAQUE,
                surfaceVariant = color("surfaceVariant") or OPAQUE,
                onBackground = color("onBackground"),
                onSurface = color("onSurface"),
            )
        }
    }
}

/** One half of a [ThemeFile]: its eight colours, as ARGB. */
data class ThemeColors(
    val primary: Int,
    val secondary: Int,
    val tertiary: Int,
    val background: Int,
    val surface: Int,
    val surfaceVariant: Int,
    val onBackground: Int,
    val onSurface: Int,
)
