package com.asystemofcells.form

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class FormTest {
    private val spec = FormSpec(
        "bidder", "Bidder information",
        listOf(
            Field("name", "Name of the bidder", required = true, savedAs = "company.name"),
            Field("pan", "PAN", required = true, check = Check.PAN),
            Field("founded", "Date of incorporation", FieldType.DATE),
            Field("turnover", "Turnover", FieldType.MONEY),
            Field("eligible", "We are eligible to bid", FieldType.DECLARATION, required = true),
            Field("sign", "Signature", FieldType.SIGNATURE, required = true),
        ),
    )
    private val saved = mapOf("company.name" to "Example Works", "eligible" to "yes", "sign" to "A. Person")

    private fun value(field: Field, raw: String) = (Values.check(field, raw) as? Checked.Good)?.value

    @Test fun `saved answers fill the form, and the person's part stays blank`() {
        val form = FilledForm.from(spec) { saved[it] }
        assertEquals("Example Works", form.answer("name")?.value)
        assertNull("a declaration was filled", form.answer("eligible"))
        assertNull("a signature was filled", form.answer("sign"))
        assertEquals(listOf("pan"), form.missing.map { it.id })
        assertEquals(listOf("eligible", "sign"), form.forThePerson.map { it.id })
    }

    @Test fun `no source can fill a declaration or signature`() {
        val blank = FilledForm.from(spec)
        Source.entries.forEach { source ->
            assertTrue(blank.with("sign", Answer("X", source, confirmed = true)).answers.isEmpty())
            assertTrue(blank.with("eligible", Answer("yes", source, confirmed = true)).answers.isEmpty())
        }
    }

    @Test fun `a scan never replaces a confirmed answer, and a person can`() {
        val form = FilledForm.from(spec) { saved[it] }
        assertEquals("Example Works", form.with("name", Answer("Exarnple Works", Source.SCANNED)).answer("name")?.value)
        assertEquals("New Name", form.with("name", Answer("New Name", Source.TYPED)).answer("name")?.value)
    }

    @Test fun `ready only once everything is there, right and agreed to`() {
        val form = FilledForm.from(spec) { saved[it] }.with("pan", Answer("abcde1234f", Source.SCANNED))
        assertEquals("ABCDE1234F", form.answer("pan")?.value)
        assertFalse(form.ready)
        assertTrue(form.confirm("pan").ready)
        val wrong = form.with("pan", Answer("12345", Source.SCANNED))
        assertEquals("pan", wrong.problems.single().field.id)
        assertFalse("a wrong answer was agreed to", wrong.confirm("pan").answer("pan")!!.confirmed)
    }

    @Test fun `the text says what is missing or unchecked`() {
        val text = FilledForm.from(spec) { saved[it] }.with("founded", Answer("3 March 2019", Source.VOICE)).toText()
        assertTrue(text, "PAN: (not answered)" in text)
        assertTrue(text, "Date of incorporation: 2019-03-03 (not checked)" in text)
        assertTrue(text, "Signature: (for you to complete)" in text)
        assertFalse("an optional blank needs no line", "Turnover" in text)
    }

    @Test fun `dates are read day first, and unclear ones are refused`() {
        val date = Field("d", "Date", FieldType.DATE)
        assertEquals("2027-04-03", value(date, "03/04/2027"))
        assertEquals("2026-12-27", value(date, "27-Dec-2026"))
        assertEquals("2027-03-01", value(date, "1st March, 2027"))
        assertEquals("2027-03-01", value(date, "०१/०३/२०२७"))
        listOf("31/02/2027", "3/4/27", "soon").forEach { assertNull(it, value(date, it)) }
    }

    @Test fun `money in lakhs and crores becomes plain rupees`() {
        val money = Field("m", "Value", FieldType.MONEY)
        mapOf("₹ 1,20,000" to "120000", "Rs. 1.2 lakh" to "120000", "3 crore" to "30000000", "50000/- only" to "50000", "1500.50" to "1500.5")
            .forEach { (raw, rupees) -> assertEquals(raw, rupees, value(money, raw)) }
        listOf("about 5", "5 dollars", "").forEach { assertNull(it, value(money, it)) }
    }

    @Test fun `Indian numbers are checked`() {
        val gstin = Field("g", "GSTIN", check = Check.GSTIN)
        assertEquals("a published sample number", 'V', Values.gstinCheckCharacter("27AAPFU0939F1Z"))
        val first14 = "36ABCDE1234F1Z"
        val good = first14 + Values.gstinCheckCharacter(first14)
        assertEquals(good, value(gstin, good.lowercase()))
        assertNull("a wrong last character passed", value(gstin, first14 + if (good.last() == 'A') 'B' else 'A'))
        val phone = Field("p", "Phone", FieldType.PHONE)
        listOf("+91 98765 43210", "098765-43210", "9876543210").forEach { assertEquals(it, "9876543210", value(phone, it)) }
        assertEquals("+4420794600", value(phone, "+44 20 7946 00"))
        assertNull(value(phone, "98765"))
        assertEquals("500081", value(Field("z", "PIN code", check = Check.PIN_CODE), "500 081"))
        assertEquals("UDYAM-TS-02-0001234", value(Field("u", "Udyam", check = Check.UDYAM), "udyam-ts-02-0001234"))
    }

    @Test(expected = IllegalArgumentException::class) fun `a form can't use one id twice`() {
        FormSpec("x", "X", listOf(Field("a", "A"), Field("a", "B")))
    }
}
