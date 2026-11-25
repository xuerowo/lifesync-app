package com.lifesync.app.gallery

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ImageTypeTest {
    companion object {
        fun bytes(vararg parts: Any): ByteArray {
            val out = java.io.ByteArrayOutputStream()
            for (p in parts) {
                when (p) {
                    is String -> out.write(p.toByteArray(Charsets.ISO_8859_1))
                    is Int -> out.write(p)
                    is ByteArray -> out.write(p)
                    else -> error("bad part")
                }
            }
            return out.toByteArray()
        }

        private fun be32(n: Int) = byteArrayOf((n ushr 24).toByte(), (n ushr 16).toByte(), (n ushr 8).toByte(), n.toByte())

        /** ISO BMFF 的 ftyp 盒子 */
        fun ftyp(major: String, vararg compatible: String): ByteArray {
            val size = 16 + 4 * compatible.size
            return bytes(be32(size), "ftyp", major, be32(0), *compatible) + ByteArray(16)
        }

        val JPEG_HEADER = bytes(0xff, 0xd8, 0xff, 0xe0, 0, 0x10, "JFIF", 0)
        val PNG_HEADER = bytes(0x89, "PNG", 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d, "IHDR")
    }

    @Test
    fun `recognizes the formats kept as they are`() {
        assertEquals(ImageType.JPEG, ImageType.sniff(JPEG_HEADER))
        assertEquals(ImageType.PNG, ImageType.sniff(PNG_HEADER))
        assertEquals(ImageType.GIF, ImageType.sniff(bytes("GIF89a", 1, 0, 1, 0)))
        assertEquals(ImageType.GIF, ImageType.sniff(bytes("GIF87a")))
        assertEquals(ImageType.WEBP, ImageType.sniff(bytes("RIFF", 0x24, 0, 0, 0, "WEBPVP8 ")))
        assertEquals(ImageType.BMP, ImageType.sniff(bytes("BM", 0x46, 0, 0, 0, 0, 0, 0, 0, 0x36, 0, 0, 0)))
        for (t in listOf(ImageType.JPEG, ImageType.PNG, ImageType.GIF, ImageType.WEBP, ImageType.BMP)) assertFalse(t.needsConversion)
        assertEquals(".jpg", ImageType.JPEG.extension)
        assertEquals(".webp", ImageType.WEBP.extension)
    }

    @Test
    fun `recognizes HEIC, HEIF and AVIF from the ftyp brands and converts them to jpg`() {
        assertEquals(ImageType.HEIC, ImageType.sniff(ftyp("heic", "mif1", "heic")))
        assertEquals(ImageType.HEIC, ImageType.sniff(ftyp("mif1", "mif1", "heic"))) // 主品牌是一般 HEIF，相容品牌有 heic
        assertEquals(ImageType.HEIC, ImageType.sniff(ftyp("heix")))
        assertEquals(ImageType.HEIF, ImageType.sniff(ftyp("mif1", "mif1")))
        assertEquals(ImageType.HEIF, ImageType.sniff(ftyp("msf1")))
        assertEquals(ImageType.AVIF, ImageType.sniff(ftyp("avif", "mif1", "avif", "miaf", "MA1B")))
        assertEquals(ImageType.AVIF, ImageType.sniff(ftyp("mif1", "mif1", "avif")))
        for (t in listOf(ImageType.HEIC, ImageType.HEIF, ImageType.AVIF)) {
            assertTrue(t.needsConversion)
            assertEquals(".jpg", t.extension)
        }
    }

    @Test
    fun `refuses everything else`() {
        assertNull(ImageType.sniff(ftyp("isom", "isom", "mp41"))) // MP4 影片
        assertNull(ImageType.sniff(ftyp("qt  ")))
        assertNull(ImageType.sniff(bytes("<svg xmlns=\"http://www.w3.org/2000/svg\"/>")))
        assertNull(ImageType.sniff(bytes("<?xml version=\"1.0\"?><svg/>")))
        assertNull(ImageType.sniff(bytes("II*", 0, 8, 0, 0, 0))) // TIFF
        assertNull(ImageType.sniff(bytes("BM"))) // 太短
        assertNull(ImageType.sniff(bytes("BMP is a format", 1, 2, 3))) // 'BM' 開頭的文字
        assertNull(ImageType.sniff(bytes("RIFF", 0, 0, 0, 0, "WAVEfmt "))) // WAV
        assertNull(ImageType.sniff(bytes(0xff, 0xd8)))
        assertNull(ImageType.sniff(ByteArray(0)))
        assertNull(ImageType.sniff(bytes(0, 0, 0, 8, "ftyp"))) // 盒子太小
    }

    @Test
    fun `only looks at the given length`() {
        assertNull(ImageType.sniff(PNG_HEADER, 4))
        assertEquals(ImageType.JPEG, ImageType.sniff(JPEG_HEADER + ByteArray(100), 3))
        // ftyp 盒子比讀到的長：只看讀到的部分
        assertEquals(ImageType.HEIC, ImageType.sniff(ftyp("heic", "mif1"), 12))
    }
}
