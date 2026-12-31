package com.asystemofcells.graph

/**
 * A graph of how records link up, filtered for one viewer before anything walks it.
 *
 * The posture follows the migrant-worker welfare platform's property graph: it holds ids, kinds and links, never
 * names or amounts. The host reads those from their own records, under their own permissions and audit log.
 * Common stdlib only, so it can move to Kotlin Multiplatform for an iOS client.
 */
data class Node(val id: String, val kind: String)

data class Edge(val from: String, val type: String, val to: String)

/**
 * What one viewer gets of a node.
 *
 * [LOCKED] says the thing is there and nothing else, for things everybody is known to have (pay). Where the mere
 * existence of a thing tells something (a warning letter, a medical claim), answer [ABSENT].
 */
enum class Sight { OPEN, LOCKED, ABSENT }

/** One way from the start to [end]: [steps] is what an answer shows as the path it came by. */
data class Path(val end: String, val steps: List<Edge>)

class Graph(nodes: Collection<Node>, private val edges: Collection<Edge>) {
    private val nodes: Map<String, Node> = nodes.associateBy { it.id }

    /**
     * @param sight what this viewer gets of each node. The host decides, from its roles.
     * @param shows whether this viewer gets a link between two things they can see. A colleague may see both an
     *   absence and a goal, and still not be told that one is for the other.
     */
    fun viewFor(sight: (Node) -> Sight, shows: (Edge) -> Boolean = { true }): View {
        val seen = nodes.values.associate { it.id to sight(it) }
        val kept = nodes.filterKeys { seen[it] != Sight.ABSENT }
        val links = edges.filter {
            it.from in kept && it.to in kept &&
                (seen[it.from] == Sight.OPEN || seen[it.to] == Sight.OPEN) &&
                shows(it)
        }
        return View(kept, kept.keys.filterTo(mutableSetOf()) { seen[it] == Sight.LOCKED }, links)
    }
}

/** What one viewer may see. Every query runs on this, never on the whole [Graph]. */
class View internal constructor(
    val nodes: Map<String, Node>,
    val locked: Set<String>,
    val edges: List<Edge>,
) {
    /**
     * Everything [start] touches within [maxSteps] links, nearest first, one shortest path each. Links are followed
     * both ways. A locked node can be reached but is never walked through.
     */
    fun touches(start: String, maxSteps: Int = 3): List<Path> {
        if (start !in nodes || start in locked) return emptyList()
        val around = HashMap<String, MutableList<Pair<Edge, String>>>()
        for (edge in edges) {
            around.getOrPut(edge.from) { mutableListOf() }.add(edge to edge.to)
            around.getOrPut(edge.to) { mutableListOf() }.add(edge to edge.from)
        }
        val reached = mutableSetOf(start)
        val found = mutableListOf<Path>()
        var front = listOf(Path(start, emptyList()))
        repeat(maxSteps) {
            val next = mutableListOf<Path>()
            for (path in front) {
                if (path.end in locked) continue
                for ((edge, other) in around[path.end].orEmpty()) {
                    if (reached.add(other)) next.add(Path(other, path.steps + edge))
                }
            }
            found.addAll(next)
            front = next
        }
        return found
    }
}
