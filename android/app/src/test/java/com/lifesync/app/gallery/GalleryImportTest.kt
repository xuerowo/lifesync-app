package com.lifesync.app.gallery

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.ByteArrayInputStream
import java.io.File
import java.io.IOException
import java.io.InputStream
import java.security.MessageDigest

class GalleryImportTest {
    @get:Rule
    val tmp = TemporaryFolder()

    private val store by lazy { GalleryStore(File(tmp.root, "files/gallery"), File(tmp.root, "cache/gallery-sync"), { }) }

    private fun sha(bytes: ByteArray) = GalleryStore.toHex(MessageDigest.getInstance("SHA-256").digest(bytes))

    private class Source(
        override val sourceName: String?,
        private val bytes: ByteArray,
        override val declaredSize: Long? = bytes.size.toLong(),
        private val openError: Exception? = null,
        private val failAfter: Int? = null,
    ) : ImageSource {
        var opened = 0
        override fun open(): InputStream {
            opened++
            openError?.let { throw it }
            if (failAfter == null) return ByteArrayInputStream(bytes)
            return object : InputStream() {
                var pos = 0
                override fun read(): Int {
                    if (pos >= failAfter) throw IOException("cloud photo download failed")
                    return if (pos < bytes.size) bytes[pos++].toInt() and 0xff else -1
                }
            }
        }
    }

    private val jpeg = ImageTypeTest.JPEG_HEADER + ByteArray(300) { it.toByte() }
    private val png = ImageTypeTest.PNG_HEADER + ByteArray(200) { 7 }
    private val heic = ImageTypeTest.ftyp("heic", "mif1", "heic") + ByteArray(200) { 3 }
    private val convertedJpeg = ImageTypeTest.JPEG_HEADER + ByteArray(120) { 9 }

    /** 假的轉檔器：寫固定的 JPEG，記錄被叫了幾次、拿到什麼格式 */
    private inner class FakeConverter(private val output: ByteArray = convertedJpeg) : JpegConverter {
        val calls = mutableListOf<ImageType>()
        override fun convert(source: File, type: ImageType, output: java.io.OutputStream) {
            assertTrue("source must be fully written first", source.length() > 0)
            calls.add(type)
            output.write(this.output)
        }
    }

    private fun galleryFiles() = store.dir.listFiles()?.map { it.name }?.sorted() ?: emptyList()

    private fun noTempsLeft() = assertTrue(galleryFiles().toString(), galleryFiles().none { GalleryStore.isTempName(it) })

    private fun success(outcome: ImportOutcome): ImportOutcome.Success {
        assertTrue(outcome.toString(), outcome is ImportOutcome.Success)
        return outcome as ImportOutcome.Success
    }

    private fun failure(code: String, outcome: ImportOutcome) {
        assertTrue(outcome.toString(), outcome is ImportOutcome.Failure)
        assertEquals((outcome as ImportOutcome.Failure).message, code, outcome.code)
    }

    @Test
    fun `a JPEG is stored as it is under its content hash name`() {
        val r = success(GalleryImporter(store, null).import(Source("IMG_1234.JPG", jpeg)))
        val expected = "IMG_1234-${sha(jpeg).substring(0, 16)}.jpg"
        assertEquals(expected, r.name)
        assertEquals(jpeg.size.toLong(), r.size)
        assertEquals("IMG_1234.JPG", r.sourceName)
        assertEquals(ImageType.JPEG, r.type)
        assertFalse(r.converted)
        assertFalse(r.reused)
        assertEquals(listOf(expected), galleryFiles())
        assertEquals(sha(jpeg) to jpeg.size.toLong(), store.sha256(expected))
    }

    @Test
    fun `the extension comes from the content, the stem from the picker name`() {
        val r = success(GalleryImporter(store, null).import(Source("我的 貓#1.JPG", png)))
        assertEquals("我的 貓_1-${sha(png).substring(0, 16)}.png", r.name)
        val noName = success(GalleryImporter(store, null).import(Source(null, jpeg)))
        assertEquals("image-${sha(jpeg).substring(0, 16)}.jpg", noName.name)
        assertEquals(null, noName.sourceName)
    }

    @Test
    fun `the same picture again reuses the existing file`() {
        val importer = GalleryImporter(store, null)
        val first = success(importer.import(Source("a.jpg", jpeg)))
        val again = success(importer.import(Source("a.jpg", jpeg)))
        assertEquals(first.name, again.name)
        assertTrue(again.reused)
        assertEquals(1, galleryFiles().size)
        noTempsLeft()
    }

    @Test
    fun `a different file already using the name is never overwritten`() {
        val name = "a-${sha(jpeg).substring(0, 16)}.jpg"
        store.dir.mkdirs()
        File(store.dir, name).writeBytes(ByteArray(5))
        failure(GalleryStoreErrorCode.NAME_CONFLICT, GalleryImporter(store, null).import(Source("a.jpg", jpeg)))
        assertEquals(5L, File(store.dir, name).length())
        noTempsLeft()
    }

    @Test
    fun `HEIC is converted to JPEG and named after the JPEG's hash`() {
        val converter = FakeConverter()
        val r = success(GalleryImporter(store, converter).import(Source("IMG_9.HEIC", heic)))
        assertEquals(listOf(ImageType.HEIC), converter.calls)
        assertEquals("IMG_9-${sha(convertedJpeg).substring(0, 16)}.jpg", r.name)
        assertEquals(convertedJpeg.size.toLong(), r.size)
        assertTrue(r.converted)
        assertEquals(ImageType.HEIC, r.type)
        assertEquals(listOf(r.name), galleryFiles())
        assertEquals(sha(convertedJpeg), store.sha256(r.name).first)
    }

    @Test
    fun `AVIF and plain HEIF are converted too`() {
        val converter = FakeConverter()
        val importer = GalleryImporter(store, converter)
        assertTrue(success(importer.import(Source("a.avif", ImageTypeTest.ftyp("avif", "mif1", "avif") + ByteArray(10)))).converted)
        assertTrue(success(importer.import(Source("b.heif", ImageTypeTest.ftyp("mif1", "mif1") + ByteArray(10)))).converted)
        assertEquals(listOf(ImageType.AVIF, ImageType.HEIF), converter.calls)
    }

    @Test
    fun `HEIC without a converter (before Android 9) is refused`() {
        failure(GalleryStoreErrorCode.CONVERT_UNSUPPORTED, GalleryImporter(store, null).import(Source("a.heic", heic)))
        assertEquals(emptyList<String>(), galleryFiles())
    }

    @Test
    fun `conversion failures`() {
        val broken = JpegConverter { _, _, _ -> throw ConversionException("bad file") }
        failure(GalleryStoreErrorCode.CONVERT_FAILED, GalleryImporter(store, broken).import(Source("a.heic", heic)))
        val oom = JpegConverter { _, _, _ -> throw OutOfMemoryError() }
        failure(GalleryStoreErrorCode.TOO_LARGE, GalleryImporter(store, oom).import(Source("a.heic", heic)))
        // 轉出來的 JPEG 超過上限：Bitmap.compress 會吞掉串流的例外、只回 false，轉檔器再丟 ConversionException
        val huge = JpegConverter { _, _, out ->
            try {
                out.write(ByteArray(2000))
            } catch (_: IOException) {
            }
            throw ConversionException("compress returned false")
        }
        failure(GalleryStoreErrorCode.TOO_LARGE, GalleryImporter(store, huge, maxBytes = 1000).import(Source("a.heic", heic)))
        assertEquals(emptyList<String>(), galleryFiles())
    }

    @Test
    fun `too large is refused early when the size is known, and while streaming when it is not`() {
        val big = ImageTypeTest.JPEG_HEADER + ByteArray(2000)
        val known = Source("big.jpg", big)
        failure(GalleryStoreErrorCode.TOO_LARGE, GalleryImporter(store, null, maxBytes = 1000).import(known))
        assertEquals(0, known.opened)
        failure(GalleryStoreErrorCode.TOO_LARGE, GalleryImporter(store, null, maxBytes = 1000).import(Source("big.jpg", big, declaredSize = null)))
        // 相簿說的大小不對（說很小）也照樣擋
        failure(GalleryStoreErrorCode.TOO_LARGE, GalleryImporter(store, null, maxBytes = 1000).import(Source("big.jpg", big, declaredSize = 10)))
        assertEquals(emptyList<String>(), galleryFiles())
        // 剛好等於上限可以
        val exact = ImageTypeTest.JPEG_HEADER + ByteArray(1000 - ImageTypeTest.JPEG_HEADER.size)
        assertEquals(1000L, success(GalleryImporter(store, null, maxBytes = 1000).import(Source("ok.jpg", exact))).size)
    }

    @Test
    fun `unsupported formats are refused`() {
        failure(GalleryStoreErrorCode.UNSUPPORTED_TYPE, GalleryImporter(store, FakeConverter()).import(Source("a.svg", "<svg/>".toByteArray())))
        failure(GalleryStoreErrorCode.UNSUPPORTED_TYPE, GalleryImporter(store, FakeConverter()).import(Source("a.jpg", ByteArray(0))))
        assertEquals(emptyList<String>(), galleryFiles())
    }

    @Test
    fun `unreadable picks are READ_FAILED`() {
        val importer = GalleryImporter(store, null)
        failure(GalleryStoreErrorCode.READ_FAILED, importer.import(Source("a.jpg", jpeg, openError = IOException("gone"))))
        failure(GalleryStoreErrorCode.READ_FAILED, importer.import(Source("a.jpg", jpeg, openError = SecurityException("permission expired"))))
        failure(GalleryStoreErrorCode.READ_FAILED, importer.import(Source("a.jpg", jpeg, failAfter = 50)))
        assertEquals(emptyList<String>(), galleryFiles())
    }

    @Test
    fun `importFromCache style file sources`() {
        val f = File(tmp.root, "cache/import-test/Cat.JPG").also { it.parentFile!!.mkdirs(); it.writeBytes(jpeg) }
        val r = success(GalleryImporter(store, null).import(FileImageSource(f)))
        assertEquals("Cat-${sha(jpeg).substring(0, 16)}.jpg", r.name)
        failure(GalleryStoreErrorCode.READ_FAILED, GalleryImporter(store, null).import(FileImageSource(File(tmp.root, "missing.jpg"))))
    }

    @Test
    fun `conversion sizing keeps normal photos and shrinks huge ones`() {
        assertEquals(1, ConversionSizing.sampleSize(4000, 3000, 24_000_000)) // 1200 萬像素
        assertEquals(2, ConversionSizing.sampleSize(8000, 6000, 24_000_000)) // 4800 萬像素
        assertEquals(1, ConversionSizing.sampleSize(8000, 3000, 24_000_000)) // 剛好 2400 萬
        assertEquals(4, ConversionSizing.sampleSize(8000, 6000, 3_000_000))
        assertEquals(1, ConversionSizing.sampleSize(0, 0, 10))
        assertEquals(24_000_000L, ConversionSizing.maxPixels(1024L * 1024 * 1024))
        assertEquals(256L * 1024 * 1024 / 12, ConversionSizing.maxPixels(256L * 1024 * 1024))
        assertEquals(1L, ConversionSizing.maxPixels(0))
    }
}
