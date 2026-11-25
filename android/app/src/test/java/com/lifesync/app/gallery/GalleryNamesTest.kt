package com.lifesync.app.gallery

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * 圖庫檔名規則要和 TS（src/shared/galleryNames.ts）一模一樣：
 * 比對檔 gallery-names/cases.json 是 tests/galleryNamesKotlinParity.test.ts 用 TS 的答案產生的。
 */
class GalleryNamesTest {
    private val cases: JSONObject by lazy {
        val bytes = javaClass.classLoader!!.getResourceAsStream("gallery-names/cases.json")!!.use { it.readBytes() }
        JSONObject(String(bytes, Charsets.UTF_8))
    }

    private fun show(s: String) = s.map { if (it.code in 0x20..0x7e) it.toString() else "\\u%04x".format(it.code) }.joinToString("")

    @Test
    fun `safe, syncable, UTF-8 length, cleaned stem and hash name match TS for every tricky name`() {
        val hash = cases.getString("hash")
        val names = cases.getJSONArray("names")
        assertTrue(names.length() > 60)
        for (i in 0 until names.length()) {
            val c = names.getJSONObject(i)
            val input = c.getString("input")
            val label = show(input)
            assertEquals("safe $label", c.getBoolean("safe"), GalleryNames.isSafeName(input))
            assertEquals("syncable $label", c.getBoolean("syncable"), GalleryNames.isSyncableName(input))
            assertEquals("utf8 $label", c.getInt("utf8Bytes"), GalleryNames.utf8ByteLength(input))
            assertEquals("cleanStem $label", c.getString("cleanStem"), GalleryNames.cleanStem(input))
            assertEquals("hashName $label", c.getString("hashName"), GalleryNames.contentHashName(input, hash, ".jpg"))
        }
    }

    @Test
    fun `stem cleaning matches TS`() {
        val stems = cases.getJSONArray("stems")
        for (i in 0 until stems.length()) {
            val c = stems.getJSONObject(i)
            assertEquals(show(c.getString("input")), c.getString("clean"), GalleryNames.cleanStem(c.getString("input")))
        }
    }

    @Test
    fun `content hash names (and the ones that throw) match TS`() {
        val list = cases.getJSONArray("hashNames")
        for (i in 0 until list.length()) {
            val c = list.getJSONObject(i)
            val expected = if (c.isNull("result")) null else c.getString("result")
            val actual = try {
                GalleryNames.contentHashName(c.getString("stem"), c.getString("hash"), c.getString("ext"))
            } catch (e: IllegalArgumentException) {
                null
            }
            assertEquals("${c.getString("stem")} ${c.getString("ext")}", expected, actual)
        }
    }

    @Test
    fun `stem of a picker display name drops only the last extension`() {
        assertEquals("IMG_1234", GalleryNames.stemOf("IMG_1234.HEIC"))
        assertEquals("a.b", GalleryNames.stemOf("a.b.jpg"))
        assertEquals(".hidden", GalleryNames.stemOf(".hidden"))
        assertEquals(".hidden", GalleryNames.stemOf(".hidden.png"))
        assertEquals("noext", GalleryNames.stemOf("noext"))
        assertEquals("x", GalleryNames.stemOf("dir/x.png"))
        assertEquals("x", GalleryNames.stemOf("dir\\x.png"))
        assertEquals("", GalleryNames.stemOf(null))
        assertEquals("", GalleryNames.stemOf(""))
        // 整理後的結果：沒有名稱 → image
        assertEquals("image-0123456789abcdef.jpg", GalleryNames.contentHashName(GalleryNames.stemOf(null), "0123456789abcdef".repeat(4), ".jpg"))
    }

    @Test
    fun `normalizeExtension only accepts gallery image extensions`() {
        assertEquals(".jpg", GalleryNames.normalizeExtension("JPG"))
        assertEquals(".svg", GalleryNames.normalizeExtension(".SVG"))
        assertNull(GalleryNames.normalizeExtension(".heic"))
        assertNull(GalleryNames.normalizeExtension(""))
    }
}
