package com.asystemofcells.keysafe

import java.security.GeneralSecurityException
import java.security.KeyStoreException
import java.security.ProviderException
import java.util.Base64
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

class KeySafeTest {

    /** An ordinary AES key where an app has the Keystore, with ways to make it fail. */
    private class TestKeys : Keys {
        @Volatile var key: SecretKey? = null
        var made = 0
        var failure: Exception? = null

        override fun existing(): SecretKey? = failure?.let { throw it } ?: key

        override fun existingOrNew(): SecretKey = existing() ?: run {
            Thread.sleep(5) // Room for a second safe to come in between, as in a slow Keystore.
            KeyGenerator.getInstance("AES").apply { init(256) }.generateKey().also {
                key = it
                made++
            }
        }
    }

    private val keys = TestKeys()
    private val file = FakePreferences()
    private val safe = KeySafe(file, Sealer(keys))

    private fun KeySafe.text(id: String) = (read(id) as Reading.Found).use { String(it) }

    @Test
    fun `gives back what was saved, and stores nothing readable`() {
        for (secret in listOf("sk-test-123", "é 🌿 ключ", "x".repeat(5000))) {
            safe.save("openai", secret.toCharArray())
            assertEquals(secret, safe.text("openai"))
            assertFalse(file.values.getValue("openai").contains(secret))
        }
        assertTrue(safe.has("openai"))
        assertEquals(1, keys.made)
    }

    @Test
    fun `the same secret never looks the same twice`() {
        safe.save("a", "same".toCharArray())
        safe.save("b", "same".toCharArray())
        assertNotEquals(file.values["a"], file.values["b"])
    }

    @Test
    fun `the caller's copy is wiped, also when saving fails`() {
        val good = "secret".toCharArray()
        safe.save("a", good)
        assertTrue(good.all { it == '\u0000' })

        file.failWrites = true
        val bad = "secret".toCharArray()
        assertThrows(KeySafeException::class.java) { safe.save("a", bad) }
        assertTrue(bad.all { it == '\u0000' })

        val found = safe.read("a") as Reading.Found
        assertThrows(IllegalStateException::class.java) { found.use { error("the call failed") } }
        assertTrue(found.secret.all { it == '\u0000' })
        assertEquals("Found(hidden)", found.toString())
    }

    @Test
    fun `nothing stored, and nothing left after remove`() {
        assertEquals(Reading.None, safe.read("a"))
        assertEquals("reading must not make a key", 0, keys.made)
        safe.save("a", "one".toCharArray())
        safe.remove("a")
        assertFalse(safe.has("a"))
        assertEquals(Reading.None, safe.read("a"))
    }

    @Test
    fun `blank ids and empty secrets are refused`() {
        assertThrows(IllegalArgumentException::class.java) { safe.save(" ", "x".toCharArray()) }
        assertThrows(IllegalArgumentException::class.java) { safe.save("a", CharArray(0)) }
    }

    @Test
    fun `a value from another phone is lost once, then gone`() {
        safe.save("a", "secret".toCharArray())
        keys.key = null
        assertEquals(Reading.Lost, safe.read("a"))
        assertFalse(safe.has("a"))
        assertEquals(Reading.None, safe.read("a"))
        assertEquals("a new key would have hidden the loss", null, keys.key)
    }

    @Test
    fun `a damaged value is lost`() {
        safe.save("a", "secret".toCharArray())
        val good = Base64.getDecoder().decode(file.values.getValue("a"))
        val flipped = good.clone().also { it[it.size - 1] = (it[it.size - 1].toInt() xor 1).toByte() }
        val base64 = Base64.getEncoder()
        val damaged = listOf(
            base64.encodeToString(flipped), base64.encodeToString(good.copyOf(20)), "", "plain key", "a:b:c",
            base64.encodeToString(good.copyOf(5)) + ":" + base64.encodeToString(good),
        )
        for (value in damaged) {
            file.values["a"] = value
            assertEquals(value, Reading.Lost, safe.read("a"))
            assertFalse(value, safe.has("a"))
        }
    }

    @Test
    fun `a Keystore that fails for now loses nothing`() {
        safe.save("a", "secret".toCharArray())
        for (failure in listOf(KeyStoreException("busy"), ProviderException("busy"), java.io.IOException("busy"))) {
            keys.failure = failure
            assertTrue((safe.read("a") as Reading.Unavailable).cause is GeneralSecurityException)
            assertThrows(KeySafeException::class.java) { safe.save("a", "other".toCharArray()) }
            keys.failure = null
            assertEquals("secret", safe.text("a"))
        }
    }

    @Test
    fun `opens what the apps' own safes stored`() {
        val cipher = Cipher.getInstance("AES/GCM/NoPadding").apply { init(Cipher.ENCRYPT_MODE, keys.existingOrNew()) }
        val sealed = cipher.doFinal("old key".toByteArray())
        val base64 = Base64.getEncoder()
        // Fylz, Assay and Mail keep one piece. Fonebrew and Nooz keep two.
        file.values["one"] = base64.encodeToString(cipher.iv + sealed)
        file.values["two"] = base64.encodeToString(cipher.iv) + ":" + base64.encodeToString(sealed)
        assertEquals("old key", safe.text("one"))
        assertEquals("old key", safe.text("two"))
    }

    @Test
    fun `many safes with one alias make one key between them`() {
        val pool = Executors.newFixedThreadPool(8)
        val saves = (1..40).map { n ->
            pool.submit { KeySafe(file, Sealer(keys)).save("id$n", "secret $n".toCharArray()) }
        }
        saves.forEach { it.get(20, TimeUnit.SECONDS) }
        pool.shutdown()
        assertEquals(1, keys.made)
        for (n in 1..40) assertEquals("secret $n", safe.text("id$n"))
    }

    @Test
    fun `moving in takes the plain copy away only when the sealed one works`() {
        val old = FakePreferences().apply { values["byo_key"] = "sk-old" }

        keys.failure = KeyStoreException("busy")
        assertFalse(safe.moveIn("byo", old, "byo_key"))
        assertEquals("sk-old", old.values["byo_key"])
        keys.failure = null

        file.failWrites = true
        assertFalse(safe.moveIn("byo", old, "byo_key"))
        assertEquals("sk-old", old.values["byo_key"])
        file.failWrites = false

        assertTrue(safe.moveIn("byo", old, "byo_key"))
        assertFalse("byo_key" in old.values)
        assertEquals("sk-old", safe.text("byo"))
        assertTrue("again, on the next start", safe.moveIn("byo", old, "byo_key"))
    }

    @Test
    fun `moving in never replaces a newer secret, and drops an empty one`() {
        val old = FakePreferences().apply { values["k"] = "older" }
        safe.save("byo", "newer".toCharArray())
        assertTrue(safe.moveIn("byo", old, "k"))
        assertEquals("newer", safe.text("byo"))
        assertFalse("k" in old.values)

        old.values["k"] = ""
        assertTrue(safe.moveIn("other", old, "k"))
        assertFalse(safe.has("other"))
        assertFalse("k" in old.values)
    }

    @Test
    fun `moving in puts the plain copy in place of a lost one`() {
        val old = FakePreferences().apply { values["k"] = "still here" }
        file.values["byo"] = "damaged"
        assertTrue(safe.moveIn("byo", old, "k"))
        assertEquals("still here", safe.text("byo"))
    }
}
