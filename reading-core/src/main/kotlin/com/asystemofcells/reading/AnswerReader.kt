package com.asystemofcells.reading

import com.asystemofcells.form.Answer
import com.asystemofcells.form.Evidence
import com.asystemofcells.form.Field
import com.asystemofcells.form.FormSpec
import com.asystemofcells.form.Source

/** Where a field's answer sits on a printed form. */
data class FieldBox(val fieldId: String, val page: Int, val box: Box)

/**
 * Finds answers in what was read. Every answer comes back unconfirmed, with its page and the words it was taken from,
 * because reading makes mistakes and a person has to be able to check. Signatures and declarations are never read.
 */
object AnswerReader {

    /**
     * Answers found beside or under their labels: "PAN: ABCDE1234F", a label with its value further along the line, or
     * a label alone with its value on the line below. The first place that holds a value wins.
     */
    fun byLabel(reading: Reading, spec: FormSpec): Map<String, Answer> {
        val labels = spec.fields
            .flatMap { field -> (listOf(field.label) + field.alsoCalled).map { Label(field, words(it)) } }
            .filter { it.words.isNotEmpty() }
            // The longest first, so that "Date of birth" isn't read as "Date".
            .sortedByDescending { it.words.size }
        val found = linkedMapOf<String, Answer>()
        reading.pages.forEach { page ->
            val marks = page.lines.map { marks(it, labels) }
            page.lines.forEachIndexed { at, line ->
                marks[at].forEachIndexed { n, mark ->
                    val field = mark.label.field
                    if (field.type.personOnly || field.id in found) return@forEachIndexed
                    val beside = trim(line.words.subList(mark.end, marks[at].getOrNull(n + 1)?.start ?: line.words.size))
                    val value = beside.ifEmpty { under(line, mark, page.lines.getOrNull(at + 1), marks.getOrNull(at + 1).orEmpty()) }
                    if (value.isNotEmpty()) {
                        val label = line.words.subList(mark.start, mark.end)
                        found[field.id] = answer(value, reading, page, (label + value).joinToString(" ") { it.text })
                    }
                }
            }
        }
        return found
    }

    /** Answers found inside known boxes, for a printed form whose layout is known. */
    fun byBox(reading: Reading, spec: FormSpec, boxes: List<FieldBox>): Map<String, Answer> = buildMap {
        boxes.forEach { at ->
            val field = requireNotNull(spec.field(at.fieldId)) { "form ${spec.id} has no field ${at.fieldId}" }
            if (field.type.personOnly) return@forEach
            val page = reading.pages.firstOrNull { it.number == at.page } ?: return@forEach
            val words = trim(page.lines.flatMap { it.words }.filter { at.box.holds(it.box.midX, it.box.midY) })
            if (words.isNotEmpty()) put(field.id, answer(words, reading, page, words.joinToString(" ") { it.text }))
        }
    }

    private class Label(val field: Field, val words: List<String>)

    private class Mark(val label: Label, val start: Int, val end: Int)

    private fun answer(words: List<Word>, reading: Reading, page: Page, quote: String) = Answer(
        value = words.joinToString(" ") { it.text }.trim(':', ' '),
        source = Source.SCANNED,
        confirmed = false,
        evidence = Evidence(reading.document, page.number, quote),
        // Only as sure as its least sure word, and unknown if any word is.
        confidence = words.map { it.confidence ?: return@map null }.let { all -> if (null in all) null else all.filterNotNull().min() },
    )

    /** The labels on [line], left to right. A label counts at the start of a line, after a gap, or before a colon. */
    private fun marks(line: Line, labels: List<Label>): List<Mark> {
        val marks = mutableListOf<Mark>()
        var i = 0
        while (i < line.words.size) {
            val mark = labels.firstNotNullOfOrNull { label -> endOf(line, i, label.words)?.let { Mark(label, i, it) } }
                ?.takeIf { i == 0 || number(line.words[i - 1].text) || gapBefore(line, i) || closes(line, it.end) }
            if (mark != null) marks += mark
            i = mark?.end ?: (i + 1)
        }
        return marks
    }

    private fun number(text: String) = Regex("\\(?[0-9a-zA-Z]{1,2}[.)]+").matches(text)

    private fun closes(line: Line, end: Int) = line.words[end - 1].text.endsWith(":") || line.words.getOrNull(end)?.text?.startsWith(":") == true

    private fun gapBefore(line: Line, at: Int): Boolean {
        val height = line.box.bottom - line.box.top
        return line.words[at].box.left - line.words[at - 1].box.right > height * 1.5f
    }

    /** Where [label] ends if it starts at [start], or null. */
    private fun endOf(line: Line, start: Int, label: List<String>): Int? {
        var at = start
        var matched = 0
        while (matched < label.size) {
            val here = words(line.words.getOrNull(at)?.text ?: return null)
            if (here.isEmpty() || matched + here.size > label.size || here != label.subList(matched, matched + here.size)) return null
            matched += here.size
            at++
        }
        return at
    }

    /** What sits on the next line under a label, up to the next label's column. Nothing if that line has labels itself. */
    private fun under(line: Line, mark: Mark, below: Line?, belowMarks: List<Mark>): List<Word> {
        if (below == null || belowMarks.isNotEmpty()) return emptyList()
        val left = line.words[mark.start].box.left
        val height = line.box.bottom - line.box.top
        if (below.box.top - line.box.bottom > height * 2) return emptyList()
        val next = line.words.drop(mark.end).firstOrNull { it.box.left > left }?.box?.left ?: Float.MAX_VALUE
        return trim(below.words.filter { it.box.midX >= left && it.box.midX < next })
    }

    /** Without the colons, dashes and dotted lines that forms print between a label and its value. */
    private fun trim(words: List<Word>): List<Word> =
        words.dropWhile { it.text.none(Char::isLetterOrDigit) && it.text !in CURRENCY }.dropLastWhile { it.text.none(Char::isLetterOrDigit) }

    private fun words(text: String): List<String> =
        text.lowercase().split(Regex("[^\\p{L}\\p{M}\\p{N}]+")).filter { it.isNotEmpty() }

    private val CURRENCY = setOf("₹")
}
