package com.asystemofcells.voicefill

import com.asystemofcells.form.Check
import com.asystemofcells.form.Checked
import com.asystemofcells.form.Field
import com.asystemofcells.form.FieldType
import com.asystemofcells.form.Values
import java.math.BigDecimal
import java.time.LocalDate

/**
 * Turns what a speech recogniser heard into the value a field stores. English number words, and digits in any script.
 * Text in any language passes through as it was heard.
 */
object SpokenValues {
    fun parse(field: Field, heard: String, today: LocalDate): Checked {
        val text = Values.asciiDigits(heard).trim()
        val said = when {
            field.check != Check.NONE -> spelled(text)
            else -> when (field.type) {
                FieldType.NUMBER -> number(text)?.toPlainString() ?: text
                FieldType.MONEY -> number(text.replace(MONEY_WORDS, " "))?.toPlainString() ?: text
                FieldType.DATE -> date(text, today)?.toString() ?: text
                FieldType.PHONE -> (if (text.startsWith("+") || text.lowercase().startsWith("plus")) "+" else "") + digits(text)
                FieldType.EMAIL -> email(text)
                FieldType.CHOICE -> field.choices.singleOrNull { tokens(it) == tokens(text) }
                    ?: field.choices.singleOrNull { choice -> tokens(text).windowed(tokens(choice).size).any { it == tokens(choice) } } ?: text
                FieldType.YES_NO -> yesOrNo(text)?.let { if (it) "yes" else "no" } ?: text
                else -> text
            }
        }
        return Values.check(field, said)
    }

    /** True for a clear yes, false for a clear no, null for anything else, such as "yes, no, wait". */
    fun yesOrNo(heard: String): Boolean? {
        val words = tokens(heard).toSet()
        val yes = words.any { it in YES }
        val no = words.any { it in NO }
        return if (yes == no) null else yes
    }

    /** "two lakh fifty thousand", "12.5 lakh" or "1,20,000", or null when any word isn't part of a number. */
    fun number(text: String): BigDecimal? {
        val words = tokens(text.replace(Regex("(?<=\\d),(?=\\d)"), ""), keepPoint = true).filter { it != "and" }
        if (words.isEmpty()) return null
        var total = BigDecimal.ZERO
        var part: BigDecimal? = null
        var lastScale: BigDecimal? = null
        var i = 0
        while (i < words.size) {
            val word = words[i]
            val small = SMALL[word]
            val tens = TENS[word]
            val scale = SCALES[word]
            when {
                word == "hundred" -> part = (part ?: BigDecimal.ONE) * BigDecimal(100)
                scale != null -> {
                    // "two thousand three lakh" isn't an amount anybody means.
                    if (lastScale != null && scale >= lastScale) return null
                    total += (part ?: BigDecimal.ONE) * scale
                    part = null
                    lastScale = scale
                }
                word == "point" -> {
                    val after = words.drop(i + 1).takeWhile { it in SMALL && SMALL.getValue(it) < 10 || it.length == 1 && it[0].isDigit() }
                    if (after.isEmpty()) return null
                    part = (part ?: BigDecimal.ZERO) + BigDecimal("0." + after.joinToString("") { (SMALL[it] ?: it).toString() })
                    i += after.size
                }
                word[0].isDigit() -> {
                    if (part != null && !fits(part, word)) return null
                    part = (part ?: BigDecimal.ZERO) + (word.toBigDecimalOrNull() ?: return null)
                }
                small != null -> {
                    // "nine eight" is digits being read out, not a number.
                    if (part != null && (part.remainder(if (small < 10) BigDecimal.TEN else BigDecimal(100)).signum() != 0)) return null
                    part = (part ?: BigDecimal.ZERO) + BigDecimal(small)
                }
                tens != null -> {
                    if (part != null && part.remainder(BigDecimal(100)).signum() != 0) return null
                    part = (part ?: BigDecimal.ZERO) + BigDecimal(tens)
                }
                else -> return null
            }
            i++
        }
        return (total + (part ?: BigDecimal.ZERO)).stripTrailingZeros()
    }

    /** After "one hundred", "20" adds up to 120. After "20", "30" doesn't. */
    private fun fits(part: BigDecimal, next: String) = part.signum() != 0 && part.remainder(BigDecimal.TEN.pow(next.length)).signum() == 0

    /** "nine eight double seven" as 9877. Words that aren't digits are left out. */
    fun digits(text: String): String = buildString {
        var times = 1
        tokens(text).forEach { word ->
            when {
                word == "double" -> times = 2
                word == "triple" -> times = 3
                else -> {
                    val said = if (word.all(Char::isDigit)) word else SMALL[word]?.takeIf { it < 10 }?.toString() ?: ZEROS[word] ?: ""
                    if (said.isNotEmpty()) append(if (times > 1) said.take(1).repeat(times) + said.drop(1) else said)
                    times = 1
                }
            }
        }
    }

    /** "5 March 2027", "the fifth of March twenty twenty seven", "today" or "tomorrow". */
    fun date(text: String, today: LocalDate): LocalDate? {
        when (tokens(text).joinToString(" ")) {
            "today" -> return today
            "tomorrow" -> return today.plusDays(1)
            "yesterday" -> return today.minusDays(1)
        }
        Values.date(text)?.let { return it }
        val words = tokens(text).filter { it != "of" && it != "the" }
        val at = words.indexOfFirst { month(it) != null }
        if (at < 0) return null
        val before = words.take(at)
        val after = words.drop(at + 1)
        // "March 5 2027" says the day after the month.
        val dayWords = before.ifEmpty { after.take(if (after.size > 1 && after[0] in TENS && (ORDINALS[after[1]] ?: 10) < 10) 2 else 1) }
        val yearWords = if (before.isEmpty()) after.drop(dayWords.size) else after
        val day = day(dayWords) ?: return null
        val year = year(yearWords) ?: return null
        return runCatching { LocalDate.of(year, month(words[at])!!, day) }.getOrNull()
    }

    private fun day(words: List<String>): Int? = when {
        words.isEmpty() -> null
        words.size == 1 -> words[0].removeSuffix("st").removeSuffix("nd").removeSuffix("rd").removeSuffix("th").toIntOrNull() ?: ORDINALS[words[0]] ?: number(words[0])?.toInt()
        words.size == 2 && words[0] in TENS && words[1] in ORDINALS -> TENS.getValue(words[0]) + ORDINALS.getValue(words[1])
        else -> number(words.joinToString(" "))?.toInt()
    }

    private fun year(words: List<String>): Int? {
        if (words.isEmpty()) return null
        val whole = number(words.joinToString(" "))?.toInt()
        if (whole != null && whole in 1900..2199) return whole
        // "twenty twenty seven", "nineteen ninety"
        val century = number(words[0])?.toInt()?.takeIf { it == 19 || it == 20 } ?: return null
        val rest = number(words.drop(1).joinToString(" "))?.toInt()?.takeIf { it in 10..99 } ?: return null
        return century * 100 + rest
    }

    private fun month(word: String): Int? =
        if (word.length < 3) null else MONTHS.indexOfFirst { it == word || it.take(3) == word || word == "sept" && it == "september" }.takeIf { it >= 0 }?.plus(1)

    private fun email(text: String): String {
        val words = text.lowercase().split(Regex("\\s+")).map { EMAIL_WORDS[it] ?: SMALL[it]?.takeIf { n -> n < 10 }?.toString() ?: it }
        return words.joinToString("").trimEnd('.')
    }

    /** "A B C D E one two three four F" as ABCDE1234F, with "dash" as a hyphen. */
    private fun spelled(text: String): String {
        var times = 1
        return buildString {
            text.lowercase().split(Regex("[\\s,]+")).filter { it.isNotEmpty() }.forEach { word ->
                when (word) {
                    "double" -> times = 2
                    "triple" -> times = 3
                    else -> {
                        val said = when {
                            word == "dash" || word == "hyphen" -> "-"
                            else -> SMALL[word]?.takeIf { it < 10 }?.toString() ?: ZEROS[word]?.takeIf { word != "o" } ?: word
                        }
                        append(said.take(1).repeat(times) + said.drop(1))
                        times = 1
                    }
                }
            }
        }
    }

    internal fun tokens(text: String, keepPoint: Boolean = false): List<String> =
        text.lowercase().split(Regex(if (keepPoint) "[^\\p{L}\\p{M}\\p{N}.]+" else "[^\\p{L}\\p{M}\\p{N}]+")).map { it.trim('.') }.filter { it.isNotEmpty() }

    private val MONEY_WORDS = Regex("(?i)₹|\\b(rs\\.?|inr|rupees?|only)(?=\\s|$)")
    private val YES = setOf("yes", "yeah", "yep", "correct", "right", "ok", "okay")
    private val NO = setOf("no", "nope", "wrong", "incorrect", "not")
    private val ZEROS = mapOf("oh" to "0", "o" to "0", "nil" to "0")
    private val SMALL = listOf(
        "zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve", "thirteen",
        "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen",
    ).withIndex().associate { (i, word) -> word to i }
    private val TENS = listOf("twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety").withIndex().associate { (i, word) -> word to (i + 2) * 10 }
    private val SCALES = mapOf(
        "thousand" to BigDecimal(1_000), "lakh" to BigDecimal(100_000), "lakhs" to BigDecimal(100_000), "lac" to BigDecimal(100_000),
        "crore" to BigDecimal(10_000_000), "crores" to BigDecimal(10_000_000),
    )
    private val ORDINALS = listOf(
        "first", "second", "third", "fourth", "fifth", "sixth", "seventh", "eighth", "ninth", "tenth", "eleventh", "twelfth", "thirteenth",
        "fourteenth", "fifteenth", "sixteenth", "seventeenth", "eighteenth", "nineteenth", "twentieth",
    ).withIndex().associate { (i, word) -> word to i + 1 } + ("thirtieth" to 30)
    private val MONTHS = listOf(
        "january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december",
    )
    private val EMAIL_WORDS = mapOf("at" to "@", "dot" to ".", "underscore" to "_", "dash" to "-", "hyphen" to "-")
}
