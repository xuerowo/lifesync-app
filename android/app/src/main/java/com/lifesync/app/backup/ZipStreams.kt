package com.lifesync.app.backup

import java.io.ByteArrayOutputStream
import java.io.InputStream
import java.io.OutputStream
import java.util.Calendar
import java.util.TimeZone
import java.util.concurrent.atomic.AtomicBoolean
import java.util.zip.Deflater

/**
 * 外掛回給畫面的錯誤代號（畫面用 error.code 判斷）。全部都在 src/platform/fullBackupTypes.ts 的 FullBackupErrorCode 裡
 * （BUSY、NOT_OPEN 是手機接線時加進去的）；INVALID_ARGUMENT 在 src/platform/phoneFullBackup.ts 會換成 UNKNOWN。
 */
object BackupErrorCode {
    /** 用戶取消（選檔時按返回、或做到一半按取消） */
    const val CANCELLED = "CANCELLED"
    /** 不是 LifeSync 的備份 */
    const val NOT_BACKUP = "NOT_BACKUP"
    /** 備份是比較新的版本做的 */
    const val TOO_NEW = "TOO_NEW"
    /** zip 壞了、被截斷、或內容和 manifest 對不上 */
    const val CORRUPT = "CORRUPT"
    /** 資料超過 64 MB，或整個 zip 超過 4 GB（不支援 zip64） */
    const val TOO_LARGE = "TOO_LARGE"
    /** zip 裡的檔名不是 UTF-8 */
    const val NOT_UTF8 = "NOT_UTF8"
    /** 空間不夠 */
    const val NO_SPACE = "NO_SPACE"
    /** 讀寫失敗 */
    const val FILE_ERROR = "FILE_ERROR"
    const val UNKNOWN = "UNKNOWN"
    /** 參數不對 */
    const val INVALID_ARGUMENT = "INVALID_ARGUMENT"
    /** 已經有一件匯出／讀取／解圖庫在做（一次只做一件） */
    const val BUSY = "BUSY"
    /** token 不是開著的備份（已經 discard、或 App 被系統關掉重開過） */
    const val NOT_OPEN = "NOT_OPEN"
}

class BackupZipException(val code: String, message: String, cause: Throwable? = null) : java.io.IOException(message, cause)

/** 取消：cancel() 之後，做到一半的工作在下一次讀寫時丟 CANCELLED */
class Cancellation {
    private val flag = AtomicBoolean(false)
    fun cancel() = flag.set(true)
    val isCancelled: Boolean get() = flag.get()
    fun check() {
        if (flag.get()) throw BackupZipException(BackupErrorCode.CANCELLED, "Cancelled")
    }
}

/** 進度（和 fullBackupTypes.ts 的 FullBackupProgress 相同） */
data class BackupProgress(
    /** 'export' | 'read' | 'restoreGallery' */
    val phase: String,
    /** 做完幾張圖片 */
    val done: Int,
    val total: Int,
    val bytesDone: Long,
    val bytesTotal: Long,
)

/** 空間不夠的錯誤（訊息裡有 ENOSPC；Android 和電腦上的 Java 都是這樣，和 DurableFiles 的判斷相同） */
internal fun isNoSpace(e: Throwable): Boolean {
    var cause: Throwable? = e
    while (cause != null) {
        val text = cause.message ?: ""
        if (text.contains("ENOSPC") || text.contains("No space left", ignoreCase = true) || text.contains("not enough space", ignoreCase = true)) {
            return true
        }
        cause = cause.cause
    }
    return false
}

internal fun hex(bytes: ByteArray): String {
    val sb = StringBuilder(bytes.size * 2)
    for (b in bytes) {
        val v = b.toInt() and 0xff
        sb.append(Character.forDigit(v ushr 4, 16)).append(Character.forDigit(v and 0xf, 16))
    }
    return sb.toString()
}

/** zip 檔頭裡的 MS-DOS 日期時間（當地時間；1980 年以前一律寫 1980-01-01 00:00:00） */
internal data class DosTime(val time: Int, val date: Int) {
    companion object {
        fun of(epochMs: Long, zone: TimeZone = TimeZone.getDefault()): DosTime {
            val cal = Calendar.getInstance(zone)
            cal.timeInMillis = epochMs
            val year = cal.get(Calendar.YEAR)
            if (year < 1980) return DosTime(0, (1 shl 5) or 1)
            val y = minOf(year, 2107)
            val date = ((y - 1980) shl 9) or ((cal.get(Calendar.MONTH) + 1) shl 5) or cal.get(Calendar.DAY_OF_MONTH)
            val time = (cal.get(Calendar.HOUR_OF_DAY) shl 11) or (cal.get(Calendar.MINUTE) shl 5) or (cal.get(Calendar.SECOND) / 2)
            return DosTime(time, date)
        }
    }
}

/** 把整段資料壓成 raw DEFLATE（沒有 zlib 標頭，zip 用的那種；壓縮等級 6，zlib 預設） */
internal fun deflateRaw(input: ByteArray): ByteArray {
    val deflater = Deflater(Deflater.DEFAULT_COMPRESSION, true)
    try {
        deflater.setInput(input)
        deflater.finish()
        val out = ByteArrayOutputStream(maxOf(64, input.size / 4))
        val buf = ByteArray(64 * 1024)
        while (!deflater.finished()) {
            val n = deflater.deflate(buf)
            out.write(buf, 0, n)
        }
        return out.toByteArray()
    } finally {
        deflater.end()
    }
}

/**
 * 自己寫 zip（只用 java.util.zip 的 CRC32、Deflater）：每個項目的 CRC、大小在寫檔頭之前就知道，所以沒有 data descriptor。
 * 不用 ZipOutputStream：它的 DEFLATE 項目一定加 data descriptor（除非事先知道它自己壓出來的大小），D15 不准。
 *
 * 寫出來的樣子：
 * - 本地檔頭：版本 10（STORED）／20（DEFLATE），旗標只有第 11 位元（0x0800，檔名 UTF-8），沒有 extra 欄位
 * - 中央目錄：「由哪個版本做的」和需要的版本相同（主機 0 = MS-DOS），內外部屬性 0，沒有註解
 * - 結尾（EOCD）沒有註解；不用 zip64：任何位移或大小到 4 GB 就丟 TOO_LARGE
 */
internal class ZipWriter(out: OutputStream) {
    companion object {
        const val METHOD_STORED = 0
        const val METHOD_DEFLATED = 8
        const val FLAG_UTF8 = 0x0800
    }

    private val out = out
    private val central = ByteArrayOutputStream()
    private var offset = 0L
    private var entries = 0
    private var pendingBytes = 0L

    /** 這個項目的檔頭；之後用 [write] 寫剛好 [compressedSize] 個位元組 */
    fun begin(name: String, method: Int, crc: Long, compressedSize: Long, size: Long, dos: DosTime) {
        if (pendingBytes != 0L) throw IllegalStateException("Previous entry is not complete")
        // 最多 65534 個：65535（0xFFFF）在結尾記錄裡代表 zip64，電腦版讀到會拒絕
        if (entries + 1 >= BackupRules.MAX_ZIP_ENTRIES) throw BackupZipException(BackupErrorCode.TOO_LARGE, "Too many entries for a zip without zip64")
        if (compressedSize >= BackupRules.MAX_ZIP_BYTES || size >= BackupRules.MAX_ZIP_BYTES || offset >= BackupRules.MAX_ZIP_BYTES) {
            throw BackupZipException(BackupErrorCode.TOO_LARGE, "Backup would need zip64 (over 4 GB)")
        }
        val nameBytes = name.toByteArray(Charsets.UTF_8)
        val version = if (method == METHOD_DEFLATED) 20 else 10
        val local = Le(30 + nameBytes.size)
        local.u32(0x04034b50L).u16(version).u16(FLAG_UTF8).u16(method).u16(dos.time).u16(dos.date)
            .u32(crc).u32(compressedSize).u32(size).u16(nameBytes.size).u16(0).bytes(nameBytes)
        val cen = Le(46 + nameBytes.size)
        cen.u32(0x02014b50L).u16(version).u16(version).u16(FLAG_UTF8).u16(method).u16(dos.time).u16(dos.date)
            .u32(crc).u32(compressedSize).u32(size).u16(nameBytes.size).u16(0).u16(0).u16(0).u16(0).u32(0).u32(offset).bytes(nameBytes)
        central.write(cen.buf)
        out.write(local.buf)
        offset += local.buf.size
        entries++
        pendingBytes = compressedSize
    }

    fun write(b: ByteArray, off: Int = 0, len: Int = b.size) {
        if (len > pendingBytes) throw IllegalStateException("Entry is longer than declared")
        out.write(b, off, len)
        offset += len
        pendingBytes -= len
    }

    /** 寫中央目錄和結尾；回傳整個 zip 的位元組數 */
    fun finish(): Long {
        if (pendingBytes != 0L) throw IllegalStateException("Last entry is not complete")
        val cdOffset = offset
        val cd = central.toByteArray()
        if (cdOffset + cd.size + 22 > BackupRules.MAX_ZIP_BYTES) throw BackupZipException(BackupErrorCode.TOO_LARGE, "Backup would need zip64 (over 4 GB)")
        out.write(cd)
        val eocd = Le(22)
        eocd.u32(0x06054b50L).u16(0).u16(0).u16(entries).u16(entries).u32(cd.size.toLong()).u32(cdOffset).u16(0)
        out.write(eocd.buf)
        offset += cd.size + 22
        out.flush()
        return offset
    }

    /** 小端序的位元組組合器 */
    private class Le(size: Int) {
        val buf = ByteArray(size)
        private var p = 0
        fun u16(v: Int): Le {
            buf[p++] = v.toByte()
            buf[p++] = (v ushr 8).toByte()
            return this
        }
        fun u32(v: Long): Le {
            buf[p++] = v.toByte()
            buf[p++] = (v ushr 8).toByte()
            buf[p++] = (v ushr 16).toByte()
            buf[p++] = (v ushr 24).toByte()
            return this
        }
        fun bytes(b: ByteArray): Le {
            System.arraycopy(b, 0, buf, p, b.size)
            p += b.size
            return this
        }
    }
}

/** 一個項目（本地檔頭 + 中央目錄）要佔幾個位元組；匯出前先算整個 zip 會不會超過 4 GB */
internal fun zipOverhead(name: String): Long = 30L + 46L + 2L * name.toByteArray(Charsets.UTF_8).size

/**
 * 讀 zip 時夾在 ZipInputStream 和真正的檔案之間：數讀了幾個位元組（超過 [limit] 就 TOO_LARGE）、檢查取消、
 * 留住最後 [TAIL] 個位元組（讀完後用來找 zip 的結尾記錄，確認檔案沒有被截斷）。
 * ZipInputStream 只看本地檔頭、不看結尾；沒有這一步的話，剛好斷在兩個項目之間的 zip 會被當成完整的。
 */
internal class TapInputStream(
    private val inner: InputStream,
    private val limit: Long,
    private val cancel: Cancellation,
) : InputStream() {
    companion object {
        /** 結尾記錄 22 + 最長註解 65535 + zip64 定位記錄 20 */
        const val TAIL = 22 + 65535 + 20
    }

    var count = 0L
        private set
    private val ring = ByteArray(TAIL * 2)
    private var ringLen = 0
    private val one = ByteArray(1)

    override fun read(): Int {
        val n = read(one, 0, 1)
        return if (n <= 0) -1 else one[0].toInt() and 0xff
    }

    override fun read(b: ByteArray, off: Int, len: Int): Int {
        cancel.check()
        val n = inner.read(b, off, len)
        if (n > 0) {
            record(b, off, n)
            count += n
            if (count > limit) throw BackupZipException(BackupErrorCode.TOO_LARGE, "Zip is larger than 4 GB")
        }
        return n
    }

    /** 跳過也一定經過 [read]（才留得住結尾） */
    override fun skip(n: Long): Long {
        if (n <= 0) return 0
        val buf = ByteArray(minOf(n, 64L * 1024).toInt())
        val got = read(buf, 0, buf.size)
        return if (got < 0) 0 else got.toLong()
    }

    override fun available(): Int = 0

    override fun close() = inner.close()

    /** 讀到檔案結束（ZipInputStream 讀完最後一個項目就停了，中央目錄和結尾還沒讀） */
    fun drain() {
        val buf = ByteArray(64 * 1024)
        while (read(buf, 0, buf.size) >= 0) {
            // 只是讀過去
        }
    }

    /** 最後 [TAIL] 個位元組（檔案比較小時是整個檔案） */
    fun tail(): ByteArray = if (ringLen <= TAIL) ring.copyOf(ringLen) else ring.copyOfRange(ringLen - TAIL, ringLen)

    private fun record(b: ByteArray, off: Int, n: Int) {
        if (n >= TAIL) {
            System.arraycopy(b, off + n - TAIL, ring, 0, TAIL)
            ringLen = TAIL
            return
        }
        if (ringLen + n > ring.size) {
            val keep = TAIL - n
            System.arraycopy(ring, ringLen - keep, ring, 0, keep)
            ringLen = keep
        }
        System.arraycopy(b, off, ring, ringLen, n)
        ringLen += n
    }
}

/** zip 結尾記錄（EOCD）裡有用的欄位 */
internal data class EndRecord(val totalEntries: Int, val cdSize: Long, val cdOffset: Long, val eocdOffset: Long, val zip64: Boolean)

/**
 * 從檔案最後 [tail] 個位元組裡找結尾記錄：簽名 0x06054b50，而且「位置 + 22 + 註解長度」剛好是檔案結尾。
 * 找不到（檔案被截斷）回傳 null。[fileSize] 是整個檔案的大小（用來算出結尾記錄在檔案裡的位置）。
 */
internal fun findEndRecord(tail: ByteArray, fileSize: Long): EndRecord? {
    fun u16(i: Int) = (tail[i].toInt() and 0xff) or ((tail[i + 1].toInt() and 0xff) shl 8)
    fun u32(i: Int) = u16(i).toLong() or (u16(i + 2).toLong() shl 16)
    var i = tail.size - 22
    val stop = maxOf(0, tail.size - 22 - 65535)
    while (i >= stop) {
        if (u32(i) == 0x06054b50L && i + 22 + u16(i + 20) == tail.size) {
            val total = u16(i + 10)
            val cdSize = u32(i + 12)
            val cdOffset = u32(i + 16)
            val locator = i >= 20 && u32(i - 20) == 0x07064b50L
            val zip64 = locator || total == 0xffff || cdOffset == 0xffffffffL || cdSize == 0xffffffffL
            return EndRecord(total, cdSize, cdOffset, fileSize - (tail.size - i), zip64)
        }
        i--
    }
    return null
}
