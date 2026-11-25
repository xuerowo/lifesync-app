package com.lifesync.app.alarm

import android.Manifest
import android.content.ActivityNotFoundException
import android.content.ComponentName
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.PowerManager
import android.provider.Settings
import com.getcapacitor.JSObject
import com.getcapacitor.PermissionState
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import com.getcapacitor.annotation.Permission
import com.getcapacitor.annotation.PermissionCallback
import androidx.core.content.ContextCompat
import com.lifesync.app.BuildConfig
import org.json.JSONArray
import org.json.JSONObject
import java.util.UUID

/**
 * 專注計時的鬧鐘外掛（JS：`registerPlugin('PomodoroAlarm')`，型別和每個方法的說明在 src/platform/pomodoroAlarmPlugin.ts）。
 * 做法見 [AlarmScheduler] 和手機同步設計第 9 節。
 *
 * - 同一時間只有一個鬧鐘；排新的會取代舊的。
 * - App 每次打開（外掛載入）時檢查上次排的鬧鐘還在不在，判斷有沒有被重開機或強制停止（[AlarmFate]），
 *   結果記在 launches 裡，`getState()` 拿得到。上次響到一半 App 的程序被關掉的話，最先記成 process_died。
 * - 失敗時 reject，`error.code` 是 [ErrorCode] 的代號。
 * - 方法都很快（只碰 SharedPreferences 和系統服務），直接在 Capacitor 的外掛執行緒跑，不另開執行緒。
 */
@CapacitorPlugin(
    name = "PomodoroAlarm",
    permissions = [Permission(alias = PomodoroAlarmPlugin.NOTIFICATIONS, strings = [Manifest.permission.POST_NOTIFICATIONS])],
)
class PomodoroAlarmPlugin : Plugin() {
    companion object {
        const val NOTIFICATIONS = "notifications"
        private const val EXIT_RECORDS = 5
    }

    object ErrorCode {
        const val INVALID_ARGUMENT = "INVALID_ARGUMENT"

        /** 沒有準時鬧鐘權限（Android 12 要用戶到設定開；13 以上有 USE_EXACT_ALARM 不會發生） */
        const val EXACT_ALARM_NOT_ALLOWED = "EXACT_ALARM_NOT_ALLOWED"

        /** 這個版本沒有這個功能（例如正式版呼叫測試版專用的 setDebug） */
        const val NOT_AVAILABLE = "NOT_AVAILABLE"
        const val UNKNOWN = "UNKNOWN"
    }

    private val store by lazy { AlarmStore.get(context) }
    private var shutdownReceiver: ShutdownReceiver? = null

    override fun load() {
        AlarmScheduler.ensureChannels(context)
        AlarmEvents.listener = { event, data -> notifyListeners(event, data) }
        // 關機廣播只送給執行中登記的接收器（見 ShutdownReceiver）
        shutdownReceiver = ShutdownReceiver().also {
            ContextCompat.registerReceiver(
                context.applicationContext, it, IntentFilter(Intent.ACTION_SHUTDOWN), ContextCompat.RECEIVER_NOT_EXPORTED,
            )
        }
        launchCheck()
        noteOpenedFromRinging(activity?.intent)
    }

    override fun handleOnResume() {
        store.lastSeenMs = System.currentTimeMillis()
    }

    override fun handleOnPause() {
        store.lastSeenMs = System.currentTimeMillis()
    }

    override fun handleOnNewIntent(intent: Intent) {
        noteOpenedFromRinging(intent)
    }

    override fun handleOnDestroy() {
        AlarmEvents.listener = null
        shutdownReceiver?.let {
            try {
                context.applicationContext.unregisterReceiver(it)
            } catch (e: IllegalArgumentException) {
                // 已經取消登記
            }
        }
        shutdownReceiver = null
    }

    // ---- 排鬧鐘 ----

    /**
     * 排鬧鐘（取代前一個；還在響的鈴聲也停掉）。參數怎麼讀見 [AlarmRequest.parseSchedule]。
     * 響鈴的鬧鐘能用準時鬧鐘就用；不能用時（沒有權限，或測試版假裝沒有）allowInexact 才改用可能晚幾分鐘的，回傳 exact = false。
     * 保護鬧鐘（mode = guard）一律不準時（exact = false）：不響、狀態列沒有鬧鐘圖示。
     */
    @PluginMethod
    fun schedule(call: PluginCall) {
        val now = System.currentTimeMillis()
        val request = when (val parsed = AlarmRequest.parseSchedule(call.data, now, AlarmScheduler.exactAlarmsAllowed(context))) {
            is AlarmRequest.Parsed.Ok -> parsed.value
            is AlarmRequest.Parsed.Error -> {
                call.reject(parsed.message, parsed.code)
                return
            }
        }
        val runId = request.runId ?: UUID.randomUUID().toString()

        // 前一個鬧鐘被取代；還在響的鈴聲也停掉
        store.active()?.optString("runId")?.let { old -> markCancelled(old, now, "replaced") }
        stopRingingInternal()

        val exact = try {
            AlarmScheduler.scheduleAlarm(context, runId, request.triggerAtMs, request.mode, request.allowInexact)
        } catch (e: SecurityException) {
            call.reject("Exact alarms are not allowed for this app", ErrorCode.EXACT_ALARM_NOT_ALLOWED)
            return
        } catch (e: Exception) {
            call.reject("${e.javaClass.simpleName}: ${e.message ?: ""}".trimEnd(' ', ':'), ErrorCode.UNKNOWN)
            return
        }

        val bootCount = AlarmScheduler.bootCount(context)
        val run = JSONObject()
            .put("runId", runId)
            .put("scheduledAtMs", now)
            .put("triggerAtMs", request.triggerAtMs)
            .put("bootWallMs", AlarmScheduler.bootWallMs())
            .put("mode", request.mode.id)
            .put("exact", exact)
        bootCount?.let { run.put("bootCount", it) }
        request.kind?.let { run.put("kind", it) }
        request.alarmTitle?.let { run.put("alarmTitle", it) }
        request.alarmText?.let { run.put("alarmText", it) }
        request.stateKey?.let { run.put("stateKey", it) }
        // 保護鬧鐘觸發時（AlarmReceiver.onGuard）照這個換常駐通知的文字
        request.ongoing?.let { run.put("ongoing", it.toJson()) }
        store.addRun(run)
        store.setActive(run)
        store.lastSeenMs = now

        val ongoing = request.ongoing
        if (ongoing != null) AlarmScheduler.showOngoing(context, ongoing) else AlarmScheduler.cancelOngoing(context)

        val result = JSObject()
        result.put("runId", runId)
        result.put("scheduledAtMs", now)
        result.put("triggerAtMs", request.triggerAtMs)
        result.put("exact", exact)
        result.put("mode", request.mode.id)
        if (bootCount != null) result.put("bootCount", bootCount)
        call.resolve(result)
    }

    /** 取消排著的鬧鐘和正在響的鈴聲；keepOngoing 是 true 時留著常駐通知（暫停時接著用 setOngoing 換內容） */
    @PluginMethod
    fun cancel(call: PluginCall) {
        val keepOngoing = call.data.opt("keepOngoing") == true
        val active = store.active()?.optString("runId")
        AlarmScheduler.cancelAlarm(context)
        if (!keepOngoing) AlarmScheduler.cancelOngoing(context)
        stopRingingInternal()
        if (active != null) markCancelled(active, System.currentTimeMillis(), "app")
        call.resolve(JSObject().put("cancelled", active != null))
    }

    @PluginMethod
    fun stopRinging(call: PluginCall) {
        call.resolve(JSObject().put("wasRinging", stopRingingInternal()))
    }

    /** 換掉計時中的常駐通知（spec 是 null 就收掉）；不影響排著的鬧鐘和鈴聲 */
    @PluginMethod
    fun setOngoing(call: PluginCall) {
        if (!call.data.has("spec")) {
            call.reject("spec is required (an object, or null to remove the notification)", ErrorCode.INVALID_ARGUMENT)
            return
        }
        val spec = when (val parsed = AlarmRequest.parseOngoing(call.data.opt("spec"))) {
            is AlarmRequest.Parsed.Ok -> parsed.value
            is AlarmRequest.Parsed.Error -> {
                call.reject(parsed.message, parsed.code)
                return
            }
        }
        if (spec != null) AlarmScheduler.showOngoing(context, spec) else AlarmScheduler.cancelOngoing(context)
        call.resolve()
    }

    /**
     * 馬上開始響（App 開著、時間到了手機卻沒在響時補響，plan P7、§3.3）。不排鬧鐘、不動排著的鬧鐘。
     * runId 是紀錄裡的那一筆時，停的時候照樣記在那一筆上、照樣送 ringingStopped；沒給就自動產生一個。
     */
    @PluginMethod
    fun ringNow(call: PluginCall) {
        val request = when (val parsed = AlarmRequest.parseRingNow(call.data)) {
            is AlarmRequest.Parsed.Ok -> parsed.value
            is AlarmRequest.Parsed.Error -> {
                call.reject(parsed.message, parsed.code)
                return
            }
        }
        val runId = request.runId ?: "ring-${UUID.randomUUID()}"
        val now = System.currentTimeMillis()
        store.updateRun(runId) { run ->
            RingPolicy.markRingNow(run, now)
            true
        }
        val mode = RingingService.start(context, runId, request.title, request.text)
        store.updateRun(runId) { run ->
            run.put("ringNowMode", mode)
            true
        }
        call.resolve(JSObject().put("mode", mode).put("runId", runId))
    }

    /** 測試版專用的開關（forceInexact：假裝沒有準時鬧鐘權限）；正式版 reject NOT_AVAILABLE */
    @PluginMethod
    fun setDebug(call: PluginCall) {
        if (!AlarmRequest.debugAllowed(BuildConfig.FLAVOR)) {
            call.reject("setDebug is only available in the test build", ErrorCode.NOT_AVAILABLE)
            return
        }
        when (val value = call.data.opt("forceInexact")) {
            null, JSONObject.NULL -> Unit
            is Boolean -> store.debugForceInexact = value
            else -> {
                call.reject("forceInexact must be true or false", ErrorCode.INVALID_ARGUMENT)
                return
            }
        }
        call.resolve(JSObject().put("debugForceInexact", store.debugForceInexact))
    }

    // ---- 狀態 ----

    @PluginMethod
    fun getState(call: PluginCall) {
        // 畫面開著等的時候，時間過了卻沒送到的鬧鐘也要及時整理（不用等下次打開 App）
        reconcileActive(System.currentTimeMillis(), AlarmScheduler.recentExits(context, 1).firstOrNull())
        val ringing = AlarmScheduler.isRinging(context)
        val ringingState = if (ringing) store.ringing else null
        val result = JSObject()
        result.put("nowMs", System.currentTimeMillis())
        result.put("bootCount", AlarmScheduler.bootCount(context))
        result.put("active", store.active())
        result.put("alarmPending", AlarmScheduler.isAlarmPending(context))
        result.put("nextAlarmClockIsOurs", AlarmScheduler.nextAlarmClockIsOurs(context))
        result.put("ringing", ringing)
        if (ringing) {
            val mode = ringingState?.optString("mode")?.takeIf { it.isNotEmpty() }
                ?: if (RingingService.isRingingInProcess) "service" else "notification"
            result.put("ringingMode", mode)
            ringingState?.optLong("sinceMs")?.takeIf { it > 0 }?.let { result.put("ringingSinceMs", it) }
            ringingState?.optString("runId")?.takeIf { it.isNotEmpty() }?.let { result.put("ringingRunId", it) }
        }
        result.put("countdownShowing", AlarmScheduler.isOngoingShowing(context))
        result.put("lastSeenMs", store.lastSeenMs)
        result.put("shutdown", store.shutdown)
        result.put("runs", store.runs())
        result.put("launches", store.launches())
        result.put("exits", JSONArray(AlarmScheduler.recentExits(context, EXIT_RECORDS)))
        call.resolve(result)
    }

    @PluginMethod
    fun getStatus(call: PluginCall) {
        call.resolve(status())
    }

    @PluginMethod
    fun requestNotificationPermission(call: PluginCall) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU || getPermissionState(NOTIFICATIONS) == PermissionState.GRANTED) {
            call.resolve(status())
            return
        }
        requestPermissionForAlias(NOTIFICATIONS, call, "notificationPermissionCallback")
    }

    @PermissionCallback
    private fun notificationPermissionCallback(call: PluginCall) {
        call.resolve(status())
    }

    @PluginMethod
    fun clearHistory(call: PluginCall) {
        store.clearHistory()
        call.resolve()
    }

    /**
     * 打開系統設定頁。page：
     * - notifications（App 的通知設定）、ringChannel（「專注計時時間到」頻道）、alarmChannel（舊的備用鈴聲頻道）
     * - fullScreenIntent（全螢幕通知的權限，Android 14 起）、exactAlarm（準時鬧鐘權限，Android 12）
     * - batteryOptimization（先試系統的詢問視窗，再試電池最佳化清單）、appDetails（App 資訊頁）
     * - xiaomiAutostart、xiaomiBattery、xiaomiOtherPermissions（小米的頁面，依序試的頁面見 [XiaomiSettings]）
     * 打不開就換下一個，最後是 App 資訊頁。回傳 opened（實際打開的是哪一頁）和 candidatesTried（依序試過的頁面，含打開的那一頁）。
     */
    @PluginMethod
    fun openSettings(call: PluginCall) {
        val page = (call.data.opt("page") as? String)?.takeIf { it.isNotEmpty() }
        val pkg = context.packageName
        val packageUri = Uri.parse("package:$pkg")
        val appDetails = "appDetails" to Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, packageUri)
        val notifications = "notifications" to Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, pkg)
        fun channel(name: String, channelId: String): Pair<String, Intent> {
            AlarmScheduler.ensureChannels(context)
            return name to Intent(Settings.ACTION_CHANNEL_NOTIFICATION_SETTINGS)
                .putExtra(Settings.EXTRA_APP_PACKAGE, pkg)
                .putExtra(Settings.EXTRA_CHANNEL_ID, channelId)
        }
        val xiaomi = XiaomiSettings.candidates(page, pkg, appLabel())
        val candidates: List<Pair<String, Intent>> = if (xiaomi != null) {
            xiaomi.map { it.name to intentOf(it) }
        } else {
            val first: List<Pair<String, Intent>> = when (page) {
                "appDetails" -> emptyList()
                "notifications" -> if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) listOf(notifications) else emptyList()
                "ringChannel" -> if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    listOf(channel("ringChannel", AlarmScheduler.RING_CHANNEL_ID), notifications)
                } else {
                    emptyList()
                }
                "alarmChannel" -> if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    listOf(channel("alarmChannel", AlarmScheduler.ALARM_CHANNEL_ID), notifications)
                } else {
                    emptyList()
                }
                "fullScreenIntent" -> if (Build.VERSION.SDK_INT >= 34) {
                    listOf("fullScreenIntent" to Intent(Settings.ACTION_MANAGE_APP_USE_FULL_SCREEN_INTENT, packageUri))
                } else {
                    emptyList()
                }
                "batteryOptimization" -> buildList {
                    // manifest 宣告了 REQUEST_IGNORE_BATTERY_OPTIMIZATIONS（階段 4 起正式版也有），可以直接跳出系統的詢問視窗
                    if (!ignoringBatteryOptimizations() && hasPermissionGranted(Manifest.permission.REQUEST_IGNORE_BATTERY_OPTIMIZATIONS)) {
                        add("batteryOptimizationRequest" to Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, packageUri))
                    }
                    add("batteryOptimization" to Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS))
                }
                "exactAlarm" -> if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                    listOf("exactAlarm" to Intent(Settings.ACTION_REQUEST_SCHEDULE_EXACT_ALARM, packageUri))
                } else {
                    emptyList()
                }
                else -> {
                    call.reject("Unknown settings page: $page", ErrorCode.INVALID_ARGUMENT)
                    return
                }
            }
            first + appDetails
        }
        val activity = activity
        val tried = JSONArray()
        for ((name, intent) in candidates) {
            tried.put(name)
            try {
                activity.startActivity(intent)
                call.resolve(JSObject().put("opened", name).put("candidatesTried", tried))
                return
            } catch (e: ActivityNotFoundException) {
                // 換下一個
            } catch (e: SecurityException) {
                // 換下一個（別的 App 的畫面沒開放給其他 App 打開）
            }
        }
        call.reject("No settings page could be opened (tried ${tried.join(", ")})", ErrorCode.UNKNOWN)
    }

    // ---- 內部 ----

    private fun status(): JSObject {
        val result = JSObject()
        result.put("sdkInt", Build.VERSION.SDK_INT)
        result.put("manufacturer", Build.MANUFACTURER)
        result.put("model", Build.MODEL)
        result.put("appId", context.packageName)
        result.put("notificationPermission", notificationPermission())
        result.put("notificationsEnabled", AlarmScheduler.notificationsEnabled(context))
        result.put("alarmChannelEnabled", AlarmScheduler.channelEnabled(context, AlarmScheduler.ALARM_CHANNEL_ID))
        result.put("alarmChannelImportance", AlarmScheduler.channelImportance(context, AlarmScheduler.ALARM_CHANNEL_ID))
        result.put("countdownChannelEnabled", AlarmScheduler.channelEnabled(context, AlarmScheduler.COUNTDOWN_CHANNEL_ID))
        // 測試版假裝沒有準時鬧鐘權限時也是 false（排鬧鐘的實際情形；原因看 debugForceInexact）
        result.put("canScheduleExactAlarms", AlarmScheduler.exactAlarmsAllowed(context))
        result.put("ignoringBatteryOptimizations", ignoringBatteryOptimizations())
        result.put("canUseFullScreenIntent", AlarmScheduler.canUseFullScreenIntent(context))
        result.put("ringChannelEnabled", AlarmScheduler.channelEnabled(context, AlarmScheduler.RING_CHANNEL_ID))
        AlarmScheduler.channelImportance(context, AlarmScheduler.RING_CHANNEL_ID)?.let { result.put("ringChannelImportance", it) }
        AlarmScheduler.channelLockscreenVisibility(context, AlarmScheduler.RING_CHANNEL_ID)?.let {
            result.put("ringChannelLockscreenVisibility", it)
        }
        AlarmScheduler.alarmVolume(context)?.let { (volume, max) ->
            result.put("alarmVolume", volume)
            result.put("alarmVolumeMax", max)
        }
        result.put("debugForceInexact", AlarmScheduler.debugForceInexact(context))
        return result
    }

    /** granted／denied／prompt／prompt-with-rationale（和 Capacitor 的權限狀態相同）；Android 12 以前沒有這個權限，看通知開關 */
    private fun notificationPermission(): String {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) {
            return if (AlarmScheduler.notificationsEnabled(context)) "granted" else "denied"
        }
        return getPermissionState(NOTIFICATIONS)?.toString() ?: "prompt"
    }

    private fun ignoringBatteryOptimizations(): Boolean =
        context.getSystemService(PowerManager::class.java).isIgnoringBatteryOptimizations(context.packageName)

    private fun hasPermissionGranted(permission: String) =
        context.checkSelfPermission(permission) == PackageManager.PERMISSION_GRANTED

    /** [XiaomiSettings.Candidate] → Intent */
    private fun intentOf(candidate: XiaomiSettings.Candidate): Intent {
        val intent = candidate.action?.let { Intent(it) } ?: Intent()
        if (candidate.packageName != null && candidate.className != null) {
            intent.component = ComponentName(candidate.packageName, candidate.className)
        }
        candidate.dataUri?.let { intent.data = Uri.parse(it) }
        for ((key, value) in candidate.extras) intent.putExtra(key, value)
        return intent
    }

    private fun appLabel(): String = context.applicationInfo.loadLabel(context.packageManager).toString()


    /**
     * 停掉鈴聲（響鈴服務或備用通知）；回傳原本是不是在響。真的在響時才記到正在響的那一筆上（stoppedBy = app）：
     * schedule、cancel 也會呼叫這裡，沒在響時不能把之前的紀錄改成「在 App 裡按停止」。
     */
    private fun stopRingingInternal(): Boolean = RingingService.stop(context, AlarmEvents.BY_APP)

    private fun markCancelled(runId: String, atMs: Long, by: String) {
        store.updateRun(runId) { run ->
            if (run.has("firedAtMs") || run.has("cancelledAtMs") || run.has("lostDetectedAtMs")) {
                false
            } else {
                run.put("cancelledAtMs", atMs).put("cancelledBy", by)
                true
            }
        }
        if (store.active()?.optString("runId") == runId) store.setActive(null)
    }

    private fun noteOpenedFromRinging(intent: Intent?) {
        if (intent?.getBooleanExtra(AlarmScheduler.EXTRA_OPENED_FROM_RINGING, false) != true) return
        val runId = intent.getStringExtra(AlarmScheduler.EXTRA_RUN_ID)
        // 只記一次（同一個 intent 之後重建畫面時還會在）
        intent.removeExtra(AlarmScheduler.EXTRA_OPENED_FROM_RINGING)
        RingingService.stop(context, AlarmEvents.BY_NOTIFICATION_TAP, runId)
    }

    /**
     * App 打開時的檢查：上次排的鬧鐘後來怎麼了、手機有沒有重開機、App 上次是怎麼結束的。結果加進 launches。
     */
    private fun launchCheck() {
        val now = System.currentTimeMillis()
        val bootCount = AlarmScheduler.bootCount(context)
        val newestExit = AlarmScheduler.recentExits(context, EXIT_RECORDS).firstOrNull()
        // 一定要最先做：之後任何 stop()（排鬧鐘、取消、點通知打開）都會清掉留下來的響鈴狀態
        val diedRunId = RingingService.recordIfDied(context, newestExit?.optLong("timestamp")?.takeIf { it > 0 })
        val lastSeen = store.lastSeenMs
        val previousBoot = store.lastLaunchBootCount
        val pending = AlarmScheduler.isAlarmPending(context)

        val launch = JSONObject().put("atMs", now).put("alarmPending", pending)
        diedRunId?.let { launch.put("ringingDiedRunId", it) }
        bootCount?.let { launch.put("bootCount", it) }
        previousBoot?.let { launch.put("previousBootCount", it) }
        lastSeen?.let { launch.put("lastSeenMs", it) }
        if (newestExit != null && newestExit.optLong("timestamp") > store.lastExitTimestampSeen) {
            launch.put("exit", newestExit)
        }

        reconcileActive(now, newestExit)?.let { (runId, result) ->
            launch.put("activeRunId", runId).put("fate", result.fate.name)
            result.stoppedAtMs?.let { launch.put("stoppedAtMs", it) }
            result.stoppedAtSource?.let { launch.put("stoppedAtSource", it.name) }
            if (result.fate == AlarmFate.Fate.LOST_FORCE_STOP) launch.put("confirmedByExitReason", result.confirmedByExitReason)
            result.cause?.let { launch.put("lostCause", it.name) }
        }

        store.addLaunch(launch)
        newestExit?.optLong("timestamp")?.let { if (it > store.lastExitTimestampSeen) store.lastExitTimestampSeen = it }
        store.lastLaunchBootCount = bootCount
        store.lastSeenMs = now
    }

    /**
     * 判斷目前排著的鬧鐘（[AlarmFate]），還在等的以外都整理掉：響過的清掉 active；
     * 被清掉（重開機、強制停止）或時間過了卻沒送到的，記在那一筆 run 上（lost*），並清掉 active。
     * App 打開時和 getState（畫面開著時每幾秒一次）都會跑，所以開著畫面等的時候也會更新。
     * 沒有排著的鬧鐘時回傳 null。
     */
    private fun reconcileActive(now: Long, newestExit: JSONObject?): Pair<String, AlarmFate.Result>? {
        val active = store.active() ?: return null
        val runId = active.optString("runId")
        val run = store.findRun(runId)
        val scheduledAt = active.optLong("scheduledAtMs")
        val shutdown = store.shutdown?.let {
            AlarmFate.Shutdown(it.optLong("atMs"), if (it.has("bootCount")) it.optInt("bootCount") else null)
        }
        val result = AlarmFate.decide(
            AlarmFate.Input(
                scheduledAtMs = scheduledAt,
                triggerAtMs = active.optLong("triggerAtMs"),
                nowMs = now,
                fired = run?.has("firedAtMs") == true,
                pendingAlive = AlarmScheduler.isAlarmPending(context),
                bootCountAtSchedule = if (active.has("bootCount")) active.optInt("bootCount") else null,
                bootCountNow = AlarmScheduler.bootCount(context),
                bootWallAtScheduleMs = if (active.has("bootWallMs")) active.optLong("bootWallMs") else null,
                bootWallNowMs = AlarmScheduler.bootWallMs(),
                lastSeenMs = store.lastSeenMs,
                shutdown = shutdown,
                lastExit = newestExit?.let {
                    AlarmFate.Exit(it.optInt("reason"), it.optLong("timestamp"), it.optString("description").takeIf { d -> d.isNotEmpty() && d != "null" })
                },
                // 不準時的鬧鐘（保護鬧鐘、沒有準時權限時的響鈴鬧鐘）可能晚幾分鐘才送到；階段 0 的紀錄沒有 exact，當成準時
                deliveryGraceMs = AlarmFate.deliveryGraceMs(active.optBoolean("exact", true), scheduledAt, active.optLong("triggerAtMs")),
            ),
        )
        when (result.fate) {
            AlarmFate.Fate.STILL_SCHEDULED -> Unit
            AlarmFate.Fate.FIRED -> store.setActive(null)
            AlarmFate.Fate.NOT_DELIVERED, AlarmFate.Fate.LOST_REBOOT, AlarmFate.Fate.LOST_FORCE_STOP -> {
                store.updateRun(runId) { r ->
                    r.put("lostDetectedAtMs", now)
                    r.put("lostFate", result.fate.name)
                    result.stoppedAtMs?.let { r.put("lostStoppedAtMs", it) }
                    result.stoppedAtSource?.let { r.put("lostStoppedAtSource", it.name) }
                    r.put("lostConfirmedByExitReason", result.confirmedByExitReason)
                    result.cause?.let { r.put("lostCause", it.name) }
                    // 只有停止時間就是用這筆結束紀錄算的時候才記（滑掉、更早的紀錄和這次無關）
                    if (result.usedExit) newestExit?.let { r.put("lostExit", it) }
                    true
                }
                store.setActive(null)
                // 沒送到的鬧鐘：讓 PendingIntent 失效，之後「鬧鐘還在不在」才查得準；萬一系統晚一點才送到，接收器照樣會記下實際響的時間
                AlarmScheduler.cancelAlarm(context)
                // 倒數通知（重開機、強制停止時通常已經被系統一起清掉）
                AlarmScheduler.cancelOngoing(context)
            }
        }
        return runId to result
    }
}

