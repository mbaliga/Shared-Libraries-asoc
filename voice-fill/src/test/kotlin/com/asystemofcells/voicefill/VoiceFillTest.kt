package com.asystemofcells.voicefill

import com.asystemofcells.form.Check
import com.asystemofcells.form.Checked
import com.asystemofcells.form.Field
import com.asystemofcells.form.FieldType
import com.asystemofcells.form.FilledForm
import com.asystemofcells.form.FormSpec
import com.asystemofcells.form.Source
import java.time.LocalDate
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class VoiceFillTest {
    private val today = LocalDate.of(2026, 12, 27)

    private fun value(type: FieldType, heard: String, check: Check = Check.NONE, choices: List<String> = emptyList()) =
        (SpokenValues.parse(Field("f", "Field", type, check = check, choices = choices), heard, today) as? Checked.Good)?.value

    @Test fun `amounts as people say them`() {
        mapOf(
            "two lakh fifty thousand rupees" to "250000", "12.5 lakh" to "1250000", "one crore twenty lakh" to "12000000",
            "Rs. 1,20,000 only" to "120000", "three hundred and five" to "305", "two point five crore" to "25000000",
            "five thousand" to "5000", "one hundred 20" to "120", "ninety nine" to "99",
        ).forEach { (heard, rupees) -> assertEquals(heard, rupees, value(FieldType.MONEY, heard)) }
    }

    @Test fun `an amount that isn't clear is refused`() {
        listOf("nine eight seven", "twenty thirty", "two thousand three lakh", "about five lakh", "20 30", "point").forEach {
            assertNull(it, value(FieldType.MONEY, it))
        }
    }

    @Test fun `dates as people say them`() {
        mapOf(
            "5 March 2027" to "2027-03-05", "the fifth of March twenty twenty seven" to "2027-03-05",
            "twenty first June two thousand and twenty seven" to "2027-06-21", "March 5th 2027" to "2027-03-05",
            "March twenty first twenty twenty seven" to "2027-03-21", "tomorrow" to "2026-12-28",
            "thirty first December nineteen ninety" to "1990-12-31",
        ).forEach { (heard, date) -> assertEquals(heard, date, value(FieldType.DATE, heard)) }
        listOf("thirty first February 2027", "March 2027", "5 March", "may be later").forEach { assertNull(it, value(FieldType.DATE, it)) }
    }

    @Test fun `numbers read out one at a time`() {
        assertEquals("9877643210", value(FieldType.PHONE, "nine eight double seven six four three two one zero"))
        assertEquals("9876543210", value(FieldType.PHONE, "98765 43210"))
        assertEquals("ABCDE1234F", value(FieldType.TEXT, "A B C D E one two three four F", Check.PAN))
        assertEquals("office@example.com", value(FieldType.EMAIL, "office at example dot com"))
    }

    @Test fun `choices, and yes or no`() {
        assertEquals("Works", value(FieldType.CHOICE, "it's works", choices = listOf("Goods", "Works")))
        assertNull(value(FieldType.CHOICE, "goods or works", choices = listOf("Goods", "Works")))
        assertEquals("no", value(FieldType.YES_NO, "no"))
        assertNull(value(FieldType.YES_NO, "yes no wait"))
        assertNull(value(FieldType.YES_NO, "that's not right"))
    }

    private val spec = FormSpec(
        "f", "Form",
        listOf(
            Field("name", "Company name", required = true),
            Field("value", "Turnover", FieldType.MONEY, required = true),
            Field("agree", "We accept the terms", FieldType.DECLARATION, required = true),
        ),
    )

    private fun VoiceFill.say(vararg heard: String?) = heard.fold(this) { state, text -> state.heard(text) }

    @Test fun `nothing is saved until the person says yes`() {
        val heard = VoiceFill.start(FilledForm.from(spec), today).say("Example Works")
        assertTrue(heard.step is Step.ReadBack)
        assertNull(heard.form.answer("name"))
        val agreed = heard.say("yes").form.answer("name")!!
        assertEquals("Example Works", agreed.value)
        assertEquals(Source.VOICE, agreed.source)
        assertTrue(agreed.confirmed)
        assertNull(heard.say("no").form.answer("name"))
        assertNull(heard.say("hmm").form.answer("name"))
    }

    @Test fun `a declaration is never asked aloud`() {
        val done = VoiceFill.start(FilledForm.from(spec), today).say("Example Works", "yes", "two lakh", "yes")
        assertEquals("200000", done.form.answer("value")?.value)
        assertEquals(listOf("agree"), (done.step as Step.Done).forThePerson.map { it.id })
        assertNull(done.form.answer("agree"))
    }

    @Test fun `after three misses the keyboard is offered`() {
        val stuck = VoiceFill.start(FilledForm.from(spec), today).say(null, "", null)
        assertEquals("name", (stuck.step as Step.Type).field.id)
        val typed = stuck.typed("Example Works")
        assertEquals(Source.TYPED, typed.form.answer("name")?.source)
        assertEquals("value", (typed.step as Step.Ask).field.id)
        assertTrue("a typed answer with a problem moved on", typed.typed("lots").step is Step.Type)
    }

    @Test fun `a skipped question is counted at the end`() {
        val done = VoiceFill.start(FilledForm.from(spec), today).say("skip", "one crore", "yes")
        assertEquals("That's all for now. 1 still needs an answer.", done.step.say)
        assertEquals(listOf("name"), done.form.missing.map { it.id })
    }

    @Test fun `what is already answered isn't asked again`() {
        val start = VoiceFill.start(FilledForm.from(spec) { if (it == "name") "Example Works" else null }, today)
        assertEquals("value", (start.step as Step.Ask).field.id)
    }
}
