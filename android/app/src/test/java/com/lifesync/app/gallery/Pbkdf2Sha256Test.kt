package com.lifesync.app.gallery

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Test
import java.security.MessageDigest
import java.util.Random
import javax.crypto.SecretKeyFactory
import javax.crypto.spec.PBEKeySpec

class Pbkdf2Sha256Test {
    private fun hex(bytes: ByteArray) = bytes.joinToString("") { "%02x".format(it) }

    @Test
    fun `matches the RFC 7914 test vectors`() {
        assertEquals(
            "55ac046e56e3089fec1691c22544b605f94185216dde0465e68b9d57c20dacbc" +
                "49ca9cccf179b645991664b39d77ef317c71b845b1e30bd509112041d3a19783",
            hex(Pbkdf2Sha256.derive("passwd".toByteArray(), "salt".toByteArray(), 1, 64)),
        )
        assertEquals(
            "4ddcd8f60b98be21830cee5ef22701f9641a4418d04c0414aeff08876b34ab56" +
                "a1d425a1225833549adb841b51c9b3176a272bdebba1d078478f62b397f33c8d",
            hex(Pbkdf2Sha256.derive("Password".toByteArray(), "NaCl".toByteArray(), 80000, 64)),
        )
    }

    @Test
    fun `matches the JDK implementation for many passwords, salts and lengths`() {
        val random = Random(20261124)
        val factory = SecretKeyFactory.getInstance("PBKDF2WithHmacSHA256")
        // 密碼長度跨過 HMAC 的 64 位元組區塊（超過要先雜湊）；salt 長度跨過「一個區塊放得下」的邊界
        val passwordLengths = listOf(1, 7, 55, 63, 64, 65, 100, 200)
        val saltLengths = listOf(0, 1, 16, 39, 40, 55, 56, 64, 120)
        for (pLen in passwordLengths) {
            for (sLen in saltLengths) {
                // JDK 的 PBEKeySpec 用 UTF-8 轉換密碼，ASCII 以外的字也能比對
                val password = String(CharArray(pLen) { "aZ9-é測🔐"[random.nextInt(7)] })
                val salt = ByteArray(sLen).also { random.nextBytes(it) }
                val iterations = 1 + random.nextInt(50)
                val keyLength = listOf(16, 32, 33, 64, 100)[random.nextInt(5)]
                // JDK 不接受空的 salt，沒得比，跳過（圖庫的 salt 一定是 16 位元組）
                if (sLen == 0) continue
                val expected = factory.generateSecret(PBEKeySpec(password.toCharArray(), salt, iterations, keyLength * 8)).encoded
                val actual = Pbkdf2Sha256.derive(password.toByteArray(Charsets.UTF_8), salt, iterations, keyLength)
                assertArrayEquals("pLen=$pLen sLen=$sLen it=$iterations len=$keyLength", expected, actual)
            }
        }
    }

    @Test
    fun `gallery parameters match the JDK implementation`() {
        val salt = ByteArray(16) { it.toByte() }
        val expected = SecretKeyFactory.getInstance("PBKDF2WithHmacSHA256")
            .generateSecret(PBEKeySpec("測試用密碼-🔐".toCharArray(), salt, 100_000, 256)).encoded
        assertArrayEquals(expected, GalleryCrypto.deriveKey("測試用密碼-🔐", salt))
    }

    @Test
    fun `sha256 matches MessageDigest at block boundaries`() {
        val random = Random(1)
        for (length in listOf(0, 1, 55, 56, 63, 64, 65, 119, 120, 128, 1000)) {
            val data = ByteArray(length).also { random.nextBytes(it) }
            assertArrayEquals("length=$length", MessageDigest.getInstance("SHA-256").digest(data), Pbkdf2Sha256.sha256(data))
        }
    }
}
