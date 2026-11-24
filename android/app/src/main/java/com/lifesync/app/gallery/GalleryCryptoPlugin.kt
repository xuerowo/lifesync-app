package com.lifesync.app.gallery

import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import org.json.JSONObject
import java.io.File
import java.io.IOException
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.RejectedExecutionException

/**
 * 畫面用的圖庫加解密外掛（JS：`registerPlugin('GalleryCrypto')`，型別在 src/platform/galleryCryptoPlugin.ts）。
 * 格式和電腦版 electron/galleryCrypto.ts 相同（見 [GalleryCrypto]）。
 *
 * - 檔案對檔案：`source`、`target` 都是 `{ path, directory }`（`DATA` = Filesystem 的 Directory.Data，
 *   `CACHE` = Directory.Cache，預設 DATA），圖片內容不經過畫面、不轉 base64。路徑跑出那個資料夾就拒絕。
 * - 每次呼叫都帶 `password`（主密碼；之後的階段改由安全儲存區提供）。
 * - 成功時回傳 `bytes`（寫出的檔案大小）和 `timings`（各步驟花的毫秒數）。
 * - 失敗時 reject，`error.code` 是 [GalleryCryptoErrorCode] 的代號；目的地不會出現半截的檔案。
 * - 在自己的背景執行緒跑（每張圖的 PBKDF2 都很花時間），可以同時送好幾張，最多 [THREADS] 張一起算。
 */
@CapacitorPlugin(name = "GalleryCrypto")
class GalleryCryptoPlugin : Plugin() {
    companion object {
        /**
         * 同時算幾張。PBKDF2 只吃 CPU，多張一起算總時間會縮短；但手機的大核不多，
         * 太多會和畫面搶 CPU、也會讓記憶體裡同時放太多張圖（每張要約 2 倍檔案大小）。
         */
        val THREADS = Runtime.getRuntime().availableProcessors().coerceIn(1, 4)
    }

    private val crypto = GalleryCrypto()
    private val executor: ExecutorService = Executors.newFixedThreadPool(THREADS)

    override fun handleOnDestroy() {
        executor.shutdownNow()
    }

    @PluginMethod
    fun encryptFile(call: PluginCall) = runInBackground(call) {
        statsToJs(crypto.encryptFile(localFile(call, "source"), localFile(call, "target"), password(call), overwrite(call)))
    }

    @PluginMethod
    fun decryptFile(call: PluginCall) = runInBackground(call) {
        statsToJs(crypto.decryptFile(localFile(call, "source"), localFile(call, "target"), password(call), overwrite(call)))
    }

    private fun runInBackground(call: PluginCall, block: () -> JSObject) {
        try {
            executor.execute {
                try {
                    call.resolve(block())
                } catch (e: GalleryCryptoException) {
                    call.reject(e.message ?: e.code, e.code)
                } catch (e: OutOfMemoryError) {
                    call.reject("Out of memory", GalleryCryptoErrorCode.TOO_LARGE)
                } catch (e: Exception) {
                    call.reject("${e.javaClass.simpleName}: ${e.message ?: ""}".trimEnd(' ', ':'), GalleryCryptoErrorCode.UNKNOWN)
                }
            }
        } catch (e: RejectedExecutionException) {
            call.reject("GalleryCrypto plugin is shutting down", GalleryCryptoErrorCode.UNKNOWN)
        }
    }

    private fun password(call: PluginCall): String =
        call.data.opt("password") as? String ?: throw invalid("password must be a string")

    private fun overwrite(call: PluginCall): Boolean = when (val value = call.data.opt("overwrite")) {
        null -> false
        is Boolean -> value
        else -> throw invalid("overwrite must be a boolean")
    }

    /** `name` 參數（`{ path, directory }`）→ App 私有資料夾裡的檔案 */
    private fun localFile(call: PluginCall, name: String): File {
        val obj = call.data.opt(name) as? JSONObject ?: throw invalid("$name must be { path, directory }")
        val path = obj.opt("path") as? String
        if (path.isNullOrEmpty()) throw invalid("$name.path is missing")
        val base = when (val directory = obj.opt("directory") ?: "DATA") {
            "DATA" -> context.filesDir
            "CACHE" -> context.cacheDir
            else -> throw invalid("$name.directory must be 'DATA' or 'CACHE' (got $directory)")
        }
        return try {
            AppStoragePath.resolveInside(base, path) ?: throw invalid("$name.path must stay inside the app's $base folder")
        } catch (e: IOException) {
            throw GalleryCryptoException(GalleryCryptoErrorCode.FILE_ERROR, "Could not resolve $name.path", e)
        }
    }

    private fun invalid(message: String) = GalleryCryptoException(GalleryCryptoErrorCode.INVALID_ARGUMENT, message)

    private fun statsToJs(stats: GalleryCryptoStats): JSObject {
        val timings = JSObject()
        timings.put("kdfMs", stats.kdfMs)
        timings.put("cipherMs", stats.cipherMs)
        timings.put("readMs", stats.readMs)
        timings.put("writeMs", stats.writeMs)
        timings.put("totalMs", stats.totalMs)
        val js = JSObject()
        js.put("bytes", stats.bytes)
        js.put("timings", timings)
        return js
    }
}

/** App 私有資料夾裡的路徑檢查（拆出來才能在電腦上測） */
object AppStoragePath {
    /**
     * [path] 接在 [base] 後面，解析掉 `..`、符號連結後必須仍在 [base] 裡面（不能是 [base] 本身），否則回傳 null。
     * @throws IOException 解析路徑失敗
     */
    fun resolveInside(base: File, path: String): File? {
        if (path.isEmpty() || path.contains('\u0000')) return null
        val baseDir = base.canonicalFile
        val file = File(baseDir, path).canonicalFile
        return if (file.path.startsWith(baseDir.path + File.separator)) file else null
    }
}
