package com.lifesync.app.files

/**
 * 標準 base64（RFC 4648 第 4 節：A–Z a–z 0–9 + /，補 = 到 4 的倍數，不換行），和瀏覽器的 btoa／atob、Node 的 Buffer 相同。
 *
 * 為什麼自己寫：`java.util.Base64` 要 API 26（minSdk 是 24），`android.util.Base64` 在電腦上跑的單元測試裡不能用；
 * 自己寫的兩邊都能用，也能在電腦上測完整的讀寫流程。
 */
object Base64Codec {
    private val ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/".toCharArray()
    private val DECODE = IntArray(128) { -1 }.also { table -> ALPHABET.forEachIndexed { i, c -> table[c.code] = i } }

    fun encode(bytes: ByteArray): String {
        val out = CharArray((bytes.size + 2) / 3 * 4)
        var i = 0
        var o = 0
        while (i + 3 <= bytes.size) {
            val n = (bytes[i].toInt() and 0xff shl 16) or (bytes[i + 1].toInt() and 0xff shl 8) or (bytes[i + 2].toInt() and 0xff)
            out[o++] = ALPHABET[n ushr 18 and 63]
            out[o++] = ALPHABET[n ushr 12 and 63]
            out[o++] = ALPHABET[n ushr 6 and 63]
            out[o++] = ALPHABET[n and 63]
            i += 3
        }
        when (bytes.size - i) {
            1 -> {
                val n = bytes[i].toInt() and 0xff shl 16
                out[o++] = ALPHABET[n ushr 18 and 63]
                out[o++] = ALPHABET[n ushr 12 and 63]
                out[o++] = '='
                out[o] = '='
            }
            2 -> {
                val n = (bytes[i].toInt() and 0xff shl 16) or (bytes[i + 1].toInt() and 0xff shl 8)
                out[o++] = ALPHABET[n ushr 18 and 63]
                out[o++] = ALPHABET[n ushr 12 and 63]
                out[o++] = ALPHABET[n ushr 6 and 63]
                out[o] = '='
            }
        }
        return String(out)
    }

    /**
     * 嚴格解碼：長度要是 4 的倍數、= 只能在最後（最多兩個）、不能有空白或其他字元。
     * @throws IllegalArgumentException 不是這種格式
     */
    fun decode(text: String): ByteArray {
        if (text.length % 4 != 0) throw IllegalArgumentException("base64 length must be a multiple of 4")
        if (text.isEmpty()) return ByteArray(0)
        val padding = when {
            text.endsWith("==") -> 2
            text.endsWith("=") -> 1
            else -> 0
        }
        val out = ByteArray(text.length / 4 * 3 - padding)
        var o = 0
        var i = 0
        while (i < text.length) {
            val last = i + 4 == text.length
            val c0 = value(text, i)
            val c1 = value(text, i + 1)
            val c2 = if (last && padding == 2) 0 else value(text, i + 2)
            val c3 = if (last && padding >= 1) 0 else value(text, i + 3)
            val n = (c0 shl 18) or (c1 shl 12) or (c2 shl 6) or c3
            out[o++] = (n ushr 16).toByte()
            if (o < out.size) out[o++] = (n ushr 8).toByte()
            if (o < out.size) out[o++] = n.toByte()
            i += 4
        }
        return out
    }

    private fun value(text: String, index: Int): Int {
        val c = text[index]
        val v = if (c.code < 128) DECODE[c.code] else -1
        if (v < 0) throw IllegalArgumentException("Invalid base64 character at $index")
        return v
    }
}
