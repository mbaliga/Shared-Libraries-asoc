package com.asystemofcells.security

import com.asystemofcells.presence.Fence
import com.asystemofcells.presence.Fix
import com.asystemofcells.presence.Point
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

class SecurityTest {
    private val vectors = JSONObject(File(System.getProperty("locationVectors")!!).readText())

    private fun fence(o: JSONObject): Fence = if (o.getString("type") == "circle") {
        Fence.Circle(Point(o.getDouble("lat"), o.getDouble("lng")), o.getDouble("radiusM"))
    } else {
        val c = o.getJSONArray("corners")
        Fence.Polygon((0 until c.length()).map { Point(c.getJSONObject(it).getDouble("lat"), c.getJSONObject(it).getDouble("lng")) })
    }

    private fun fix(o: JSONObject) =
        Fix(o.getDouble("lat"), o.getDouble("lng"), o.getDouble("accuracyM"), o.getLong("atMs"), o.optBoolean("mock"))

    @Test
    fun `every shared location case gives the same answer as the web module`() {
        val list = vectors.getJSONArray("sites")
        fun site(it: JSONObject) = Site(it.getString("id"), fence(it.getJSONObject("fence")), Action.valueOf(it.getString("outside").uppercase()))
        val shared = (0 until list.length()).map { site(list.getJSONObject(it)) }
        val cases = vectors.getJSONArray("cases")
        assertTrue(cases.length() > 10)
        for (i in 0 until cases.length()) {
            val c = cases.getJSONObject(i)
            val extra = c.optJSONArray("extraSites")
            val sites = shared + (0 until (extra?.length() ?: 0)).map { site(extra!!.getJSONObject(it)) }
            val r = c.getJSONObject("reading")
            val reading = if (r.has("fix")) Reading.Got(fix(r.getJSONObject("fix"))) else Reading.Failed(LocationFlag.valueOf(r.getString("error").uppercase()))
            val softer = c.optJSONObject("onProblem")
            val got = judgeLocation(
                reading, sites, vectors.getLong("nowMs"),
                siteId = c.optString("siteId").ifEmpty { null },
                previous = c.optJSONObject("previous")?.let(::fix),
                onProblem = softer?.keySet()?.associate { LocationFlag.valueOf(it) to Action.valueOf(softer.getString(it).uppercase()) } ?: emptyMap(),
            )
            val wanted = c.getJSONArray("flags")
            val name = c.getString("name")
            assertEquals(name, Action.valueOf(c.getString("action").uppercase()), got.action)
            assertEquals(name, (0 until wanted.length()).map { wanted.getString(it) }, got.flags.map { it.name })
            assertEquals(name, if (c.isNull("site")) null else c.getString("site"), got.siteId)
        }
    }

    @Test
    fun `face or voice needs the device unlock beside it`() {
        assertThrows(IllegalArgumentException::class.java) { Gate(require = setOf(Check.FACE)) }
        assertThrows(IllegalArgumentException::class.java) { Gate() }
        Gate(require = setOf(Check.FACE), biometricAlone = true)
        val gate = Gate(require = setOf(Check.DEVICE), oneOf = setOf(Check.FACE, Check.VOICE), approvalFallback = true)
        assertEquals(Decision.ALLOW, decide(gate, mapOf(Check.DEVICE to Status.PASS, Check.VOICE to Status.PASS)).decision)
        assertEquals(Decision.ASK_APPROVAL, decide(gate, mapOf(Check.DEVICE to Status.DECLINED)).decision)
    }

    private class Memory : Store {
        val map = HashMap<String, String>()
        override fun get(key: String) = map[key]
        override fun put(key: String, value: String) { map[key] = value }
        override fun remove(key: String) { map.remove(key) }
        override fun keys(): Set<String> = map.keys.toSet()
    }

    /** Not encryption: it only checks that the vault binds the context. */
    private object TaggedSealer : Sealer {
        override fun seal(plain: ByteArray, context: String) = context.toByteArray() + 0 + plain
        override fun open(sealed: ByteArray, context: String): ByteArray {
            val tag = context.toByteArray()
            require(sealed.copyOfRange(0, tag.size).contentEquals(tag) && sealed[tag.size] == 0.toByte())
            return sealed.copyOfRange(tag.size + 1, sealed.size)
        }
    }

    @Test
    fun `consent, sealing, deletion and the try limit`() {
        var t = 1_000L
        val store = Memory()
        val vault = Vault(store, TaggedSealer, now = { t })
        val sample = listOf(floatArrayOf(1f, 2f))
        assertThrows(IllegalStateException::class.java) { vault.save("p", Biometric.FACE, "m", sample) }
        vault.grantConsent("p", Biometric.FACE, "1", "Sign in")
        vault.save("p", Biometric.FACE, "m", sample)
        assertEquals(2f, vault.load("p", Biometric.FACE, "m")!![0][1])
        assertNull(vault.load("p", Biometric.FACE, "other"))
        vault.grantConsent("q", Biometric.FACE, "1", "Sign in")
        store.map[store.map.keys.first { it.startsWith("template:") }.replace("cA==", "cQ==")] = store.map.values.first { it.startsWith("m|") }
        assertNull("another person's record does not open", vault.load("q", Biometric.FACE, "m"))
        repeat(4) { vault.recordTry("p", Biometric.FACE, false) }
        assertNull(vault.lockedUntil("p", Biometric.FACE))
        vault.recordTry("p", Biometric.FACE, false)
        assertTrue(vault.lockedUntil("p", Biometric.FACE)!! > t)
        t += 16 * 60_000
        assertNull(vault.lockedUntil("p", Biometric.FACE))
        vault.save("p", Biometric.FACE, "m", sample)
        vault.withdrawConsent("p", Biometric.FACE)
        assertFalse(vault.hasConsent("p", Biometric.FACE))
        assertNull(vault.load("p", Biometric.FACE, "m"))
        vault.grantConsent("p", Biometric.FACE, "2", "Sign in")
        vault.save("p", Biometric.FACE, "m", sample)
        t += 366 * 86_400_000L
        assertEquals(2, vault.purge()) // p, and the copy left under q
        assertNull(vault.load("p", Biometric.FACE, "m"))
    }

    @Test
    fun `a site that could match everywhere or nowhere is refused`() {
        for (radius in listOf(Double.POSITIVE_INFINITY, Double.NaN, -1.0, 0.0)) {
            assertThrows(IllegalArgumentException::class.java) { circleSite("a", 1.0, 1.0, radius) }
        }
        assertThrows(IllegalArgumentException::class.java) { circleSite("a", 91.0, 1.0, 5.0) }
    }

    @Test
    fun `templates match the same and not another`() {
        val a = FloatArray(128) { 0.1f }
        val b = FloatArray(128) { -0.1f }
        assertTrue(Model.FACE.matches(listOf(a), a))
        assertFalse(Model.FACE.matches(listOf(a), b))
        assertFalse(Model.FACE.consistent(listOf(a, b)))
        assertThrows(IllegalArgumentException::class.java) { Model.FACE.matches(listOf(a), FloatArray(3)) }
    }
}
