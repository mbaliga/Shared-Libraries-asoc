// Apache-2.0 (owner decision D5, 2026-12-09); the android-ide-core originals still say LICENSE-PENDING.
//
// MOVED COPY (WP-10, loop-engine completion plan §2.2). Source: mbaliga/android-ide-core @ a7e64b1,
// contracts/kotlin/CommonContracts.kt (only the declarations the loop runtime contracts use). The declarations below are copied verbatim; only the package changed, from
// dev.fonebrew.contracts.common to com.asystemofcells.loop.contracts (one package for the whole loop contract here), and
// imports between the two Fonebrew packages were dropped because they are now the same package.
// Fonebrew keeps its own copy, to become typealiases onto these types when it adopts this module.
// Do not edit semantics here without the matching change upstream (docs/ratified/loops/AMENDMENTS.md).

package com.asystemofcells.loop.contracts

/**
 * FB-RAT-COM-007: what happened to any side effect the failed operation attempted.
 * UNKNOWN MUST be used rather than guessing NONE when the producer cannot determine the
 * outcome (e.g. a network write that timed out after the request left the device).
 */
enum class SideEffectState { NONE, PARTIAL, COMPLETED, UNKNOWN }

/** FB-RAT-COM-005: SHA-256 (or stronger) digest + exact byte length. */
enum class DigestAlgorithm(val wireValue: String) {
    SHA_256("SHA-256"),
    SHA_384("SHA-384"),
    SHA_512("SHA-512");

    companion object {
        fun fromWireValue(value: String): DigestAlgorithm =
            entries.firstOrNull { it.wireValue == value }
                ?: throw IllegalArgumentException("Unknown DigestAlgorithm wire value: $value")
    }
}

/**
 * FB-RAT-COM-005 integrity: SHA-256+ digest and byte length on artifacts/manifests/
 * receipts. `digestHex` MUST be lowercase hex of exactly the length implied by
 * `algorithm` (64/96/128 hex chars for SHA-256/384/512 respectively) — the JSON Schema
 * counterpart enforces this length structurally per algorithm; callers constructing this
 * type directly are expected to uphold the same invariant.
 */
data class IntegrityRef(
    val algorithm: DigestAlgorithm,
    val digestHex: String,
    val byteLength: Long
)

/** Where an ArtifactRef's bytes actually live. */
enum class StorageKind { LOCAL_FS, CONTENT_ADDRESSED_STORE, GIT_HOST, REMOTE_URL }

/**
 * Kind-specific locator for an artifact's bytes. Readers resolving a LOCAL_FS locator
 * MUST reject any '..' path segment and MUST verify the normalized path stays within the
 * artifact store's configured root (see
 * fixtures/common/adversarial/artifact-ref-path-traversal.adversarial.json) — this data
 * class does not perform that check itself; it is a resolver-side obligation.
 */
data class StorageLocation(
    val kind: StorageKind,
    val locator: String
) {
    init {
        require(locator.isNotBlank()) { "StorageLocation.locator must be non-blank." }
    }
}

/** Whether an ArtifactRef's digest+size have been independently re-checked since issue. */
enum class VerificationState { UNVERIFIED, VERIFIED, FAILED, EXPIRED }

/**
 * Stable identity + version of whatever produced a contract instance.
 * FB-RAT-COM-003 (producerVersion), FB-RAT-COM-008 (provenance minimum — the `name`/
 * `instanceId` pair is part of "initiating principal" when the producer *is* the principal,
 * e.g. an automated CI producer).
 */
data class ProducerRef(
    val name: String,
    val version: String,
    val instanceId: String? = null
)

/**
 * FB-RAT-COM-008 provenance minimum: source location, project revision, initiating
 * principal, evidence links, for the execution/import result that produced an artifact.
 */
data class ProducerReceiptRef(
    val receiptObjectId: String,
    val producer: ProducerRef,
    val sourceLocation: String,
    val projectRevision: String,
    val initiatingPrincipal: String,
    val evidenceLinks: List<String> = emptyList()
) {
    init {
        require(receiptObjectId.isNotBlank()) { "ProducerReceiptRef.receiptObjectId must be non-blank (FB-RAT-COM-002)." }
        require(sourceLocation.isNotBlank()) { "ProducerReceiptRef.sourceLocation must be non-blank (FB-RAT-COM-008)." }
        require(projectRevision.isNotBlank()) { "ProducerReceiptRef.projectRevision must be non-blank (FB-RAT-COM-008)." }
        require(initiatingPrincipal.isNotBlank()) { "ProducerReceiptRef.initiatingPrincipal must be non-blank (FB-RAT-COM-008)." }
    }
}

/**
 * A digest-addressed reference to a byte artifact: id, mediaType, digest, storage
 * location, verification state, and (when available) the provenance receipt that
 * produced it (FB-RAT-COM-011). Typically carried as the `payload` of a
 * `ContractEnvelope<ArtifactRef>`.
 *
 * @param sizeBytes MUST equal `digest.byteLength` — kept as a separate field because
 *   ArtifactRef is frequently filtered/sorted by size without needing to reach into
 *   `digest`.
 */
data class ArtifactRef(
    val id: String,
    val mediaType: String,
    val digest: IntegrityRef,
    val sizeBytes: Long,
    val storageLocation: StorageLocation,
    val verificationState: VerificationState,
    val producerReceipt: ProducerReceiptRef? = null,
    val unknownFields: Map<String, Any?> = emptyMap()
) {
    init {
        require(id.isNotBlank()) { "ArtifactRef.id must be non-blank (FB-RAT-COM-002)." }
        require(mediaType.matches(Regex("^[\\w.+-]+/[\\w.+-]+$"))) {
            "ArtifactRef.mediaType must look like an IANA media type (got '$mediaType')."
        }
        require(sizeBytes == digest.byteLength) {
            "ArtifactRef.sizeBytes (${sizeBytes}) must equal digest.byteLength (${digest.byteLength})."
        }
    }
}

