package com.lifesync.app.alarm

import com.lifesync.app.alarm.AlarmRequest.Parsed
import com.lifesync.app.alarm.OngoingSpec.Chronometer
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class AlarmRequestTest {
    private val now = 1_700_000_000_000L
    private val future = now + 25 * 60_000L

    private fun parse(json: JSONObject, exactAllowed: Boolean = true) = AlarmRequest.parseSchedule(json, now, exactAllowed)

    private fun ok(json: JSONObject, exactAllowed: Boolean = true): AlarmRequest.Schedule {
        val parsed = parse(json, exactAllowed)
        assertTrue("expected Ok but got $parsed", parsed is Parsed.Ok)
        return (parsed as Parsed.Ok).value
    }

    private fun errorCode(json: JSONObject, exactAllowed: Boolean = true): String {
        val parsed = parse(json, exactAllowed)
        assertTrue("expected Error but got $parsed", parsed is Parsed.Error)
        return (parsed as Parsed.Error).code
    }

    @Test
    fun `響鈴的鬧鐘要是未來的時間`() {
        assertEquals(AlarmRequest.INVALID_ARGUMENT, errorCode(JSONObject().put("triggerAtMs", now)))
        assertEquals(AlarmRequest.INVALID_ARGUMENT, errorCode(JSONObject().put("triggerAtMs", now - 1)))
        assertEquals(AlarmRequest.INVALID_ARGUMENT, errorCode(JSONObject().put("triggerAtMs", now - 1).put("mode", "ring")))
        assertEquals(now + 1, ok(JSONObject().put("triggerAtMs", now + 1)).triggerAtMs)
    }

    @Test
    fun `沒有時間或不是數字都不行`() {
        assertEquals(AlarmRequest.INVALID_ARGUMENT, errorCode(JSONObject()))
        assertEquals(AlarmRequest.INVALID_ARGUMENT, errorCode(JSONObject().put("triggerAtMs", "soon")))
        assertEquals(AlarmRequest.INVALID_ARGUMENT, errorCode(JSONObject().put("triggerAtMs", JSONObject.NULL)))
        assertEquals(AlarmRequest.INVALID_ARGUMENT, errorCode(JSONObject().put("triggerAtMs", Double.NaN.toString())))
    }

    @Test
    fun `保護鬧鐘給了過去的時間改排300分鐘後`() {
        val past = ok(JSONObject().put("triggerAtMs", now - 5_000).put("mode", "guard"))
        assertEquals(AlarmScheduler.Mode.GUARD, past.mode)
        assertEquals(RingPolicy.nextGuardTrigger(now), past.triggerAtMs)
        assertEquals(now + 300 * 60_000L, past.triggerAtMs)
        val atNow = ok(JSONObject().put("triggerAtMs", now).put("mode", "guard"))
        assertEquals(now + 300 * 60_000L, atNow.triggerAtMs)
        // 未來的時間照用
        assertEquals(future, ok(JSONObject().put("triggerAtMs", future).put("mode", "guard")).triggerAtMs)
    }

    @Test
    fun `保護鬧鐘一律不準時，也不受準時權限影響`() {
        val guard = ok(JSONObject().put("triggerAtMs", future).put("mode", "guard").put("allowInexact", false), exactAllowed = false)
        assertFalse(guard.exact)
        assertFalse(ok(JSONObject().put("triggerAtMs", future).put("mode", "guard")).exact)
    }

    @Test
    fun `不准用準時鬧鐘時`() {
        // 預設 allowInexact = true：改用不準時的
        val fallback = ok(JSONObject().put("triggerAtMs", future), exactAllowed = false)
        assertFalse(fallback.exact)
        assertTrue(fallback.allowInexact)
        // 明確不准改用 → EXACT_ALARM_NOT_ALLOWED
        assertEquals(
            AlarmRequest.EXACT_ALARM_NOT_ALLOWED,
            errorCode(JSONObject().put("triggerAtMs", future).put("allowInexact", false), exactAllowed = false),
        )
        // 有準時權限時 allowInexact = false 沒關係
        assertTrue(ok(JSONObject().put("triggerAtMs", future).put("allowInexact", false)).exact)
        // allowInexact 要是 true／false
        assertEquals(AlarmRequest.INVALID_ARGUMENT, errorCode(JSONObject().put("triggerAtMs", future).put("allowInexact", "no")))
    }

    @Test
    fun `看不懂的方式`() {
        assertEquals(AlarmRequest.INVALID_ARGUMENT, errorCode(JSONObject().put("triggerAtMs", future).put("mode", "loud")))
        assertEquals(AlarmRequest.INVALID_ARGUMENT, errorCode(JSONObject().put("triggerAtMs", future).put("mode", 1)))
        assertEquals(AlarmScheduler.Mode.RING, ok(JSONObject().put("triggerAtMs", future).put("mode", JSONObject.NULL)).mode)
        assertEquals(AlarmScheduler.Mode.RING, ok(JSONObject().put("triggerAtMs", future).put("mode", "ring")).mode)
    }

    @Test
    fun `舊的寫法照樣能用`() {
        // 鬧鐘小測試的寫法
        val legacy = ok(
            JSONObject().put("triggerAtMs", future).put("runId", "test-1").put("kind", "screenOff")
                .put("alarmTitle", "鬧鐘小測試：時間到了").put("alarmText", "按停止")
                .put("countdownTitle", "鬧鐘小測試倒數中").put("countdownText", "預計 14:25 響"),
        )
        assertEquals("test-1", legacy.runId)
        assertEquals("screenOff", legacy.kind)
        assertEquals("鬧鐘小測試：時間到了", legacy.alarmTitle)
        assertEquals(OngoingSpec("鬧鐘小測試倒數中", "預計 14:25 響", Chronometer.DOWN, future), legacy.ongoing)
        assertTrue(legacy.exact)
        assertTrue(legacy.allowInexact)
        // 沒給標題、內文時用預設的字
        assertEquals(
            OngoingSpec(AlarmRequest.LEGACY_COUNTDOWN_TITLE, AlarmRequest.LEGACY_COUNTDOWN_TEXT, Chronometer.DOWN, future),
            ok(JSONObject().put("triggerAtMs", future)).ongoing,
        )
        // showCountdown = false：不顯示
        assertNull(ok(JSONObject().put("triggerAtMs", future).put("showCountdown", false)).ongoing)
        // 保護鬧鐘沒給 ongoing 時不顯示（舊寫法的倒數對它沒意義）
        assertNull(ok(JSONObject().put("triggerAtMs", future).put("mode", "guard")).ongoing)
    }

    @Test
    fun `有給ongoing時不看舊欄位`() {
        val spec = JSONObject().put("title", "專注中（第 2 輪）").put("text", "預計 14:25 響鈴").put("chronometer", "down").put("baseMs", future)
        val parsed = ok(JSONObject().put("triggerAtMs", future).put("ongoing", spec).put("countdownTitle", "舊的").put("showCountdown", false))
        assertEquals(OngoingSpec("專注中（第 2 輪）", "預計 14:25 響鈴", Chronometer.DOWN, future), parsed.ongoing)
        // null = 不顯示
        assertNull(ok(JSONObject().put("triggerAtMs", future).put("ongoing", JSONObject.NULL)).ongoing)
        // 心流往上數
        val flow = JSONObject().put("title", "心流中").put("text", "心流不倒數，不會響鈴").put("chronometer", "up").put("baseMs", now - 60_000)
        val guard = ok(JSONObject().put("triggerAtMs", future).put("mode", "guard").put("ongoing", flow).put("stateKey", "a|b|flowGuard"))
        assertEquals(OngoingSpec("心流中", "心流不倒數，不會響鈴", Chronometer.UP, now - 60_000), guard.ongoing)
        assertEquals("a|b|flowGuard", guard.stateKey)
    }

    @Test
    fun `ongoing不合格`() {
        fun bad(spec: Any) = errorCode(JSONObject().put("triggerAtMs", future).put("ongoing", spec))
        assertEquals(AlarmRequest.INVALID_ARGUMENT, bad("專注中"))
        assertEquals(AlarmRequest.INVALID_ARGUMENT, bad(JSONObject().put("text", "x")))
        assertEquals(AlarmRequest.INVALID_ARGUMENT, bad(JSONObject().put("title", "  ").put("text", "x")))
        assertEquals(AlarmRequest.INVALID_ARGUMENT, bad(JSONObject().put("title", "a")))
        assertEquals(AlarmRequest.INVALID_ARGUMENT, bad(JSONObject().put("title", "a").put("text", "b").put("chronometer", "sideways").put("baseMs", 5)))
        assertEquals(AlarmRequest.INVALID_ARGUMENT, bad(JSONObject().put("title", "a").put("text", "b").put("chronometer", "down")))
        assertEquals(AlarmRequest.INVALID_ARGUMENT, bad(JSONObject().put("title", "a").put("text", "b").put("chronometer", "up").put("baseMs", "x")))
        // 沒有計時方式時 baseMs 沒影響
        assertEquals(
            Parsed.Ok(OngoingSpec("已暫停", "剩 12:34")),
            AlarmRequest.parseOngoing(JSONObject().put("title", "已暫停").put("text", "剩 12:34").put("baseMs", 5)),
        )
        // 空字串的內文可以
        assertEquals(Parsed.Ok(OngoingSpec("a", "")), AlarmRequest.parseOngoing(JSONObject().put("title", "a").put("text", "")))
        assertEquals(Parsed.Ok(null), AlarmRequest.parseOngoing(null))
        assertEquals(Parsed.Ok(null), AlarmRequest.parseOngoing(JSONObject.NULL))
    }

    @Test
    fun `文字欄位要是字串，空字串當成沒給`() {
        assertEquals(AlarmRequest.INVALID_ARGUMENT, errorCode(JSONObject().put("triggerAtMs", future).put("stateKey", 5)))
        assertEquals(AlarmRequest.INVALID_ARGUMENT, errorCode(JSONObject().put("triggerAtMs", future).put("runId", true)))
        assertNull(ok(JSONObject().put("triggerAtMs", future).put("runId", "")).runId)
    }

    @Test
    fun `ringNow的參數`() {
        assertEquals(
            Parsed.Ok(AlarmRequest.RingNow("pomodoro-1", "專注時間到了", "按開始休息")),
            AlarmRequest.parseRingNow(JSONObject().put("runId", "pomodoro-1").put("title", "專注時間到了").put("text", "按開始休息")),
        )
        assertEquals(Parsed.Ok(AlarmRequest.RingNow(null, "t", "")), AlarmRequest.parseRingNow(JSONObject().put("title", "t").put("text", "")))
        assertTrue(AlarmRequest.parseRingNow(JSONObject().put("text", "x")) is Parsed.Error)
        assertTrue(AlarmRequest.parseRingNow(JSONObject().put("title", "t")) is Parsed.Error)
        assertTrue(AlarmRequest.parseRingNow(JSONObject().put("title", "t").put("text", "x").put("runId", 3)) is Parsed.Error)
    }

    @Test
    fun `setDebug只有測試版能用`() {
        assertTrue(AlarmRequest.debugAllowed("dev"))
        assertFalse(AlarmRequest.debugAllowed("prod"))
        assertFalse(AlarmRequest.debugAllowed(""))
    }
}
