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

    /**
     * 鈴聲停了：記下第一次停的時間和方式（notification_button／notification_swipe／notification_tap／app）。
     * 已經記過就不再改（例如按了「停止鈴聲」之後，App 又呼叫一次 stopRinging）。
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
