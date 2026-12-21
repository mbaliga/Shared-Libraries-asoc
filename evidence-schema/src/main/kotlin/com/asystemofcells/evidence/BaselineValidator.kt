package com.asystemofcells.evidence

/**
 * Validates a `baseline/1` file: the Baseline file that says what "normal" is for one person, per
 * signal they chose (format reference: mbaliga/Ebbflow `docs/BASELINE_FORMAT.md`). Extra fields are
 * allowed at the top level and per signal, so engines can add `x_` fields that readers ignore.
 */
object BaselineValidator {
    const val SCHEMA_RESOURCE = "evidence/v1/baseline.schema.json"

    private val validator = SchemaValidator(SCHEMA_RESOURCE)

    fun schema(): Map<String, Any?> = validator.schema()

    fun validate(json: String): List<String> = validator.validate(json)
}
