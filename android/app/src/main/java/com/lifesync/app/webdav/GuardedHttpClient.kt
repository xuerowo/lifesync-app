package com.lifesync.app.webdav

import okhttp3.Call
import okhttp3.Connection
import okhttp3.Credentials
import okhttp3.Dns
import okhttp3.EventListener
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.Interceptor
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody
import okhttp3.Response
import java.io.IOException
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.Proxy
import java.net.SocketTimeoutException
import java.net.UnknownHostException
import java.util.concurrent.TimeUnit
import javax.net.SocketFactory

/**
 * 還沒連上伺服器就失敗（包括「連線逾時」）。和「連上了但伺服器不回應」的逾時分開：
 * 前者是連不到（伺服器沒開、網路不通），後者才是伺服器太慢。
 * 模擬器連電腦上沒在跑的連接埠時不會被立刻拒絕，而是等到連線逾時，所以一定要靠這個區分。
 */
class ConnectFailedException(message: String, cause: IOException) : IOException(message, cause)

/** 一個要送出的請求。Authorization、Destination 只能用專屬欄位給，不能放在 [headers] 裡。 */
class HttpRequest(
    val method: String,
    val url: HttpUrl,
    val headers: Map<String, String> = emptyMap(),
    val body: RequestBody? = null,
    /** COPY、MOVE 的目的地 */
    val destination: HttpUrl? = null,
    val username: String? = null,
    val password: String? = null,
)

/**
 * 整個 App 唯一建立 OkHttp 連線的地方（tests/androidHttpGuard.test.ts 會檢查其他檔案沒有建立）。
 * 所有對外連線都經過這裡的連線對象防護（[ConnectionGuard]）：
 * - 送出前檢查網址和 Destination；不通過就丟 [HostNotAllowedException]，請求完全沒有送出（連 DNS 查詢都沒有）。
 * - OkHttp 內部的攔截器再檢查一次（萬一以後有人繞過 [execute]）。
 * - 測試版不用系統的 Proxy，DNS 只認得 `localhost`（IP 寫死的網址 OkHttp 本來就不查 DNS）。
 * - 不自動跟隨重新導向（3xx 原樣回傳給呼叫端，由它當成錯誤）。
 *
 * @param allowUserHosts BuildConfig.ALLOW_USER_CLOUD_HOSTS；false 時只准連本機測試伺服器
 * @param debugLog debug 版傳 Log.d：記下每次連線的方法和主機（不含路徑、帳號密碼），用來確認被擋的請求真的沒送出
 * @param socketFactory 只給單元測試模擬連線失敗用
 */
class GuardedHttpClient(
    private val allowUserHosts: Boolean,
    private val debugLog: ((String) -> Unit)? = null,
    connectTimeoutMs: Long = 15_000,
    readTimeoutMs: Long = 60_000,
    writeTimeoutMs: Long = 60_000,
    socketFactory: SocketFactory? = null,
) {
    private val client: OkHttpClient = OkHttpClient.Builder()
        .followRedirects(false)
        .followSslRedirects(false)
        .connectTimeout(connectTimeoutMs, TimeUnit.MILLISECONDS)
        .readTimeout(readTimeoutMs, TimeUnit.MILLISECONDS)
        .writeTimeout(writeTimeoutMs, TimeUnit.MILLISECONDS)
        .addInterceptor(GuardInterceptor(allowUserHosts))
        .apply {
            if (!allowUserHosts) {
                proxy(Proxy.NO_PROXY)
                dns(TestHostDns)
            }
            if (socketFactory != null) socketFactory(socketFactory)
            eventListenerFactory { call -> CallListener(call.request().tag(CallState::class.java), debugLog) }
        }
        .build()

    /** 只檢查、不送出（呼叫端在做其他事之前先確認網址可以用） */
    fun checkAllowed(url: HttpUrl, destination: HttpUrl? = null) {
        try {
            ConnectionGuard.check(url, destination, allowUserHosts)
        } catch (e: HostNotAllowedException) {
            debugLog?.invoke("blocked before sending: ${e.message}")
            throw e
        }
    }

    /** 同步送出（呼叫端要在背景執行緒呼叫）；回傳的 [Response] 用完要關閉 */
    fun execute(request: HttpRequest): Response {
        checkAllowed(request.url, request.destination)
        val builder = Request.Builder().url(request.url).method(request.method, request.body)
        for ((name, value) in request.headers) {
            require(!name.equals("Authorization", true) && !name.equals("Destination", true) && !name.equals("Host", true)) {
                "Header $name must not be set directly"
            }
            builder.header(name, value)
        }
        request.destination?.let { builder.header("Destination", it.toString()) }
        if (request.username != null) {
            builder.header("Authorization", Credentials.basic(request.username, request.password ?: "", Charsets.UTF_8))
        }
        val state = CallState()
        builder.tag(CallState::class.java, state)
        try {
            return client.newCall(builder.build()).execute()
        } catch (e: SocketTimeoutException) {
            if (!state.connected) throw ConnectFailedException("Could not connect to ${request.url.host}:${request.url.port} (timed out)", e)
            throw e
        }
    }

    /** 外掛關閉時釋放連線 */
    fun close() {
        client.dispatcher.executorService.shutdown()
        client.connectionPool.evictAll()
    }

    private class GuardInterceptor(private val allowUserHosts: Boolean) : Interceptor {
        override fun intercept(chain: Interceptor.Chain): Response {
            val request = chain.request()
            val destinationHeader = request.header("Destination")
            val destination = destinationHeader?.let {
                it.toHttpUrlOrNull() ?: throw HostNotAllowedException("Destination is not an absolute http(s) URL")
            }
            ConnectionGuard.check(request.url, destination, allowUserHosts)
            return chain.proceed(request)
        }
    }

    /** 測試版的 DNS：只認得 localhost，其他名稱一律查不到（正常情況下早就被 [ConnectionGuard] 擋掉了） */
    private object TestHostDns : Dns {
        override fun lookup(hostname: String): List<InetAddress> {
            if (hostname == "localhost") return listOf(InetAddress.getByAddress("localhost", byteArrayOf(127, 0, 0, 1)))
            val octets = ConnectionGuard.parseIpv4(hostname)
            if (octets != null && ConnectionGuard.isAllowedTestHost(hostname)) {
                return listOf(InetAddress.getByAddress(hostname, ByteArray(4) { octets[it].toByte() }))
            }
            throw UnknownHostException("$hostname is not allowed in this build")
        }
    }

    /** 每個請求的狀態：有沒有連上伺服器 */
    private class CallState {
        @Volatile
        var connected = false
    }

    /** 記下有沒有連上伺服器；debug 版另外記 log */
    private class CallListener(private val state: CallState?, private val log: ((String) -> Unit)?) : EventListener() {
        override fun connectionAcquired(call: Call, connection: Connection) {
            state?.connected = true
        }

        override fun callStart(call: Call) {
            val url = call.request().url
            log?.invoke("callStart ${call.request().method} ${url.host}:${url.port}")
        }

        override fun dnsStart(call: Call, domainName: String) {
            log?.invoke("dnsStart $domainName")
        }

        override fun connectStart(call: Call, inetSocketAddress: InetSocketAddress, proxy: Proxy) {
            // 舊連線失效、OkHttp 重新連線時，以這次的結果為準
            state?.connected = false
            log?.invoke("connectStart ${inetSocketAddress.address?.hostAddress}:${inetSocketAddress.port}")
        }

        override fun callFailed(call: Call, ioe: IOException) {
            log?.invoke("callFailed ${ioe.javaClass.simpleName}")
        }
    }
}
