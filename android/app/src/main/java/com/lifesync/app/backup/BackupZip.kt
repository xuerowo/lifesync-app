package com.lifesync.app.backup

import com.lifesync.app.files.DirSync
import com.lifesync.app.gallery.GalleryStore
import java.io.BufferedOutputStream
import java.io.ByteArrayOutputStream
import java.io.EOFException
import java.io.File
import java.io.FileInputStream
import java.io.FileNotFoundException
import java.io.FileOutputStream
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.nio.ByteBuffer
import java.nio.charset.CharacterCodingException
import java.nio.charset.CodingErrorAction
import java.security.MessageDigest
import java.util.TimeZone
import java.util.concurrent.atomic.AtomicLong
import java.util.zip.CRC32
import java.util.zip.ZipException
import java.util.zip.ZipInputStream

/**
 * 把暫存檔改成正式檔名，但**絕不取代**已經存在的檔案。
 * 回傳 false = 目的地已經有檔案（暫存檔還在，由呼叫端刪）；成功時暫存檔不見了；其他失敗丟 IOException。
 * Android 用 `Os.link` + 刪掉暫存檔（link 遇到已存在的檔案一定失敗，不會有「先檢查再改名」的空檔）。
 */
fun interface NoReplaceMove {
    fun move(from: File, to: File): Boolean
}

/**
 * 還原圖庫時寫到哪裡。
 * @param galleryDir 圖庫資料夾（filesDir/gallery）
 * @param tempDir 解壓中的暫存檔放這裡（同一個檔案系統、但不在圖庫資料夾裡，圖庫的清單永遠看不到半截的檔案）
 * @param freeBytes 還剩多少空間（Android 用 File.usableSpace）
 */
class GalleryTarget(
    val galleryDir: File,
    val tempDir: File,
    val dirSync: DirSync,
    val moveNoReplace: NoReplaceMove,
    val freeBytes: () -> Long = { tempDir.usableSpace },
)

/**
 * 完整備份 zip 的匯出、讀取、解圖庫（手機版第 5 階段，第 5 階段計畫 D15～D17）。
 * 全部只對 InputStream／OutputStream 和資料夾做事，系統的「建立文件」「開啟文件」在 BackupZipPlugin.kt。
 *
 * zip 的樣子（D15）：依序 `manifest.json`（DEFLATE）、`lifesync-data.json`（DEFLATE）、`gallery/<名稱>`（STORED，依名稱排序）；
 * 每個項目寫檔頭之前就算好 CRC 和大小（圖片先讀一遍算 CRC、SHA-256），沒有 data descriptor；檔名 UTF-8（旗標第 11 位元）；
 * 不用 zip64。細節見 [ZipWriter]。
 */
object BackupZip {
    private const val BUFFER = 64 * 1024
    /** 還原前要多留的空間 */
    const val SPACE_MARGIN = 64L * 1024 * 1024
    /** 解壓後的總量超過這個、而且是讀進來的 [BOMB_RATIO] 倍以上，就當成壓縮炸彈 */
    private const val BOMB_MIN_BYTES = 64L * 1024 * 1024
    private const val BOMB_RATIO = 200
    private val tempCounter = AtomicLong(System.currentTimeMillis())

    // ---------------------------------------------------------------------------
    // 匯出
    // ---------------------------------------------------------------------------

    data class ExportImage(val name: String, val file: File, val bytes: Long, val crc: Long, val sha256: String)

    data class ExportResult(
        val imageCount: Int,
        /** zip 的大小 */
        val zipBytes: Long,
        /** 圖庫裡有、但沒放進去的檔案（名稱不安全、結尾是點或空白、超過 256 MB、讀的時候不見了） */
        val skippedImages: Int,
        val missingReferencedImages: Long,
    )

    /** 圖庫資料夾裡要匯出的檔案（依名稱排序；暫存檔 `*.tmp` 不算）和沒放進去的張數 */
    fun listGallery(galleryDir: File): Pair<List<File>, Int> {
        val files = galleryDir.listFiles() ?: return emptyList<File>() to 0
        var skipped = 0
        val ok = ArrayList<File>()
        for (f in files) {
            if (!f.isFile) continue
            // 各外掛寫一半的暫存檔（GalleryCrypto 的 <名稱>.<亂數>.tmp、圖庫匯入的 .import-<亂數>.tmp 等）
            if (GalleryStore.isTempName(f.name) || f.name.endsWith(".tmp", ignoreCase = true)) continue
            if (!BackupRules.isRestorableGalleryName(f.name) || f.length() > BackupRules.MAX_IMAGE_BYTES) {
                skipped++
                continue
            }
            ok.add(f)
        }
        ok.sortBy { it.name }
        return ok to skipped
    }

    /**
     * 寫出整個備份到 [out]（不會關掉 [out]）。
     * @param dataJson 畫面用 backupDataJson(data) 產生的文字
     * @param missingReferencedImages 資料用到、但這台沒有的圖片張數（畫面算好傳進來，D18）
     */
    fun export(
        out: OutputStream,
        dataJson: String,
        galleryDir: File,
        createdAtMs: Long,
        missingReferencedImages: Long,
        cancel: Cancellation,
        progress: (BackupProgress) -> Unit,
        zone: TimeZone = TimeZone.getDefault(),
    ): ExportResult {
        val dataBytes = dataJson.toByteArray(Charsets.UTF_8)
        if (dataBytes.size > BackupRules.MAX_DATA_BYTES) throw BackupZipException(BackupErrorCode.TOO_LARGE, "Data is larger than 64 MB")
        val (files, listedSkipped) = listGallery(galleryDir)
        var skipped = listedSkipped
        val imageBytesTotal = files.sumOf { it.length() }
        // 和電腦版一樣：圖片合計大小的兩倍（先讀一遍算 CRC 和 SHA-256，再讀一遍寫進 zip）
        val bytesTotal = imageBytesTotal * 2
        var bytesDone = 0L
        progress(BackupProgress("export", 0, files.size, 0, bytesTotal))

        // 第一遍：每張圖算 CRC、SHA-256、大小（STORED 的檔頭要先寫這些）
        val images = ArrayList<ExportImage>(files.size)
        for (f in files) {
            // 取消在下面讀檔的迴圈裡檢查（每讀一段一次，空檔也會檢查一次）
            val crc = CRC32()
            val md = MessageDigest.getInstance("SHA-256")
            var n = 0L
            try {
                FileInputStream(f).use { input ->
                    val buf = ByteArray(BUFFER)
                    while (true) {
                        cancel.check()
                        val r = input.read(buf)
                        if (r < 0) break
                        crc.update(buf, 0, r)
                        md.update(buf, 0, r)
                        n += r
                        bytesDone += r
                    }
                }
            } catch (e: BackupZipException) {
                // 取消（CANCELLED）也是 IOException：照原樣丟出去，不要變成「讀不到圖片」
                throw e
            } catch (e: FileNotFoundException) {
                skipped++
                continue
            } catch (e: IOException) {
                throw BackupZipException(BackupErrorCode.FILE_ERROR, "Could not read gallery image ${f.name}", e)
            }
            if (n > BackupRules.MAX_IMAGE_BYTES) {
                skipped++
                continue
            }
            images.add(ExportImage(f.name, f, n, crc.value, hex(md.digest())))
            progress(BackupProgress("export", 0, files.size, bytesDone, bytesTotal))
        }

        val dataSha = hex(MessageDigest.getInstance("SHA-256").digest(dataBytes))
        val manifest = BackupRules.Manifest(
            createdAt = IsoTime.format(createdAtMs),
            createdBy = "phone",
            dataBytes = dataBytes.size.toLong(),
            dataSha256 = dataSha,
            gallery = images.map { BackupRules.ManifestImage(it.name, it.bytes, it.sha256) },
            missingReferencedImages = missingReferencedImages,
        )
        val manifestBytes = BackupRules.manifestJson(manifest).toByteArray(Charsets.UTF_8)
        val manifestDeflated = deflateRaw(manifestBytes)
        val dataDeflated = deflateRaw(dataBytes)

        // 先算整個 zip 多大：超過 4 GB 就不寫（不用 zip64）
        var total = 22L + zipOverhead(BackupRules.MANIFEST_ENTRY) + manifestDeflated.size + zipOverhead(BackupRules.DATA_ENTRY) + dataDeflated.size
        for (img in images) total += zipOverhead(BackupRules.GALLERY_ENTRY_PREFIX + img.name) + img.bytes
        if (total > BackupRules.MAX_ZIP_BYTES || images.size + 2 >= BackupRules.MAX_ZIP_ENTRIES) {
            throw BackupZipException(BackupErrorCode.TOO_LARGE, "Backup would be larger than 4 GB (zip64 is not supported)")
        }

        val dos = DosTime.of(createdAtMs, zone)
        val buffered = BufferedOutputStream(out, BUFFER)
        val zip = ZipWriter(buffered)
        try {
            zip.begin(BackupRules.MANIFEST_ENTRY, ZipWriter.METHOD_DEFLATED, crcOf(manifestBytes), manifestDeflated.size.toLong(), manifestBytes.size.toLong(), dos)
            zip.write(manifestDeflated)
            zip.begin(BackupRules.DATA_ENTRY, ZipWriter.METHOD_DEFLATED, crcOf(dataBytes), dataDeflated.size.toLong(), dataBytes.size.toLong(), dos)
            zip.write(dataDeflated)
            images.forEachIndexed { index, img ->
                cancel.check()
                zip.begin(BackupRules.GALLERY_ENTRY_PREFIX + img.name, ZipWriter.METHOD_STORED, img.crc, img.bytes, img.bytes, dos)
                // 第二遍：照第一遍的大小寫，邊寫邊再算一次 CRC（檔案在這之間被換掉就整個失敗，不寫出對不上的 zip）
                val crc = CRC32()
                var left = img.bytes
                try {
                    FileInputStream(img.file).use { input ->
                        val buf = ByteArray(BUFFER)
                        while (left > 0) {
                            cancel.check()
                            val r = input.read(buf, 0, minOf(left, buf.size.toLong()).toInt())
                            if (r < 0) break
                            crc.update(buf, 0, r)
                            zip.write(buf, 0, r)
                            left -= r
                            bytesDone += r
                        }
                        if (left > 0 || input.read() >= 0 || crc.value != img.crc) {
                            throw BackupZipException(BackupErrorCode.FILE_ERROR, "Gallery image ${img.name} changed during export")
                        }
                    }
                } catch (e: BackupZipException) {
                    throw e
                } catch (e: IOException) {
                    throw BackupZipException(BackupErrorCode.FILE_ERROR, "Could not read gallery image ${img.name}", e)
                }
                progress(BackupProgress("export", index + 1, images.size, bytesDone, bytesTotal))
            }
            val zipBytes = zip.finish()
            buffered.flush()
            return ExportResult(images.size, zipBytes, skipped, missingReferencedImages)
        } catch (e: BackupZipException) {
            throw e
        } catch (e: IOException) {
            if (isNoSpace(e)) throw BackupZipException(BackupErrorCode.NO_SPACE, "Not enough space to save the backup", e)
            throw BackupZipException(BackupErrorCode.FILE_ERROR, "Could not write the backup", e)
        }
    }

    private fun crcOf(bytes: ByteArray): Long = CRC32().also { it.update(bytes) }.value

    // ---------------------------------------------------------------------------
    // 讀取（還原第一步：只讀出 manifest 和資料，其他項目讀過去檢查，什麼都不改）
    // ---------------------------------------------------------------------------

    /** 之後要解出來的一張圖：zip 裡的項目名稱、圖庫檔名、大小、SHA-256（沒有 manifest 的舊資料夾備份是 null） */
    data class RestoreItem(val entryName: String, val name: String, val bytes: Long, val sha256: String?)

    data class OpenedZip(
        val dataJson: String,
        val manifest: BackupRules.Manifest?,
        /** 能還原的圖片張數（= items.size） */
        val imageCount: Int,
        /** 能還原的圖片合計幾個位元組 */
        val totalBytes: Long,
        /** 不認得或名稱不安全、略過的項目 */
        val ignoredEntries: Int,
        /** 太大、大小和 manifest 不符、manifest 有列但 zip 裡沒有的圖片 */
        val badImages: Int,
        /** 資料所在的位置（'' 或沒有 manifest 時的 '某資料夾/'） */
        val root: String,
        val items: List<RestoreItem>,
    )

    private class SeenEntry(val name: String, val bytes: Long)

    /**
     * 從頭讀到尾一遍：收下 manifest.json 和資料，其他項目讀過去（ZipInputStream 會檢查每個項目的 CRC），
     * 最後確認檔案結尾的記錄在、項目數對得上（沒有被截斷）。不會關掉 [input]。
     * @param sizeHint 檔案大小（進度用；不知道時給 0）
     */
    fun read(input: InputStream, cancel: Cancellation, progress: (BackupProgress) -> Unit, sizeHint: Long = 0): OpenedZip {
        val tap = TapInputStream(input, BackupRules.MAX_ZIP_BYTES, cancel)
        val zin = ZipInputStream(tap, Charsets.UTF_8)
        val entries = ArrayList<SeenEntry>()
        val entryNames = HashSet<String>()
        var manifestBytes: ByteArray? = null
        var manifestCount = 0
        var manifestTotal = 0
        var rootData: ByteArray? = null
        var rootDataCount = 0
        var rootDataTooLarge = false
        // 沒有 manifest 的舊資料夾備份：往下一層的 '某資料夾/lifesync-data.json'；只留第一個資料夾的內容（有兩個資料夾就是 AMBIGUOUS）
        val nestedCounts = HashMap<String, Int>()
        var nestedRoot: String? = null
        var nestedData: ByteArray? = null
        var nestedTooLarge = false
        var uncompressed = 0L
        var galleryish = 0

        fun countUncompressed(n: Long) {
            uncompressed += n
            if (uncompressed > BackupRules.MAX_ZIP_BYTES || (uncompressed > BOMB_MIN_BYTES && uncompressed > BOMB_RATIO * maxOf(1L, tap.count))) {
                throw BackupZipException(BackupErrorCode.TOO_LARGE, "Zip expands to too much data")
            }
        }

        /** 讀完目前的項目；[keepLimit] > 0 時把內容留下來（超過就不留、回報太大） */
        fun readEntry(keepLimit: Long): Pair<ByteArray?, Long> {
            val keep = if (keepLimit > 0) ByteArrayOutputStream() else null
            var tooLarge = false
            var n = 0L
            val buf = ByteArray(BUFFER)
            while (true) {
                val r = zipRead(zin, buf)
                if (r < 0) break
                n += r
                countUncompressed(r.toLong())
                if (keep != null && !tooLarge) {
                    if (n > keepLimit) tooLarge = true else keep.write(buf, 0, r)
                }
            }
            return (if (keep != null && !tooLarge) keep.toByteArray() else null) to n
        }

        try {
            progress(BackupProgress("read", 0, 0, 0, sizeHint))
            while (true) {
                val entry = nextEntry(zin) ?: break
                val name = BackupRules.normalizeEntryName(entry.name)
                if (BackupRules.isRejectedByAndroidZipPathValidator(name)) {
                    throw BackupZipException(BackupErrorCode.CORRUPT, "Zip has an unsafe entry path")
                }
                if (entries.size >= BackupRules.MAX_ZIP_ENTRIES) throw BackupZipException(BackupErrorCode.TOO_LARGE, "Too many entries for a zip without zip64")
                // 名稱一模一樣的兩個項目：不知道哪一個才對（和電腦版一樣整個拒絕）
                if (!entryNames.add(name)) throw BackupZipException(BackupErrorCode.CORRUPT, "Zip has two entries named $name")
                when {
                    name == BackupRules.MANIFEST_ENTRY -> {
                        manifestCount++
                        val (bytes, n) = readEntry(BackupRules.MAX_MANIFEST_BYTES)
                        if (bytes == null) throw BackupZipException(BackupErrorCode.CORRUPT, "manifest.json is too large")
                        manifestBytes = bytes
                        // 我們寫的 zip 第一個就是 manifest，先拿它的張數當進度的分母
                        val parsed = BackupRules.parseManifest(String(bytes, Charsets.UTF_8))
                        if (parsed is BackupRules.ManifestResult.Ok) manifestTotal = parsed.manifest.gallery.size
                        entries.add(SeenEntry(name, n))
                    }
                    name == BackupRules.DATA_ENTRY -> {
                        rootDataCount++
                        val (bytes, n) = readEntry(BackupRules.MAX_DATA_BYTES)
                        rootData = bytes
                        rootDataTooLarge = bytes == null
                        entries.add(SeenEntry(name, n))
                    }
                    isNestedData(name) -> {
                        val root = name.substring(0, name.indexOf('/') + 1)
                        val count = (nestedCounts[root] ?: 0) + 1
                        nestedCounts[root] = count
                        if (nestedRoot == null) nestedRoot = root
                        val (bytes, n) = readEntry(if (root == nestedRoot && count == 1) BackupRules.MAX_DATA_BYTES else 0)
                        if (root == nestedRoot && count == 1) {
                            nestedData = bytes
                            nestedTooLarge = bytes == null
                        }
                        entries.add(SeenEntry(name, n))
                    }
                    else -> {
                        val (_, n) = readEntry(0)
                        entries.add(SeenEntry(name, n))
                        if (name.contains(BackupRules.GALLERY_ENTRY_PREFIX)) galleryish++
                    }
                }
                progress(BackupProgress("read", galleryish, manifestTotal, tap.count, sizeHint))
            }
            tap.drain()
            progress(BackupProgress("read", galleryish, manifestTotal, tap.count, sizeHint))
        } catch (e: BackupZipException) {
            throw e
        } catch (e: IOException) {
            throw readError(e)
        }

        val end = findEndRecord(tap.tail(), tap.count)
            ?: if (entries.isEmpty()) {
                // 一個項目都沒有、也沒有結尾記錄：根本不是 zip（例如選到一張圖片）
                throw BackupZipException(BackupErrorCode.NOT_BACKUP, "This file is not a zip")
            } else {
                throw BackupZipException(BackupErrorCode.CORRUPT, "Zip is truncated (no end record)")
            }
        if (end.zip64) throw BackupZipException(BackupErrorCode.TOO_LARGE, "zip64 is not supported")
        if (end.totalEntries != entries.size || end.cdOffset + end.cdSize != end.eocdOffset) {
            throw BackupZipException(BackupErrorCode.CORRUPT, "Zip directory does not match its entries")
        }

        val names = entries.map { it.name }
        val layout = when (val l = BackupRules.detectBackupLayout(names)) {
            is BackupRules.Layout.Found -> l
            is BackupRules.Layout.Failed -> when (l.code) {
                "NO_DATA" -> throw BackupZipException(BackupErrorCode.CORRUPT, "Backup has a manifest but no data")
                "AMBIGUOUS" -> throw BackupZipException(BackupErrorCode.NOT_BACKUP, "Zip has several lifesync-data.json folders")
                else -> throw BackupZipException(BackupErrorCode.NOT_BACKUP, "Zip has no lifesync-data.json")
            }
        }
        val root = layout.root
        val dataBytes: ByteArray = if (root == "") {
            if (rootDataCount > 1) throw BackupZipException(BackupErrorCode.CORRUPT, "Zip has lifesync-data.json twice")
            if (rootDataTooLarge) throw BackupZipException(BackupErrorCode.TOO_LARGE, "Data is larger than 64 MB")
            rootData ?: throw BackupZipException(BackupErrorCode.CORRUPT, "Data is missing")
        } else {
            if ((nestedCounts[root] ?: 0) > 1) throw BackupZipException(BackupErrorCode.CORRUPT, "Zip has lifesync-data.json twice")
            if (nestedTooLarge) throw BackupZipException(BackupErrorCode.TOO_LARGE, "Data is larger than 64 MB")
            nestedData ?: throw BackupZipException(BackupErrorCode.CORRUPT, "Data is missing")
        }

        var manifest: BackupRules.Manifest? = null
        if (layout.hasManifest) {
            if (manifestCount > 1) throw BackupZipException(BackupErrorCode.CORRUPT, "Zip has manifest.json twice")
            val text = strictUtf8(manifestBytes ?: throw BackupZipException(BackupErrorCode.CORRUPT, "manifest.json is missing"))
                ?: throw BackupZipException(BackupErrorCode.CORRUPT, "manifest.json is not valid JSON (not UTF-8)")
            manifest = when (val parsed = BackupRules.parseManifest(text)) {
                is BackupRules.ManifestResult.Ok -> parsed.manifest
                is BackupRules.ManifestResult.Failed -> throw BackupZipException(
                    when (parsed.code) {
                        "NOT_BACKUP" -> BackupErrorCode.NOT_BACKUP
                        "TOO_NEW" -> BackupErrorCode.TOO_NEW
                        else -> BackupErrorCode.CORRUPT
                    },
                    parsed.message,
                )
            }
            val sha = hex(MessageDigest.getInstance("SHA-256").digest(dataBytes))
            if (dataBytes.size.toLong() != manifest.dataBytes || sha != manifest.dataSha256) {
                throw BackupZipException(BackupErrorCode.CORRUPT, "Data does not match the manifest (edited or damaged)")
            }
        }

        // 哪些圖片能還原
        val listed = manifest?.gallery?.associateBy { it.name }
        val seen = HashSet<String>()
        val items = ArrayList<RestoreItem>()
        var ignored = 0
        var bad = 0
        for (e in entries) {
            when (val kind = BackupRules.classifyEntryName(e.name, root)) {
                is BackupRules.EntryKind.Manifest, is BackupRules.EntryKind.Data, is BackupRules.EntryKind.Directory -> Unit
                is BackupRules.EntryKind.Ignored -> ignored++
                is BackupRules.EntryKind.Gallery -> {
                    // 同名的項目在上面讀的時候就拒絕了，這裡一個名稱只會出現一次
                    seen.add(kind.name)
                    if (!BackupRules.isRestorableGalleryName(kind.name)) {
                        ignored++
                        continue
                    }
                    if (listed != null) {
                        val m = listed[kind.name]
                        when {
                            m == null -> ignored++
                            m.bytes != e.bytes || e.bytes > BackupRules.MAX_IMAGE_BYTES -> bad++
                            else -> items.add(RestoreItem(e.name, kind.name, m.bytes, m.sha256))
                        }
                    } else if (e.bytes > BackupRules.MAX_IMAGE_BYTES) {
                        bad++
                    } else {
                        items.add(RestoreItem(e.name, kind.name, e.bytes, null))
                    }
                }
            }
        }
        if (manifest != null) bad += manifest.gallery.count { it.name !in seen }

        return OpenedZip(
            dataJson = strictUtf8(dataBytes) ?: throw BackupZipException(BackupErrorCode.NOT_BACKUP, "lifesync-data.json is not UTF-8 text"),
            manifest = manifest,
            imageCount = items.size,
            totalBytes = items.sumOf { it.bytes },
            ignoredEntries = ignored,
            badImages = bad,
            root = root,
            items = items,
        )
    }

    /** 嚴格的 UTF-8 解碼（壞掉的位元組回傳 null），開頭的 BOM 去掉：和電腦版的 TextDecoder('utf-8', { fatal: true }) 一樣 */
    private fun strictUtf8(bytes: ByteArray): String? = try {
        val text = Charsets.UTF_8.newDecoder()
            .onMalformedInput(CodingErrorAction.REPORT)
            .onUnmappableCharacter(CodingErrorAction.REPORT)
            .decode(ByteBuffer.wrap(bytes))
            .toString()
        if (text.isNotEmpty() && text[0] == BOM) text.substring(1) else text
    } catch (e: CharacterCodingException) {
        null
    }

    private const val BOM = '﻿'

    private fun isNestedData(name: String): Boolean {
        val parts = name.split('/')
        return parts.size == 2 && parts[1] == BackupRules.DATA_ENTRY && BackupRules.isPlainEntryName(name)
    }

    /** 下一個項目；檔名不是 UTF-8 時 ZipInputStream 丟 IllegalArgumentException */
    private fun nextEntry(zin: ZipInputStream) = try {
        zin.nextEntry
    } catch (e: IllegalArgumentException) {
        throw BackupZipException(BackupErrorCode.NOT_UTF8, "Zip entry names are not UTF-8", e)
    }

    private fun zipRead(zin: ZipInputStream, buf: ByteArray): Int = zin.read(buf, 0, buf.size)

    private fun readError(e: IOException): BackupZipException = when (e) {
        is BackupZipException -> e
        is EOFException -> BackupZipException(BackupErrorCode.CORRUPT, "Zip is truncated", e)
        is ZipException -> {
            val msg = e.message ?: ""
            when {
                // Android 14 起的 ZipPathValidator（見 BackupRules.isRejectedByAndroidZipPathValidator）
                msg.contains("Invalid zip entry path") -> BackupZipException(BackupErrorCode.CORRUPT, "Zip has an unsafe entry path", e)
                else -> BackupZipException(BackupErrorCode.CORRUPT, "Zip is damaged: $msg", e)
            }
        }
        else -> BackupZipException(BackupErrorCode.FILE_ERROR, "Could not read the zip", e)
    }

    // ---------------------------------------------------------------------------
    // 解圖庫（還原第二步：再從頭讀一遍，只解 [OpenedZip.items]，絕不覆蓋）
    // ---------------------------------------------------------------------------

    data class RestoreResult(
        /** 新加進圖庫的張數 */
        val added: Int,
        /** 本機已經有、內容相同，略過的張數 */
        val skippedSame: Int,
        /** 本機已經有同名、但內容不同（保留本機的） */
        val conflicts: List<String>,
        /** 讀不出來、大小或 SHA-256 不符、zip 裡找不到，沒解出來的張數 */
        val failed: Int,
    )

    /**
     * D17：圖庫裡已經有同名的檔案時絕不覆蓋：內容相同 → skippedSame；不同 → 保留本機的、列進 conflicts。
     * 新的先寫到 [GalleryTarget.tempDir]、寫到磁碟、核對 SHA-256（有 manifest 時）和大小，再用 [NoReplaceMove] 放進圖庫。
     * 一張讀寫失敗算進 failed、繼續下一張；空間不夠（NO_SPACE）、zip 讀不下去（CORRUPT）、取消時整個停下來。
     * 停下來時，已經放進圖庫的圖片留著（都是新檔，沒有蓋掉任何東西），寫到一半的暫存檔刪掉。不會關掉 [input]。
     * @param alreadyFailed 讀取時就知道解不出來的張數（[OpenedZip.badImages]：manifest 有列但 zip 裡沒有、大小不符、太大），算進 failed
     */
    fun restoreGallery(
        input: InputStream,
        items: List<RestoreItem>,
        target: GalleryTarget,
        cancel: Cancellation,
        progress: (BackupProgress) -> Unit,
        alreadyFailed: Int = 0,
    ): RestoreResult {
        val pending = LinkedHashMap<String, RestoreItem>()
        for (item in items) pending[item.entryName] = item
        val bytesTotal = items.sumOf { it.bytes }
        ensureDir(target.galleryDir, target.dirSync)
        ensureDir(target.tempDir, target.dirSync)
        val needed = items.filter { !File(target.galleryDir, it.name).exists() }.sumOf { it.bytes }
        if (needed > 0 && target.freeBytes() < needed + SPACE_MARGIN) {
            throw BackupZipException(BackupErrorCode.NO_SPACE, "Not enough space to restore the gallery")
        }

        var added = 0
        var same = 0
        var failed = alreadyFailed
        val conflicts = ArrayList<String>()
        var done = 0
        var bytesDone = 0L
        progress(BackupProgress("restoreGallery", 0, items.size, 0, bytesTotal))

        val tap = TapInputStream(input, BackupRules.MAX_ZIP_BYTES, cancel)
        val zin = ZipInputStream(tap, Charsets.UTF_8)
        try {
            while (pending.isNotEmpty()) {
                val entry = nextEntry(zin) ?: break
                val entryName = BackupRules.normalizeEntryName(entry.name)
                if (BackupRules.isRejectedByAndroidZipPathValidator(entryName)) {
                    throw BackupZipException(BackupErrorCode.CORRUPT, "Zip has an unsafe entry path")
                }
                val item = pending.remove(entryName) ?: continue
                cancel.check()
                val finalFile = File(target.galleryDir, item.name)
                val outcome = try {
                    restoreOne(zin, item, finalFile, target, cancel)
                } catch (e: BackupZipException) {
                    // 這一張讀寫失敗（不是空間不夠、不是取消）：算失敗，繼續下一張（和電腦版一樣）
                    if (e.code != BackupErrorCode.FILE_ERROR) throw e
                    Outcome.FAILED
                }
                when (outcome) {
                    Outcome.ADDED -> added++
                    Outcome.SAME -> same++
                    Outcome.CONFLICT -> conflicts.add(item.name)
                    Outcome.FAILED -> failed++
                }
                done++
                bytesDone += item.bytes
                progress(BackupProgress("restoreGallery", done, items.size, bytesDone, bytesTotal))
            }
        } catch (e: BackupZipException) {
            throw e
        } catch (e: IOException) {
            throw readError(e)
        }
        failed += pending.size
        return RestoreResult(added, same, conflicts, failed)
    }

    private enum class Outcome { ADDED, SAME, CONFLICT, FAILED }

    private fun restoreOne(zin: ZipInputStream, item: RestoreItem, finalFile: File, target: GalleryTarget, cancel: Cancellation): Outcome {
        if (finalFile.exists()) {
            if (!finalFile.isFile) return Outcome.CONFLICT
            val incoming = item.sha256 ?: try {
                (hashEntry(zin, null, cancel) ?: return Outcome.FAILED).first
            } catch (e: ZipException) {
                return Outcome.FAILED
            }
            return if (sha256Of(finalFile, cancel) == incoming) Outcome.SAME else Outcome.CONFLICT
        }
        val temp = File(target.tempDir, "restore-${tempCounter.incrementAndGet()}.tmp")
        try {
            val result = try {
                FileOutputStream(temp).use { out ->
                    val r = hashEntry(zin, out, cancel)
                    out.flush()
                    out.fd.sync()
                    r
                }
            } catch (e: BackupZipException) {
                throw e
            } catch (e: ZipException) {
                null
            } catch (e: EOFException) {
                throw e
            } catch (e: IOException) {
                if (isNoSpace(e)) throw BackupZipException(BackupErrorCode.NO_SPACE, "Not enough space to restore the gallery", e)
                throw BackupZipException(BackupErrorCode.FILE_ERROR, "Could not write a gallery image", e)
            } ?: return Outcome.FAILED
            val (sha, bytes) = result
            if (bytes != item.bytes || (item.sha256 != null && sha != item.sha256)) return Outcome.FAILED
            val moved = try {
                target.moveNoReplace.move(temp, finalFile)
            } catch (e: IOException) {
                if (isNoSpace(e)) throw BackupZipException(BackupErrorCode.NO_SPACE, "Not enough space to restore the gallery", e)
                throw BackupZipException(BackupErrorCode.FILE_ERROR, "Could not move a gallery image into place", e)
            }
            if (!moved) {
                // 這之間別的地方（例如圖庫同步下載）剛好放了同名的檔案
                return if (sha256Of(finalFile, cancel) == sha) Outcome.SAME else Outcome.CONFLICT
            }
            try {
                target.dirSync.sync(target.galleryDir)
            } catch (_: Exception) {
                // 盡力而為
            }
            return Outcome.ADDED
        } finally {
            if (temp.exists()) temp.delete()
        }
    }

    /**
     * 讀完目前的項目，邊讀邊算 SHA-256（[out] 不是 null 時也寫過去）；超過 256 MB 回傳 null。
     * CRC 不符時 ZipInputStream 丟 ZipException（在 [restoreOne] 算成失敗）；回傳 (sha256, 位元組數)。
     */
    private fun hashEntry(zin: ZipInputStream, out: OutputStream?, cancel: Cancellation): Pair<String, Long>? {
        val md = MessageDigest.getInstance("SHA-256")
        var n = 0L
        val buf = ByteArray(BUFFER)
        while (true) {
            cancel.check()
            val r = zin.read(buf, 0, buf.size)
            if (r < 0) break
            n += r
            if (n > BackupRules.MAX_IMAGE_BYTES) return null
            md.update(buf, 0, r)
            out?.write(buf, 0, r)
        }
        return hex(md.digest()) to n
    }

    fun sha256Of(file: File, cancel: Cancellation): String {
        val md = MessageDigest.getInstance("SHA-256")
        try {
            FileInputStream(file).use { input ->
                val buf = ByteArray(BUFFER)
                while (true) {
                    cancel.check()
                    val r = input.read(buf)
                    if (r < 0) break
                    md.update(buf, 0, r)
                }
            }
        } catch (e: BackupZipException) {
            throw e
        } catch (e: IOException) {
            throw BackupZipException(BackupErrorCode.FILE_ERROR, "Could not read local gallery image ${file.name}", e)
        }
        return hex(md.digest())
    }

    private fun ensureDir(dir: File, dirSync: DirSync) {
        if (dir.isDirectory) return
        if (!dir.mkdirs() && !dir.isDirectory) throw BackupZipException(BackupErrorCode.FILE_ERROR, "Could not create folder ${dir.name}")
        dir.parentFile?.let {
            try {
                dirSync.sync(it)
            } catch (_: Exception) {
            }
        }
    }

    /** 刪掉前一次留下的解壓暫存檔（App 被系統砍掉時才會有）；回傳刪了幾個 */
    fun cleanTemps(tempDir: File): Int {
        val files = tempDir.listFiles() ?: return 0
        return files.count { it.isFile && it.name.endsWith(".tmp") && it.delete() }
    }
}
