package com.asystemofcells.loop.engine

/**
 * `${key}` placeholder substitution for a parameterized run (port of web/loop-engine/params.js, itself a port of
 * Fonebrew LoopParams). Specs come from the definition's objective plus each node's `config.systemPrompt`; a run
 * refuses to start while a key has no value.
 */
object Params {
    private val PLACEHOLDER = Regex("\\$\\{([^}]+)\\}")

    fun placeholdersIn(text: String?): List<String> {
        val out = ArrayList<String>()
        for (m in PLACEHOLDER.findAll(text ?: "")) if (m.groupValues[1] !in out) out.add(m.groupValues[1])
        return out
    }

    /** Every distinct placeholder in [objective] and each node's `config.systemPrompt`, first-seen order. */
    fun scan(definition: Map<*, *>, objective: String?): List<String> {
        val keys = ArrayList<String>()
        fun add(t: String?) { for (k in placeholdersIn(t)) if (k !in keys) keys.add(k) }
        add(objective)
        for (n in (definition["nodes"] as? List<*>).orEmpty()) {
            val sp = ((n as? Map<*, *>)?.get("config") as? Map<*, *>)?.get("systemPrompt")
            if (sp is String) add(sp)
        }
        return keys
    }

    fun missing(definition: Map<*, *>, objective: String?, params: Map<*, *>): List<String> = scan(definition, objective).filter { !params.containsKey(it) }

    /** A key absent from [params] is left untouched. */
    fun substitute(text: String?, params: Map<*, *>): String =
        PLACEHOLDER.replace(text ?: "") { m -> if (params.containsKey(m.groupValues[1])) Js.toStringValue(params[m.groupValues[1]]) else m.value }
}
