package com.lifesync.app.gallery

import android.content.ContentResolver
import android.graphics.Bitmap
import android.graphics.ImageDecoder
import android.net.Uri
import android.os.Build
import android.os.StatFs
import android.provider.OpenableColumns
import android.system.ErrnoException
import android.system.Os
import android.system.OsConstants
import androidx.activity.result.ActivityResult
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.annotation.RequiresApi
import com.getcapacitor.JSArray
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.ActivityCallback
import com.getcapacitor.annotation.CapacitorPlugin
import com.lifesync.app.BuildConfig
import com.lifesync.app.files.AndroidDirSync
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.atomic.AtomicBoolean

/**
 * 手機圖庫外掛（JS：`registerPlugin('LifeSyncGallery')`，型別在 src/platform/galleryStorePlugin.ts；第 5 階段計畫 D9、D12、D13）。
 * 圖庫資料夾是 `filesDir/gallery`（GalleryCrypto、WebDav 外掛用 DATA + `gallery/<檔名>` 讀寫同一個地方），圖片內容不經過畫面。
 *
 * - `list`、`uriFor`、`hash`、`environment` 在讀取用的執行緒跑（最多 2 個一起）；
 *   `pickImages`／`importFromCache` 的匯入、`discardTemp`、`cleanTemps` 在寫入用的單一執行緒依序跑，
 *   所以匯入很久時畫面照樣拿得到圖片網址。
 * - 選圖片用系統的相片挑選器（Photo Picker，`PickMultipleVisualMedia`，只選圖片）：不用要儲存空間權限；
 *   沒有相片挑選器的舊手機，AndroidX 會自動改用系統的「開啟文件」畫面。
 * - HEIC／HEIF／AVIF 在 Android 9 以上用 ImageDecoder 轉成 JPEG；更舊的手機回 CONVERT_UNSUPPORTED。
 * - `importFromCache` 只有測試版（dev）能用：自動化測試把圖片放進 App 的 cacheDir 再匯入，正式版一律 NOT_AVAILABLE。
 * - 失敗時 reject，`error.code` 是 [GalleryStoreErrorCode] 的代號；匯入每一張的錯誤放在結果裡，不 reject。
 * - 外掛載入時清掉 10 分鐘以前留下的暫存檔。
 * - 不記錄圖片內容和檔名。
 */
@CapacitorPlugin(name = "LifeSyncGallery")
class GalleryStorePlugin : Plugin() {
    companion object {
        /** 一次最多選幾張（plan D13） */
        const val MAX_PICK = 50
        /** importFromCache 一次最多幾個 */
        private const val MAX_CACHE_IMPORT = 200
        private const val PROGRESS_EVENT = "importProgress"
    }

    private val reader: ExecutorService = Executors.newFixedThreadPool(2)
    private val writer: ExecutorService = Executors.newSingleThreadExecutor()
    private lateinit var store: GalleryStore
    private lateinit var importer: GalleryImporter

    /** 選圖片的畫面開著嗎（一次只開一個） */
    private val picking = AtomicBoolean(false)
    @Volatile private var pickMax = MAX_PICK

    override fun load() {
        store = GalleryStore(
            File(context.filesDir, GalleryStore.GALLERY_DIR),
            File(context.cacheDir, GalleryStore.SCRATCH_DIR),
            AndroidDirSync,
            AndroidLinkPlacer,
        )
        val converter = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            ImageDecoderJpegConverter(ConversionSizing.maxPixels(Runtime.getRuntime().maxMemory()))
        } else {
            null
        }
        importer = GalleryImporter(store, converter)
        try {
            writer.execute { runCatching { store.cleanTemps() } }
        } catch (_: RejectedExecutionException) {
            // 外掛正在關閉
        }
    }

    override fun handleOnDestroy() {
        reader.shutdown()
        writer.shutdown()
    }

    // ---------------------------------------------------------------------------
    // 讀
    // ---------------------------------------------------------------------------

    @PluginMethod
    fun list(call: PluginCall) = run(call, reader) {
        val listing = store.list()
        val files = JSArray()
        for (entry in listing.files) files.put(entryToJs(entry))
        JSObject().put("files", files).put("skipped", listing.skipped)
    }

    @PluginMethod
    fun uriFor(call: PluginCall) = run(call, reader) {
        val name = name(call)
        val entry = store.stat(name)
        JSObject()
            .put("exists", entry != null)
            .put("size", entry?.size ?: JSONObject.NULL)
            .put("modifiedMs", entry?.modifiedMs ?: JSONObject.NULL)
            .put("uri", store.uriOf(name))
    }

    @PluginMethod
    fun hash(call: PluginCall) = run(call, reader) {
        val (sha256, size) = store.sha256(name(call))
        JSObject().put("sha256", sha256).put("size", size)
    }

    @PluginMethod
    fun environment(call: PluginCall) = run(call, reader) {
        val network = try {
            AndroidNetworkReader.read(context)
        } catch (e: SecurityException) {
            NetworkStatus.NONE
        }
        val freeBytes = try {
            StatFs(context.filesDir.path).availableBytes
        } catch (e: IllegalArgumentException) {
            0L
        }
        JSObject()
            .put("connected", network.connected)
            .put("unmetered", network.unmetered)
            .put("transport", network.transport)
            .put("freeBytes", freeBytes)
    }

    // ---------------------------------------------------------------------------
    // 匯入
    // ---------------------------------------------------------------------------

    @PluginMethod
    fun pickImages(call: PluginCall) {
        val max = try {
            intArg(call, "max", MAX_PICK, 1..MAX_PICK)
        } catch (e: GalleryStoreException) {
            call.reject(e.message ?: e.code, e.code)
            return
        }
        if (activity == null) {
            call.reject("No screen to show the photo picker", GalleryStoreErrorCode.NOT_AVAILABLE)
            return
        }
        if (!picking.compareAndSet(false, true)) {
            call.reject("The photo picker is already open", GalleryStoreErrorCode.BUSY)
            return
        }
        try {
            val request = PickVisualMediaRequest.Builder()
                .setMediaType(ActivityResultContracts.PickVisualMedia.ImageOnly)
                .build()
            val intent = if (max == 1) {
                ActivityResultContracts.PickVisualMedia().createIntent(context, request)
            } else {
                ActivityResultContracts.PickMultipleVisualMedia(max).createIntent(context, request)
            }
            pickMax = max
            startActivityForResult(call, intent, "onImagesPicked")
        } catch (e: Exception) {
            picking.set(false)
            call.reject("Could not open the photo picker: ${e.javaClass.simpleName}", GalleryStoreErrorCode.NOT_AVAILABLE)
        }
    }

    @ActivityCallback
    private fun onImagesPicked(call: PluginCall?, result: ActivityResult) {
        picking.set(false)
        if (call == null) return
        val max = pickMax
        // 兩種合約回傳的格式一樣（單選：data.data；多選：data.clipData 或 data.data）；用多選的解析兩種都認得
        val uris = ActivityResultContracts.PickMultipleVisualMedia(maxOf(2, max))
            .parseResult(result.resultCode, result.data)
            .distinct()
            .take(max)
        if (uris.isEmpty()) {
            call.resolve(JSObject().put("cancelled", true).put("items", JSArray()))
            return
        }
        val resolver = context.contentResolver
        importAll(call, uris.map { ContentImageSource(resolver, it) })
    }

    @PluginMethod
    fun importFromCache(call: PluginCall) {
        if (BuildConfig.FLAVOR != "dev") {
            call.reject("importFromCache is only available in the test build", GalleryStoreErrorCode.NOT_AVAILABLE)
            return
        }
        val sources = try {
            val paths = call.data.opt("paths") as? JSONArray ?: throw invalid("paths must be an array of strings")
            if (paths.length() > MAX_CACHE_IMPORT) throw invalid("At most $MAX_CACHE_IMPORT paths")
            (0 until paths.length()).map { i ->
                val path = paths.opt(i) as? String ?: throw invalid("paths must be an array of strings")
                val file = try {
                    AppStoragePath.resolveInside(context.cacheDir, path)
                } catch (e: IOException) {
                    null
                } ?: throw invalid("paths must stay inside the app's cache folder")
                FileImageSource(file)
            }
        } catch (e: GalleryStoreException) {
            call.reject(e.message ?: e.code, e.code)
            return
        }
        importAll(call, sources)
    }

    /** 在寫入執行緒依序匯入；每做完一張送一次 importProgress 事件 */
    private fun importAll(call: PluginCall, sources: List<ImageSource>) = run(call, writer) {
        val items = JSArray()
        sources.forEachIndexed { index, source ->
            items.put(outcomeToJs(importer.import(source)))
            notifyListeners(PROGRESS_EVENT, JSObject().put("done", index + 1).put("total", sources.size))
        }
        JSObject().put("cancelled", false).put("items", items)
    }

    // ---------------------------------------------------------------------------
    // 暫存檔
    // ---------------------------------------------------------------------------

    @PluginMethod
    fun discardTemp(call: PluginCall) = run(call, writer) {
        val path = call.data.opt("path") as? String ?: throw invalid("path must be a string")
        val directory = call.data.opt("directory") as? String ?: throw invalid("directory must be 'DATA' or 'CACHE'")
        JSObject().put("existed", store.discardTemp(directory, path))
    }

    @PluginMethod
    fun cleanTemps(call: PluginCall) = run(call, writer) {
        val olderThan = when (val value = call.data.opt("olderThanMs")) {
            null -> GalleryStore.DEFAULT_TEMP_AGE_MS
            is Number -> value.toLong().takeIf { it >= 0 } ?: throw invalid("olderThanMs must be 0 or more")
            else -> throw invalid("olderThanMs must be a number")
        }
        JSObject().put("deleted", store.cleanTemps(olderThan))
    }

    // ---------------------------------------------------------------------------
    // 內部
    // ---------------------------------------------------------------------------

    private fun run(call: PluginCall, executor: ExecutorService, block: () -> JSObject) {
        try {
            executor.execute {
                try {
                    call.resolve(block())
                } catch (e: GalleryStoreException) {
                    call.reject(e.message ?: e.code, e.code)
                } catch (e: OutOfMemoryError) {
                    call.reject("Out of memory", GalleryStoreErrorCode.TOO_LARGE)
                } catch (e: Exception) {
                    call.reject(e.javaClass.simpleName, GalleryStoreErrorCode.UNKNOWN)
                }
            }
        } catch (e: RejectedExecutionException) {
            call.reject("LifeSyncGallery plugin is shutting down", GalleryStoreErrorCode.UNKNOWN)
        }
    }

    private fun name(call: PluginCall): String = call.data.opt("name") as? String ?: throw invalid("name must be a string")

    private fun intArg(call: PluginCall, key: String, default: Int, range: IntRange): Int = when (val value = call.data.opt(key)) {
        null -> default
        is Int -> value.takeIf { it in range } ?: throw invalid("$key must be ${range.first}..${range.last}")
        is Number -> value.toDouble().let { d ->
            if (d % 1.0 == 0.0 && d.toInt() in range) d.toInt() else throw invalid("$key must be ${range.first}..${range.last}")
        }
        else -> throw invalid("$key must be a number")
    }

    private fun invalid(message: String) = GalleryStoreException(GalleryStoreErrorCode.INVALID_ARGUMENT, message)

    private fun entryToJs(entry: GalleryStore.Entry): JSObject =
        JSObject().put("name", entry.name).put("size", entry.size).put("modifiedMs", entry.modifiedMs)

    private fun outcomeToJs(outcome: ImportOutcome): JSObject = when (outcome) {
        is ImportOutcome.Success -> JSObject()
            .put("ok", true)
            .put("name", outcome.name)
            .put("size", outcome.size)
            .put("sourceName", outcome.sourceName ?: JSONObject.NULL)
            .put("type", outcome.type.name)
            .put("converted", outcome.converted)
            .put("reused", outcome.reused)
        is ImportOutcome.Failure -> JSObject()
            .put("ok", false)
            .put("code", outcome.code)
            .put("message", outcome.message)
            .put("sourceName", outcome.sourceName ?: JSONObject.NULL)
    }
}

/** 相簿給的一張圖（content:// 網址）；名稱和大小在建立時查一次 */
private class ContentImageSource(private val resolver: ContentResolver, private val uri: Uri) : ImageSource {
    override val sourceName: String?
    override val declaredSize: Long?

    init {
        var name: String? = null
        var size: Long? = null
        try {
            resolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE), null, null, null)?.use { cursor ->
                if (cursor.moveToFirst()) {
                    val nameIndex = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                    val sizeIndex = cursor.getColumnIndex(OpenableColumns.SIZE)
                    if (nameIndex >= 0 && !cursor.isNull(nameIndex)) name = cursor.getString(nameIndex)
                    if (sizeIndex >= 0 && !cursor.isNull(sizeIndex)) size = cursor.getLong(sizeIndex).takeIf { it >= 0 }
                }
            }
        } catch (e: Exception) {
            // 查不到名稱和大小也照樣匯入（名稱用 image、大小以讀到的為準）；真的讀不到時 open() 會失敗
        }
        sourceName = name
        declaredSize = size
    }

    override fun open(): InputStream = resolver.openInputStream(uri) ?: throw IOException("The picker returned an empty stream")
}

/**
 * 用 hard link 放新檔：目的地已經存在時 `link` 直接失敗（EEXIST），不會覆蓋；成功後刪掉暫存檔的名字。
 * 檔案系統不支援 hard link 時退回「先檢查再改名」（外掛只在單一執行緒放檔，風險只剩別的外掛剛好同時寫同一個名字）。
 */
private object AndroidLinkPlacer : NewFilePlacer {
    override fun place(temp: File, target: File): Boolean {
        try {
            Os.link(temp.path, target.path)
        } catch (e: ErrnoException) {
            if (e.errno == OsConstants.EEXIST) return false
            return RenameIfAbsentPlacer.place(temp, target)
        }
        temp.delete()
        return true
    }
}

/** Android 9 起用 ImageDecoder 把 HEIC／HEIF／AVIF 轉成 JPEG（太大的照片先縮小，見 [ConversionSizing]） */
@RequiresApi(Build.VERSION_CODES.P)
private class ImageDecoderJpegConverter(private val maxPixels: Long) : JpegConverter {
    override fun convert(source: File, type: ImageType, output: OutputStream) {
        val bitmap = try {
            ImageDecoder.decodeBitmap(ImageDecoder.createSource(source)) { decoder, info, _ ->
                // 軟體記憶體的 Bitmap 才能壓成 JPEG；照片的方向（EXIF）ImageDecoder 會自動轉正
                decoder.allocator = ImageDecoder.ALLOCATOR_SOFTWARE
                decoder.setTargetSampleSize(ConversionSizing.sampleSize(info.size.width, info.size.height, maxPixels))
            }
        } catch (e: IOException) {
            throw ConversionException("Could not decode ${type.name}", e)
        } catch (e: RuntimeException) {
            // 有些手機的解碼器遇到不支援的編碼會丟 IllegalArgumentException 之類
            throw ConversionException("Could not decode ${type.name}", e)
        }
        try {
            if (!bitmap.compress(Bitmap.CompressFormat.JPEG, ConversionSizing.JPEG_QUALITY, output)) {
                throw ConversionException("Could not encode JPEG")
            }
        } finally {
            bitmap.recycle()
        }
    }
}
