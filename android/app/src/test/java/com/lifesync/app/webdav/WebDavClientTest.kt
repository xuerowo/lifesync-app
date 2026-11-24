package com.lifesync.app.webdav

import mockwebserver3.MockResponse
import mockwebserver3.MockWebServer
import mockwebserver3.SocketEffect
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrl
import org.junit.After
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.net.ServerSocket
import java.util.Collections
import java.util.concurrent.TimeUnit

class WebDavClientTest {
    @get:Rule
    val tmp = TemporaryFolder()

    private val server = MockWebServer()
    private val log: MutableList<String> = Collections.synchronizedList(ArrayList())
    private val auth = DavAuth("lifesync-test", "test-password-é")
    private lateinit var http: GuardedHttpClient
    private lateinit var dav: WebDavClient

    @Before
    fun setUp() {
        server.start()
        http = GuardedHttpClient(allowUserHosts = false, debugLog = { log.add(it) }, readTimeoutMs = 1_000)
        dav = WebDavClient(http)
    }

    @After
    fun tearDown() {
        http.close()
        server.close()
    }

    private fun url(path: String): HttpUrl = server.url(path)

    private fun expectError(code: String, block: () -> Unit): WebDavException {
        try {
            block()
        } catch (e: WebDavException) {
            assertEquals(e.message, code, e.code)
            return e
        }
        fail("expected $code")
        throw AssertionError()
    }

    @Test
    fun mockServerIsOnAnAllowedHost() {
        assertTrue(url("/").host, ConnectionGuard.isAllowedTestHost(url("/").host))
    }

    @Test
    fun listSendsPropfindDepth1WithBasicAuthAndReturnsChildren() {
        server.enqueue(
            MockResponse.Builder().code(207).addHeader("Date", "Tue, 24 Nov 2026 08:00:00 GMT")
                .body(
                    """<d:multistatus xmlns:d="DAV:">
                    <d:response><d:href>/sync/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>
                    <d:response><d:href>/sync/a.lsync</d:href><d:propstat><d:prop><d:resourcetype/><d:getcontentlength>3</d:getcontentlength></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>
                    </d:multistatus>""",
                ).build(),
        )
        val result = dav.list(url("/sync/"), auth)
        assertEquals(listOf("a.lsync"), result.entries.map { it.name })
        assertEquals(207, result.meta.status)
        assertEquals("Tue, 24 Nov 2026 08:00:00 GMT", result.meta.serverDate)
        assertEquals(1795507200000L, result.meta.serverTime)

        val recorded = server.takeRequest()
        assertEquals("PROPFIND", recorded.method)
        assertEquals("1", recorded.headers["Depth"])
        assertEquals(okhttp3.Credentials.basic("lifesync-test", "test-password-é", Charsets.UTF_8), recorded.headers["Authorization"])
        assertTrue(recorded.body!!.utf8().contains("getlastmodified"))
    }

    @Test
    fun copyAndMoveSendDestinationAndExplicitOverwrite() {
        server.enqueue(MockResponse.Builder().code(201).build())
        server.enqueue(MockResponse.Builder().code(204).build())
        dav.copy(url("/sync/a.lsync"), url("/sync/versions/a.lsync"), overwrite = false, auth)
        dav.move(url("/sync/a.lsync.tmp"), url("/sync/a.lsync"), overwrite = true, auth)
        val copy = server.takeRequest()
        assertEquals("COPY", copy.method)
        assertEquals(url("/sync/versions/a.lsync").toString(), copy.headers["Destination"])
        assertEquals("F", copy.headers["Overwrite"])
        val move = server.takeRequest()
        assertEquals("MOVE", move.method)
        assertEquals("T", move.headers["Overwrite"])
    }

    @Test
    fun mapsHttpStatusesToStableCodes() {
        server.enqueue(
            MockResponse.Builder().code(401).addHeader("WWW-Authenticate", "Basic realm=x")
                .addHeader("Date", "Tue, 24 Nov 2026 08:00:00 GMT").build(),
        )
        val authError = expectError(WebDavErrorCode.AUTH_FAILED) { dav.list(url("/"), auth) }
        assertEquals(401, authError.status)
        assertNotNull("Date header is kept on errors", authError.serverDate)
        assertEquals(1795507200000L, authError.serverTime)

        server.enqueue(MockResponse.Builder().code(405).build())
        expectError(WebDavErrorCode.ALREADY_EXISTS) { dav.mkcol(url("/sync/"), auth) }
        server.enqueue(MockResponse.Builder().code(409).build())
        expectError(WebDavErrorCode.CONFLICT) { dav.mkcol(url("/a/b/"), auth) }
        server.enqueue(MockResponse.Builder().code(501).build())
        expectError(WebDavErrorCode.UNSUPPORTED_METHOD) { dav.copy(url("/a"), url("/b"), false, auth) }
        server.enqueue(MockResponse.Builder().code(405).build())
        expectError(WebDavErrorCode.UNSUPPORTED_METHOD) { dav.move(url("/a"), url("/b"), false, auth) }
        server.enqueue(MockResponse.Builder().code(412).build())
        expectError(WebDavErrorCode.PRECONDITION_FAILED) { dav.copy(url("/a"), url("/b"), false, auth) }
        server.enqueue(MockResponse.Builder().code(404).build())
        expectError(WebDavErrorCode.NOT_FOUND) { dav.delete(url("/a"), auth) }
        server.enqueue(MockResponse.Builder().code(207).body("<d:multistatus xmlns:d=\"DAV:\"/>").build())
        expectError(WebDavErrorCode.PARTIAL_FAILURE) { dav.delete(url("/dir/"), auth) }
        server.enqueue(MockResponse.Builder().code(507).build())
        expectError(WebDavErrorCode.INSUFFICIENT_STORAGE) { dav.putBytes(url("/a"), auth, byteArrayOf(1), null) }
        server.enqueue(MockResponse.Builder().code(503).build())
        expectError(WebDavErrorCode.SERVER_ERROR) { dav.stat(url("/a"), auth) }
        server.enqueue(MockResponse.Builder().code(207).body("<html/>").build())
        expectError(WebDavErrorCode.BAD_RESPONSE) { dav.list(url("/"), auth) }
    }

    @Test
    fun doesNotFollowRedirects() {
        server.enqueue(MockResponse.Builder().code(302).addHeader("Location", "https://example.com/stolen").build())
        server.enqueue(MockResponse.Builder().code(200).body("should never be fetched").build())
        val e = expectError(WebDavErrorCode.REDIRECT) { dav.getBytes(url("/a"), auth, 1024) }
        assertEquals(302, e.status)
        assertEquals(1, server.requestCount)
    }

    @Test
    fun blockedHostIsRejectedWithoutAnyNetworkActivity() {
        for (raw in listOf("https://example.com/", "http://10.0.2.2@example.com/", "http://[::1]/", "http://2130706433/")) {
            val e = expectError(WebDavErrorCode.HOST_NOT_ALLOWED) { dav.parseUrl(raw) }
            assertFalse(e.message!!.contains("password"))
        }
        // 直接呼叫包裝層也一樣
        try {
            http.execute(HttpRequest("GET", "https://example.com/".toHttpUrl()))
            fail("expected HostNotAllowedException")
        } catch (expected: HostNotAllowedException) {
        }
        assertTrue(log.toString(), log.isNotEmpty() && log.all { it.startsWith("blocked before sending") })
        assertEquals(0, server.requestCount)
    }

    @Test
    fun destinationOnAnotherServerIsRejectedBeforeSending() {
        expectError(WebDavErrorCode.HOST_NOT_ALLOWED) {
            dav.copy(url("/a"), "https://example.com/a".toHttpUrl(), false, auth)
        }
        val otherPort = url("/a").newBuilder().port(if (server.port == 1) 2 else server.port - 1).build()
        expectError(WebDavErrorCode.HOST_NOT_ALLOWED) { dav.move(url("/a"), otherPort, true, auth) }
        assertEquals(0, server.requestCount)
        assertFalse(log.any { it.startsWith("callStart") || it.startsWith("dnsStart") || it.startsWith("connectStart") })
    }

    @Test
    fun credentialsInUrlAndReservedHeadersAreRejected() {
        expectError(WebDavErrorCode.INVALID_ARGUMENT) { dav.parseUrl(url("/").newBuilder().username("u").password("p").build().toString()) }
        expectError(WebDavErrorCode.INVALID_ARGUMENT) { dav.parseUrl("not a url") }
        expectError(WebDavErrorCode.INVALID_ARGUMENT) { dav.parseUrl("ftp://10.0.2.2/") }
        try {
            http.execute(HttpRequest("GET", url("/"), headers = mapOf("destination" to url("/x").toString())))
            fail("expected IllegalArgumentException")
        } catch (expected: IllegalArgumentException) {
        }
        assertEquals(0, server.requestCount)
    }

    @Test
    fun getToFileWritesTheWholeFileAndLeavesNoPartFile() {
        val bytes = ByteArray(300_000) { (it * 31 % 251).toByte() }
        server.enqueue(MockResponse.Builder().code(200).body(okio.Buffer().write(bytes)).addHeader("ETag", "\"e1\"").build())
        val target = tmp.newFolder("dl").resolve("sub/a.bin")
        val result = dav.getToFile(url("/a.bin"), auth, target)
        assertEquals(bytes.size.toLong(), result.bytes)
        assertEquals("\"e1\"", result.etag)
        assertArrayEquals(bytes, target.readBytes())
        assertFalse(target.resolveSibling("a.bin.part").exists())
    }

    @Test
    fun interruptedDownloadKeepsTheOldFile() {
        val target = tmp.newFolder("dl2").resolve("a.bin")
        target.writeText("old")
        server.enqueue(
            MockResponse.Builder().code(200).body(okio.Buffer().write(ByteArray(200_000)))
                .onResponseBody(SocketEffect.ShutdownConnection).build(),
        )
        expectError(WebDavErrorCode.NETWORK) { dav.getToFile(url("/a.bin"), auth, target) }
        assertEquals("old", target.readText())
        assertFalse(target.resolveSibling("a.bin.part").exists())
    }

    @Test
    fun putFileStreamsTheFile() {
        val file = tmp.newFile("up.bin")
        val bytes = ByteArray(123_456) { (it % 7).toByte() }
        file.writeBytes(bytes)
        server.enqueue(MockResponse.Builder().code(201).build())
        assertEquals(201, dav.putFile(url("/up.bin.tmp"), auth, file, null).status)
        val recorded = server.takeRequest()
        assertEquals("PUT", recorded.method)
        assertArrayEquals(bytes, recorded.body!!.toByteArray())
        expectError(WebDavErrorCode.FILE_ERROR) { dav.putFile(url("/x"), auth, tmp.root.resolve("missing.bin"), null) }
    }

    @Test
    fun getBytesRespectsMaxBytes() {
        server.enqueue(MockResponse.Builder().code(200).body("0123456789").build())
        expectError(WebDavErrorCode.TOO_LARGE) { dav.getBytes(url("/a"), auth, 5) }
        server.enqueue(MockResponse.Builder().code(200).body("hello").build())
        assertEquals("hello", String(dav.getBytes(url("/a"), auth, 5).bytes))
    }

    @Test
    fun noResponseIsATimeout() {
        server.enqueue(MockResponse.Builder().code(200).body("late").headersDelay(3, TimeUnit.SECONDS).build())
        expectError(WebDavErrorCode.TIMEOUT) { dav.getBytes(url("/slow"), auth, 1024) }
    }

    @Test
    fun serverNotRunningIsANetworkError() {
        val freePort = ServerSocket(0, 1, java.net.InetAddress.getByName("127.0.0.1")).use { it.localPort }
        expectError(WebDavErrorCode.NETWORK) { dav.list("http://127.0.0.1:$freePort/".toHttpUrl(), auth) }
    }

    @Test
    fun connectTimeoutIsANetworkErrorNotATimeout() {
        // 模擬「連線一直沒有回應」（模擬器連電腦上沒在跑的連接埠就是這樣）
        val hangingConnect = object : javax.net.SocketFactory() {
            private fun socket() = object : java.net.Socket() {
                override fun connect(endpoint: java.net.SocketAddress?, timeout: Int) =
                    throw java.net.SocketTimeoutException("connect timed out")
            }
            override fun createSocket() = socket()
            override fun createSocket(host: String?, port: Int) = socket()
            override fun createSocket(host: String?, port: Int, localHost: java.net.InetAddress?, localPort: Int) = socket()
            override fun createSocket(host: java.net.InetAddress?, port: Int) = socket()
            override fun createSocket(address: java.net.InetAddress?, port: Int, localAddress: java.net.InetAddress?, localPort: Int) = socket()
        }
        val client = WebDavClient(GuardedHttpClient(allowUserHosts = false, socketFactory = hangingConnect))
        val e = expectError(WebDavErrorCode.NETWORK) { client.list(url("/"), auth) }
        assertTrue(e.message, e.message!!.contains("Could not connect"))
        assertEquals(0, server.requestCount)
    }

    @Test
    fun cleartextAndTlsExceptionsMapToTheirOwnCodes() {
        assertEquals(
            WebDavErrorCode.CLEARTEXT_NOT_ALLOWED,
            WebDavErrors.fromException(java.net.UnknownServiceException("CLEARTEXT communication to x not permitted by network security policy")).code,
        )
        assertEquals(WebDavErrorCode.TLS_ERROR, WebDavErrors.fromException(javax.net.ssl.SSLHandshakeException("bad cert")).code)
        assertEquals(WebDavErrorCode.TIMEOUT, WebDavErrors.fromException(java.io.InterruptedIOException("timeout")).code)
        assertEquals(WebDavErrorCode.NETWORK, WebDavErrors.fromException(java.net.ConnectException("refused")).code)
    }
}
