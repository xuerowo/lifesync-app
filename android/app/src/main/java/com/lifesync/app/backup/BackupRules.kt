package com.lifesync.app.backup

import com.lifesync.app.gallery.GalleryNames

/**
 * 完整備份 zip 的格式規則（手機版第 5 階段，第 5 階段計畫 D15）。
 * 和 src/shared/backupZip.ts、src/shared/galleryNames.ts 的規則逐條相同（電腦和畫面用那兩份；這裡是 Kotlin 版）。
 * 改這裡時兩邊要一起改，測試（BackupZipTest）用和 TypeScript 測試相同的名單比對。
 */
object BackupRules {
    /** manifest.json 的 format */
    const val BACKUP_FORMAT = "lifesync-full-backup"
    /** 這個版本寫的 manifest 版本；讀到比這個新的一律拒絕 */
    const val BACKUP_VERSION = 1

    const val MANIFEST_ENTRY = "manifest.json"
    const val DATA_ENTRY = "lifesync-data.json"
    const val GALLERY_ENTRY_PREFIX = "gallery/"

    /** 資料（lifesync-data.json）解壓後最多幾個位元組 */
    const val MAX_DATA_BYTES = 64L * 1024 * 1024
    /** 一張圖片最多幾個位元組 */
    const val MAX_IMAGE_BYTES = 256L * 1024 * 1024
    /** manifest.json 最多幾個位元組 */
    const val MAX_MANIFEST_BYTES = 16L * 1024 * 1024
    /** 不用 zip64 時，整個 zip 和每個項目的大小上限（4 GB − 1） */
    const val MAX_ZIP_BYTES = 0xffffffffL
    /** 不用 zip64 時，zip 最多幾個項目 */
    const val MAX_ZIP_ENTRIES = 0xffff

    /** 圖庫檔名最多幾個位元組（UTF-8） */
    const val MAX_GALLERY_NAME_BYTES = GalleryNames.MAX_NAME_BYTES

    /** 能不能當圖庫檔名（和 galleryNames.ts 的 isSafeGalleryName 相同；規則在 WP5 的 GalleryNames.kt，這裡只轉手） */
    fun isSafeGalleryName(name: String): Boolean = GalleryNames.isSafeName(name)

    /**
     * 這台手機要不要收下（匯出時放進去、還原時解出來）這個圖庫檔名：安全，而且最後一個字不是 '.' 或空白
     * （第 5 階段計畫修訂 C3：Windows 存檔時會默默去掉結尾的點和空白，這種名字同步時一律當成「名稱有問題」）。
     * manifest 的檢查仍只用 isSafeGalleryName（和電腦一樣），這種名字的圖片只是略過、算進 ignoredEntries。
     */
    fun isRestorableGalleryName(name: String): Boolean = GalleryNames.isSyncableName(name)

    /**
     * 讀 zip 時項目名稱的第一道處理：反斜線換成 '/'。
     * Windows PowerShell 5.1 的 Compress-Archive 用反斜線當路徑分隔（'gallery\x.png'）。
     * 一定要在所有名稱檢查（'..'、開頭 '/'、磁碟機、空的段）之前做，之後的檢查看到的就都是 '/'，不會因此多出能穿越的路徑。
     */
    fun normalizeEntryName(raw: String): String = raw.replace('\\', '/')

    /** zip 項目名稱能不能看（和 backupZip.ts 的 isPlainEntryName 相同） */
    fun isPlainEntryName(entry: String): Boolean {
        if (entry.isEmpty() || entry.contains('\\') || entry.startsWith("/")) return false
        if (entry.length >= 2 && entry[1] == ':' && (entry[0] in 'A'..'Z' || entry[0] in 'a'..'z')) return false
        if (entry.any { it.code < 0x20 || it.code == 0x7f }) return false
        val body = if (entry.endsWith("/")) entry.substring(0, entry.length - 1) else entry
        return body.split('/').all { it.isNotEmpty() && it != "." && it != ".." }
    }

    /** classifyEntryName 的結果 */
    sealed class EntryKind {
        object Manifest : EntryKind()
        object Data : EntryKind()
        data class Gallery(val name: String) : EntryKind()
        /** 資料夾項目（名稱以 '/' 結尾），不算略過 */
        object Directory : EntryKind()
        /** 不認得或不安全，略過並計數 */
        object Ignored : EntryKind()
    }

    /**
     * zip 裡的一個項目是什麼（和 backupZip.ts 的 classifyEntryName 相同）。
     * @param root detectBackupLayout 找到的位置：'' 是最上層，'某資料夾/' 是往下一層
     */
    fun classifyEntryName(entry: String, root: String = ""): EntryKind {
        if (!isPlainEntryName(entry)) return EntryKind.Ignored
        if (entry.endsWith("/")) return EntryKind.Directory
        if (!entry.startsWith(root)) return EntryKind.Ignored
        val rest = entry.substring(root.length)
        if (rest == MANIFEST_ENTRY && root == "") return EntryKind.Manifest
        if (rest == DATA_ENTRY) return EntryKind.Data
        if (rest.startsWith(GALLERY_ENTRY_PREFIX)) {
            val name = rest.substring(GALLERY_ENTRY_PREFIX.length)
            if (isSafeGalleryName(name)) return EntryKind.Gallery(name)
        }
        return EntryKind.Ignored
    }

    /** detectBackupLayout 的結果 */
    sealed class Layout {
        /** hasManifest = true 時 root 一定是 '' */
        data class Found(val hasManifest: Boolean, val root: String) : Layout()
        /** NOT_BACKUP：找不到 lifesync-data.json；AMBIGUOUS：往下一層有好幾個；NO_DATA：有 manifest 但沒有資料 */
        data class Failed(val code: String) : Layout()
    }

    /** 看 zip 裡所有項目名稱，決定是哪一種備份、資料在哪（和 backupZip.ts 的 detectBackupLayout 相同） */
    fun detectBackupLayout(entries: Collection<String>): Layout {
        val plain = entries.filter(::isPlainEntryName)
        if (MANIFEST_ENTRY in plain) {
            return if (DATA_ENTRY in plain) Layout.Found(true, "") else Layout.Failed("NO_DATA")
        }
        if (DATA_ENTRY in plain) return Layout.Found(false, "")
        val roots = LinkedHashSet<String>()
        for (e in plain) {
            val parts = e.split('/')
            if (parts.size == 2 && parts[1] == DATA_ENTRY) roots.add("${parts[0]}/")
        }
        if (roots.isEmpty()) return Layout.Failed("NOT_BACKUP")
        if (roots.size > 1) return Layout.Failed("AMBIGUOUS")
        return Layout.Found(false, roots.first())
    }

    /**
     * Android 14 起（targetSdk 34 以上）ZipInputStream 自己會拒絕的項目名稱：以 '/' 開頭，或有一段是 '..'
     * （dalvik.system.ZipPathValidator 的預設檢查）。電腦上的 Java 沒有這個檢查，這裡照著做，讓測試和手機上的行為一樣：
     * 有這種名稱的 zip 整個拒絕（電腦版是略過那個項目）。
     */
    fun isRejectedByAndroidZipPathValidator(entry: String): Boolean =
        entry.startsWith("/") || entry.split('/').any { it == ".." }

    // ---------------------------------------------------------------------------
    // manifest.json
    // ---------------------------------------------------------------------------

    data class ManifestImage(val name: String, val bytes: Long, val sha256: String)

    data class Manifest(
        val createdAt: String,
        /** 'desktop' 或 'phone' */
        val createdBy: String,
        val dataBytes: Long,
        val dataSha256: String,
        val gallery: List<ManifestImage>,
        val missingReferencedImages: Long,
    )

    /** parseManifest 的結果；code 和 backupZip.ts 的 ManifestErrorCode 相同（NOT_JSON、NOT_BACKUP、TOO_NEW、BAD_MANIFEST） */
    sealed class ManifestResult {
        data class Ok(val manifest: Manifest) : ManifestResult()
        data class Failed(val code: String, val message: String) : ManifestResult()
    }

    private val SHA256_RE = Regex("^[0-9a-f]{64}$")
    /** JavaScript 的 Number.MAX_SAFE_INTEGER */
    private const val MAX_SAFE_INTEGER = 9007199254740991.0

    private fun safeInteger(v: Any?): Long? {
        if (v !is Double || v.isNaN() || v.isInfinite() || v != Math.floor(v) || Math.abs(v) > MAX_SAFE_INTEGER) return null
        return v.toLong()
    }

    private fun size(v: Any?, max: Long): Long? = safeInteger(v)?.takeIf { it in 0..max }

    private fun sha(v: Any?): String? = (v as? String)?.takeIf { SHA256_RE.matches(it) }

    /**
     * 讀 manifest.json 並檢查（和 backupZip.ts 的 parseManifest 逐條相同）：
     * format 一定要是 'lifesync-full-backup'；version 是比 1 大的整數就 TOO_NEW（先檢查這個）；不是 1 算 BAD_MANIFEST；
     * createdAt 看得懂的時間、createdBy 'desktop' 或 'phone'；data.bytes 0～64 MB、data.sha256 64 碼小寫十六進位；
     * gallery 每一筆 name 安全、不重複、bytes 0～256 MB、sha256 同上；missingReferencedImages 0 以上的整數。多的欄位不管。
     */
    fun parseManifest(text: String): ManifestResult {
        val value = try {
            StrictJson.parse(text)
        } catch (e: StrictJson.JsonException) {
            return ManifestResult.Failed("NOT_JSON", "manifest.json 不是正確的 JSON")
        }
        fun bad(why: String) = ManifestResult.Failed("BAD_MANIFEST", "manifest.json 不正確：$why")
        if (value !is Map<*, *> || value["format"] != BACKUP_FORMAT) {
            return ManifestResult.Failed("NOT_BACKUP", "這不是 LifeSync 的完整備份")
        }
        val version = safeInteger(value["version"])
        if (version != null && version > BACKUP_VERSION) {
            return ManifestResult.Failed("TOO_NEW", "這份備份是比較新的版本（第 $version 版）做的，請先更新 LifeSync")
        }
        if (version != BACKUP_VERSION.toLong()) return bad("version")
        val createdAt = value["createdAt"]
        if (createdAt !is String || !IsoTime.isParsable(createdAt)) return bad("createdAt")
        val createdBy = value["createdBy"]
        if (createdBy != "desktop" && createdBy != "phone") return bad("createdBy")
        val data = value["data"] as? Map<*, *> ?: return bad("data")
        val dataBytes = size(data["bytes"], MAX_DATA_BYTES) ?: return bad("data")
        val dataSha = sha(data["sha256"]) ?: return bad("data")
        val galleryList = value["gallery"] as? List<*> ?: return bad("gallery")
        if (galleryList.size > MAX_ZIP_ENTRIES) return bad("gallery")
        val seen = HashSet<String>()
        val gallery = ArrayList<ManifestImage>(galleryList.size)
        for (g in galleryList) {
            if (g !is Map<*, *>) return bad("gallery")
            val name = g["name"] as? String ?: return bad("gallery")
            if (!isSafeGalleryName(name) || !seen.add(name)) return bad("gallery")
            val bytes = size(g["bytes"], MAX_IMAGE_BYTES) ?: return bad("gallery")
            val imageSha = sha(g["sha256"]) ?: return bad("gallery")
            gallery.add(ManifestImage(name, bytes, imageSha))
        }
        val missing = safeInteger(value["missingReferencedImages"])
        if (missing == null || missing < 0) return bad("missingReferencedImages")
        return ManifestResult.Ok(Manifest(createdAt, createdBy as String, dataBytes, dataSha, gallery, missing))
    }

    /** 照 backupZip.ts 的 createManifest 的欄位順序，寫成 JSON.stringify(manifest, null, 2) 的樣子 */
    fun manifestJson(m: Manifest): String {
        val sb = StringBuilder()
        sb.append("{\n")
        sb.append("  \"format\": ").append(StrictJson.quote(BACKUP_FORMAT)).append(",\n")
        sb.append("  \"version\": ").append(BACKUP_VERSION).append(",\n")
        sb.append("  \"createdAt\": ").append(StrictJson.quote(m.createdAt)).append(",\n")
        sb.append("  \"createdBy\": ").append(StrictJson.quote(m.createdBy)).append(",\n")
        sb.append("  \"data\": {\n")
        sb.append("    \"bytes\": ").append(m.dataBytes).append(",\n")
        sb.append("    \"sha256\": ").append(StrictJson.quote(m.dataSha256)).append("\n")
        sb.append("  },\n")
        if (m.gallery.isEmpty()) {
            sb.append("  \"gallery\": [],\n")
        } else {
            sb.append("  \"gallery\": [\n")
            m.gallery.forEachIndexed { i, g ->
                sb.append("    {\n")
                sb.append("      \"name\": ").append(StrictJson.quote(g.name)).append(",\n")
                sb.append("      \"bytes\": ").append(g.bytes).append(",\n")
                sb.append("      \"sha256\": ").append(StrictJson.quote(g.sha256)).append("\n")
                sb.append(if (i == m.gallery.size - 1) "    }\n" else "    },\n")
            }
            sb.append("  ],\n")
        }
        sb.append("  \"missingReferencedImages\": ").append(m.missingReferencedImages).append("\n")
        sb.append("}")
        return sb.toString()
    }
}

/**
 * manifest 的 createdAt 看不看得懂。TypeScript 用 Date.parse（V8 什麼寫法都收），這裡只收 ISO 8601 的寫法：
 * `YYYY-MM-DD`、`YYYY-MM-DDTHH:mm`、加秒、加小數秒、加 `Z` 或 `±HH:mm`（兩邊程式寫的都是 toISOString 的樣子）。
 */
object IsoTime {
    private val ISO = Regex("^(\\d{4})-(\\d{2})-(\\d{2})(?:T(\\d{2}):(\\d{2})(?::(\\d{2})(?:\\.\\d{1,9})?)?(?:Z|[+-](\\d{2}):(\\d{2}))?)?$")

    fun isParsable(s: String): Boolean {
        val m = ISO.matchEntire(s) ?: return false
        val g = m.groupValues
        val month = g[2].toInt()
        val day = g[3].toInt()
        if (month !in 1..12 || day !in 1..31) return false
        if (g[4].isNotEmpty() && (g[4].toInt() > 24 || g[5].toInt() > 59)) return false
        if (g[6].isNotEmpty() && g[6].toInt() > 59) return false
        if (g[7].isNotEmpty() && (g[7].toInt() > 23 || g[8].toInt() > 59)) return false
        return true
    }

    /** 和 JavaScript 的 Date.prototype.toISOString 一樣的寫法（UTC、毫秒三位） */
    fun format(epochMs: Long): String {
        val f = java.text.SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", java.util.Locale.US)
        f.timeZone = java.util.TimeZone.getTimeZone("UTC")
        return f.format(java.util.Date(epochMs))
    }
}
