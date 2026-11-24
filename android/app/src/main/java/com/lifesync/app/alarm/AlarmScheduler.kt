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
import android.os.Build
import android.os.SystemClock
import android.provider.Settings
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import com.lifesync.app.MainActivity
import com.lifesync.app.R
import org.json.JSONObject

/**
 * 專注計時鬧鐘的原生部分（外掛 [PomodoroAlarmPlugin] 和廣播接收器 [AlarmReceiver] 共用）。
 * 做法見手機同步設計第 9 節：
 * - 用 `AlarmManager.setAlarmClock` 排在絕對時間（打瞌睡模式也準時，狀態列有鬧鐘圖示），不用前景服務；
 * - 計時中：低重要性的常駐通知，系統自己倒數（不必每秒更新）；
 * - 時間到：鬧鐘頻道的高重要性通知 + FLAG_INSISTENT（鈴聲一直重複到通知被取消）+ 震動。
 */
object AlarmScheduler {
    const val ALARM_CHANNEL_ID = "pomodoro_alarm_v1"
    const val COUNTDOWN_CHANNEL_ID = "pomodoro_countdown_v1"
    const val COUNTDOWN_NOTIFICATION_ID = 7100
    const val RINGING_NOTIFICATION_ID = 7101

    const val ACTION_FIRE = "com.lifesync.app.alarm.FIRE"
    const val ACTION_STOP_RINGING = "com.lifesync.app.alarm.STOP_RINGING"
    const val ACTION_RINGING_DISMISSED = "com.lifesync.app.alarm.RINGING_DISMISSED"
    const val EXTRA_RUN_ID = "runId"

    /** 從鈴聲通知點進 App 時帶的 extra（外掛用它記下「點通知停掉」） */
    const val EXTRA_OPENED_FROM_RINGING = "com.lifesync.app.alarm.OPENED_FROM_RINGING"

    private const val REQUEST_FIRE = 7200
    private const val REQUEST_SHOW = 7201
    private const val REQUEST_STOP = 7202
    private const val REQUEST_DISMISSED = 7203
    private const val REQUEST_OPEN_FROM_RINGING = 7204

    private val VIBRATION = longArrayOf(0, 800, 500, 800, 500, 800)

    // ---- 鬧鐘 ----

    /** Android 12 起排準時鬧鐘要權限（USE_EXACT_ALARM 在 13 以上安裝時自動給；12 要用戶到設定開 SCHEDULE_EXACT_ALARM） */
    fun canScheduleExactAlarms(context: Context): Boolean =
        Build.VERSION.SDK_INT < Build.VERSION_CODES.S || alarmManager(context).canScheduleExactAlarms()

    /**
     * 排在 [triggerAtMs]（牆上時間）。同一時間只有一個鬧鐘：再排一次會取代前一個（同一個 PendingIntent）。
     * @throws SecurityException 沒有準時鬧鐘權限
     */
    fun scheduleAlarm(context: Context, runId: String, triggerAtMs: Long) {
        val show = PendingIntent.getActivity(
            context, REQUEST_SHOW, openAppIntent(context), PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val info = AlarmManager.AlarmClockInfo(triggerAtMs, show)
        alarmManager(context).setAlarmClock(info, firePendingIntent(context, runId, PendingIntent.FLAG_UPDATE_CURRENT)!!)
    }

    /** 取消排著的鬧鐘，並讓 PendingIntent 失效（之後 [isAlarmPending] 回傳 false） */
    fun cancelAlarm(context: Context) {
        val pending = firePendingIntent(context, null, PendingIntent.FLAG_NO_CREATE) ?: return
        alarmManager(context).cancel(pending)
        pending.cancel()
    }

    /**
     * 自己的鬧鐘還在不在：用 FLAG_NO_CREATE 查 PendingIntent。
     * 響過、App 取消時都會讓它失效；重開機、強制停止（Android 15 起）系統會清掉。
     */
    fun isAlarmPending(context: Context): Boolean = firePendingIntent(context, null, PendingIntent.FLAG_NO_CREATE) != null

    /** 系統的「下一個鬧鐘」是不是我們的（所有 App 的鬧鐘裡最早的那個；別的 App 的鬧鐘比較早時是 false） */
    fun nextAlarmClockIsOurs(context: Context): Boolean =
        alarmManager(context).nextAlarmClock?.showIntent?.creatorPackage == context.packageName

    private fun firePendingIntent(context: Context, runId: String?, flags: Int): PendingIntent? {
        val intent = Intent(context, AlarmReceiver::class.java).setAction(ACTION_FIRE)
        if (runId != null) intent.putExtra(EXTRA_RUN_ID, runId)
        return PendingIntent.getBroadcast(context, REQUEST_FIRE, intent, flags or PendingIntent.FLAG_IMMUTABLE)
    }

    // ---- 通知 ----

    fun ensureChannels(context: Context) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
        val manager = context.getSystemService(NotificationManager::class.java)
        val alarm = NotificationChannel(ALARM_CHANNEL_ID, "專注計時鈴聲", NotificationManager.IMPORTANCE_HIGH).apply {
            description = "時間到時響鈴、震動，直到你按停止"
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
        val countdown = NotificationChannel(COUNTDOWN_CHANNEL_ID, "專注計時倒數", NotificationManager.IMPORTANCE_LOW).apply {
            description = "計時中在通知列顯示剩下的時間（不響、不震動）"
            setSound(null, null)
            enableVibration(false)
            setShowBadge(false)
            lockscreenVisibility = Notification.VISIBILITY_PUBLIC
        }
        manager.createNotificationChannels(listOf(alarm, countdown))
    }

    /** 計時中的常駐通知：系統自己倒數到 [triggerAtMs] */
    fun showCountdown(context: Context, triggerAtMs: Long, title: String, text: String) {
        ensureChannels(context)
        val notification = NotificationCompat.Builder(context, COUNTDOWN_CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_stat_alarm)
            .setContentTitle(title)
            .setContentText(text)
            .setWhen(triggerAtMs)
            .setShowWhen(true)
            .setUsesChronometer(true)
            .setChronometerCountDown(true)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setSilent(true)
            .setCategory(NotificationCompat.CATEGORY_STOPWATCH)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setContentIntent(openAppPendingIntent(context, REQUEST_SHOW, false))
            .build()
        notify(context, COUNTDOWN_NOTIFICATION_ID, notification)
    }

    fun cancelCountdown(context: Context) = NotificationManagerCompat.from(context).cancel(COUNTDOWN_NOTIFICATION_ID)

    /** 時間到的鈴聲通知：一直響、一直震動，直到按「停止鈴聲」、滑掉、點進 App 或從 JS 取消 */
    fun showRinging(context: Context, runId: String, title: String, text: String) {
        ensureChannels(context)
        val stop = PendingIntent.getBroadcast(
            context, REQUEST_STOP,
            Intent(context, AlarmReceiver::class.java).setAction(ACTION_STOP_RINGING).putExtra(EXTRA_RUN_ID, runId),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val dismissed = PendingIntent.getBroadcast(
            context, REQUEST_DISMISSED,
            Intent(context, AlarmReceiver::class.java).setAction(ACTION_RINGING_DISMISSED).putExtra(EXTRA_RUN_ID, runId),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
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
            .setContentIntent(openAppPendingIntent(context, REQUEST_OPEN_FROM_RINGING, true, runId))
            .setDeleteIntent(dismissed)
            .addAction(0, "停止鈴聲", stop)
            .build()
        notification.flags = notification.flags or Notification.FLAG_INSISTENT
        notify(context, RINGING_NOTIFICATION_ID, notification)
    }

    fun cancelRinging(context: Context) = NotificationManagerCompat.from(context).cancel(RINGING_NOTIFICATION_ID)

    fun isRinging(context: Context): Boolean = isShowing(context, RINGING_NOTIFICATION_ID)

    fun isCountdownShowing(context: Context): Boolean = isShowing(context, COUNTDOWN_NOTIFICATION_ID)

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

    /** 鬧鐘頻道目前的重要性（用戶可能在設定裡把它調低，例如不跳出來、不響） */
    fun channelImportance(context: Context, channelId: String): Int? {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return null
        return context.getSystemService(NotificationManager::class.java).getNotificationChannel(channelId)?.importance
    }

    private fun notify(context: Context, id: Int, notification: Notification) {
        // 沒有通知權限時系統直接丟掉（不會丟例外以外的錯）；鬧鐘本身照樣觸發、照樣有紀錄
        try {
            NotificationManagerCompat.from(context).notify(id, notification)
        } catch (e: SecurityException) {
            // Android 13 以上沒有 POST_NOTIFICATIONS
        }
    }

    private fun alarmSoundUri() =
        RingtoneManager.getDefaultUri(RingtoneManager.TYPE_ALARM)
            ?: RingtoneManager.getDefaultUri(RingtoneManager.TYPE_NOTIFICATION)

    private fun openAppIntent(context: Context) =
        Intent(context, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)

    private fun openAppPendingIntent(context: Context, requestCode: Int, fromRinging: Boolean, runId: String? = null): PendingIntent {
        val intent = openAppIntent(context)
        if (fromRinging) intent.putExtra(EXTRA_OPENED_FROM_RINGING, true).putExtra(EXTRA_RUN_ID, runId)
        return PendingIntent.getActivity(context, requestCode, intent, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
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
