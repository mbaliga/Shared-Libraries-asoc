package com.asystemofcells.security

import java.nio.ByteBuffer
import java.util.Base64

/** Where the vault keeps its few strings: SharedPreferences, a file, a table. */
interface Store {
    fun get(key: String): String?
    fun put(key: String, value: String)
    fun remove(key: String)
    fun keys(): Set<String>
}

/** Encrypts for storage. [context] is bound in, so a record cannot be moved under another name. */
interface Sealer {
    fun seal(plain: ByteArray, context: String): ByteArray
    fun open(sealed: ByteArray, context: String): ByteArray
}

enum class Biometric { FACE, VOICE }

/**
 * Consent, sealed templates and the try counter. Nothing is saved for a person without consent on record, and
 * withdrawing it deletes their templates at once. Use one Vault per store: its changes wait for one another.
 * The lock goes by the device's clock, so someone who can change the clock can end it early.
 */
class Vault(
    private val store: Store,
    private val sealer: Sealer,
    private val now: () -> Long = System::currentTimeMillis,
    private val maxTries: Int = 5,
    private val lockMillis: Long = 15 * 60_000L,
    private val retainDays: Int = 365,
) {
    private fun name(what: String, kind: Biometric, subject: String): String {
        require(subject.isNotEmpty()) { "A person id is needed" }
        return "$what:${kind.name.lowercase()}:${Base64.getUrlEncoder().encodeToString(subject.toByteArray())}"
    }

    @Synchronized
    fun grantConsent(subject: String, kind: Biometric, noticeVersion: String, purpose: String) {
        require(noticeVersion.isNotEmpty() && purpose.isNotEmpty()) { "Consent needs a notice version and a purpose" }
        // A new yes never revives what was recorded under an old one.
        if (!hasConsent(subject, kind)) store.remove(name("template", kind, subject))
        val about = Base64.getEncoder().encodeToString("$noticeVersion\n$purpose".toByteArray())
        store.put(name("consent", kind, subject), "granted|${now()}|$about")
    }

    fun hasConsent(subject: String, kind: Biometric) = store.get(name("consent", kind, subject))?.startsWith("granted|") == true

    /** Deletes the template. The count of wrong tries stays, so this cannot be used to clear a lock. */
    @Synchronized
    fun withdrawConsent(subject: String, kind: Biometric) {
        // Consent goes first: if the delete then fails, what is left can no longer be used.
        val record = store.get(name("consent", kind, subject))
        if (record?.startsWith("granted|") == true) store.put(name("consent", kind, subject), "withdrawn|${now()}|$record")
        store.remove(name("template", kind, subject))
    }

    @Synchronized
    fun erase(subject: String) {
        for (kind in Biometric.entries) {
            withdrawConsent(subject, kind)
            for (what in listOf("tries", "consent")) store.remove(name(what, kind, subject))
        }
    }

    /** Deletes templates nobody has used for [retainDays], or without consent. Call it when the app starts. */
    @Synchronized
    fun purge(): Int {
        var removed = 0
        for (key in store.keys().filter { it.startsWith("template:") }) {
            val consent = store.get("consent:" + key.removePrefix("template:"))
            val used = store.get(key)?.split('|')?.getOrNull(1)?.toLongOrNull() ?: 0L
            if (consent?.startsWith("granted|") != true || expired(used)) {
                store.remove(key)
                removed++
            }
        }
        return removed
    }

    private fun expired(usedAt: Long) = now() - usedAt > retainDays * 86_400_000L

    @Synchronized
    fun save(subject: String, kind: Biometric, modelId: String, samples: List<FloatArray>) {
        check(hasConsent(subject, kind)) { "No consent on record" }
        require(samples.isNotEmpty() && samples.all { it.size == samples[0].size })
        val bytes = ByteBuffer.allocate(8 + samples.size * samples[0].size * 4).putInt(samples.size).putInt(samples[0].size)
        samples.forEach { s -> s.forEach(bytes::putFloat) }
        val sealed = sealer.seal(bytes.array(), "${kind.name}|$subject|$modelId")
        store.put(name("template", kind, subject), "$modelId|${now()}|${Base64.getEncoder().encodeToString(sealed)}")
    }

    /** The samples, or null when there are none that can be used: never enrolled, another model, or unreadable. */
    @Synchronized
    fun load(subject: String, kind: Biometric, modelId: String): List<FloatArray>? {
        if (!hasConsent(subject, kind)) return null
        val record = store.get(name("template", kind, subject)) ?: return null
        val parts = record.split('|')
        if (parts.size != 3 || parts[0] != modelId) return null
        if (expired(parts[1].toLongOrNull() ?: 0L)) {
            store.remove(name("template", kind, subject))
            return null
        }
        return runCatching {
            val plain = sealer.open(Base64.getDecoder().decode(parts[2]), "${kind.name}|$subject|$modelId")
            val bytes = ByteBuffer.wrap(plain)
            val count = bytes.getInt()
            val size = bytes.getInt()
            List(count) { FloatArray(size) { bytes.getFloat() } }
        }.getOrNull()
    }

    fun lockedUntil(subject: String, kind: Biometric): Long? =
        store.get(name("tries", kind, subject))?.substringAfter('|')?.toLongOrNull()?.takeIf { it > now() }

    @Synchronized
    fun recordTry(subject: String, kind: Biometric, passed: Boolean) {
        val key = name("tries", kind, subject)
        if (passed) {
            store.remove(key)
            val template = name("template", kind, subject)
            val parts = store.get(template)?.split('|')
            if (parts?.size == 3) store.put(template, "${parts[0]}|${now()}|${parts[2]}")
            return
        }
        val before = store.get(key)
        val until = before?.substringAfter('|')?.toLongOrNull() ?: 0L
        val failed = (if (until in 1..now()) 0 else before?.substringBefore('|')?.toIntOrNull() ?: 0) + 1
        store.put(key, "$failed|${if (failed >= maxTries) now() + lockMillis else 0L}")
    }
}
