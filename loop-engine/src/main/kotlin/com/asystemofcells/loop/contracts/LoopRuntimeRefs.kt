// Apache-2.0 (owner decision D5, 2026-12-09); the android-ide-core originals still say LICENSE-PENDING.
//
// MOVED COPY (WP-10, loop-engine completion plan §2.2). Source: mbaliga/android-ide-core @ a7e64b1,
// contracts/kotlin/LoopActivationContracts.kt, LoopAuthoringContracts.kt, LoopPackageContracts.kt and LoopResultAndLineageContracts.kt (only the declarations LoopRuntimeContracts.kt uses). The declarations below are copied verbatim; only the package changed, from
// dev.fonebrew.contracts.loops to com.asystemofcells.loop.contracts (one package for the whole loop contract here), and
// imports between the two Fonebrew packages were dropped because they are now the same package.
// Fonebrew keeps its own copy, to become typealiases onto these types when it adopts this module.
// Do not edit semantics here without the matching change upstream (docs/ratified/loops/AMENDMENTS.md).

package com.asystemofcells.loop.contracts

private val SEMANTIC_DIGEST_PATTERN = Regex("^sha256:[0-9a-f]{64}\$")

private val SEMVER_REGEX = Regex("^\\d+\\.\\d+\\.\\d+(-[0-9A-Za-z.-]+)?(\\+[0-9A-Za-z.-]+)?$")

/**
 * Points at another durable object (a [LoopCompatibilityReport], a [BindingProfile], a receipt)
 * by its own FB-RAT-COM-002 `objectId`, with an optional integrity pin (FB-RAT-COM-005).
 * Deliberately NOT [dev.fonebrew.contracts.common.ArtifactRef] — that type describes a byte
 * artifact's storage location; these references are to structured JSON documents already
 * modeled by their own data classes in this file, not opaque byte blobs.
 */
data class DurableObjectRef(
    val objectId: String,
    val digest: IntegrityRef? = null
) {
    init {
        require(objectId.isNotBlank()) { "DurableObjectRef.objectId must be non-blank." }
    }
}

/** §15's exact actor-class vocabulary — the same one LOOP_FORK_LINEAGE_CONTRACT.md §3 reuses for lineage events rather than reinventing (a lineage event and a draft revision are the same kind of fact). */
enum class ActorClass { USER, DISTILLER, AI_PROPOSAL, IMPORT_MIGRATION, UPSTREAM_APPLY }

/** The "base revision" a [LoopSemanticDiff] was computed against (§6) — either a [LoopDraft] revision or an immutable release identity tuple (LOOP_FORK_LINEAGE_CONTRACT.md §10 "comparison MUST occur only against immutable snapshots"). */
sealed interface BaseRevisionRef {
    data class DraftBase(val draftId: String, val draftRevisionNumber: Long) : BaseRevisionRef {
        init {
            require(draftId.isNotBlank()) { "BaseRevisionRef.DraftBase.draftId must be non-blank." }
            require(draftRevisionNumber >= 0) { "BaseRevisionRef.DraftBase.draftRevisionNumber must be >= 0." }
        }
    }

    data class ReleaseBase(val loopId: String, val semanticVersion: String, val packageDigest: String) : BaseRevisionRef {
        init {
            require(loopId.isNotBlank()) { "BaseRevisionRef.ReleaseBase.loopId must be non-blank." }
            require(semanticVersion.isNotBlank()) { "BaseRevisionRef.ReleaseBase.semanticVersion must be non-blank." }
            require(SEMANTIC_DIGEST_PATTERN.matches(packageDigest)) { "BaseRevisionRef.ReleaseBase.packageDigest must match 'sha256:<64 lowercase hex>' (got '$packageDigest')." }
        }
    }
}

/**
 * The {loopId, semanticVersion, packageContentDigest} tuple LOOP_ENGINEERING_SPEC_V2.1.md §14
 * defines a release's identity as ("A release is identified by {loopId, semanticVersion,
 * packageDigest, publisherKeyFingerprint}" — publisherKeyFingerprint is carried as
 * [LoopPackageSignature]'s own sibling field rather than duplicated inside this tuple, since
 * LOOP_PACKAGE_SPEC.md §11 binds it to the signature independently).
 */
data class ReleaseIdentity(
    val loopId: String,
    val semanticVersion: String,
    val packageContentDigest: IntegrityRef
) {
    init {
        require(loopId.isNotBlank()) { "ReleaseIdentity.loopId must be non-blank." }
        require(semanticVersion.matches(SEMVER_REGEX)) {
            "ReleaseIdentity.semanticVersion must be SemVer 2.0.0 (got '$semanticVersion')."
        }
    }
}

/**
 * RES-004 correction (§6): renamed from the source draft's unsupportable `RUNTIME_ATTESTED`. No
 * implementable signing-key option in the source pack's own analysis supports a genuine
 * runtime-attestation claim on a sideload-first Android app (a self-generated Keystore key has no
 * root of trust; an app-embedded secret is trivially extractable from a sideloaded APK; hardware
 * key attestation cuts against this product's sovereignty/sideload-first posture and is not
 * adopted). [SELF_SIGNED_RECEIPT] proves only pseudonymous key continuity across shares.
 * [UNSIGNED] is the explicit no-key marker §3 requires ("never silently omitted") rather than a
 * missing field.
 */
enum class VerificationClaimLabel { SELF_SIGNED_RECEIPT, UNSIGNED }

private const val SELF_SIGNED_RECEIPT_CLAIM_TEXT =
    "The same signing key produced this receipt and any other receipts under it (pseudonymous " +
        "continuity only). This does NOT prove a genuine Fonebrew runtime, a specific device, or " +
        "an unmodified app produced it, and does NOT prove the loop is safe, correct, " +
        "representative, or suitable for another user."

private const val UNSIGNED_CLAIM_TEXT =
    "This receipt is unsigned: no local signing key was available. No continuity claim can be made at all."

/**
 * §6: the only claim a verifier MAY draw from a valid [SELF_SIGNED_RECEIPT] signature is
 * pseudonymous key continuity — never runtime authenticity, device identity, or correctness of any
 * kind. `claimText` is fixed to the exact honest wording per [label] — this constructor enforces
 * that as a compile-time-checked invariant (construction throws if `claimText` does not match),
 * strictly stronger than loop-result-share.schema.json's `const` keyword, which only a schema
 * validator run enforces.
 */
data class VerificationClaim(
    val label: VerificationClaimLabel,
    val claimText: String,
    val signingKeyFingerprint: String? = null
) {
    init {
        when (label) {
            VerificationClaimLabel.SELF_SIGNED_RECEIPT -> {
                require(claimText == SELF_SIGNED_RECEIPT_CLAIM_TEXT) {
                    "VerificationClaim: label=SELF_SIGNED_RECEIPT requires the exact fixed claimText from LOOP_RESULT_SHARING_CONTRACT.md §6 (RES-004 correction)."
                }
                requireNotNull(signingKeyFingerprint) {
                    "VerificationClaim: label=SELF_SIGNED_RECEIPT requires a non-null signingKeyFingerprint."
                }
            }
            VerificationClaimLabel.UNSIGNED -> {
                require(claimText == UNSIGNED_CLAIM_TEXT) {
                    "VerificationClaim: label=UNSIGNED requires the exact fixed unsigned-marker claimText (§3, 'never silently omitted')."
                }
                require(signingKeyFingerprint == null) {
                    "VerificationClaim: label=UNSIGNED must not carry a signingKeyFingerprint."
                }
            }
        }
    }
}

/** capability-ids.v1.json's exact 8-value `category` enum — never a specific reverse-DNS capability ID (§4). */
enum class CapabilityCategory(val wireValue: String) {
    WORKSPACE("workspace"), EXECUTION("execution"), DEVICE("device"), NETWORK("network"),
    SECRET("secret"), MODEL("model"), MARKETPLACE("marketplace"), RELEASE("release");

    companion object {
        fun fromWireValue(value: String): CapabilityCategory =
            entries.firstOrNull { it.wireValue == value }
                ?: throw IllegalArgumentException("Unknown CapabilityCategory wire value: $value")
    }
}

