package com.asystemofcells.form

/** Something about a form that a person should look at. */
data class Problem(val field: Field, val reason: String)

/** A form and the answers it has so far. Immutable: every change gives a new one. */
class FilledForm internal constructor(val spec: FormSpec, val answers: Map<String, Answer>) {

    fun answer(id: String): Answer? = answers[id]

    /** Required questions with no answer, leaving out those only the person may answer. */
    val missing: List<Field> get() = spec.fields.filter { it.required && !it.type.personOnly && it.id !in answers }

    /** Signatures and declarations. They stay blank here, always. */
    val forThePerson: List<Field> get() = spec.fields.filter { it.type.personOnly }

    /** Answers nobody has agreed to yet, such as those read from a scan. */
    val toConfirm: List<Field> get() = spec.fields.filter { answers[it.id]?.confirmed == false }

    /** Answers in the wrong form for their question. */
    val problems: List<Problem> get() = spec.fields.mapNotNull { field ->
        val answer = answers[field.id] ?: return@mapNotNull null
        (Values.check(field, answer.value) as? Checked.Bad)?.let { Problem(field, it.reason) }
    }

    /** True when all that is left is the person's own part. */
    val ready: Boolean get() = missing.isEmpty() && toConfirm.isEmpty() && problems.isEmpty()

    /**
     * This form with [answer] for [id]. An answer nobody has confirmed never replaces a confirmed one, and a signature
     * or declaration is never filled: both give the form back unchanged.
     */
    fun with(id: String, answer: Answer): FilledForm {
        val field = requireNotNull(spec.field(id)) { "form ${spec.id} has no field $id" }
        if (field.type.personOnly) return this
        if (answers[id]?.confirmed == true && !answer.confirmed) return this
        val value = (Values.check(field, answer.value) as? Checked.Good)?.value ?: answer.value.trim()
        if (value.isEmpty()) return this
        return FilledForm(spec, answers + (id to answer.copy(value = value)))
    }

    fun with(more: Map<String, Answer>): FilledForm = more.entries.fold(this) { form, (id, answer) -> form.with(id, answer) }

    /** This form with the answer to [id] agreed to by the person. An answer with a problem can't be agreed to. */
    fun confirm(id: String): FilledForm {
        val answer = answers[id] ?: return this
        if (problems.any { it.field.id == id }) return this
        return FilledForm(spec, answers + (id to answer.copy(confirmed = true)))
    }

    fun without(id: String): FilledForm = FilledForm(spec, answers - id)

    /**
     * The form as plain text, a line for each question, to copy or send. What is unanswered or unchecked is said, so
     * that nobody takes silence for an answer.
     */
    fun toText(): String = buildList {
        add(spec.title)
        spec.fields.forEach { field ->
            val answer = answers[field.id]
            val said = when {
                field.type.personOnly -> "(for you to complete)"
                answer == null -> if (field.required) "(not answered)" else null
                !answer.confirmed -> "${answer.value} (not checked)"
                else -> answer.value
            }
            if (said != null) add("${field.label}: $said")
        }
    }.joinToString("\n")

    companion object {
        /** A new form with every answer that [book] has saved for it. */
        fun from(spec: FormSpec, book: AnswerBook = AnswerBook { null }): FilledForm =
            FilledForm(spec, emptyMap()).with(
                spec.fields.mapNotNull { field ->
                    book.answer(field.savedAs)?.takeIf { it.isNotBlank() }?.let { field.id to Answer(it, Source.SAVED) }
                }.toMap(),
            )
    }
}
