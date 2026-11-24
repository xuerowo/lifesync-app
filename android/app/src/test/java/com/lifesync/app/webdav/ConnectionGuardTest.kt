package com.lifesync.app.webdav

import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

class ConnectionGuardTest {
    /** 測試版（allowUserHosts = false）准不准連這個網址；網址解析不了算不准 */
    private fun allowedInTestBuild(url: String): Boolean {
        val parsed = url.toHttpUrlOrNull() ?: return false
        return try {
            ConnectionGuard.check(parsed, null, allowUserHosts = false)
            true
        } catch (e: HostNotAllowedException) {
            false
        }
    }

    @Test
    fun allowsLocalTestHosts() {
        listOf(
            "http://10.0.2.2:8765/",
            "https://10.0.2.2/dav/",
            "http://127.0.0.1/",
            "http://localhost:8765/x",
            "http://LOCALHOST/",
            "http://LocalHost:80/",
            "http://10.0.0.0/",
            "http://10.255.255.255/",
            "http://172.16.0.1/",
            "http://172.31.255.255/",
            "http://192.168.0.1/",
            "http://192.168.255.254:8080/",
        ).forEach { assertTrue(it, allowedInTestBuild(it)) }
    }

    @Test
    fun rejectsPublicHosts() {
        listOf(
            "https://example.com/",
            "https://app.koofr.net/dav/Koofr",
            "http://8.8.8.8/",
            "http://11.0.0.1/",
            "http://9.255.255.255/",
            "http://172.15.255.255/",
            "http://172.32.0.1/",
            "http://192.167.1.1/",
            "http://192.169.1.1/",
            "http://127.0.0.2/",
            "http://0.0.0.0/",
            "http://255.255.255.255/",
        ).forEach { assertFalse(it, allowedInTestBuild(it)) }
    }

    @Test
    fun rejectsUserinfoAndAuthorityTricks() {
        listOf(
            // 主機其實是 evil.com
            "http://10.0.2.2@evil.com/",
            "http://10.0.2.2:8765@evil.com/",
            "http://user:pass@evil.com/",
            "http://localhost@evil.com/",
            // 反斜線、# 在 OkHttp 裡會結束主機的部分，所以主機是 evil.com
            "http://evil.com\\@10.0.2.2/",
            "http://evil.com#@10.0.2.2/",
            "http://evil.com?@10.0.2.2/",
        ).forEach {
            assertFalse(it, allowedInTestBuild(it))
            assertEquals(it, "evil.com", it.toHttpUrl().host)
        }
    }

    @Test
    fun rejectsLookalikeHostnames() {
        listOf(
            "http://10.0.2.2.evil.com/",
            "http://10.0.2.2.nip.io/",
            "http://127.0.0.1.evil.com/",
            "http://localhost.evil.com/",
            "http://evil-localhost/",
            "http://localhost2/",
            "http://evil.com/10.0.2.2",
            // 結尾多一點：會被當成 DNS 名稱去查
            "http://10.0.2.2./",
            "http://localhost./",
            // 編碼過的點解開後是 10.0.2.2.evil.com
            "http://10.0.2.2%2eevil.com/",
        ).forEach { assertFalse(it, allowedInTestBuild(it)) }
    }

    @Test
    fun rejectsNonCanonicalIpv4Forms() {
        listOf(
            // 10.0.2.2、127.0.0.1 的十進位整數寫法
            "http://167772674/",
            "http://2130706433/",
            // 十六進位、八進位、省略段數
            "http://0xa.0.2.2/",
            "http://0x0a000202/",
            "http://0x7f.0.0.1/",
            "http://010.0.2.2/",
            "http://0177.0.0.1/",
            "http://127.1/",
            "http://10.2/",
            "http://10.0.2/",
            "http://10.0.2.2.2/",
            "http://10.0.2.256/",
            "http://10.0.2.-1/",
        ).forEach { assertFalse(it, allowedInTestBuild(it)) }
    }

    @Test
    fun rejectsIpv6() {
        listOf(
            "http://[::1]/",
            "http://[0:0:0:0:0:0:0:1]/",
            "http://[::ffff:8.8.8.8]/",
            "http://[fe80::1]/",
            "http://[fd00::1]/",
            "http://[::]/",
        ).forEach { assertFalse(it, allowedInTestBuild(it)) }
    }

    @Test
    fun judgesTheHostOkHttpWillActuallyConnectTo() {
        // IPv4 對應的 IPv6（::ffff:a.b.c.d），OkHttp 會轉成 IPv4，真正連的就是那個 IPv4；所以照 IPv4 判斷
        assertEquals("10.0.2.2", "http://[::ffff:10.0.2.2]/".toHttpUrl().host)
        assertEquals("10.0.2.2", "http://[::ffff:a00:202]/".toHttpUrl().host)
        assertTrue(allowedInTestBuild("http://[::ffff:a00:202]/"))
        assertEquals("8.8.8.8", "http://[::ffff:808:808]/".toHttpUrl().host)
        assertFalse(allowedInTestBuild("http://[::ffff:808:808]/"))
        // 全形數字、百分比編碼的主機，OkHttp 會轉成一般寫法（或解析失敗）；檢查的是轉換後真正會連的主機
        for (url in listOf("http://１０.０.２.２/", "http://%31%30.0.2.2/", "http://ｅｘａｍｐｌｅ.com/")) {
            val parsed = url.toHttpUrlOrNull() ?: continue
            assertEquals(url, ConnectionGuard.isAllowedTestHost(parsed.host), allowedInTestBuild(url))
            if (parsed.host == "10.0.2.2") assertTrue(url, allowedInTestBuild(url))
            if (parsed.host == "example.com") assertFalse(url, allowedInTestBuild(url))
        }
    }

    @Test
    fun ipv4ParserIsStrict() {
        assertEquals(listOf(10, 0, 2, 2), ConnectionGuard.parseIpv4("10.0.2.2")?.toList())
        listOf("", "10.0.2", "10.0.2.2.", " 10.0.2.2", "10.0.2.2 ", "01.0.0.1", "1.2.3.4.5", "256.0.0.1", "a.b.c.d", "１０.0.2.2", "10.0.2.2\n")
            .forEach { assertEquals(it, null, ConnectionGuard.parseIpv4(it)) }
    }

    private fun checkDestination(url: String, destination: String, allowUserHosts: Boolean): Boolean = try {
        ConnectionGuard.check(url.toHttpUrl(), destination.toHttpUrl(), allowUserHosts)
        true
    } catch (e: HostNotAllowedException) {
        false
    }

    @Test
    fun destinationMustBeOnTheSameAllowedServer() {
        val src = "http://10.0.2.2:8765/sync/a.lsync.tmp"
        assertTrue(checkDestination(src, "http://10.0.2.2:8765/sync/a.lsync", false))
        assertFalse(checkDestination(src, "https://example.com/sync/a.lsync", false))
        assertFalse(checkDestination(src, "http://10.0.2.2@example.com:8765/sync/a.lsync", false))
        // 都是准連的主機，但不是同一台：也不行
        assertFalse(checkDestination(src, "http://192.168.1.2:8765/sync/a.lsync", false))
        assertFalse(checkDestination(src, "http://10.0.2.2:8766/sync/a.lsync", false))
        assertFalse(checkDestination(src, "https://10.0.2.2:8765/sync/a.lsync", false))
    }

    @Test
    fun userCloudBuildAllowsAnyHostButStillChecksDestination() {
        val src = "https://app.example-cloud.test/dav/a.lsync.tmp"
        ConnectionGuard.check(src.toHttpUrl(), null, allowUserHosts = true)
        assertTrue(checkDestination(src, "https://app.example-cloud.test/dav/a.lsync", true))
        assertFalse(checkDestination(src, "https://other.example/dav/a.lsync", true))
        assertFalse(checkDestination(src, "http://app.example-cloud.test/dav/a.lsync", true))
    }

    @Test
    fun testBuildRejectsEvenIfDestinationLooksLocal() {
        try {
            ConnectionGuard.check("https://example.com/a".toHttpUrl(), "https://example.com/b".toHttpUrl(), allowUserHosts = false)
            fail("expected HostNotAllowedException")
        } catch (expected: HostNotAllowedException) {
        }
    }
}
