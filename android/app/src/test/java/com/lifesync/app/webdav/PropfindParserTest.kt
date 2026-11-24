package com.lifesync.app.webdav

import okhttp3.HttpUrl.Companion.toHttpUrl
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

class PropfindParserTest {
    private val base = "http://10.0.2.2:8765/lifesync-sync/".toHttpUrl()

    @Test
    fun parsesFilesFoldersAndSelf() {
        val xml = """<?xml version="1.0" encoding="utf-8"?>
            <d:multistatus xmlns:d="DAV:">
              <d:response><d:href>/lifesync-sync/</d:href>
                <d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype>
                  <d:getlastmodified>Tue, 24 Nov 2026 08:00:00 GMT</d:getlastmodified></d:prop>
                  <d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>
              <d:response><d:href>/lifesync-sync/dev-1.lsync</d:href>
                <d:propstat><d:prop><d:resourcetype/><d:getcontentlength>1234</d:getcontentlength>
                  <d:getlastmodified>Tue, 24 Nov 2026 08:01:02 GMT</d:getlastmodified>
                  <d:getetag>"abc-123"</d:getetag><d:getcontenttype>application/octet-stream</d:getcontenttype></d:prop>
                  <d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>
              <d:response><d:href>/lifesync-sync/versions/</d:href>
                <d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop>
                  <d:status>HTTP/1.1 200 OK</d:status></d:propstat>
                <d:propstat><d:prop><d:getetag/><d:getcontentlength/></d:prop>
                  <d:status>HTTP/1.1 404 Not Found</d:status></d:propstat></d:response>
              <d:response><d:href>/lifesync-sync/%E5%9C%96%E5%BA%AB%20a.jpg</d:href>
                <d:propstat><d:prop><d:resourcetype/><d:getcontentlength>5</d:getcontentlength></d:prop>
                  <d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>
            </d:multistatus>"""
        val entries = PropfindParser.parse(xml, base)
        assertEquals(4, entries.size)

        val self = entries[0]
        assertTrue(self.isSelf)
        assertTrue(self.isDir)
        assertEquals("lifesync-sync", self.name)
        assertEquals(1795507200000L, self.lastModified)

        val file = entries[1]
        assertFalse(file.isSelf)
        assertFalse(file.isDir)
        assertEquals("dev-1.lsync", file.name)
        assertEquals(1234L, file.size)
        assertEquals(1795507262000L, file.lastModified)
        assertEquals("\"abc-123\"", file.etag)
        assertEquals("application/octet-stream", file.contentType)
        assertEquals("http://10.0.2.2:8765/lifesync-sync/dev-1.lsync", file.url.toString())

        val dir = entries[2]
        assertTrue(dir.isDir)
        assertEquals("versions", dir.name)
        assertNull("404 propstat is ignored", dir.etag)
        assertNull(dir.size)

        val chinese = entries[3]
        assertEquals("圖庫 a.jpg", chinese.name)
        assertEquals("http://10.0.2.2:8765/lifesync-sync/%E5%9C%96%E5%BA%AB%20a.jpg", chinese.url.toString())
    }

    @Test
    fun acceptsDefaultNamespaceAbsoluteHrefsAndOtherPrefixes() {
        val xml = """<multistatus xmlns="DAV:" xmlns:x="urn:other">
              <response><href>http://proxy-host.invalid/lifesync-sync</href>
                <propstat><prop><resourcetype><collection/></resourcetype></prop><status>HTTP/1.1 200 OK</status></propstat></response>
              <response><href>https://proxy-host.invalid/lifesync-sync/a.lsync</href>
                <propstat><prop><resourcetype/><getcontentlength>7</getcontentlength><x:foo>1</x:foo></prop></propstat></response>
              <D:response xmlns:D="DAV:"><D:href>b%2Bc.lsync</D:href>
                <D:propstat><D:prop><D:resourcetype/></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>
            </multistatus>"""
        val entries = PropfindParser.parse(xml, base)
        assertEquals(3, entries.size)
        assertTrue("self even without trailing slash", entries[0].isSelf)
        // 完整網址的 href 只取路徑，主機用查詢的那台
        assertEquals("http://10.0.2.2:8765/lifesync-sync/a.lsync", entries[1].url.toString())
        assertEquals(7L, entries[1].size)
        // 相對 href 以查詢的網址為準
        assertEquals("b+c.lsync", entries[2].name)
        assertEquals("http://10.0.2.2:8765/lifesync-sync/b%2Bc.lsync", entries[2].url.toString())
    }

    @Test
    fun rejectsBadResponses() {
        listOf(
            "not xml at all",
            "<html><body>Login</body></html>",
            "<multistatus/>",
            """<?xml version="1.0"?><!DOCTYPE x [<!ENTITY e SYSTEM "file:///etc/passwd">]><d:multistatus xmlns:d="DAV:"><d:response><d:href>&e;</d:href></d:response></d:multistatus>""",
        ).forEach { xml ->
            try {
                PropfindParser.parse(xml, base)
                fail("expected BAD_RESPONSE for $xml")
            } catch (e: WebDavException) {
                assertEquals(WebDavErrorCode.BAD_RESPONSE, e.code)
            }
        }
    }

    @Test
    fun parsesHttpDates() {
        assertEquals(1795507200000L, PropfindParser.parseHttpDate("Tue, 24 Nov 2026 08:00:00 GMT"))
        assertNull(PropfindParser.parseHttpDate("2026-11-24T08:00:00Z"))
        assertNull(PropfindParser.parseHttpDate(""))
    }
}
