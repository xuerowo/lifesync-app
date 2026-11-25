package com.lifesync.app.alarm

import com.lifesync.app.alarm.OngoingSpec.Chronometer
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class OngoingSpecTest {
    @Test
    fun `存起來再讀回來一樣`() {
        val specs = listOf(
            OngoingSpec("專注中（第 2 輪）", "預計 14:25 響鈴", Chronometer.DOWN, 1_700_000_000_000L),
            OngoingSpec("心流中", "從 13:00 開始", Chronometer.UP, 1_699_999_000_000L),
            OngoingSpec("已暫停", "剩 12:34"),
        )
        for (spec in specs) assertEquals(spec, OngoingSpec.fromJson(JSONObject(spec.toJson().toString())))
    }

    @Test
    fun `只有計時方式沒有時間時，當成不顯示時間`() {
        val json = JSONObject().put("title", "專注中").put("text", "x").put("chronometer", "down")
        assertEquals(OngoingSpec("專注中", "x"), OngoingSpec.fromJson(json))
        assertEquals(OngoingSpec("專注中", "x"), OngoingSpec.fromJson(JSONObject().put("title", "專注中").put("text", "x").put("baseMs", 5)))
    }

    @Test
    fun `看不懂的計時方式當成不顯示時間`() {
        val json = JSONObject().put("title", "a").put("text", "b").put("chronometer", "sideways").put("baseMs", 5)
        assertEquals(OngoingSpec("a", "b"), OngoingSpec.fromJson(json))
    }

    @Test
    fun `沒有標題或內文時讀不出來`() {
        assertNull(OngoingSpec.fromJson(null))
        assertNull(OngoingSpec.fromJson(JSONObject().put("text", "b")))
        assertNull(OngoingSpec.fromJson(JSONObject().put("title", 3).put("text", "b")))
    }
}
