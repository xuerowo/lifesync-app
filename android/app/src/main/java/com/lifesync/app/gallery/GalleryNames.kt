package com.lifesync.app.gallery

import java.text.Normalizer
import java.util.Locale

/**
 * 圖庫檔名的規則，和畫面端 src/shared/galleryNames.ts 完全一樣（第 5 階段計畫 D4、第 5 階段計畫修訂 C2、C3）。
 * 兩邊的結果由 android/app/src/test/resources/gallery-names/cases.json 比對：
 * 那份檔案由 tests/galleryNamesKotlinParity.test.ts 用 TS 的結果產生並檢查，GalleryNamesTest.kt 拿同一份檢查 Kotlin。
 *
 * 注意 JavaScript 的字串是 UTF-16，這裡也一律用 Kotlin 的 Char（UTF-16 碼元）處理，
 * 「字元數」（40 字上限）才用 code point 算（和 JS 的 Array.from 一樣，落單的代理字元算一個）。
 * 不用正規表示式：Java 和 JavaScript 的 `.`、`$`、`\s` 意思不完全一樣，手寫比較不會出錯。
 */
object GalleryNames {
    /** 圖庫檔名最多幾個位元組（UTF-8） */
    const val MAX_NAME_BYTES = 200

    /** 新檔名裡原檔名部分最多幾個字（以字元算） */
    const val STEM_MAX_CHARS = 40

    /** 新檔名裡內容雜湊（SHA-256 十六進位）留前幾碼 */
    const val HASH_LENGTH = 16

    /** 原檔名整理完是空的時候用的名字 */
    const val EMPTY_STEM = "image"

    /** 下載中的暫存檔副檔名（和 TS 的 DOWNLOAD_TMP_EXT 相同） */
    private const val DOWNLOAD_TMP_EXT = ".download.tmp"

    /** 圖庫接受的圖片副檔名（和 TS 的 GALLERY_IMAGE_EXTENSIONS 相同，小寫） */
    val IMAGE_EXTENSIONS = listOf(".jpg", ".jpeg", ".png", ".gif", ".webp", ".bmp", ".svg")

    /** Windows 保留的裝置名稱（不分大小寫；有沒有副檔名都算） */
    private val RESERVED_DEVICE_NAMES = buildSet {
        addAll(listOf("con", "prn", "aux", "nul"))
        for (suffix in "0123456789¹²³") {
            add("com$suffix")
            add("lpt$suffix")
        }
    }

    /** 圖庫檔名裡不准出現的字元：Windows 不允許的 < > : " | ? *，以及控制字元 0x00-0x1F、0x7F（斜線另外檢查） */
    private fun isForbiddenNameChar(c: Char): Boolean = c in "<>:\"|?*" || c.code <= 0x1f || c.code == 0x7f

    /** 新檔名的原檔名部分要換成 '_' 的字元：< > : " / \ | ? * % # ~ 和控制字元（C0、DEL、C1） */
    private fun isReplacedStemChar(c: Char): Boolean = c in "<>:\"/\\|?*%#~" || c.code <= 0x1f || c.code in 0x7f..0x9f

    /**
     * JavaScript 正規表示式的 `\s`（也就是 String.prototype.trim 會去掉的字元）：
     * Tab、換行、垂直 Tab、換頁、歸位、空白、NBSP、U+1680、U+2000～U+200A、U+2028、U+2029、U+202F、U+205F、全形空白、BOM。
     */
    fun isJsWhitespace(c: Char): Boolean = when (c.code) {
        0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x20, 0xa0, 0x1680, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000, 0xfeff -> true
        in 0x2000..0x200a -> true
        else -> false
    }

    /** 字串用 UTF-8 存要幾個位元組（落單的代理字元算成 3 個位元組的替代字元，和 TextEncoder 一樣） */
    fun utf8ByteLength(s: String): Int {
        var bytes = 0
        var i = 0
        while (i < s.length) {
            val c = s[i].code
            when {
                c < 0x80 -> bytes += 1
                c < 0x800 -> bytes += 2
                c in 0xd800..0xdbff && i + 1 < s.length && s[i + 1].code in 0xdc00..0xdfff -> {
                    bytes += 4
                    i++
                }
                else -> bytes += 3
            }
            i++
        }
        return bytes
    }

    /**
     * 能不能當圖庫檔名（和 TS 的 isSafeGalleryName 相同）：
     * 不是空字串、`.`、`..`；沒有 `/`、`\`、`< > : " | ? *`、控制字元；不是 Windows 保留的裝置名稱；
     * 不以 `.download.tmp` 結尾；UTF-8 最多 200 個位元組。允許 `# % ~`、空白、結尾的點。
     */
    fun isSafeName(name: String): Boolean {
        if (name.isEmpty() || name == "." || name == "..") return false
        if (name.contains('/') || name.contains('\\')) return false
        if (name.any(::isForbiddenNameChar)) return false
        if (isReservedDeviceName(name)) return false
        if (name.endsWith(DOWNLOAD_TMP_EXT)) return false
        return utf8ByteLength(name) <= MAX_NAME_BYTES
    }

    /**
     * TS 的 `/^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(\..*)?$/i`：整個名稱是裝置名稱，或裝置名稱 + '.' + 任何字。
     * JS 的 `.` 不配對換行字元（\n、\r 已經被擋掉；剩 U+2028、U+2029），所以副檔名部分有這兩個字就不算保留名稱。
     * 不分大小寫只對 ASCII 字母（JS 的 /i 不會把非 ASCII 字母對到 ASCII）。
     */
    private fun isReservedDeviceName(name: String): Boolean {
        val dot = name.indexOf('.')
        val base = if (dot < 0) name else name.substring(0, dot)
        if (base.any { it.code >= 0x80 && it !in "¹²³" }) return false
        if (base.lowercase(Locale.ROOT) !in RESERVED_DEVICE_NAMES) return false
        if (dot < 0) return true
        return name.substring(dot + 1).none { it == ' ' || it == ' ' }
    }

    /**
     * 第 5 階段 C3：最後一個字是 `.` 或空白（JS 的 `\s`）的舊名字，Windows 存檔時會被默默改掉，
     * 圖庫同步一律當成不安全（不上傳、不下載）。新名字不會這樣。
     */
    fun endsWithDotOrSpace(name: String): Boolean = name.isNotEmpty() && (name.last() == '.' || isJsWhitespace(name.last()))

    /** 圖庫同步可以處理的名稱：[isSafeName] 而且不是 C3 的結尾點或空白 */
    fun isSyncableName(name: String): Boolean = isSafeName(name) && !endsWithDotOrSpace(name)

    /** 去掉前後的空白和點（TS 的 `/^[\s.]+|[\s.]+$/g`） */
    private fun trimSpacesAndDots(s: String): String {
        var start = 0
        var end = s.length
        while (start < end && (s[start] == '.' || isJsWhitespace(s[start]))) start++
        while (end > start && (s[end - 1] == '.' || isJsWhitespace(s[end - 1]))) end--
        return s.substring(start, end)
    }

    /**
     * 整理新圖片檔名的原檔名部分（和 TS 的 cleanContentHashStem 相同）：
     * NFC → 特殊字元和控制字元換成 '_' → 去掉前後空白和點 → 最多 40 個字（再去一次前後空白和點）→
     * 第一個點之前是 Windows 裝置名稱（`con.png`）時前面加 '_'、超過 40 字再切一次（不然新檔名 `con.png-<雜湊>.jpg` 不安全）→ 空的用 'image'。
     */
    fun cleanStem(stem: String): String {
        val normalized = Normalizer.normalize(stem, Normalizer.Form.NFC)
        val replaced = buildString(normalized.length) {
            for (c in normalized) append(if (isReplacedStemChar(c)) '_' else c)
        }
        var s = limitStem(trimSpacesAndDots(replaced))
        if (s.contains('.') && isReservedDeviceName(s)) s = limitStem("_$s")
        return s.ifEmpty { EMPTY_STEM }
    }

    private fun limitStem(s: String): String =
        if (s.codePointCount(0, s.length) > STEM_MAX_CHARS) trimSpacesAndDots(s.substring(0, s.offsetByCodePoints(0, STEM_MAX_CHARS))) else s

    /** 副檔名（可以有或沒有前面的 '.'，不分大小寫）→ 小寫、有 '.' 的圖庫副檔名；不是圖片副檔名時回傳 null */
    fun normalizeExtension(ext: String): String? {
        val e = (if (ext.startsWith('.')) ext else ".$ext").lowercase(Locale.ROOT)
        return if (e in IMAGE_EXTENSIONS) e else null
    }

    private fun isSha256Hex(s: String): Boolean =
        s.length == 64 && s.all { it in '0'..'9' || it in 'a'..'f' || it in 'A'..'F' }

    /**
     * 新圖片的圖庫檔名：`<整理過的原檔名>-<SHA-256 前 16 碼小寫><小寫副檔名>`（和 TS 的 contentHashName 相同）。
     * @throws IllegalArgumentException 雜湊不是 64 碼十六進位，或副檔名不是圖庫接受的
     */
    fun contentHashName(stem: String, sha256hex: String, ext: String): String {
        require(isSha256Hex(sha256hex)) { "Not a SHA-256 hex string" }
        val e = normalizeExtension(ext) ?: throw IllegalArgumentException("Not a gallery image extension: $ext")
        return "${cleanStem(stem)}-${sha256hex.substring(0, HASH_LENGTH).lowercase(Locale.ROOT)}$e"
    }

    /**
     * 來源檔名（相簿給的顯示名稱，例如 `IMG_1234.HEIC`）→ 原檔名部分（去掉最後一個副檔名）。
     * 和 Node 的 path.parse(...).name 一樣：開頭的點不算副檔名（`.hidden` → `.hidden`）；沒有名稱時是空字串。
     * 相簿給的名稱理論上不會有斜線，有的話只取最後一段。
     */
    fun stemOf(sourceName: String?): String {
        if (sourceName == null) return ""
        val last = sourceName.substringAfterLast('/').substringAfterLast('\\')
        val dot = last.lastIndexOf('.')
        return if (dot > 0) last.substring(0, dot) else last
    }
}
