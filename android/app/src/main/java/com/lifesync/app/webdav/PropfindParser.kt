package com.lifesync.app.webdav

import okhttp3.HttpUrl
import org.w3c.dom.Element
import org.xml.sax.InputSource
import java.io.StringReader
import java.text.ParseException
import java.text.SimpleDateFormat
import java.util.Locale
import java.util.TimeZone
import javax.xml.parsers.DocumentBuilderFactory

/** PROPFIND 回來的一個項目 */
data class DavEntry(
    /** 檔名或資料夾名稱（已解碼；根目錄是空字串） */
    val name: String,
    /** 這個項目的完整網址（已編碼，可以直接拿去做下一個請求） */
    val url: HttpUrl,
    val isDir: Boolean,
    /** 位元組數；資料夾或伺服器沒給時是 null */
    val size: Long?,
    /** 最後修改時間（毫秒）；伺服器沒給或看不懂時是 null */
    val lastModified: Long?,
    /** 伺服器給的 ETag 原樣（含引號）；沒給時是 null */
    val etag: String?,
    val contentType: String?,
    /** 是不是查詢的那個網址本身（Depth 1 時會連同自己一起回傳） */
    val isSelf: Boolean,
)

/** 解析 PROPFIND 的 207 Multi-Status 回應 */
object PropfindParser {
    private const val DAV = "DAV:"

    /** PROPFIND 要問的欄位 */
    const val REQUEST_BODY = """<?xml version="1.0" encoding="utf-8"?>
<d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/><d:getcontentlength/><d:getlastmodified/><d:getetag/><d:getcontenttype/></d:prop></d:propfind>"""

    /**
     * @param requestUrl PROPFIND 送出的網址：href 是相對路徑時以它為準，也用來判斷哪一項是它本身
     * @throws WebDavException BAD_RESPONSE：不是看得懂的 XML
     */
    fun parse(xml: String, requestUrl: HttpUrl): List<DavEntry> {
        // 不接受 DOCTYPE：避免 XML 外部實體（XXE）這類攻擊；正常的 WebDAV 回應不會有
        if (xml.contains("<!DOCTYPE", ignoreCase = true)) {
            throw WebDavException(WebDavErrorCode.BAD_RESPONSE, "PROPFIND response must not contain a DOCTYPE")
        }
        val document = try {
            val factory = DocumentBuilderFactory.newInstance()
            factory.isNamespaceAware = true
            factory.isExpandEntityReferences = false
            factory.newDocumentBuilder().parse(InputSource(StringReader(xml)))
        } catch (e: Exception) {
            throw WebDavException(WebDavErrorCode.BAD_RESPONSE, "PROPFIND response is not valid XML", cause = e)
        }
        val root = document.documentElement
        if (root == null || root.namespaceURI != DAV || root.localName != "multistatus") {
            throw WebDavException(WebDavErrorCode.BAD_RESPONSE, "PROPFIND response is not a DAV:multistatus")
        }
        val selfSegments = normalizedSegments(requestUrl)
        return childElements(root, "response").mapNotNull { response ->
            val href = childElements(response, "href").firstOrNull()?.textContent?.trim().orEmpty()
            val resolved = requestUrl.resolve(href) ?: return@mapNotNull null
            // href 是完整網址時只取路徑，主機一律用查詢的那台：有些伺服器在 https 反向代理後面會回 http 的網址，
            // 也避免回應把之後的請求引到別的主機
            val url = requestUrl.newBuilder().encodedPath(resolved.encodedPath).query(null).fragment(null).build()
            // 只採用狀態是 200 的 propstat（伺服器沒有的欄位會放在 404 的 propstat 裡）
            val props = childElements(response, "propstat")
                .filter { propstat ->
                    val status = childElements(propstat, "status").firstOrNull()?.textContent?.trim()
                    status == null || Regex("^HTTP/\\S+\\s+2\\d\\d\\b").containsMatchIn(status)
                }
                .flatMap { childElements(it, "prop") }
            fun prop(name: String): Element? = props.firstNotNullOfOrNull { childElements(it, name).firstOrNull() }
            val isDir = prop("resourcetype")?.let { childElements(it, "collection").isNotEmpty() } ?: false
            val segments = normalizedSegments(url)
            DavEntry(
                name = segments.lastOrNull() ?: "",
                url = url,
                isDir = isDir,
                size = if (isDir) null else prop("getcontentlength")?.textContent?.trim()?.toLongOrNull(),
                lastModified = prop("getlastmodified")?.textContent?.trim()?.let(::parseHttpDate),
                etag = prop("getetag")?.textContent?.trim()?.takeIf { it.isNotEmpty() },
                contentType = prop("getcontenttype")?.textContent?.trim()?.takeIf { it.isNotEmpty() },
                isSelf = segments == selfSegments,
            )
        }
    }

    /** RFC 1123 的時間（例如 `Tue, 24 Nov 2026 08:00:00 GMT`）→ 毫秒；看不懂回傳 null */
    fun parseHttpDate(value: String): Long? {
        val format = SimpleDateFormat("EEE, dd MMM yyyy HH:mm:ss zzz", Locale.US)
        format.timeZone = TimeZone.getTimeZone("GMT")
        format.isLenient = false
        return try {
            format.parse(value)?.time
        } catch (e: ParseException) {
            null
        }
    }

    /** 解碼後的路徑片段，去掉空的（所以 /a/ 和 /a 相同） */
    private fun normalizedSegments(url: HttpUrl): List<String> = url.pathSegments.filter { it.isNotEmpty() }

    private fun childElements(parent: Element, localName: String): List<Element> {
        val result = ArrayList<Element>()
        val nodes = parent.childNodes
        for (i in 0 until nodes.length) {
            val node = nodes.item(i)
            if (node is Element && node.namespaceURI == DAV && node.localName == localName) result.add(node)
        }
        return result
    }
}
