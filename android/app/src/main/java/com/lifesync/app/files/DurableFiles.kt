package com.lifesync.app.files

import java.io.File
import java.io.FileInputStream
import java.io.FileNotFoundException
import java.io.FileOutputStream
import java.io.IOException
import java.io.InputStream
import java.util.concurrent.atomic.AtomicLong

/**
 * 外掛回給畫面的錯誤代號（畫面用 error.code 判斷，不要比對訊息文字）。
 * 新增時也要更新 src/platform/filesPlugin.ts 的 FilesErrorCode。
 */
object FilesErrorCode {
    /** 檔案不存在（讀、複製來源、改名來源） */
    const val NOT_FOUND = "NOT_FOUND"
    /** 改名的目的地已經有檔案（改名絕不覆蓋） */
    const val ALREADY_EXISTS = "ALREADY_EXISTS"
    /** 路徑不合規定：段數、字元、`.`／`..`、跑出根資料夾、保留的名稱 */
    const val INVALID_PATH = "INVALID_PATH"
    /** 路徑以外的參數不對（不認得的 root、data 不是字串、base64 格式錯） */
    const val INVALID_ARGUMENT = "INVALID_ARGUMENT"
    /** 手機空間不夠，沒寫成（原本的檔案不受影響） */
    const val NO_SPACE = "NO_SPACE"
    /** 其他讀寫錯誤（包括該是檔案的地方是資料夾、檔案大到記憶體放不下） */
    const val IO_ERROR = "IO_ERROR"
}

class DurableFilesException(val code: String, message: String, cause: Throwable? = null) : IOException(message, cause)

/**
 * 把資料夾本身寫到磁碟（讓「改名」「新增／刪除檔案」這種資料夾內容的變更在斷電後也還在）。
 * Android 用 `Os.open` + `Os.fsync`（見 FilesPlugin.kt）；電腦上的測試用假的，記錄被呼叫了哪些資料夾。
 * 只是盡力而為：失敗時忽略（呼叫端會吞掉例外）。
 */
fun interface DirSync {
    fun sync(dir: File)
}

/**
 * 一個根資料夾（例如 App 的 filesDir）裡的耐久檔案操作（第 2 階段計畫 D2）。
 *
 * - 寫入：先寫同一個資料夾裡的 `<名稱>.lsw-<n>.tmp` → `FileDescriptor.sync()` → 關檔 → `File.renameTo` 換成正式檔名
 *   （ext4／f2fs 上的改名是原子的：任何時候讀到的都是完整的舊檔或完整的新檔）→ 盡力把資料夾也寫到磁碟。
 *   不用 `AtomicFile`：minSdk 24 的版本用 `.bak` 的做法，正式檔會短暫不存在。
 * - 複製也一樣先寫暫存檔再改名，所以目的地不會出現半截的檔案。
 * - 改名絕不覆蓋：目的地已經有檔案就回 [FilesErrorCode.ALREADY_EXISTS]。
 * - 路徑規則見 [resolve]；資料夾在寫入時自動建立。
 * - 這個類別本身不是執行緒安全的：外掛用單一執行緒依序執行（FilesPlugin.kt）。
 * - 不記錄檔案內容。
 *
 * @param base 根資料夾
 * @param dirSync 把資料夾寫到磁碟的方法
 * @param reservedTopLevel 這個根資料夾裡保留給別的程式、不准用這個類別碰的第一層名稱（例如安全儲存區的 `secure`）
 * @param replaceFile 把暫存檔改成正式檔名（目的地已存在時取代）；Android 用 `File.renameTo`（POSIX rename，原子地取代）。
 *   只有電腦上的測試要換：Windows 的 `renameTo` 不能取代已經存在的檔案
enameTo 不能取代已經存在的檔案
 * @param beforeRename 測試用：暫存檔寫好、改名之前呼叫（丟例外 = 模擬在這個時間點當機）
 */
class DurableFiles(
    base: File,
    private val dirSync: DirSync,
    private val reservedTopLevel: Set<String> = emptySet(),
    private val replaceFile: (from: File, to: File) -> Boolean = { from, to -> from.renameTo(to) },
    private val beforeRename: (temp: File, target: File) -> Unit = { _, _ -> },
) {
    companion object {
        /** 路徑最多幾段（例如 `backups/2026/x.json` 是 3 段） */
        const val MAX_SEGMENTS = 3
        /** 每一段：英數字開頭，之後英數字、`.`、`_`、`-`，最長 128 字 */
        val SEGMENT = Regex("^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$")
        /** 這個類別自己的暫存檔：`<名稱>.lsw-<數字>.tmp`（列表時看不到，載入時刪掉；第 0 階段的 `.json.tmp` 不算） */
        val TEMP_FILE = Regex("^.+\\.lsw-[0-9]+\\.tmp$")
        private const val COPY_BUFFER = 64 * 1024
        /** 暫存檔編號：同一個行程裡不重複（再加上啟動時間，前一次執行留下的檔名也不會撞到） */
        private val counter = AtomicLong(System.currentTimeMillis())
    }

    /** 列表的一筆 */
    data class Entry(val name: String, val size: Long, val modifiedMs: Long)

    private val baseDir: File = base.absoluteFile

    // ---------------------------------------------------------------------------
    // 路徑
    // ---------------------------------------------------------------------------

    /**
     * 相對路徑 → 根資料夾裡的檔案。規則：用 `/` 分隔、1～[MAX_SEGMENTS] 段、每段符合 [SEGMENT]、不是 `.`／`..`、
     * 不是這個類別的暫存檔名、第一段不是保留名稱；解析掉符號連結後仍必須在根資料夾裡面（不能是根資料夾本身）。
     * @param allowRoot `""` 代表根資料夾本身（只有列表可以）
     */
    fun resolve(path: String, allowRoot: Boolean = false): File {
        if (path.isEmpty()) {
            if (allowRoot) return baseDir
            throw invalidPath("Path is empty")
        }
        val segments = path.split('/')
        if (segments.size > MAX_SEGMENTS) throw invalidPath("Path has more than $MAX_SEGMENTS parts")
        for (segment in segments) {
            if (segment == "." || segment == ".." || !SEGMENT.matches(segment)) throw invalidPath("Path part not allowed: '$segment'")
            if (TEMP_FILE.matches(segment)) throw invalidPath("Name is reserved for temporary files: '$segment'")
        }
        if (segments[0] in reservedTopLevel) throw invalidPath("Folder is reserved: '${segments[0]}'")
        val file = File(baseDir, segments.joinToString(File.separator))
        try {
            val canonicalBase = baseDir.canonicalFile
            val canonical = file.canonicalFile
            if (!canonical.path.startsWith(canonicalBase.path + File.separator)) throw invalidPath("Path leaves the root folder")
        } catch (e: DurableFilesException) {
            throw e
        } catch (e: IOException) {
            throw DurableFilesException(FilesErrorCode.IO_ERROR, "Could not resolve path", e)
        }
        return file
    }

    // ---------------------------------------------------------------------------
    // 讀
    // ---------------------------------------------------------------------------

    /** 資料夾裡的一般檔案（不含子資料夾、暫存檔），依名稱排序；資料夾不存在 = 空的 */
    fun list(dir: String): List<Entry> {
        val folder = resolve(dir, allowRoot = true)
        if (!folder.exists()) return emptyList()
        if (!folder.isDirectory) throw DurableFilesException(FilesErrorCode.IO_ERROR, "Not a folder: $dir")
        val files = folder.listFiles() ?: throw DurableFilesException(FilesErrorCode.IO_ERROR, "Could not list folder: $dir")
        return files
            .filter { it.isFile && !TEMP_FILE.matches(it.name) }
            .filter { !(folder == baseDir && it.name in reservedTopLevel) }
            .map { Entry(it.name, it.length(), it.lastModified()) }
            .sortedBy { it.name }
    }

    fun readBytes(path: String): ByteArray {
        val file = existingFile(path)
        return try {
            file.readBytes()
        } catch (e: OutOfMemoryError) {
            throw DurableFilesException(FilesErrorCode.IO_ERROR, "File is too large to read: $path")
        } catch (e: IOException) {
            throw ioError("Could not read $path", e)
        }
    }

    /** UTF-8；開頭的 BOM 照原樣保留（`\uFEFF`），要不要去掉由呼叫端決定 */
    fun readText(path: String): String = String(readBytes(path), Charsets.UTF_8)

    // ---------------------------------------------------------------------------
    // 寫
    // ---------------------------------------------------------------------------

    fun writeBytes(path: String, bytes: ByteArray) {
        val target = resolve(path)
        writeAtomically(target, path) { it.write(bytes) }
    }

    /** UTF-8；字串開頭的 `\uFEFF` 會寫成 BOM（EF BB BF） */
    fun writeText(path: String, text: String) = writeBytes(path, text.toByteArray(Charsets.UTF_8))

    /** 複製（目的地已經有檔案時取代它）；目的地不會出現半截的檔案 */
    fun copy(from: String, to: String) {
        val target = resolve(to)
        val source = existingFile(from)
        val input: InputStream = try {
            FileInputStream(source)
        } catch (e: FileNotFoundException) {
            throw DurableFilesException(FilesErrorCode.NOT_FOUND, "File not found: $from", e)
        }
        input.use { stream ->
            writeAtomically(target, to) { out ->
                val buffer = ByteArray(COPY_BUFFER)
                while (true) {
                    val n = stream.read(buffer)
                    if (n < 0) break
                    out.write(buffer, 0, n)
                }
            }
        }
    }

    /** 改名（可以換資料夾）；目的地已經有檔案就回 ALREADY_EXISTS，絕不覆蓋 */
    fun rename(from: String, to: String) {
        val target = resolve(to)
        val source = existingFile(from)
        if (target.exists()) throw DurableFilesException(FilesErrorCode.ALREADY_EXISTS, "Target already exists: $to")
        val parent = ensureParent(target, to)
        if (!source.renameTo(target)) throw DurableFilesException(FilesErrorCode.IO_ERROR, "Could not rename $from to $to")
        syncDir(parent)
        source.parentFile?.let { if (it != parent) syncDir(it) }
    }

    /** 刪除檔案；回傳原本有沒有這個檔案 */
    fun delete(path: String): Boolean {
        val file = resolve(path)
        if (!file.exists()) return false
        if (file.isDirectory) throw DurableFilesException(FilesErrorCode.IO_ERROR, "Is a folder, not a file: $path")
        if (!file.delete()) {
            if (!file.exists()) return true
            throw DurableFilesException(FilesErrorCode.IO_ERROR, "Could not delete $path")
        }
        file.parentFile?.let { syncDir(it) }
        return true
    }

    /**
     * 刪掉前一次執行沒做完留下的暫存檔（`*.lsw-*.tmp`；當機或被系統砍掉時才會有）。
     * 找根資料夾和底下兩層（路徑最多 3 段）；保留名稱的資料夾不碰。回傳刪了幾個。
     */
    fun deleteStaleTempFiles(): Int {
        var deleted = 0
        fun sweep(dir: File, depth: Int) {
            val children = dir.listFiles() ?: return
            for (child in children) {
                if (depth == 0 && child.name in reservedTopLevel) continue
                if (child.isDirectory) {
                    if (depth + 1 < MAX_SEGMENTS) sweep(child, depth + 1)
                } else if (TEMP_FILE.matches(child.name) && child.delete()) {
                    deleted++
                }
            }
        }
        if (baseDir.isDirectory) sweep(baseDir, 0)
        return deleted
    }

    // ---------------------------------------------------------------------------
    // 內部
    // ---------------------------------------------------------------------------

    private fun existingFile(path: String): File {
        val file = resolve(path)
        if (!file.exists()) throw DurableFilesException(FilesErrorCode.NOT_FOUND, "File not found: $path")
        if (file.isDirectory) throw DurableFilesException(FilesErrorCode.IO_ERROR, "Is a folder, not a file: $path")
        return file
    }

    /** 先寫暫存檔、寫到磁碟、關檔，再改成 [target]；任何一步失敗都刪掉暫存檔，原本的檔案不受影響 */
    private fun writeAtomically(target: File, path: String, write: (FileOutputStream) -> Unit) {
        if (target.isDirectory) throw DurableFilesException(FilesErrorCode.IO_ERROR, "Is a folder, not a file: $path")
        val parent = ensureParent(target, path)
        val temp = File(parent, "${target.name}.lsw-${counter.incrementAndGet()}.tmp")
        var renamed = false
        try {
            FileOutputStream(temp).use { out ->
                write(out)
                out.flush()
                out.fd.sync()
            }
            beforeRename(temp, target)
            if (!replaceFile(temp, target)) throw DurableFilesException(FilesErrorCode.IO_ERROR, "Could not replace $path")
            renamed = true
        } catch (e: DurableFilesException) {
            throw e
        } catch (e: IOException) {
            throw ioError("Could not write $path", e)
        } finally {
            if (!renamed) temp.delete()
        }
        syncDir(parent)
    }

    /** 建立 [target] 的上層資料夾（每建一層，就把它的上一層寫到磁碟） */
    private fun ensureParent(target: File, path: String): File {
        val parent = target.parentFile ?: throw invalidPath("Path has no folder: $path")
        if (parent.isDirectory) return parent
        val missing = ArrayDeque<File>()
        var dir: File? = parent
        while (dir != null && !dir.exists()) {
            missing.addFirst(dir)
            dir = dir.parentFile
        }
        if (dir != null && !dir.isDirectory) throw DurableFilesException(FilesErrorCode.IO_ERROR, "A file is in the way of folder for $path")
        for (folder in missing) {
            if (!folder.mkdir() && !folder.isDirectory) {
                throw DurableFilesException(FilesErrorCode.IO_ERROR, "Could not create folder for $path")
            }
            folder.parentFile?.let { syncDir(it) }
        }
        return parent
    }

    private fun syncDir(dir: File) {
        try {
            dirSync.sync(dir)
        } catch (_: Exception) {
            // 盡力而為（有些檔案系統不支援對資料夾 fsync）
        }
    }

    private fun invalidPath(message: String) = DurableFilesException(FilesErrorCode.INVALID_PATH, message)

    /** 空間不夠的錯誤（訊息裡有 ENOSPC，Android 和電腦上的 Java 都是這樣）另外分出來 */
    private fun ioError(message: String, e: IOException): DurableFilesException {
        if (isNoSpaceError(e)) return DurableFilesException(FilesErrorCode.NO_SPACE, "Not enough space: $message", e)
        return DurableFilesException(FilesErrorCode.IO_ERROR, message, e)
    }
}

/** 這個錯誤（或它的原因）是不是「空間不夠」：訊息裡有 ENOSPC，Android 和電腦上的 Java 都是這樣（圖庫外掛也用） */
fun isNoSpaceError(e: Throwable): Boolean {
    var cause: Throwable? = e
    while (cause != null) {
        val text = cause.message ?: ""
        if (text.contains("ENOSPC") || text.contains("No space left", ignoreCase = true) ||
            text.contains("not enough space", ignoreCase = true)
        ) {
            return true
        }
        cause = cause.cause
    }
    return false
}
