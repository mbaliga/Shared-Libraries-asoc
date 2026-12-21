package com.asystemofcells.evidence

/**
 * Validates a `platform-evidence/1` record against the bundled JSON Schema. See [SchemaValidator] for
 * the keywords supported; this is the same check, pinned to one schema.
 */
object PlatformEvidenceValidator {
    const val SCHEMA_RESOURCE = "evidence/v1/platform-evidence.schema.json"

    private val validator = SchemaValidator(SCHEMA_RESOURCE)

    /** The parsed schema document, for tests that inspect it. */
    fun schema(): Map<String, Any?> = validator.schema()

    /** Returns every violation as `path: message`; an empty list means the record is valid. */
    fun validate(recordJson: String): List<String> = validator.validate(recordJson)
}
