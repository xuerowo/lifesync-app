package com.lifesync.app.backup

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.File
import java.nio.file.FileAlreadyExistsException
import java.nio.file.Files
import java.security.MessageDigest
import java.util.TimeZone
import java.util.zip.ZipEntry
import java.util.zip.ZipInputStream

/**
 * 完整備份 zip 的兩邊互通（第 5 階段計畫 WP12）：
 * - 讀電腦版（electron/backupZip.ts）做的 `backup-zip/desktop-made.zip`，解出來的資料、每張圖（含空檔案）都要和 spec 一樣。
 * - 照同一份 `backup-zip/interop-spec.json` 用 Kotlin 做一個 zip，和專案裡的 `tests/fixtures/backup-zip/phone-made.zip`
 *   （tests/zipInterop.test.ts 讀它）比對：每個項目的名稱、順序、壓縮方式、旗標、內容都要一樣（時間欄位跟著時區，不比）。
 *   新做的一律放在 `build/backup-zip-interop/phone-made.zip`；不一樣時測試失敗，確認沒問題後把它複製到
 *   `tests/fixtures/backup-zip/phone-made.zip`（或設 UPDATE_BACKUP_ZIP_FIXTURE=1 直接覆寫）。
 * spec 和 desktop-made.zip 由 tests/zipInterop.test.ts 產生（UPDATE_BACKUP_ZIP_FIXTURE=1）。
 * 名稱有中文、空白、#、%、~。
 */
class BackupZipInteropTest {
    @get:Rule
    val tmp = TemporaryFolder()

    private class SpecImage(val name: String, val bytes: Int, val seed: Int)
    private class Spec(val createdAtMs: Long, val createdAt: String, val dataJson: String, val images: List<SpecImage>, val missing: Long)

    private fun resource(name: String): ByteArray =
        javaClass.classLoader!!.getResourceAsStream("backup-zip/$name")!!.use { it.readBytes() }

    @Suppress("UNCHECKED_CAST")
    private fun spec(): Spec {
        val root = StrictJson.parse(String(resource("interop-spec.json"), Charsets.UTF_8)) as Map<String, Any?>
        val images = (root["images"] as List<Any?>).map {
            val m = it as Map<String, Any?>
            SpecImage(m["name"] as String, (m["bytes"] as Double).toInt(), (m["seed"] as Double).toInt())
        }
        return Spec(
            (root["createdAtMs"] as Double).toLong(), root["createdAt"] as String, root["dataJson"] as String, images,
            (root["missingReferencedImages"] as Double).toLong(),
        )
    }

    /** 和 tests/zipInterop.test.ts 的 imageBytes 同一個式子 */
    private fun imageBytes(img: SpecImage): ByteArray = ByteArray(img.bytes) { i -> ((img.seed * 131 + i * 7 + (i shr 8)) and 0xff).toByte() }

    private fun sha(bytes: ByteArray): String = MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it) }

    private val jvmMove = NoReplaceMove { from, to ->
        try {
            Files.move(from.toPath(), to.toPath())
            true
        } catch (e: FileAlreadyExistsException) {
            false
        }
    }

    @Test
    fun readsDesktopMadeZip() {
        val spec = spec()
        val zip = resource("desktop-made.zip")
        val opened = BackupZip.read(ByteArrayInputStream(zip), Cancellation(), {}, zip.size.toLong())
        assertEquals(spec.dataJson, opened.dataJson)
        val manifest = opened.manifest
        assertNotNull(manifest)
        assertEquals("desktop", manifest!!.createdBy)
        assertEquals(spec.createdAt, manifest.createdAt)
        assertEquals(0, opened.ignoredEntries)
        assertEquals(0, opened.badImages)
        assertEquals(spec.images.map { it.name }.sorted(), opened.items.map { it.name }.sorted())

        val gallery = tmp.newFolder("gallery")
        val target = GalleryTarget(gallery, File(tmp.root, "restore-tmp"), { }, jvmMove, { Long.MAX_VALUE })
        val result = BackupZip.restoreGallery(ByteArrayInputStream(zip), opened.items, target, Cancellation(), {})
        assertEquals(spec.images.size, result.added)
        assertEquals(0, result.failed)
        assertEquals(emptyList<String>(), result.conflicts)
        for (img in spec.images) {
            val f = File(gallery, img.name)
            assertTrue("${img.name} 沒解出來", f.isFile)
            assertEquals(img.name, sha(imageBytes(img)), sha(f.readBytes()))
        }
        // 再解一次：內容相同，全部略過、不覆蓋
        val again = BackupZip.restoreGallery(ByteArrayInputStream(zip), opened.items, target, Cancellation(), {})
        assertEquals(0, again.added)
        assertEquals(spec.images.size, again.skippedSame)
    }

    private class Entry(val name: String, val method: Int, val crc: Long, val size: Long, val data: ByteArray)

    /** 用 java.util.zip 讀出每個項目（時間不看） */
    private fun entriesOf(zip: ByteArray): List<Entry> {
        val out = ArrayList<Entry>()
        ZipInputStream(ByteArrayInputStream(zip), Charsets.UTF_8).use { zin ->
            while (true) {
                val e: ZipEntry = zin.nextEntry ?: break
                val data = zin.readBytes()
                out.add(Entry(e.name, e.method, e.crc, e.size, data))
            }
        }
        return out
    }

    /** 每個項目的通用旗標（中央目錄；java.util.zip 不給，自己讀） */
    private fun centralFlags(zip: ByteArray): Map<String, Int> {
        fun u16(p: Int) = (zip[p].toInt() and 0xff) or ((zip[p + 1].toInt() and 0xff) shl 8)
        fun u32(p: Int) = u16(p).toLong() or (u16(p + 2).toLong() shl 16)
        val eocd = zip.size - 22
        assertEquals(0x06054b50L, u32(eocd))
        val count = u16(eocd + 10)
        var p = u32(eocd + 16).toInt()
        val out = LinkedHashMap<String, Int>()
        repeat(count) {
            assertEquals(0x02014b50L, u32(p))
            val nameLen = u16(p + 28)
            val extraLen = u16(p + 30)
            val commentLen = u16(p + 32)
            out[String(zip, p + 46, nameLen, Charsets.UTF_8)] = u16(p + 8)
            p += 46 + nameLen + extraLen + commentLen
        }
        return out
    }

    @Test
    fun phoneMadeFixtureIsWhatKotlinMakesNow() {
        val spec = spec()
        val gallery = tmp.newFolder("src-gallery")
        for (img in spec.images) File(gallery, img.name).writeBytes(imageBytes(img))
        val out = ByteArrayOutputStream()
        val r = BackupZip.export(out, spec.dataJson, gallery, spec.createdAtMs, spec.missing, Cancellation(), {}, TimeZone.getTimeZone("UTC"))
        assertEquals(spec.images.size, r.imageCount)
        assertEquals(0, r.skippedImages)
        val fresh = out.toByteArray()

        // 新做的一律留一份在 build/（不進版控），比對失敗時從這裡複製
        val buildCopy = File("build/backup-zip-interop/phone-made.zip")
        buildCopy.parentFile?.mkdirs()
        buildCopy.writeBytes(fresh)
        val fixture = File("../../tests/fixtures/backup-zip/phone-made.zip")
        if (System.getenv("UPDATE_BACKUP_ZIP_FIXTURE") == "1") {
            fixture.parentFile?.mkdirs()
            fixture.writeBytes(fresh)
        }
        assertTrue("找不到 ${fixture.absolutePath}", fixture.isFile)
        val saved = fixture.readBytes()

        val hint = "tests/fixtures/backup-zip/phone-made.zip 和現在 Kotlin 做的不一樣；確認沒問題後把 ${buildCopy.absolutePath} 複製過去"
        val a = entriesOf(saved)
        val b = entriesOf(fresh)
        assertEquals(hint, b.map { it.name }, a.map { it.name })
        for (i in a.indices) {
            assertEquals("$hint（${a[i].name} 壓縮方式）", b[i].method, a[i].method)
            assertEquals("$hint（${a[i].name} CRC）", b[i].crc, a[i].crc)
            assertEquals("$hint（${a[i].name} 大小）", b[i].size, a[i].size)
            assertArrayEquals("$hint（${a[i].name} 內容）", b[i].data, a[i].data)
        }
        assertEquals(hint, centralFlags(fresh), centralFlags(saved))

        // 格式（D15）：manifest、資料、圖片照名稱排序；JSON DEFLATE、圖片 STORED；UTF-8 旗標、沒有資料描述
        val sortedNames = spec.images.map { it.name }.sorted()
        assertEquals(listOf("manifest.json", "lifesync-data.json") + sortedNames.map { "gallery/$it" }, a.map { it.name })
        for (e in a) assertEquals(e.name, if (e.name.endsWith(".json")) ZipEntry.DEFLATED else ZipEntry.STORED, e.method)
        for ((name, flags) in centralFlags(saved)) {
            assertEquals("$name 要有 UTF-8 旗標", 0x0800, flags and 0x0800)
            assertEquals("$name 不能有資料描述", 0, flags and 0x0008)
        }
        assertEquals(spec.dataJson, String(a[1].data, Charsets.UTF_8))
        for (img in spec.images) {
            val e = a.first { it.name == "gallery/${img.name}" }
            assertArrayEquals(img.name, imageBytes(img), e.data)
        }
    }

    @Test
    fun bothSidesMakeTheSameContent() {
        // 兩邊照同一份 spec 做的 zip：資料、圖片逐位元組相同，manifest 只差 createdBy
        val desktop = entriesOf(resource("desktop-made.zip"))
        val phone = entriesOf(File("../../tests/fixtures/backup-zip/phone-made.zip").readBytes())
        assertEquals(desktop.map { it.name }, phone.map { it.name })
        for (i in 1 until desktop.size) assertArrayEquals(desktop[i].name, desktop[i].data, phone[i].data)
        val dm = String(desktop[0].data, Charsets.UTF_8)
        val pm = String(phone[0].data, Charsets.UTF_8)
        assertEquals(dm, pm.replace("\"createdBy\": \"phone\"", "\"createdBy\": \"desktop\""))
    }
}
