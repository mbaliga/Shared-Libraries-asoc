package com.asystemofcells.security

enum class Check { LOCATION, DEVICE, FACE, VOICE }

enum class Status { PASS, FAIL, DECLINED, UNAVAILABLE, LOST, LOCKED }

enum class Decision { ALLOW, FLAG, BLOCK, ASK_APPROVAL }

/** How far a result can be trusted. Even SERVER_VERIFIABLE covers the device unlock only. */
enum class Assurance { SERVER_VERIFIABLE, DEVICE, CAMERA, NONE }

/**
 * Which checks an app wants. Face and voice can be fooled by a good enough photo, recording or fake camera, so a
 * gate that uses either must also require the device unlock, unless [biometricAlone] accepts that risk.
 */
data class Gate(
    val require: Set<Check> = emptySet(),
    val oneOf: Set<Check> = emptySet(),
    val approvalFallback: Boolean = false,
    val biometricAlone: Boolean = false,
) {
    init {
        require(require.isNotEmpty() || oneOf.isNotEmpty()) { "A gate with no checks lets everyone in" }
        require((require intersect oneOf).isEmpty()) { "A check is listed twice" }
        require(Check.LOCATION !in oneOf) { "Location cannot be one of a choice; require it" }
        val camera = (require + oneOf).any { it == Check.FACE || it == Check.VOICE }
        require(!camera || Check.DEVICE in require || biometricAlone) { "Face and voice need the device unlock beside them" }
    }
}

data class Outcome(val decision: Decision, val reasons: List<String>, val assurance: Assurance)

/** The same rule as `decide` in web/security-kit/policy.js. [status] has no entry for a check that was not run. */
fun decide(gate: Gate, status: Map<Check, Status>, location: LocationResult? = null, serverVerifiable: Boolean = false): Outcome {
    val reasons = mutableListOf<String>()
    var blocked = false
    var flagged = false
    var failedHard = false
    fun passed(c: Check) = status[c] == Status.PASS
    fun why(c: Check) = "${c.name.lowercase()}:${status[c]?.name?.lowercase() ?: "not-run"}"

    for (c in gate.require) {
        if (c == Check.LOCATION) {
            if (location == null) {
                blocked = true
                failedHard = true
                reasons += "location:not-run"
                continue
            }
            reasons += location.flags.map { "location:${it.name}" }
            if (location.action == Action.BLOCK) {
                blocked = true
                failedHard = true
            }
            if (location.action == Action.FLAG) flagged = true
        } else if (!passed(c)) {
            blocked = true
            reasons += why(c)
        }
    }
    if (gate.oneOf.isNotEmpty() && gate.oneOf.none(::passed)) {
        blocked = true
        reasons += gate.oneOf.map(::why)
    }

    val assurance = when {
        passed(Check.DEVICE) -> if (serverVerifiable) Assurance.SERVER_VERIFIABLE else Assurance.DEVICE
        passed(Check.FACE) || passed(Check.VOICE) -> Assurance.CAMERA
        else -> Assurance.NONE
    }
    var decision = when {
        blocked -> Decision.BLOCK
        flagged -> Decision.FLAG
        else -> Decision.ALLOW
    }
    if (blocked && !failedHard && gate.approvalFallback) decision = Decision.ASK_APPROVAL
    return Outcome(decision, reasons, assurance)
}
