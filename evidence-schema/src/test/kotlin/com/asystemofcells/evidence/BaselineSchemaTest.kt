package com.asystemofcells.evidence

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class BaselineSchemaTest {
    private val valid = requireNotNull(javaClass.classLoader.getResource("fixtures/baseline/valid.json")).readText()

    @Test fun theReferenceExampleIsValid() {
        assertEquals(emptyList<String>(), BaselineValidator.validate(valid))
    }

    @Test fun anotherSchemaMajorIsRejected() {
        val errors = BaselineValidator.validate(valid.replace("\"baseline/1\"", "\"baseline/2\""))
        assertTrue(errors.toString(), errors.any { it.startsWith("\$.schema") })
    }

    @Test fun aHandTypedNormalIsRejected() {
        val errors = BaselineValidator.validate(valid.replace("\"auth\": \"machine\"", "\"auth\": \"human\""))
        assertTrue(errors.toString(), errors.any { it.startsWith("\$.auth") })
    }

    @Test fun hourlyMustCoverTheWholeDay() {
        val short = valid.replace(", 0.01, 0.01, null]", "]")
        val errors = BaselineValidator.validate(short)
        assertTrue(errors.toString(), errors.any { it.contains("hourly") && it.contains("fewer than") })
    }

    @Test fun coverageIsAShare() {
        val errors = BaselineValidator.validate(valid.replace("\"coverage\": 0.9643", "\"coverage\": 1.5"))
        assertTrue(errors.toString(), errors.any { it.contains("coverage") && it.contains("above") })
    }

    @Test fun badSignalKeysAndUnknownCategoriesAreRejected() {
        val errors = BaselineValidator.validate(
            valid.replace("\"key\": \"steps\"", "\"key\": \"Steps Count\"").replace("\"category\": \"activity\"", "\"category\": \"mood\""),
        )
        assertTrue(errors.toString(), errors.any { it.contains("key") })
        assertTrue(errors.toString(), errors.any { it.contains("category") })
    }

    @Test fun platformEvidenceStillValidatesThroughTheSharedValidator() {
        assertEquals(PlatformEvidenceValidator.SCHEMA_RESOURCE, "evidence/v1/platform-evidence.schema.json")
        assertTrue(PlatformEvidenceValidator.schema().isNotEmpty())
    }
}
