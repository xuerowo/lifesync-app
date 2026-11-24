package com.lifesync.app.gallery

import java.io.File
import java.io.FileInputStream
import java.io.FileNotFoundException
import java.io.FileOutputStream
import java.io.IOException
import java.security.GeneralSecurityException
import java.security.SecureRandom
import javax.crypto.AEADBadTagException
import javax.crypto.Cipher
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec

/**
 * 外掛回給畫面的錯誤代號（畫面用 error.code 判斷，不要比對訊息文字）。
 * 新增時也要更新 src/platform/galleryCryptoPlugin.ts 的 GalleryCryptoErrorCode。
 */
object GalleryCryptoErrorCode {
    /** 參數不對（缺少、格式錯、路徑跑出 App 的資料夾、來源和目的地是同一個檔案） */
    const val INVALID_ARGUMENT = "INVALID_ARGUMENT"
    /** 來源檔案不存在 */
    const val NOT_FOUND = "NOT_FOUND"
    /** 目的地已經有檔案，而且沒有指定 overwrite */
    const val ALREADY_EXISTS = "ALREADY_EXISTS"
    /** 不是這個格式的加密檔（太短，連 salt、iv、驗證碼都放不下） */
    const val BAD_FORMAT = "BAD_FORMAT"
    /** 解不開：主密碼錯誤，或檔案被改過、損壞（AES-GCM 分不出是哪一種） */
    const val DECRYPT_FAILED = "DECRYPT_FAILED"
    /** 檔案太大，這台手機的記憶體一次放不下（整個檔案要讀進記憶體才能驗證） */
    const val TOO_LARGE = "TOO_LARGE"
    /** 讀寫手機上的檔案失敗 */
    const val FILE_ERROR = "FILE_ERROR"
    /** 其他沒料到的錯誤 */
    const val UNKNOWN = "UNKNOWN"
}

class GalleryCryptoException(val code: String, message: String, cause: Throwable? = null) : Exception(message, cause)

/** 一次加密或解密花的時間（毫秒）和輸出大小 */
data class GalleryCryptoStats(
    /** 寫出的檔案有幾個位元組 */
    val bytes: Long,
    /** PBKDF2（每張圖都要算一次） */
    val kdfMs: Double,
    /** AES-GCM */
    val cipherMs: Double,
    val readMs: Double,
    /** 寫暫存檔、寫到磁碟（fsync）、改名 */
    val writeMs: Double,
    val totalMs: Double,
)

/**
 * 圖庫圖片的加解密，檔案格式和電腦版 electron/galleryCrypto.ts 完全相同（不可更改，否則兩邊互相解不開）：
 *
 *     [salt 16 bytes][iv 12 bytes][密文][GCM 驗證碼 16 bytes]
 *
 * 金鑰：PBKDF2-HMAC-SHA256，100000 次，32 bytes，密碼用 UTF-8；加密：AES-256-GCM（無額外驗證資料）。
 * 和畫面的 src/utils/crypto.ts（資料檔、雲端備份）也是同一個格式。
 *
 * - 檔案對檔案，內容不經過畫面（不轉 base64）。
 * - 輸出先寫到同一個資料夾的暫存檔，寫到磁碟後才改成正式檔名；任何一步失敗都會刪掉暫存檔，
 *   不會留下半截的正式檔。解密時驗證碼對了才會寫檔（AES-GCM 解密要整個檔案讀完才知道對不對）。
 * - 整個檔案會讀進記憶體（Java 的 AES-GCM 解密本來就要先收齊整個密文才驗證、才輸出），
 *   處理一個 n 位元組的檔案，記憶體裡同時有輸入和輸出兩份，約 2n（第 0 階段在模擬器量過：峰值約 2n + 4 MB）。
 *   所以每次先向 [memoryBudgetBytes] 預留 2n，同時處理好幾張時，預留不到就等前面的做完；
 *   單一檔案超過預留額度的一半（[maxFileBytes]）就回 TOO_LARGE，不讓 App 因為記憶體不足當掉。
 *
 * @param memoryBudgetBytes 所有同時進行的加解密，合計最多佔用多少記憶體（預設是 App 記憶體上限的一半，見 [defaultMemoryBudgetBytes]）
 * @param rename 把暫存檔改成正式檔名。Android（Linux）的 `File.renameTo` 就是 rename(2)：
 *   同一個資料夾裡一步換掉，目的地已有檔案也直接取代。電腦上跑單元測試時（Windows 的 renameTo 不取代既有檔案）才換掉。
 */
class GalleryCrypto(
    memoryBudgetBytes: Long = defaultMemoryBudgetBytes(),
    private val random: SecureRandom = SecureRandom(),
    private val rename: (from: File, to: File) -> Boolean = { from, to -> from.renameTo(to) },
) {
    companion object {
        const val ITERATIONS = 100_000
        const val SALT_LENGTH = 16
        const val IV_LENGTH = 12
        const val TAG_LENGTH = 16
        const val KEY_LENGTH = 32
        const val HEADER_LENGTH = SALT_LENGTH + IV_LENGTH
        const val MIN_ENCRYPTED_LENGTH = HEADER_LENGTH + TAG_LENGTH
        private const val TRANSFORMATION = "AES/GCM/NoPadding"

        /**
         * App 記憶體上限（Java heap）的一半，另一半留給其他外掛和 Capacitor。
         * 例如模擬器的上限 192 MB → 96 MB，單一檔案最大 48 MB。
         * （畫面本身在 WebView 自己的程序裡，不佔這個上限。）
         */
        fun defaultMemoryBudgetBytes(): Long = Runtime.getRuntime().maxMemory() / 2

        fun deriveKey(password: String, salt: ByteArray): ByteArray =
            Pbkdf2Sha256.derive(password.toByteArray(Charsets.UTF_8), salt, ITERATIONS, KEY_LENGTH)
    }

    private val budget = MemoryBudget(memoryBudgetBytes)

    /** 單一檔案最大幾個位元組（輸入檔的大小） */
    val maxFileBytes: Long = memoryBudgetBytes / 2

    /** 檢查參數、預留記憶體，再做 [block]（傳入的是來源檔大小） */
    private fun <T> withMemory(source: File, target: File, password: String, overwrite: Boolean, block: (Long) -> T): T {
        checkArguments(source, target, password, overwrite)
        val length = source.length()
        if (length > maxFileBytes) throw tooLarge(length, null)
        return budget.withReserved(2 * length) { block(length) }
    }

    /** 加密 [source] 寫到 [target]（每次用新的隨機 salt、iv） */
    fun encryptFile(source: File, target: File, password: String, overwrite: Boolean = false): GalleryCryptoStats =
        withMemory(source, target, password, overwrite) { length -> encrypt(source, length, target, password, overwrite) }

    private fun encrypt(source: File, length: Long, target: File, password: String, overwrite: Boolean): GalleryCryptoStats {
        val start = System.nanoTime()
        val plain = readAll(source, length)
        val readEnd = System.nanoTime()

        val salt = ByteArray(SALT_LENGTH).also { random.nextBytes(it) }
        val iv = ByteArray(IV_LENGTH).also { random.nextBytes(it) }
        val key = deriveKey(password, salt)
        val kdfEnd = System.nanoTime()

        val sealed = try {
            val cipher = Cipher.getInstance(TRANSFORMATION)
            cipher.init(Cipher.ENCRYPT_MODE, SecretKeySpec(key, "AES"), GCMParameterSpec(TAG_LENGTH * 8, iv))
            cipher.doFinal(plain)
        } catch (e: OutOfMemoryError) {
            throw tooLarge(length, e)
        } catch (e: GeneralSecurityException) {
            throw GalleryCryptoException(GalleryCryptoErrorCode.UNKNOWN, "Encryption failed: ${e.javaClass.simpleName}", e)
        } finally {
            key.fill(0)
        }
        val cipherEnd = System.nanoTime()

        writeAtomically(target, overwrite) { out ->
            out.write(salt)
            out.write(iv)
            out.write(sealed)
        }
        val end = System.nanoTime()
        return GalleryCryptoStats(
            bytes = (HEADER_LENGTH + sealed.size).toLong(),
            kdfMs = ms(readEnd, kdfEnd),
            cipherMs = ms(kdfEnd, cipherEnd),
            readMs = ms(start, readEnd),
            writeMs = ms(cipherEnd, end),
            totalMs = ms(start, end),
        )
    }

    /** 解密 [source] 寫到 [target]。主密碼錯誤或檔案被改過時丟出 DECRYPT_FAILED，不會建立 [target] */
    fun decryptFile(source: File, target: File, password: String, overwrite: Boolean = false): GalleryCryptoStats =
        withMemory(source, target, password, overwrite) { length -> decrypt(source, length, target, password, overwrite) }

    private fun decrypt(source: File, length: Long, target: File, password: String, overwrite: Boolean): GalleryCryptoStats {
        val start = System.nanoTime()
        val sealed = readAll(source, length)
        if (sealed.size < MIN_ENCRYPTED_LENGTH) {
            throw GalleryCryptoException(
                GalleryCryptoErrorCode.BAD_FORMAT,
                "Not a gallery encrypted file (${sealed.size} bytes, need at least $MIN_ENCRYPTED_LENGTH)",
            )
        }
        val readEnd = System.nanoTime()

        val key = deriveKey(password, sealed.copyOfRange(0, SALT_LENGTH))
        val kdfEnd = System.nanoTime()

        val plain = try {
            val cipher = Cipher.getInstance(TRANSFORMATION)
            cipher.init(
                Cipher.DECRYPT_MODE,
                SecretKeySpec(key, "AES"),
                GCMParameterSpec(TAG_LENGTH * 8, sealed, SALT_LENGTH, IV_LENGTH),
            )
            cipher.doFinal(sealed, HEADER_LENGTH, sealed.size - HEADER_LENGTH)
        } catch (e: AEADBadTagException) {
            throw GalleryCryptoException(
                GalleryCryptoErrorCode.DECRYPT_FAILED,
                "Could not decrypt: wrong master password, or the file was changed or damaged",
                e,
            )
        } catch (e: OutOfMemoryError) {
            throw tooLarge(sealed.size.toLong(), e)
        } catch (e: GeneralSecurityException) {
            throw GalleryCryptoException(GalleryCryptoErrorCode.UNKNOWN, "Decryption failed: ${e.javaClass.simpleName}", e)
        } finally {
            key.fill(0)
        }
        val cipherEnd = System.nanoTime()

        try {
            writeAtomically(target, overwrite) { it.write(plain) }
        } finally {
            plain.fill(0)
        }
        val end = System.nanoTime()
        return GalleryCryptoStats(
            bytes = plain.size.toLong(),
            kdfMs = ms(readEnd, kdfEnd),
            cipherMs = ms(kdfEnd, cipherEnd),
            readMs = ms(start, readEnd),
            writeMs = ms(cipherEnd, end),
            totalMs = ms(start, end),
        )
    }

    private fun checkArguments(source: File, target: File, password: String, overwrite: Boolean) {
        if (password.isEmpty()) throw invalid("password must not be empty")
        val sameFile = try {
            source.canonicalPath == target.canonicalPath
        } catch (e: IOException) {
            throw GalleryCryptoException(GalleryCryptoErrorCode.FILE_ERROR, "Could not resolve path", e)
        }
        if (sameFile) throw invalid("source and target must be different files")
        if (!source.exists()) throw GalleryCryptoException(GalleryCryptoErrorCode.NOT_FOUND, "Source file not found")
        if (!source.isFile) throw invalid("source is not a file")
        if (target.isDirectory) throw invalid("target is a folder")
        // 先擋一次，免得算完 PBKDF2 才發現；真正寫入前還會再檢查
        if (!overwrite && target.exists()) throw alreadyExists()
    }

    /** 讀整個檔案；大小必須是預留記憶體時的 [length] */
    private fun readAll(file: File, length: Long): ByteArray {
        if (length > Int.MAX_VALUE - 64) throw tooLarge(length, null)
        try {
            FileInputStream(file).use { input ->
                val buffer = ByteArray(length.toInt())
                var read = 0
                while (read < buffer.size) {
                    val n = input.read(buffer, read, buffer.size - read)
                    if (n < 0) break
                    read += n
                }
                // 讀的途中檔案變短（或變長）就不算數，避免解出半張圖
                if (read != buffer.size || input.read() != -1) {
                    throw GalleryCryptoException(GalleryCryptoErrorCode.FILE_ERROR, "Source file changed while reading")
                }
                return buffer
            }
        } catch (e: FileNotFoundException) {
            throw GalleryCryptoException(GalleryCryptoErrorCode.NOT_FOUND, "Source file not found", e)
        } catch (e: IOException) {
            throw GalleryCryptoException(GalleryCryptoErrorCode.FILE_ERROR, "Could not read source file: ${e.message}", e)
        } catch (e: OutOfMemoryError) {
            throw tooLarge(length, e)
        }
    }

    /** 先寫到同一個資料夾的暫存檔、寫到磁碟，再改成 [target]；失敗時刪掉暫存檔 */
    private fun writeAtomically(target: File, overwrite: Boolean, write: (FileOutputStream) -> Unit) {
        val dir = target.absoluteFile.parentFile
            ?: throw invalid("target has no parent folder")
        if (!dir.isDirectory && !dir.mkdirs() && !dir.isDirectory) {
            throw GalleryCryptoException(GalleryCryptoErrorCode.FILE_ERROR, "Could not create target folder")
        }
        val suffix = ByteArray(6).also { random.nextBytes(it) }.joinToString("") { "%02x".format(it) }
        val tmp = File(dir, "${target.name}.$suffix.tmp")
        var done = false
        try {
            FileOutputStream(tmp).use { out ->
                write(out)
                out.flush()
                out.fd.sync()
            }
            if (!overwrite && target.exists()) throw alreadyExists()
            if (!rename(tmp, target)) {
                throw GalleryCryptoException(GalleryCryptoErrorCode.FILE_ERROR, "Could not rename the temporary file to the target")
            }
            done = true
        } catch (e: IOException) {
            throw GalleryCryptoException(GalleryCryptoErrorCode.FILE_ERROR, "Could not write target file: ${e.message}", e)
        } finally {
            if (!done) tmp.delete()
        }
    }

    private fun invalid(message: String) = GalleryCryptoException(GalleryCryptoErrorCode.INVALID_ARGUMENT, message)

    private fun alreadyExists() = GalleryCryptoException(GalleryCryptoErrorCode.ALREADY_EXISTS, "Target file already exists")

    private fun tooLarge(length: Long, cause: Throwable?) = GalleryCryptoException(
        GalleryCryptoErrorCode.TOO_LARGE,
        "File is too large to process on this device ($length bytes, limit $maxFileBytes)",
        cause,
    )

    private fun ms(from: Long, to: Long): Double = (to - from) / 1_000_000.0
}

/**
 * 同時進行的加解密合計可以佔用多少記憶體。預留不到時等別人釋放（不會失敗）；
 * 單一次要的比總額還多時直接丟 TOO_LARGE（永遠等不到）。
 */
internal class MemoryBudget(val totalBytes: Long) {
    private val lock = Object()
    private var used = 0L

    fun <T> withReserved(bytes: Long, block: () -> T): T {
        if (bytes > totalBytes) {
            throw GalleryCryptoException(GalleryCryptoErrorCode.TOO_LARGE, "Needs $bytes bytes of memory, budget is $totalBytes")
        }
        synchronized(lock) {
            while (used + bytes > totalBytes) lock.wait()
            used += bytes
        }
        try {
            return block()
        } finally {
            synchronized(lock) {
                used -= bytes
                lock.notifyAll()
            }
        }
    }

    /** 目前預留了多少（測試用） */
    fun usedBytes(): Long = synchronized(lock) { used }
}
