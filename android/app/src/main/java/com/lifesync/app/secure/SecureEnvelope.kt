package com.lifesync.app.secure

import com.lifesync.app.files.Base64Codec
import org.json.JSONException
import org.json.JSONObject
import java.security.GeneralSecurityException
import java.security.InvalidKeyException
import javax.crypto.AEADBadTagException
import javax.crypto.Cipher
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * 加密用的金鑰從哪裡來。Android 上是 Android Keystore 裡不能匯出的 AES-256 金鑰（CloudConfigPlugin.kt 的
 * [AndroidKeystoreKeyProvider]）；電腦上的測試用一般的軟體金鑰，所以加解密的格式能在電腦上測。
 */
interface KeyProvider {
    /** 金鑰的名稱（Keystore 的 alias），同時當成加密的附加驗證資料（AAD） */
    val keyName: String

    /** 已經有的金鑰；沒有時是 null（不會建立新的） */
    fun existingKey(): SecretKey?

    /** 已經有的金鑰，沒有就建立一把 */
    fun getOrCreateKey(): SecretKey

    /** 刪掉金鑰（之後的 [existingKey] 是 null） */
    fun deleteKey()
}

/** 解不開的原因（給畫面判斷、記錄用；不含任何內容） */
object EnvelopeFailure {
    /** 不是這個格式（JSON 壞了、欄位缺少或型別不對、base64 錯） */
    const val FORMAT = "format"
    /** 版本不認得 */
    const val VERSION = "version"
    /** 驗證沒過：被改過、用錯金鑰、或 AAD 不同（分不出是哪一種） */
    const val AUTH = "auth"
    /** 金鑰不能用了（例如 KeyPermanentlyInvalidatedException） */
    const val KEY_INVALID = "keyInvalid"
    /** 其他加密錯誤 */
    const val CRYPTO = "crypto"
}

class SecureEnvelopeException(val reason: String, message: String, cause: Throwable? = null) : Exception(message, cause)

/**
 * 加密信封（第 2 階段計畫 D7）：AES-256-GCM（不補位、128 位元驗證碼），IV 由加密器隨機產生（12 位元組），
 * 金鑰名稱當 AAD。存成 JSON `{"v":1,"iv":"<base64>","ct":"<base64>"}`，`ct` 是密文加在後面的驗證碼。
 */
object SecureEnvelope {
    const val VERSION = 1
    private const val TRANSFORMATION = "AES/GCM/NoPadding"
    private const val TAG_BITS = 128
    private const val IV_BYTES = 12

    /**
     * 加密。IV 交給加密器產生（Android Keystore 的金鑰不准自己指定 IV）。
     * @throws InvalidKeyException 金鑰不能用（呼叫端可以刪掉金鑰、重建後再試一次）
     * @throws GeneralSecurityException 其他加密錯誤
     */
    fun seal(plaintext: ByteArray, key: SecretKey, aad: ByteArray): String {
        val cipher = Cipher.getInstance(TRANSFORMATION)
        cipher.init(Cipher.ENCRYPT_MODE, key)
        val iv = cipher.iv ?: throw GeneralSecurityException("Cipher did not create an IV")
        if (iv.size != IV_BYTES) throw GeneralSecurityException("Unexpected IV length ${iv.size}")
        cipher.updateAAD(aad)
        val ct = cipher.doFinal(plaintext)
        return JSONObject()
            .put("v", VERSION)
            .put("iv", Base64Codec.encode(iv))
            .put("ct", Base64Codec.encode(ct))
            .toString()
    }

    /** 解密；失敗時丟 [SecureEnvelopeException]，`reason` 是 [EnvelopeFailure] 的代號 */
    fun open(envelope: String, key: SecretKey, aad: ByteArray): ByteArray {
        val json = try {
            JSONObject(envelope)
        } catch (e: JSONException) {
            throw SecureEnvelopeException(EnvelopeFailure.FORMAT, "Envelope is not a JSON object", e)
        }
        val version = json.opt("v")
        if (version !is Int) throw SecureEnvelopeException(EnvelopeFailure.FORMAT, "Envelope has no version")
        if (version != VERSION) throw SecureEnvelopeException(EnvelopeFailure.VERSION, "Unsupported envelope version $version")
        val iv = base64Field(json, "iv")
        val ct = base64Field(json, "ct")
        if (iv.size != IV_BYTES) throw SecureEnvelopeException(EnvelopeFailure.FORMAT, "Bad IV length")
        if (ct.size < TAG_BITS / 8) throw SecureEnvelopeException(EnvelopeFailure.FORMAT, "Ciphertext is too short")
        try {
            val cipher = Cipher.getInstance(TRANSFORMATION)
            cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(TAG_BITS, iv))
            cipher.updateAAD(aad)
            return cipher.doFinal(ct)
        } catch (e: AEADBadTagException) {
            throw SecureEnvelopeException(EnvelopeFailure.AUTH, "Envelope did not authenticate", e)
        } catch (e: InvalidKeyException) {
            // 包括 Android 的 KeyPermanentlyInvalidatedException
            throw SecureEnvelopeException(EnvelopeFailure.KEY_INVALID, "Key can no longer be used", e)
        } catch (e: GeneralSecurityException) {
            throw SecureEnvelopeException(EnvelopeFailure.CRYPTO, e.javaClass.simpleName, e)
        }
    }

    private fun base64Field(json: JSONObject, name: String): ByteArray {
        val value = json.opt(name) as? String ?: throw SecureEnvelopeException(EnvelopeFailure.FORMAT, "Envelope has no $name")
        return try {
            Base64Codec.decode(value)
        } catch (e: IllegalArgumentException) {
            throw SecureEnvelopeException(EnvelopeFailure.FORMAT, "Envelope $name is not base64", e)
        }
    }
}
