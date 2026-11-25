package com.lifesync.app.alarm

import android.content.Context
import android.content.SharedPreferences
import org.json.JSONArray
import org.json.JSONObject

/**
 * 鬧鐘外掛自己記的小資料（SharedPreferences，一律用 commit 馬上寫到磁碟：
 * 鬧鐘觸發時 App 可能只在背景活幾秒，被強制停止前也來不及等非同步寫入）。
 *
 * - active：目前排著的那一個鬧鐘（同時只有一個）。
 * - runs：每次排鬧鐘的紀錄（最多 [MAX_RECORDS] 筆，新的在前）：排定、實際響的時間、鈴聲怎麼停的、
 *   或打開 App 時發現鬧鐘不見了（重開機／強制停止）。
 * - launches：每次 App 打開時的檢查結果（最多 [MAX_RECORDS] 筆，新的在前）。
 * - lastSeenMs：最後一次確定 App 還在跑的時間；shutdown：關機廣播記下的時間。
 * - ringing：正在響的鈴聲 { runId, sinceMs, mode }（mode：service = 響鈴服務在響；notification = 服務起不來，
 *   改用舊的一直重複的鈴聲通知）。鈴聲停了就清掉；App 的程序在響的途中被系統關掉時會留著（外掛打開時判斷）。
 * - debugForceInexact：測試版專用，假裝沒有準時鬧鐘權限（見 [AlarmScheduler.exactAlarmsAllowed]）。
 *
 * 紀錄的欄位就是 JS 看到的欄位（src/platform/pomodoroAlarmPlugin.ts 的 AlarmRun、AlarmLaunch）。
 */
class AlarmStore private constructor(context: Context) {
    companion object {
        @Volatile private var instance: AlarmStore? = null

        /** 外掛和廣播接收器共用同一個（寫入互相排隊，不會蓋掉對方剛寫的） */
        fun get(context: Context): AlarmStore =
            instance ?: synchronized(this) { instance ?: AlarmStore(context).also { instance = it } }

        const val MAX_RECORDS = 50
        private const val PREFS = "pomodoro_alarm"
        private const val KEY_ACTIVE = "active"
        private const val KEY_RUNS = "runs"
        private const val KEY_LAUNCHES = "launches"
        private const val KEY_LAST_SEEN = "lastSeenMs"
        private const val KEY_SHUTDOWN = "shutdown"
        private const val KEY_LAST_EXIT_SEEN = "lastExitTimestampSeen"
        private const val KEY_LAST_LAUNCH_BOOT = "lastLaunchBootCount"
        private const val KEY_RINGING = "ringing"
        private const val KEY_DEBUG_FORCE_INEXACT = "debugForceInexact"
    }

    private val prefs: SharedPreferences = context.applicationContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

    @Synchronized
    fun active(): JSONObject? = prefs.getString(KEY_ACTIVE, null)?.let { parseObject(it) }

    @Synchronized
    fun setActive(run: JSONObject?) {
        prefs.edit().apply { if (run == null) remove(KEY_ACTIVE) else putString(KEY_ACTIVE, run.toString()) }.commit()
    }

    @Synchronized
    fun runs(): JSONArray = parseArray(prefs.getString(KEY_RUNS, null))

    @Synchronized
    fun launches(): JSONArray = parseArray(prefs.getString(KEY_LAUNCHES, null))

    /** 新增一筆排鬧鐘紀錄（放最前面） */
    @Synchronized
    fun addRun(run: JSONObject) {
        prefs.edit().putString(KEY_RUNS, prepend(runs(), run).toString()).commit()
    }

    /** 改 runId 那一筆；找不到回傳 null。update 回傳 false 表示不用改（不寫入） */
    @Synchronized
    fun updateRun(runId: String, update: (JSONObject) -> Boolean): JSONObject? {
        val runs = runs()
        for (i in 0 until runs.length()) {
            val run = runs.optJSONObject(i) ?: continue
            if (run.optString("runId") == runId) {
                if (update(run)) prefs.edit().putString(KEY_RUNS, runs.toString()).commit()
                return run
            }
        }
        return null
    }

    @Synchronized
    fun findRun(runId: String): JSONObject? {
        val runs = runs()
        for (i in 0 until runs.length()) {
            val run = runs.optJSONObject(i) ?: continue
            if (run.optString("runId") == runId) return run
        }
        return null
    }

    @Synchronized
    fun addLaunch(launch: JSONObject) {
        prefs.edit().putString(KEY_LAUNCHES, prepend(launches(), launch).toString()).commit()
    }

    @Synchronized
    fun clearHistory() {
        prefs.edit().remove(KEY_RUNS).remove(KEY_LAUNCHES).commit()
    }

    var lastSeenMs: Long?
        @Synchronized get() = prefs.getLong(KEY_LAST_SEEN, -1L).takeIf { it >= 0 }
        @Synchronized set(value) {
            prefs.edit().apply { if (value == null) remove(KEY_LAST_SEEN) else putLong(KEY_LAST_SEEN, value) }.commit()
        }

    /** 關機廣播記下的 { atMs, bootCount } */
    var shutdown: JSONObject?
        @Synchronized get() = prefs.getString(KEY_SHUTDOWN, null)?.let { parseObject(it) }
        @Synchronized set(value) {
            prefs.edit().apply { if (value == null) remove(KEY_SHUTDOWN) else putString(KEY_SHUTDOWN, value.toString()) }.commit()
        }

    /** 已經在打開檢查裡報過的、最新一筆結束紀錄的時間（同一筆不重複報） */
    var lastExitTimestampSeen: Long
        @Synchronized get() = prefs.getLong(KEY_LAST_EXIT_SEEN, 0L)
        @Synchronized set(value) {
            prefs.edit().putLong(KEY_LAST_EXIT_SEEN, value).commit()
        }

    /** 上次打開時的開機次數 */
    var lastLaunchBootCount: Int?
        @Synchronized get() = prefs.getInt(KEY_LAST_LAUNCH_BOOT, -1).takeIf { it >= 0 }
        @Synchronized set(value) {
            prefs.edit().apply { if (value == null) remove(KEY_LAST_LAUNCH_BOOT) else putInt(KEY_LAST_LAUNCH_BOOT, value) }.commit()
        }

    /** 正在響的鈴聲 { runId, sinceMs, mode, fgsType? }；沒在響是 null */
    var ringing: JSONObject?
        @Synchronized get() = prefs.getString(KEY_RINGING, null)?.let { parseObject(it) }
        @Synchronized set(value) {
            prefs.edit().apply { if (value == null) remove(KEY_RINGING) else putString(KEY_RINGING, value.toString()) }.commit()
        }

    /** 改正在響的那一筆（沒在響就不改）；update 回傳 false 表示不用改 */
    @Synchronized
    fun updateRinging(update: (JSONObject) -> Boolean) {
        val current = ringing ?: return
        if (update(current)) ringing = current
    }

    /** 測試版專用：假裝沒有準時鬧鐘權限（正式版讀到也不理，見 AlarmScheduler.exactAlarmsAllowed） */
    var debugForceInexact: Boolean
        @Synchronized get() = prefs.getBoolean(KEY_DEBUG_FORCE_INEXACT, false)
        @Synchronized set(value) {
            prefs.edit().putBoolean(KEY_DEBUG_FORCE_INEXACT, value).commit()
        }

    private fun prepend(list: JSONArray, item: JSONObject): JSONArray {
        val result = JSONArray().put(item)
        for (i in 0 until minOf(list.length(), MAX_RECORDS - 1)) result.put(list.opt(i))
        return result
    }

    private fun parseObject(text: String): JSONObject? = try {
        JSONObject(text)
    } catch (e: Exception) {
        null
    }

    private fun parseArray(text: String?): JSONArray = try {
        if (text == null) JSONArray() else JSONArray(text)
    } catch (e: Exception) {
        JSONArray()
    }
}
