package com.asystemofcells.reading

import com.asystemofcells.form.Check
import com.asystemofcells.form.Field
import com.asystemofcells.form.FieldType
import com.asystemofcells.form.FilledForm
import com.asystemofcells.form.FormSpec
import com.asystemofcells.form.Source
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class AnswerReaderTest {
    private val spec = FormSpec(
        "f", "Form",
        listOf(
            Field("name", "Name of the bidder", alsoCalled = listOf("Bidder's name")),
            Field("pan", "PAN", check = Check.PAN),
            Field("date", "Date", FieldType.DATE),
            Field("born", "Date of incorporation", FieldType.DATE),
            Field("value", "Tender value", FieldType.MONEY),
            Field("sign", "Signature", FieldType.SIGNATURE),
        ),
    )

    /** A line at [row], each word starting at the column of its first letter. Two spaces or more make a gap. */
    private fun line(row: Int, text: String, sure: Double? = null) = Line(
        Regex("\\S+").findAll(text).map {
            Word(it.value, Box(it.range.first * .01f, row * .03f, (it.range.last + 1) * .01f, row * .03f + .02f), sure)
        }.toList(),
    )

    private fun page(vararg lines: String) = Reading("notice.pdf", listOf(Page(1, lines.mapIndexed { i, l -> line(i, l) })))

    private fun read(vararg lines: String) = AnswerReader.byLabel(page(*lines), spec)

    @Test fun `a value beside its label is found, with its place`() {
        val answer = read("Name of the bidder : Example Works Pvt Ltd").getValue("name")
        assertEquals("Example Works Pvt Ltd", answer.value)
        assertEquals(Source.SCANNED, answer.source)
        assertFalse("a scan is never confirmed by itself", answer.confirmed)
        assertEquals(1, answer.evidence!!.page)
        assertEquals("Name of the bidder Example Works Pvt Ltd", answer.evidence!!.quote)
    }

    @Test fun `two labels on a line keep their own values`() {
        val found = read("PAN: ABCDE1234F      Date: 27-12-2026")
        assertEquals("ABCDE1234F", found.getValue("pan").value)
        assertEquals("27-12-2026", found.getValue("date").value)
    }

    @Test fun `the longer label wins`() {
        val found = read("Date of incorporation: 1 March 2019")
        assertEquals("1 March 2019", found.getValue("born").value)
        assertNull(found["date"])
    }

    @Test fun `a label inside a sentence is not a question`() {
        assertTrue(read("Bids received after the date given above are not opened").isEmpty())
    }

    @Test fun `a value under its label is found, in its own column`() {
        val found = read("Bidder's name            PAN", "Example Works            ABCDE1234F")
        assertEquals("Example Works", found.getValue("name").value)
        assertEquals("ABCDE1234F", found.getValue("pan").value)
    }

    @Test fun `an empty label takes nothing from the next question`() {
        assertEquals(setOf("pan"), read("Name of the bidder :", "PAN : ABCDE1234F").keys)
    }

    @Test fun `numbered questions, rupee signs and dotted lines`() {
        val found = read("4. Tender value ..... ₹ 1,20,000")
        assertEquals("₹ 1,20,000", found.getValue("value").value)
        assertEquals("120000", FilledForm.from(spec).with(found).answer("value")!!.value)
    }

    @Test fun `a signature is never read`() {
        assertTrue(read("Signature: A. Person").isEmpty())
        val box = listOf(FieldBox("sign", 1, Box(0f, 0f, 1f, 1f)))
        assertTrue(AnswerReader.byBox(page("A. Person"), spec, box).isEmpty())
    }

    @Test fun `an answer is as sure as its least sure word, or unknown`() {
        val words = line(0, "PAN: ABCDE1234F").words
        fun sure(a: Double?, b: Double?) = AnswerReader.byLabel(
            Reading("d", listOf(Page(1, listOf(Line(listOf(words[0], words[1].copy(confidence = a), Word("X", Box(.17f, 0f, .18f, .02f), b))))))), spec,
        ).getValue("pan").confidence
        assertEquals(.4, sure(.9, .4)!!, 0.0)
        assertNull(sure(.9, null))
    }

    @Test fun `a known box gives the words inside it`() {
        val reading = page("xxxx ABCDE1234F", "other words")
        val found = AnswerReader.byBox(reading, spec, listOf(FieldBox("pan", 1, Box(.045f, 0f, .2f, .02f)), FieldBox("name", 2, Box(0f, 0f, 1f, 1f))))
        assertEquals(mapOf("pan" to "ABCDE1234F"), found.mapValues { it.value.value })
    }

    @Test fun `Telugu labels work too`() {
        val telugu = FormSpec("t", "T", listOf(Field("name", "పేరు")))
        assertEquals("రామయ్య", AnswerReader.byLabel(page("పేరు: రామయ్య"), telugu).getValue("name").value)
    }

    @Test fun `loose words become lines`() {
        val words = (line(0, "one two").words + line(1, "three four").words).shuffled(java.util.Random(4))
        assertEquals(listOf("one two", "three four"), Lines.of(words).map { it.text })
    }
}
