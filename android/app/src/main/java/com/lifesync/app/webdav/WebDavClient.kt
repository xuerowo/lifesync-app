package com.lifesync.app.webdav

import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.RequestBody.Companion.asRequestBody
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import java.io.File
import java.io.FileOutputStream
import java.io.IOException

/** 帳號密碼（每次呼叫各自傳；之後的階段改由安全儲存區提供） */
data class DavAuth(val username: String?, val password: String?)

/** 每個成功的回應都有：HTTP 狀態碼和伺服器的 Date 標頭（用來比對手機時間準不準） */
data class DavMeta(val status: Int, val serverDate: String?, val serverTime: Long?)

data class DavListResult(val entries: List<DavEntry>, val meta: DavMeta)
data class DavStatResult(val entry: DavEntry, val meta: DavMeta)
class DavBytesResult(val bytes: ByteArray, val etag: String?, val lastModified: Long?, val meta: DavMeta)
data class DavFileResult(val bytes: Long, val etag: String?, val lastModified: Long?, val meta: DavMeta)

/**
 * WebDAV 的各個動作。只透過 [GuardedHttpClient] 連線；所有方法都是同步的，要在背景執行緒呼叫。
 * 失敗一律丟 [WebDavException]（代號見 [WebDavErrorCode]）。
 */
class WebDavClient(private val http: GuardedHttpClient) {
    companion object {
        private val OCTET_STREAM = "application/octet-stream".toMediaType()
        private val XML = "application/xml; charset=utf-8".toMediaType()
        private const val BUFFER_SIZE = 64 * 1024
    }

    /**
     * 畫面傳來的網址字串 → [HttpUrl]。先做連線對象檢查（HOST_NOT_ALLOWED），再檢查其他格式問題（INVALID_ARGUMENT）。
     * 網址裡不准帶帳號密碼（`http://user:pass@host/`）：帳號密碼一律用 username、password 參數傳。
     */
    fun parseUrl(raw: String?, field: String = "url"): HttpUrl {
        if (raw.isNullOrBlank()) throw WebDavException(WebDavErrorCode.INVALID_ARGUMENT, "Missing $field")
        val url = raw.trim().toHttpUrlOrNull()
            ?: throw WebDavException(WebDavErrorCode.INVALID_ARGUMENT, "$field must be an absolute http(s) URL")
        try {
            http.checkAllowed(url)
        } catch (e: HostNotAllowedException) {
            throw WebDavErrors.fromException(e)
        }
        if (url.username.isNotEmpty() || url.password.isNotEmpty()) {
            throw WebDavException(WebDavErrorCode.INVALID_ARGUMENT, "$field must not contain a username or password")
        }
        if (url.fragment != null) throw WebDavException(WebDavErrorCode.INVALID_ARGUMENT, "$field must not contain a #fragment")
        return url
    }

    /** 資料夾裡的項目（PROPFIND Depth 1，不含資料夾本身） */
    fun list(url: HttpUrl, auth: DavAuth): DavListResult {
        val (entries, meta) = propfind(url, auth, depth = "1")
        return DavListResult(entries.filter { !it.isSelf }, meta)
    }

    /** 單一檔案或資料夾的資訊（PROPFIND Depth 0）；不存在時丟 NOT_FOUND */
    fun stat(url: HttpUrl, auth: DavAuth): DavStatResult {
        val (entries, meta) = propfind(url, auth, depth = "0")
        val entry = entries.firstOrNull { it.isSelf } ?: entries.firstOrNull()
            ?: throw WebDavException(WebDavErrorCode.BAD_RESPONSE, "PROPFIND returned no entries", meta.status, meta.serverDate, meta.serverTime)
        return DavStatResult(entry, meta)
    }

    private fun propfind(url: HttpUrl, auth: DavAuth, depth: String): Pair<List<DavEntry>, DavMeta> =
        send(DavOperation.LIST, HttpRequest(
            method = "PROPFIND",
            url = url,
            headers = mapOf("Depth" to depth),
            body = PropfindParser.REQUEST_BODY.toRequestBody(XML),
            username = auth.username,
            password = auth.password,
        )) { response, meta ->
            val xml = readBodyText(response, meta)
            try {
                PropfindParser.parse(xml, url) to meta
            } catch (e: WebDavException) {
                throw WebDavException(e.code, e.message ?: "", meta.status, meta.serverDate, meta.serverTime, e)
            }
        }

    /** 建立資料夾；已經存在時丟 ALREADY_EXISTS，上層不存在時丟 CONFLICT */
    fun mkcol(url: HttpUrl, auth: DavAuth): DavMeta =
        send(DavOperation.MKCOL, HttpRequest("MKCOL", url, username = auth.username, password = auth.password)) { _, meta -> meta }

    /** 下載小檔案到記憶體；超過 [maxBytes] 丟 TOO_LARGE */
    fun getBytes(url: HttpUrl, auth: DavAuth, maxBytes: Long): DavBytesResult =
        send(DavOperation.GET, HttpRequest("GET", url, username = auth.username, password = auth.password)) { response, meta ->
            val body = response.body
            val declared = body.contentLength()
            if (declared > maxBytes) {
                throw WebDavException(WebDavErrorCode.TOO_LARGE, "File is $declared bytes, more than maxBytes ($maxBytes)", meta.status, meta.serverDate, meta.serverTime)
            }
            val out = java.io.ByteArrayOutputStream(if (declared in 0..maxBytes) declared.toInt() else 8192)
            val buffer = ByteArray(BUFFER_SIZE)
            body.byteStream().use { input ->
                while (true) {
                    val n = networkRead(input, buffer, meta)
                    if (n < 0) break
                    if (out.size().toLong() + n > maxBytes) {
                        throw WebDavException(WebDavErrorCode.TOO_LARGE, "File is more than maxBytes ($maxBytes)", meta.status, meta.serverDate, meta.serverTime)
                    }
                    out.write(buffer, 0, n)
                }
            }
            DavBytesResult(out.toByteArray(), response.header("ETag"), lastModifiedOf(response), meta)
        }

    /**
     * 下載到檔案：先寫到同一個資料夾的 `<檔名>.part`，完整收到、寫進儲存裝置後才改成正式檔名，
     * 所以下載到一半失敗時，原本的檔案不受影響，也不會留下不完整的檔案。
     */
    fun getToFile(url: HttpUrl, auth: DavAuth, target: File): DavFileResult =
        send(DavOperation.GET, HttpRequest("GET", url, username = auth.username, password = auth.password)) { response, meta ->
            val part = File(target.parentFile, target.name + ".part")
            var written = 0L
            try {
                fileOp { target.parentFile?.mkdirs() }
                val output = fileOp { FileOutputStream(part) }
                output.use { out ->
                    val buffer = ByteArray(BUFFER_SIZE)
                    response.body.byteStream().use { input ->
                        while (true) {
                            val n = networkRead(input, buffer, meta)
                            if (n < 0) break
                            fileOp { out.write(buffer, 0, n) }
                            written += n
                        }
                    }
                    fileOp { out.fd.sync() }
                }
                val declared = response.body.contentLength()
                if (declared >= 0 && declared != written) {
                    throw WebDavException(WebDavErrorCode.NETWORK, "Download ended early ($written of $declared bytes)", meta.status, meta.serverDate, meta.serverTime)
                }
                fileOp { replaceFile(part, target) }
            } catch (e: Throwable) {
                part.delete()
                throw e
            }
            DavFileResult(written, response.header("ETag"), lastModifiedOf(response), meta)
        }

    /** 上傳（取代既有檔案）；上層資料夾不存在時丟 CONFLICT */
    fun putBytes(url: HttpUrl, auth: DavAuth, bytes: ByteArray, contentType: String?): DavMeta =
        put(url, auth, bytes.toRequestBody(mediaType(contentType)))

    /** 從檔案上傳：直接從檔案串流送出，不整個讀進記憶體 */
    fun putFile(url: HttpUrl, auth: DavAuth, file: File, contentType: String?): DavMeta {
        if (!file.isFile) throw WebDavException(WebDavErrorCode.FILE_ERROR, "Local file not found: ${file.name}")
        return put(url, auth, file.asRequestBody(mediaType(contentType)))
    }

    private fun put(url: HttpUrl, auth: DavAuth, body: okhttp3.RequestBody): DavMeta =
        send(DavOperation.PUT, HttpRequest("PUT", url, body = body, username = auth.username, password = auth.password)) { _, meta -> meta }

    /** 伺服器端複製；overwrite = false 且目的地已存在時丟 PRECONDITION_FAILED，不支援時丟 UNSUPPORTED_METHOD */
    fun copy(url: HttpUrl, destination: HttpUrl, overwrite: Boolean, auth: DavAuth): DavMeta =
        copyOrMove("COPY", DavOperation.COPY, url, destination, overwrite, auth)

    /** 伺服器端搬移／改名；錯誤同 [copy] */
    fun move(url: HttpUrl, destination: HttpUrl, overwrite: Boolean, auth: DavAuth): DavMeta =
        copyOrMove("MOVE", DavOperation.MOVE, url, destination, overwrite, auth)

    private fun copyOrMove(method: String, operation: DavOperation, url: HttpUrl, destination: HttpUrl, overwrite: Boolean, auth: DavAuth): DavMeta =
        send(operation, HttpRequest(
            method = method,
            url = url,
            // 一律明確送出 Overwrite（WebDAV 沒送時預設是 T，會蓋掉目的地）
            headers = mapOf("Overwrite" to if (overwrite) "T" else "F"),
            destination = destination,
            username = auth.username,
            password = auth.password,
        )) { _, meta -> meta }

    /** 刪除檔案或資料夾；不存在時丟 NOT_FOUND */
    fun delete(url: HttpUrl, auth: DavAuth): DavMeta =
        send(DavOperation.DELETE, HttpRequest("DELETE", url, username = auth.username, password = auth.password)) { _, meta -> meta }

    /** 送出請求；2xx 交給 [onSuccess]（DELETE、COPY、MOVE 的 207 算部分失敗），其他轉成錯誤 */
    private fun <T> send(operation: DavOperation, request: HttpRequest, onSuccess: (Response, DavMeta) -> T): T {
        val response = try {
            http.execute(request)
        } catch (e: IOException) {
            throw WebDavErrors.fromException(e)
        }
        response.use {
            val meta = DavMeta(
                status = response.code,
                serverDate = response.header("Date"),
                serverTime = response.headers.getDate("Date")?.time,
            )
            val partial = response.code == 207 && operation in setOf(DavOperation.DELETE, DavOperation.COPY, DavOperation.MOVE)
            if (response.code !in 200..299 || partial) {
                throw WebDavException(
                    WebDavErrors.codeForStatus(response.code, operation),
                    "${request.method} failed with HTTP ${response.code}",
                    meta.status, meta.serverDate, meta.serverTime,
                )
            }
            return onSuccess(response, meta)
        }
    }

    private fun readBodyText(response: Response, meta: DavMeta): String = try {
        response.body.string()
    } catch (e: IOException) {
        throw withMeta(WebDavErrors.fromException(e), meta)
    }

    private fun networkRead(input: java.io.InputStream, buffer: ByteArray, meta: DavMeta): Int = try {
        input.read(buffer)
    } catch (e: IOException) {
        throw withMeta(WebDavErrors.fromException(e), meta)
    }

    private fun withMeta(e: WebDavException, meta: DavMeta) =
        WebDavException(e.code, e.message ?: "", meta.status, meta.serverDate, meta.serverTime, e.cause)

    /** 讀寫手機檔案的錯誤一律是 FILE_ERROR（和網路錯誤分開） */
    private inline fun <T> fileOp(block: () -> T): T = try {
        block()
    } catch (e: IOException) {
        throw WebDavException(WebDavErrorCode.FILE_ERROR, "${e.javaClass.simpleName}: ${e.message ?: ""}", cause = e)
    }

    /** 換成正式檔名。Android（Linux）的 rename 會直接、完整地取代舊檔；在電腦上跑單元測試（Windows）時舊檔要先刪 */
    private fun replaceFile(from: File, to: File) {
        if (from.renameTo(to)) return
        if (to.exists() && to.delete() && from.renameTo(to)) return
        throw IOException("Could not rename ${from.name} to ${to.name}")
    }

    private fun lastModifiedOf(response: Response): Long? = response.headers.getDate("Last-Modified")?.time

    private fun mediaType(contentType: String?) =
        contentType?.let { runCatching { it.toMediaType() }.getOrNull() } ?: OCTET_STREAM
}
