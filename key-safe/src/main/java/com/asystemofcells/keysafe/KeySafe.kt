package com.asystemofcells.keysafe

import android.content.Context
import android.content.SharedPreferences
import java.io.IOException
import java.security.GeneralSecurityException
import java.security.ProviderException

/**
 * Keeps AI keys and other small secrets. Each one is sealed with AES-256-GCM under a key that the
 * Android Keystore makes and never gives out, so a copy of the app's files does not hold the secret.
 *
 * ```
 * val safe = KeySafe.open(context, file = "clackpad_keys", alias = "clackpad.keys.v1")
 * safe.save("openai", typedKey)                       // wipes typedKey
 * when (val found = safe.read("openai")) {
 *     is Reading.Found -> found.use { callProvider(it) }   // wipes it afterwards
 *     Reading.None -> askForKey()
 *     Reading.Lost -> askForKeyAgain()
 *     is Reading.Unavailable -> tryLater()
 * }
 * ```
 *
 * Every call reads or writes a file and most ask the Keystore, so keep them off the main thread.
 * This class makes no network call and logs nothing.
 */
class KeySafe internal constructor(
    private val stored: SharedPreferences,
    private val sealer: Sealer,
) {

    /**
     * Seals [secret] and stores it under [id], replacing what was there. [secret] is filled with
     * zeros on the way out, whether or not this worked.
     *
     * @throws KeySafeException when it could not be sealed or written. The old value is then still there.
     */
    fun save(id: String, secret: CharArray) {
        try {
            require(id.isNotBlank()) { "A secret needs an id." }
            require(secret.isNotEmpty()) { "There is no secret to save. Use remove() to clear one." }
            synchronized(LOCK) {
                val sealed = try {
                    keystore { sealer.seal(secret) }
                } catch (e: GeneralSecurityException) {
                    throw KeySafeException("The Keystore could not seal this secret.", e)
                }
                // commit(), not apply(): apply() would report success before anything is on disk.
                if (!stored.edit().putString(id, sealed).commit()) {
                    throw KeySafeException("The sealed secret could not be written.")
                }
            }
        } finally {
            secret.fill('\u0000')
        }
    }

    /**
     * What is stored under [id]. A value that can never be opened again is removed and comes back
     * once as [Reading.Lost], so [has] never says yes to a key that no longer works. When the
     * Keystore only fails for now, the value stays where it is.
     */
    fun read(id: String): Reading = synchronized(LOCK) {
        val sealed = stored.getString(id, null) ?: return Reading.None
        val opened = try {
            keystore { sealer.open(sealed) }
        } catch (e: GeneralSecurityException) {
            return Reading.Unavailable(e)
        }
        if (opened != null) return Reading.Found(opened)
        stored.edit().remove(id).commit()
        Reading.Lost
    }

    /** True when something is stored under [id]. It does not ask the Keystore. */
    fun has(id: String): Boolean = stored.contains(id)

    /** Forgets what is stored under [id]. */
    fun remove(id: String) {
        stored.edit().remove(id).commit()
    }

    /**
     * Moves a secret that an app kept as plain text into this safe. The plain copy is removed only
     * after the sealed one has been read back and matches. Safe to call on every start.
     *
     * When the safe already holds something under [id], that one wins and the old plain copy goes.
     *
     * @return true when no plain copy is left behind. After false, call it again on the next start.
     */
    fun moveIn(id: String, from: SharedPreferences, key: String): Boolean = synchronized(LOCK) {
        val plain = from.getString(key, null) ?: return true
        val alreadySafe = plain.isEmpty() || when (val now = read(id)) {
            is Reading.Found -> now.use { true }
            is Reading.Unavailable -> return false
            Reading.None, Reading.Lost -> false
        }
        if (!alreadySafe) {
            try {
                save(id, plain.toCharArray())
            } catch (_: KeySafeException) {
                return false
            }
            val readBack = read(id) as? Reading.Found ?: return false
            if (!readBack.use { it.contentEquals(plain.toCharArray()) }) return false
        }
        from.edit().remove(key).commit()
    }

    /** Some phones report a busy Keystore as an unchecked error, or as a file error. Callers see one kind. */
    private inline fun <T> keystore(block: () -> T): T = try {
        block()
    } catch (e: ProviderException) {
        throw GeneralSecurityException("The Android Keystore failed.", e)
    } catch (e: IOException) {
        throw GeneralSecurityException("The Android Keystore failed.", e)
    }

    companion object {
        /**
         * One lock for every safe in the process. Two safes with the same alias that both find no key
         * would each make one, and the second would replace the first and lose what it had sealed.
         */
        private val LOCK = Any()

        /**
         * @param file a preferences file that holds nothing but these secrets.
         * @param alias the Keystore key's name. To take over from an app's own code, pass the file and
         *   alias it already used: values stored as Base64 of nonce and text, or as two Base64 parts
         *   with a colon between, open as they are. Changing the alias loses everything under the old one.
         */
        fun open(context: Context, file: String, alias: String): KeySafe = KeySafe(
            context.applicationContext.getSharedPreferences(file, Context.MODE_PRIVATE),
            Sealer(KeystoreKeys(alias)),
        )
    }
}

/** What [KeySafe.read] found. */
sealed interface Reading {

    /** The secret. Wipe [secret] when done with it, or let [use] do that. */
    class Found(val secret: CharArray) : Reading {
        /** Hands the secret to [block], then fills it with zeros. */
        inline fun <T> use(block: (CharArray) -> T): T = try {
            block(secret)
        } finally {
            secret.fill('\u0000')
        }

        /** So a log line that prints this never prints the secret. */
        override fun toString() = "Found(hidden)"
    }

    /** Nothing is stored. */
    data object None : Reading

    /**
     * Something was stored, but this phone can't open it: it came from another phone's backup, or
     * its Keystore key is gone, or it is damaged. It has been removed. Ask for the secret again.
     */
    data object Lost : Reading

    /** The Keystore failed for now. The secret is still stored, so don't ask for it again. */
    class Unavailable(val cause: Exception) : Reading
}

class KeySafeException internal constructor(message: String, cause: Throwable? = null) : Exception(message, cause)
