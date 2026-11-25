package com.lifesync.app.secure

import okhttp3.HttpUrl.Companion.toHttpUrlOrNull

/**
 * 測試版內建的測試用雲端設定（第 2 階段計畫 D6）。
 *
 * 建置時由 android/app/build.gradle 從 `LIFESYNC_SYNC_TEST_CONFIG` 指的檔案（系統暫存資料夾的 lifesync-sync-test\config.json，
 * 和電腦沙盒共用同一份）讀進 BuildConfig.TEST_CLOUD_*，只有測試版（dev）有值，正式版一律是空字串。
 * 內容是電腦上的模擬雲端（scripts/mock-webdav.ts）的網址、公開的假帳密，加上隨機產生的測試用主密碼。
 *
 * 這裡再檢查一次（Gradle 那邊已經擋過）：只准連這台電腦（127.0.0.1、localhost），主密碼必須是 `test-` 加 24 個十六進位字。
 */
object TestCloud {
    /** 模擬器裡連到電腦本機的位址 */
    const val EMULATOR_HOST_ALIAS = "10.0.2.2"
    val MASTER_PASSWORD = Regex("^test-[0-9a-f]{24}$")
    private val PRINTABLE_ASCII = Regex("^[\\x20-\\x7E]+$")

    /**
     * BuildConfig 的四個值 → 設定；全部是空的（沒有內建設定）或不合格時回傳 null。
     */
    fun fromBuildConfig(url: String, username: String, password: String, masterPassword: String): CloudConfig? {
        val config = CloudConfig(url, username, password, masterPassword)
        return if (problem(config) == null) config else null
    }

    /** 合格回傳 null，不合格回傳原因（不含密碼） */
    fun problem(config: CloudConfig): String? {
        if (config.url.isEmpty() && config.username.isEmpty() && config.password.isEmpty() && config.masterPassword.isEmpty()) {
            return "not configured"
        }
        if (listOf(config.url, config.username, config.password).any { !PRINTABLE_ASCII.matches(it) }) {
            return "url, username and password must be printable ASCII"
        }
        val parsed = config.url.toHttpUrlOrNull() ?: return "url is not an http:// or https:// address"
        if (parsed.username.isNotEmpty() || parsed.password.isNotEmpty()) return "url must not contain a username or password"
        if (!isLoopback(parsed.host)) return "the test cloud must be on the computer (127.0.0.1 or localhost)"
        if (!MASTER_PASSWORD.matches(config.masterPassword)) return "masterPassword is not a test master password"
        return null
    }

    /**
     * 手機實際要連的網址：模擬器上把 127.0.0.1／localhost 換成 10.0.2.2（模擬器連電腦的位址）；
     * 真機保持 127.0.0.1（要先在電腦上執行 `adb reverse tcp:8765 tcp:8765`）。
     * @throws IllegalArgumentException 不是連到這台電腦的網址（不會改寫別的主機）
     */
    fun urlFor(url: String, isEmulator: Boolean): String {
        val parsed = url.toHttpUrlOrNull() ?: throw IllegalArgumentException("Not an http(s) URL")
        if (!isLoopback(parsed.host)) throw IllegalArgumentException("Test cloud host must be 127.0.0.1 or localhost")
        return if (isEmulator) parsed.newBuilder().host(EMULATOR_HOST_ALIAS).build().toString() else parsed.toString()
    }

    private fun isLoopback(host: String) = host == "127.0.0.1" || host == "localhost"

    /**
     * 是不是 Android 模擬器（看 android.os.Build 的這幾個值；拆出來才能在電腦上測）。
     * 官方模擬器：hardware 是 ranchu（舊的是 goldfish），product 是 sdk_gphone…，fingerprint 舊的以 generic 開頭。
     */
    fun looksLikeEmulator(fingerprint: String, hardware: String, product: String): Boolean =
        hardware == "ranchu" || hardware == "goldfish" ||
            fingerprint.startsWith("generic") ||
            product == "sdk" || product.startsWith("sdk_") || product.contains("_sdk_") || product.endsWith("_sdk")
}
