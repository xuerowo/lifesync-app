package com.lifesync.app.alarm

import com.lifesync.app.alarm.RingPolicy.FgsType
import com.lifesync.app.alarm.RingPolicy.SoundSource
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class RingPolicyTest {
    @Test
    fun `Android 14 以上有準時鬧鐘權限時先試 systemExempted，再改播放聲音`() {
        assertEquals(listOf(FgsType.SYSTEM_EXEMPTED, FgsType.MEDIA_PLAYBACK), RingPolicy.fgsTypeOrder(36, true))
        assertEquals(listOf(FgsType.SYSTEM_EXEMPTED, FgsType.MEDIA_PLAYBACK), RingPolicy.fgsTypeOrder(34, true))
    }

    @Test
    fun `Android 14 以上沒有準時鬧鐘權限時只用播放聲音`() {
        assertEquals(listOf(FgsType.MEDIA_PLAYBACK), RingPolicy.fgsTypeOrder(36, false))
        assertEquals(listOf(FgsType.MEDIA_PLAYBACK), RingPolicy.fgsTypeOrder(34, false))
    }

    @Test
    fun `Android 10 到 13 用播放聲音（還沒有 systemExempted）`() {
        assertEquals(listOf(FgsType.MEDIA_PLAYBACK), RingPolicy.fgsTypeOrder(33, true))
        assertEquals(listOf(FgsType.MEDIA_PLAYBACK), RingPolicy.fgsTypeOrder(31, true))
        assertEquals(listOf(FgsType.MEDIA_PLAYBACK), RingPolicy.fgsTypeOrder(29, false))
    }

    @Test
    fun `Android 10 以前不寫類型`() {
        assertEquals(listOf(FgsType.NONE), RingPolicy.fgsTypeOrder(28, true))
        assertEquals(listOf(FgsType.NONE), RingPolicy.fgsTypeOrder(24, false))
    }

    @Test
    fun `鈴聲依序試鬧鐘、通知音、來電鈴聲，最後是內建嗶嗶聲`() {
        assertEquals(
            listOf(SoundSource.ALARM, SoundSource.NOTIFICATION, SoundSource.RINGTONE, SoundSource.TONE),
            RingPolicy.SOUND_ORDER,
        )
    }

    @Test
    fun `最多響 60 分鐘`() {
        assertEquals(60 * 60 * 1000L, RingPolicy.SAFETY_LIMIT_MS)
        assertEquals("鈴聲響了 60 分鐘，已自動停了", RingPolicy.safetyLimitText())
    }

    @Test
    fun `自動停的剩餘時間從開始響的時間算，已經超過是 0`() {
        val since = 1_000_000L
        assertEquals(RingPolicy.SAFETY_LIMIT_MS, RingPolicy.safetyRemainingMs(since, since))
        assertEquals(RingPolicy.SAFETY_LIMIT_MS - 90_000, RingPolicy.safetyRemainingMs(since, since + 90_000))
        assertEquals(0L, RingPolicy.safetyRemainingMs(since, since + RingPolicy.SAFETY_LIMIT_MS + 5_000))
        // 手機時間被往回調：當成剛開始響
        assertEquals(RingPolicy.SAFETY_LIMIT_MS, RingPolicy.safetyRemainingMs(since, since - 10_000))
    }

    @Test
    fun `不限時間時不設自動停`() {
        assertNull(RingPolicy.safetyRemainingMs(0L, 10_000_000L, Long.MAX_VALUE))
    }

    @Test
    fun `心流保護鬧鐘每 300 分鐘一次`() {
        val now = 1_700_000_000_000L
        assertEquals(now + 300 * 60_000L, RingPolicy.nextGuardTrigger(now))
    }

    @Test
    fun `震動節奏從第一段震動開始重複`() {
        assertTrue(RingPolicy.VIBRATION_REPEAT_INDEX in RingPolicy.VIBRATION_TIMINGS.indices)
        assertTrue(RingPolicy.VIBRATION_TIMINGS.all { it >= 0 })
        // 重複的那一段要有震動（奇數格是震動）
        assertEquals(1, RingPolicy.VIBRATION_REPEAT_INDEX % 2)
    }
}
