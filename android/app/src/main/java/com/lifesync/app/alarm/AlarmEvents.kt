package com.lifesync.app.alarm

import android.content.Context
import com.getcapacitor.JSObject

/**
 * 鬧鐘、鈴聲的事件：寫進紀錄，App 開著的話也通知畫面（[PomodoroAlarmPlugin] 載入時登記 [listener]）。
 */
object AlarmEvents {
    /** 外掛還活著時是它的 notifyListeners；App 沒開畫面時是 null */
    @Volatile
    var listener: ((event: String, data: JSObject) -> Unit)? = null

    fun fired(runId: String?, firedAtMs: Long, triggerAtMs: Long?) {
        val data = JSObject()
        data.put("runId", runId)
        data.put("firedAtMs", firedAtMs)
        if (triggerAtMs != null && triggerAtMs > 0) data.put("triggerAtMs", triggerAtMs)
        listener?.invoke("alarmFired", data)
    }

    // 鈴聲怎麼停的（ringStoppedBy；JS 的 RingStoppedBy）
    /** 通知上的「停止鈴聲」 */
    const val BY_NOTIFICATION_BUTTON = "notification_button"

    /** 把鈴聲通知滑掉 */
    const val BY_NOTIFICATION_SWIPE = "notification_swipe"

    /** 點鈴聲通知打開 App */
    const val BY_NOTIFICATION_TAP = "notification_tap"

    /** App 呼叫 stopRinging／cancel／排新的鬧鐘，或換成另一次鈴聲 */
    const val BY_APP = "app"

    /** 全螢幕畫面（鎖定畫面上）的「停止鈴聲」或「打開 LifeSync」 */
    const val BY_FULLSCREEN_BUTTON = "fullscreen_button"

    /** 響滿 [RingPolicy.SAFETY_LIMIT_MS] 自動停 */
    const val BY_SAFETY_LIMIT = "safety_limit"

    /**
     * 鈴聲停了：記下第一次停的時間和方式（上面的 BY_*）。
     * 已經記過就不再改（例如按了「停止鈴聲」之後，App 又呼叫一次 stopRinging）。
     * 一般由 [RingingService.stop] 呼叫（它同時停掉聲音、震動和通知）。
     */
    fun ringingStopped(context: Context, runId: String?, by: String) {
        if (runId.isNullOrEmpty()) return
        val now = System.currentTimeMillis()
        var changed = false
        AlarmStore.get(context).updateRun(runId) { run ->
            if (!run.has("firedAtMs") || run.has("ringStoppedAtMs")) {
                false
            } else {
                run.put("ringStoppedAtMs", now)
                run.put("ringStoppedBy", by)
                changed = true
                true
            }
        }
        if (!changed) return
        val data = JSObject()
        data.put("runId", runId)
        data.put("stoppedAtMs", now)
        data.put("by", by)
        listener?.invoke("ringingStopped", data)
    }
}
