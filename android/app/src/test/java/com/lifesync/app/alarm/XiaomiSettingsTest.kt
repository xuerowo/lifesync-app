package com.lifesync.app.alarm

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class XiaomiSettingsTest {
    private val pkg = "com.lifesync.app.test"
    private val label = "LifeSync 測試版"

    private fun names(page: String) = XiaomiSettings.candidates(page, pkg, label)!!.map { it.name }

    @Test
    fun `每一頁都是先試小米的頁面，再試小米的應用程式資訊頁，最後是系統的App資訊頁`() {
        assertEquals(listOf("xiaomiAutostart", "xiaomiAppDetails", "appDetails"), names("xiaomiAutostart"))
        assertEquals(listOf("xiaomiBattery", "xiaomiAppDetails", "appDetails"), names("xiaomiBattery"))
        assertEquals(listOf("xiaomiOtherPermissions", "xiaomiAppDetails", "appDetails"), names("xiaomiOtherPermissions"))
    }

    @Test
    fun `自動啟動頁`() {
        val first = XiaomiSettings.candidates("xiaomiAutostart", pkg, label)!!.first()
        assertEquals("com.miui.securitycenter", first.packageName)
        assertEquals("com.miui.permcenter.autostart.AutoStartManagementActivity", first.className)
        assertNull(first.action)
    }

    @Test
    fun `省電策略頁帶套件名稱和App名稱`() {
        val first = XiaomiSettings.candidates("xiaomiBattery", pkg, label)!!.first()
        assertEquals("com.miui.powerkeeper", first.packageName)
        assertEquals("com.miui.powerkeeper.ui.HiddenAppsConfigActivity", first.className)
        assertEquals(mapOf("package_name" to pkg, "package_label" to label), first.extras)
    }

    @Test
    fun `其他權限頁用小米的action和extra_pkgname`() {
        val first = XiaomiSettings.candidates("xiaomiOtherPermissions", pkg, label)!!.first()
        assertEquals("miui.intent.action.APP_PERM_EDITOR", first.action)
        assertEquals("com.miui.securitycenter", first.packageName)
        assertEquals("com.miui.permcenter.permissions.PermissionsEditorActivity", first.className)
        assertEquals(mapOf("extra_pkgname" to pkg), first.extras)
    }

    @Test
    fun `小米的應用程式資訊頁和系統的App資訊頁`() {
        for (page in listOf("xiaomiAutostart", "xiaomiBattery", "xiaomiOtherPermissions")) {
            val list = XiaomiSettings.candidates(page, pkg, label)!!
            val xiaomiDetails = list[1]
            assertEquals("com.miui.securitycenter", xiaomiDetails.packageName)
            assertEquals("com.miui.appmanager.ApplicationsDetailsActivity", xiaomiDetails.className)
            assertEquals(mapOf("package_name" to pkg), xiaomiDetails.extras)
            val last = list.last()
            assertEquals(XiaomiSettings.appDetails(pkg), last)
            assertEquals("android.settings.APPLICATION_DETAILS_SETTINGS", last.action)
            assertEquals("package:$pkg", last.dataUri)
            assertNull(last.packageName)
        }
    }

    @Test
    fun `不是小米的頁面`() {
        assertNull(XiaomiSettings.candidates("notifications", pkg, label))
        assertNull(XiaomiSettings.candidates("ringChannel", pkg, label))
        assertNull(XiaomiSettings.candidates(null, pkg, label))
    }
}
