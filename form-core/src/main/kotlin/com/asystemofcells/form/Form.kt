package com.asystemofcells.form

/** What kind of answer a field takes. */
enum class FieldType {
    TEXT, NUMBER, MONEY, DATE, EMAIL, PHONE, CHOICE, YES_NO,

    /** A statement the person makes about themselves or their company. Never filled for them. */
    DECLARATION,

    /** A signature, initials or a seal. Never filled for them. */
    SIGNATURE;

    /** True where only the person may answer, whatever is saved, heard or read. */
    val personOnly: Boolean get() = this == DECLARATION || this == SIGNATURE
}

/** An extra format an answer must have. */
enum class Check { NONE, PAN, GSTIN, UDYAM, PIN_CODE }

/**
 * One question on a form.
 *
 * @property id unique in its form, and stored, so it never changes once released.
 * @property savedAs the key the answer is saved under. Two forms that word a question differently share an answer by
 *   sharing this key.
 * @property alsoCalled other wordings of [label] that a printed form may use.
 */
data class Field(
    val id: String,
    val label: String,
    val type: FieldType = FieldType.TEXT,
    val required: Boolean = false,
    val group: String = "",
    val savedAs: String = id,
    val alsoCalled: List<String> = emptyList(),
    val choices: List<String> = emptyList(),
    val check: Check = Check.NONE,
) {
    init {
        require(id.isNotBlank()) { "a field needs an id" }
        require(label.isNotBlank()) { "field $id needs a label" }
        require(type != FieldType.CHOICE || choices.size >= 2) { "field $id needs at least two choices" }
    }
}

/** A form, in the order it asks. */
data class FormSpec(val id: String, val title: String, val fields: List<Field>, val version: Int = 1) {
    init {
        val twice = fields.groupingBy { it.id }.eachCount().filterValues { it > 1 }.keys
        require(twice.isEmpty()) { "form $id repeats the field ids $twice" }
    }

    fun field(id: String): Field? = fields.firstOrNull { it.id == id }
}

/** Where an answer came from. */
enum class Source { SAVED, TYPED, VOICE, SCANNED, WORKED_OUT }

/** The place in a document that an answer was read from, so that a person can look. [page] counts from 1. */
data class Evidence(val document: String, val page: Int, val quote: String)

/**
 * One answer.
 *
 * @property confirmed true once a person has typed it, or has seen or heard it and agreed.
 * @property confidence the reader's own figure from 0 to 1, or null when it gave none. It is never made up.
 */
data class Answer(
    val value: String,
    val source: Source,
    val confirmed: Boolean = source == Source.TYPED || source == Source.SAVED,
    val evidence: Evidence? = null,
    val confidence: Double? = null,
)

/** Answers a person saved once, by [Field.savedAs]. The host keeps them; this module stores nothing. */
fun interface AnswerBook {
    fun answer(key: String): String?
}
