package com.asystemofcells.form

import java.math.BigDecimal
import java.time.LocalDate
import java.time.format.DateTimeFormatter
import java.time.format.DateTimeFormatterBuilder
import java.time.format.ResolverStyle
import java.util.Locale

/** The outcome of checking one answer. */
sealed interface Checked {
    /** [value] is the form it is stored in: ISO for a date, plain digits for money and numbers. */
    data class Good(val value: String) : Checked

    /** [reason] is a sentence for the person. */
    data class Bad(val reason: String) : Checked
}

/** Checks an answer against its field, and puts it in the one form it is stored in. */
object Values {
    private val DATES = listOf(
        "uuuu-MM-dd", "d/M/uuuu", "d-M-uuuu", "d.M.uuuu", "d MMM uuuu", "d MMMM uuuu", "d-MMM-uuuu", "MMM d uuuu", "MMMM d uuuu",
    ).map {
        DateTimeFormatterBuilder().parseCaseInsensitive().appendPattern(it).toFormatter(Locale.ENGLISH)
            .withResolverStyle(ResolverStyle.STRICT)
    }

    fun check(field: Field, raw: String): Checked {
        val text = raw.trim().replace(Regex("\\s+"), " ")
        if (text.isEmpty()) return Checked.Bad("${field.label} is empty.")
        val typed = when (field.type) {
            FieldType.TEXT -> Checked.Good(text)
            FieldType.NUMBER -> number(text)?.let { Checked.Good(it) } ?: Checked.Bad("${field.label} should be a number.")
            FieldType.MONEY -> money(text)?.let { Checked.Good(it) } ?: Checked.Bad("${field.label} should be an amount in rupees.")
            FieldType.DATE -> date(text)?.let { Checked.Good(it.toString()) } ?: Checked.Bad("${field.label} should be a date, day first.")
            FieldType.EMAIL -> if (EMAIL.matches(text)) Checked.Good(text) else Checked.Bad("${field.label} doesn't look like an email address.")
            FieldType.PHONE -> phone(text)?.let { Checked.Good(it) } ?: Checked.Bad("${field.label} doesn't look like a phone number.")
            FieldType.CHOICE -> field.choices.firstOrNull { it.equals(text, ignoreCase = true) }?.let { Checked.Good(it) }
                ?: Checked.Bad("${field.label} should be one of: ${field.choices.joinToString()}.")
            FieldType.YES_NO -> when (text.lowercase()) {
                "yes", "y", "true" -> Checked.Good("yes")
                "no", "n", "false" -> Checked.Good("no")
                else -> Checked.Bad("${field.label} should be yes or no.")
            }
            FieldType.DECLARATION, FieldType.SIGNATURE -> Checked.Bad("${field.label} is for the person to complete.")
        }
        return if (typed is Checked.Good) format(field, typed.value) else typed
    }

    /** Day first, as India writes it. A two-digit year is refused, because it can be read two ways. */
    fun date(text: String): LocalDate? {
        val plain = asciiDigits(text).replace(",", " ").replace(Regex("(?i)(\\d)(st|nd|rd|th)\\b"), "$1").replace(Regex("\\s+"), " ").trim()
        return DATES.firstNotNullOfOrNull { parse(plain, it) }
    }

    private fun parse(text: String, format: DateTimeFormatter): LocalDate? = runCatching { LocalDate.parse(text, format) }.getOrNull()

    /** "₹ 1,20,000", "Rs. 1.2 lakh" and "3 crore" as plain rupees, or null. */
    fun money(text: String): String? {
        val m = MONEY.matchEntire(asciiDigits(text).trim()) ?: return null
        val amount = plainNumber(m.groupValues[1]) ?: return null
        val times = when (m.groupValues[2].lowercase().trimEnd('s', '.')) {
            "" -> BigDecimal.ONE
            "lakh", "lac" -> BigDecimal(100_000)
            "crore", "cr" -> BigDecimal(10_000_000)
            else -> return null
        }
        return (amount * times).stripTrailingZeros().toPlainString()
    }

    fun number(text: String): String? = plainNumber(asciiDigits(text).trim())?.stripTrailingZeros()?.toPlainString()

    private fun plainNumber(text: String): BigDecimal? =
        if (NUMBER.matches(text)) text.replace(",", "").toBigDecimalOrNull() else null

    /** An Indian mobile or landline as ten digits, or a foreign number with its plus sign. */
    private fun phone(text: String): String? {
        val plain = asciiDigits(text)
        if (!plain.all { it.isDigit() || it in "+-() ." }) return null
        val digits = plain.filter { it.isDigit() }
        return when {
            plain.startsWith("+") && !digits.startsWith("91") -> if (digits.length in 7..15) "+$digits" else null
            digits.length == 12 && digits.startsWith("91") -> digits.drop(2)
            digits.length == 11 && digits.startsWith("0") -> digits.drop(1)
            digits.length == 10 -> digits
            else -> null
        }
    }

    /** Digits of any script, such as Devanagari or Telugu, as 0 to 9. */
    fun asciiDigits(text: String): String =
        buildString { text.forEach { c -> if (c.isDigit()) append(Character.digit(c, 10)) else append(c) } }

    private fun format(field: Field, value: String): Checked {
        val upper = value.uppercase().replace(" ", "")
        return when (field.check) {
            Check.NONE -> Checked.Good(value)
            Check.PAN -> if (PAN.matches(upper)) Checked.Good(upper) else Checked.Bad("${field.label} should be a PAN, like ABCDE1234F.")
            Check.GSTIN -> when {
                !GSTIN.matches(upper) -> Checked.Bad("${field.label} should be a 15-character GSTIN.")
                gstinCheckCharacter(upper.take(14)) != upper[14] -> Checked.Bad("${field.label} has a wrong character. Its last one doesn't match the rest.")
                else -> Checked.Good(upper)
            }
            Check.UDYAM -> if (UDYAM.matches(upper)) Checked.Good(upper) else Checked.Bad("${field.label} should look like UDYAM-TS-00-0000000.")
            Check.PIN_CODE -> asciiDigits(upper).let {
                if (PIN.matches(it)) Checked.Good(it) else Checked.Bad("${field.label} should be a 6-digit PIN code.")
            }
        }
    }

    /** The 15th character of a GSTIN, worked out from the first 14. */
    internal fun gstinCheckCharacter(first14: String): Char {
        val sum = first14.withIndex().sumOf { (i, c) ->
            val product = BASE36.indexOf(c) * (if (i % 2 == 0) 1 else 2)
            product / 36 + product % 36
        }
        return BASE36[(36 - sum % 36) % 36]
    }

    private const val BASE36 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ"
    private val NUMBER = Regex("-?\\d[\\d,]*(\\.\\d+)?")
    private val MONEY = Regex("(?i)(?:₹|rs\\.?|inr|rupees)?\\s*(\\d[\\d,]*(?:\\.\\d+)?)\\s*(lakhs?|lacs?|crores?|crs?\\.?)?\\s*(?:rupees)?\\s*(?:/-)?\\s*(?:only)?")
    private val EMAIL = Regex("[^@\\s]+@[^@\\s.]+(\\.[^@\\s.]+)+")
    private val PAN = Regex("[A-Z]{5}\\d{4}[A-Z]")
    private val GSTIN = Regex("\\d{2}[A-Z]{5}\\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]")
    private val UDYAM = Regex("UDYAM-[A-Z]{2}-\\d{2}-\\d{7}")
    private val PIN = Regex("[1-9]\\d{5}")
}
