package com.lifesync.app.files

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Assume.assumeTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.io.IOException
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import java.util.Base64
import java.util.Random

class DurableFilesTest {
    @get:Rule
    val tmp = TemporaryFolder()

    private val isWindows = System.getProperty("os.name").lowercase().contains("windows")

    /**
     * 把暫存檔換成正式檔：Android（和 Linux）的 renameTo 本來就會取代；
     * Windows 的 renameTo 不能取代已經存在的檔案，測試在 Windows 上改用 ATOMIC_MOVE（MoveFileEx 取代）。
     */
    private val replace: (File, File) -> Boolean = { from, to ->
        if (isWindows) {
            try {
                Files.move(from.toPath(), to.toPath(), StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING)
                true
            } catch (e: IOException) {
                false
            }
        } else {
            from.renameTo(to)
        }
    }

    private val synced = mutableListOf<File>()

    private fun files(
        base: File = tmp.root,
        reserved: Set<String> = emptySet(),
        beforeRename: (File, File) -> Unit = { _, _ -> },
    ) = DurableFiles(base, { synced.add(it.absoluteFile) }, reserved, replace, beforeRename)

    private fun expectCode(code: String, block: () -> Unit) {
        try {
            block()
            fail("expected $code")
        } catch (e: DurableFilesException) {
            assertEquals(e.message, code, e.code)
        }
    }

    private fun tempFilesIn(dir: File) = dir.walkTopDown().filter { it.isFile && DurableFiles.TEMP_FILE.matches(it.name) }.toList()

    private class SimulatedCrash : RuntimeException("simulated crash")

    // ---------------------------------------------------------------------------

    @Test
    fun `writes, replaces and reads text without leaving temporary files`() {
        val f = files()
        f.writeText("lifesync-data.json", "first")
        assertEquals("first", f.readText("lifesync-data.json"))
        f.writeText("lifesync-data.json", "second, longer than the first")
        assertEquals("second, longer than the first", f.readText("lifesync-data.json"))
        f.writeText("lifesync-data.json", "")
        assertEquals("", f.readText("lifesync-data.json"))
        assertEquals(emptyList<File>(), tempFilesIn(tmp.root))
    }

    @Test
    fun `creates folders on write and syncs each new folder's parent and the file's folder`() {
        val f = files()
        f.writeText("a/b/c.json", "x")
        assertEquals("x", File(tmp.root, "a/b/c.json").readText())
        val root = tmp.root.absoluteFile
        val a = File(root, "a")
        val b = File(a, "b")
        // a 建好 → 同步 root；b 建好 → 同步 a；檔案改名完 → 同步 b
        assertEquals(listOf(root, a, b), synced)
        synced.clear()
        f.writeText("a/b/c.json", "y")
        assertEquals(listOf(b), synced)
    }

    @Test
    fun `a failing folder sync does not fail the write`() {
        val f = DurableFiles(tmp.root, { throw IOException("fsync not supported") }, emptySet(), replace)
        f.writeText("x.json", "ok")
        assertEquals("ok", f.readText("x.json"))
    }

    @Test
    fun `a crash before the rename keeps the old file and leaves only a hidden temporary file`() {
        // 在「暫存檔已寫好、還沒改名」的那一刻把整個資料夾拍下來，當成當機後重開機看到的狀態
        val crashState = tmp.newFolder("crash-state")
        File(crashState, "backups").mkdirs()
        File(crashState, "backups/lifesync-data.json").writeText("old")
        // 第 0 階段的暫存檔（不是這個外掛的格式）：要留著、看得到，給舊的復原流程用
        File(crashState, "backups/lifesync-data.json.tmp").writeText("stage 0")
        val live = tmp.newFolder("live")
        File(live, "backups").mkdirs()
        File(live, "backups/lifesync-data.json").writeText("old")
        val f = files(base = live, beforeRename = { temp, _ ->
            temp.copyTo(File(crashState, "backups/${temp.name}"))
            throw SimulatedCrash()
        })
        try {
            f.writeText("backups/lifesync-data.json", "new")
            fail("expected the simulated crash")
        } catch (_: SimulatedCrash) {
        }
        // 沒當機的那一份：原檔不變、暫存檔已清掉
        assertEquals("old", File(live, "backups/lifesync-data.json").readText())
        assertEquals(emptyList<File>(), tempFilesIn(live))

        // 當機後的那一份：讀到完整的舊檔，暫存檔是完整的新內容但列表看不到
        val after = files(base = crashState)
        assertEquals("old", after.readText("backups/lifesync-data.json"))
        val leftovers = tempFilesIn(crashState)
        assertEquals(1, leftovers.size)
        assertEquals("new", leftovers[0].readText())
        assertEquals(listOf("lifesync-data.json", "lifesync-data.json.tmp"), after.list("backups").map { it.name })
        // 下次載入時清掉（第 0 階段的 .tmp 不動）
        assertEquals(1, after.deleteStaleTempFiles())
        assertEquals(emptyList<File>(), tempFilesIn(crashState))
        assertEquals("stage 0", File(crashState, "backups/lifesync-data.json.tmp").readText())
        assertEquals("old", after.readText("backups/lifesync-data.json"))
    }

    @Test
    fun `stale temporary files are swept up to the deepest allowed folder, but not in reserved folders`() {
        val root = tmp.root
        val stale = listOf("x.json.lsw-1.tmp", "a/y.json.lsw-22.tmp", "a/b/z.json.lsw-333.tmp")
        stale.forEach { File(root, it).apply { parentFile.mkdirs() }.writeText("half") }
        val keep = listOf("secure/cloud.json.lsw-4.tmp", "a/b/c/too-deep.lsw-5.tmp", "a/real.json", "x.lsw-1.tmpx")
        keep.forEach { File(root, it).apply { parentFile.mkdirs() }.writeText("keep") }
        assertEquals(3, files(reserved = setOf("secure")).deleteStaleTempFiles())
        stale.forEach { assertFalse(it, File(root, it).exists()) }
        keep.forEach { assertTrue(it, File(root, it).exists()) }
    }

    @Test
    fun `copy is atomic and replaces the target`() {
        val f = files()
        f.writeText("lifesync-data.json", "current")
        f.copy("lifesync-data.json", "backups/daily.json")
        assertEquals("current", f.readText("backups/daily.json"))
        f.writeText("lifesync-data.json", "newer")
        f.copy("lifesync-data.json", "backups/daily.json")
        assertEquals("newer", f.readText("backups/daily.json"))

        // 複製到一半當機：目的地還是完整的舊檔，來源不變
        val crashing = files(beforeRename = { temp, _ ->
            assertEquals("newest", temp.readText())
            throw SimulatedCrash()
        })
        f.writeText("lifesync-data.json", "newest")
        try {
            crashing.copy("lifesync-data.json", "backups/daily.json")
            fail("expected the simulated crash")
        } catch (_: SimulatedCrash) {
        }
        assertEquals("newer", f.readText("backups/daily.json"))
        assertEquals("newest", f.readText("lifesync-data.json"))
        assertEquals(emptyList<File>(), tempFilesIn(tmp.root))
    }

    @Test
    fun `copy of a missing file is NOT_FOUND and creates nothing`() {
        val f = files()
        expectCode(FilesErrorCode.NOT_FOUND) { f.copy("missing.json", "backups/x.json") }
        assertFalse(File(tmp.root, "backups/x.json").exists())
    }

    @Test
    fun `rename never overwrites`() {
        val f = files()
        f.writeText("a.json", "A")
        f.writeText("b.json", "B")
        expectCode(FilesErrorCode.ALREADY_EXISTS) { f.rename("a.json", "b.json") }
        assertEquals("A", f.readText("a.json"))
        assertEquals("B", f.readText("b.json"))
        expectCode(FilesErrorCode.NOT_FOUND) { f.rename("missing.json", "c.json") }

        synced.clear()
        f.rename("a.json", "corrupt/lifesync-data.corrupt-1.json")
        assertFalse(File(tmp.root, "a.json").exists())
        assertEquals("A", f.readText("corrupt/lifesync-data.corrupt-1.json"))
        val root = tmp.root.absoluteFile
        // 新資料夾建好 → 同步 root；改名完 → 同步目的地資料夾與來源資料夾
        assertEquals(listOf(root, File(root, "corrupt"), root), synced)
    }

    @Test
    fun `delete reports whether the file existed`() {
        val f = files()
        f.writeText("x.json", "x")
        assertTrue(f.delete("x.json"))
        assertFalse(File(tmp.root, "x.json").exists())
        assertFalse(f.delete("x.json"))
        assertFalse(f.delete("no-folder/x.json"))
    }

    @Test
    fun `list shows regular files only and a missing folder is empty`() {
        val f = files()
        assertEquals(emptyList<DurableFiles.Entry>(), f.list("backups"))
        f.writeText("backups/b.json", "bb")
        f.writeText("backups/a.json", "a")
        f.writeText("backups/sub/c.json", "c")
        File(tmp.root, "backups/half.json.lsw-9.tmp").writeText("half")
        val entries = f.list("backups")
        assertEquals(listOf("a.json", "b.json"), entries.map { it.name })
        assertEquals(listOf(1L, 2L), entries.map { it.size })
        entries.forEach { assertTrue(it.modifiedMs > 0) }
        assertEquals(listOf("c.json"), f.list("backups/sub").map { it.name })
        // 根資料夾本身
        f.writeText("lifesync-data.json", "{}")
        assertEquals(listOf("lifesync-data.json"), f.list("").map { it.name })
        // 是檔案不是資料夾
        expectCode(FilesErrorCode.IO_ERROR) { f.list("lifesync-data.json") }
    }

    @Test
    fun `folders where a file is expected are IO_ERROR`() {
        val f = files()
        f.writeText("folder/x.json", "x")
        expectCode(FilesErrorCode.IO_ERROR) { f.readText("folder") }
        expectCode(FilesErrorCode.IO_ERROR) { f.writeText("folder", "x") }
        expectCode(FilesErrorCode.IO_ERROR) { f.delete("folder") }
        expectCode(FilesErrorCode.IO_ERROR) { f.copy("folder", "y.json") }
        // 該是資料夾的地方是檔案
        f.writeText("file.json", "x")
        expectCode(FilesErrorCode.IO_ERROR) { f.writeText("file.json/x.json", "x") }
        expectCode(FilesErrorCode.NOT_FOUND) { f.readText("missing.json") }
    }

    @Test
    fun `odd names and path traversal are rejected`() {
        val f = files(reserved = setOf("secure"))
        val bad = listOf(
            "", "/", "/abs.json", "a//b.json", "a/", "./a.json", "../a.json", "a/../b.json", "..", ".",
            ".hidden", "-dash.json", "_under.json", "a b.json", "a\\b.json", "C:x.json", "a:b", "資料.json", "a\u0000.json",
            "a/b/c/d.json", "x".repeat(129), "x.json.lsw-12.tmp", "dir/y.lsw-0.tmp", "secure/cloud.json", "secure",
        )
        bad.forEach { path ->
            listOf<() -> Unit>(
                { f.readText(path) },
                { f.writeText(path, "x") },
                { f.delete(path) },
                { f.copy(path, "ok.json") },
                { f.rename("ok.json", path) },
            ).forEach { op -> expectCode(FilesErrorCode.INVALID_PATH, op) }
        }
        listOf("..", "../x", "a/../..", "secure", "/").forEach { expectCode(FilesErrorCode.INVALID_PATH) { f.list(it) } }
        assertEquals(emptyList<File>(), tmp.root.listFiles()!!.toList())

        val good = listOf("lifesync-data.json", "backups/lifesync-data.2026-11-25.json", "a/b/c", "x".repeat(128), "A.b_c-d", "9", "x.lsw-1.tmpx", "secured/x")
        good.forEach { f.writeText(it, "ok") }
        good.forEach { assertEquals(it, "ok", f.readText(it)) }
    }

    @Test
    fun `a symbolic link that leads out of the root is rejected`() {
        val outside = tmp.newFolder("outside")
        val root = tmp.newFolder("root")
        try {
            Files.createSymbolicLink(File(root, "link").toPath(), outside.toPath())
        } catch (e: Exception) {
            assumeTrue("symbolic links are not available here (${e.javaClass.simpleName})", false)
        }
        val f = files(base = root)
        expectCode(FilesErrorCode.INVALID_PATH) { f.writeText("link/x.json", "x") }
        assertFalse(File(outside, "x.json").exists())
    }

    @Test
    fun `a 5 MB base64 round trip is byte-exact and matches the JDK encoder`() {
        val bytes = ByteArray(5 * 1024 * 1024 + 1).also { Random(20261125).nextBytes(it) }
        val encoded = Base64Codec.encode(bytes)
        assertEquals(Base64.getEncoder().encodeToString(bytes), encoded)
        val f = files()
        f.writeBytes("sync-savepoints/big.lsync", Base64Codec.decode(encoded))
        val back = Base64Codec.encode(f.readBytes("sync-savepoints/big.lsync"))
        assertEquals(encoded, back)
        assertArrayEquals(bytes, Base64Codec.decode(back))
    }

    @Test
    fun `base64 matches the JDK for every short length and rejects malformed input`() {
        val random = Random(7)
        for (length in 0..40) {
            val bytes = ByteArray(length).also { random.nextBytes(it) }
            val jdk = Base64.getEncoder().encodeToString(bytes)
            assertEquals(jdk, Base64Codec.encode(bytes))
            assertArrayEquals(bytes, Base64Codec.decode(jdk))
        }
        listOf("A", "AB", "ABC", "AB=C", "A===", "=AAA", "AA\nAA", "AA AA", "AA-_", "AAé=", "AAAA====", "AA=A").forEach {
            try {
                Base64Codec.decode(it)
                fail("expected '$it' to be rejected")
            } catch (_: IllegalArgumentException) {
            }
        }
    }

    @Test
    fun `text is UTF-8 and a leading BOM is kept both ways`() {
        val f = files()
        f.writeText("bom.json", "\uFEFF{\"name\":\"資料 😀\"}")
        val raw = File(tmp.root, "bom.json").readBytes()
        assertArrayEquals(byteArrayOf(0xEF.toByte(), 0xBB.toByte(), 0xBF.toByte()), raw.copyOfRange(0, 3))
        assertEquals("\uFEFF{\"name\":\"資料 😀\"}", f.readText("bom.json"))
        // 別的程式寫的帶 BOM 檔案，讀出來也保留
        File(tmp.root, "other.json").writeBytes(byteArrayOf(0xEF.toByte(), 0xBB.toByte(), 0xBF.toByte()) + "{}".toByteArray())
        assertEquals("\uFEFF{}", f.readText("other.json"))
    }
}
