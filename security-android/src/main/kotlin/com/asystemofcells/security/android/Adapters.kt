package com.asystemofcells.security.android

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import com.asystemofcells.presence.Fix
import com.asystemofcells.security.LocationFlag
import com.asystemofcells.security.Reading
import com.asystemofcells.security.Sealer
import com.asystemofcells.security.Store
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/** Turns a phone reading into what :security-core's judgeLocation takes. */
fun LocationReader.Reading.toCore(): Reading = when (this) {
    is LocationReader.Reading.Got -> Reading.Got(Fix(fix.lat, fix.lng, fix.accuracyM, fix.atMillis, fix.mock))
    is LocationReader.Reading.Failed -> Reading.Failed(
        when (why) {
            "denied" -> LocationFlag.DENIED
            "timeout" -> LocationFlag.TIMEOUT
            else -> LocationFlag.UNAVAILABLE
        },
    )
}

/** AES-256-GCM under a key that stays in the Android Keystore. For the vault's templates. */
class KeystoreSealer(private val alias: String = "asoc.security.templates.v1") : Sealer {
    private fun key(): SecretKey {
        val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        (store.getKey(alias, null) as? SecretKey)?.let { return it }
        return KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore").run {
            init(
                KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                    .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                    .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                    .setKeySize(256)
                    .build(),
            )
            generateKey()
        }
    }

    override fun seal(plain: ByteArray, context: String): ByteArray {
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, key())
        cipher.updateAAD(context.toByteArray())
        return cipher.iv + cipher.doFinal(plain)
    }

    override fun open(sealed: ByteArray, context: String): ByteArray {
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(128, sealed, 0, 12))
        cipher.updateAAD(context.toByteArray())
        return cipher.doFinal(sealed, 12, sealed.size - 12)
    }
}

/** SharedPreferences as the vault's store. Leave [file] out of backups: another phone cannot open it. */
class PreferencesStore(context: Context, file: String = "asoc_security") : Store {
    private val prefs = context.getSharedPreferences(file, Context.MODE_PRIVATE)
    override fun get(key: String): String? = prefs.getString(key, null)
    override fun put(key: String, value: String) = check(prefs.edit().putString(key, value).commit()) { "Could not save" }
    override fun remove(key: String) = check(prefs.edit().remove(key).commit()) { "Could not delete" }
    override fun keys(): Set<String> = prefs.all.keys.toSet()
}
