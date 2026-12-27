package com.asystemofcells.docket

import java.time.LocalDate

/** Which envelope an item goes in. Prices belong in [FINANCIAL] alone: one in another cover can lose the bid. */
enum class Cover { ELIGIBILITY, TECHNICAL, DECLARATIONS, FINANCIAL }

enum class ItemKind {
    /** A paper that the bidder already holds, such as a certificate. */
    PAPER,

    /** A form that can be filled from saved answers, for the bidder to check. */
    FORM,

    /** Only the bidder can do it: a declaration, a signature, a price. */
    THEIRS,
}

/**
 * One thing a docket asks for.
 *
 * @property paper the kind of paper that answers it, matching [Paper.kind].
 * @property onlyIf when it applies, in words, or null when it always does.
 */
data class Item(val id: String, val title: String, val cover: Cover, val kind: ItemKind, val paper: String? = null, val onlyIf: String? = null) {
    init {
        require(cover != Cover.FINANCIAL || kind == ItemKind.THEIRS) { "$id: prices are the bidder's to set" }
        require(kind != ItemKind.PAPER || paper != null) { "$id needs the kind of paper it asks for" }
    }
}

data class Checklist(val id: String, val title: String, val items: List<Item>) {
    init {
        val twice = items.groupingBy { it.id }.eachCount().filterValues { it > 1 }.keys
        require(twice.isEmpty()) { "checklist $id repeats $twice" }
    }
}

/** A paper the bidder holds. [validUntil] is its last good day, or null when it doesn't expire. */
data class Paper(val kind: String, val title: String, val file: String, val validUntil: LocalDate? = null)

enum class State { READY, MISSING, EXPIRES_TOO_SOON, TO_CHECK, THEIRS, NOT_NEEDED }

data class Standing(val item: Item, val state: State, val paper: Paper? = null)

/** A docket's items and where each stands. */
data class DocketStatus(val items: List<Standing>) {
    val blocking: List<Standing> get() = items.filter { it.state == State.MISSING || it.state == State.EXPIRES_TOO_SOON || it.state == State.TO_CHECK }
    val forTheBidder: List<Standing> get() = items.filter { it.state == State.THEIRS }

    /** True when all that is left is the bidder's own part. It never means that the docket was signed or submitted. */
    val readyForTheBidder: Boolean get() = blocking.isEmpty()

    /** What goes in [cover]. Each cover is asked for by name, so that prices can't slip in with the rest. */
    fun papersIn(cover: Cover): List<Paper> = items.filter { it.item.cover == cover && it.state == State.READY }.mapNotNull { it.paper }
}

object Dockets {
    /**
     * Where each item stands.
     *
     * @param goodUntil the day that papers must still be good on, usually the closing date or the end of the bid's validity.
     * @param formsChecked the ids of the [ItemKind.FORM] items that a person has filled and checked.
     * @param notNeeded the ids of items that a person has said don't apply.
     */
    fun status(list: Checklist, papers: List<Paper>, goodUntil: LocalDate, formsChecked: Set<String> = emptySet(), notNeeded: Set<String> = emptySet()): DocketStatus =
        DocketStatus(
            list.items.map { item ->
                val held = papers.filter { it.kind == item.paper }.maxByOrNull { it.validUntil ?: LocalDate.MAX }
                val state = when {
                    item.id in notNeeded -> State.NOT_NEEDED
                    item.kind == ItemKind.THEIRS -> State.THEIRS
                    item.kind == ItemKind.FORM -> if (item.id in formsChecked) State.READY else State.TO_CHECK
                    held == null -> State.MISSING
                    held.validUntil != null && held.validUntil < goodUntil -> State.EXPIRES_TOO_SOON
                    else -> State.READY
                }
                Standing(item, state, held.takeIf { item.kind == ItemKind.PAPER && item.id !in notNeeded })
            },
        )

    /**
     * A starting list for a services tender of the Government of India, after the Department of Expenditure's Model Tender
     * Document for non-consultancy services, as read on 27 December 2026. Goods and works differ. Every tender's own list
     * comes first, so a person has to compare the two.
     */
    val INDIA_SERVICES = Checklist(
        "in-services-1", "Services tender, Government of India",
        listOf(
            Item("pan", "PAN card", Cover.ELIGIBILITY, ItemKind.PAPER, "pan"),
            Item("gst", "GST registration", Cover.ELIGIBILITY, ItemKind.PAPER, "gst"),
            Item("epf", "EPF registration", Cover.ELIGIBILITY, ItemKind.PAPER, "epf", "the tender asks for it"),
            Item("esi", "ESI registration", Cover.ELIGIBILITY, ItemKind.PAPER, "esi", "the tender asks for it"),
            Item("labour", "Labour registration", Cover.ELIGIBILITY, ItemKind.PAPER, "labour", "the tender asks for it"),
            Item("udyam", "Udyam registration", Cover.ELIGIBILITY, ItemKind.PAPER, "udyam", "you bid as a micro or small enterprise"),
            Item("startup", "Start-up certificate", Cover.ELIGIBILITY, ItemKind.PAPER, "startup", "you bid as a start-up"),
            Item("form-1.1", "Form 1.1: bidder information", Cover.TECHNICAL, ItemKind.FORM),
            Item("form-2", "Form 2: schedule of requirements, compliance", Cover.TECHNICAL, ItemKind.FORM),
            Item("form-3", "Form 3: performance standards, compliance", Cover.TECHNICAL, ItemKind.FORM),
            Item("form-4", "Form 4: qualification criteria, compliance", Cover.TECHNICAL, ItemKind.FORM),
            Item("form-4.1", "Form 4.1: performance statement", Cover.TECHNICAL, ItemKind.FORM),
            Item("form-4.3", "Form 4.3: financial capability", Cover.TECHNICAL, ItemKind.FORM),
            Item("form-6", "Form 6: checklist for bidders", Cover.TECHNICAL, ItemKind.FORM),
            Item("form-1", "Form 1: bid form", Cover.DECLARATIONS, ItemKind.THEIRS),
            Item("form-1.2", "Form 1.2: eligibility declarations", Cover.DECLARATIONS, ItemKind.THEIRS),
            Item("form-1.3", "Form 1.3: agents of foreign principals", Cover.DECLARATIONS, ItemKind.THEIRS, onlyIf = "you act for a foreign principal"),
            Item("form-4.2", "Form 4.2: non-performance and litigation", Cover.DECLARATIONS, ItemKind.THEIRS),
            Item("form-5", "Form 5: terms and conditions, compliance", Cover.DECLARATIONS, ItemKind.THEIRS),
            Item("form-7", "Form 7: bid security or its declaration", Cover.DECLARATIONS, ItemKind.THEIRS),
            Item("form-8", "Form 8: integrity pact", Cover.DECLARATIONS, ItemKind.THEIRS, onlyIf = "the tender asks for it"),
            Item("boq", "The portal's price sheet (BOQ)", Cover.FINANCIAL, ItemKind.THEIRS),
        ),
    )
}
