package com.asystemofcells.docket

import java.math.BigDecimal
import java.time.LocalDate
import java.time.LocalDateTime
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** Every notice, company and number here is made up. */
class DocketTest {
    private val today = LocalDate.of(2026, 12, 27)
    private val alert = """
        Dear Bidder, the following tenders match your profile.

        Tender ID: 2026_EXMP_000001_1
        Tender Title: Annual maintenance of street lighting in ward 7
          and ward 8
        Organisation Chain: Example Municipal Corporation
        Location: Hyderabad
        Tender Value (₹): 12,50,000
        Bid Submission End Date: 11-Jan-2027 06:00 PM
        Contact: someone else's line

        Tender ID: 2026_EXMP_000002_1
        Title: Supply of printer paper
        Closing Date: 30/12/2026
    """.trimIndent()
    private val read = NoticeReader().read(alert, "alert of 27 Dec")

    @Test fun `an alert gives its notices`() {
        assertEquals(2, read.size)
        val first = read[0]
        assertEquals("Annual maintenance of street lighting in ward 7 and ward 8", first.title)
        assertEquals("Example Municipal Corporation", first.issuer)
        assertEquals(0, BigDecimal(1_250_000).compareTo(first.value))
        assertEquals(LocalDateTime.of(2027, 1, 11, 18, 0), first.closes)
        assertNull("nothing is made up", read[1].value)
        assertNull(read[1].place)
    }

    @Test fun `text with no notice gives none`() {
        assertTrue(NoticeReader().read("Dear Bidder,\nLocation: Hyderabad\nPlease log in: soon", "x").isEmpty())
    }

    @Test fun `a date that can't be is not guessed`() {
        listOf("31-Feb-2027", "11/01/27", "soon", "11-Jan-2027 25:00").forEach { assertNull(it, NoticeReader.time(it)) }
    }

    @Test fun `a repeat adds nothing, and a new closing date is reported`() {
        val book = OpportunityBook().add(read)
        assertEquals(2, book.new.size)
        val again = book.book.add(read.map { it.copy(seenIn = "alert of 28 Dec") })
        assertTrue(again.new.isEmpty() && again.changed.isEmpty())
        val later = Opportunity(read[0].title, "2026-EXMP-000001-1", closes = LocalDateTime.of(2027, 1, 18, 18, 0), seenIn = "corrigendum")
        val changed = again.book.add(listOf(later)).changed.entries.single()
        assertEquals(listOf(Change("Closing", "2027-01-11T18:00", "2027-01-18T18:00")), changed.value)
        assertEquals("a part left out of the newer notice was lost", "Hyderabad", changed.key.place)
    }

    @Test fun `a rule says why`() {
        val rule = WatchRule("Lighting", anyOf = listOf("street lighting"), noneOf = listOf("supply"), places = listOf("Hyderabad"), upTo = BigDecimal(2_000_000), minDaysLeft = 7)
        val good = Matcher.check(read[0], rule, today)
        assertTrue(good.fits)
        assertTrue(good.because.toString(), "It closes in 15 days." in good.because)
        val bad = Matcher.check(read[1], rule, today)
        assertFalse(bad.fits)
        assertEquals(3, bad.against.size)
        assertEquals(listOf("The notice doesn't say where.", "The notice doesn't give a value."), bad.unknown)
    }

    @Test fun `what a notice leaves out doesn't rule it out`() {
        val fit = Matcher.check(Opportunity("Street lighting", seenIn = "x"), WatchRule("r", listOf("lighting"), places = listOf("Pune")), today)
        assertTrue(fit.fits)
        assertEquals(2, fit.unknown.size)
    }

    @Test fun `words match whole words only`() {
        assertFalse(Matcher.check(Opportunity("Carpentry", seenIn = "x"), WatchRule("r", listOf("car")), today).fits)
    }

    @Test fun `a docket says what is missing or runs out`() {
        val papers = listOf(
            Paper("pan", "PAN card", "pan.pdf"), Paper("gst", "GST", "gst.pdf"),
            Paper("labour", "Old licence", "l1.pdf", LocalDate.of(2026, 1, 1)), Paper("labour", "Labour licence", "l2.pdf", LocalDate.of(2027, 1, 5)),
        )
        val list = Dockets.INDIA_SERVICES
        val status = Dockets.status(list, papers, goodUntil = LocalDate.of(2027, 1, 11), notNeeded = setOf("udyam", "startup"))
        fun state(id: String) = status.items.single { it.item.id == id }.state
        assertEquals(State.READY, state("pan"))
        assertEquals(State.MISSING, state("epf"))
        assertEquals("the newest licence counts", "l2.pdf", status.items.single { it.item.id == "labour" }.paper?.file)
        assertEquals(State.EXPIRES_TOO_SOON, state("labour"))
        assertEquals(State.NOT_NEEDED, state("udyam"))
        assertEquals(State.TO_CHECK, state("form-1.1"))
        assertFalse(status.readyForTheBidder)
        val forms = list.items.filter { it.kind == ItemKind.FORM }.map { it.id }.toSet()
        val rest = setOf("epf", "esi", "labour", "udyam", "startup")
        assertTrue(Dockets.status(list, papers, today, forms, rest).readyForTheBidder)
    }

    @Test fun `declarations, prices and signatures are always the bidder's`() {
        val everyId = Dockets.INDIA_SERVICES.items.map { it.id }.toSet()
        val status = Dockets.status(Dockets.INDIA_SERVICES, emptyList(), today, formsChecked = everyId)
        val theirs = status.forTheBidder.map { it.item.cover }.toSet()
        assertEquals(setOf(Cover.DECLARATIONS, Cover.FINANCIAL), theirs)
        assertTrue(status.papersIn(Cover.FINANCIAL).isEmpty())
    }

    @Test(expected = IllegalArgumentException::class) fun `a price can't be a form that gets filled`() {
        Item("boq", "Prices", Cover.FINANCIAL, ItemKind.FORM)
    }
}
