package com.lifesync.app.alarm

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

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
    }
}
