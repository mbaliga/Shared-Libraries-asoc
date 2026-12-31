package com.asystemofcells.access

/**
 * A role is a reach (which records) plus ticked permissions (what may be done with them).
 *
 * Carried over from the migrant-worker welfare platform's role model, with its domain names taken out: the host app
 * names its own permissions. Common stdlib only, so it can move to Kotlin Multiplatform for an iOS client.
 */
enum class Reach { SELF, TEAM, DEPARTMENT, ORGANISATION }

data class Role(val name: String, val reach: Reach, val permissions: Set<String>, val builtIn: Boolean = false)

/**
 * What an administrator's own roles may hold.
 *
 * @property choices what may be ticked for each reach. Anything left out (managing people and roles, the last yes before a
 *   record is erased) stays with the built-in administrator.
 * @property always what a reach cannot work without.
 * @property implies ticking the key also grants the value.
 */
class RolePolicy(
    private val choices: Map<Reach, Set<String>>,
    private val always: Map<Reach, Set<String>> = emptyMap(),
    private val implies: Map<String, Set<String>> = emptyMap(),
) {
    fun custom(name: String, reach: Reach, ticked: Collection<String>): Role {
        val granted = ticked.filter { it in choices[reach].orEmpty() }.toMutableSet()
        granted += always[reach].orEmpty()
        granted.toList().forEach { granted += implies[it].orEmpty() }
        return Role(name, reach, granted)
    }
}

enum class AccessChangeRefusal { OWN_ACCESS, LAST_ADMIN }

/** Nobody changes their own access, and the last administrator stays one. Returns null when the change may go ahead. */
fun refuseAccessChange(actorId: String, targetId: String, removesAdmin: Boolean, adminCount: Int): AccessChangeRefusal? = when {
    actorId == targetId -> AccessChangeRefusal.OWN_ACCESS
    removesAdmin && adminCount <= 1 -> AccessChangeRefusal.LAST_ADMIN
    else -> null
}
