package com.lifesync.app.alarm

/**
 * App 打開時，判斷上次排的鬧鐘後來怎麼了（手機同步設計第 9 節「判斷重開機、強制停止」）。
 * 純函式，不碰 Android，方便在電腦上測（AlarmFateTest）。
 *
 * 重開機和強制停止都會清掉 App 排的鬧鐘（Android 15 起強制停止也會取消所有 PendingIntent）；
 * 從最近使用清單滑掉（原生 Android）、背景被系統回收都不會。所以「該在的鬧鐘不見了」就是被停過：
 * - 開機次數變了（或開機時間變了）＝重開機；停止時間用關機廣播記下的時間，沒有就用最後一次確定還在跑的時間。
 * - 否則＝強制停止；停止時間用系統記下的結束時間（ApplicationExitInfo），沒有就用最後一次確定還在跑的時間。
 * 鬧鐘還在、時間也過了（超過 [DELIVERY_GRACE_MS]）卻沒響＝系統沒把鬧鐘送到 App（[Fate.NOT_DELIVERED]）：
 * PendingIntent 只有在 App 收到觸發（AlarmReceiver）時才會被取消，送不到就一直留著，不能當成「還排著」。
 */
object AlarmFate {
    /**
     * ApplicationExitInfo.REASON_USER_REQUESTED：「強制停止」（設定裡的按鈕、`am force-stop`）。
     * 注意：Android 16 模擬器上，從最近使用清單滑掉（說明「[REMOVE TASK] remove task」）、
     * `am kill` 在背景關掉（說明「[KILL BACKGROUND] kill background」）也記成這個原因，
     * 但這兩種鬧鐘都不會被取消，所以要看說明排除（[isRemoveTask]、[isKillBackground]）。
     * 真的強制停止的說明是「[FORCE STOP] stop <套件名> due to from pid …」。
     */
    const val EXIT_REASON_USER_REQUESTED = 10

    /** ApplicationExitInfo.REASON_USER_STOPPED（Android 14 起）：從系統的「執行中的 App」停止 */
    const val EXIT_REASON_USER_STOPPED = 11

    /**
     * 時間過了這麼久還沒收到觸發，就當成「系統沒有把鬧鐘送到 App」。
     * 系統的準時鬧鐘通常幾毫秒內就送到（模擬器上 10 ms 左右，App 沒在跑時約 0.3～0.5 秒）；
     * 留一分鐘，避免剛好在響的那一刻打開 App 時誤判。
     */
    const val DELIVERY_GRACE_MS = 60 * 1000L

    /** 估算的開機時間（現在時間 − 開機後經過的時間）差超過這麼多，才當成重開機（調整系統時間也會讓它變） */
    const val BOOT_TIME_TOLERANCE_MS = 5 * 60 * 1000L

    enum class Fate {
        /** 鬧鐘還排著 */
        STILL_SCHEDULED,

        /** 已經響過 */
        FIRED,

        /**
         * 時間過了，鬧鐘也還在（PendingIntent 沒被取消），但一直沒收到觸發：系統沒有把它送到 App
         * （例如手機的背景限制擋下了，被停止的 App 收不到廣播）。
         */
        NOT_DELIVERED,

        /** 手機重開機過，鬧鐘被清掉 */
        LOST_REBOOT,

        /** 同一次開機裡鬧鐘不見了：App 被強制停止 */
        LOST_FORCE_STOP,
    }

    /** 停止時間是從哪裡來的 */
    enum class StopTimeSource { SHUTDOWN_BROADCAST, EXIT_INFO, LAST_SEEN, SCHEDULED_AT }

    data class Shutdown(val atMs: Long, val bootCount: Int?)

    data class Exit(val reason: Int, val timestampMs: Long, val description: String? = null)

    /** 從最近使用清單滑掉（系統的說明是「[REMOVE TASK] remove task」） */
    fun isRemoveTask(exit: Exit): Boolean = exit.description?.contains("remove task", ignoreCase = true) == true

    /** 在背景被系統關掉（`am kill`；系統的說明是「[KILL BACKGROUND] kill background」） */
    fun isKillBackground(exit: Exit): Boolean = exit.description?.contains("kill background", ignoreCase = true) == true

    data class Input(
        /** 排定鬧鐘的時間 */
        val scheduledAtMs: Long,
        /** 鬧鐘該響的時間 */
        val triggerAtMs: Long,
        val nowMs: Long,
        /** 鬧鐘已經響過（收到觸發） */
        val fired: Boolean,
        /** 用 FLAG_NO_CREATE 查，自己的 PendingIntent 還在 */
        val pendingAlive: Boolean,
        /** 排定時的開機次數（Settings.Global.BOOT_COUNT；拿不到是 null） */
        val bootCountAtSchedule: Int?,
        val bootCountNow: Int?,
        /** 排定時、現在估算的開機時間（現在時間 − 開機後經過的時間），開機次數拿不到時用來判斷 */
        val bootWallAtScheduleMs: Long?,
        val bootWallNowMs: Long,
        /** 最後一次確定 App 還在跑的時間 */
        val lastSeenMs: Long?,
        /** 關機廣播記下的關機時間 */
        val shutdown: Shutdown?,
        /** 系統記下的、最近一次 App 結束的原因和時間 */
        val lastExit: Exit?,
    )

    data class Result(
        val fate: Fate,
        /** 估計 App 被停掉的時間（只有 LOST_* 有） */
        val stoppedAtMs: Long? = null,
        val stoppedAtSource: StopTimeSource? = null,
        /** 系統記下的結束原因也是「強制停止」 */
        val confirmedByExitReason: Boolean = false,
        /** 停止時間和原因用的是 [Input.lastExit]（是 false 時，那筆結束紀錄和這次無關，不要拿來說明原因） */
        val usedExit: Boolean = false,
    )

    fun rebooted(input: Input): Boolean {
        val before = input.bootCountAtSchedule
        val now = input.bootCountNow
        if (before != null && now != null) return before != now
        val wallBefore = input.bootWallAtScheduleMs ?: return false
        return kotlin.math.abs(input.bootWallNowMs - wallBefore) > BOOT_TIME_TOLERANCE_MS
    }

    fun decide(input: Input): Result {
        if (input.fired) return Result(Fate.FIRED)
        // 鬧鐘還在：時間沒到是還排著；時間過了還沒收到，是系統沒送到（鬧鐘不見了的情況在下面，原因比較明確）
        if (input.pendingAlive) {
            return if (input.nowMs > input.triggerAtMs + DELIVERY_GRACE_MS) Result(Fate.NOT_DELIVERED) else Result(Fate.STILL_SCHEDULED)
        }

        val lastSeen = input.lastSeenMs?.takeIf { it >= input.scheduledAtMs }
        if (rebooted(input)) {
            val shutdown = input.shutdown?.takeIf {
                it.atMs >= input.scheduledAtMs &&
                    (it.bootCount == null || input.bootCountAtSchedule == null || it.bootCount == input.bootCountAtSchedule)
            }
            return when {
                shutdown != null -> Result(Fate.LOST_REBOOT, shutdown.atMs, StopTimeSource.SHUTDOWN_BROADCAST)
                lastSeen != null -> Result(Fate.LOST_REBOOT, lastSeen, StopTimeSource.LAST_SEEN)
                else -> Result(Fate.LOST_REBOOT, input.scheduledAtMs, StopTimeSource.SCHEDULED_AT)
            }
        }

        // 排鬧鐘之後的結束紀錄；滑掉、在背景被關掉不會取消鬧鐘，那筆紀錄不是這次的原因，改用最後一次確定還在跑的時間
        val exit = input.lastExit?.takeIf {
            it.timestampMs >= input.scheduledAtMs && !isRemoveTask(it) && !isKillBackground(it)
        }
        val confirmed = exit != null && (exit.reason == EXIT_REASON_USER_REQUESTED || exit.reason == EXIT_REASON_USER_STOPPED)
        return when {
            exit != null -> Result(Fate.LOST_FORCE_STOP, exit.timestampMs, StopTimeSource.EXIT_INFO, confirmed, usedExit = true)
            lastSeen != null -> Result(Fate.LOST_FORCE_STOP, lastSeen, StopTimeSource.LAST_SEEN)
            else -> Result(Fate.LOST_FORCE_STOP, input.scheduledAtMs, StopTimeSource.SCHEDULED_AT)
        }
    }
}
