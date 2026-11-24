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
import org.json.JSONArray
import org.json.JSONObject
import java.util.UUID

/**
 * 專注計時的鬧鐘外掛（JS：`registerPlugin('PomodoroAlarm')`，型別和每個方法的說明在 src/platform/pomodoroAlarmPlugin.ts）。
 * 做法見 [AlarmScheduler] 和手機同步設計第 9 節。
 *
 * - 同一時間只有一個鬧鐘；排新的會取代舊的。
 * - App 每次打開（外掛載入）時檢查上次排的鬧鐘還在不在，判斷有沒有被重開機或強制停止（[AlarmFate]），
 *   結果記在 launches 裡，`getState()` 拿得到。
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

    @PluginMethod
    fun schedule(call: PluginCall) {
        val triggerAtMs = (call.data.opt("triggerAtMs") as? Number)?.toLong()
        val now = System.currentTimeMillis()
        if (triggerAtMs == null || triggerAtMs <= now) {
            call.reject("triggerAtMs must be a time in the future (ms since 1970)", ErrorCode.INVALID_ARGUMENT)
            return
        }
        if (!AlarmScheduler.canScheduleExactAlarms(context)) {
            call.reject("Exact alarms are not allowed for this app", ErrorCode.EXACT_ALARM_NOT_ALLOWED)
            return
        }
        val runId = optString(call, "runId") ?: UUID.randomUUID().toString()

        // 前一個鬧鐘被取代；還在響的鈴聲也停掉
        store.active()?.optString("runId")?.let { old -> markCancelled(old, now, "replaced") }
        stopRingingInternal()

        try {
            AlarmScheduler.scheduleAlarm(context, runId, triggerAtMs)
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
            .put("triggerAtMs", triggerAtMs)
            .put("bootWallMs", AlarmScheduler.bootWallMs())
        bootCount?.let { run.put("bootCount", it) }
        for (key in listOf("kind", "alarmTitle", "alarmText")) optString(call, key)?.let { run.put(key, it) }
        store.addRun(run)
        store.setActive(run)
        store.lastSeenMs = now

        if (call.data.opt("showCountdown") != false) {
            AlarmScheduler.showCountdown(
                context, triggerAtMs,
                optString(call, "countdownTitle") ?: "計時中",
                optString(call, "countdownText") ?: "時間到時會響鈴",
            )
        }
        val result = JSObject()
        result.put("runId", runId)
        result.put("scheduledAtMs", now)
        result.put("triggerAtMs", triggerAtMs)
        if (bootCount != null) result.put("bootCount", bootCount)
        call.resolve(result)
    }

    /** 取消排著的鬧鐘、倒數通知和正在響的鈴聲 */
    @PluginMethod
    fun cancel(call: PluginCall) {
        val active = store.active()?.optString("runId")
        AlarmScheduler.cancelAlarm(context)
        AlarmScheduler.cancelCountdown(context)
        stopRingingInternal()
        if (active != null) markCancelled(active, System.currentTimeMillis(), "app")
        call.resolve(JSObject().put("cancelled", active != null))
    }

    @PluginMethod
    fun stopRinging(call: PluginCall) {
        call.resolve(JSObject().put("wasRinging", stopRingingInternal()))
    }

    // ---- 狀態 ----

    @PluginMethod
    fun getState(call: PluginCall) {
        // 畫面開著等的時候，時間過了卻沒送到的鬧鐘也要及時整理（不用等下次打開 App）
        reconcileActive(System.currentTimeMillis(), AlarmScheduler.recentExits(context, 1).firstOrNull())
        val result = JSObject()
        result.put("nowMs", System.currentTimeMillis())
        result.put("bootCount", AlarmScheduler.bootCount(context))
        result.put("active", store.active())
        result.put("alarmPending", AlarmScheduler.isAlarmPending(context))
        result.put("nextAlarmClockIsOurs", AlarmScheduler.nextAlarmClockIsOurs(context))
        result.put("ringing", AlarmScheduler.isRinging(context))
        result.put("countdownShowing", AlarmScheduler.isCountdownShowing(context))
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
     * 打開系統設定頁。page：notifications（App 的通知設定）、alarmChannel（鈴聲頻道的設定）、appDetails（App 資訊頁）、
     * batteryOptimization（電池最佳化）、exactAlarm（準時鬧鐘權限，Android 12）、
     * xiaomiAutostart、xiaomiBattery（小米的自動啟動、省電策略頁；打不開就改開 App 資訊頁）。
     * 回傳 opened：實際打開的是哪一頁。
     */
    @PluginMethod
    fun openSettings(call: PluginCall) {
        val page = optString(call, "page")
        val pkg = context.packageName
        val packageUri = Uri.parse("package:$pkg")
        val appDetails = Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, packageUri)
        val candidates: List<Pair<String, Intent>> = when (page) {
            "appDetails" -> emptyList()
            "notifications" -> if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                listOf("notifications" to Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, pkg))
            } else {
                emptyList()
            }
            "alarmChannel" -> if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                AlarmScheduler.ensureChannels(context)
                listOf(
                    "alarmChannel" to Intent(Settings.ACTION_CHANNEL_NOTIFICATION_SETTINGS)
                        .putExtra(Settings.EXTRA_APP_PACKAGE, pkg)
                        .putExtra(Settings.EXTRA_CHANNEL_ID, AlarmScheduler.ALARM_CHANNEL_ID),
                    "notifications" to Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, pkg),
                )
            } else {
                emptyList()
            }
            "batteryOptimization" -> buildList {
                // 測試版宣告了 REQUEST_IGNORE_BATTERY_OPTIMIZATIONS（src/dev/AndroidManifest.xml），可以直接跳出系統的詢問視窗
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
            // 小米的頁面不是公開的介面，新版系統可能改名或不讓別的 App 打開；打不開就改開 App 資訊頁
            "xiaomiAutostart" -> listOf(
                "xiaomiAutostart" to Intent().setComponent(
                    ComponentName("com.miui.securitycenter", "com.miui.permcenter.autostart.AutoStartManagementActivity"),
                ),
            )
            "xiaomiBattery" -> listOf(
                "xiaomiBattery" to Intent().setComponent(
                    ComponentName("com.miui.powerkeeper", "com.miui.powerkeeper.ui.HiddenAppsConfigActivity"),
                ).putExtra("package_name", pkg).putExtra("package_label", appLabel()),
            )
            else -> {
                call.reject("Unknown settings page: $page", ErrorCode.INVALID_ARGUMENT)
                return
            }
        }
        val activity = activity
        for ((name, intent) in candidates + ("appDetails" to appDetails)) {
            try {
                activity.startActivity(intent)
                call.resolve(JSObject().put("opened", name))
                return
            } catch (e: ActivityNotFoundException) {
                // 換下一個
            } catch (e: SecurityException) {
                // 換下一個
            }
        }
        call.reject("No settings page could be opened", ErrorCode.UNKNOWN)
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
        result.put("canScheduleExactAlarms", AlarmScheduler.canScheduleExactAlarms(context))
        result.put("ignoringBatteryOptimizations", ignoringBatteryOptimizations())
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

    private fun appLabel(): String = context.applicationInfo.loadLabel(context.packageManager).toString()

    private fun optString(call: PluginCall, key: String): String? = (call.data.opt(key) as? String)?.takeIf { it.isNotEmpty() }

    /**
     * 停掉鈴聲；回傳原本是不是在響。真的在響時才記到最近一筆響過、還沒停的紀錄上（stoppedBy = app）：
     * schedule、cancel 也會呼叫這裡，沒在響時不能把之前的紀錄改成「在 App 裡按停止」。
     */
    private fun stopRingingInternal(): Boolean {
        val wasRinging = AlarmScheduler.isRinging(context)
        if (!wasRinging) return false
        AlarmScheduler.cancelRinging(context)
        latestUnstoppedFiredRun()?.let { AlarmEvents.ringingStopped(context, it, "app") }
        return true
    }

    private fun latestUnstoppedFiredRun(): String? {
        val runs = store.runs()
        for (i in 0 until runs.length()) {
            val run = runs.optJSONObject(i) ?: continue
            if (run.has("firedAtMs") && !run.has("ringStoppedAtMs")) return run.optString("runId")
        }
        return null
    }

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
        AlarmScheduler.cancelRinging(context)
        AlarmEvents.ringingStopped(context, runId, "notification_tap")
    }

    /**
     * App 打開時的檢查：上次排的鬧鐘後來怎麼了、手機有沒有重開機、App 上次是怎麼結束的。結果加進 launches。
     */
    private fun launchCheck() {
        val now = System.currentTimeMillis()
        val bootCount = AlarmScheduler.bootCount(context)
        val newestExit = AlarmScheduler.recentExits(context, EXIT_RECORDS).firstOrNull()
        val lastSeen = store.lastSeenMs
        val previousBoot = store.lastLaunchBootCount
        val pending = AlarmScheduler.isAlarmPending(context)

        val launch = JSONObject().put("atMs", now).put("alarmPending", pending)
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
                    // 只有停止時間就是用這筆結束紀錄算的時候才記（滑掉、更早的紀錄和這次無關）
                    if (result.usedExit) newestExit?.let { r.put("lostExit", it) }
                    true
                }
                store.setActive(null)
                // 沒送到的鬧鐘：讓 PendingIntent 失效，之後「鬧鐘還在不在」才查得準；萬一系統晚一點才送到，接收器照樣會記下實際響的時間
                AlarmScheduler.cancelAlarm(context)
                // 倒數通知（重開機、強制停止時通常已經被系統一起清掉）
                AlarmScheduler.cancelCountdown(context)
            }
        }
        return runId to result
    }
}

