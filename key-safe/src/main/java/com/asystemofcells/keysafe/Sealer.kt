package com.asystemofcells.keysafe

import java.nio.ByteBuffer
import java.nio.CharBuffer
import java.util.Base64
import javax.crypto.AEADBadTagException
import javax.crypto.Cipher
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/** Where the AES key comes from: the Android Keystore in an app, an ordinary key in a test. */
internal interface Keys {
    /** The key that is already there, or null. Never makes one. */
    fun existing(): SecretKey?

    fun existingOrNew(): SecretKey
}

/** Turns a secret into text that is useless without the key, and back. Stores nothing. */
internal class Sealer(private val keys: Keys) {

    /** Base64 of a fresh nonce followed by the sealed text. */
    fun seal(secret: CharArray): String {
        val plain = encode(secret)
        try {
            val cipher = Cipher.getInstance(TRANSFORMATION)
            // No nonce is passed in: the Keystore insists on making its own, and never repeats one.
            cipher.init(Cipher.ENCRYPT_MODE, keys.existingOrNew())
            val sealed = cipher.doFinal(plain)
            check(cipher.iv.size == NONCE_BYTES) { "Expected a $NONCE_BYTES byte nonce." }
            return Base64.getEncoder().encodeToString(cipher.iv + sealed)
        } finally {
            plain.fill(0)
        }
    }

    /**
     * The secret, or null when [sealed] can never be opened here.
     *
     * @throws java.security.GeneralSecurityException when the key could not be used this time.
     */
    fun open(sealed: String): CharArray? {
        val packed = unpack(sealed) ?: return null
        // Asking for an existing key only: a new one could not open this, and would hide the loss.
        val key = keys.existing() ?: return null
        val cipher = Cipher.getInstance(TRANSFORMATION)
        cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(TAG_BITS, packed, 0, NONCE_BYTES))
        val plain = try {
            cipher.doFinal(packed, NONCE_BYTES, packed.size - NONCE_BYTES)
        } catch (_: AEADBadTagException) {
            return null
        }
        return try {
            decode(plain)
        } finally {
            plain.fill(0)
        }
    }

    /** Nonce then sealed text, from `base64(both)` or from the older `base64(nonce):base64(text)`. */
    private fun unpack(sealed: String): ByteArray? {
        val packed = try {
            val parts = sealed.split(':')
            val bytes = parts.map { Base64.getDecoder().decode(it) }
            when {
                parts.size == 1 -> bytes[0]
                parts.size == 2 && bytes[0].size == NONCE_BYTES -> bytes[0] + bytes[1]
                else -> return null
            }
        } catch (_: IllegalArgumentException) {
            return null
        }
        return packed.takeIf { it.size >= NONCE_BYTES + TAG_BITS / 8 }
    }

    /** UTF-8 without passing through a String, which could not be wiped. */
    private fun encode(secret: CharArray): ByteArray {
        val buffer: ByteBuffer = Charsets.UTF_8.encode(CharBuffer.wrap(secret))
        val bytes = ByteArray(buffer.remaining())
        buffer.get(bytes)
        buffer.array().fill(0)
        return bytes
    }

    private fun decode(plain: ByteArray): CharArray {
        val buffer: CharBuffer = Charsets.UTF_8.decode(ByteBuffer.wrap(plain))
        val chars = CharArray(buffer.remaining())
        buffer.get(chars)
        buffer.array().fill('\u0000')
        return chars
    }

    private companion object {
        const val TRANSFORMATION = "AES/GCM/NoPadding"
        const val NONCE_BYTES = 12
        const val TAG_BITS = 128
    }
}
