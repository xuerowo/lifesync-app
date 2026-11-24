package com.lifesync.app.gallery

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import java.security.MessageDigest
import java.util.Random
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import javax.crypto.Cipher
import javax.crypto.SecretKeyFactory
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.PBEKeySpec
import javax.crypto.spec.SecretKeySpec

class GalleryCryptoTest {
    @get:Rule
    val tmp = TemporaryFolder()

    /** 和 Android 的 File.renameTo 一樣：一步換掉、取代既有檔案（Windows 的 renameTo 不會取代） */
    private val posixRename: (File, File) -> Boolean = { from, to ->
        Files.move(from.toPath(), to.toPath(), StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING)
        true
    }
    private val crypto = GalleryCrypto(rename = posixRename)
    private val password = "test-password-é測"

    private fun sha256(bytes: ByteArray) = MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it) }

    private fun randomBytes(n: Int, seed: Long = n.toLong()) = ByteArray(n).also { Random(seed).nextBytes(it) }

    private fun file(name: String, content: ByteArray? = null): File =
        File(tmp.root, name).also { f -> content?.let { f.writeBytes(it) } }

    private fun expectCode(code: String, block: () -> Unit) {
        try {
            block()
            fail("expected $code")
        } catch (e: GalleryCryptoException) {
            assertEquals(e.message, code, e.code)
        }
    }

    /** 資料夾裡除了 [allowed] 以外沒有別的檔案（暫存檔都清掉了） */
    private fun assertOnlyFiles(vararg allowed: String) {
        assertEquals(allowed.toSet(), tmp.root.list()!!.toSet())
    }

    // ---- 和電腦版的相容性 ----

    /** fixtures.json 的一筆（格式見 tests/galleryCryptoFixtures.ts） */
    private data class Fixture(val file: String, val plain: String?, val password: String, val sha256: String, val madeBy: String)

    private fun resource(name: String): ByteArray =
        javaClass.classLoader!!.getResourceAsStream("gallery-crypto/$name")?.use { it.readBytes() }
            ?: error("missing test resource gallery-crypto/$name")

    /** 只讀這個固定格式的 JSON（本機單元測試裡沒有 Android 的 org.json） */
    private fun fixtures(): List<Fixture> {
        val text = String(resource("fixtures.json"), Charsets.UTF_8)
        return Regex("\\{[^{}]*\\}").findAll(text).map { m ->
            val fields = Regex("\"(\\w+)\":\\s*(?:\"((?:[^\"\\\\]|\\\\.)*)\"|null)").findAll(m.value)
                .associate { it.groupValues[1] to it.groups[2]?.value }
            Fixture(fields["file"]!!, fields["plain"], fields["password"]!!, fields["sha256"]!!, fields["madeBy"]!!)
        }.toList()
    }

    @Test
    fun `decrypts every file made by the desktop code and by the Android plugin`() {
        val all = fixtures()
        // 電腦版 galleryCrypto.ts、畫面的 crypto.ts、Android 外掛做的都要有
        assertEquals(setOf("electron/galleryCrypto.ts", "src/utils/crypto.ts", "android GalleryCrypto plugin"), all.map { it.madeBy }.toSet())
        assertTrue(all.any { it.password.any { c -> c.code > 127 } })
        for ((index, fixture) in all.withIndex()) {
            val source = file("in-$index.e2ee", resource(fixture.file))
            val target = file("out-$index")
            val stats = crypto.decryptFile(source, target, fixture.password)
            val plain = target.readBytes()
            assertEquals(fixture.file, fixture.sha256, sha256(plain))
            assertEquals(plain.size.toLong(), stats.bytes)
            if (fixture.plain != null) assertArrayEquals(fixture.file, resource(fixture.plain), plain)
        }
    }

    @Test
    fun `desktop-made file with the wrong password fails and writes nothing`() {
        val source = file("in.e2ee", resource("desktop-synthetic.png.e2ee"))
        expectCode(GalleryCryptoErrorCode.DECRYPT_FAILED) { crypto.decryptFile(source, file("out.png"), "fixture-only-test-passwore") }
        assertOnlyFiles("in.e2ee")
    }

    @Test
    fun `output decrypts with an independent JDK implementation of the documented format`() {
        val plain = randomBytes(5000)
        val target = file("out.e2ee")
        crypto.encryptFile(file("in.bin", plain), target, password)
        val sealed = target.readBytes()
        assertEquals(16 + 12 + plain.size + 16, sealed.size)

        // [salt 16][iv 12][密文][驗證碼 16]，PBKDF2WithHmacSHA256 100000 次，AES-256-GCM
        val key = SecretKeyFactory.getInstance("PBKDF2WithHmacSHA256")
            .generateSecret(PBEKeySpec(password.toCharArray(), sealed.copyOfRange(0, 16), 100_000, 256)).encoded
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.DECRYPT_MODE, SecretKeySpec(key, "AES"), GCMParameterSpec(128, sealed.copyOfRange(16, 28)))
        assertArrayEquals(plain, cipher.doFinal(sealed, 28, sealed.size - 28))
    }

    // ---- 一般行為 ----

    @Test
    fun `round trip, including an empty file`() {
        for (size in listOf(0, 1, 15, 16, 17, 100_000)) {
            val plain = randomBytes(size)
            val enc = file("enc-$size")
            val out = file("out-$size")
            val encStats = crypto.encryptFile(file("in-$size", plain), enc, password)
            assertEquals(size + 44L, encStats.bytes)
            assertEquals(size + 44L, enc.length())
            crypto.decryptFile(enc, out, password)
            assertArrayEquals(plain, out.readBytes())
        }
    }

    @Test
    fun `every encryption uses a new salt and iv`() {
        val source = file("in.bin", randomBytes(100))
        crypto.encryptFile(source, file("a"), password)
        crypto.encryptFile(source, file("b"), password)
        val a = file("a").readBytes()
        val b = file("b").readBytes()
        assertFalse(a.copyOfRange(0, 16).contentEquals(b.copyOfRange(0, 16)))
        assertFalse(a.copyOfRange(16, 28).contentEquals(b.copyOfRange(16, 28)))
        assertNotEquals(sha256(a), sha256(b))
    }

    @Test
    fun `a changed byte anywhere makes decryption fail without leaving output`() {
        val enc = file("enc", null)
        crypto.encryptFile(file("in.bin", randomBytes(300)), enc, password)
        val sealed = enc.readBytes()
        // salt、iv、密文開頭、密文中間、驗證碼
        for (position in listOf(0, 15, 16, 27, 28, 150, sealed.size - 16, sealed.size - 1)) {
            val changed = sealed.copyOf().also { it[position] = (it[position].toInt() xor 0x01).toByte() }
            val source = file("changed", changed)
            expectCode(GalleryCryptoErrorCode.DECRYPT_FAILED) { crypto.decryptFile(source, file("out"), password) }
            assertOnlyFiles("in.bin", "enc", "changed")
        }
        // 少一個位元組、多一個位元組
        for (changed in listOf(sealed.copyOf(sealed.size - 1), sealed + byteArrayOf(0))) {
            val source = file("changed", changed)
            expectCode(GalleryCryptoErrorCode.DECRYPT_FAILED) { crypto.decryptFile(source, file("out"), password) }
            assertOnlyFiles("in.bin", "enc", "changed")
        }
    }

    @Test
    fun `wrong password leaves an existing target untouched even with overwrite`() {
        val enc = file("enc")
        crypto.encryptFile(file("in.bin", randomBytes(300)), enc, password)
        val target = file("out", "old".toByteArray())
        expectCode(GalleryCryptoErrorCode.DECRYPT_FAILED) { crypto.decryptFile(enc, target, "wrong", overwrite = true) }
        assertEquals("old", target.readText())
        assertOnlyFiles("in.bin", "enc", "out")
    }

    @Test
    fun `too short to be an encrypted file`() {
        for (size in listOf(0, 1, 43)) {
            val source = file("short-$size", ByteArray(size))
            expectCode(GalleryCryptoErrorCode.BAD_FORMAT) { crypto.decryptFile(source, file("out"), password) }
        }
        assertFalse(file("out").exists())
    }

    @Test
    fun `existing target needs overwrite`() {
        val source = file("in.bin", randomBytes(50))
        val target = file("out", "old".toByteArray())
        expectCode(GalleryCryptoErrorCode.ALREADY_EXISTS) { crypto.encryptFile(source, target, password) }
        assertEquals("old", target.readText())
        crypto.encryptFile(source, target, password, overwrite = true)
        assertEquals(50L + 44, target.length())
        assertOnlyFiles("in.bin", "out")
    }

    @Test
    fun `creates the target folder when needed`() {
        val enc = file("enc")
        crypto.encryptFile(file("in.bin", randomBytes(10)), enc, password)
        val target = File(tmp.root, "gallery/sub/out.png")
        crypto.decryptFile(enc, target, password)
        assertEquals(10L, target.length())
        assertEquals(listOf("out.png"), target.parentFile!!.list()!!.toList())
    }

    @Test
    fun `argument errors`() {
        val source = file("in.bin", randomBytes(10))
        expectCode(GalleryCryptoErrorCode.NOT_FOUND) { crypto.decryptFile(file("missing"), file("out"), password) }
        expectCode(GalleryCryptoErrorCode.INVALID_ARGUMENT) { crypto.encryptFile(source, source, password, overwrite = true) }
        expectCode(GalleryCryptoErrorCode.INVALID_ARGUMENT) { crypto.encryptFile(source, file("out"), "") }
        expectCode(GalleryCryptoErrorCode.INVALID_ARGUMENT) { crypto.encryptFile(tmp.newFolder("dir"), file("out"), password) }
        expectCode(GalleryCryptoErrorCode.INVALID_ARGUMENT) { crypto.encryptFile(source, tmp.newFolder("dir2"), password) }
        assertFalse(file("out").exists())
    }

    @Test
    fun `files over the size limit are refused before reading`() {
        // 預留額度 2000 → 單一檔案最多 1000 位元組
        val small = GalleryCrypto(memoryBudgetBytes = 2000, rename = posixRename)
        assertEquals(1000L, small.maxFileBytes)
        val source = file("in.bin", randomBytes(1001))
        expectCode(GalleryCryptoErrorCode.TOO_LARGE) { small.encryptFile(source, file("out"), password) }
        small.encryptFile(file("ok.bin", randomBytes(1000)), file("ok.e2ee"), password)
        // 加密後是 1044 位元組，超過上限，解密也拒絕
        expectCode(GalleryCryptoErrorCode.TOO_LARGE) { small.decryptFile(file("ok.e2ee"), file("ok.out"), password) }
        assertFalse(file("out").exists())
        assertFalse(file("ok.out").exists())
    }

    @Test
    fun `default memory budget is half of the app's memory limit`() {
        assertEquals(Runtime.getRuntime().maxMemory() / 2, GalleryCrypto.defaultMemoryBudgetBytes())
        assertEquals(GalleryCrypto.defaultMemoryBudgetBytes() / 2, GalleryCrypto().maxFileBytes)
    }

    @Test
    fun `memory budget makes later work wait instead of failing`() {
        val budget = MemoryBudget(100)
        val firstHolding = CountDownLatch(1)
        val releaseFirst = CountDownLatch(1)
        val secondDone = CountDownLatch(1)
        val first = Thread { budget.withReserved(80) { firstHolding.countDown(); releaseFirst.await() } }
        first.start()
        assertTrue(firstHolding.await(5, TimeUnit.SECONDS))
        val second = Thread { budget.withReserved(50) { secondDone.countDown() } }
        second.start()
        // 80 + 50 > 100：第二個要等
        assertFalse(secondDone.await(200, TimeUnit.MILLISECONDS))
        assertEquals(80L, budget.usedBytes())
        releaseFirst.countDown()
        assertTrue(secondDone.await(5, TimeUnit.SECONDS))
        first.join()
        second.join()
        assertEquals(0L, budget.usedBytes())
        // 比總額還多：永遠等不到，直接失敗
        expectCode(GalleryCryptoErrorCode.TOO_LARGE) { budget.withReserved(101) { } }
        // 中途出錯也會釋放
        try {
            budget.withReserved(60) { error("boom") }
        } catch (e: IllegalStateException) {
            assertEquals("boom", e.message)
        }
        assertEquals(0L, budget.usedBytes())
    }

    @Test
    fun `many files at once all succeed`() {
        val shared = GalleryCrypto(memoryBudgetBytes = 3 * 2 * 2044L, rename = posixRename)
        val inputs = (0 until 12).map { i -> file("in-$i", randomBytes(2000, i.toLong())) }
        val pool = Executors.newFixedThreadPool(4)
        try {
            inputs.mapIndexed { i, source -> pool.submit { shared.encryptFile(source, file("enc-$i"), password) } }.forEach { it.get(60, TimeUnit.SECONDS) }
            inputs.indices.map { i -> pool.submit { shared.decryptFile(file("enc-$i"), file("out-$i"), password) } }.forEach { it.get(60, TimeUnit.SECONDS) }
        } finally {
            pool.shutdown()
        }
        inputs.forEachIndexed { i, source -> assertArrayEquals(source.readBytes(), file("out-$i").readBytes()) }
    }

    // ---- 路徑檢查 ----

    @Test
    fun `paths must stay inside the app folder`() {
        val base = tmp.newFolder("files")
        assertEquals(File(base, "gallery/a.png").canonicalFile, AppStoragePath.resolveInside(base, "gallery/a.png"))
        assertEquals(File(base, "a.png").canonicalFile, AppStoragePath.resolveInside(base, "x/../a.png"))
        assertNull(AppStoragePath.resolveInside(base, "../outside.png"))
        assertNull(AppStoragePath.resolveInside(base, "gallery/../../outside.png"))
        assertNull(AppStoragePath.resolveInside(base, "."))
        assertNull(AppStoragePath.resolveInside(base, ""))
        assertNull(AppStoragePath.resolveInside(base, "a\u0000.png"))
        // 和資料夾名稱開頭相同的兄弟資料夾（files-other）不算在裡面
        assertNull(AppStoragePath.resolveInside(base, "../files-other/a.png"))
    }
}
