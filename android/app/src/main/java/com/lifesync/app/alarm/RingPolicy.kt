package com.lifesync.app.alarm

import org.json.JSONObject

/**
 * 響鈴的規則（純函式，不碰 Android，方便在電腦上測試：RingPolicyTest）。
 * 做法見第 4 階段計畫的 P1、P2、P8、P18。
 */
object RingPolicy {
    /** 前景服務（讓 App 在背景也能一直響的機制）的類型 */
    enum class FgsType {
        /** 給有準時鬧鐘權限的 App 用（Android 14 起才有） */
        SYSTEM_EXEMPTED,

        /** 播放聲音（Android 10 起才要寫類型） */
        MEDIA_PLAYBACK,

        /** Android 10 以前不用寫類型 */
        NONE,
    }

    /** 鈴聲的來源，依序試，前一個放不出來就換下一個 */
    enum class SoundSource {
        /** 系統預設的鬧鐘鈴聲 */
        ALARM,

        /** 系統預設的通知音 */
        NOTIFICATION,

        /** 系統預設的來電鈴聲 */
        RINGTONE,

        /** 上面都放不出來時，用系統內建的嗶嗶聲一直重複 */
        TONE,
    }

    /** 鈴聲最多響這麼久，之後自動停（避免沒人在時一直耗電）；要改成不限時間就設成 Long.MAX_VALUE */
    const val SAFETY_LIMIT_MS: Long = 60 * 60_000L

    /** 心流模式的保護鬧鐘：每隔這麼久觸發一次（300 分鐘 = 一次專注最多算到的時間） */
    const val GUARD_INTERVAL_MS: Long = 300 * 60_000L

    /** 震動的節奏（毫秒）：停 0、震 800、停 600，從第 1 格起一直重複 */
    val VIBRATION_TIMINGS: LongArray = longArrayOf(0, 800, 600)
    const val VIBRATION_REPEAT_INDEX: Int = 1

    /** 系統內建嗶嗶聲（最後的備案）每隔多久響一次 */
    const val TONE_INTERVAL_MS: Long = 1_500L

    /**
     * 要依序試的前景服務類型。
     * - Android 14（34）起：有準時鬧鐘權限時先試「system exempted」，被拒絕再改「播放聲音」；沒有權限就直接用「播放聲音」。
     * - Android 10～13（29～33）：「播放聲音」。
     * - Android 10 以前：不用寫類型。
     */
    fun fgsTypeOrder(sdkInt: Int, canScheduleExact: Boolean): List<FgsType> = when {
        sdkInt >= 34 && canScheduleExact -> listOf(FgsType.SYSTEM_EXEMPTED, FgsType.MEDIA_PLAYBACK)
        sdkInt >= 29 -> listOf(FgsType.MEDIA_PLAYBACK)
        else -> listOf(FgsType.NONE)
    }

    /** 鈴聲來源的順序（不內建鈴聲檔、不改音量） */
    val SOUND_ORDER: List<SoundSource> =
        listOf(SoundSource.ALARM, SoundSource.NOTIFICATION, SoundSource.RINGTONE, SoundSource.TONE)

    /**
     * 從 [sinceMs] 開始響，到 [nowMs] 時還要再響多久才自動停（已經超過是 0）。
     * [limitMs] 是 Long.MAX_VALUE（不限時間）時回傳 null：不要設自動停的計時器。
     */
    fun safetyRemainingMs(sinceMs: Long, nowMs: Long, limitMs: Long = SAFETY_LIMIT_MS): Long? {
        if (limitMs == Long.MAX_VALUE) return null
        val elapsed = (nowMs - sinceMs).coerceAtLeast(0)
        return (limitMs - elapsed).coerceAtLeast(0)
    }

    /** 心流保護鬧鐘觸發後，下一次排在什麼時候 */
    fun nextGuardTrigger(nowMs: Long): Long = nowMs + GUARD_INTERVAL_MS

    /** 自動停之後留在通知列的說明 */
    fun safetyLimitText(limitMs: Long = SAFETY_LIMIT_MS): String = "鈴聲響了 ${limitMs / 60_000} 分鐘，已自動停了"

    // ---- 鈴聲停了的紀錄（一筆 run 上的 ringStoppedAtMs、ringStoppedBy） ----

    /**
     * 記下的「正在響」是響鈴服務（mode = service），這個程序裡卻沒有在響：App 的程序在響的途中被系統關掉了
     * （記成 ringStoppedBy = process_died）。備用的鈴聲通知（mode = notification）是系統的通知，程序死了也照響，不算。
     */
    fun diedWhileRinging(storedMode: String?, ringingInProcess: Boolean): Boolean = storedMode == "service" && !ringingInProcess

    /**
     * 在這筆 run 上記「鈴聲停了」：只有真的響過（鬧鐘觸發，或 App 叫它補響 ringNow）、還沒記過的才記。
     * @return 有沒有記（false = 已經記過或沒響過，不要再發事件）
     */
    fun recordRingStopped(run: JSONObject, atMs: Long, by: String): Boolean {
        if (!(run.has("firedAtMs") || run.has("ringNowAtMs")) || run.has("ringStoppedAtMs")) return false
        run.put("ringStoppedAtMs", atMs)
        run.put("ringStoppedBy", by)
        return true
    }

    /**
     * App 叫這一筆補響（ringNow）：記下時間；之前記過的「鈴聲停了」（例如 process_died）搬到 earlierRingStopped*，
     * 這次補響停的時候才記得下來、才會通知畫面。
     */
    fun markRingNow(run: JSONObject, atMs: Long) {
        run.put("ringNowAtMs", atMs)
        if (run.has("ringStoppedAtMs")) {
            run.put("earlierRingStoppedAtMs", run.opt("ringStoppedAtMs"))
            run.put("earlierRingStoppedBy", run.opt("ringStoppedBy") ?: JSONObject.NULL)
            run.remove("ringStoppedAtMs")
            run.remove("ringStoppedBy")
        }
    }
}
