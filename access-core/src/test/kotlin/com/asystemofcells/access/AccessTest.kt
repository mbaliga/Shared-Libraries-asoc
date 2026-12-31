package com.asystemofcells.access

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class AccessTest {
    private val policy = RolePolicy(
        choices = mapOf(Reach.TEAM to setOf("leave.approve", "travel.approve", "team.manage"), Reach.SELF to setOf("letter.ask")),
        always = mapOf(Reach.TEAM to setOf("record.view")),
        implies = mapOf("team.manage" to setOf("device.manage")),
    )

    @Test fun customRoleKeepsOnlyWhatMayBeTicked() {
        val role = policy.custom("Lead", Reach.TEAM, listOf("leave.approve", "people.manage"))
        assertEquals(setOf("leave.approve", "record.view"), role.permissions)
    }

    @Test fun aTickCanBringAnotherWithIt() {
        assertEquals(setOf("team.manage", "device.manage", "record.view"), policy.custom("Lead", Reach.TEAM, listOf("team.manage")).permissions)
    }

    @Test fun nobodyChangesTheirOwnAccessAndTheLastAdminStays() {
        assertEquals(AccessChangeRefusal.OWN_ACCESS, refuseAccessChange("a", "a", removesAdmin = false, adminCount = 3))
        assertEquals(AccessChangeRefusal.LAST_ADMIN, refuseAccessChange("a", "b", removesAdmin = true, adminCount = 1))
        assertNull(refuseAccessChange("a", "b", removesAdmin = true, adminCount = 2))
    }

    private val erasure = ErasurePolicy(listOf("employee", "hr", "admin"))
    private fun yes(part: String, person: String, at: Long) = Yes(part, person, at)

    @Test fun erasingWaitsForEveryPart() {
        assertEquals(Removal.Waiting(listOf("hr", "admin")), erasure.check(listOf(yes("employee", "e", 1)), 10))
        assertEquals(Removal.Ready, erasure.check(listOf(yes("hr", "h", 1), yes("employee", "e", 2), yes("admin", "a", 3)), 10))
    }

    @Test fun onePersonCannotGiveTwoYeses() {
        assertEquals(Removal.SamePerson, erasure.check(listOf(yes("employee", "h", 1), yes("hr", "h", 2)), 10))
    }

    @Test fun theClosingYesComesLast() {
        assertEquals(Removal.OutOfOrder, erasure.check(listOf(yes("admin", "a", 1), yes("employee", "e", 2)), 10))
        assertEquals(Removal.OutOfOrder, erasure.check(listOf(yes("employee", "e", 1), yes("admin", "a", 2)), 10))
    }

    @Test fun aYesLapses() {
        val month = 30L * 24 * 60 * 60 * 1000
        assertEquals(Removal.Waiting(listOf("employee", "hr", "admin")), erasure.check(listOf(yes("employee", "e", 0)), month + 1))
    }
}
