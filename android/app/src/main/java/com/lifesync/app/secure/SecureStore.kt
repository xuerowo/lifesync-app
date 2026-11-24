package com.lifesync.app.secure

import com.lifesync.app.files.DurableFiles
import com.lifesync.app.files.DurableFilesException
import com.lifesync.app.files.FilesErrorCode
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import org.json.JSONException
import org.json.JSONObject
import java.security.GeneralSecurityException
import java.security.InvalidKeyException

/** 雲端設定：WebDAV 網址、帳號、應用程式密碼、主密碼（和 src/shared/newSyncIpc.ts 的 SyncTestConfig 同樣四個欄位） */
data class CloudConfig(val url: String, val username: String, val password: String, val masterPassword: String) {
    /** 不讓密碼出現在記錄或錯誤訊息裡 */
    override fun toString() = "CloudConfig(url=$url, username=$username, password=***, masterPassword=***)"
}

/** 用戶自己填的雲端設定的基本檢查（連不連得上、准不准連這個主機，交給 WebDav 外掛和它的連線防護） */
object CloudConfigRules {
    const val MAX_URL_LENGTH = 2048
    const val MAX_FIELD_LENGTH = 1024

    /** 合格回傳 null，不合格回傳原因（英文，給開發者看；不含密碼） */
    fun problem(config: CloudConfig): String? {
        if (config.url.length > MAX_URL_LENGTH) return "url is too long"
        if (config.url.trim() != config.url) return "url has spaces around it"
        val url = config.url.toHttpUrlOrNull() ?: return "url must be an http:// or https:// address"
        if (url.username.isNotEmpty() || url.password.isNotEmpty()) return "url must not contain a username or password"
        if (config.username.length > MAX_FIELD_LENGTH || config.password.length > MAX_FIELD_LENGTH) return "username or password is too long"
        if (config.masterPassword.isEmpty()) return "masterPassword is empty"
        if (config.masterPassword.length > MAX_FIELD_LENGTH) return "masterPassword is too long"
        return null
    }
}

/**
 * 正式版用戶自己填的雲端設定的安全儲存區（第 2 階段計畫 D7）。
 *
 * - 整份設定（四個欄位的 JSON）用 [SecureEnvelope] 加密，金鑰由 [KeyProvider] 提供（Android Keystore，不能匯出）。
 * - 存在 noBackupFilesDir/secure/cloud.json（[files] 的根資料夾是 noBackupFilesDir/secure），用 [DurableFiles] 原子地寫入。
 * - 讀不出來（金鑰失效、檔案被改過、損壞、版本不認得）一律回 [ReadResult.Unreadable]，不丟例外、不刪檔：
 *   畫面請用戶重新輸入，[write] 會覆蓋它。
 * - 不記錄任何值。
 * - 不是執行緒安全的：外掛用單一執行緒依序執行。
 */
class SecureStore(private val files: DurableFiles, private val keys: KeyProvider) {
    companion object {
        const val FILE_NAME = "cloud.json"
    }

    sealed class ReadResult {
        data class Ok(val config: CloudConfig) : ReadResult()
        object Missing : ReadResult()
        /** @param reason [EnvelopeFailure] 的代號，或 `keyMissing`（有檔案但金鑰不見了）、`keystore`（讀金鑰失敗）、`io` */
        data class Unreadable(val reason: String) : ReadResult()
    }

    private val aad: ByteArray get() = keys.keyName.toByteArray(Charsets.UTF_8)

    /** 刪掉前一次沒寫完留下的暫存檔 */
    fun cleanUp() {
        files.deleteStaleTempFiles()
    }

    fun read(): ReadResult {
        val envelope = try {
            files.readText(FILE_NAME)
        } catch (e: DurableFilesException) {
            return if (e.code == FilesErrorCode.NOT_FOUND) ReadResult.Missing else ReadResult.Unreadable("io")
        }
        val key = try {
            keys.existingKey()
        } catch (e: Exception) {
            return ReadResult.Unreadable("keystore")
        } ?: return ReadResult.Unreadable("keyMissing")
        val plaintext = try {
            SecureEnvelope.open(envelope, key, aad)
        } catch (e: SecureEnvelopeException) {
            return ReadResult.Unreadable(e.reason)
        }
        return parseConfig(plaintext)?.let { ReadResult.Ok(it) } ?: ReadResult.Unreadable(EnvelopeFailure.FORMAT)
    }

    /**
     * 加密後寫入（取代原本的，包括讀不出來的舊檔）。金鑰不能用了（例如鎖定畫面的設定變了）就刪掉、建一把新的再試一次。
     * @throws GeneralSecurityException 金鑰建立或加密失敗
     * @throws DurableFilesException 寫檔失敗（`code` 是 [FilesErrorCode]，例如 NO_SPACE）
     */
    fun write(config: CloudConfig) {
        val plaintext = JSONObject()
            .put("url", config.url)
            .put("username", config.username)
            .put("password", config.password)
            .put("masterPassword", config.masterPassword)
            .toString()
            .toByteArray(Charsets.UTF_8)
        val envelope = try {
            SecureEnvelope.seal(plaintext, keys.getOrCreateKey(), aad)
        } catch (e: InvalidKeyException) {
            keys.deleteKey()
            SecureEnvelope.seal(plaintext, keys.getOrCreateKey(), aad)
        }
        files.writeText(FILE_NAME, envelope)
    }

    /** 刪掉設定檔和金鑰（之後的 [read] 是 Missing）；回傳原本有沒有設定檔 */
    fun clear(): Boolean {
        val existed = files.delete(FILE_NAME)
        try {
            keys.deleteKey()
        } catch (_: Exception) {
            // 金鑰刪不掉也沒關係：沒有設定檔就用不到它，下次寫入時沿用或重建
        }
        return existed
    }

    private fun parseConfig(plaintext: ByteArray): CloudConfig? = try {
        val json = JSONObject(String(plaintext, Charsets.UTF_8))
        val url = json.opt("url") as? String
        val username = json.opt("username") as? String
        val password = json.opt("password") as? String
        val master = json.opt("masterPassword") as? String
        if (url == null || username == null || password == null || master == null) null else CloudConfig(url, username, password, master)
    } catch (e: JSONException) {
        null
    }
}
