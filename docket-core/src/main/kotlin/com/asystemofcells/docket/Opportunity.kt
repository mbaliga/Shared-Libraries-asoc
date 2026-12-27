package com.asystemofcells.docket

import java.math.BigDecimal
import java.time.LocalDate
import java.time.LocalDateTime

/**
 * Something with a closing date that a person may apply to: a tender, or a competition. What a notice didn't say is
 * null, and is never guessed.
 *
 * @property reference the issuer's own number for it, as printed.
 * @property seenIn where this was read, such as the subject of an alert, so that a person can go back to it.
 */
data class Opportunity(
    val title: String,
    val reference: String? = null,
    val issuer: String? = null,
    val place: String? = null,
    val category: String? = null,
    val value: BigDecimal? = null,
    val closes: LocalDateTime? = null,
    val opens: LocalDateTime? = null,
    val seenIn: String,
) {
    /** The same notice seen twice has the same key: its reference, or else its title and issuer. */
    val key: String
        get() = reference?.let(::plain)?.takeIf { it.isNotEmpty() } ?: "${plain(title)}|${plain(issuer.orEmpty())}"
}

internal fun plain(text: String): String = text.lowercase().filter { it.isLetterOrDigit() }

/** One thing that a newer notice says differently. */
data class Change(val what: String, val before: String, val after: String)

/** What adding notices did. */
data class Added(val new: List<Opportunity>, val changed: Map<Opportunity, List<Change>>, val book: OpportunityBook)

/** Every opportunity seen, once each. Immutable. */
class OpportunityBook(entries: List<Opportunity> = emptyList()) {
    private val byKey: Map<String, Opportunity> = entries.associateBy { it.key }
    val all: List<Opportunity> get() = byKey.values.toList()

    /**
     * Adds [notices], oldest first. A repeat adds nothing. A notice that says something new about a known one, such as a
     * later closing date, replaces those parts and is reported in [Added.changed]. A part that it leaves out is kept.
     */
    fun add(notices: List<Opportunity>): Added {
        val now = LinkedHashMap(byKey)
        val new = linkedSetOf<String>()
        val changes = linkedMapOf<String, List<Change>>()
        notices.forEach { notice ->
            val known = now[notice.key]
            if (known == null) {
                now[notice.key] = notice
                new += notice.key
            } else {
                val merged = known.copy(
                    title = notice.title, issuer = notice.issuer ?: known.issuer, place = notice.place ?: known.place,
                    category = notice.category ?: known.category, value = notice.value ?: known.value,
                    closes = notice.closes ?: known.closes, opens = notice.opens ?: known.opens, seenIn = notice.seenIn,
                )
                val found = differences(known, merged)
                if (found.isNotEmpty()) {
                    now[notice.key] = merged
                    if (notice.key !in new) changes[notice.key] = changes[notice.key].orEmpty() + found
                }
            }
        }
        return Added(new.map(now::getValue), changes.mapKeys { now.getValue(it.key) }, OpportunityBook(now.values.toList()))
    }

    private fun differences(a: Opportunity, b: Opportunity): List<Change> = listOfNotNull(
        change("Title", a.title, b.title), change("Issuer", a.issuer, b.issuer), change("Place", a.place, b.place),
        change("Category", a.category, b.category), change("Closing", a.closes, b.closes), change("Opening", a.opens, b.opens),
        // 1500.0 and 1500 are the same amount.
        change("Value", a.value?.stripTrailingZeros()?.toPlainString(), b.value?.stripTrailingZeros()?.toPlainString()),
    )

    private fun change(what: String, a: Any?, b: Any?): Change? =
        if (a == b || a is String && b is String && plain(a) == plain(b)) null else Change(what, a?.toString() ?: "not given", b?.toString() ?: "not given")
}

/**
 * What somebody wants to hear about. An empty part asks for nothing.
 *
 * @property anyOf at least one of these words or phrases must be there.
 * @property noneOf none of these may be there.
 */
data class WatchRule(
    val name: String,
    val anyOf: List<String> = emptyList(),
    val noneOf: List<String> = emptyList(),
    val places: List<String> = emptyList(),
    val from: BigDecimal? = null,
    val upTo: BigDecimal? = null,
    val minDaysLeft: Int = 0,
)

/**
 * Whether an opportunity fits a rule, and why, in sentences for the person.
 *
 * @property unknown what the rule asks about and the notice didn't say. It still fits, so that nothing is lost in silence.
 */
data class Fit(val fits: Boolean, val because: List<String>, val against: List<String>, val unknown: List<String>)

object Matcher {
    fun check(one: Opportunity, rule: WatchRule, today: LocalDate): Fit {
        val because = mutableListOf<String>()
        val against = mutableListOf<String>()
        val unknown = mutableListOf<String>()
        val text = " ${words(listOfNotNull(one.title, one.category, one.issuer).joinToString(" "))} "
        fun has(phrase: String) = words(phrase).let { it.isNotEmpty() && " $it " in text }

        if (rule.anyOf.isNotEmpty()) {
            val found = rule.anyOf.filter(::has)
            if (found.isEmpty()) against += "It mentions none of your words." else because += "It mentions ${found.joinToString()}."
        }
        rule.noneOf.filter(::has).let { if (it.isNotEmpty()) against += "It mentions ${it.joinToString()}, which you leave out." }
        if (rule.places.isNotEmpty()) {
            val place = one.place
            when {
                place.isNullOrBlank() -> unknown += "The notice doesn't say where."
                rule.places.any { " ${words(it)} " in " ${words(place)} " } -> because += "It is in $place."
                else -> against += "It is in $place."
            }
        }
        if (rule.from != null || rule.upTo != null) {
            val value = one.value
            when {
                value == null -> unknown += "The notice doesn't give a value."
                rule.from != null && value < rule.from -> against += "Its value is below your range."
                rule.upTo != null && value > rule.upTo -> against += "Its value is above your range."
                else -> because += "Its value is in your range."
            }
        }
        val closes = one.closes
        if (closes == null) unknown += "The notice doesn't give a closing date."
        else {
            val left = java.time.temporal.ChronoUnit.DAYS.between(today, closes.toLocalDate())
            when {
                left < 0 -> against += "It has closed."
                left < rule.minDaysLeft -> against += "It closes in $left ${if (left == 1L) "day" else "days"}, sooner than you want."
                else -> because += if (left == 0L) "It closes today." else "It closes in $left ${if (left == 1L) "day" else "days"}."
            }
        }
        return Fit(against.isEmpty(), because, against, unknown)
    }

    private fun words(text: String) = text.lowercase().split(Regex("[^\\p{L}\\p{M}\\p{N}]+")).filter { it.isNotEmpty() }.joinToString(" ")
}
