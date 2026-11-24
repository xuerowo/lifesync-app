package com.lifesync.app.secure

import com.lifesync.app.files.Base64Codec
import com.lifesync.app.files.DurableFiles
import org.json.JSONObject
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.io.IOException
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import java.security.InvalidKeyException
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey

/** 電腦上的測試用：一般的軟體金鑰（Android 上是 Keystore 裡的） */
class SoftwareKeyProvider(override val keyName: String = "lifesync-cloud-config-v1") : KeyProvider {
    var key: SecretKey? = null
    var created = 0
    /** 模擬 KeyPermanentlyInvalidatedException：下一次用這把金鑰加密時丟 InvalidKeyException */
    var invalidated = false

    override fun existingKey(): SecretKey? = key

    override fun getOrCreateKey(): SecretKey {
        key?.let { existing ->
            if (invalidated) throw InvalidKeyException("Key permanently invalidated (simulated)")
            return existing
        }
        created++
        invalidated = false
        return KeyGenerator.getInstance("AES").apply { init(256) }.generateKey().also { key = it }
    }

    override fun deleteKey() {
        key = null
    }
}

private fun newKey(): SecretKey = KeyGenerator.getInstance("AES").apply { init(256) }.generateKey()

class SecureEnvelopeTest {
    private val aad = "lifesync-cloud-config-v1".toByteArray()
    private val secret = """{"url":"https://dav.example/","password":"p@ss \"quoted\" 密碼"}""".toByteArray()

    private fun expectFailure(reason: String, block: () -> Unit) {
        try {
            block()
            fail("expected $reason")
        } catch (e: SecureEnvelopeException) {
            assertEquals(e.message, reason, e.reason)
        }
    }

    @Test
    fun `round trip with a fresh IV every time`() {
        val key = newKey()
        val a = SecureEnvelope.seal(secret, key, aad)
        val b = SecureEnvelope.seal(secret, key, aad)
        assertArrayEquals(secret, SecureEnvelope.open(a, key, aad))
        assertArrayEquals(secret, SecureEnvelope.open(b, key, aad))
        val ja = JSONObject(a)
        val jb = JSONObject(b)
        assertEquals(1, ja.get("v"))
        assertEquals(setOf("v", "iv", "ct"), ja.keys().asSequence().toSet())
        assertEquals(12, Base64Codec.decode(ja.getString("iv")).size)
        // 密文 = 明文長度 + 16 位元組驗證碼
        assertEquals(secret.size + 16, Base64Codec.decode(ja.getString("ct")).size)
        assertNotEquals(ja.getString("iv"), jb.getString("iv"))
        // 信封裡看不到明文
        assertTrue(!a.contains("dav.example") && !a.contains("quoted"))
        assertArrayEquals(ByteArray(0), SecureEnvelope.open(SecureEnvelope.seal(ByteArray(0), key, aad), key, aad))
    }

    @Test
    fun `any tampering fails authentication`() {
        val key = newKey()
        val json = JSONObject(SecureEnvelope.seal(secret, key, aad))
        val ct = Base64Codec.decode(json.getString("ct"))
        for (i in ct.indices) {
            val changed = ct.copyOf().also { it[i] = (it[i].toInt() xor 0x01).toByte() }
            val tampered = JSONObject(json.toString()).put("ct", Base64Codec.encode(changed)).toString()
            expectFailure(EnvelopeFailure.AUTH) { SecureEnvelope.open(tampered, key, aad) }
        }
        val iv = Base64Codec.decode(json.getString("iv")).also { it[0] = (it[0].toInt() xor 0x80).toByte() }
        expectFailure(EnvelopeFailure.AUTH) { SecureEnvelope.open(JSONObject(json.toString()).put("iv", Base64Codec.encode(iv)).toString(), key, aad) }
        val truncated = Base64Codec.encode(ct.copyOf(ct.size - 1))
        expectFailure(EnvelopeFailure.AUTH) { SecureEnvelope.open(JSONObject(json.toString()).put("ct", truncated).toString(), key, aad) }
    }

    @Test
    fun `a different AAD (another key name) fails`() {
        val key = newKey()
        val envelope = SecureEnvelope.seal(secret, key, aad)
        expectFailure(EnvelopeFailure.AUTH) { SecureEnvelope.open(envelope, key, "lifesync-cloud-config-v2".toByteArray()) }
        expectFailure(EnvelopeFailure.AUTH) { SecureEnvelope.open(envelope, key, ByteArray(0)) }
    }

    @Test
    fun `the wrong key fails`() {
        val envelope = SecureEnvelope.seal(secret, newKey(), aad)
        expectFailure(EnvelopeFailure.AUTH) { SecureEnvelope.open(envelope, newKey(), aad) }
    }

    @Test
    fun `unknown versions and broken formats are told apart`() {
        val key = newKey()
        val json = JSONObject(SecureEnvelope.seal(secret, key, aad))
        expectFailure(EnvelopeFailure.VERSION) { SecureEnvelope.open(JSONObject(json.toString()).put("v", 2).toString(), key, aad) }
        expectFailure(EnvelopeFailure.VERSION) { SecureEnvelope.open(JSONObject(json.toString()).put("v", 0).toString(), key, aad) }
        expectFailure(EnvelopeFailure.FORMAT) { SecureEnvelope.open(JSONObject(json.toString()).put("v", "1").toString(), key, aad) }
        expectFailure(EnvelopeFailure.FORMAT) { SecureEnvelope.open(JSONObject(json.toString()).apply { remove("v") }.toString(), key, aad) }
        expectFailure(EnvelopeFailure.FORMAT) { SecureEnvelope.open(JSONObject(json.toString()).apply { remove("iv") }.toString(), key, aad) }
        expectFailure(EnvelopeFailure.FORMAT) { SecureEnvelope.open(JSONObject(json.toString()).put("ct", "not base64!").toString(), key, aad) }
        expectFailure(EnvelopeFailure.FORMAT) { SecureEnvelope.open(JSONObject(json.toString()).put("iv", "AAAA").toString(), key, aad) }
        expectFailure(EnvelopeFailure.FORMAT) { SecureEnvelope.open(JSONObject(json.toString()).put("ct", "AAAA").toString(), key, aad) }
        expectFailure(EnvelopeFailure.FORMAT) { SecureEnvelope.open("", key, aad) }
        expectFailure(EnvelopeFailure.FORMAT) { SecureEnvelope.open("[1,2]", key, aad) }
        expectFailure(EnvelopeFailure.FORMAT) { SecureEnvelope.open("{\"v\":1", key, aad) }
    }
}

class SecureStoreTest {
    @get:Rule
    val tmp = TemporaryFolder()

    private val isWindows = System.getProperty("os.name").lowercase().contains("windows")
    private val replace: (File, File) -> Boolean = { from, to ->
        if (isWindows) {
            try {
                Files.move(from.toPath(), to.toPath(), StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING)
                true
            } catch (e: IOException) {
                false
            }
        } else {
            from.renameTo(to)
        }
    }

    private val secureDir get() = File(tmp.root, "secure")
    private fun store(keys: KeyProvider) = SecureStore(DurableFiles(secureDir, {}, emptySet(), replace), keys)
    private val file get() = File(secureDir, SecureStore.FILE_NAME)
    private val config = CloudConfig("https://app.koofr.net/dav/Koofr", "me@example.com", "app \"password\" \\ 1", "主密碼 😀")

    @Test
    fun `missing, then written, read back, replaced and cleared`() {
        val keys = SoftwareKeyProvider()
        val s = store(keys)
        assertEquals(SecureStore.ReadResult.Missing, s.read())
        assertEquals(0, keys.created)
        s.write(config)
        assertEquals(SecureStore.ReadResult.Ok(config), s.read())
        assertTrue(file.isFile)
        // 檔案裡沒有明文
        val raw = file.readText()
        listOf("koofr", "me@example.com", "password", "主密碼").forEach { assertTrue(it, !raw.contains(it)) }
        val other = config.copy(masterPassword = "another")
        s.write(other)
        assertEquals(SecureStore.ReadResult.Ok(other), s.read())
        assertEquals(1, keys.created)
        assertTrue(s.clear())
        assertEquals(SecureStore.ReadResult.Missing, s.read())
        assertEquals(null, keys.key)
        assertEquals(false, s.clear())
    }

    @Test
    fun `unreadable instead of crashing when the key is gone, the file is corrupt or another key is used`() {
        val keys = SoftwareKeyProvider()
        val s = store(keys)
        s.write(config)
        val saved = file.readText()

        keys.key = null
        assertEquals(SecureStore.ReadResult.Unreadable("keyMissing"), s.read())

        keys.key = newKey()
        assertEquals(SecureStore.ReadResult.Unreadable(EnvelopeFailure.AUTH), s.read())

        file.writeText("garbage")
        assertEquals(SecureStore.ReadResult.Unreadable(EnvelopeFailure.FORMAT), s.read())

        // 解得開，但內容不是設定
        val key = keys.getOrCreateKey()
        file.writeText(SecureEnvelope.seal("{\"url\":1}".toByteArray(), key, keys.keyName.toByteArray()))
        assertEquals(SecureStore.ReadResult.Unreadable(EnvelopeFailure.FORMAT), s.read())
        file.writeText(SecureEnvelope.seal("not json".toByteArray(), key, keys.keyName.toByteArray()))
        assertEquals(SecureStore.ReadResult.Unreadable(EnvelopeFailure.FORMAT), s.read())

        // 讀不出來時不刪檔；重新輸入就覆蓋
        assertTrue(file.exists())
        assertNotEquals(saved, file.readText())
        s.write(config)
        assertEquals(SecureStore.ReadResult.Ok(config), s.read())
    }

    @Test
    fun `an invalidated key is replaced on the next save`() {
        val keys = SoftwareKeyProvider()
        val s = store(keys)
        s.write(config)
        keys.invalidated = true
        s.write(config)
        assertEquals(2, keys.created)
        assertEquals(SecureStore.ReadResult.Ok(config), s.read())
    }

    @Test
    fun `the key store failing to load the key is unreadable`() {
        val s = store(object : KeyProvider {
            override val keyName = "k"
            override fun existingKey(): SecretKey? = throw java.security.KeyStoreException("broken")
            override fun getOrCreateKey(): SecretKey = newKey()
            override fun deleteKey() {}
        })
        s.write(config)
        assertEquals(SecureStore.ReadResult.Unreadable("keystore"), s.read())
    }

    @Test
    fun `passwords never show up in toString`() {
        val text = config.toString()
        assertTrue(text, !text.contains(config.password) && !text.contains(config.masterPassword))
        assertTrue(text, text.contains(config.url))
    }

    @Test
    fun `user config rules`() {
        assertEquals(null, CloudConfigRules.problem(config))
        assertEquals(null, CloudConfigRules.problem(config.copy(url = "http://10.0.2.2:8765/", username = "", password = "")))
        listOf(
            config.copy(url = ""),
            config.copy(url = "ftp://x/"),
            config.copy(url = "dav.example.com"),
            config.copy(url = " https://x/"),
            config.copy(url = "https://user:pw@x/"),
            config.copy(url = "https://x/" + "a".repeat(CloudConfigRules.MAX_URL_LENGTH)),
            config.copy(masterPassword = ""),
            config.copy(password = "p".repeat(CloudConfigRules.MAX_FIELD_LENGTH + 1)),
        ).forEach { assertTrue(it.url, CloudConfigRules.problem(it) != null) }
    }
}
