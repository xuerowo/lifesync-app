package com.lifesync.app.secure

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

class TestCloudTest {
    private val master = "test-0123456789abcdef01234567"
    private val good = CloudConfig("http://127.0.0.1:8765/", "lifesync-test", "mock-password", master)

    @Test
    fun `accepts the sandbox test config`() {
        assertEquals(good, TestCloud.fromBuildConfig(good.url, good.username, good.password, good.masterPassword))
        assertNotNull(TestCloud.fromBuildConfig("http://localhost:8765/", "u", "p", master))
        assertNotNull(TestCloud.fromBuildConfig("https://localhost/dav/", "u", "p", master))
    }

    @Test
    fun `an empty build config is not configured`() {
        assertNull(TestCloud.fromBuildConfig("", "", "", ""))
        assertEquals("not configured", TestCloud.problem(CloudConfig("", "", "", "")))
    }

    @Test
    fun `refuses anything that is not a loopback test cloud`() {
        listOf(
            good.copy(url = "http://10.0.2.2:8765/"),
            good.copy(url = "http://192.168.1.2:8765/"),
            good.copy(url = "https://app.koofr.net/dav/Koofr"),
            good.copy(url = "http://127.0.0.1.evil.com/"),
            good.copy(url = "http://127.0.0.1@evil.com/"),
            good.copy(url = "http://u:p@127.0.0.1:8765/"),
            good.copy(url = "http://[::1]:8765/"),
            good.copy(url = "ftp://127.0.0.1/"),
            good.copy(url = "127.0.0.1:8765"),
            good.copy(masterPassword = "my-real-master-password"),
            good.copy(masterPassword = "test-0123456789ABCDEF01234567"),
            good.copy(masterPassword = "test-0123456789abcdef0123456"),
            good.copy(masterPassword = ""),
            good.copy(username = ""),
            good.copy(password = "密碼"),
            good.copy(password = "tab\there"),
        ).forEach { assertNull(it.toString(), TestCloud.fromBuildConfig(it.url, it.username, it.password, it.masterPassword)) }
    }

    @Test
    fun `rewrites loopback to the emulator host alias only on the emulator`() {
        assertEquals("http://10.0.2.2:8765/", TestCloud.urlFor("http://127.0.0.1:8765/", isEmulator = true))
        assertEquals("http://10.0.2.2:8765/dav/x", TestCloud.urlFor("http://localhost:8765/dav/x", isEmulator = true))
        assertEquals("http://127.0.0.1:8765/", TestCloud.urlFor("http://127.0.0.1:8765/", isEmulator = false))
        assertEquals("http://localhost:8765/", TestCloud.urlFor("http://localhost:8765/", isEmulator = false))
    }

    @Test
    fun `never rewrites or passes through other hosts`() {
        listOf("http://192.168.1.2:8765/", "https://app.koofr.net/", "http://127.0.0.1.evil.com/", "not a url").forEach { url ->
            listOf(true, false).forEach { emulator ->
                try {
                    TestCloud.urlFor(url, emulator)
                    fail("expected $url to be refused")
                } catch (_: IllegalArgumentException) {
                }
            }
        }
    }

    @Test
    fun `recognises the official emulator and not a real phone`() {
        // Medium_Phone_API_36.0
        assertTrue(TestCloud.looksLikeEmulator("google/sdk_gphone64_x86_64/emu64xa:16/BP22.250325.006/13344233:userdebug/dev-keys", "ranchu", "sdk_gphone64_x86_64"))
        assertTrue(TestCloud.looksLikeEmulator("generic/sdk/generic:7.0/NYC/1:eng/test-keys", "goldfish", "sdk"))
        assertTrue(TestCloud.looksLikeEmulator("google/sdk_gphone_x86/generic_x86:11/RSR1/1:user/release-keys", "ranchu", "sdk_gphone_x86"))
        // 小米 14
        assertFalse(TestCloud.looksLikeEmulator("Xiaomi/houji/houji:15/AQ3A.240812.002/OS2.0.1:user/release-keys", "qcom", "houji"))
        assertFalse(TestCloud.looksLikeEmulator("google/husky/husky:16/BP2A/1:user/release-keys", "husky", "husky"))
    }
}
