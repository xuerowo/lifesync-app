package com.lifesync.app.alarm

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import org.json.JSONObject

/**
 * 正常關機（或從電源選單重新開機）時，系統發的關機廣播：記下時間，下次打開時當成「被停掉的時間」。
 * 系統發 ACTION_SHUTDOWN 時只送給執行中登記的接收器（manifest 登記的收不到，2026-11-24 在 Android 16 模擬器上確認），
 * 所以由 [PomodoroAlarmPlugin] 載入時登記：只有 App 還活著、沒被凍結時才記得到。
 * 沒記到時（App 已經在背景被關掉、沒電、`adb reboot` 這類不經過系統關機流程的），打開時改用最後一次確定還在跑的時間。
 */
class ShutdownReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action != Intent.ACTION_SHUTDOWN) return
        val record = JSONObject().put("atMs", System.currentTimeMillis())
        AlarmScheduler.bootCount(context)?.let { record.put("bootCount", it) }
        AlarmStore.get(context).shutdown = record
    }
}
