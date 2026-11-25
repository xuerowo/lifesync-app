package com.lifesync.app.backup

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.File
import java.nio.file.FileAlreadyExistsException
import java.nio.file.Files
import java.security.MessageDigest
import java.util.Random
import java.util.TimeZone
import java.util.zip.CRC32
import java.util.zip.ZipEntry
import java.util.zip.ZipFile
import java.util.zip.ZipOutputStream

class BackupZipTest {
    @get:Rule
    val tmp = TemporaryFolder()

    private val utc = TimeZone.getTimeZone("UTC")
    /** 2026-11-25T01:30:00.000Z */
    private val createdAt = 1795570200000L
    private val noProgress: (BackupProgress) -> Unit = {}
    private val dataJson = "{\n  \"version\": 1,\n  \"名稱\": \"測試 #1\"\n}"

    private fun sha(bytes: ByteArray) = hex(MessageDigest.getInstance("SHA-256").digest(bytes))

    private fun randomBytes(n: Int, seed: Long) = ByteArray(n).also { Random(seed).nextBytes(it) }

    private fun gallery(vararg files: Pair<String, ByteArray>): File {
        val dir = tmp.newFolder()
        for ((name, bytes) in files) File(dir, name).writeBytes(bytes)
        return dir
    }

    private fun export(galleryDir: File, data: String = dataJson, missing: Long = 0): Pair<ByteArray, BackupZip.ExportResult> {
        val out = ByteArrayOutputStream()
        val r = BackupZip.export(out, data, galleryDir, createdAt, missing, Cancellation(), noProgress, utc)
        return out.toByteArray() to r
    }

    private fun read(zip: ByteArray) = BackupZip.read(ByteArrayInputStream(zip), Cancellation(), noProgress, zip.size.toLong())

    private fun expectCode(code: String, block: () -> Unit) {
        try {
            block()
            fail("expected $code")
        } catch (e: BackupZipException) {
            assertEquals(e.message, code, e.code)
        }
    }

    /** 電腦上的「放進去但絕不取代」：Files.move 沒有 REPLACE_EXISTING 時，目的地存在就丟 FileAlreadyExistsException */
    private val jvmMove = NoReplaceMove { from, to ->
        try {
            Files.move(from.toPath(), to.toPath())
            true
        } catch (e: FileAlreadyExistsException) {
            false
        }
    }

    private fun target(galleryDir: File, temp: File = File(tmp.root, "restore-tmp")) =
        GalleryTarget(galleryDir, temp, { }, jvmMove, { Long.MAX_VALUE })

    private fun restore(zip: ByteArray, opened: BackupZip.OpenedZip, galleryDir: File, cancel: Cancellation = Cancellation(), progress: (BackupProgress) -> Unit = noProgress) =
        BackupZip.restoreGallery(ByteArrayInputStream(zip), opened.items, target(galleryDir), cancel, progress)

    // ---------------------------------------------------------------------------
    // 自己組 zip（測試壞掉、奇怪的 zip 用）
    // ---------------------------------------------------------------------------

    private class RawEntry(val name: ByteArray, val data: ByteArray, val flags: Int = 0x0800)

    /** 照 zip 格式手工組（STORED，沒有 data descriptor），名稱可以是任何位元組 */
    private fun rawZip(entries: List<RawEntry>): ByteArray {
        val out = ByteArrayOutputStream()
        val cd = ByteArrayOutputStream()
        fun u16(o: ByteArrayOutputStream, v: Int) { o.write(v and 0xff); o.write((v ushr 8) and 0xff) }
        fun u32(o: ByteArrayOutputStream, v: Long) { for (i in 0 until 4) o.write(((v ushr (8 * i)) and 0xff).toInt()) }
        for (e in entries) {
            val crc = CRC32().also { it.update(e.data) }.value
            val offset = out.size().toLong()
            u32(out, 0x04034b50); u16(out, 10); u16(out, e.flags); u16(out, 0); u16(out, 0); u16(out, 0x21)
            u32(out, crc); u32(out, e.data.size.toLong()); u32(out, e.data.size.toLong()); u16(out, e.name.size); u16(out, 0)
            out.write(e.name); out.write(e.data)
            u32(cd, 0x02014b50); u16(cd, 10); u16(cd, 10); u16(cd, e.flags); u16(cd, 0); u16(cd, 0); u16(cd, 0x21)
            u32(cd, crc); u32(cd, e.data.size.toLong()); u32(cd, e.data.size.toLong()); u16(cd, e.name.size)
            u16(cd, 0); u16(cd, 0); u16(cd, 0); u16(cd, 0); u32(cd, 0); u32(cd, offset); cd.write(e.name)
        }
        val cdOffset = out.size().toLong()
        val cdBytes = cd.toByteArray()
        out.write(cdBytes)
        u32(out, 0x06054b50); u16(out, 0); u16(out, 0); u16(out, entries.size); u16(out, entries.size)
        u32(out, cdBytes.size.toLong()); u32(out, cdOffset); u16(out, 0)
        return out.toByteArray()
    }

    private fun raw(name: String, data: ByteArray) = RawEntry(name.toByteArray(Charsets.UTF_8), data)

    private fun manifestText(
        data: ByteArray,
        images: List<Pair<String, ByteArray>>,
        version: String = "1",
        imageSha: (String, ByteArray) -> String = { _, b -> sha(b) },
    ): ByteArray {
        val m = BackupRules.Manifest(
            "2026-11-25T01:30:00.000Z", "desktop", data.size.toLong(), sha(data),
            images.map { (n, b) -> BackupRules.ManifestImage(n, b.size.toLong(), imageSha(n, b)) }, 0,
        )
        return BackupRules.manifestJson(m).replace("\"version\": 1,", "\"version\": $version,").toByteArray(Charsets.UTF_8)
    }

    // ---------------------------------------------------------------------------
    // 名稱規則（和 TypeScript 的結果逐一比對）
    // ---------------------------------------------------------------------------

    /** 名稱 → src/shared/galleryNames.ts 的 isSafeGalleryName 的結果（用 node 跑出來抄過來的） */
    private val safeNames: List<Pair<String, Boolean>> = listOf(
        "cat.jpg" to true, "我的 圖片 (1).jpg" to true, "貓咪.PNG" to true, " 前面有空白.png" to true, "後面有空白.png " to true,
        "\u3000全形空白.png" to true, "a b c.gif" to true, "#1.png" to true, "100%.png" to true, "%E4%B8%AD.png" to true,
        "~tilde~.png" to true, "a~41.png" to true, ".." to false, "." to false, "..." to true, "..png" to true, ".hidden.png" to true,
        "trailing." to true, "trailing dot.." to true, "wow...png" to true, "CON" to false, "con.png" to false, "Nul.txt.jpg" to false,
        "COM1.jpg" to false, "com¹.png" to false, "LPT9" to false, "console.png" to true, "aux_1.png" to true, "a/b.png" to false,
        "a\\b.png" to false, "C:evil.png" to false, "a:b.png" to false, "a<b>.png" to false, "a\"b.png" to false, "a|b.png" to false,
        "a?b.png" to false, "a*b.png" to false, "a\u0000b.png" to false, "a\nb.png" to false, "a\u001fb.png" to false,
        "a\u007fb.png" to false, "a\u0085b.png" to true, "a.png.download.tmp" to false, "a.e2ee" to true, "x.e2ee.png" to true,
        "😀.png" to true, "e\u0301.png" to true, "\u00e9.png" to true, "" to false, "中".repeat(66) + ".p" to true,
        "中".repeat(67) to false, "a".repeat(200) to true, "a".repeat(201) to false, "con\u2028" to true, "con.a\u0085b" to false,
        "con.a\u2028b" to true, "CoN.x" to false, "\ud800.png" to true, "\ud800".repeat(67) to false,
    )

    @Test
    fun safeGalleryNamesMatchTypeScript() {
        for ((name, expected) in safeNames) assertEquals("'$name'", expected, BackupRules.isSafeGalleryName(name))
    }

    @Test
    fun trailingDotOrSpaceIsNotRestorable() {
        assertTrue(BackupRules.isSafeGalleryName("trailing."))
        assertFalse(BackupRules.isRestorableGalleryName("trailing."))
        assertFalse(BackupRules.isRestorableGalleryName("後面有空白.png "))
        assertFalse(BackupRules.isRestorableGalleryName("x\u3000"))
        assertFalse(BackupRules.isRestorableGalleryName("x\u00a0"))
        assertTrue(BackupRules.isRestorableGalleryName(" 前面有空白.png"))
        assertTrue(BackupRules.isRestorableGalleryName("wow...png"))
    }

    @Test
    fun entryNamesAndLayoutMatchTypeScript() {
        fun kind(k: BackupRules.EntryKind) = when (k) {
            is BackupRules.EntryKind.Manifest -> "manifest"
            is BackupRules.EntryKind.Data -> "data"
            is BackupRules.EntryKind.Gallery -> "gallery"
            is BackupRules.EntryKind.Directory -> "directory"
            is BackupRules.EntryKind.Ignored -> "ignored"
        }
        // 項目名稱 → (classifyEntryName(e), classifyEntryName(e, 'x/'))，src/shared/backupZip.ts 跑出來的結果
        val cases = listOf(
            Triple("manifest.json", "manifest", "ignored"), Triple("lifesync-data.json", "data", "ignored"),
            Triple("gallery/cat.jpg", "gallery", "ignored"), Triple("gallery/", "directory", "directory"),
            Triple("gallery/a/b.png", "ignored", "ignored"), Triple("gallery/../x.png", "ignored", "ignored"),
            Triple("../x", "ignored", "ignored"), Triple("/abs", "ignored", "ignored"), Triple("C:/x", "ignored", "ignored"),
            Triple("a\\b", "ignored", "ignored"), Triple("gallery/con.png", "ignored", "ignored"),
            Triple("x/lifesync-data.json", "ignored", "data"), Triple("x/gallery/cat.jpg", "ignored", "gallery"),
            Triple("gallery//x", "ignored", "ignored"), Triple("gallery/./x", "ignored", "ignored"),
            Triple("gallery/a\u0001", "ignored", "ignored"), Triple("X/manifest.json", "ignored", "ignored"),
            Triple("x/manifest.json", "ignored", "ignored"),
        )
        for ((e, atRoot, inX) in cases) {
            assertEquals(e, atRoot, kind(BackupRules.classifyEntryName(e)))
            assertEquals(e, inX, kind(BackupRules.classifyEntryName(e, "x/")))
        }
        assertEquals(BackupRules.Layout.Failed("AMBIGUOUS"), BackupRules.detectBackupLayout(listOf("a/lifesync-data.json", "b/lifesync-data.json")))
        assertEquals(BackupRules.Layout.Failed("NO_DATA"), BackupRules.detectBackupLayout(listOf("manifest.json")))
        assertEquals(BackupRules.Layout.Failed("NOT_BACKUP"), BackupRules.detectBackupLayout(listOf("a/b/lifesync-data.json")))
        assertEquals(BackupRules.Layout.Failed("NOT_BACKUP"), BackupRules.detectBackupLayout(listOf("../lifesync-data.json")))
        assertEquals(BackupRules.Layout.Found(false, ""), BackupRules.detectBackupLayout(listOf("lifesync-data.json", "a/lifesync-data.json")))
        assertEquals(BackupRules.Layout.Found(false, "a/"), BackupRules.detectBackupLayout(listOf("a/", "a/lifesync-data.json", "a/gallery/x.png")))
        assertEquals(BackupRules.Layout.Found(true, ""), BackupRules.detectBackupLayout(listOf("manifest.json", "lifesync-data.json")))
    }

    @Test
    fun manifestRulesMatchTypeScript() {
        val data = "x".toByteArray()
        val good = String(manifestText(data, listOf("cat.jpg" to ByteArray(3))), Charsets.UTF_8)
        val ok = BackupRules.parseManifest(good) as BackupRules.ManifestResult.Ok
        assertEquals("desktop", ok.manifest.createdBy)
        assertEquals(1, ok.manifest.gallery.size)
        fun code(text: String) = (BackupRules.parseManifest(text) as? BackupRules.ManifestResult.Failed)?.code
        assertEquals("NOT_JSON", code("{"))
        assertEquals("NOT_JSON", code("{'format': 1}"))
        assertEquals("NOT_JSON", code("\uFEFF$good"))
        assertEquals("NOT_BACKUP", code("[]"))
        assertEquals("NOT_BACKUP", code(good.replace("lifesync-full-backup", "other")))
        assertEquals("TOO_NEW", code(good.replace("\"version\": 1", "\"version\": 2")))
        assertEquals("TOO_NEW", code(good.replace("\"version\": 1", "\"version\": 2, \"data\": null")))
        assertNull(code(good.replace("\"version\": 1", "\"version\": 1.0")))
        assertEquals("BAD_MANIFEST", code(good.replace("\"version\": 1", "\"version\": 1.5")))
        assertEquals("BAD_MANIFEST", code(good.replace("\"version\": 1", "\"version\": \"1\"")))
        assertEquals("BAD_MANIFEST", code(good.replace("\"createdBy\": \"desktop\"", "\"createdBy\": \"tablet\"")))
        assertEquals("BAD_MANIFEST", code(good.replace("2026-11-25T01:30:00.000Z", "not a date")))
        assertEquals("BAD_MANIFEST", code(good.replace("\"cat.jpg\"", "\"../cat.jpg\"")))
        assertEquals("BAD_MANIFEST", code(good.replace("\"missingReferencedImages\": 0", "\"missingReferencedImages\": -1")))
        // 重複的鍵：後面的蓋過前面的（和 JSON.parse 一樣）
        assertNull(code(good.replace("\"format\": \"lifesync-full-backup\",", "\"format\": \"x\", \"format\": \"lifesync-full-backup\",")))
        // 多的欄位不管
        assertNull(code(good.replace("\"missingReferencedImages\": 0", "\"missingReferencedImages\": 0, \"later\": [1, {\"a\": null}]")))
        assertEquals("\"a\\\"\\\\\\n\\u0001\\ud800😀\"", StrictJson.quote("a\"\\\n\u0001\ud800😀"))
    }

    // ---------------------------------------------------------------------------
    // 匯出
    // ---------------------------------------------------------------------------

    @Test
    fun exportWritesTheD15Layout() {
        val cat = randomBytes(5000, 1)
        val dog = randomBytes(70_000, 2)
        val dir = gallery("貓 #1.jpg" to cat, "a-dog.png" to dog, "skip.lsw-1.tmp" to ByteArray(3), "中".repeat(67) to ByteArray(2))
        val (zip, result) = export(dir, missing = 3)
        assertEquals(2, result.imageCount)
        assertEquals(1, result.skippedImages)
        assertEquals(zip.size.toLong(), result.zipBytes)

        // 一般的 zip 讀法（看中央目錄）讀得懂，順序和壓縮方式照 D15
        val file = File(tmp.root, "out.zip").also { it.writeBytes(zip) }
        ZipFile(file, Charsets.UTF_8).use { zf ->
            val entries = zf.entries().toList()
            assertEquals(listOf("manifest.json", "lifesync-data.json", "gallery/a-dog.png", "gallery/貓 #1.jpg"), entries.map { it.name })
            assertEquals(ZipEntry.DEFLATED, entries[0].method)
            assertEquals(ZipEntry.DEFLATED, entries[1].method)
            assertEquals(ZipEntry.STORED, entries[2].method)
            assertEquals(ZipEntry.STORED, entries[3].method)
            assertEquals(dataJson, String(zf.getInputStream(entries[1]).readBytes(), Charsets.UTF_8))
            assertArrayEquals(dog, zf.getInputStream(entries[2]).readBytes())
            assertArrayEquals(cat, zf.getInputStream(entries[3]).readBytes())
            val manifest = (BackupRules.parseManifest(String(zf.getInputStream(entries[0]).readBytes(), Charsets.UTF_8)) as BackupRules.ManifestResult.Ok).manifest
            assertEquals("phone", manifest.createdBy)
            assertEquals("2026-11-25T01:30:00.000Z", manifest.createdAt)
            assertEquals(3L, manifest.missingReferencedImages)
            assertEquals(sha(dataJson.toByteArray()), manifest.dataSha256)
            assertEquals(listOf("a-dog.png", "貓 #1.jpg"), manifest.gallery.map { it.name })
            assertEquals(sha(cat), manifest.gallery[1].sha256)
        }

        // 本地檔頭：旗標只有第 11 位元（沒有 data descriptor）、版本 20／10、時間是 2026-11-25 01:30:00
        var p = 0
        var seen = 0
        fun u16(i: Int) = (zip[i].toInt() and 0xff) or ((zip[i + 1].toInt() and 0xff) shl 8)
        fun u32(i: Int) = u16(i).toLong() or (u16(i + 2).toLong() shl 16)
        while (u32(p) == 0x04034b50L) {
            val method = u16(p + 8)
            assertEquals(if (method == 8) 20 else 10, u16(p + 4))
            assertEquals(0x0800, u16(p + 6))
            assertEquals((1 shl 11) or (30 shl 5), u16(p + 10))
            assertEquals(((2026 - 1980) shl 9) or (11 shl 5) or 25, u16(p + 12))
            assertEquals(0, u16(p + 28))
            p += 30 + u16(p + 26) + u32(p + 18).toInt()
            seen++
        }
        assertEquals(4, seen)
        assertEquals(0x02014b50L, u32(p))
    }

    @Test
    fun exportRefusesDataOver64Mb() {
        val big = "x".repeat((BackupRules.MAX_DATA_BYTES + 1).toInt())
        expectCode(BackupErrorCode.TOO_LARGE) { export(gallery(), big) }
    }

    @Test
    fun exportCanBeCancelled() {
        val dir = gallery("a.png" to randomBytes(200_000, 3), "b.png" to randomBytes(200_000, 4))
        val cancel = Cancellation()
        try {
            BackupZip.export(ByteArrayOutputStream(), dataJson, dir, createdAt, 0, cancel, { p -> if (p.bytesDone > 0) cancel.cancel() }, utc)
            fail("expected CANCELLED")
        } catch (e: BackupZipException) {
            assertEquals(BackupErrorCode.CANCELLED, e.code)
        }
    }

    @Test
    fun exportCancelledWhileHashingAnImageStaysCancelled() {
        // 第一遍（算 CRC、SHA-256）讀圖片讀到一半取消：要回 CANCELLED，不是 FILE_ERROR「讀不到圖片」
        // （模擬器上真的按取消時遇到過）
        val dir = gallery("a.png" to randomBytes(200_000, 3))
        val cancel = Cancellation()
        try {
            BackupZip.export(ByteArrayOutputStream(), dataJson, dir, createdAt, 0, cancel, { p -> if (p.bytesDone == 0L) cancel.cancel() }, utc)
            fail("expected CANCELLED")
        } catch (e: BackupZipException) {
            assertEquals(e.message, BackupErrorCode.CANCELLED, e.code)
        }
    }

    // ---------------------------------------------------------------------------
    // 讀取、解圖庫
    // ---------------------------------------------------------------------------

    @Test
    fun roundTrip() {
        val images = mapOf("貓 #1.jpg" to randomBytes(5000, 5), "~a%.png" to randomBytes(1, 6), "empty.gif" to ByteArray(0))
        val (zip, _) = export(gallery(*images.toList().toTypedArray()))
        val progress = mutableListOf<BackupProgress>()
        val opened = BackupZip.read(ByteArrayInputStream(zip), Cancellation(), { progress.add(it) }, zip.size.toLong())
        assertEquals(dataJson, opened.dataJson)
        assertNotNull(opened.manifest)
        assertEquals(3, opened.imageCount)
        assertEquals(5001L, opened.totalBytes)
        assertEquals(0, opened.ignoredEntries)
        assertEquals(0, opened.badImages)
        assertTrue(progress.all { it.phase == "read" })
        assertEquals(zip.size.toLong(), progress.last().bytesDone)

        val restored = tmp.newFolder("restored-gallery")
        val result = restore(zip, opened, restored)
        assertEquals(3, result.added)
        assertEquals(0, result.failed)
        for ((name, bytes) in images) assertArrayEquals(name, bytes, File(restored, name).readBytes())
        assertEquals(0, File(tmp.root, "restore-tmp").listFiles()!!.size)

        // 再還原一次：全部一樣 → 全部略過
        val again = restore(zip, opened, restored)
        assertEquals(0, again.added)
        assertEquals(3, again.skippedSame)
    }

    @Test
    fun restoreNeverOverwrites() {
        val mine = randomBytes(100, 7)
        val theirs = randomBytes(100, 8)
        val same = randomBytes(50, 9)
        val (zip, _) = export(gallery("conflict.png" to theirs, "same.png" to same, "new.png" to ByteArray(10)))
        val local = gallery("conflict.png" to mine, "same.png" to same)
        val result = restore(zip, read(zip), local)
        assertEquals(1, result.added)
        assertEquals(1, result.skippedSame)
        assertEquals(listOf("conflict.png"), result.conflicts)
        assertArrayEquals(mine, File(local, "conflict.png").readBytes())
    }

    @Test
    fun restoreCountsAFileThatAppearsMeanwhileAsSameOrConflict() {
        val img = randomBytes(100, 10)
        val (zip, _) = export(gallery("x.png" to img))
        val opened = read(zip)
        val local = tmp.newFolder()
        // 在解壓的時候（放進圖庫之前）有人放了同名、不同內容的檔案
        val sneaky = NoReplaceMove { from, to ->
            to.writeBytes(ByteArray(5))
            jvmMove.move(from, to)
        }
        val result = BackupZip.restoreGallery(ByteArrayInputStream(zip), opened.items, GalleryTarget(local, File(tmp.root, "t2"), { }, sneaky, { Long.MAX_VALUE }), Cancellation(), noProgress)
        assertEquals(listOf("x.png"), result.conflicts)
        assertArrayEquals(ByteArray(5), File(local, "x.png").readBytes())
    }

    @Test
    fun imageShaMismatchIsDiscarded() {
        val data = dataJson.toByteArray()
        val good = randomBytes(30, 11)
        val bad = randomBytes(30, 12)
        val manifest = manifestText(data, listOf("good.png" to good, "bad.png" to bad), imageSha = { n, b -> if (n == "bad.png") sha(good) else sha(b) })
        val zip = rawZip(listOf(raw("manifest.json", manifest), raw("lifesync-data.json", data), raw("gallery/good.png", good), raw("gallery/bad.png", bad)))
        val opened = read(zip)
        assertEquals(2, opened.imageCount)
        val local = tmp.newFolder()
        val result = restore(zip, opened, local)
        assertEquals(1, result.added)
        assertEquals(1, result.failed)
        assertFalse(File(local, "bad.png").exists())
    }

    @Test
    fun unlistedMissingAndOddEntriesAreCounted() {
        val data = dataJson.toByteArray()
        val img = randomBytes(10, 13)
        val manifest = manifestText(data, listOf("a.png" to img, "missing.png" to img, "wrong-size.png" to img, "trailing." to img))
        val zip = rawZip(
            listOf(
                raw("manifest.json", manifest), raw("lifesync-data.json", data), raw("gallery/a.png", img),
                raw("gallery/wrong-size.png", ByteArray(3)), raw("gallery/trailing.", img), raw("gallery/unlisted.png", img),
                raw("gallery/sub/x.png", img), raw("gallery/con.png", img), raw("notes.txt", img), raw("gallery/", ByteArray(0)),
            ),
        )
        val opened = read(zip)
        assertEquals(listOf("a.png"), opened.items.map { it.name })
        // 略過：trailing.（C3）、unlisted、sub/x.png、con.png、notes.txt
        assertEquals(5, opened.ignoredEntries)
        // 壞的：wrong-size、missing（解圖庫時算進 failed）
        assertEquals(2, opened.badImages)
        val result = BackupZip.restoreGallery(ByteArrayInputStream(zip), opened.items, target(tmp.newFolder()), Cancellation(), noProgress, opened.badImages)
        assertEquals(1, result.added)
        assertEquals(2, result.failed)
    }

    @Test
    fun aFailedImageDoesNotStopTheRest() {
        val (zip, _) = export(gallery("a.png" to randomBytes(10, 22), "b.png" to randomBytes(10, 23)))
        val opened = read(zip)
        val local = tmp.newFolder()
        val flaky = NoReplaceMove { from, to -> if (to.name == "a.png") throw java.io.IOException("EIO") else jvmMove.move(from, to) }
        val result = BackupZip.restoreGallery(ByteArrayInputStream(zip), opened.items, GalleryTarget(local, File(tmp.root, "t4"), { }, flaky, { Long.MAX_VALUE }), Cancellation(), noProgress)
        assertEquals(1, result.failed)
        assertEquals(1, result.added)
        assertEquals(listOf("b.png"), local.list()!!.toList())
        // 空間不夠就整個停下來
        val full = NoReplaceMove { _, _ -> throw java.io.IOException("write failed: ENOSPC (No space left on device)") }
        val t = GalleryTarget(tmp.newFolder(), File(tmp.root, "t5"), { }, full, { Long.MAX_VALUE })
        expectCode(BackupErrorCode.NO_SPACE) { BackupZip.restoreGallery(ByteArrayInputStream(zip), opened.items, t, Cancellation(), noProgress) }
    }

    @Test
    fun zipWriterStopsBeforeTheZip64EntryCount() {
        val w = ZipWriter(ByteArrayOutputStream())
        val dos = DosTime.of(createdAt, utc)
        repeat(65534) { w.begin("e$it", ZipWriter.METHOD_STORED, 0, 0, 0, dos) }
        expectCode(BackupErrorCode.TOO_LARGE) { w.begin("one-more", ZipWriter.METHOD_STORED, 0, 0, 0, dos) }
        w.finish()
    }

    @Test
    fun duplicateEntryNamesRefuseTheZip() {
        val data = dataJson.toByteArray()
        val img = randomBytes(10, 21)
        expectCode(BackupErrorCode.CORRUPT) {
            read(rawZip(listOf(raw("lifesync-data.json", data), raw("gallery/a.png", img), raw("gallery/a.png", ByteArray(3)))))
        }
        expectCode(BackupErrorCode.CORRUPT) { read(rawZip(listOf(raw("lifesync-data.json", data), raw("lifesync-data.json", data)))) }
    }

    @Test
    fun badUtf8DataOrManifestIsRefused() {
        val bad = byteArrayOf(0x7b, 0xC3.toByte(), 0x28, 0x7d)
        expectCode(BackupErrorCode.NOT_BACKUP) { read(rawZip(listOf(raw("lifesync-data.json", bad)))) }
        val data = dataJson.toByteArray()
        expectCode(BackupErrorCode.CORRUPT) { read(rawZip(listOf(raw("manifest.json", bad), raw("lifesync-data.json", data)))) }
        // 開頭的 BOM 去掉（和電腦版的 TextDecoder 一樣）
        val withBom = byteArrayOf(0xEF.toByte(), 0xBB.toByte(), 0xBF.toByte()) + data
        assertEquals(dataJson, read(rawZip(listOf(raw("lifesync-data.json", withBom)))).dataJson)
    }

    @Test
    fun traversalNamesRefuseTheZip() {
        val data = dataJson.toByteArray()
        for (evil in listOf("../evil.png", "gallery/../../evil.png", "/etc/evil.png")) {
            val zip = rawZip(listOf(raw("lifesync-data.json", data), raw(evil, ByteArray(3))))
            expectCode(BackupErrorCode.CORRUPT) { read(zip) }
        }
        // 反斜線先換成 '/' 再檢查：Windows PowerShell 5.1 壓的 zip 用反斜線，穿越的寫法一樣整個拒絕
        for (evil in listOf("..\\evil.png", "gallery\\..\\evil.png", "\\evil.png")) {
            val zip = rawZip(listOf(raw("lifesync-data.json", data), raw(evil, ByteArray(3))))
            expectCode(BackupErrorCode.CORRUPT) { read(zip) }
        }
        assertFalse(File(tmp.root.parentFile, "evil.png").exists())
        // 磁碟機、空的段、子資料夾：不是穿越，但不是安全的名字，略過
        for (odd in listOf("C:\\evil.png", "gallery\\\\evil.png", "gallery\\sub\\evil.png")) {
            val zip = rawZip(listOf(raw("lifesync-data.json", data), raw(odd, ByteArray(3))))
            assertEquals(1, read(zip).ignoredEntries)
        }
        // 反斜線和 '/' 寫同一個名稱：算兩個同名項目
        expectCode(BackupErrorCode.CORRUPT) {
            read(rawZip(listOf(raw("lifesync-data.json", data), raw("gallery/a.png", ByteArray(3)), raw("gallery\\a.png", ByteArray(3)))))
        }
    }

    @Test
    fun powerShell51BackslashZipRestores() {
        // Windows PowerShell 5.1 的 Compress-Archive：外面一層資料夾、項目名稱用反斜線、資料夾項目以反斜線結尾
        val img = randomBytes(3000, 31)
        val folder = "LifeSync_Backup_20261125_093000"
        val zip = rawZip(listOf(
            raw("$folder\\", ByteArray(0)),
            raw("$folder\\gallery\\", ByteArray(0)),
            raw("$folder\\gallery\\貓 #1.jpg", img),
            raw("$folder\\lifesync-data.json", dataJson.toByteArray()),
        ))
        val opened = read(zip)
        assertNull(opened.manifest)
        assertEquals("$folder/", opened.root)
        assertEquals(dataJson, opened.dataJson)
        assertEquals(1, opened.imageCount)
        assertEquals(0, opened.ignoredEntries)
        val local = gallery()
        assertEquals(1, restore(zip, opened, local).added)
        assertArrayEquals(img, File(local, "貓 #1.jpg").readBytes())
    }

    @Test
    fun truncatedZipsAreRefused() {
        val (zip, _) = export(gallery("a.png" to randomBytes(3000, 14), "b.png" to randomBytes(3000, 15)))
        val eocd = zip.size - 22
        val cdOffset = ((zip[eocd + 16].toLong() and 0xff) or ((zip[eocd + 17].toLong() and 0xff) shl 8) or
            ((zip[eocd + 18].toLong() and 0xff) shl 16) or ((zip[eocd + 19].toLong() and 0xff) shl 24)).toInt()
        // 斷在中間、剛好斷在最後一個項目之後（中央目錄整個不見）、斷在中央目錄裡、少了結尾最後一個位元組
        for (cut in listOf(zip.size / 2, cdOffset, cdOffset + 10, zip.size - 1, 100)) {
            expectCode(BackupErrorCode.CORRUPT) { read(zip.copyOf(cut)) }
        }
        // 不是 zip（空檔、一張圖片）
        expectCode(BackupErrorCode.NOT_BACKUP) { read(ByteArray(0)) }
        expectCode(BackupErrorCode.NOT_BACKUP) { read(byteArrayOf(0xFF.toByte(), 0xD8.toByte()) + randomBytes(5000, 20)) }
    }

    @Test
    fun editedDataIsRefused() {
        val data = dataJson.toByteArray()
        val manifest = manifestText(data, emptyList())
        val edited = dataJson.replace("測試", "改過").toByteArray()
        expectCode(BackupErrorCode.CORRUPT) { read(rawZip(listOf(raw("manifest.json", manifest), raw("lifesync-data.json", edited)))) }
        // 改了一個位元組但沒改 CRC：ZipInputStream 自己發現
        val (zip, _) = export(gallery("a.png" to ByteArray(2000) { 7 }))
        val flipped = zip.copyOf()
        flipped[zip.size - 22 - 200] = (flipped[zip.size - 22 - 200].toInt() xor 1).toByte()
        expectCode(BackupErrorCode.CORRUPT) { read(flipped) }
    }

    @Test
    fun newerVersionIsRefused() {
        val data = dataJson.toByteArray()
        val zip = rawZip(listOf(raw("manifest.json", manifestText(data, emptyList(), version = "2")), raw("lifesync-data.json", data)))
        expectCode(BackupErrorCode.TOO_NEW) { read(zip) }
        val notOurs = rawZip(listOf(raw("manifest.json", "{\"format\":\"zip\"}".toByteArray()), raw("lifesync-data.json", data)))
        expectCode(BackupErrorCode.NOT_BACKUP) { read(notOurs) }
        val noData = rawZip(listOf(raw("manifest.json", manifestText(data, emptyList()))))
        expectCode(BackupErrorCode.CORRUPT) { read(noData) }
    }

    @Test
    fun windowsZippedFolderBackupRestores() {
        // 像 Windows「傳送到壓縮資料夾」：資料往下一層、DEFLATE、有 data descriptor、有資料夾項目、沒有 manifest
        val img = randomBytes(4000, 16)
        val out = ByteArrayOutputStream()
        ZipOutputStream(out, Charsets.UTF_8).use { z ->
            for ((name, bytes) in listOf(
                "LifeSync_Backup_20261125_093000/" to null,
                "LifeSync_Backup_20261125_093000/lifesync-data.json" to dataJson.toByteArray(),
                "LifeSync_Backup_20261125_093000/gallery/" to null,
                "LifeSync_Backup_20261125_093000/gallery/貓.jpg" to img,
                "LifeSync_Backup_20261125_093000/gallery/Thumbs.db/" to null,
                "other.txt" to "hi".toByteArray(),
            )) {
                z.putNextEntry(ZipEntry(name))
                if (bytes != null) z.write(bytes)
                z.closeEntry()
            }
        }
        val zip = out.toByteArray()
        val opened = read(zip)
        assertNull(opened.manifest)
        assertEquals("LifeSync_Backup_20261125_093000/", opened.root)
        assertEquals(dataJson, opened.dataJson)
        assertEquals(1, opened.imageCount)
        assertEquals(1, opened.ignoredEntries)
        val local = gallery()
        val result = restore(zip, opened, local)
        assertEquals(1, result.added)
        assertArrayEquals(img, File(local, "貓.jpg").readBytes())

        // 沒有 manifest 時，同名的本機檔案也要比內容
        val again = restore(zip, opened, local)
        assertEquals(1, again.skippedSame)

        // 兩個資料夾都有資料：分不出來
        val two = rawZip(listOf(raw("a/lifesync-data.json", dataJson.toByteArray()), raw("b/lifesync-data.json", dataJson.toByteArray())))
        expectCode(BackupErrorCode.NOT_BACKUP) { read(two) }
    }

    @Test
    fun nonUtf8NamesFailClearly() {
        val data = dataJson.toByteArray()
        // Big5 的「貓」（沒有旗標第 11 位元，舊的壓縮工具會這樣寫）
        val big5 = RawEntry(byteArrayOf(0xBF.toByte(), 0xDF.toByte(), '.'.code.toByte(), 'j'.code.toByte()), ByteArray(3), flags = 0)
        expectCode(BackupErrorCode.NOT_UTF8) { read(rawZip(listOf(raw("lifesync-data.json", data), big5))) }
    }

    @Test
    fun zipBombIsRefused() {
        // 300 MB 的 0 壓起來只有幾百 KB
        val out = ByteArrayOutputStream()
        ZipOutputStream(out).use { z ->
            z.putNextEntry(ZipEntry("lifesync-data.json"))
            z.write(dataJson.toByteArray())
            z.closeEntry()
            z.putNextEntry(ZipEntry("gallery/bomb.png"))
            val zeros = ByteArray(1024 * 1024)
            repeat(300) { z.write(zeros) }
            z.closeEntry()
        }
        expectCode(BackupErrorCode.TOO_LARGE) { read(out.toByteArray()) }
    }

    @Test
    fun restoreCanBeCancelledAndLeavesNoTemps() {
        val (zip, _) = export(gallery("a.png" to randomBytes(300_000, 17), "b.png" to randomBytes(300_000, 18)))
        val opened = read(zip)
        val local = tmp.newFolder()
        val cancel = Cancellation()
        try {
            restore(zip, opened, local, cancel) { p -> if (p.done == 1) cancel.cancel() }
            fail("expected CANCELLED")
        } catch (e: BackupZipException) {
            assertEquals(BackupErrorCode.CANCELLED, e.code)
        }
        assertEquals(listOf("a.png"), local.list()!!.toList())
        assertEquals(0, File(tmp.root, "restore-tmp").listFiles()!!.size)

        // 讀取也能取消
        val cancelRead = Cancellation().also { it.cancel() }
        try {
            BackupZip.read(ByteArrayInputStream(zip), cancelRead, noProgress)
            fail("expected CANCELLED")
        } catch (e: BackupZipException) {
            assertEquals(BackupErrorCode.CANCELLED, e.code)
        }
    }

    @Test
    fun restoreChecksFreeSpace() {
        val (zip, _) = export(gallery("a.png" to ByteArray(10)))
        val opened = read(zip)
        val t = GalleryTarget(tmp.newFolder(), File(tmp.root, "t3"), { }, jvmMove, { 1000L })
        expectCode(BackupErrorCode.NO_SPACE) { BackupZip.restoreGallery(ByteArrayInputStream(zip), opened.items, t, Cancellation(), noProgress) }
    }

    @Test
    fun tailTapKeepsTheLastBytes() {
        val data = randomBytes(300_000, 19)
        val tap = TapInputStream(ByteArrayInputStream(data), Long.MAX_VALUE, Cancellation())
        val buf = ByteArray(777)
        while (tap.read(buf, 0, buf.size) >= 0) {
        }
        assertArrayEquals(data.copyOfRange(data.size - TapInputStream.TAIL, data.size), tap.tail())
        assertEquals(data.size.toLong(), tap.count)
    }
}
