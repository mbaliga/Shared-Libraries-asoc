package com.asystemofcells.audit

import java.security.MessageDigest

/**
 * An append-only log in which each entry's hash covers the one before it, so a changed or removed entry shows.
 * Carried over from the migrant-worker welfare platform's audit log, without its database, Spring and Jackson.
 *
 * The caller stores the entries and must serialise appends, so that chain order equals storage order.
 * [detail] is for non-personal facts only: it can never be edited afterwards.
 */
data class Entry(
    val atEpochSecond: Long,
    val atMicros: Int,
    val actorId: String?,
    val actorRole: String?,
    val action: String,
    val entity: String,
    val entityId: String?,
    val reason: String?,
    val detail: Map<String, String> = emptyMap(),
)

class Link(val entry: Entry, val previousHash: ByteArray, val hash: ByteArray)

/** The first entry follows 32 zero bytes. */
fun genesisHash(): ByteArray = ByteArray(32)

/** Length-prefixed fields, so that no value can run into the next one. */
fun entryHash(previousHash: ByteArray, entry: Entry): ByteArray {
    val text = StringBuilder()
    text.append(entry.atEpochSecond).append('.').append(entry.atMicros).append('|')
    fun field(value: String?) {
        if (value == null) text.append("~|") else text.append(value.length).append(':').append(value).append('|')
    }
    listOf(entry.actorId, entry.actorRole, entry.action, entry.entity, entry.entityId, entry.reason).forEach(::field)
    text.append(entry.detail.size).append('{')
    for ((key, value) in entry.detail.toSortedMap()) {
        field(key)
        field(value)
    }
    val digest = MessageDigest.getInstance("SHA-256")
    digest.update(previousHash)
    digest.update(text.toString().toByteArray(Charsets.UTF_8))
    return digest.digest()
}

fun append(previous: Link?, entry: Entry): Link {
    val before = previous?.hash ?: genesisHash()
    return Link(entry, before, entryHash(before, entry))
}

/** The index of the first link that does not hold, or null when the whole chain does. */
fun firstBroken(chain: List<Link>): Int? {
    var previous = genesisHash()
    chain.forEachIndexed { index, link ->
        if (!MessageDigest.isEqual(link.previousHash, previous)) return index
        if (!MessageDigest.isEqual(link.hash, entryHash(previous, link.entry))) return index
        previous = link.hash
    }
    return null
}
