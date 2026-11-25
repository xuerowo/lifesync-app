package com.lifesync.app.alarm

/**
 * 小米（MIUI／HyperOS）設定頁要依序試的頁面（純資料，不碰 Android，方便在電腦上測：XiaomiSettingsTest）。
 * 做法見第 4 階段計畫的 §3.2、P11、P15。
 *
 * 小米的頁面不是公開的介面：新版系統可能改名、搬家，或不讓別的 App 打開；打不開就換下一個，最後一定是 App 資訊頁。
 * 就算打開了，也不保證是對的那一頁（設定步驟會問用戶「有看到這個開關嗎？」）。
 */
object XiaomiSettings {
    /** 外掛的頁面名稱（openSettings 的 page） */
    const val PAGE_AUTOSTART = "xiaomiAutostart"
    const val PAGE_BATTERY = "xiaomiBattery"
    const val PAGE_OTHER_PERMISSIONS = "xiaomiOtherPermissions"

    /** 打開的是小米安全中心裡這個 App 的「應用程式資訊」頁（JS 的 opened 會是這個名稱） */
    const val OPENED_XIAOMI_APP_DETAILS = "xiaomiAppDetails"

    /** 打開的是系統的 App 資訊頁 */
    const val OPENED_APP_DETAILS = "appDetails"

    const val SECURITY_CENTER = "com.miui.securitycenter"
    const val POWER_KEEPER = "com.miui.powerkeeper"

    /** Settings.ACTION_APPLICATION_DETAILS_SETTINGS（寫成字串，才不用碰 Android） */
    const val ACTION_APPLICATION_DETAILS = "android.settings.APPLICATION_DETAILS_SETTINGS"
    const val ACTION_PERM_EDITOR = "miui.intent.action.APP_PERM_EDITOR"

    /**
     * 一個要試的頁面。
     * @param name 打開時回傳給 JS 的名稱（opened、candidatesTried）
     * @param action intent 的 action（沒有就是 null）
     * @param packageName、className 明確指定的畫面（沒有就是 null）
     * @param dataUri intent 的資料網址（App 資訊頁要 package:<套件名稱>）
     * @param extras 要帶的字串 extra
     */
    data class Candidate(
        val name: String,
        val action: String? = null,
        val packageName: String? = null,
        val className: String? = null,
        val dataUri: String? = null,
        val extras: Map<String, String> = emptyMap(),
    )

    /** 系統的 App 資訊頁（每個清單的最後一個） */
    fun appDetails(appPackage: String) = Candidate(OPENED_APP_DETAILS, action = ACTION_APPLICATION_DETAILS, dataUri = "package:$appPackage")

    /** 小米安全中心裡這個 App 的「應用程式資訊」頁（自動啟動、省電策略、其他權限都從這裡進得去） */
    private fun xiaomiAppDetails(appPackage: String) = Candidate(
        OPENED_XIAOMI_APP_DETAILS,
        packageName = SECURITY_CENTER,
        className = "com.miui.appmanager.ApplicationsDetailsActivity",
        extras = mapOf("package_name" to appPackage),
    )

    /**
     * [page] 要依序試的頁面；不是小米的頁面時回傳 null。
     * @param appLabel 手機上看到的 App 名稱（省電策略頁要用）
     */
    fun candidates(page: String?, appPackage: String, appLabel: String): List<Candidate>? = when (page) {
        PAGE_AUTOSTART -> listOf(
            Candidate(PAGE_AUTOSTART, packageName = SECURITY_CENTER, className = "com.miui.permcenter.autostart.AutoStartManagementActivity"),
            xiaomiAppDetails(appPackage),
            appDetails(appPackage),
        )
        PAGE_BATTERY -> listOf(
            Candidate(
                PAGE_BATTERY,
                packageName = POWER_KEEPER,
                className = "com.miui.powerkeeper.ui.HiddenAppsConfigActivity",
                extras = mapOf("package_name" to appPackage, "package_label" to appLabel),
            ),
            xiaomiAppDetails(appPackage),
            appDetails(appPackage),
        )
        PAGE_OTHER_PERMISSIONS -> listOf(
            Candidate(
                PAGE_OTHER_PERMISSIONS,
                action = ACTION_PERM_EDITOR,
                packageName = SECURITY_CENTER,
                className = "com.miui.permcenter.permissions.PermissionsEditorActivity",
                extras = mapOf("extra_pkgname" to appPackage),
            ),
            xiaomiAppDetails(appPackage),
            appDetails(appPackage),
        )
        else -> null
    }
}
