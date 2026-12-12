package com.asystemofcells.loop.conformance

import com.asystemofcells.loop.json.MiniJson
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import org.junit.runner.RunWith
import org.junit.runners.Parameterized

/**
 * The JVM corpus runner: every vector in conformance/loops/ is one test (README "Status rules", jvm surface):
 *  - jvm `pass`: the observation must match `expected`;
 *  - jvm `xfail:<owner>`: it must NOT match; a match fails as "unexpected pass" (flip the jvm status to pass);
 *  - a kind the corpus does not know fails, whatever the status;
 *  - a known kind with no JVM handler yet fails as "not yet implemented", which only an xfail status accepts;
 *  - a malformed vector (shape, id, kind/directory mismatch, duplicate id) fails.
 */
@RunWith(Parameterized::class)
class ConformanceTest(private val vector: Corpus.Vector) {

    companion object {
        @JvmStatic
        @Parameterized.Parameters(name = "{0}")
        fun vectors(): List<Array<Any>> {
            println("loop conformance corpus: ${Corpus.dir} (VERSION ${Corpus.version ?: "absent"})")
            return Corpus.load().map { arrayOf<Any>(it) }
        }
    }

    @Test
    fun conforms() {
        if (vector.defects.isNotEmpty()) fail("${vector.file}: malformed vector: ${vector.defects.joinToString("; ")}")
        if (vector.kind !in Corpus.knownKinds) fail("${vector.file}: unknown kind '${vector.kind}' (not in vector.schema.json)")
        val status = vector.jvmStatus
        val handler = JvmKinds.handlers[vector.kind]
        if (handler == null) {
            if (status == "pass") fail("${vector.id}: kind '${vector.kind}' is not yet implemented on the JVM, but its jvm status is 'pass'")
            return // notYetImplemented: the vector fails on the JVM, as its xfail status says
        }
        val actual = try {
            handler(Corpus.expandInput(vector.input))
        } catch (e: Throwable) {
            mapOf("harnessError" to "${e::class.java.simpleName}: ${e.message}")
        }
        val custom = JvmKinds.matchers[vector.kind]
        val problems = if (custom != null) custom(vector.expected, actual, vector.input) else null
        val met = if (custom != null) problems == null else Corpus.matches(vector.expected, actual)
        if (status == "pass") {
            assertTrue(
                "${vector.id}: " + (problems?.joinToString("\n  ") ?: "expected ${MiniJson.write(vector.expected).take(400)}\n  got ${MiniJson.write(actual).take(400)}"),
                met,
            )
        } else if (!met && System.getenv("LOOP_CONFORMANCE_VERBOSE") != null) {
            println("XFAIL ${vector.id} [$status]: " + (problems?.joinToString(" | ") ?: "got ${MiniJson.write(actual).take(600)}"))
        } else if (met) {
            fail("unexpected pass: ${vector.id} now meets its expected value on the JVM; flip status.jvm from '$status' to 'pass'")
        }
    }
}
