package com.lifesync.app.gallery

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.security.MessageDigest

class GalleryStoreTest {
    @get:Rule
    val tmp = TemporaryFolder()

    private var now = 1_000_000_000L
    private val synced = mutableListOf<File>()

    private fun store(): GalleryStore = GalleryStore(
        File(tmp.root, "files/gallery"),
        File(tmp.root, "cache/gallery-sync"),
        { synced.add(it) },
        clock = { now },
    )

    private fun GalleryStore.put(name: String, bytes: ByteArray): File {
        dir.mkdirs()
        return File(dir, name).also { it.writeBytes(bytes) }
    }

    private fun expectCode(code: String, block: () -> Unit) {
        try {
            block()
            fail("expected $code")
        } catch (e: GalleryStoreException) {
            assertEquals(e.message, code, e.code)
        }
    }

    private fun sha(bytes: ByteArray) = GalleryStore.toHex(MessageDigest.getInstance("SHA-256").digest(bytes))

    @Test
    fun `list is empty before the folder exists`() {
        assertEquals(GalleryStore.Listing(emptyList(), 0), store().list())
    }

    @Test
    fun `list shows gallery files sorted, hides temps and folders, counts names that cannot sync`() {
        val s = store()
        s.put("b.png", ByteArray(3))
        s.put("a 貓.jpg", ByteArray(5))
        s.put("#1.png", ByteArray(1))
        s.put(".import-0123456789abcdef.tmp", ByteArray(1))
        s.put("a.jpg.0123456789ab.tmp", ByteArray(1)) // GalleryCrypto 的暫存檔
        s.put("a.jpg.part", ByteArray(1)) // WebDav 下載中
        s.put("a.png.download.tmp", ByteArray(1))
        s.put("a".repeat(201) + ".png", ByteArray(1)) // 不安全：超過 200 位元組
        s.put("x.png　", ByteArray(1)) // C3：結尾是空白（全形；Windows 不會去掉它，測試在電腦上也建得出來）
        File(s.dir, "sub").mkdir()
        val listing = s.list()
        assertEquals(listOf("#1.png", "a 貓.jpg", "b.png"), listing.files.map { it.name })
        assertEquals(listOf(1L, 5L, 3L), listing.files.map { it.size })
        assertEquals(2, listing.skipped)
        // 不能同步的名稱照樣可以顯示（只要 isSafeName）
        assertEquals(1L, s.stat("x.png　")!!.size)
    }

    @Test
    fun `temp name patterns`() {
        for (t in listOf(".import-0123456789abcdef.tmp", "x.png.0123456789ab.tmp", "x.png.part", "x.download.tmp")) {
            assertTrue(t, GalleryStore.isTempName(t))
        }
        for (n in listOf("x.png", ".import-0123.tmp", "x.png.tmp", "x.0123456789AB.tmp", "part")) {
            assertFalse(n, GalleryStore.isTempName(n))
        }
    }

    @Test
    fun `stat, uri and hash`() {
        val s = store()
        val content = "hello gallery".toByteArray()
        s.put("我的 圖#1%.png", content)
        val entry = s.stat("我的 圖#1%.png")!!
        assertEquals(content.size.toLong(), entry.size)
        assertNull(s.stat("missing.png"))
        assertEquals(sha(content) to content.size.toLong(), s.sha256("我的 圖#1%.png"))
        expectCode(GalleryStoreErrorCode.NOT_FOUND) { s.sha256("missing.png") }
        assertTrue(s.uriOf("我的 圖#1%.png").startsWith("file://"))
        assertTrue(s.uriOf("我的 圖#1%.png").endsWith("/gallery/%E6%88%91%E7%9A%84%20%E5%9C%96%231%25.png"))
    }

    @Test
    fun `file URIs encode everything a URL would misread`() {
        assertEquals(
            "file:///data/user/0/com.lifesync.app/files/gallery/a%20b%23c%25d%3Fe~f_g-h.i.png",
            GalleryStore.fileUri("/data/user/0/com.lifesync.app/files/gallery/a b#c%d?e~f_g-h.i.png"),
        )
        assertEquals("file:///g/%E8%B2%93%F0%9F%98%80.jpg", GalleryStore.fileUri("/g/貓😀.jpg"))
    }

    @Test
    fun `unsafe names and temp names are refused`() {
        val s = store()
        for (bad in listOf("", ".", "..", "a/b.png", "..\\x.png", "CON", "a?b.png", ".import-0123456789abcdef.tmp", "x.part", "a".repeat(201))) {
            expectCode(GalleryStoreErrorCode.UNSAFE_NAME) { s.stat(bad) }
            expectCode(GalleryStoreErrorCode.UNSAFE_NAME) { s.uriOf(bad) }
            expectCode(GalleryStoreErrorCode.UNSAFE_NAME) { s.sha256(bad) }
        }
    }

    @Test
    fun `placeNew never overwrites, reuses same size, reports conflicts`() {
        val s = store()
        val t1 = s.newImportTemp().also { it.writeBytes(ByteArray(10) { 1 }) }
        assertEquals(GalleryStore.Placement.PLACED, s.placeNew(t1, "x-0123456789abcdef.png", 10))
        assertFalse(t1.exists())
        assertTrue(synced.contains(s.dir))

        val t2 = s.newImportTemp().also { it.writeBytes(ByteArray(10) { 2 }) }
        assertEquals(GalleryStore.Placement.REUSED, s.placeNew(t2, "x-0123456789abcdef.png", 10))
        assertFalse(t2.exists())
        assertEquals(1.toByte(), File(s.dir, "x-0123456789abcdef.png").readBytes()[0])

        val t3 = s.newImportTemp().also { it.writeBytes(ByteArray(7)) }
        assertEquals(GalleryStore.Placement.CONFLICT, s.placeNew(t3, "x-0123456789abcdef.png", 7))
        assertFalse(t3.exists())
        assertEquals(10L, File(s.dir, "x-0123456789abcdef.png").length())
    }

    @Test
    fun `placeNew uses the placer and treats a lost race as existing`() {
        val s = GalleryStore(File(tmp.root, "g"), File(tmp.root, "c"), { }, placer = { _, target ->
            target.writeBytes(ByteArray(4)) // 別人剛好先寫好
            false
        })
        val t = s.newImportTemp().also { it.writeBytes(ByteArray(4)) }
        assertEquals(GalleryStore.Placement.REUSED, s.placeNew(t, "y-0123456789abcdef.png", 4))
        assertFalse(t.exists())
    }

    @Test
    fun `cleanTemps removes old temps and scratch files but not active imports or images`() {
        val s = store()
        val old = now - GalleryStore.DEFAULT_TEMP_AGE_MS - 1
        val oldCrypto = s.put("a.png.0123456789ab.tmp", ByteArray(1)).also { it.setLastModified(old) }
        val oldPart = s.put("a.png.part", ByteArray(1)).also { it.setLastModified(old) }
        val freshPart = s.put("b.png.part", ByteArray(1)).also { it.setLastModified(now) }
        val image = s.put("a.png", ByteArray(1)).also { it.setLastModified(old) }
        val active = s.newImportTemp().also { it.writeBytes(ByteArray(1)); it.setLastModified(old) }
        val leftover = File(s.dir, ".import-00000000000000aa.tmp").also { it.writeBytes(ByteArray(1)); it.setLastModified(old) }
        s.scratch.mkdirs()
        val oldScratch = File(s.scratch, "u1.e2ee").also { it.writeBytes(ByteArray(1)); it.setLastModified(old) }
        val freshScratch = File(s.scratch, "u2.e2ee").also { it.writeBytes(ByteArray(1)); it.setLastModified(now) }

        assertEquals(4, s.cleanTemps())
        assertFalse(oldCrypto.exists())
        assertFalse(oldPart.exists())
        assertFalse(leftover.exists())
        assertFalse(oldScratch.exists())
        assertTrue(freshPart.exists())
        assertTrue(image.exists())
        assertTrue(active.exists())
        assertTrue(freshScratch.exists())

        assertEquals(2, s.cleanTemps(olderThanMs = 0)) // 剛寫的也刪（正在匯入的除外）
        assertTrue(active.exists())
        s.releaseTemp(active)
        assertFalse(active.exists())
    }

    @Test
    fun `discardTemp only deletes temp files in the two allowed places`() {
        val s = store()
        s.put("a.png", ByteArray(1))
        s.put("a.png.part", ByteArray(1))
        s.scratch.mkdirs()
        File(s.scratch, "up-1.e2ee").writeBytes(ByteArray(1))

        assertTrue(s.discardTemp("DATA", "gallery/a.png.part"))
        assertFalse(s.discardTemp("DATA", "gallery/a.png.part"))
        assertTrue(s.discardTemp("CACHE", "gallery-sync/up-1.e2ee"))
        assertFalse(s.discardTemp("CACHE", "gallery-sync/up-1.e2ee"))

        for ((dir, path) in listOf(
            "DATA" to "gallery/a.png", // 真正的圖片
            "DATA" to "a.png.part",
            "DATA" to "gallery/../a.png.part",
            "DATA" to "gallery/sub/a.png.part",
            "CACHE" to "gallery-sync/",
            "CACHE" to "gallery-sync/..",
            "CACHE" to "gallery-sync/a/b",
            "CACHE" to "other/x",
            "SDCARD" to "gallery-sync/x",
        )) {
            expectCode(GalleryStoreErrorCode.INVALID_ARGUMENT) { s.discardTemp(dir, path) }
        }
        assertTrue(File(s.dir, "a.png").exists())
    }
}
