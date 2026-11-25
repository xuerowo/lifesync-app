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

    /** 響的途中 App 的程序被系統關掉（下次打開 App 時才發現；不是用戶按停） */
    const val BY_PROCESS_DIED = "process_died"

    /**
     * 鈴聲停了：記下第一次停的時間和方式（上面的 BY_*；規則見 [RingPolicy.recordRingStopped]）。
     * 已經記過就不再改（例如按了「停止鈴聲」之後，App 又呼叫一次 stopRinging）。
     * 紀錄裡找不到這一筆（例如 ringNow 給了自己的 runId）時不記，但照樣通知畫面。
     * 一般由 [RingingService.stop] 呼叫（它同時停掉聲音、震動和通知）。
     * @param atMs 停的時間（預設現在）
     */
    fun ringingStopped(context: Context, runId: String?, by: String, atMs: Long = System.currentTimeMillis()) {
        if (runId.isNullOrEmpty()) return
        var changed = false
        val run = AlarmStore.get(context).updateRun(runId) { run ->
            RingPolicy.recordRingStopped(run, atMs, by).also { changed = it }
        }
        if (run != null && !changed) return
        val data = JSObject()
        data.put("runId", runId)
        data.put("stoppedAtMs", atMs)
        data.put("by", by)
        listener?.invoke("ringingStopped", data)
    }
}
