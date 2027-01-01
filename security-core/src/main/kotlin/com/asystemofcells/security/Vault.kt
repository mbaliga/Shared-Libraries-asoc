package com.asystemofcells.security

import java.nio.ByteBuffer
import java.util.Base64

/** Where the vault keeps its few strings: SharedPreferences, a file, a table. */
interface Store {
    fun get(key: String): String?
    fun put(key: String, value: String)
    fun remove(key: String)
}

/** Encrypts for storage. [context] is bound in, so a record cannot be moved under another name. */
interface Sealer {
    fun seal(plain: ByteArray, context: String): ByteArray
    fun open(sealed: ByteArray, context: String): ByteArray
}

enum class Biometric { FACE, VOICE }

/**
 * Consent, sealed templates and the try counter. Nothing is saved for a person without consent on record, and
 * withdrawing it deletes their templates at once. Not safe for two threads at the same time.
 */
class Vault(
    private val store: Store,
    private val sealer: Sealer,
    private val now: () -> Long = System::currentTimeMillis,
    private val maxTries: Int = 5,
    private val lockMillis: Long = 15 * 60_000L,
) {
    private fun name(what: String, kind: Biometric, subject: String): String {
        require(subject.isNotEmpty()) { "A person id is needed" }
        return "$what:${kind.name.lowercase()}:${Base64.getUrlEncoder().encodeToString(subject.toByteArray())}"
    }

    fun grantConsent(subject: String, kind: Biometric, noticeVersion: String, purpose: String) {
        require(noticeVersion.isNotEmpty() && purpose.isNotEmpty()) { "Consent needs a notice version and a purpose" }
        val about = Base64.getEncoder().encodeToString("$noticeVersion\n$purpose".toByteArray())
        store.put(name("consent", kind, subject), "granted|${now()}|$about")
    }

    fun hasConsent(subject: String, kind: Biometric) = store.get(name("consent", kind, subject))?.startsWith("granted|") == true

    fun withdrawConsent(subject: String, kind: Biometric) {
        store.remove(name("template", kind, subject))
        store.remove(name("tries", kind, subject))
        val record = store.get(name("consent", kind, subject)) ?: return
        if (record.startsWith("granted|")) store.put(name("consent", kind, subject), "withdrawn|${now()}|$record")
    }

    fun erase(subject: String) {
        for (kind in Biometric.entries) for (what in listOf("template", "tries", "consent")) store.remove(name(what, kind, subject))
    }

    fun save(subject: String, kind: Biometric, modelId: String, samples: List<FloatArray>) {
        check(hasConsent(subject, kind)) { "No consent on record" }
        require(samples.isNotEmpty() && samples.all { it.size == samples[0].size })
        val bytes = ByteBuffer.allocate(8 + samples.size * samples[0].size * 4).putInt(samples.size).putInt(samples[0].size)
        samples.forEach { s -> s.forEach(bytes::putFloat) }
        val sealed = sealer.seal(bytes.array(), "${kind.name}|$subject|$modelId")
        store.put(name("template", kind, subject), "$modelId|${Base64.getEncoder().encodeToString(sealed)}")
        store.remove(name("tries", kind, subject))
    }

    /** The samples, or null when there are none that can be used: never enrolled, another model, or unreadable. */
    fun load(subject: String, kind: Biometric, modelId: String): List<FloatArray>? {
        if (!hasConsent(subject, kind)) return null
        val record = store.get(name("template", kind, subject)) ?: return null
        if (record.substringBefore('|') != modelId) return null
        return runCatching {
            val plain = sealer.open(Base64.getDecoder().decode(record.substringAfter('|')), "${kind.name}|$subject|$modelId")
            val bytes = ByteBuffer.wrap(plain)
            val count = bytes.getInt()
            val size = bytes.getInt()
            List(count) { FloatArray(size) { bytes.getFloat() } }
        }.getOrNull()
    }

    fun lockedUntil(subject: String, kind: Biometric): Long? =
        store.get(name("tries", kind, subject))?.substringAfter('|')?.toLongOrNull()?.takeIf { it > now() }

    fun recordTry(subject: String, kind: Biometric, passed: Boolean) {
        val key = name("tries", kind, subject)
        if (passed) {
            store.remove(key)
            return
        }
        val before = store.get(key)
        val until = before?.substringAfter('|')?.toLongOrNull() ?: 0L
        val failed = (if (until in 1..now()) 0 else before?.substringBefore('|')?.toIntOrNull() ?: 0) + 1
        store.put(key, "$failed|${if (failed >= maxTries) now() + lockMillis else 0L}")
    }
}
