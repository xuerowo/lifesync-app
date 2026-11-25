package com.lifesync.app.alarm

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.os.Handler
import android.os.Looper

/**
 * 鬧鐘觸發、鈴聲通知的按鈕／滑掉（manifest 登記，不對外開放）。
 * App 沒在跑時系統會為了它把 App 叫起來（只跑這裡，不開畫面）。
 * - 響鈴的鬧鐘：開響鈴服務 [RingingService]（起不來時它自己改用備用的鈴聲通知）。
 * - 心流的保護鬧鐘：不響，記下觸發時間、再排下一次（[RingPolicy.nextGuardTrigger]），常駐通知改成「已滿 300 分鐘」。
 */
class AlarmReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val runId = intent.getStringExtra(AlarmScheduler.EXTRA_RUN_ID)
        when (intent.action) {
            AlarmScheduler.ACTION_FIRE -> {
                val store = AlarmStore.get(context)
                val id = runId ?: store.active()?.optString("runId")?.takeIf { it.isNotEmpty() }
                // 觸發的 intent 帶著排定時的方式；階段 0 排的沒有，看紀錄（也沒有就是要響）
                val modeId = intent.getStringExtra(AlarmScheduler.EXTRA_MODE)
                    ?: id?.let { store.findRun(it)?.optString("mode") }
                if (AlarmScheduler.Mode.fromId(modeId) == AlarmScheduler.Mode.GUARD) onGuard(context, id) else onFire(context, id)
            }
            AlarmScheduler.ACTION_STOP_RINGING -> RingingService.stop(context, AlarmEvents.BY_NOTIFICATION_BUTTON, runId)
            AlarmScheduler.ACTION_RINGING_DISMISSED -> RingingService.stop(context, AlarmEvents.BY_NOTIFICATION_SWIPE, runId)
        }
    }

    private fun onFire(context: Context, id: String?) {
        val firedAtMs = System.currentTimeMillis()
        val store = AlarmStore.get(context)
        val active = store.active()
        // 讓 PendingIntent 失效，之後「鬧鐘還在不在」的檢查才會是 false
        AlarmScheduler.cancelAlarm(context)
        AlarmScheduler.cancelOngoing(context)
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
        val mode = RingingService.start(context, id, title, text)
        AlarmEvents.fired(id, firedAtMs, run?.optLong("triggerAtMs"))
        if (id != null) recordNotificationState(context, id, mode)
    }

    /**
     * 心流的保護鬧鐘到了：不響。紀錄和「目前排著的」都改成下一次的時間（判斷有沒有被強制停止時照樣看得到它），
     * 再排下一次；常駐通知改成「已滿 300 分鐘」（標題和計時方式照 App 排定時給的）。
     */
    private fun onGuard(context: Context, id: String?) {
        val now = System.currentTimeMillis()
        val store = AlarmStore.get(context)
        val active = store.active()
        if (id == null || active?.optString("runId") != id) {
            // 已經不是目前排著的那一個（被取消或取代後才送到）：不再排
            AlarmScheduler.cancelAlarm(context)
            return
        }
        val next = RingPolicy.nextGuardTrigger(now)
        try {
            AlarmScheduler.scheduleAlarm(context, id, next, AlarmScheduler.Mode.GUARD)
        } catch (e: Exception) {
            // 排不了下一次：紀錄照樣更新，App 打開時會重新排
        }
        val update = { run: org.json.JSONObject ->
            run.put("triggerAtMs", next)
            run.put("guardFiredCount", run.optInt("guardFiredCount", 0) + 1)
            run.put("lastGuardFiredAtMs", now)
        }
        store.setActive(update(active))
        val run = store.updateRun(id) { r ->
            update(r)
            true
        }
        val spec = OngoingSpec.fromJson(run?.optJSONObject("ongoing"))
        AlarmScheduler.showOngoing(
            context,
            OngoingSpec(spec?.title ?: "專注計時", GUARD_FULL_TEXT, spec?.chronometer, spec?.baseMs),
        )
    }

    /**
     * 記下鈴聲通知有沒有真的出現：沒有通知權限、通知或頻道被關掉時，系統會直接丟掉通知、不出錯，
     * 紀錄只寫「準時」會誤導。通知是非同步送出的，等一下再查（goAsync 讓接收器多活一會兒）。
     * 響鈴服務（mode = service）的聲音不靠通知，通知沒出現也照樣響；備用通知（notification）的聲音跟著舊頻道。
     */
    private fun recordNotificationState(context: Context, runId: String, mode: String) {
        val pending = goAsync()
        Handler(Looper.getMainLooper()).postDelayed({
            try {
                val shown = if (mode == "service") {
                    AlarmScheduler.isServiceRingingShowing(context)
                } else {
                    AlarmScheduler.isFallbackRingingShowing(context)
                }
                val enabled = AlarmScheduler.notificationsEnabled(context)
                val ringing = AlarmStore.get(context).ringing?.takeIf { it.optString("runId") == runId }
                AlarmStore.get(context).updateRun(runId) { run ->
                    // 等的這一下子裡已經被按掉（記了停止時間）的話，通知當然不在了，那也算有出現
                    run.put("notificationShown", shown || run.has("ringStoppedAtMs"))
                    run.put("notificationsEnabled", enabled)
                    // 響鈴服務起不來、改用備用通知的話，這裡會是 notification
                    val actualMode = ringing?.optString("mode")?.takeIf { it.isNotEmpty() } ?: mode
                    run.put("ringingMode", actualMode)
                    ringing?.optString("fgsType")?.takeIf { it.isNotEmpty() }?.let { run.put("ringingFgsType", it) }
                    ringing?.optString("fallbackReason")?.takeIf { it.isNotEmpty() }?.let { run.put("ringingFallbackReason", it) }
                    AlarmScheduler.channelImportance(context, AlarmScheduler.RING_CHANNEL_ID)?.let { run.put("ringChannelImportance", it) }
                    // 舊頻道的重要性只在用備用通知時才影響有沒有聲音（鬧鐘小測試用它判斷「被設成不出聲」）
                    if (actualMode == "notification") {
                        AlarmScheduler.channelImportance(context, AlarmScheduler.ALARM_CHANNEL_ID)?.let { run.put("alarmChannelImportance", it) }
                    }
                    true
                }
            } finally {
                pending.finish()
            }
        }, NOTIFICATION_CHECK_DELAY_MS)
    }

    private companion object {
        const val NOTIFICATION_CHECK_DELAY_MS = 1500L
        const val GUARD_FULL_TEXT = "心流中・已滿 300 分鐘（獎勵上限）"
    }
}
