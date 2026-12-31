package com.asystemofcells.access

/**
 * Hiding and erasing are two different acts.
 *
 * Hiding takes a record out of sight, destroys nothing and can be undone by one person. Erasing cannot be undone, so it
 * needs a separate yes for each required part, each from a different person, with the last part given last.
 */
data class Yes(val part: String, val personId: String, val atEpochMillis: Long)

sealed class Removal {
    object Ready : Removal()
    data class Waiting(val missing: List<String>) : Removal()
    object SamePerson : Removal()
    object OutOfOrder : Removal()
}

class ErasurePolicy(
    /** The parts that must agree. The last one is the closing yes, and counts only after all the others. */
    private val parts: List<String>,
    private val lapsesAfterMillis: Long = 30L * 24 * 60 * 60 * 1000,
) {
    init {
        require(parts.size >= 2) { "Erasing needs at least two different people" }
        require(parts.toSet().size == parts.size) { "Each part is named once" }
    }

    fun check(yeses: List<Yes>, nowEpochMillis: Long): Removal {
        val live = yeses
            .filter { it.part in parts && nowEpochMillis - it.atEpochMillis <= lapsesAfterMillis }
            .groupBy { it.part }
            .mapValues { (_, all) -> all.minByOrNull { it.atEpochMillis }!! }
        if (live.values.map { it.personId }.toSet().size < live.size) return Removal.SamePerson
        val closing = live[parts.last()]
        if (closing != null && live.values.any { it.atEpochMillis > closing.atEpochMillis }) return Removal.OutOfOrder
        val missing = parts.filter { it !in live }
        if (closing != null && missing.isNotEmpty()) return Removal.OutOfOrder
        return if (missing.isEmpty()) Removal.Ready else Removal.Waiting(missing)
    }
}
