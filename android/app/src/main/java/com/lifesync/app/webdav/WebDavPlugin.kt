package com.lifesync.app.webdav

import android.util.Base64
import android.util.Log
import com.getcapacitor.JSArray
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import com.lifesync.app.BuildConfig
import org.json.JSONObject
import java.io.File
import java.io.IOException
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.RejectedExecutionException

/**
 * 畫面用的 WebDAV 外掛（JS：`registerPlugin('WebDav')`，型別在 src/platform/webdavPlugin.ts）。
 *
 * - 每個方法都帶完整網址 `url`，以及 `username`、`password`（每次呼叫各自傳）。
 * - 大檔案用 App 私有資料夾裡的檔案路徑傳（`path` + `directory`：`DATA` = Filesystem 的 Directory.Data，
 *   `CACHE` = Directory.Cache），不轉成 base64 經過畫面。
 * - 成功時都回傳 `status`（HTTP 狀態碼）、`serverDate`（伺服器的 Date 標頭原文）、`serverTime`（同一個時間的毫秒數）。
 * - 失敗時 reject，`error.code` 是 [WebDavErrorCode] 的代號，`error.data` 有 `status`、`serverDate`、`serverTime`（有收到回應時）。
 * - 連線在自己的背景執行緒跑，不佔用 Capacitor 外掛共用的執行緒（下載大檔案時存檔等其他外掛不會被卡住）。
 */
@CapacitorPlugin(name = "WebDav")
class WebDavPlugin : Plugin() {
    companion object {
        private const val TAG = "LifeSyncWebDav"
        /** getText 預設最多讀 8 MB；更大的檔案用 getToFile */
        private const val DEFAULT_MAX_TEXT_BYTES = 8L * 1024 * 1024
        private const val MAX_TEXT_BYTES_LIMIT = 32L * 1024 * 1024
    }

    private lateinit var http: GuardedHttpClient
    private lateinit var dav: WebDavClient
    private val executor: ExecutorService = Executors.newFixedThreadPool(3)

    override fun load() {
        val debugLog: ((String) -> Unit)? = if (BuildConfig.DEBUG) { message -> Log.d(TAG, message) } else null
        http = GuardedHttpClient(BuildConfig.ALLOW_USER_CLOUD_HOSTS, debugLog)
        dav = WebDavClient(http)
    }

    override fun handleOnDestroy() {
        executor.shutdownNow()
        if (::http.isInitialized) http.close()
    }

    @PluginMethod
    fun list(call: PluginCall) = runInBackground(call) {
        val result = dav.list(dav.parseUrl(call.getString("url")), auth(call))
        val items = JSArray()
        result.entries.forEach { items.put(entryToJs(it)) }
        metaToJs(result.meta).put("items", items)
    }

    @PluginMethod
    fun stat(call: PluginCall) = runInBackground(call) {
        val result = dav.stat(dav.parseUrl(call.getString("url")), auth(call))
        metaToJs(result.meta).put("item", entryToJs(result.entry))
    }

    @PluginMethod
    fun mkcol(call: PluginCall) = runInBackground(call) {
        metaToJs(dav.mkcol(dav.parseUrl(call.getString("url")), auth(call)))
    }

    @PluginMethod
    fun getText(call: PluginCall) = runInBackground(call) {
        val url = dav.parseUrl(call.getString("url"))
        val encoding = encodingOf(call)
        val maxBytes = optLong(call, "maxBytes") ?: DEFAULT_MAX_TEXT_BYTES
        if (maxBytes !in 0..MAX_TEXT_BYTES_LIMIT) invalid("maxBytes must be between 0 and $MAX_TEXT_BYTES_LIMIT")
        val result = dav.getBytes(url, auth(call), maxBytes)
        val data = if (encoding == "base64") Base64.encodeToString(result.bytes, Base64.NO_WRAP) else String(result.bytes, Charsets.UTF_8)
        metaToJs(result.meta)
            .put("data", data)
            .put("size", result.bytes.size.toLong())
            .put("etag", result.etag ?: JSONObject.NULL)
            .put("lastModified", result.lastModified ?: JSONObject.NULL)
    }

    @PluginMethod
    fun getToFile(call: PluginCall) = runInBackground(call) {
        val url = dav.parseUrl(call.getString("url"))
        val target = localFile(call)
        val result = dav.getToFile(url, auth(call), target)
        metaToJs(result.meta)
            .put("bytes", result.bytes)
            .put("etag", result.etag ?: JSONObject.NULL)
            .put("lastModified", result.lastModified ?: JSONObject.NULL)
    }

    @PluginMethod
    fun putText(call: PluginCall) = runInBackground(call) {
        val url = dav.parseUrl(call.getString("url"))
        val text = call.data.opt("data") as? String ?: invalid("data must be a string")
        val bytes = if (encodingOf(call) == "base64") {
            try {
                Base64.decode(text, Base64.DEFAULT)
            } catch (e: IllegalArgumentException) {
                invalid("data is not valid base64")
            }
        } else {
            text.toByteArray(Charsets.UTF_8)
        }
        metaToJs(dav.putBytes(url, auth(call), bytes, call.getString("contentType"))).put("bytes", bytes.size.toLong())
    }

    @PluginMethod
    fun putFromFile(call: PluginCall) = runInBackground(call) {
        val url = dav.parseUrl(call.getString("url"))
        val file = localFile(call)
        val length = file.length()
        metaToJs(dav.putFile(url, auth(call), file, call.getString("contentType"))).put("bytes", length)
    }

    @PluginMethod
    fun copy(call: PluginCall) = runInBackground(call) {
        val url = dav.parseUrl(call.getString("url"))
        val destination = dav.parseUrl(call.getString("destination"), "destination")
        metaToJs(dav.copy(url, destination, overwriteOf(call), auth(call)))
    }

    @PluginMethod
    fun move(call: PluginCall) = runInBackground(call) {
        val url = dav.parseUrl(call.getString("url"))
        val destination = dav.parseUrl(call.getString("destination"), "destination")
        metaToJs(dav.move(url, destination, overwriteOf(call), auth(call)))
    }

    @PluginMethod
    fun delete(call: PluginCall) = runInBackground(call) {
        metaToJs(dav.delete(dav.parseUrl(call.getString("url")), auth(call)))
    }

    /** 在外掛自己的執行緒跑，結果或錯誤送回畫面 */
    private fun runInBackground(call: PluginCall, block: () -> JSObject) {
        try {
            executor.execute {
                try {
                    call.resolve(block())
                } catch (e: WebDavException) {
                    if (e.code == WebDavErrorCode.HOST_NOT_ALLOWED) Log.w(TAG, "blocked: ${e.message}")
                    call.reject(e.message ?: e.code, e.code, null, errorData(e))
                } catch (e: Exception) {
                    val wrapped = WebDavErrors.fromException(e)
                    call.reject(wrapped.message ?: wrapped.code, wrapped.code, null, errorData(wrapped))
                }
            }
        } catch (e: RejectedExecutionException) {
            call.reject("WebDav plugin is shutting down", WebDavErrorCode.UNKNOWN)
        }
    }

    private fun auth(call: PluginCall): DavAuth {
        val username = call.data.opt("username")
        val password = call.data.opt("password")
        if (username != null && username !is String) invalid("username must be a string")
        if (password != null && password !is String) invalid("password must be a string")
        return DavAuth(username as String?, password as String?)
    }

    private fun overwriteOf(call: PluginCall): Boolean = when (val value = call.data.opt("overwrite")) {
        null -> false
        is Boolean -> value
        else -> invalid("overwrite must be a boolean")
    }

    private fun encodingOf(call: PluginCall): String = when (val value = call.data.opt("encoding")) {
        null, "utf8" -> "utf8"
        "base64" -> "base64"
        else -> invalid("encoding must be 'utf8' or 'base64' (got $value)")
    }

    private fun optLong(call: PluginCall, name: String): Long? = when (val value = call.data.opt(name)) {
        null -> null
        is Int -> value.toLong()
        is Long -> value
        is Double -> if (value % 1.0 == 0.0) value.toLong() else invalid("$name must be an integer")
        else -> invalid("$name must be a number")
    }

    /**
     * `path` + `directory`（DATA 或 CACHE，預設 DATA）→ App 私有資料夾裡的檔案。
     * 解析後跑出那個資料夾（例如 `../`）就拒絕。
     */
    private fun localFile(call: PluginCall): File {
        val path = call.getString("path")
        if (path.isNullOrEmpty()) invalid("Missing path")
        val base = when (val directory = call.data.opt("directory") ?: "DATA") {
            "DATA" -> context.filesDir
            "CACHE" -> context.cacheDir
            else -> invalid("directory must be 'DATA' or 'CACHE' (got $directory)")
        }
        try {
            val baseDir = base.canonicalFile
            val file = File(baseDir, path).canonicalFile
            if (!file.path.startsWith(baseDir.path + File.separator)) invalid("path must stay inside the app's $base folder")
            return file
        } catch (e: IOException) {
            throw WebDavException(WebDavErrorCode.FILE_ERROR, "Could not resolve path", cause = e)
        }
    }

    private fun invalid(message: String): Nothing = throw WebDavException(WebDavErrorCode.INVALID_ARGUMENT, message)

    private fun metaToJs(meta: DavMeta): JSObject {
        val js = JSObject()
        js.put("status", meta.status)
        js.put("serverDate", meta.serverDate ?: JSONObject.NULL)
        js.put("serverTime", meta.serverTime ?: JSONObject.NULL)
        return js
    }

    private fun errorData(e: WebDavException): JSObject {
        val js = JSObject()
        js.put("status", e.status ?: JSONObject.NULL)
        js.put("serverDate", e.serverDate ?: JSONObject.NULL)
        js.put("serverTime", e.serverTime ?: JSONObject.NULL)
        return js
    }

    private fun entryToJs(entry: DavEntry): JSObject {
        val js = JSObject()
        js.put("name", entry.name)
        js.put("url", entry.url.toString())
        js.put("isDir", entry.isDir)
        js.put("size", entry.size ?: JSONObject.NULL)
        js.put("lastModified", entry.lastModified ?: JSONObject.NULL)
        js.put("etag", entry.etag ?: JSONObject.NULL)
        js.put("contentType", entry.contentType ?: JSONObject.NULL)
        return js
    }
}
