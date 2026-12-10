package com.asystemofcells.loop.conformance

import com.asystemofcells.loop.canon.Canonical
import com.asystemofcells.loop.canon.CanonicalizationError
import com.asystemofcells.loop.canon.Digest
import com.asystemofcells.loop.conformance.kinds.BudgetKinds
import com.asystemofcells.loop.conformance.kinds.CompatKinds
import com.asystemofcells.loop.conformance.kinds.ExperimentKinds
import com.asystemofcells.loop.conformance.kinds.ProgressKinds
import com.asystemofcells.loop.conformance.kinds.SummaryKinds
import com.asystemofcells.loop.conformance.kinds.ConditionKinds
import com.asystemofcells.loop.conformance.kinds.RoundtripKinds
import com.asystemofcells.loop.conformance.kinds.ScenarioKinds
import com.asystemofcells.loop.conformance.kinds.LedgerKinds
import com.asystemofcells.loop.conformance.kinds.PackageKinds
import com.asystemofcells.loop.conformance.kinds.ValidateKinds
import com.asystemofcells.loop.json.MiniJson

/**
 * The JVM kind registry: kind -> handler taking the (helper-expanded) input and returning the observation
 * the README defines for that kind. Every kind the corpus knows but this map lacks is "not yet implemented"
 * on the JVM: such a vector fails here, which is only acceptable while its jvm status is xfail (WP-17
 * adds handlers as it ports each kind).
 */
object JvmKinds {

    val handlers: Map<String, (Any?) -> Any?> = mapOf(
        "canonicalize" to ::canonicalize,
        "semanticDigest" to ::semanticDigest,
        // WP-17
        "condition" to ConditionKinds::condition,
        "gateway" to ConditionKinds::gateway,
        "params" to ConditionKinds::params,
        "budget" to BudgetKinds::budget,
        "validate" to ValidateKinds::validate,
        "packageContentDigest" to PackageKinds::packageContentDigest,
        "packageScan" to PackageKinds::packageScan,
        "ledger" to LedgerKinds::ledger,
        "scenario" to ScenarioKinds::scenario,
        "replay" to ScenarioKinds::replay,
        "roundtrip" to RoundtripKinds::roundtrip,
        "compat" to CompatKinds::compat,
        "progress" to ProgressKinds::progress,
        "summary" to SummaryKinds::summary,
        "experiment" to ExperimentKinds::experiment,
    )

    /** Kinds whose observation is compared by their own rules instead of the generic matcher (null = met). */
    val matchers: Map<String, (Any?, Any?, Any?) -> List<String>?> = mapOf(
        "scenario" to ScenarioKinds::scenarioMatch,
        "replay" to { e, a, _ -> ScenarioKinds.matchWithLedgerInvariant(e, a) },
        "budget" to { e, a, _ -> ScenarioKinds.matchWithLedgerInvariant(e, a) },
        "ledger" to { e, a, _ -> ScenarioKinds.matchWithLedgerInvariant(e, a) },
    )

    init {
        BudgetKinds.scripted = { ScenarioKinds.runScenario(it) }
    }

    /** input {value} or {json: text} -> {canonical, digest} | {error: {code, path, name}} */
    private fun canonicalize(input: Any?): Any? {
        val m = input as Map<*, *>
        return observe {
            val text = if (m.containsKey("json")) Canonical.canonicalizeJson(m["json"] as String) else Canonical.canonicalize(m["value"])
            linkedMapOf("canonical" to text, "digest" to "sha256:" + Digest.sha256Hex(text))
        }
    }

    /** input {definition} -> {digest, version} | {error: {code, path, name}} */
    private fun semanticDigest(input: Any?): Any? {
        val m = input as Map<*, *>
        return observe {
            val r = Digest.semanticDigest(m["definition"])
            linkedMapOf("digest" to r.digest, "version" to r.version)
        }
    }

    private inline fun observe(block: () -> Any?): Any? = try {
        block()
    } catch (e: CanonicalizationError) {
        mapOf("error" to linkedMapOf("code" to e.code, "path" to e.path, "name" to "CanonicalizationError"))
    } catch (e: MiniJson.JsonSyntaxException) {
        mapOf("error" to linkedMapOf("code" to null, "name" to "SyntaxError", "message" to e.message))
    }
}
