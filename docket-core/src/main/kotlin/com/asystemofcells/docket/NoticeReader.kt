package com.asystemofcells.docket

import java.math.BigDecimal
import java.time.LocalDate
import java.time.LocalDateTime
import java.time.LocalTime
import java.time.format.DateTimeFormatterBuilder
import java.time.format.ResolverStyle
import java.util.Locale

/** The parts of a notice, and the labels that may stand before each. */
enum class Part { TITLE, REFERENCE, ISSUER, PLACE, CATEGORY, VALUE, CLOSES, OPENS }

/**
 * Reads notices out of plain text made of "Label: value" lines, such as an alert e-mail that a portal sends to its
 * registered bidders. It opens no link and fetches nothing: a host hands it text that the person already has.
 *
 * The default labels are wordings that tender notices commonly use. They haven't been checked against a real alert from
 * any portal, so give your own once you have one.
 */
class NoticeReader(private val labels: Map<Part, List<String>> = LABELS) {

    /** Every notice in [text]. A new one starts where a part that is already filled comes again. */
    fun read(text: String, seenIn: String): List<Opportunity> {
        val found = mutableListOf<Map<Part, String>>()
        var parts = linkedMapOf<Part, String>()
        var open: Part? = null
        fun close() {
            if (parts.isNotEmpty()) found += parts
            parts = linkedMapOf()
            open = null
        }
        text.lines().map { it.trim() }.forEach { line ->
            val hit = split(line)
            val at = open
            when {
                hit != null -> {
                    if (hit.first in parts) close()
                    if (hit.second.isNotEmpty()) parts[hit.first] = hit.second
                    // A long title or a value of its own may run on to the next line.
                    open = hit.first.takeIf { hit.second.isEmpty() || it == Part.TITLE }
                }
                line.isEmpty() || ANY_LABEL.containsMatchIn(line) -> open = null
                at != null -> {
                    parts[at] = listOfNotNull(parts[at], line).joinToString(" ")
                    if (at != Part.TITLE) open = null
                }
            }
        }
        close()
        return found.mapNotNull { toOpportunity(it, seenIn) }
    }

    private fun split(line: String): Pair<Part, String>? {
        val at = line.indexOf(':').takeIf { it > 0 } ?: return null
        val label = plain(line.take(at).replace(Regex("\\(.*?\\)|₹"), ""))
        val part = labels.entries.firstOrNull { (_, names) -> names.any { plain(it) == label } }?.key ?: return null
        return part to line.drop(at + 1).trim()
    }

    /** Null without a title or a reference, because then there is nothing to know it by. */
    private fun toOpportunity(parts: Map<Part, String>, seenIn: String): Opportunity? =
        (parts[Part.TITLE] ?: parts[Part.REFERENCE])?.let { title ->
            Opportunity(
                title = title, reference = parts[Part.REFERENCE], issuer = parts[Part.ISSUER], place = parts[Part.PLACE],
                category = parts[Part.CATEGORY], value = parts[Part.VALUE]?.let(::amount), closes = parts[Part.CLOSES]?.let(::time),
                opens = parts[Part.OPENS]?.let(::time), seenIn = seenIn,
            )
        }

    companion object {
        val LABELS: Map<Part, List<String>> = mapOf(
            Part.TITLE to listOf("Title", "Tender title", "Name of work", "Work description", "Competition"),
            Part.REFERENCE to listOf("Tender ID", "Tender reference number", "Tender ref no", "Reference number", "Tender no", "NIT number", "Bid number", "Bid no"),
            Part.ISSUER to listOf("Organisation", "Organisation chain", "Organisation name", "Department", "Department name", "Tender inviting authority", "Buyer"),
            Part.PLACE to listOf("Location", "Place", "Work location", "City", "State"),
            Part.CATEGORY to listOf("Category", "Tender category", "Product category", "Tender type"),
            Part.VALUE to listOf("Tender value", "Estimated value", "Estimated cost", "Value", "Estimated bid value"),
            Part.CLOSES to listOf("Closing date", "Bid submission end date", "Bid submission closing date", "Bid end date", "Last date", "Due date", "Entries close"),
            Part.OPENS to listOf("Opening date", "Bid opening date", "Tender opening date"),
        )

        // A line that has some label of its own, though not one we know, ends the part before it.
        private val ANY_LABEL = Regex("^[\\p{L}][^:]{0,40}:(\\s|$)")
        private val AMOUNT = Regex("(?i)(?:₹|rs\\.?|inr)?\\s*(\\d[\\d,]*(?:\\.\\d+)?)\\s*(lakhs?|lacs?|crores?|cr)?\\.?\\s*(?:/-)?")
        private val DAYS = listOf("d-MMM-uuuu", "d MMM uuuu", "d MMMM uuuu", "d/M/uuuu", "d-M-uuuu", "d.M.uuuu", "uuuu-MM-dd").map(::format)
        private val TIMES = listOf("h:mm a", "h:mm:ss a", "H:mm", "H:mm:ss").map(::format)

        private fun format(pattern: String) = DateTimeFormatterBuilder().parseCaseInsensitive().appendPattern(pattern)
            .toFormatter(Locale.ENGLISH).withResolverStyle(ResolverStyle.STRICT)

        internal fun amount(text: String): BigDecimal? {
            val m = AMOUNT.matchEntire(text.trim()) ?: return null
            val times = when (m.groupValues[2].lowercase().trimEnd('s')) {
                "" -> BigDecimal.ONE
                "lakh", "lac" -> BigDecimal(100_000)
                else -> BigDecimal(10_000_000)
            }
            return m.groupValues[1].replace(",", "").toBigDecimalOrNull()?.times(times)
        }

        /** Day first. A day with no time closes at its start here, so that nobody is told they have longer than they do. */
        internal fun time(text: String): LocalDateTime? {
            val plain = text.replace(",", " ").replace(Regex("\\s+"), " ").trim()
            val cut = Regex("\\s(?=\\d{1,2}:\\d{2})").find(plain)?.range?.first ?: plain.length
            val dayText = plain.take(cut).trim()
            val timeText = plain.drop(cut).trim().removeSuffix("IST").trim()
            val day = DAYS.firstNotNullOfOrNull { f -> runCatching { LocalDate.parse(dayText, f) }.getOrNull() } ?: return null
            if (timeText.isEmpty()) return day.atStartOfDay()
            return TIMES.firstNotNullOfOrNull { f -> runCatching { LocalTime.parse(timeText, f) }.getOrNull() }?.let(day::atTime)
        }
    }
}
