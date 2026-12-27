package com.asystemofcells.voicefill

import com.asystemofcells.form.Answer
import com.asystemofcells.form.Checked
import com.asystemofcells.form.Field
import com.asystemofcells.form.FieldType
import com.asystemofcells.form.FilledForm
import com.asystemofcells.form.Source
import java.time.LocalDate
import java.time.format.DateTimeFormatter
import java.util.Locale

/**
 * What a host plugs in: the device's own speech recogniser. It listens for one sentence and hands back the text, or
 * null when it understood nothing. Recognise on the device where it can, and ask for the microphone first.
 */
fun interface Ears {
    fun listen(language: String, heard: (String?) -> Unit)
}

/** What to do next. [say] is a sentence to speak or show. */
sealed interface Step {
    val say: String

    /** Ask for [field] and listen. */
    data class Ask(val field: Field, override val say: String) : Step

    /** Read [value] back and listen for yes or no. */
    data class ReadBack(val field: Field, val value: String, override val say: String) : Step

    /** Speech isn't working for [field]. Offer the keyboard, then call [VoiceFill.typed] or [VoiceFill.skip]. */
    data class Type(val field: Field, override val say: String) : Step

    /** Nothing is left to ask. [forThePerson] are the signatures and declarations, which are never asked aloud. */
    data class Done(val forThePerson: List<Field>, override val say: String) : Step
}

/**
 * Fills a form one spoken answer at a time. Nothing heard goes into the form until the person has heard it read back
 * and said yes. Immutable: each call gives the next state, so a host can keep it across a restart and test it plainly.
 */
class VoiceFill private constructor(
    val form: FilledForm,
    val step: Step,
    private val today: LocalDate,
    private val skipped: Set<String>,
    private val misses: Int,
) {
    /** What the recogniser heard, or null when it understood nothing. */
    fun heard(text: String?): VoiceFill = when (val now = step) {
        is Step.Ask -> answer(now.field, text)
        is Step.ReadBack -> agree(now, text)
        is Step.Type, is Step.Done -> this
    }

    /** An answer typed on the keyboard for the question being asked. It needs no reading back. */
    fun typed(text: String): VoiceFill {
        val field = asked() ?: return this
        val filled = form.with(field.id, Answer(text, Source.TYPED))
        val problem = filled.problems.firstOrNull { it.field.id == field.id }
        return when {
            text.isBlank() -> this
            problem != null -> VoiceFill(form, Step.Type(field, problem.reason), today, skipped, misses)
            else -> next(filled, today, skipped)
        }
    }

    /** Leaves the question being asked for later. */
    fun skip(): VoiceFill = asked()?.let { next(form, today, skipped + it.id) } ?: this

    private fun asked(): Field? = when (val now = step) {
        is Step.Ask -> now.field
        is Step.ReadBack -> now.field
        is Step.Type -> now.field
        is Step.Done -> null
    }

    private fun answer(field: Field, text: String?): VoiceFill {
        if (text.isNullOrBlank()) return missed(field, "I didn't catch that.")
        if (SpokenValues.tokens(text) in SKIP) return skip()
        return when (val value = SpokenValues.parse(field, text, today)) {
            is Checked.Good -> VoiceFill(form, Step.ReadBack(field, value.value, "${field.label}: ${aloud(field, value.value)}. Is that right?"), today, skipped, misses)
            is Checked.Bad -> missed(field, value.reason)
        }
    }

    private fun agree(now: Step.ReadBack, text: String?): VoiceFill = when (text?.let(SpokenValues::yesOrNo)) {
        true -> next(form.with(now.field.id, Answer(now.value, Source.VOICE, confirmed = true)), today, skipped)
        false -> missed(now.field, "Let's try again.")
        // Neither a yes nor a no saves nothing. After a few of them the keyboard is offered.
        null -> if (misses + 1 >= MISSES) missed(now.field, "I didn't catch that.") else VoiceFill(form, now, today, skipped, misses + 1)
    }

    private fun missed(field: Field, why: String): VoiceFill =
        if (misses + 1 >= MISSES) VoiceFill(form, Step.Type(field, "$why You can type it instead."), today, skipped, misses + 1)
        else VoiceFill(form, Step.Ask(field, "$why ${question(field)}"), today, skipped, misses + 1)

    companion object {
        /** After this many misses on one question, the keyboard is offered. */
        const val MISSES = 3

        private val SKIP = setOf(listOf("skip"), listOf("skip", "this"), listOf("skip", "it"), listOf("next"), listOf("leave", "it"))
        private val DAY = DateTimeFormatter.ofPattern("d MMMM uuuu", Locale.ENGLISH)

        /** Starts with the first question that has no answer. [today] is given, so nothing here reads a clock. */
        fun start(form: FilledForm, today: LocalDate): VoiceFill = next(form, today, emptySet())

        private fun next(form: FilledForm, today: LocalDate, skipped: Set<String>): VoiceFill {
            val field = form.spec.fields.firstOrNull { !it.type.personOnly && form.answer(it.id) == null && it.id !in skipped }
            val step = if (field != null) Step.Ask(field, question(field)) else {
                val left = form.missing.size
                Step.Done(form.forThePerson, if (left == 0) "That's every question." else "That's all for now. $left still ${if (left == 1) "needs" else "need"} an answer.")
            }
            return VoiceFill(form, step, today, skipped, misses = 0)
        }

        private fun question(field: Field) = when (field.type) {
            FieldType.CHOICE -> "${field.label}: ${field.choices.joinToString(", ")}?"
            else -> "${field.label}?"
        }

        /** A date is said with its month's name, and a phone or ID number a character at a time, so a slip can be heard. */
        private fun aloud(field: Field, value: String) = when {
            field.type == FieldType.DATE -> LocalDate.parse(value).format(DAY)
            field.type == FieldType.MONEY -> "$value rupees"
            field.type == FieldType.PHONE || field.check != com.asystemofcells.form.Check.NONE -> value.toList().joinToString(" ")
            else -> value
        }
    }
}
