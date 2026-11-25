package com.lifesync.app.backup

import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.Intent
import android.net.Uri
import android.provider.DocumentsContract
import android.provider.OpenableColumns
import android.system.ErrnoException
import android.system.Os
import android.system.OsConstants
import androidx.activity.result.ActivityResult
import com.getcapacitor.JSArray
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.ActivityCallback
import com.getcapacitor.annotation.CapacitorPlugin
import com.lifesync.app.files.AndroidDirSync
import java.io.File
import java.io.IOException
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.atomic.AtomicBoolean

/**
 * 完整備份 zip 外掛（JS：`registerPlugin('LifeSyncBackup')`，型別在 src/platform/backupZipPlugin.ts）。
 * 這裡只接系統的「建立文件」「開啟文件」畫面（SAF），zip 的讀寫都在 [BackupZip]。
 *
 * - `exportZip`：讓用戶選存檔位置（application/zip），直接寫進那份文件（不先存一份暫存的 zip）；
 *   失敗或取消時盡力刪掉寫到一半的文件。
 * - `openZip`：讓用戶選 zip，從頭讀一遍：收下 manifest 和資料、檢查整個檔案，什麼都不改；回傳 token。
 * - `restoreGallery`：用 token 再讀一遍，把圖片解進 filesDir/gallery，絕不覆蓋（D17）。
 * - `discard`：放掉 token。`cancel`：取消正在做的那一件。事件 `progress`。
 * - 一次只做一件（第二件回 BUSY）；都在自己的背景執行緒做。
 * - 失敗時 reject，`error.code` 是 [BackupErrorCode] 的代號。
 * - token 只存在記憶體：App 被系統關掉重開後就沒了（回 NOT_OPEN，畫面請用戶重選）。
 */
@CapacitorPlugin(name = "LifeSyncBackup")
class BackupZipPlugin : Plugin() {
    companion object {
        /** 圖庫資料夾（filesDir 底下；和 LifeSyncGallery 外掛同一個） */
        const val GALLERY_DIR = "gallery"
        /** 解圖庫的暫存檔（filesDir 底下；點開頭，耐久檔案外掛碰不到） */
        const val TEMP_DIR = ".backup-restore-tmp"
        /** 進度事件最多多久送一次 */
        const val PROGRESS_INTERVAL_MS = 150L
        val OPEN_MIME_TYPES = arrayOf("application/zip", "application/octet-stream", "application/x-zip-compressed")
    }

    private class OpenedBackup(val uri: Uri, val items: List<BackupZip.RestoreItem>, val badImages: Int)

    private val executor: ExecutorService = Executors.newSingleThreadExecutor()
    private val busy = AtomicBoolean(false)
    @Volatile
    private var current: Cancellation? = null
    private val opened = ConcurrentHashMap<String, OpenedBackup>()

    override fun load() {
        try {
            executor.execute { runCatching { BackupZip.cleanTemps(File(context.filesDir, TEMP_DIR)) } }
        } catch (_: RejectedExecutionException) {
        }
    }

    override fun handleOnDestroy() {
        current?.cancel()
        executor.shutdown()
    }

    // ---------------------------------------------------------------------------
    // 匯出
    // ---------------------------------------------------------------------------

    @PluginMethod
    fun exportZip(call: PluginCall) {
        val name = try {
            dataJson(call)
            missingReferenced(call)
            suggestedName(call)
        } catch (e: BackupZipException) {
            call.reject(e.message, e.code)
            return
        }
        if (!busy.compareAndSet(false, true)) {
            call.reject("Another backup task is running", BackupErrorCode.BUSY)
            return
        }
        val intent = Intent(Intent.ACTION_CREATE_DOCUMENT)
            .addCategory(Intent.CATEGORY_OPENABLE)
            .setType("application/zip")
            .putExtra(Intent.EXTRA_TITLE, name)
        launch(call, intent, "exportPicked")
    }

    @ActivityCallback
    private fun exportPicked(call: PluginCall?, result: ActivityResult) {
        if (call == null) {
            busy.set(false)
            return
        }
        val uri = result.data?.data
        if (result.resultCode != Activity.RESULT_OK || uri == null) {
            finish(call) { call.reject("Cancelled", BackupErrorCode.CANCELLED) }
            return
        }
        work(call) { cancel ->
            val resolver = context.contentResolver
            try {
                val stats = (resolver.openOutputStream(uri, "w") ?: throw BackupZipException(BackupErrorCode.FILE_ERROR, "Could not open the document"))
                    .use { out ->
                        BackupZip.export(
                            out, dataJson(call), File(context.filesDir, GALLERY_DIR), System.currentTimeMillis(),
                            missingReferenced(call), cancel, progressSender(),
                        )
                    }
                val js = JSObject()
                js.put("fileName", displayName(uri) ?: suggestedName(call))
                js.put("imageCount", stats.imageCount)
                js.put("totalBytes", stats.zipBytes)
                js.put("missingReferencedImages", stats.missingReferencedImages)
                js.put("skippedImages", stats.skippedImages)
                js
            } catch (e: Throwable) {
                // 寫到一半的文件盡力刪掉（有些提供者不支援刪除，就留著）
                runCatching { DocumentsContract.deleteDocument(resolver, uri) }
                throw e
            }
        }
    }

    // ---------------------------------------------------------------------------
    // 還原
    // ---------------------------------------------------------------------------

    @PluginMethod
    fun openZip(call: PluginCall) {
        if (!busy.compareAndSet(false, true)) {
            call.reject("Another backup task is running", BackupErrorCode.BUSY)
            return
        }
        val intent = Intent(Intent.ACTION_OPEN_DOCUMENT)
            .addCategory(Intent.CATEGORY_OPENABLE)
            .setType("*/*")
            .putExtra(Intent.EXTRA_MIME_TYPES, OPEN_MIME_TYPES)
        launch(call, intent, "openPicked")
    }

    @ActivityCallback
    private fun openPicked(call: PluginCall?, result: ActivityResult) {
        if (call == null) {
            busy.set(false)
            return
        }
        val uri = result.data?.data
        if (result.resultCode != Activity.RESULT_OK || uri == null) {
            finish(call) { call.reject("Cancelled", BackupErrorCode.CANCELLED) }
            return
        }
        work(call) { cancel ->
            val size = documentSize(uri)
            val zip = (context.contentResolver.openInputStream(uri) ?: throw BackupZipException(BackupErrorCode.FILE_ERROR, "Could not open the document"))
                .use { input -> BackupZip.read(input, cancel, progressSender(), size) }
            val token = UUID.randomUUID().toString()
            opened[token] = OpenedBackup(uri, zip.items, zip.badImages)
            val problems = JSObject()
            problems.put("ignoredEntries", zip.ignoredEntries)
            problems.put("badImages", zip.badImages)
            val js = JSObject()
            js.put("token", token)
            js.put("dataJson", zip.dataJson)
            js.put("manifest", zip.manifest?.let(::manifestToJs) ?: org.json.JSONObject.NULL)
            js.put("imageCount", zip.imageCount)
            js.put("totalBytes", zip.totalBytes)
            js.put("problems", problems)
            js
        }
    }

    @PluginMethod
    fun restoreGallery(call: PluginCall) {
        val token = call.data.opt("token") as? String
        val backup = token?.let { opened[it] }
        if (backup == null) {
            call.reject("This backup is not open (pick the zip again)", BackupErrorCode.NOT_OPEN)
            return
        }
        if (!busy.compareAndSet(false, true)) {
            call.reject("Another backup task is running", BackupErrorCode.BUSY)
            return
        }
        work(call) { cancel ->
            val target = GalleryTarget(
                galleryDir = File(context.filesDir, GALLERY_DIR),
                tempDir = File(context.filesDir, TEMP_DIR),
                dirSync = AndroidDirSync,
                moveNoReplace = AndroidNoReplaceMove,
            )
            val result = (context.contentResolver.openInputStream(backup.uri) ?: throw BackupZipException(BackupErrorCode.FILE_ERROR, "Could not open the document"))
                .use { input -> BackupZip.restoreGallery(input, backup.items, target, cancel, progressSender(), backup.badImages) }
            val conflicts = JSArray()
            result.conflicts.forEach { conflicts.put(it) }
            val js = JSObject()
            js.put("added", result.added)
            js.put("skippedSame", result.skippedSame)
            js.put("conflicts", conflicts)
            js.put("failed", result.failed)
            js
        }
    }

    @PluginMethod
    fun discard(call: PluginCall) {
        val token = call.data.opt("token") as? String
        if (token != null) opened.remove(token)
        call.resolve()
    }

    @PluginMethod
    fun cancel(call: PluginCall) {
        val running = current
        running?.cancel()
        call.resolve(JSObject().put("cancelled", running != null))
    }

    // ---------------------------------------------------------------------------
    // 內部
    // ---------------------------------------------------------------------------

    private fun launch(call: PluginCall, intent: Intent, callback: String) {
        try {
            startActivityForResult(call, intent, callback)
        } catch (e: ActivityNotFoundException) {
            finish(call) { call.reject("This phone has no file picker", BackupErrorCode.FILE_ERROR) }
        } catch (e: RuntimeException) {
            finish(call) { call.reject(e.javaClass.simpleName, BackupErrorCode.UNKNOWN) }
        }
    }

    /** 回覆畫面、放掉存著的 call、可以做下一件 */
    private fun finish(call: PluginCall, reply: () -> Unit) {
        try {
            reply()
        } finally {
            current = null
            busy.set(false)
            runCatching { bridge.releaseCall(call) }
        }
    }

    /** 在背景執行緒做 [block]（帶一個新的 [Cancellation]），結果或錯誤送回畫面 */
    private fun work(call: PluginCall, block: (Cancellation) -> JSObject) {
        val cancel = Cancellation()
        current = cancel
        try {
            executor.execute {
                try {
                    val js = block(cancel)
                    finish(call) { call.resolve(js) }
                } catch (e: BackupZipException) {
                    finish(call) { call.reject(e.message ?: e.code, e.code) }
                } catch (e: OutOfMemoryError) {
                    finish(call) { call.reject("Out of memory", BackupErrorCode.TOO_LARGE) }
                } catch (e: SecurityException) {
                    finish(call) { call.reject("No permission to use the document", BackupErrorCode.FILE_ERROR) }
                } catch (e: IOException) {
                    val code = if (isNoSpace(e)) BackupErrorCode.NO_SPACE else BackupErrorCode.FILE_ERROR
                    finish(call) { call.reject(e.message ?: code, code) }
                } catch (e: Exception) {
                    finish(call) { call.reject("${e.javaClass.simpleName}: ${e.message ?: ""}".trimEnd(' ', ':'), BackupErrorCode.UNKNOWN) }
                }
            }
        } catch (e: RejectedExecutionException) {
            finish(call) { call.reject("LifeSyncBackup plugin is shutting down", BackupErrorCode.UNKNOWN) }
        }
    }

    /** 進度事件：最多每 [PROGRESS_INTERVAL_MS] 送一次，全部做完那一次一定送 */
    private fun progressSender(): (BackupProgress) -> Unit {
        var last = 0L
        return { p ->
            val now = System.currentTimeMillis()
            val complete = p.total > 0 && p.done == p.total
            if (complete || now - last >= PROGRESS_INTERVAL_MS) {
                last = now
                val js = JSObject()
                js.put("phase", p.phase)
                js.put("done", p.done)
                js.put("total", p.total)
                js.put("bytesDone", p.bytesDone)
                js.put("bytesTotal", p.bytesTotal)
                notifyListeners("progress", js)
            }
        }
    }

    private fun manifestToJs(m: BackupRules.Manifest): JSObject {
        val data = JSObject()
        data.put("bytes", m.dataBytes)
        data.put("sha256", m.dataSha256)
        val gallery = JSArray()
        for (g in m.gallery) {
            val img = JSObject()
            img.put("name", g.name)
            img.put("bytes", g.bytes)
            img.put("sha256", g.sha256)
            gallery.put(img)
        }
        val js = JSObject()
        js.put("format", BackupRules.BACKUP_FORMAT)
        js.put("version", BackupRules.BACKUP_VERSION)
        js.put("createdAt", m.createdAt)
        js.put("createdBy", m.createdBy)
        js.put("data", data)
        js.put("gallery", gallery)
        js.put("missingReferencedImages", m.missingReferencedImages)
        return js
    }

    private fun displayName(uri: Uri): String? = runCatching {
        context.contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { c ->
            if (c.moveToFirst() && !c.isNull(0)) c.getString(0) else null
        }
    }.getOrNull()

    private fun documentSize(uri: Uri): Long = runCatching {
        context.contentResolver.query(uri, arrayOf(OpenableColumns.SIZE), null, null, null)?.use { c ->
            if (c.moveToFirst() && !c.isNull(0)) c.getLong(0) else 0L
        } ?: 0L
    }.getOrDefault(0L)

    private fun invalid(message: String) = BackupZipException(BackupErrorCode.INVALID_ARGUMENT, message)

    private fun dataJson(call: PluginCall): String = call.data.opt("dataJson") as? String ?: throw invalid("dataJson must be a string")

    private fun suggestedName(call: PluginCall): String {
        val name = (call.data.opt("suggestedName") as? String)?.trim() ?: throw invalid("suggestedName must be a string")
        if (name.isEmpty() || name.length > 200 || name.contains('/') || name.contains('\\') || name.any { it.code < 0x20 }) {
            throw invalid("suggestedName is not a usable file name")
        }
        return name
    }

    private fun missingReferenced(call: PluginCall): Long = when (val v = call.data.opt("missingReferencedImages")) {
        null -> 0L
        is Number -> {
            val d = v.toDouble()
            if (d < 0 || d != Math.floor(d) || d > 9007199254740991.0) throw invalid("missingReferencedImages must be a whole number ≥ 0")
            d.toLong()
        }
        else -> throw invalid("missingReferencedImages must be a number")
    }
}

/**
 * Android 上「放進去但絕不取代」：先 `Os.link`（目的地已存在一定失敗 EEXIST）再刪掉暫存檔。
 * 檔案系統不支援硬連結時（App 的 filesDir 都支援，只是保險）退回「先看有沒有，再改名」。
 */
object AndroidNoReplaceMove : NoReplaceMove {
    override fun move(from: File, to: File): Boolean {
        try {
            Os.link(from.path, to.path)
        } catch (e: ErrnoException) {
            if (e.errno == OsConstants.EEXIST) return false
            if (to.exists()) return false
            if (!from.renameTo(to)) throw IOException("Could not move ${from.name} into place", e)
            return true
        }
        try {
            Os.remove(from.path)
        } catch (_: ErrnoException) {
            from.delete()
        }
        return true
    }
}
