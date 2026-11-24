package com.lifesync.app.webdav

import java.io.IOException
import java.io.InterruptedIOException
import java.net.SocketTimeoutException
import java.net.UnknownServiceException
import javax.net.ssl.SSLException

/**
 * 外掛回給畫面的錯誤代號（畫面用 error.code 判斷，不要比對訊息文字）。
 * 新增時也要更新 src/platform/webdavPlugin.ts 的 WebDavErrorCode。
 */
object WebDavErrorCode {
    /** 參數不對（缺少、格式錯、網址裡帶帳號密碼、檔案路徑跑出 App 的資料夾） */
    const val INVALID_ARGUMENT = "INVALID_ARGUMENT"
    /** 這個版本不准連這個主機（測試版只准本機測試伺服器），請求沒有送出 */
    const val HOST_NOT_ALLOWED = "HOST_NOT_ALLOWED"
    /** 這個版本不准用 http 明碼連這個主機（正式版只准 https） */
    const val CLEARTEXT_NOT_ALLOWED = "CLEARTEXT_NOT_ALLOWED"
    /** 401：帳號或密碼錯 */
    const val AUTH_FAILED = "AUTH_FAILED"
    /** 403 */
    const val FORBIDDEN = "FORBIDDEN"
    /** 404、410 */
    const val NOT_FOUND = "NOT_FOUND"
    /** MKCOL 回 405：資料夾（或同名檔案）已經存在 */
    const val ALREADY_EXISTS = "ALREADY_EXISTS"
    /** 409：通常是上層資料夾不存在 */
    const val CONFLICT = "CONFLICT"
    /** 412：例如 COPY、MOVE 用 overwrite: false 但目的地已經有檔案 */
    const val PRECONDITION_FAILED = "PRECONDITION_FAILED"
    /** 423 */
    const val LOCKED = "LOCKED"
    /** 405（MKCOL 以外）、501：伺服器不支援這個動作（例如不支援 COPY、MOVE） */
    const val UNSUPPORTED_METHOD = "UNSUPPORTED_METHOD"
    /** 413，或下載的檔案超過 maxBytes */
    const val TOO_LARGE = "TOO_LARGE"
    /** 507：雲端空間不夠 */
    const val INSUFFICIENT_STORAGE = "INSUFFICIENT_STORAGE"
    /** 429：要求太頻繁 */
    const val RATE_LIMITED = "RATE_LIMITED"
    /** 3xx：伺服器要求轉到別的網址（不自動跟隨） */
    const val REDIRECT = "REDIRECT"
    /** DELETE、COPY、MOVE 回 207：資料夾裡有部分項目失敗 */
    const val PARTIAL_FAILURE = "PARTIAL_FAILURE"
    /** 其他 4xx */
    const val HTTP_ERROR = "HTTP_ERROR"
    /** 5xx */
    const val SERVER_ERROR = "SERVER_ERROR"
    /** 伺服器的回應看不懂（例如 PROPFIND 的 XML 格式不對） */
    const val BAD_RESPONSE = "BAD_RESPONSE"
    /** 連不上（伺服器沒開、網路不通、連線逾時）、連線中斷、找不到主機 */
    const val NETWORK = "NETWORK"
    /** 連上了但伺服器太久沒回應（讀寫逾時）；連不上的逾時算 NETWORK */
    const val TIMEOUT = "TIMEOUT"
    /** https 憑證或加密連線有問題 */
    const val TLS_ERROR = "TLS_ERROR"
    /** 讀寫手機上的檔案失敗 */
    const val FILE_ERROR = "FILE_ERROR"
    /** 其他沒料到的錯誤 */
    const val UNKNOWN = "UNKNOWN"
}

/**
 * 外掛的錯誤。[status]、[serverDate]、[serverTime] 在有收到伺服器回應時才有值。
 */
class WebDavException(
    val code: String,
    message: String,
    val status: Int? = null,
    val serverDate: String? = null,
    val serverTime: Long? = null,
    cause: Throwable? = null,
) : Exception(message, cause)

/** WebDAV 的動作，用來決定同一個狀態碼代表什麼 */
enum class DavOperation { LIST, MKCOL, GET, PUT, COPY, MOVE, DELETE }

object WebDavErrors {
    /** 不成功的 HTTP 狀態碼 → 錯誤代號 */
    fun codeForStatus(status: Int, operation: DavOperation): String = when {
        status == 207 -> WebDavErrorCode.PARTIAL_FAILURE
        status in 300..399 -> WebDavErrorCode.REDIRECT
        status == 401 -> WebDavErrorCode.AUTH_FAILED
        status == 403 -> WebDavErrorCode.FORBIDDEN
        status == 404 || status == 410 -> WebDavErrorCode.NOT_FOUND
        status == 405 && operation == DavOperation.MKCOL -> WebDavErrorCode.ALREADY_EXISTS
        status == 405 || status == 501 -> WebDavErrorCode.UNSUPPORTED_METHOD
        status == 409 -> WebDavErrorCode.CONFLICT
        status == 412 -> WebDavErrorCode.PRECONDITION_FAILED
        status == 413 -> WebDavErrorCode.TOO_LARGE
        status == 423 -> WebDavErrorCode.LOCKED
        status == 429 -> WebDavErrorCode.RATE_LIMITED
        status == 507 -> WebDavErrorCode.INSUFFICIENT_STORAGE
        status in 400..499 -> WebDavErrorCode.HTTP_ERROR
        status >= 500 -> WebDavErrorCode.SERVER_ERROR
        else -> WebDavErrorCode.BAD_RESPONSE
    }

    /** 連線過程的例外 → 錯誤代號（讀寫手機檔案的錯誤不經過這裡，呼叫端自己轉成 FILE_ERROR） */
    fun fromException(e: Throwable): WebDavException {
        if (e is WebDavException) return e
        val code = when {
            e is HostNotAllowedException -> WebDavErrorCode.HOST_NOT_ALLOWED
            e is ConnectFailedException -> WebDavErrorCode.NETWORK
            e is SocketTimeoutException -> WebDavErrorCode.TIMEOUT
            // OkHttp 整個請求的時間上限到了是丟 InterruptedIOException("timeout")
            e is InterruptedIOException && e.message == "timeout" -> WebDavErrorCode.TIMEOUT
            // Android 的 network security config 不准明碼時，OkHttp 丟 UnknownServiceException("CLEARTEXT communication ... not permitted")
            e is UnknownServiceException && e.message?.contains("CLEARTEXT", ignoreCase = true) == true ->
                WebDavErrorCode.CLEARTEXT_NOT_ALLOWED
            e is SSLException -> WebDavErrorCode.TLS_ERROR
            e is IOException -> WebDavErrorCode.NETWORK
            else -> WebDavErrorCode.UNKNOWN
        }
        val message = when (code) {
            WebDavErrorCode.HOST_NOT_ALLOWED -> e.message ?: "Host not allowed"
            else -> "${e.javaClass.simpleName}: ${e.message ?: ""}".trimEnd(' ', ':')
        }
        return WebDavException(code, message, cause = e)
    }
}
