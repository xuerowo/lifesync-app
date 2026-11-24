package com.lifesync.app.webdav

import okhttp3.HttpUrl
import java.io.IOException

/** 連線對象不被允許：請求沒有送出 */
class HostNotAllowedException(message: String) : IOException(message)

/**
 * 連線對象防護（手機同步設計第 8 節）。
 *
 * 測試用的版本（BuildConfig.ALLOW_USER_CLOUD_HOSTS = false：dev 的所有版本、prod 的 debug 版）
 * 只准連本機測試伺服器：`localhost`、`127.0.0.1`，以及私人網段 `10.*`（含模擬器連電腦用的 10.0.2.2）、
 * `172.16.*`～`172.31.*`、`192.168.*`。其他一律拒絕、不送出。
 *
 * 檢查的是 OkHttp 解析過的 [HttpUrl.host]，也就是 OkHttp 真正會連的主機，而不是對原始字串做比對，
 * 所以 `http://10.0.2.2@evil.com/`（主機其實是 evil.com）、`http://evil.com\@10.0.2.2/` 這類寫法騙不過。
 * 主機只接受完全照標準寫的形式：
 * - IPv4 只接受四段十進位、沒有多餘的 0（`010.0.0.1` 在某些系統會被當成八進位）；
 *   `167772674`、`0xa.0.2.2`、`10.0.2.2.`（結尾多一點）、`10.0.2.2.evil.com` 都不算。
 * - IPv6（包括 `::1`、`::ffff:10.0.2.2`）一律不准。
 * - 名稱只准 `localhost`（OkHttp 已轉成小寫，所以 `LOCALHOST` 也算）。
 */
object ConnectionGuard {
    private val IPV4 = Regex("^(0|[1-9][0-9]{0,2})\\.(0|[1-9][0-9]{0,2})\\.(0|[1-9][0-9]{0,2})\\.(0|[1-9][0-9]{0,2})$")

    /** host 是不是測試版准連的主機；host 要是 [HttpUrl.host] 的值 */
    fun isAllowedTestHost(host: String): Boolean {
        if (host == "localhost") return true
        val octets = parseIpv4(host) ?: return false
        val (a, b) = octets
        return when {
            octets.contentEquals(intArrayOf(127, 0, 0, 1)) -> true
            a == 10 -> true
            a == 172 && b in 16..31 -> true
            a == 192 && b == 168 -> true
            else -> false
        }
    }

    /** 標準寫法的 IPv4（四段十進位、每段 0～255、沒有多餘的 0）；不是的話回傳 null */
    fun parseIpv4(host: String): IntArray? {
        val match = IPV4.matchEntire(host) ?: return null
        val octets = IntArray(4) { match.groupValues[it + 1].toInt() }
        return if (octets.all { it in 0..255 }) octets else null
    }

    /**
     * 送出前的檢查；不通過就丟 [HostNotAllowedException]。
     * @param destination COPY、MOVE 的 Destination：一律要和 [url] 同一個伺服器（協定、主機、連接埠都相同），
     *   不管是不是測試版（WebDAV 本來就不支援跨伺服器複製，跨過去只可能是寫錯或被騙）。
     * @param allowUserHosts BuildConfig.ALLOW_USER_CLOUD_HOSTS
     */
    fun check(url: HttpUrl, destination: HttpUrl?, allowUserHosts: Boolean) {
        if (!allowUserHosts && !isAllowedTestHost(url.host)) {
            throw HostNotAllowedException("Host not allowed in this build: ${url.host}")
        }
        if (destination != null) {
            if (destination.scheme != url.scheme || destination.host != url.host || destination.port != url.port) {
                throw HostNotAllowedException("Destination must be on the same server as the request: ${destination.host}")
            }
            if (!allowUserHosts && !isAllowedTestHost(destination.host)) {
                throw HostNotAllowedException("Destination host not allowed in this build: ${destination.host}")
            }
        }
    }
}
