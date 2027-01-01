package com.asystemofcells.security.android

import android.content.Context
import android.os.Build
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyInfo
import android.security.keystore.KeyPermanentlyInvalidatedException
import android.security.keystore.KeyProperties
import android.security.keystore.StrongBoxUnavailableException
import android.util.Base64
import androidx.biometric.BiometricManager
import androidx.biometric.BiometricManager.Authenticators.BIOMETRIC_STRONG
import androidx.biometric.BiometricManager.Authenticators.DEVICE_CREDENTIAL
import androidx.biometric.BiometricPrompt
import androidx.core.content.ContextCompat
import androidx.fragment.app.FragmentActivity
import java.security.KeyFactory
import java.security.KeyPairGenerator
import java.security.KeyStore
import java.security.PrivateKey
import java.security.Signature
import java.security.spec.ECGenParameterSpec
import java.util.concurrent.atomic.AtomicLong

/**
 * The phone's own fingerprint, face or screen lock. The app never sees the biometric: it asks the Keystore to
 * sign a challenge, which the Keystore only does after the unlock, and a server checks the signature with the
 * public key from [createKey].
 *
 * From Android 11 the screen lock (PIN, pattern, password) also unlocks the key, and a fingerprint added later can
 * use it too: a pass means someone who can unlock this phone. Before that only a strong biometric does, and adding
 * one makes the key unusable. Face unlock is offered only where the phone counts it as strong or weak; a key needs strong,
 * which many phones' face unlock is not.
 */
object DeviceUnlock {
    private const val STORE = "AndroidKeyStore"

    /** When the prompt now showing was asked for, or 0. A second request would never get an answer. */
    private val asking = AtomicLong(0)

    private val allowed: Int
        get() = if (Build.VERSION.SDK_INT >= 30) BIOMETRIC_STRONG or DEVICE_CREDENTIAL else BIOMETRIC_STRONG

    /** True when a key can be made and used on this phone right now. */
    fun available(context: Context): Boolean =
        BiometricManager.from(context).canAuthenticate(allowed) == BiometricManager.BIOMETRIC_SUCCESS

    data class NewKey(val publicKey: String, val hardware: String)

    /** Makes (or remakes) the key named [alias]. Returns the public key, SPKI in base64. */
    fun createKey(alias: String): NewKey {
        fun generate(strongBox: Boolean): java.security.KeyPair {
            val spec = KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_SIGN)
                .setAlgorithmParameterSpec(ECGenParameterSpec("secp256r1"))
                .setDigests(KeyProperties.DIGEST_SHA256)
                .setUserAuthenticationRequired(true)
                .setInvalidatedByBiometricEnrollment(true)
            if (Build.VERSION.SDK_INT >= 30) {
                spec.setUserAuthenticationParameters(0, KeyProperties.AUTH_BIOMETRIC_STRONG or KeyProperties.AUTH_DEVICE_CREDENTIAL)
            }
            if (strongBox && Build.VERSION.SDK_INT >= 28) spec.setIsStrongBoxBacked(true)
            return KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_EC, STORE).run {
                initialize(spec.build())
                generateKeyPair()
            }
        }
        val pair = if (Build.VERSION.SDK_INT >= 28) {
            try {
                generate(true)
            } catch (_: StrongBoxUnavailableException) {
                generate(false)
            }
        } else {
            generate(false)
        }
        return NewKey(Base64.encodeToString(pair.public.encoded, Base64.NO_WRAP), hardwareOf(pair.private))
    }

    @Suppress("DEPRECATION")
    private fun hardwareOf(key: PrivateKey): String = runCatching {
        val info = KeyFactory.getInstance(key.algorithm, STORE).getKeySpec(key, KeyInfo::class.java)
        if (info.isInsideSecureHardware) "secure-hardware" else "software"
    }.getOrDefault("unknown")

    fun deleteKey(alias: String) = KeyStore.getInstance(STORE).apply { load(null) }.deleteEntry(alias)

    /** Exactly one of the two is set. [code] is 'declined', 'unavailable', 'lost' (make a new key) or 'fail'. */
    fun interface Signed {
        fun done(signature: ByteArray?, code: String?)
    }

    /** Shows the system prompt and signs [challenge]. The signature is DER. */
    fun sign(activity: FragmentActivity, alias: String, challenge: ByteArray, title: String, result: Signed) {
        val now = System.currentTimeMillis()
        val earlier = asking.get()
        // A prompt that never answered is given up on after three minutes.
        if ((earlier != 0L && now - earlier < 180_000) || !asking.compareAndSet(earlier, now)) return result.done(null, "unavailable")
        fun finish(signature: ByteArray?, code: String?) {
            asking.set(0)
            result.done(signature, code)
        }
        fun refuse(code: String) = finish(null, code)
        val signature: Signature
        try {
            val key = KeyStore.getInstance(STORE).apply { load(null) }.getKey(alias, null) as? PrivateKey
                ?: return refuse("lost")
            signature = Signature.getInstance("SHA256withECDSA")
            signature.initSign(key)
        } catch (_: KeyPermanentlyInvalidatedException) {
            return refuse("lost")
        } catch (_: Exception) {
            return refuse("unavailable")
        }
        val callback = object : BiometricPrompt.AuthenticationCallback() {
            override fun onAuthenticationSucceeded(unlock: BiometricPrompt.AuthenticationResult) {
                val made = runCatching {
                    val unlocked = checkNotNull(unlock.cryptoObject?.signature)
                    unlocked.update(challenge)
                    unlocked.sign()
                }.getOrNull()
                if (made == null) refuse("fail") else finish(made, null)
            }

            override fun onAuthenticationError(errorCode: Int, errString: CharSequence) {
                refuse(
                    when (errorCode) {
                        BiometricPrompt.ERROR_USER_CANCELED, BiometricPrompt.ERROR_NEGATIVE_BUTTON,
                        BiometricPrompt.ERROR_CANCELED -> "declined"
                        BiometricPrompt.ERROR_LOCKOUT, BiometricPrompt.ERROR_LOCKOUT_PERMANENT -> "fail"
                        else -> "unavailable"
                    },
                )
            }
        }
        val info = BiometricPrompt.PromptInfo.Builder().setTitle(title).setAllowedAuthenticators(allowed)
        if (Build.VERSION.SDK_INT < 30) info.setNegativeButtonText(activity.getString(android.R.string.cancel))
        activity.runOnUiThread {
            // With the screen's state already saved, the library drops the request and calls nothing back.
            if (activity.isFinishing || activity.supportFragmentManager.isStateSaved) return@runOnUiThread refuse("unavailable")
            try {
                BiometricPrompt(activity, ContextCompat.getMainExecutor(activity), callback)
                    .authenticate(info.build(), BiometricPrompt.CryptoObject(signature))
            } catch (_: Exception) {
                refuse("unavailable")
            }
        }
    }
}
