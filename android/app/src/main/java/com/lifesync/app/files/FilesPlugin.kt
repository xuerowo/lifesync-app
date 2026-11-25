package com.lifesync.app.files

import android.system.ErrnoException
import android.system.Os
import android.system.OsConstants
import com.getcapacitor.JSArray
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import java.io.File
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.RejectedExecutionException

/**
 * 畫面用的耐久檔案外掛（JS：`registerPlugin('LifeSyncFiles')`，型別在 src/platform/filesPlugin.ts）。
 * 取代第 0 階段用 @capacitor/filesystem 的存檔：那邊的改名不是原子的（手機版第 0 階段結果第 1 部分問題 1）。
 *
 * - `root`：`'data'` = App 的 filesDir（存檔、備份、存檔點；和 @capacitor/filesystem 的 Directory.Data 同一個資料夾），
 *   `'identity'` = noBackupFilesDir（這台裝置的同步身分；分開放，任何備份都帶不走它）。
 *   `'identity'` 裡的 `secure/` 保留給雲端設定的安全儲存區（secure/SecureStore.kt），這個外掛碰不到。
 * - 路徑規則、寫入方式見 [DurableFiles]。
 * - 所有呼叫在同一條背景執行緒依序執行（先送的先做完），不佔用 Capacitor 外掛共用的執行緒。
 *   外掛載入時先刪掉前一次留下的暫存檔，這一步也排在同一條執行緒的第一個。
 * - 失敗時 reject，`error.code` 是 [FilesErrorCode] 的代號。
 * - 不記錄檔案內容（錯誤訊息只有路徑）。
 */
@CapacitorPlugin(name = "LifeSyncFiles")
class FilesPlugin : Plugin() {
    companion object {
        /** identity 根資料夾裡保留給安全儲存區的資料夾（和 secure/SecureStore.kt 一致） */
        const val SECURE_DIR = "secure"
    }

    private val executor: ExecutorService = Executors.newSingleThreadExecutor()
    private lateinit var roots: Map<String, DurableFiles>

    override fun load() {
        roots = mapOf(
            "data" to DurableFiles(context.filesDir, AndroidDirSync),
            "identity" to DurableFiles(context.noBackupFilesDir, AndroidDirSync, reservedTopLevel = setOf(SECURE_DIR)),
        )
        val all = roots.values.toList()
        try {
            executor.execute { all.forEach { runCatching { it.deleteStaleTempFiles() } } }
        } catch (_: RejectedExecutionException) {
            // 外掛正在關閉
        }
    }

    override fun handleOnDestroy() {
        executor.shutdown()
    }

    @PluginMethod
    fun list(call: PluginCall) = run(call) {
        val entries = JSArray()
        root(call).list(optString(call, "dir") ?: "").forEach { entry ->
            val js = JSObject()
            js.put("name", entry.name)
            js.put("size", entry.size)
            js.put("modifiedMs", entry.modifiedMs)
            entries.put(js)
        }
        JSObject().put("entries", entries)
    }

    @PluginMethod
    fun readText(call: PluginCall) = run(call) {
        JSObject().put("text", root(call).readText(path(call, "path")))
    }

    @PluginMethod
    fun readBase64(call: PluginCall) = run(call) {
        JSObject().put("data", Base64Codec.encode(root(call).readBytes(path(call, "path"))))
    }

    @PluginMethod
    fun writeText(call: PluginCall) = run(call) {
        root(call).writeText(path(call, "path"), stringArg(call, "text"))
        JSObject()
    }

    @PluginMethod
    fun writeBase64(call: PluginCall) = run(call) {
        val bytes = try {
            Base64Codec.decode(data(call))
        } catch (e: IllegalArgumentException) {
            throw DurableFilesException(FilesErrorCode.INVALID_ARGUMENT, "data is not valid base64")
        }
        root(call).writeBytes(path(call, "path"), bytes)
        JSObject()
    }

    @PluginMethod
    fun copy(call: PluginCall) = run(call) {
        root(call).copy(path(call, "from"), path(call, "to"))
        JSObject()
    }

    @PluginMethod
    fun rename(call: PluginCall) = run(call) {
        root(call).rename(path(call, "from"), path(call, "to"))
        JSObject()
    }

    @PluginMethod
    fun delete(call: PluginCall) = run(call) {
        JSObject().put("existed", root(call).delete(path(call, "path")))
    }

    /** 排進外掛自己的執行緒（依序執行），結果或錯誤送回畫面 */
    private fun run(call: PluginCall, block: () -> JSObject) {
        try {
            executor.execute {
                try {
                    call.resolve(block())
                } catch (e: DurableFilesException) {
                    call.reject(e.message ?: e.code, e.code)
                } catch (e: OutOfMemoryError) {
                    call.reject("Out of memory", FilesErrorCode.IO_ERROR)
                } catch (e: Exception) {
                    call.reject(e.javaClass.simpleName, FilesErrorCode.IO_ERROR)
                }
            }
        } catch (e: RejectedExecutionException) {
            call.reject("LifeSyncFiles plugin is shutting down", FilesErrorCode.IO_ERROR)
        }
    }

    private fun root(call: PluginCall): DurableFiles {
        val name = call.data.opt("root")
        return roots[name] ?: throw DurableFilesException(FilesErrorCode.INVALID_ARGUMENT, "root must be 'data' or 'identity' (got $name)")
    }

    private fun optString(call: PluginCall, name: String): String? = when (val value = call.data.opt(name)) {
        null -> null
        is String -> value
        else -> throw DurableFilesException(FilesErrorCode.INVALID_ARGUMENT, "$name must be a string")
    }

    private fun path(call: PluginCall, name: String): String =
        optString(call, name) ?: throw DurableFilesException(FilesErrorCode.INVALID_ARGUMENT, "$name is missing")

    private fun data(call: PluginCall): String = stringArg(call, "data")

    /** 文字參數（writeText 的 text、writeBase64 的 data）；不是字串就 INVALID_ARGUMENT */
    private fun stringArg(call: PluginCall, name: String): String =
        call.data.opt(name) as? String ?: throw DurableFilesException(FilesErrorCode.INVALID_ARGUMENT, "$name must be a string")
}

/** Android 上把資料夾寫到磁碟：用唯讀開啟資料夾再 fsync（java.io 沒辦法開資料夾） */
object AndroidDirSync : DirSync {
    override fun sync(dir: File) {
        val fd = try {
            Os.open(dir.path, OsConstants.O_RDONLY, 0)
        } catch (_: ErrnoException) {
            return
        }
        try {
            Os.fsync(fd)
        } catch (_: ErrnoException) {
            // 盡力而為
        } finally {
            try {
                Os.close(fd)
            } catch (_: ErrnoException) {
            }
        }
    }
}
