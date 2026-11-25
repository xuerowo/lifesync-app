package com.lifesync.app.alarm

import android.app.ActivityManager
import android.app.AlarmManager
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.media.AudioAttributes
import android.media.RingtoneManager
import android.net.Uri
import android.os.Build
import android.os.SystemClock
import android.provider.Settings
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import com.lifesync.app.BuildConfig
import com.lifesync.app.MainActivity
import com.lifesync.app.R
import org.json.JSONObject

/**
 * 計時中常駐通知的內容（[AlarmScheduler.showOngoing]）。
 * chronometer：DOWN = 系統自己倒數到 baseMs；UP = 從 baseMs 往上數；null = 不顯示時間（例如「已暫停・剩 12:34」）。
 */
data class OngoingSpec(
    val title: String,
    val text: String,
    val chronometer: Chronometer? = null,
    val baseMs: Long? = null,
) {
    enum class Chronometer { DOWN, UP }

    fun toJson(): JSONObject {
        val json = JSONObject().put("title", title).put("text", text)
        if (chronometer != null && baseMs != null) json.put("chronometer", chronometer.name.lowercase()).put("baseMs", baseMs)
        return json
    }

    companion object {
        /** 讀回 [toJson] 存的內容；title、text 不是字串時回傳 null。只有 chronometer 沒有 baseMs 時當成不顯示時間 */
        fun fromJson(json: JSONObject?): OngoingSpec? {
            if (json == null) return null
            val title = json.opt("title") as? String ?: return null
            val text = json.opt("text") as? String ?: return null
            val baseMs = (json.opt("baseMs") as? Number)?.toLong()
            val chronometer = when (json.opt("chronometer")) {
                "down" -> Chronometer.DOWN
                "up" -> Chronometer.UP
                else -> null
            }
            return if (chronometer == null || baseMs == null) OngoingSpec(title, text) else OngoingSpec(title, text, chronometer, baseMs)
        }
    }
}

/**
 * 專注計時鬧鐘的原生部分（外掛 [PomodoroAlarmPlugin]、廣播接收器 [AlarmReceiver]、響鈴服務 [RingingService] 共用）。
 * 做法見第 4 階段計畫（P1～P4、P8、P13、P14）：
 * - 響鈴的鬧鐘用 `AlarmManager.setAlarmClock` 排在絕對時間（打瞌睡模式也準時，狀態列有鬧鐘圖示）；
 *   沒有準時鬧鐘權限時改用 `setAndAllowWhileIdle`（可能晚幾分鐘）。
 * - 心流模式的保護鬧鐘（guard）一律用 `setAndAllowWhileIdle`：不響、狀態列沒有鬧鐘圖示，觸發後自己再排下一次。
 * - 計時中：低重要性的常駐通知，系統自己倒數或往上數（不必每秒更新）。
 * - 時間到：由響鈴服務 [RingingService] 播鬧鐘鈴聲、震動，直到按停止；它的通知在「專注計時時間到」頻道（v2，
 *   頻道本身不出聲，聲音由服務放）。服務起不來時才改用舊的「專注計時鈴聲（備用）」頻道（v1）的一直重複的鈴聲通知。
 */
object AlarmScheduler {
    /** 舊的鈴聲頻道：只在響鈴服務起不來時用（鈴聲、震動寫在頻道上，通知加 FLAG_INSISTENT 一直重複） */
    const val ALARM_CHANNEL_ID = "pomodoro_alarm_v1"

    /** 時間到的頻道：響鈴服務的通知（頻道不出聲、不震動，服務自己放） */
    const val RING_CHANNEL_ID = "pomodoro_ring_v2"
    const val COUNTDOWN_CHANNEL_ID = "pomodoro_countdown_v1"
    const val COUNTDOWN_NOTIFICATION_ID = 7100

    /** 備用的鈴聲通知（響鈴服務起不來時） */
    const val RINGING_NOTIFICATION_ID = 7101

    /** 響鈴服務的通知 */
    const val RING_SERVICE_NOTIFICATION_ID = 7102

    /** 鈴聲自動停了之後留下的說明 */
    const val RING_NOTICE_NOTIFICATION_ID = 7103

    const val ACTION_FIRE = "com.lifesync.app.alarm.FIRE"
    const val ACTION_STOP_RINGING = "com.lifesync.app.alarm.STOP_RINGING"
    const val ACTION_RINGING_DISMISSED = "com.lifesync.app.alarm.RINGING_DISMISSED"
    const val EXTRA_RUN_ID = "runId"
    const val EXTRA_MODE = "mode"
    const val EXTRA_TITLE = "title"
    const val EXTRA_TEXT = "text"

    /** 從鈴聲通知點進 App 時帶的 extra（外掛用它記下「點通知停掉」） */
    const val EXTRA_OPENED_FROM_RINGING = "com.lifesync.app.alarm.OPENED_FROM_RINGING"

    /** 排鬧鐘的方式 */
    enum class Mode(val id: String) {
        /** 時間到要響 */
        RING("ring"),

        /** 心流模式的保護鬧鐘：不響，只記下來、再排下一次 */
        GUARD("guard");

        companion object {
            /** 沒寫或看不懂時當成要響（階段 0 排的鬧鐘沒有這個欄位） */
            fun fromId(id: String?): Mode = entries.firstOrNull { it.id == id } ?: RING
        }
    }

    private const val REQUEST_FIRE = 7200
    private const val REQUEST_SHOW = 7201
    private const val REQUEST_STOP = 7202
    private const val REQUEST_DISMISSED = 7203
    private const val REQUEST_OPEN_FROM_RINGING = 7204
    private const val REQUEST_FULL_SCREEN = 7205
    private const val REQUEST_NOTICE = 7206

    private val VIBRATION = longArrayOf(0, 800, 500, 800, 500, 800)

    // ---- 鬧鐘 ----

    /** Android 12 起排準時鬧鐘要權限（USE_EXACT_ALARM 在 13 以上安裝時自動給；12 要用戶到設定開 SCHEDULE_EXACT_ALARM） */
    fun canScheduleExactAlarms(context: Context): Boolean =
        Build.VERSION.SDK_INT < Build.VERSION_CODES.S || alarmManager(context).canScheduleExactAlarms()

    /** 測試版打開「假裝沒有準時鬧鐘權限」時是 true（正式版一律 false） */
    fun debugForceInexact(context: Context): Boolean =
        AlarmRequest.debugAllowed(BuildConfig.FLAVOR) && AlarmStore.get(context).debugForceInexact

    /** 這次排響鈴的鬧鐘能不能用準時鬧鐘（真的有權限，而且測試版沒有假裝沒有） */
    fun exactAlarmsAllowed(context: Context): Boolean = canScheduleExactAlarms(context) && !debugForceInexact(context)

    /**
     * 排在 [triggerAtMs]（牆上時間）。同一時間只有一個鬧鐘：再排一次會取代前一個（同一個 PendingIntent，
     * 響鈴和保護鬧鐘也共用這一個）。
     * - [Mode.RING]：能用準時鬧鐘就用 setAlarmClock；不能時 [allowInexact] 才改用 setAndAllowWhileIdle，否則丟 SecurityException。
     * - [Mode.GUARD]：一律 setAndAllowWhileIdle。
     * @return 是不是準時鬧鐘
     * @throws SecurityException 沒有準時鬧鐘權限、又不准改用不準時的
     */
    fun scheduleAlarm(
        context: Context,
        runId: String,
        triggerAtMs: Long,
        mode: Mode = Mode.RING,
        allowInexact: Boolean = false,
    ): Boolean {
        if (mode == Mode.RING && !allowInexact && !exactAlarmsAllowed(context)) {
            throw SecurityException("Exact alarms are not allowed for this app")
        }
        val fire = firePendingIntent(context, runId, mode, PendingIntent.FLAG_UPDATE_CURRENT)!!
        if (mode == Mode.RING && exactAlarmsAllowed(context)) {
            val show = PendingIntent.getActivity(
                context, REQUEST_SHOW, openAppIntent(context), PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )
            alarmManager(context).setAlarmClock(AlarmManager.AlarmClockInfo(triggerAtMs, show), fire)
            return true
        }
        alarmManager(context).setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, triggerAtMs, fire)
        return false
    }

    /** 取消排著的鬧鐘，並讓 PendingIntent 失效（之後 [isAlarmPending] 回傳 false） */
    fun cancelAlarm(context: Context) {
        val pending = firePendingIntent(context, null, null, PendingIntent.FLAG_NO_CREATE) ?: return
        alarmManager(context).cancel(pending)
        pending.cancel()
    }

    /**
     * 自己的鬧鐘還在不在：用 FLAG_NO_CREATE 查 PendingIntent。
     * 響過、App 取消時都會讓它失效；重開機、強制停止（Android 15 起）系統會清掉。
     */
    fun isAlarmPending(context: Context): Boolean = firePendingIntent(context, null, null, PendingIntent.FLAG_NO_CREATE) != null

    /** 系統的「下一個鬧鐘」是不是我們的（所有 App 的鬧鐘裡最早的那個；別的 App 的鬧鐘比較早時是 false） */
    fun nextAlarmClockIsOurs(context: Context): Boolean =
        alarmManager(context).nextAlarmClock?.showIntent?.creatorPackage == context.packageName

    /** extra 不影響是不是同一個 PendingIntent（系統只比 action 和接收器），所以響鈴、保護鬧鐘共用同一個 */
    private fun firePendingIntent(context: Context, runId: String?, mode: Mode?, flags: Int): PendingIntent? {
        val intent = Intent(context, AlarmReceiver::class.java).setAction(ACTION_FIRE)
        if (runId != null) intent.putExtra(EXTRA_RUN_ID, runId)
        if (mode != null) intent.putExtra(EXTRA_MODE, mode.id)
        return PendingIntent.getBroadcast(context, REQUEST_FIRE, intent, flags or PendingIntent.FLAG_IMMUTABLE)
    }

    // ---- 通知 ----

    fun ensureChannels(context: Context) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
        val manager = context.getSystemService(NotificationManager::class.java)
        // 已經建立的頻道再建一次只會更新名稱和說明（用戶調過的重要性、聲音不會被改回來）
        val alarm = NotificationChannel(ALARM_CHANNEL_ID, "專注計時鈴聲（備用）", NotificationManager.IMPORTANCE_HIGH).apply {
            description = "平常用不到：手機不讓 LifeSync 用響鈴服務時，改用這個響鈴、震動，直到你按停止"
            setSound(
                alarmSoundUri(),
                AudioAttributes.Builder()
                    .setUsage(AudioAttributes.USAGE_ALARM)
                    .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                    .build(),
            )
            enableVibration(true)
            vibrationPattern = VIBRATION
            lockscreenVisibility = Notification.VISIBILITY_PUBLIC
            setBypassDnd(true)
        }
        val ring = NotificationChannel(RING_CHANNEL_ID, "專注計時時間到", NotificationManager.IMPORTANCE_HIGH).apply {
            description = "時間到時跳出來、在鎖定畫面顯示；鈴聲和震動由 LifeSync 自己放，一直響到你按停止"
            setSound(null, null)
            enableVibration(false)
            lockscreenVisibility = Notification.VISIBILITY_PUBLIC
            setBypassDnd(true)
        }
        val countdown = NotificationChannel(COUNTDOWN_CHANNEL_ID, "專注計時倒數", NotificationManager.IMPORTANCE_LOW).apply {
            description = "計時中在通知列顯示剩下的時間（不響、不震動）"
            setSound(null, null)
            enableVibration(false)
            setShowBadge(false)
            lockscreenVisibility = Notification.VISIBILITY_PUBLIC
        }
        manager.createNotificationChannels(listOf(alarm, ring, countdown))
    }

    /** 計時中的常駐通知（倒數、往上數，或只有文字）。再呼叫一次會換掉內容 */
    fun showOngoing(context: Context, spec: OngoingSpec) {
        ensureChannels(context)
        val builder = NotificationCompat.Builder(context, COUNTDOWN_CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_stat_alarm)
            .setContentTitle(spec.title)
            .setContentText(spec.text)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setSilent(true)
            .setCategory(NotificationCompat.CATEGORY_STOPWATCH)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setContentIntent(openAppPendingIntent(context, REQUEST_SHOW, false))
        if (spec.chronometer != null && spec.baseMs != null) {
            builder.setWhen(spec.baseMs)
                .setShowWhen(true)
                .setUsesChronometer(true)
                .setChronometerCountDown(spec.chronometer == OngoingSpec.Chronometer.DOWN)
        } else {
            builder.setShowWhen(false)
        }
        notify(context, COUNTDOWN_NOTIFICATION_ID, builder.build())
    }

    /** 舊的寫法：系統自己倒數到 [triggerAtMs] 的常駐通知 */
    fun showCountdown(context: Context, triggerAtMs: Long, title: String, text: String) =
        showOngoing(context, OngoingSpec(title, text, OngoingSpec.Chronometer.DOWN, triggerAtMs))

    fun cancelOngoing(context: Context) = NotificationManagerCompat.from(context).cancel(COUNTDOWN_NOTIFICATION_ID)

    fun isOngoingShowing(context: Context): Boolean = isShowing(context, COUNTDOWN_NOTIFICATION_ID)

    /**
     * 響鈴服務的通知：時間到頻道（v2）、鎖定畫面看得到、螢幕關著時打開全螢幕的「停止鈴聲」畫面（[AlarmRingingActivity]）。
     * 按「停止鈴聲」、滑掉、點進 App 都會停。
     */
    fun buildServiceRingingNotification(context: Context, runId: String, title: String, text: String): Notification {
        ensureChannels(context)
        return NotificationCompat.Builder(context, RING_CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_stat_alarm)
            .setContentTitle(title)
            .setContentText(text)
            .setCategory(NotificationCompat.CATEGORY_ALARM)
            .setPriority(NotificationCompat.PRIORITY_MAX)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            // 不用 setSilent：它把通知放進「不提醒」的群組，系統會連跳出來、全螢幕畫面一起擋掉。
            // 頻道本身沒有聲音和震動（鈴聲由服務放），Android 8 以前也不寫聲音，所以不會多響一次。
            .setOnlyAlertOnce(true)
            // Android 12 起前景服務的通知可能晚 10 秒才出現；鬧鐘要馬上出現
            .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
            .setFullScreenIntent(fullScreenPendingIntent(context, runId, title, text), true)
            .setContentIntent(openAppPendingIntent(context, REQUEST_OPEN_FROM_RINGING, true, runId))
            .setDeleteIntent(receiverPendingIntent(context, REQUEST_DISMISSED, ACTION_RINGING_DISMISSED, runId))
            .addAction(0, "停止鈴聲", receiverPendingIntent(context, REQUEST_STOP, ACTION_STOP_RINGING, runId))
            .build()
    }

    /**
     * 備用的鈴聲通知（響鈴服務起不來時）：舊頻道（v1）的鈴聲一直重複、一直震動，
     * 直到按「停止鈴聲」、滑掉、點進 App 或從 JS 取消。
     */
    fun showRinging(context: Context, runId: String, title: String, text: String) {
        ensureChannels(context)
        val notification = NotificationCompat.Builder(context, ALARM_CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_stat_alarm)
            .setContentTitle(title)
            .setContentText(text)
            .setCategory(NotificationCompat.CATEGORY_ALARM)
            .setPriority(NotificationCompat.PRIORITY_MAX)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            // Android 8 以前沒有頻道，鈴聲和震動寫在通知上
            .setSound(alarmSoundUri(), android.media.AudioManager.STREAM_ALARM)
            .setVibrate(VIBRATION)
            .setAutoCancel(true)
            .setFullScreenIntent(fullScreenPendingIntent(context, runId, title, text), true)
            .setContentIntent(openAppPendingIntent(context, REQUEST_OPEN_FROM_RINGING, true, runId))
            .setDeleteIntent(receiverPendingIntent(context, REQUEST_DISMISSED, ACTION_RINGING_DISMISSED, runId))
            .addAction(0, "停止鈴聲", receiverPendingIntent(context, REQUEST_STOP, ACTION_STOP_RINGING, runId))
            .build()
        notification.flags = notification.flags or Notification.FLAG_INSISTENT
        notify(context, RINGING_NOTIFICATION_ID, notification)
    }

    fun cancelRinging(context: Context) = NotificationManagerCompat.from(context).cancel(RINGING_NOTIFICATION_ID)

    /** 備用的鈴聲通知還在不在 */
    fun isFallbackRingingShowing(context: Context): Boolean = isShowing(context, RINGING_NOTIFICATION_ID)

    /** 響鈴服務的通知還在不在 */
    fun isServiceRingingShowing(context: Context): Boolean = isShowing(context, RING_SERVICE_NOTIFICATION_ID)

    /** 還在響：響鈴服務在響（這個程序裡），或備用的鈴聲通知還在 */
    fun isRinging(context: Context): Boolean = RingingService.isRingingInProcess || isFallbackRingingShowing(context)

    /** 鈴聲自動停了之後，留一則不出聲的說明（點了打開 App） */
    fun showRingNotice(context: Context, title: String, text: String) {
        ensureChannels(context)
        val notification = NotificationCompat.Builder(context, RING_CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_stat_alarm)
            .setContentTitle(title)
            .setContentText(text)
            .setCategory(NotificationCompat.CATEGORY_ALARM)
            .setPriority(NotificationCompat.PRIORITY_DEFAULT)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setSilent(true)
            .setAutoCancel(true)
            .setContentIntent(openAppPendingIntent(context, REQUEST_NOTICE, false))
            .build()
        notify(context, RING_NOTICE_NOTIFICATION_ID, notification)
    }

    private fun isShowing(context: Context, id: Int): Boolean =
        context.getSystemService(NotificationManager::class.java).activeNotifications.any { it.id == id }

    /** 通知權限（Android 13 起要用戶允許）和整個 App 的通知開關 */
    fun notificationsEnabled(context: Context): Boolean = NotificationManagerCompat.from(context).areNotificationsEnabled()

    /** 頻道有沒有被用戶關掉（Android 8 以前沒有頻道，跟著整個 App） */
    fun channelEnabled(context: Context, channelId: String): Boolean {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return notificationsEnabled(context)
        val channel = context.getSystemService(NotificationManager::class.java).getNotificationChannel(channelId) ?: return true
        return channel.importance != NotificationManager.IMPORTANCE_NONE
    }

    /** 頻道目前的重要性（用戶可能在設定裡把它調低，例如不跳出來、不響） */
    fun channelImportance(context: Context, channelId: String): Int? {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return null
        return context.getSystemService(NotificationManager::class.java).getNotificationChannel(channelId)?.importance
    }

    /**
     * 頻道在鎖定畫面的顯示方式（Notification.VISIBILITY_*：1 = 全部顯示、0 = 隱藏內容、-1 = 不顯示；
     * -1000 = 頻道沒有特別設定，跟著系統）；Android 8 以前、頻道還沒建立是 null
     */
    fun channelLockscreenVisibility(context: Context, channelId: String): Int? {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return null
        return context.getSystemService(NotificationManager::class.java).getNotificationChannel(channelId)?.lockscreenVisibility
    }

    /** 鬧鐘音量和最大值（響鈴服務用鬧鐘音量放鈴聲；0 就聽不到） */
    fun alarmVolume(context: Context): Pair<Int, Int>? {
        val audio = context.getSystemService(android.media.AudioManager::class.java) ?: return null
        return audio.getStreamVolume(android.media.AudioManager.STREAM_ALARM) to
            audio.getStreamMaxVolume(android.media.AudioManager.STREAM_ALARM)
    }

    /** 能不能用全螢幕通知（螢幕關著時亮起來顯示「停止鈴聲」畫面）；Android 14 起用戶可以在設定裡關掉 */
    fun canUseFullScreenIntent(context: Context): Boolean =
        Build.VERSION.SDK_INT < 34 || context.getSystemService(NotificationManager::class.java).canUseFullScreenIntent()

    fun notify(context: Context, id: Int, notification: Notification) {
        // 沒有通知權限時系統直接丟掉（不會丟例外以外的錯）；鬧鐘本身照樣觸發、照樣有紀錄
        try {
            NotificationManagerCompat.from(context).notify(id, notification)
        } catch (e: SecurityException) {
            // Android 13 以上沒有 POST_NOTIFICATIONS
        }
    }

    private fun alarmSoundUri(): Uri? =
        RingtoneManager.getDefaultUri(RingtoneManager.TYPE_ALARM)
            ?: RingtoneManager.getDefaultUri(RingtoneManager.TYPE_NOTIFICATION)

    fun openAppIntent(context: Context): Intent =
        Intent(context, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)

    private fun openAppPendingIntent(context: Context, requestCode: Int, fromRinging: Boolean, runId: String? = null): PendingIntent {
        val intent = openAppIntent(context)
        if (fromRinging) intent.putExtra(EXTRA_OPENED_FROM_RINGING, true).putExtra(EXTRA_RUN_ID, runId)
        return PendingIntent.getActivity(context, requestCode, intent, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
    }

    private fun receiverPendingIntent(context: Context, requestCode: Int, action: String, runId: String): PendingIntent =
        PendingIntent.getBroadcast(
            context, requestCode,
            Intent(context, AlarmReceiver::class.java).setAction(action).putExtra(EXTRA_RUN_ID, runId),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )

    private fun fullScreenPendingIntent(context: Context, runId: String, title: String, text: String): PendingIntent {
        val intent = Intent(context, AlarmRingingActivity::class.java)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_NO_USER_ACTION)
            .putExtra(EXTRA_RUN_ID, runId)
            .putExtra(EXTRA_TITLE, title)
            .putExtra(EXTRA_TEXT, text)
        return PendingIntent.getActivity(
            context, REQUEST_FULL_SCREEN, intent, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
    }

    private fun alarmManager(context: Context) = context.getSystemService(AlarmManager::class.java)

    // ---- 判斷重開機、強制停止用的資料 ----

    /** 開機次數（Settings.Global.BOOT_COUNT，Android 7 起）；拿不到是 null */
    fun bootCount(context: Context): Int? = try {
        Settings.Global.getInt(context.contentResolver, Settings.Global.BOOT_COUNT)
    } catch (e: Settings.SettingNotFoundException) {
        null
    }

    /** 估算的開機時間（牆上時間 − 開機後經過的時間） */
    fun bootWallMs(): Long = System.currentTimeMillis() - SystemClock.elapsedRealtime()

    /**
     * 最近幾次 App 主程序結束的紀錄（Android 11 起，新的在前）。每筆：reason（ApplicationExitInfo.REASON_*）、
     * timestamp、description（系統的原始說明，可能是 null）、importance、status。
     * 系統也會記 WebView 畫面用的隔離程序（processName 是 com.google.android.webview:sandboxed_process…），
     * 它們常常自己結束，和 App 被不被關掉無關，所以只留主程序（processName = 套件名稱）。
     */
    fun recentExits(context: Context, max: Int): List<JSONObject> {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) return emptyList()
        val manager = context.getSystemService(ActivityManager::class.java)
        return try {
            // 0 = 不限筆數（系統本來就只留最近的一些）
            manager.getHistoricalProcessExitReasons(context.packageName, 0, 0)
                .filter { it.processName == context.packageName }
                .take(max)
                .map { info ->
                    JSONObject()
                        .put("reason", info.reason)
                        .put("timestamp", info.timestamp)
                        .put("description", info.description ?: JSONObject.NULL)
                        .put("importance", info.importance)
                        .put("status", info.status)
                        .put("processName", info.processName)
                }
        } catch (e: Exception) {
            emptyList()
        }
    }
}
