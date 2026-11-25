package com.lifesync.app.gallery

/**
 * 從檔案開頭的位元組認出圖片格式（不看副檔名：相簿給的名稱常常和內容對不上）。
 * JPEG、PNG、GIF、WEBP、BMP 原樣存進圖庫；HEIC、HEIF、AVIF 電腦和瀏覽器不一定開得了，轉成 JPEG（第 5 階段計畫 D13）。
 *
 * @param extension 存進圖庫時用的副檔名（小寫、有 '.'）；要轉檔的格式轉完一律是 `.jpg`
 * @param needsConversion 要不要轉成 JPEG
 */
enum class ImageType(val extension: String, val needsConversion: Boolean) {
    JPEG(".jpg", false),
    PNG(".png", false),
    GIF(".gif", false),
    WEBP(".webp", false),
    BMP(".bmp", false),
    HEIC(".jpg", true),
    HEIF(".jpg", true),
    AVIF(".jpg", true),
    ;

    companion object {
        /** 判斷格式要讀開頭幾個位元組（HEIF 系列的 ftyp 盒子會列出好幾個相容品牌，多讀一些） */
        const val SNIFF_BYTES = 64

        private val PNG_SIGNATURE = byteArrayOf(0x89.toByte(), 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)

        /** HEIC（HEVC 編碼的 HEIF）的品牌 */
        private val HEIC_BRANDS = setOf("heic", "heix", "hevc", "hevx", "heim", "heis", "hevm", "hevs")
        /** AVIF 的品牌 */
        private val AVIF_BRANDS = setOf("avif", "avis")
        /** 一般 HEIF 容器的品牌（內容可能是 HEVC，也可能是 AV1，要再看相容品牌） */
        private val HEIF_BRANDS = setOf("mif1", "msf1", "mif2")

        /**
         * 開頭的 [length] 個位元組（最多看 [SNIFF_BYTES] 個）→ 格式；認不得時回傳 null（例如 SVG、TIFF、文字檔、壞掉的檔案）。
         */
        fun sniff(header: ByteArray, length: Int = header.size): ImageType? {
            val n = minOf(length, header.size)
            fun at(i: Int): Int = if (i < n) header[i].toInt() and 0xff else -1
            fun ascii(from: Int, text: String): Boolean = text.indices.all { at(from + it) == text[it].code }

            // JPEG：FF D8 FF
            if (at(0) == 0xff && at(1) == 0xd8 && at(2) == 0xff) return JPEG
            if (n >= PNG_SIGNATURE.size && PNG_SIGNATURE.indices.all { header[it] == PNG_SIGNATURE[it] }) return PNG
            if (ascii(0, "GIF87a") || ascii(0, "GIF89a")) return GIF
            // WEBP：'RIFF' + 4 位元組長度 + 'WEBP'
            if (ascii(0, "RIFF") && ascii(8, "WEBP")) return WEBP
            // BMP：'BM' + 4 位元組檔案大小 + 4 位元組保留（0）+ 4 位元組像素位置；只看 'BM' 太容易誤認，多檢查保留欄位
            if (ascii(0, "BM") && n >= 14 && (6..9).all { at(it) == 0 }) return BMP
            return sniffHeifFamily(n, ::at, ::ascii)
        }

        /**
         * ISO BMFF 的 ftyp 盒子：[盒子長度 4][‘ftyp’][主品牌 4][次版本 4][相容品牌 4 × k]。
         * 主品牌或相容品牌是 AVIF 的算 AVIF；是 HEIC 的算 HEIC；只有一般 HEIF 品牌的算 HEIF；其他（例如 MP4 影片）不認。
         */
        private fun sniffHeifFamily(n: Int, at: (Int) -> Int, ascii: (Int, String) -> Boolean): ImageType? {
            if (!ascii(4, "ftyp")) return null
            val boxSize = (at(0) shl 24) or (at(1) shl 16) or (at(2) shl 8) or at(3)
            if (boxSize < 16 || at(0) < 0 || at(3) < 0) return null
            val end = minOf(boxSize, n)
            val brands = mutableListOf<String>()
            fun brandAt(i: Int): String? {
                if (i + 4 > end) return null
                return String(CharArray(4) { at(i + it).toChar() })
            }
            brandAt(8)?.let { brands.add(it) }
            var i = 16
            while (i + 4 <= end) {
                brandAt(i)?.let { brands.add(it) }
                i += 4
            }
            return when {
                brands.any { it in AVIF_BRANDS } -> AVIF
                brands.any { it in HEIC_BRANDS } -> HEIC
                brands.any { it in HEIF_BRANDS } -> HEIF
                else -> null
            }
        }
    }
}
