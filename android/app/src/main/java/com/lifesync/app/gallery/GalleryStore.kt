package com.lifesync.app.gallery

import com.lifesync.app.files.DirSync
import com.lifesync.app.files.isNoSpaceError
import java.io.File
import java.io.FileInputStream
import java.io.FileNotFoundException
import java.io.IOException
import java.io.InputStream
import java.security.MessageDigest
import java.security.SecureRandom
import java.util.Collections

/**
 * LifeSyncGallery 外掛回給畫面的錯誤代號（畫面用 error.code 或每張的 code 判斷，不要比對訊息文字）。
 * 新增時也要更新 src/platform/galleryStorePlugin.ts 的 GalleryStoreErrorCode（tests/galleryStorePlugin.test.ts 比對兩邊）。
 */
object GalleryStoreErrorCode {
    /** 參數不對（缺少、型別錯、路徑不是規定的暫存檔位置） */
    const val INVALID_ARGUMENT = "INVALID_ARGUMENT"
    /** 圖庫檔名不安全（GalleryNames.isSafeName） */
    const val UNSAFE_NAME = "UNSAFE_NAME"
    /** 圖庫裡沒有這張 */
    const val NOT_FOUND = "NOT_FOUND"
    /** 圖片超過 32 MB（或轉成 JPEG 後超過，或轉檔時記憶體不夠） */
    const val TOO_LARGE = "TOO_LARGE"
    /** 不是認得的圖片格式（JPEG、PNG、GIF、WEBP、BMP、HEIC、HEIF、AVIF 以外，例如 SVG、影片、壞掉的檔案） */
    const val UNSUPPORTED_TYPE = "UNSUPPORTED_TYPE"
    /** HEIC／HEIF／AVIF 要 Android 9 以上才能轉成 JPEG */
    const val CONVERT_UNSUPPORTED = "CONVERT_UNSUPPORTED"
    /** 轉成 JPEG 失敗（檔案壞了，或這台手機解不開這種格式，例如 Android 12 以前的 AVIF） */
    const val CONVERT_FAILED = "CONVERT_FAILED"
    /** 圖庫裡已經有同名但大小不同的檔案（不覆蓋，這張沒加進去） */
    const val NAME_CONFLICT = "NAME_CONFLICT"
    /** 讀不到相簿給的圖片（權限過期、檔案被刪、雲端相簿下載失敗） */
    const val READ_FAILED = "READ_FAILED"
    /** 手機空間不夠 */
    const val NO_SPACE = "NO_SPACE"
    /** 其他讀寫手機檔案的錯誤 */
    const val FILE_ERROR = "FILE_ERROR"
    /** 選圖片的畫面已經開著（一次只能開一個） */
    const val BUSY = "BUSY"
    /** 這個版本或這台手機不能用這個功能（例如正式版呼叫 importFromCache、沒有畫面可以開選圖片） */
    const val NOT_AVAILABLE = "NOT_AVAILABLE"
    const val UNKNOWN = "UNKNOWN"
}

class GalleryStoreException(val code: String, message: String, cause: Throwable? = null) : IOException(message, cause)

/**
 * 把暫存檔放到 [target]，但 [target] 已經存在時不動它、回傳 false（絕不覆蓋）。
 * 其他失敗丟 IOException。Android 用 hard link（`Os.link`，已存在就失敗，不會有「檢查完才被別人搶先寫入」的空檔）。
 */
fun interface NewFilePlacer {
    fun place(temp: File, target: File): Boolean
}

/** 先檢查再改名（電腦上的測試用；Android 上 hard link 不能用時也退回這個） */
object RenameIfAbsentPlacer : NewFilePlacer {
    override fun place(temp: File, target: File): Boolean {
        if (target.exists()) return false
        if (!temp.renameTo(target)) {
            if (target.exists()) return false
            throw IOException("Could not rename ${temp.name}")
        }
        return true
    }
}

/**
 * App 圖庫資料夾（`filesDir/gallery`）裡的檔案操作，加上同步用的暫存區（`cacheDir/gallery-sync`）。
 * 沒有用到 Android 的東西，可以在電腦上測。
 *
 * - 圖庫檔名一律先用 [GalleryNames.isSafeName] 檢查；解析後仍必須在圖庫資料夾裡面。
 * - 圖庫資料夾裡的暫存檔（[isTempName]）列表時看不到：本外掛匯入用的 `.import-<16 碼>.tmp`、
 *   GalleryCrypto 解密寫入用的 `<名稱>.<12 碼>.tmp`、WebDav 下載用的 `<名稱>.part`、舊的 `.download.tmp`。
 * - 新圖片放進圖庫用 [placeNew]：絕不覆蓋；同名同大小視為同一張（內容雜湊名，D13）。
 * - 不記錄檔案內容。
 *
 * @param galleryDir 圖庫資料夾（不存在時第一次寫入才建立）
 * @param scratchDir 同步用的暫存區（WP9 加密上傳、下載時的 .e2ee 暫存檔放這裡；可以整個清掉）
 * @param dirSync 把資料夾寫到磁碟（改名、刪檔之後）
 * @param placer 不覆蓋地放檔案
 * @param clock 現在時間（毫秒；測試可以換）
 */
class GalleryStore(
    galleryDir: File,
    scratchDir: File,
    private val dirSync: DirSync,
    private val placer: NewFilePlacer = RenameIfAbsentPlacer,
    private val clock: () -> Long = System::currentTimeMillis,
) {
    companion object {
        /** filesDir 底下的圖庫資料夾名稱（資料裡的 `gallery\<檔名>`；GalleryCrypto、WebDav 外掛用 DATA + `gallery/<檔名>`） */
        const val GALLERY_DIR = "gallery"
        /** cacheDir 底下同步用的暫存區名稱 */
        const val SCRATCH_DIR = "gallery-sync"
        /** cleanTemps 沒指定時，多舊的暫存檔才刪（避免刪到別的外掛正在寫的） */
        const val DEFAULT_TEMP_AGE_MS = 10L * 60 * 1000

        private const val BUFFER_SIZE = 64 * 1024

        /** 本外掛匯入用的暫存檔 */
        val IMPORT_TEMP = Regex("^\\.import-[0-9a-f]{16}\\.tmp$")
        /** GalleryCrypto.kt 的 writeAtomically：`<目的地>.<12 碼十六進位>.tmp` */
        private val CRYPTO_TEMP = Regex("^.+\\.[0-9a-f]{12}\\.tmp$")
        /** WebDavClient.kt 的 getToFile：`<目的地>.part` */
        private val DOWNLOAD_PART = Regex("^.+\\.part$")

        /** 圖庫資料夾裡的暫存檔名（列表看不到、cleanTemps 會清、discardTemp 只准刪這些） */
        fun isTempName(name: String): Boolean =
            IMPORT_TEMP.matches(name) || CRYPTO_TEMP.matches(name) || DOWNLOAD_PART.matches(name) || name.endsWith(".download.tmp")

        /**
         * 絕對路徑（用 '/' 分隔）→ `file://` 網址，每一段的 UTF-8 位元組除了英數字和 `-._~` 都寫成 %XX。
         * 畫面用 `Capacitor.convertFileSrc` 換成 `https://localhost/_capacitor_file_/…`；
         * Capacitor 收到時用 `Uri.getPath()` 解回原本的路徑，所以 `# % ?`、空白、中文都要先編碼。
         */
        fun fileUri(absolutePath: String): String {
            val sb = StringBuilder("file://")
            for (b in absolutePath.toByteArray(Charsets.UTF_8)) {
                val c = b.toInt() and 0xff
                val keep = c == '/'.code || c in 'A'.code..'Z'.code || c in 'a'.code..'z'.code || c in '0'.code..'9'.code ||
                    c == '-'.code || c == '.'.code || c == '_'.code || c == '~'.code
                if (keep) sb.append(c.toChar()) else sb.append('%').append("%02X".format(c))
            }
            return sb.toString()
        }

        /** 串流算 SHA-256（64 碼小寫十六進位） */
        fun sha256Hex(input: InputStream): String {
            val digest = MessageDigest.getInstance("SHA-256")
            val buffer = ByteArray(BUFFER_SIZE)
            while (true) {
                val n = input.read(buffer)
                if (n < 0) break
                digest.update(buffer, 0, n)
            }
            return toHex(digest.digest())
        }

        fun toHex(bytes: ByteArray): String = bytes.joinToString("") { "%02x".format(it) }
    }

    /** 列表的一筆 */
    data class Entry(val name: String, val size: Long, val modifiedMs: Long)

    /** 列表結果：[skipped] 是名稱不能同步（不安全，或 C3 結尾是點或空白）、沒列出來的檔案數 */
    data class Listing(val files: List<Entry>, val skipped: Int)

    /** [placeNew] 的結果 */
    enum class Placement {
        /** 放進去了 */
        PLACED,
        /** 圖庫已經有同名同大小的檔案，用原本的（暫存檔刪掉） */
        REUSED,
        /** 圖庫已經有同名但大小不同的檔案，不覆蓋（暫存檔刪掉） */
        CONFLICT,
    }

    val dir: File = galleryDir.absoluteFile
    val scratch: File = scratchDir.absoluteFile
    private val random = SecureRandom()

    /** 正在用的匯入暫存檔（cleanTemps 不刪） */
    private val activeTemps: MutableSet<String> = Collections.synchronizedSet(mutableSetOf())

    // ---------------------------------------------------------------------------
    // 讀
    // ---------------------------------------------------------------------------

    /** 圖庫裡的一般檔案（不含資料夾、暫存檔、不能同步的名稱），依名稱排序；資料夾不存在 = 空的 */
    fun list(): Listing {
        if (!dir.exists()) return Listing(emptyList(), 0)
        if (!dir.isDirectory) throw fileError("The gallery path is not a folder")
        val children = dir.listFiles() ?: throw fileError("Could not list the gallery folder")
        var skipped = 0
        val files = mutableListOf<Entry>()
        for (child in children) {
            if (!child.isFile || isTempName(child.name)) continue
            if (!GalleryNames.isSyncableName(child.name)) {
                skipped++
                continue
            }
            files.add(Entry(child.name, child.length(), child.lastModified()))
        }
        files.sortBy { it.name }
        return Listing(files, skipped)
    }

    /**
     * 圖庫檔名 → 圖庫資料夾裡的檔案（不檢查存不存在）。
     * @throws GalleryStoreException UNSAFE_NAME：名稱不安全或是暫存檔名、解析後跑出圖庫資料夾
     */
    fun file(name: String): File {
        if (!GalleryNames.isSafeName(name) || isTempName(name)) throw GalleryStoreException(GalleryStoreErrorCode.UNSAFE_NAME, "Unsafe gallery name")
        // 只准圖庫資料夾裡第一層（安全的名稱沒有斜線，這裡是保險：符號連結之類）
        return insideOrNull(dir, name) ?: throw GalleryStoreException(GalleryStoreErrorCode.UNSAFE_NAME, "Gallery name leaves the gallery folder")
    }

    /** 一張的大小和修改時間；沒有（或是資料夾）時 null */
    fun stat(name: String): Entry? {
        val f = file(name)
        return if (f.isFile) Entry(name, f.length(), f.lastModified()) else null
    }

    /** 給畫面顯示用的 `file://` 網址（檔案不存在也照樣算） */
    fun uriOf(name: String): String = fileUri(file(name).absolutePath.replace(File.separatorChar, '/'))

    /** 一張的 SHA-256（串流算，不整個讀進記憶體）和讀到的大小 */
    fun sha256(name: String): Pair<String, Long> {
        val f = file(name)
        if (!f.isFile) throw GalleryStoreException(GalleryStoreErrorCode.NOT_FOUND, "Gallery file not found")
        try {
            FileInputStream(f).use { input ->
                val counting = CountingInputStream(input)
                return sha256Hex(counting) to counting.count
            }
        } catch (e: FileNotFoundException) {
            throw GalleryStoreException(GalleryStoreErrorCode.NOT_FOUND, "Gallery file not found", e)
        } catch (e: IOException) {
            throw fileError("Could not read the gallery file", e)
        }
    }

    // ---------------------------------------------------------------------------
    // 匯入用的暫存檔、放進圖庫
    // ---------------------------------------------------------------------------

    /** 在圖庫資料夾裡準備一個新的匯入暫存檔名（還沒建立檔案；用完一定要 [releaseTemp]） */
    fun newImportTemp(): File {
        ensureDir(dir)
        while (true) {
            val bytes = ByteArray(8).also { random.nextBytes(it) }
            val temp = File(dir, ".import-${toHex(bytes)}.tmp")
            if (!temp.exists() && activeTemps.add(temp.name)) return temp
            activeTemps.remove(temp.name)
        }
    }

    /** 暫存檔用完了：還在就刪掉 */
    fun releaseTemp(temp: File) {
        temp.delete()
        activeTemps.remove(temp.name)
    }

    /**
     * 把寫好、已經寫到磁碟的暫存檔放成圖庫檔 [name]（絕不覆蓋）：
     * 圖庫沒有 → 放進去；有同名同大小 → 當成同一張（內容雜湊名，前 16 碼相同又同大小）；同名不同大小 → CONFLICT。
     * 後兩種情況暫存檔會被刪掉。
     */
    fun placeNew(temp: File, name: String, size: Long): Placement {
        val target = file(name)
        val placed = try {
            if (target.exists()) false else placer.place(temp, target)
        } catch (e: IOException) {
            throw fileError("Could not move the image into the gallery", e)
        }
        if (placed) {
            syncDir(dir)
            return Placement.PLACED
        }
        temp.delete()
        return if (target.isFile && target.length() == size) Placement.REUSED else Placement.CONFLICT
    }

    // ---------------------------------------------------------------------------
    // 清暫存檔
    // ---------------------------------------------------------------------------

    /**
     * 刪掉一個暫存檔，回傳原本有沒有：
     * - `directory = "DATA"`：路徑必須是 `gallery/<暫存檔名>`（[isTempName]；絕對刪不到真正的圖片）
     * - `directory = "CACHE"`：路徑必須是 `gallery-sync/<一段名稱>`
     */
    fun discardTemp(directory: String, path: String): Boolean {
        val target = when (directory) {
            "DATA" -> {
                val name = path.removePrefix("$GALLERY_DIR/")
                if (name == path || !isTempName(name) || !isPlainSegment(name)) throw invalid("DATA path must be gallery/<temporary file>")
                insideOrNull(dir, name)
            }
            "CACHE" -> {
                val name = path.removePrefix("$SCRATCH_DIR/")
                if (name == path || !isPlainSegment(name)) throw invalid("CACHE path must be $SCRATCH_DIR/<name>")
                insideOrNull(scratch, name)
            }
            else -> throw invalid("directory must be 'DATA' or 'CACHE'")
        } ?: throw invalid("Path leaves its folder")
        if (!target.exists()) return false
        if (!target.isFile) throw fileError("Not a file")
        if (!target.delete() && target.exists()) throw fileError("Could not delete the temporary file")
        activeTemps.remove(target.name)
        target.parentFile?.let { syncDir(it) }
        return true
    }

    /**
     * 刪掉比 [olderThanMs] 還舊的暫存檔：圖庫資料夾裡的 [isTempName]（正在用的匯入暫存檔除外），
     * 和同步暫存區裡的所有檔案。回傳刪了幾個。
     */
    fun cleanTemps(olderThanMs: Long = DEFAULT_TEMP_AGE_MS): Int {
        val cutoff = clock() - olderThanMs
        var deleted = 0
        dir.listFiles()?.forEach { f ->
            if (f.isFile && isTempName(f.name) && f.name !in activeTemps && f.lastModified() <= cutoff && f.delete()) deleted++
        }
        scratch.listFiles()?.forEach { f ->
            if (f.isFile && f.lastModified() <= cutoff && f.delete()) deleted++
        }
        if (deleted > 0) syncDir(dir)
        return deleted
    }

    // ---------------------------------------------------------------------------
    // 內部
    // ---------------------------------------------------------------------------

    private fun isPlainSegment(name: String): Boolean =
        name.isNotEmpty() && name != "." && name != ".." && name.none { it == '/' || it == '\\' || it == '\u0000' }

    /** [base] 裡第一層的 [name]（解析掉符號連結後）；跑出去或解析失敗時 null */
    private fun insideOrNull(base: File, name: String): File? = try {
        AppStoragePath.resolveInside(base, name)?.takeIf { it.parentFile == base.canonicalFile }
    } catch (e: IOException) {
        null
    }

    private fun ensureDir(folder: File) {
        if (folder.isDirectory) return
        if (!folder.mkdirs() && !folder.isDirectory) throw fileError("Could not create the gallery folder")
        folder.parentFile?.let { syncDir(it) }
    }

    private fun syncDir(folder: File) {
        try {
            dirSync.sync(folder)
        } catch (_: Exception) {
            // 盡力而為
        }
    }

    private fun invalid(message: String) = GalleryStoreException(GalleryStoreErrorCode.INVALID_ARGUMENT, message)

    /** 讀寫失敗；空間不夠的另外分出 NO_SPACE */
    internal fun fileError(message: String, cause: Throwable? = null): GalleryStoreException =
        if (cause != null && isNoSpaceError(cause)) {
            GalleryStoreException(GalleryStoreErrorCode.NO_SPACE, "Not enough space: $message", cause)
        } else {
            GalleryStoreException(GalleryStoreErrorCode.FILE_ERROR, message, cause)
        }
}

/** 數讀了幾個位元組 */
internal class CountingInputStream(private val inner: InputStream) : InputStream() {
    var count = 0L
        private set

    override fun read(): Int = inner.read().also { if (it >= 0) count++ }

    override fun read(b: ByteArray, off: Int, len: Int): Int = inner.read(b, off, len).also { if (it > 0) count += it }

    override fun close() = inner.close()
}
