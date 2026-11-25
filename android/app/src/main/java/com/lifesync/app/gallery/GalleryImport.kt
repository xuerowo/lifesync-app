package com.lifesync.app.gallery

import java.io.File
import java.io.FileOutputStream
import java.io.FilterOutputStream
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.security.MessageDigest

/**
 * 把相簿選的圖片加進圖庫（第 5 階段計畫 D13）。沒有用到 Android 的東西，可以在電腦上測；
 * 讀相簿（ContentResolver）和 HEIC 轉 JPEG（ImageDecoder）由 GalleryStorePlugin.kt 從外面接進來。
 *
 * 每一張：
 * 1. 一邊讀一邊寫進圖庫資料夾的 `.import-<16 碼>.tmp`、一邊算 SHA-256；超過 [maxBytes]（32 MB）就停（TOO_LARGE）
 * 2. 看開頭的位元組認格式（[ImageType]）；認不得 → UNSUPPORTED_TYPE
 * 3. HEIC／HEIF／AVIF → 轉成 JPEG（品質 90）寫到另一個暫存檔，雜湊改算 JPEG 的；沒有轉檔器（Android 9 以前）→ CONVERT_UNSUPPORTED
 * 4. 寫到磁碟（fsync）後放成 `<原檔名>-<雜湊前 16 碼>.<副檔名>`：已經有同名同大小 → 用原本的（reused）；同名不同大小 → NAME_CONFLICT
 * 任何一步失敗，暫存檔都會刪掉；圖庫裡原本的檔案不受影響。
 */

/** 一張要匯入的圖片 */
interface ImageSource {
    /** 相簿給的顯示名稱（例如 `IMG_1234.HEIC`）；沒有時 null（新檔名的原檔名部分會變成 `image`） */
    val sourceName: String?
    /** 相簿說的大小；不知道時 null（只用來提早擋掉太大的，實際大小以讀到的為準） */
    val declaredSize: Long?
    /** 開啟讀取（每次呼叫開一個新的；失敗丟 IOException 或 SecurityException） */
    fun open(): InputStream
}

/** 電腦上的檔案（importFromCache 和測試用） */
class FileImageSource(private val file: File, override val sourceName: String? = file.name) : ImageSource {
    override val declaredSize: Long? get() = if (file.isFile) file.length() else null
    override fun open(): InputStream = file.inputStream()
}

/** 轉檔失敗（檔案壞了、這台手機解不開這種格式） */
class ConversionException(message: String, cause: Throwable? = null) : Exception(message, cause)

/**
 * HEIC／HEIF／AVIF → JPEG。Android 9（API 28）起用 ImageDecoder 實作（GalleryStorePlugin.kt 的 ImageDecoderJpegConverter）；
 * 測試用假的。轉不了丟 [ConversionException]；記憶體不夠時可以讓 OutOfMemoryError 直接丟出來（會算成 TOO_LARGE）。
 */
fun interface JpegConverter {
    /**
     * @param source 已經完整寫好的原始圖片
     * @param type 認出來的格式（HEIC、HEIF 或 AVIF）
     * @param output 寫 JPEG 的地方（不用關，呼叫端會關）
     */
    fun convert(source: File, type: ImageType, output: OutputStream)
}

/** 轉檔時圖片最多幾個像素（太大就縮小，避免手機記憶體不夠；拆出來才能在電腦上測） */
object ConversionSizing {
    /** JPEG 品質（plan D13：q90） */
    const val JPEG_QUALITY = 90
    /** 不管記憶體多大，最多 2400 萬像素（4 個位元組一個像素，約 96 MB） */
    const val MAX_PIXELS = 24_000_000L

    /**
     * App 記憶體上限 [maxMemoryBytes]（Runtime.maxMemory）下，轉檔最多可以用幾個像素：
     * 圖片本身最多佔上限的 1/3（每個像素 4 個位元組），而且不超過 [MAX_PIXELS]。
     */
    fun maxPixels(maxMemoryBytes: Long): Long = minOf(MAX_PIXELS, maxMemoryBytes / 3 / 4).coerceAtLeast(1)

    /**
     * 解碼時要縮小幾倍（1、2、4、8…，每邊除以這個數）：最小的、讓像素數不超過 [maxPixels] 的 2 的次方。
     * 一般手機照片（1200 萬像素）是 1（不縮小）；4800 萬像素的照片在記憶體 256 MB 的手機上是 2。
     */
    fun sampleSize(width: Int, height: Int, maxPixels: Long): Int {
        if (width <= 0 || height <= 0) return 1
        var sample = 1
        while (sample < (1 shl 16)) {
            val w = (width + sample - 1) / sample
            val h = (height + sample - 1) / sample
            if (w.toLong() * h <= maxPixels) return sample
            sample *= 2
        }
        return sample
    }
}

/** 一張的結果 */
sealed class ImportOutcome {
    abstract val sourceName: String?

    /**
     * @param name 圖庫檔名
     * @param size 位元組數
     * @param type 認出來的原始格式
     * @param converted 有沒有轉成 JPEG
     * @param reused 圖庫裡本來就有同一張（沒有寫新檔）
     */
    data class Success(
        val name: String,
        val size: Long,
        override val sourceName: String?,
        val type: ImageType,
        val converted: Boolean,
        val reused: Boolean,
    ) : ImportOutcome()

    /** @param code [GalleryStoreErrorCode] 的代號 */
    data class Failure(val code: String, val message: String, override val sourceName: String?) : ImportOutcome()
}

/**
 * @param store 圖庫
 * @param converter 轉 JPEG 的方法；這台手機不能轉時 null
 * @param maxBytes 一張最多幾個位元組（原始檔和轉好的 JPEG 都算）
 */
class GalleryImporter(
    private val store: GalleryStore,
    private val converter: JpegConverter?,
    private val maxBytes: Long = MAX_IMPORT_BYTES,
) {
    companion object {
        /** 一張最多 32 MB（plan D13、第 7 節風險 1：手機記憶體） */
        const val MAX_IMPORT_BYTES = 32L * 1024 * 1024
        private const val BUFFER_SIZE = 64 * 1024
    }

    /** 匯入一張；不丟例外（錯誤用 [ImportOutcome.Failure] 回傳） */
    fun import(source: ImageSource): ImportOutcome {
        val name = source.sourceName
        return try {
            importOrThrow(source)
        } catch (e: GalleryStoreException) {
            ImportOutcome.Failure(e.code, e.message ?: e.code, name)
        } catch (e: OutOfMemoryError) {
            ImportOutcome.Failure(GalleryStoreErrorCode.TOO_LARGE, "Not enough memory for this image", name)
        } catch (e: Exception) {
            ImportOutcome.Failure(GalleryStoreErrorCode.UNKNOWN, e.javaClass.simpleName, name)
        }
    }

    private fun importOrThrow(source: ImageSource): ImportOutcome.Success {
        val declared = source.declaredSize
        if (declared != null && declared > maxBytes) throw tooLarge()

        val original = store.newImportTemp()
        var converted: File? = null
        try {
            val copied = copyToTemp(source, original)
            val type = ImageType.sniff(copied.header, copied.headerLength)
                ?: throw GalleryStoreException(GalleryStoreErrorCode.UNSUPPORTED_TYPE, "Not a supported image format")

            var finalTemp = original
            var written = copied
            if (type.needsConversion) {
                val conv = converter ?: throw GalleryStoreException(
                    GalleryStoreErrorCode.CONVERT_UNSUPPORTED,
                    "Converting ${type.name} needs Android 9 or later",
                )
                val out = store.newImportTemp()
                converted = out
                written = convertToTemp(conv, original, type, out)
                store.releaseTemp(original)
                finalTemp = out
            }

            val galleryName = GalleryNames.contentHashName(GalleryNames.stemOf(source.sourceName), written.sha256, type.extension)
            val placement = store.placeNew(finalTemp, galleryName, written.size)
            if (placement == GalleryStore.Placement.CONFLICT) {
                throw GalleryStoreException(GalleryStoreErrorCode.NAME_CONFLICT, "A different file with the same name is already in the gallery")
            }
            return ImportOutcome.Success(
                name = galleryName,
                size = written.size,
                sourceName = source.sourceName,
                type = type,
                converted = type.needsConversion,
                reused = placement == GalleryStore.Placement.REUSED,
            )
        } finally {
            store.releaseTemp(original)
            converted?.let { store.releaseTemp(it) }
        }
    }

    /** 寫好的暫存檔：大小、SHA-256、開頭的位元組 */
    private class Written(val size: Long, val sha256: String, val header: ByteArray, val headerLength: Int)

    private fun copyToTemp(source: ImageSource, temp: File): Written {
        val input = try {
            source.open()
        } catch (e: IOException) {
            throw readFailed(e)
        } catch (e: SecurityException) {
            throw readFailed(e)
        }
        input.use { stream ->
            return writeTemp(temp) { out ->
                val buffer = ByteArray(BUFFER_SIZE)
                while (true) {
                    val n = try {
                        stream.read(buffer)
                    } catch (e: IOException) {
                        throw readFailed(e)
                    }
                    if (n < 0) break
                    out.write(buffer, 0, n)
                }
            }
        }
    }

    private fun convertToTemp(conv: JpegConverter, original: File, type: ImageType, temp: File): Written = try {
        writeTemp(temp) { out -> conv.convert(original, type, out) }
    } catch (e: ConversionException) {
        throw GalleryStoreException(GalleryStoreErrorCode.CONVERT_FAILED, "Could not convert ${type.name} to JPEG: ${e.message ?: ""}".trimEnd(' ', ':'), e)
    }

    /**
     * 開暫存檔、交給 [write] 寫（經過算雜湊、限大小的串流），寫完 fsync、關檔。
     * 超過 [maxBytes] → TOO_LARGE；寫入失敗 → FILE_ERROR／NO_SPACE（讀取失敗由 [write] 自己丟 READ_FAILED）。
     */
    private fun writeTemp(temp: File, write: (OutputStream) -> Unit): Written {
        val file = try {
            FileOutputStream(temp)
        } catch (e: IOException) {
            throw store.fileError("Could not create a temporary file", e)
        }
        val digesting = DigestingOutputStream(file, maxBytes)
        try {
            file.use {
                try {
                    write(digesting)
                } catch (e: Exception) {
                    // Bitmap.compress 會吞掉串流丟的例外、只回傳 false（轉檔器再丟 ConversionException），
                    // 所以先看寫入時有沒有出錯：超過上限、空間不夠要照實回報，不能說成「轉檔失敗」
                    digesting.failure?.let { throw it }
                    throw e
                }
                digesting.failure?.let { throw it }
                digesting.flush()
                file.fd.sync()
            }
        } catch (e: GalleryStoreException) {
            throw e
        } catch (e: SizeLimitExceeded) {
            throw tooLarge()
        } catch (e: IOException) {
            throw store.fileError("Could not write the image", e)
        }
        return Written(digesting.count, GalleryStore.toHex(digesting.digest()), digesting.header, digesting.headerLength)
    }

    private fun tooLarge() = GalleryStoreException(GalleryStoreErrorCode.TOO_LARGE, "Image is larger than ${maxBytes / (1024 * 1024)} MB")

    private fun readFailed(e: Throwable) = GalleryStoreException(GalleryStoreErrorCode.READ_FAILED, "Could not read the picked image (${e.javaClass.simpleName})", e)
}

/** 寫超過上限 */
internal class SizeLimitExceeded : IOException("Size limit exceeded")

/** 一邊寫一邊算 SHA-256、數位元組、記下開頭的位元組；超過 [limit] 丟 [SizeLimitExceeded]（超過的那段不會寫出去） */
internal class DigestingOutputStream(out: OutputStream, private val limit: Long) : FilterOutputStream(out) {
    private val md = MessageDigest.getInstance("SHA-256")
    val header = ByteArray(ImageType.SNIFF_BYTES)
    var headerLength = 0
        private set
    var count = 0L
        private set

    override fun write(b: Int) {
        write(byteArrayOf(b.toByte()), 0, 1)
    }

    /** 第一個寫入錯誤（超過上限或寫檔失敗）；呼叫端可能把例外吞掉，所以另外記下來 */
    var failure: IOException? = null
        private set

    override fun write(b: ByteArray, off: Int, len: Int) {
        if (len <= 0) return
        failure?.let { throw it }
        try {
            if (count + len > limit) throw SizeLimitExceeded()
            out.write(b, off, len)
        } catch (e: IOException) {
            failure = e
            throw e
        }
        if (headerLength < header.size) {
            val n = minOf(len, header.size - headerLength)
            System.arraycopy(b, off, header, headerLength, n)
            headerLength += n
        }
        md.update(b, off, len)
        count += len
    }

    /** 不關底下的檔案（轉檔器不小心關掉也沒關係：fsync、關檔由 writeTemp 做） */
    override fun close() = flush()

    fun digest(): ByteArray = md.digest()
}
