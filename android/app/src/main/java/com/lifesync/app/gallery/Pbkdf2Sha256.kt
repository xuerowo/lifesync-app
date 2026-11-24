package com.lifesync.app.gallery

/**
 * PBKDF2-HMAC-SHA256（RFC 8018），自己算 SHA-256，不經過 Android 的加密服務。
 *
 * 為什麼不用 `SecretKeyFactory.getInstance("PBKDF2WithHmacSHA256")`：
 * - minSdk 24，但 Android 要 API 26 才有這個演算法。
 * - 密碼轉成位元組的方式由各家實作決定（有的只取每個字元的低 8 位元），這裡固定用 UTF-8，
 *   和電腦版（Node 的 `crypto.pbkdf2`、WebCrypto 的 `TextEncoder`）一致；中文、emoji 主密碼才解得開。
 * - 每一輪 HMAC 都從事先算好的 ipad／opad 狀態接著算，一輪只要兩次 SHA-256 壓縮。
 *   第 0 階段在模擬器（Android 16，x86_64）量十萬次：這裡約 56 ms；每輪呼叫 `Mac.doFinal`（AndroidOpenSSL）約 195 ms；
 *   `SecretKeyFactory`（Android 給的是 BC）約 345 ms。三者結果相同。
 *
 * 正確性由 Pbkdf2Sha256Test（RFC 7914 的測試值、和 JDK 的實作比對）和電腦版產生的加密檔把關。
 */
internal object Pbkdf2Sha256 {
    private const val BLOCK = 64
    private const val HASH = 32

    private val K = intArrayOf(
        0x428a2f98, 0x71374491, 0xb5c0fbcfL.toInt(), 0xe9b5dba5L.toInt(), 0x3956c25b, 0x59f111f1, 0x923f82a4L.toInt(), 0xab1c5ed5L.toInt(),
        0xd807aa98L.toInt(), 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1feL.toInt(), 0x9bdc06a7L.toInt(), 0xc19bf174L.toInt(),
        0xe49b69c1L.toInt(), 0xefbe4786L.toInt(), 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
        0x983e5152L.toInt(), 0xa831c66dL.toInt(), 0xb00327c8L.toInt(), 0xbf597fc7L.toInt(), 0xc6e00bf3L.toInt(), 0xd5a79147L.toInt(), 0x06ca6351, 0x14292967,
        0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92eL.toInt(), 0x92722c85L.toInt(),
        0xa2bfe8a1L.toInt(), 0xa81a664bL.toInt(), 0xc24b8b70L.toInt(), 0xc76c51a3L.toInt(), 0xd192e819L.toInt(), 0xd6990624L.toInt(), 0xf40e3585L.toInt(), 0x106aa070,
        0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
        0x748f82ee, 0x78a5636f, 0x84c87814L.toInt(), 0x8cc70208L.toInt(), 0x90befffaL.toInt(), 0xa4506cebL.toInt(), 0xbef9a3f7L.toInt(), 0xc67178f2L.toInt(),
    )

    private val INITIAL = intArrayOf(
        0x6a09e667, 0xbb67ae85L.toInt(), 0x3c6ef372, 0xa54ff53aL.toInt(), 0x510e527f, 0x9b05688cL.toInt(), 0x1f83d9ab, 0x5be0cd19,
    )

    /**
     * @param password 密碼的 UTF-8 位元組
     * @param keyLength 要幾個位元組（圖庫用 32）
     */
    fun derive(password: ByteArray, salt: ByteArray, iterations: Int, keyLength: Int): ByteArray {
        require(iterations >= 1) { "iterations must be >= 1" }
        require(keyLength >= 1) { "keyLength must be >= 1" }

        // HMAC 的金鑰：超過一個區塊就先雜湊；再補零到 64 位元組
        val key = if (password.size > BLOCK) sha256(password) else password
        val padded = key.copyOf(BLOCK)
        val ipad = ByteArray(BLOCK) { (padded[it].toInt() xor 0x36).toByte() }
        val opad = ByteArray(BLOCK) { (padded[it].toInt() xor 0x5c).toByte() }
        val innerState = INITIAL.copyOf().also { compress(it, toWords(ipad, 0), IntArray(64)) }
        val outerState = INITIAL.copyOf().also { compress(it, toWords(opad, 0), IntArray(64)) }

        val out = ByteArray(keyLength)
        val w = IntArray(64)
        val state = IntArray(8)
        val u = IntArray(8)
        val t = IntArray(8)
        // 32 位元組的訊息接在 64 位元組的 ipad／opad 後面：一個區塊，總長 (64 + 32) * 8 = 768 位元
        val block = IntArray(16)
        var blockIndex = 1
        var offset = 0
        while (offset < keyLength) {
            // U1 = HMAC(P, salt || INT(i))：salt 長度不固定，走一般的做法
            val first = ByteArray(salt.size + 4)
            salt.copyInto(first)
            first[salt.size] = (blockIndex ushr 24).toByte()
            first[salt.size + 1] = (blockIndex ushr 16).toByte()
            first[salt.size + 2] = (blockIndex ushr 8).toByte()
            first[salt.size + 3] = blockIndex.toByte()
            val innerFirst = finish(innerState, first, BLOCK.toLong())
            val u1 = finish(outerState, innerFirst, BLOCK.toLong())
            for (i in 0 until 8) {
                u[i] = readInt(u1, i * 4)
                t[i] = u[i]
            }

            // U2…Uc：每次都是 32 位元組的訊息，直接填好區塊
            for (round in 1 until iterations) {
                hmacRound(innerState, u, block, state, w)
                hmacRound(outerState, state, block, u, w)
                for (i in 0 until 8) t[i] = t[i] xor u[i]
            }

            val bytes = ByteArray(HASH)
            for (i in 0 until 8) writeInt(bytes, i * 4, t[i])
            val n = minOf(HASH, keyLength - offset)
            bytes.copyInto(out, offset, 0, n)
            offset += n
            blockIndex++
        }
        return out
    }

    /** 從 [start] 狀態接著算一個「32 位元組訊息」的區塊，結果寫進 [result] */
    private fun hmacRound(start: IntArray, message: IntArray, block: IntArray, result: IntArray, w: IntArray) {
        for (i in 0 until 8) block[i] = message[i]
        block[8] = Int.MIN_VALUE // 0x80000000：訊息後面接的 1 位元
        for (i in 9 until 15) block[i] = 0
        block[15] = (BLOCK + HASH) * 8
        start.copyInto(result)
        compress(result, block, w)
    }

    /** 從已經處理過 [alreadyProcessed] 位元組的 [start] 狀態，把 [data] 算完，回傳雜湊值 */
    private fun finish(start: IntArray, data: ByteArray, alreadyProcessed: Long): ByteArray {
        val state = start.copyOf()
        val totalBits = (alreadyProcessed + data.size) * 8
        val paddedLength = ((data.size + 9 + BLOCK - 1) / BLOCK) * BLOCK
        val buffer = data.copyOf(paddedLength)
        buffer[data.size] = 0x80.toByte()
        for (i in 0 until 8) buffer[paddedLength - 1 - i] = (totalBits ushr (8 * i)).toByte()
        val w = IntArray(64)
        var pos = 0
        while (pos < paddedLength) {
            compress(state, toWords(buffer, pos), w)
            pos += BLOCK
        }
        val out = ByteArray(HASH)
        for (i in 0 until 8) writeInt(out, i * 4, state[i])
        return out
    }

    fun sha256(data: ByteArray): ByteArray = finish(INITIAL, data, 0)

    private fun toWords(bytes: ByteArray, offset: Int): IntArray = IntArray(16) { readInt(bytes, offset + it * 4) }

    /** SHA-256 的壓縮函式：用 [block]（16 個字）更新 [state]；[w] 是重複使用的暫存區 */
    private fun compress(state: IntArray, block: IntArray, w: IntArray) {
        for (i in 0 until 16) w[i] = block[i]
        for (i in 16 until 64) {
            val x = w[i - 15]
            val y = w[i - 2]
            val s0 = (x ushr 7 or (x shl 25)) xor (x ushr 18 or (x shl 14)) xor (x ushr 3)
            val s1 = (y ushr 17 or (y shl 15)) xor (y ushr 19 or (y shl 13)) xor (y ushr 10)
            w[i] = w[i - 16] + s0 + w[i - 7] + s1
        }
        var a = state[0]
        var b = state[1]
        var c = state[2]
        var d = state[3]
        var e = state[4]
        var f = state[5]
        var g = state[6]
        var h = state[7]
        for (i in 0 until 64) {
            val s1 = (e ushr 6 or (e shl 26)) xor (e ushr 11 or (e shl 21)) xor (e ushr 25 or (e shl 7))
            val ch = (e and f) xor (e.inv() and g)
            val t1 = h + s1 + ch + K[i] + w[i]
            val s0 = (a ushr 2 or (a shl 30)) xor (a ushr 13 or (a shl 19)) xor (a ushr 22 or (a shl 10))
            val maj = (a and b) xor (a and c) xor (b and c)
            val t2 = s0 + maj
            h = g
            g = f
            f = e
            e = d + t1
            d = c
            c = b
            b = a
            a = t1 + t2
        }
        state[0] += a
        state[1] += b
        state[2] += c
        state[3] += d
        state[4] += e
        state[5] += f
        state[6] += g
        state[7] += h
    }

    private fun readInt(b: ByteArray, o: Int): Int =
        (b[o].toInt() and 0xff shl 24) or (b[o + 1].toInt() and 0xff shl 16) or
            (b[o + 2].toInt() and 0xff shl 8) or (b[o + 3].toInt() and 0xff)

    private fun writeInt(b: ByteArray, o: Int, v: Int) {
        b[o] = (v ushr 24).toByte()
        b[o + 1] = (v ushr 16).toByte()
        b[o + 2] = (v ushr 8).toByte()
        b[o + 3] = v.toByte()
    }
}
