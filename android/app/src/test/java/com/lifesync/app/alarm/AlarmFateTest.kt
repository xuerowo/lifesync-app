package com.lifesync.app.alarm

import com.lifesync.app.alarm.AlarmFate.Fate
import com.lifesync.app.alarm.AlarmFate.StopTimeSource
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class AlarmFateTest {
    private val scheduledAt = 1_000_000L
    private val triggerAt = scheduledAt + 60_000
    private val bootWall = 500_000L

    /** 預設：同一次開機、鬧鐘還在、沒響過 */
    private fun input(
        nowMs: Long = scheduledAt + 30_000,
        fired: Boolean = false,
        pendingAlive: Boolean = true,
        bootCountAtSchedule: Int? = 7,
        bootCountNow: Int? = 7,
        bootWallAtScheduleMs: Long? = bootWall,
        bootWallNowMs: Long = bootWall,
        lastSeenMs: Long? = scheduledAt + 30_000,
        shutdown: AlarmFate.Shutdown? = null,
        lastExit: AlarmFate.Exit? = null,
    ) = AlarmFate.Input(
        scheduledAtMs = scheduledAt,
        triggerAtMs = triggerAt,
        nowMs = nowMs,
        fired = fired,
        pendingAlive = pendingAlive,
        bootCountAtSchedule = bootCountAtSchedule,
        bootCountNow = bootCountNow,
        bootWallAtScheduleMs = bootWallAtScheduleMs,
        bootWallNowMs = bootWallNowMs,
        lastSeenMs = lastSeenMs,
        shutdown = shutdown,
        lastExit = lastExit,
    )

    @Test
    fun firedWinsOverEverythingElse() {
        val result = AlarmFate.decide(input(fired = true, pendingAlive = false, bootCountNow = 8))
        assertEquals(Fate.FIRED, result.fate)
        assertNull(result.stoppedAtMs)
    }

    @Test
    fun stillScheduledWhenThePendingIntentIsAlive() {
        // 例如從最近使用清單滑掉、背景被回收：鬧鐘還在
        val result = AlarmFate.decide(input(lastExit = AlarmFate.Exit(13, scheduledAt + 60_000)))
        assertEquals(Fate.STILL_SCHEDULED, result.fate)
    }

    @Test
    fun notDeliveredWhenTheTimeHasPassedButTheAlarmNeverArrived() {
        // 手機的背景限制擋下了廣播：PendingIntent 還在、也沒響過
        assertEquals(Fate.STILL_SCHEDULED, AlarmFate.decide(input(nowMs = triggerAt + AlarmFate.DELIVERY_GRACE_MS)).fate)
        val result = AlarmFate.decide(input(nowMs = triggerAt + AlarmFate.DELIVERY_GRACE_MS + 1))
        assertEquals(Fate.NOT_DELIVERED, result.fate)
        assertNull(result.stoppedAtMs)
        // 之後又重開機或強制停止，也不會被說成「還排著」
        assertEquals(
            Fate.NOT_DELIVERED,
            AlarmFate.decide(input(nowMs = triggerAt + 3_600_000, lastExit = AlarmFate.Exit(10, triggerAt + 10_000))).fate,
        )
    }

    @Test
    fun firedIsNotNotDeliveredEvenWhenLate() {
        assertEquals(Fate.FIRED, AlarmFate.decide(input(nowMs = triggerAt + 3_600_000, fired = true)).fate)
    }

    @Test
    fun lostAlarmAfterTheTimeKeepsTheMoreSpecificCause() {
        // 鬧鐘不見了（被取消）就不是「沒送到」：重開機、強制停止的原因比較明確
        assertEquals(Fate.LOST_REBOOT, AlarmFate.decide(input(nowMs = triggerAt + 3_600_000, pendingAlive = false, bootCountNow = 8)).fate)
        assertEquals(Fate.LOST_FORCE_STOP, AlarmFate.decide(input(nowMs = triggerAt + 3_600_000, pendingAlive = false)).fate)
    }

    @Test
    fun rebootUsesTheShutdownBroadcastTime() {
        val result = AlarmFate.decide(
            input(pendingAlive = false, bootCountNow = 8, shutdown = AlarmFate.Shutdown(scheduledAt + 90_000, 7)),
        )
        assertEquals(Fate.LOST_REBOOT, result.fate)
        assertEquals(scheduledAt + 90_000, result.stoppedAtMs)
        assertEquals(StopTimeSource.SHUTDOWN_BROADCAST, result.stoppedAtSource)
    }

    @Test
    fun rebootIgnoresAShutdownFromAnEarlierBootOrBeforeScheduling() {
        // 上上次關機留下的紀錄（開機次數不同）、排鬧鐘之前的關機，都不能拿來用
        val olderBoot = AlarmFate.decide(
            input(pendingAlive = false, bootCountNow = 8, shutdown = AlarmFate.Shutdown(scheduledAt + 90_000, 6)),
        )
        assertEquals(StopTimeSource.LAST_SEEN, olderBoot.stoppedAtSource)
        assertEquals(scheduledAt + 30_000, olderBoot.stoppedAtMs)

        val beforeScheduling = AlarmFate.decide(
            input(pendingAlive = false, bootCountNow = 8, shutdown = AlarmFate.Shutdown(scheduledAt - 1, 7)),
        )
        assertEquals(StopTimeSource.LAST_SEEN, beforeScheduling.stoppedAtSource)
    }

    @Test
    fun rebootWithoutAnyTimeFallsBackToTheSchedulingTime() {
        val result = AlarmFate.decide(input(pendingAlive = false, bootCountNow = 8, lastSeenMs = null))
        assertEquals(Fate.LOST_REBOOT, result.fate)
        assertEquals(scheduledAt, result.stoppedAtMs)
        assertEquals(StopTimeSource.SCHEDULED_AT, result.stoppedAtSource)
    }

    @Test
    fun rebootIsNotDecidedByTheExitReason() {
        // 重開機時系統也可能記一筆結束紀錄；開機次數變了就是重開機
        val result = AlarmFate.decide(
            input(pendingAlive = false, bootCountNow = 8, lastExit = AlarmFate.Exit(10, scheduledAt + 5_000)),
        )
        assertEquals(Fate.LOST_REBOOT, result.fate)
    }

    @Test
    fun bootTimeIsUsedWhenTheBootCountIsMissing() {
        val rebooted = AlarmFate.decide(
            input(pendingAlive = false, bootCountAtSchedule = null, bootCountNow = null, bootWallNowMs = bootWall + 3_600_000),
        )
        assertEquals(Fate.LOST_REBOOT, rebooted.fate)

        // 幾秒的誤差（時鐘校正）不算重開機
        val sameBoot = AlarmFate.decide(
            input(pendingAlive = false, bootCountAtSchedule = null, bootCountNow = null, bootWallNowMs = bootWall + 2_000),
        )
        assertEquals(Fate.LOST_FORCE_STOP, sameBoot.fate)
    }

    @Test
    fun forceStopUsesTheExitInfoTime() {
        val result = AlarmFate.decide(input(pendingAlive = false, lastExit = AlarmFate.Exit(10, scheduledAt + 45_000)))
        assertEquals(Fate.LOST_FORCE_STOP, result.fate)
        assertEquals(scheduledAt + 45_000, result.stoppedAtMs)
        assertEquals(StopTimeSource.EXIT_INFO, result.stoppedAtSource)
        assertTrue(result.confirmedByExitReason)
        assertTrue(result.usedExit)
    }

    @Test
    fun forceStopWithAnotherExitReasonIsStillAForceStopButNotConfirmed() {
        // 鬧鐘不見了只有強制停止會造成；廠商的清理功能可能記成別的原因
        val result = AlarmFate.decide(input(pendingAlive = false, lastExit = AlarmFate.Exit(13, scheduledAt + 45_000)))
        assertEquals(Fate.LOST_FORCE_STOP, result.fate)
        assertFalse(result.confirmedByExitReason)
    }

    @Test
    fun removeTaskIsNotTakenAsAForceStopConfirmation() {
        // Android 16 把「從最近使用清單滑掉」也記成 REASON_USER_REQUESTED
        val swiped = AlarmFate.Exit(10, scheduledAt + 45_000, "[REMOVE TASK] remove task")
        assertTrue(AlarmFate.isRemoveTask(swiped))
        assertEquals(Fate.STILL_SCHEDULED, AlarmFate.decide(input(lastExit = swiped)).fate)
        val lost = AlarmFate.decide(input(pendingAlive = false, lastExit = swiped))
        assertEquals(Fate.LOST_FORCE_STOP, lost.fate)
        assertFalse(lost.confirmedByExitReason)
        // 滑掉不會取消鬧鐘，不是這次的原因：停止時間改用最後一次確定還在跑的時間，也不拿它說明原因
        assertEquals(StopTimeSource.LAST_SEEN, lost.stoppedAtSource)
        assertEquals(scheduledAt + 30_000, lost.stoppedAtMs)
        assertFalse(lost.usedExit)
        val killed = AlarmFate.Exit(10, scheduledAt + 45_000, "[KILL BACKGROUND] kill background")
        assertTrue(AlarmFate.isKillBackground(killed))
        val afterKill = AlarmFate.decide(input(pendingAlive = false, lastExit = killed))
        assertFalse(afterKill.confirmedByExitReason)
        assertEquals(StopTimeSource.LAST_SEEN, afterKill.stoppedAtSource)
        // 實際在模擬器上看到的強制停止說明
        assertTrue(
            AlarmFate.decide(
                input(
                    pendingAlive = false,
                    lastExit = AlarmFate.Exit(10, scheduledAt + 45_000, "[FORCE STOP] stop com.lifesync.app.test due to from pid 10005"),
                ),
            ).confirmedByExitReason,
        )
    }

    @Test
    fun forceStopIgnoresExitsFromBeforeScheduling() {
        val result = AlarmFate.decide(input(pendingAlive = false, lastExit = AlarmFate.Exit(10, scheduledAt - 1)))
        assertEquals(StopTimeSource.LAST_SEEN, result.stoppedAtSource)
        assertEquals(scheduledAt + 30_000, result.stoppedAtMs)
        assertFalse(result.confirmedByExitReason)
    }

    @Test
    fun lastSeenFromBeforeSchedulingIsNotUsed() {
        val result = AlarmFate.decide(input(pendingAlive = false, lastSeenMs = scheduledAt - 10))
        assertEquals(StopTimeSource.SCHEDULED_AT, result.stoppedAtSource)
        assertEquals(scheduledAt, result.stoppedAtMs)
    }
}
