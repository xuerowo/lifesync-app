package com.lifesync.app.secure

import android.os.Build
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import com.lifesync.app.BuildConfig
import com.lifesync.app.files.AndroidDirSync
import com.lifesync.app.files.DurableFiles
import com.lifesync.app.files.DurableFilesException
import com.lifesync.app.files.FilesErrorCode
import com.lifesync.app.files.FilesPlugin
import java.io.File
import java.security.GeneralSecurityException
import java.security.KeyStore
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.RejectedExecutionException
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey

/**
 * 外掛回給畫面的錯誤代號（畫面用 error.code 判斷，不要比對訊息文字）。
 * 新增時也要更新 src/platform/cloudConfigPlugin.ts 的 CloudConfigErrorCode。
 */
object CloudConfigErrorCode {
    /** 這個版本不提供這個功能：測試版不能用自己填的設定，正式版沒有內建測試設定 */
    const val NOT_AVAILABLE = "NOT_AVAILABLE"
    /** 測試版建置時沒有帶到測試用雲端設定（或設定不合格）：重新執行 npm run android:apk */
    const val NOT_CONFIGURED = "NOT_CONFIGURED"
    /** 參數不對（缺少欄位、網址格式錯、主密碼是空的） */
    const val INVALID_ARGUMENT = "INVALID_ARGUMENT"
    /** Android Keystore 建立金鑰或加密失敗 */
    const val KEYSTORE_ERROR = "KEYSTORE_ERROR"
    /** 手機空間不夠，沒存成（原本的設定不受影響） */
    const val NO_SPACE = "NO_SPACE"
    /** 其他讀寫錯誤 */
    const val IO_ERROR = "IO_ERROR"
}

/**
 * 雲端設定外掛（JS：`registerPlugin('LifeSyncCloudConfig')`，型別在 src/platform/cloudConfigPlugin.ts；第 2 階段計畫 D6、D7）。
 *
 * - 測試版（dev，`mode: 'test'`）：只有建置時內建的測試用雲端設定（[getTestConfig]，連電腦上的模擬雲端），不能存自己的設定。
 * - 正式版（prod，`mode: 'user'`）：用戶自己填的設定，加密存在安全儲存區（[SecureStore]）。正式版的 debug 版
 *   （`allowUserHosts: false`）一樣用表單，但 WebDav 外掛的連線防護只准連本機測試伺服器（模擬器上用 http://10.0.2.2:8765/）。
 * - 所有呼叫在同一條背景執行緒依序執行。失敗時 reject，`error.code` 是 [CloudConfigErrorCode] 的代號。
 * - 不記錄任何設定值。
 */
@CapacitorPlugin(name = "LifeSyncCloudConfig")
class CloudConfigPlugin : Plugin() {
    private val executor: ExecutorService = Executors.newSingleThreadExecutor()
    private val isTestMode = BuildConfig.FLAVOR == "dev"
    private val isEmulator = TestCloud.looksLikeEmulator(Build.FINGERPRINT ?: "", Build.HARDWARE ?: "", Build.PRODUCT ?: "")
    private lateinit var store: SecureStore

    override fun load() {
        val secureDir = File(context.noBackupFilesDir, FilesPlugin.SECURE_DIR)
        store = SecureStore(DurableFiles(secureDir, AndroidDirSync), AndroidKeystoreKeyProvider)
        if (!isTestMode) {
            try {
                executor.execute { runCatching { store.cleanUp() } }
            } catch (_: RejectedExecutionException) {
            }
        }
    }

    override fun handleOnDestroy() {
        executor.shutdown()
    }

    private fun testConfig(): CloudConfig? = TestCloud.fromBuildConfig(
        BuildConfig.TEST_CLOUD_URL,
        BuildConfig.TEST_CLOUD_USERNAME,
        BuildConfig.TEST_CLOUD_PASSWORD,
        BuildConfig.TEST_CLOUD_MASTER_PASSWORD,
    )

    @PluginMethod
    fun getInfo(call: PluginCall) = run(call) {
        JSObject()
            .put("mode", if (isTestMode) "test" else "user")
            .put("allowUserHosts", BuildConfig.ALLOW_USER_CLOUD_HOSTS)
            .put("testConfigPresent", isTestMode && testConfig() != null)
            .put("isEmulator", isEmulator)
    }

    @PluginMethod
    fun getTestConfig(call: PluginCall) = run(call) {
        if (!isTestMode) fail(CloudConfigErrorCode.NOT_AVAILABLE, "Only the test build has a built-in test cloud")
        val config = testConfig()
            ?: fail(CloudConfigErrorCode.NOT_CONFIGURED, "This test build was built without the test cloud settings")
        configToJs(config.copy(url = TestCloud.urlFor(config.url, isEmulator)))
    }

    @PluginMethod
    fun getUserConfig(call: PluginCall) = run(call) {
        requireUserMode()
        when (val result = store.read()) {
            is SecureStore.ReadResult.Ok -> JSObject().put("status", "ok").put("config", configToJs(result.config))
            SecureStore.ReadResult.Missing -> JSObject().put("status", "missing")
            is SecureStore.ReadResult.Unreadable -> JSObject().put("status", "unreadable").put("reason", result.reason)
        }
    }

    @PluginMethod
    fun setUserConfig(call: PluginCall) = run(call) {
        requireUserMode()
        val config = CloudConfig(
            url = string(call, "url"),
            username = string(call, "username"),
            password = string(call, "password"),
            masterPassword = string(call, "masterPassword"),
        )
        CloudConfigRules.problem(config)?.let { fail(CloudConfigErrorCode.INVALID_ARGUMENT, it) }
        try {
            store.write(config)
        } catch (e: GeneralSecurityException) {
            fail(CloudConfigErrorCode.KEYSTORE_ERROR, e.javaClass.simpleName)
        } catch (e: DurableFilesException) {
            fail(if (e.code == FilesErrorCode.NO_SPACE) CloudConfigErrorCode.NO_SPACE else CloudConfigErrorCode.IO_ERROR, "Could not save the cloud settings")
        }
        JSObject()
    }

    @PluginMethod
    fun clearUserConfig(call: PluginCall) = run(call) {
        requireUserMode()
        try {
            store.clear()
        } catch (e: DurableFilesException) {
            fail(CloudConfigErrorCode.IO_ERROR, "Could not delete the cloud settings")
        }
        JSObject()
    }

    private class CloudConfigException(val code: String, message: String) : Exception(message)

    private fun fail(code: String, message: String): Nothing = throw CloudConfigException(code, message)

    private fun requireUserMode() {
        if (isTestMode) fail(CloudConfigErrorCode.NOT_AVAILABLE, "The test build only uses the built-in test cloud")
    }

    private fun string(call: PluginCall, name: String): String =
        call.data.opt(name) as? String ?: fail(CloudConfigErrorCode.INVALID_ARGUMENT, "$name must be a string")

    private fun configToJs(config: CloudConfig): JSObject = JSObject()
        .put("url", config.url)
        .put("username", config.username)
        .put("password", config.password)
        .put("masterPassword", config.masterPassword)

    /** 排進外掛自己的執行緒（依序執行），結果或錯誤送回畫面；錯誤訊息不含任何設定值 */
    private fun run(call: PluginCall, block: () -> JSObject) {
        try {
            executor.execute {
                try {
                    call.resolve(block())
                } catch (e: CloudConfigException) {
                    call.reject(e.message ?: e.code, e.code)
                } catch (e: Exception) {
                    call.reject(e.javaClass.simpleName, CloudConfigErrorCode.IO_ERROR)
                }
            }
        } catch (e: RejectedExecutionException) {
            call.reject("LifeSyncCloudConfig plugin is shutting down", CloudConfigErrorCode.IO_ERROR)
        }
    }
}

/**
 * Android Keystore 裡的 AES-256-GCM 金鑰：不能匯出、只能加解密、不需要解鎖畫面（App 在背景同步時也要能用）。
 */
object AndroidKeystoreKeyProvider : KeyProvider {
    private const val KEYSTORE = "AndroidKeyStore"
    override val keyName = "lifesync-cloud-config-v1"

    private fun keyStore(): KeyStore = KeyStore.getInstance(KEYSTORE).apply { load(null) }

    override fun existingKey(): SecretKey? = keyStore().getKey(keyName, null) as? SecretKey

    override fun getOrCreateKey(): SecretKey {
        existingKey()?.let { return it }
        val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, KEYSTORE)
        generator.init(
            KeyGenParameterSpec.Builder(keyName, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .setRandomizedEncryptionRequired(true)
                .setUserAuthenticationRequired(false)
                .build(),
        )
        return generator.generateKey()
    }

    override fun deleteKey() {
        val ks = keyStore()
        if (ks.containsAlias(keyName)) ks.deleteEntry(keyName)
    }
}
