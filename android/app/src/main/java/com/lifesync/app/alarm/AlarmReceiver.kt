package com.lifesync.app.alarm

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.os.Handler
import android.os.Looper

/**
 * 鬧鐘觸發、鈴聲通知的按鈕／滑掉（manifest 登記，不對外開放）。
 * App 沒在跑時系統會為了它把 App 叫起來（只跑這裡，不開畫面）。
 */
class AlarmReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val runId = intent.getStringExtra(AlarmScheduler.EXTRA_RUN_ID)
        when (intent.action) {
            AlarmScheduler.ACTION_FIRE -> onFire(context, runId)
            AlarmScheduler.ACTION_STOP_RINGING -> {
                AlarmScheduler.cancelRinging(context)
                AlarmEvents.ringingStopped(context, runId, "notification_button")
            }
            AlarmScheduler.ACTION_RINGING_DISMISSED -> AlarmEvents.ringingStopped(context, runId, "notification_swipe")
        }
    }

    private fun onFire(context: Context, runId: String?) {
        val firedAtMs = System.currentTimeMillis()
        val store = AlarmStore.get(context)
        val active = store.active()
        val id = runId ?: active?.optString("runId")?.takeIf { it.isNotEmpty() }
        // 讓 PendingIntent 失效，之後「鬧鐘還在不在」的檢查才會是 false
        AlarmScheduler.cancelAlarm(context)
        AlarmScheduler.cancelCountdown(context)
        if (id != null && active?.optString("runId") == id) store.setActive(null)

        // 同一個鬧鐘只響一次（系統重送同一個廣播時不再響）
        var alreadyFired = false
        val run = id?.let {
            store.updateRun(it) { run ->
                if (run.has("firedAtMs")) {
                    alreadyFired = true
                    false
                } else {
                    run.put("firedAtMs", firedAtMs)
                    AlarmScheduler.bootCount(context)?.let { count -> run.put("firedBootCount", count) }
                    true
                }
            }
        }
        if (alreadyFired) return

        val title = run?.optString("alarmTitle")?.takeIf { it.isNotEmpty() } ?: "時間到了"
        val text = run?.optString("alarmText")?.takeIf { it.isNotEmpty() } ?: "按「停止鈴聲」或點這裡打開 LifeSync"
        AlarmScheduler.showRinging(context, id ?: "", title, text)
        AlarmEvents.fired(id, firedAtMs, run?.optLong("triggerAtMs"))
        if (id != null) recordNotificationState(context, id)
    }

    /**
     * 記下鈴聲通知有沒有真的出現：沒有通知權限、通知或鈴聲頻道被關掉時，系統會直接丟掉通知、不出錯，
     * 紀錄只寫「準時」會誤導。通知是非同步送出的，等一下再查（goAsync 讓接收器多活一會兒）。
     */
    private fun recordNotificationState(context: Context, runId: String) {
        val pending = goAsync()
        Handler(Looper.getMainLooper()).postDelayed({
            try {
                val shown = AlarmScheduler.isRinging(context)
                val enabled = AlarmScheduler.notificationsEnabled(context)
                val importance = AlarmScheduler.channelImportance(context, AlarmScheduler.ALARM_CHANNEL_ID)
                AlarmStore.get(context).updateRun(runId) { run ->
                    // 等的這一下子裡已經被按掉（記了停止時間）的話，通知當然不在了，那也算有出現
                    run.put("notificationShown", shown || run.has("ringStoppedAtMs"))
                    run.put("notificationsEnabled", enabled)
                    importance?.let { run.put("alarmChannelImportance", it) }
                    true
                }
            } finally {
                pending.finish()
            }
        }, NOTIFICATION_CHECK_DELAY_MS)
    }

    private companion object {
        const val NOTIFICATION_CHECK_DELAY_MS = 1500L
    }
}
