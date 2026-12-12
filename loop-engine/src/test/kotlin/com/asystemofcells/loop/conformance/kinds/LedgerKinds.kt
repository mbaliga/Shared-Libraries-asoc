package com.asystemofcells.loop.conformance.kinds

import com.asystemofcells.loop.engine.Ledger
import com.asystemofcells.loop.engine.Pricing

/** JVM handler for the `ledger` kind (same input forms and observations as the JS handler). */
object LedgerKinds {
    private val LEDGER_FIELDS = listOf("nodeId", "model", "provider", "tier", "inputTokens", "outputTokens", "estCostMinor", "measuredCostMinor", "costSource", "status", "attempt")
    fun ledgerRows(rows: List<Map<String, Any?>>) = rows.map { r -> LEDGER_FIELDS.associateWith { r[it] } }

    fun ledger(input: Any?): Any? {
        val m = input as Map<*, *>
        if (m["op"] == "readTag") return mapOf("value" to Ledger.readTag(m["metadata"] as Map<*, *>?, m["tag"] as String))
        if (m["op"] == "treeTags") {
            var n = 0
            val nodes = Ledger.toTreeNodes("o", m["result"] as Map<*, *>, "run") { "n${n++}" }
            return mapOf("keys" to ((nodes.getOrNull(1)?.get("metadata") as? Map<*, *>)?.keys?.map { it as String }?.sorted() ?: emptyList()))
        }
        val r = m["result"] as Map<*, *>? ?: return BudgetKinds.scripted(LinkedHashMap(m).apply { put("observeLedger", true) })
        var n = 0
        val nodes = Ledger.toTreeNodes("o", r, "run") { "n${n++}" }
        val book = Pricing.PricingBook.fromJson(m["pricingBook"] as Map<*, *>?) ?: Pricing.PricingBook()
        val ids = m["tokenizerIds"] as Map<*, *>?
        val rows = Ledger.toLedgerEntries(r, nodes, "run", pricingBook = book, resolveTokenizerId = if (ids != null) { x -> (ids[x] as String?) ?: x } else { x -> x })
        return linkedMapOf("rows" to ledgerRows(rows), "measuredTotalMinor" to Ledger.measuredTotalMinor(rows))
    }
}
