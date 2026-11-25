package com.lifesync.app.ui

import com.lifesync.app.ui.EdgeInsets.Box
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class EdgeInsetsTest {
    // 模擬器 Medium Phone（密度 2.625）：狀態列 63 px（24 dp）、手勢列 63 px（24 dp）
    private val bars = Box(0, 63, 0, 63)
    private val keyboard = Box(0, 0, 0, 900)

    @Test
    fun noKeyboard_passesBarsThroughAndNoDecorPadding() {
        val layout = EdgeInsets.compute(bars, Box.ZERO, imeVisible = false, keyboardOverlaysWebView = false)
        assertEquals(0, layout.decorBottomPadding)
        assertEquals(bars, layout.safeArea)
        assertFalse(layout.hideImeFromWebView)
    }

    @Test
    fun dockedKeyboard_padsDecorAndDropsBottomInset() {
        val layout = EdgeInsets.compute(bars, keyboard, imeVisible = true, keyboardOverlaysWebView = false)
        assertEquals(900, layout.decorBottomPadding)
        // 手勢列被鍵盤蓋住，網頁底部不用再讓開；上方的狀態列照樣讓開
        assertEquals(Box(0, 63, 0, 0), layout.safeArea)
    }

    @Test
    fun floatingKeyboard_keepsTheUncoveredPartOfTheGestureBar() {
        // 浮動鍵盤的邊距是 0：手勢列整條都沒被蓋到
        val layout = EdgeInsets.compute(bars, Box.ZERO, imeVisible = true, keyboardOverlaysWebView = false)
        assertEquals(0, layout.decorBottomPadding)
        assertEquals(63, layout.safeArea.bottom)
        assertEquals(20, EdgeInsets.bottomInset(63, 43, keyboardVisible = true))
    }

    @Test
    fun keyboardHiddenButImeInsetsStale_ignoresThem() {
        // 鍵盤收起的動畫中邊距可能還沒歸零，只看「有沒有打開」
        val layout = EdgeInsets.compute(bars, keyboard, imeVisible = false, keyboardOverlaysWebView = false)
        assertEquals(0, layout.decorBottomPadding)
        assertEquals(63, layout.safeArea.bottom)
    }

    @Test
    fun adjustNothing_treatsKeyboardAsAbsentAndHidesItFromWebView() {
        val layout = EdgeInsets.compute(bars, keyboard, imeVisible = true, keyboardOverlaysWebView = true)
        assertEquals(0, layout.decorBottomPadding)
        assertEquals(bars, layout.safeArea)
        assertTrue(layout.hideImeFromWebView)
    }

    @Test
    fun cutoutAndLandscapeSidesPassThrough() {
        // 橫放：挖孔在左邊、三鍵導覽列在右邊
        val sides = Box(136, 63, 126, 0)
        val layout = EdgeInsets.compute(sides, keyboard, imeVisible = true, keyboardOverlaysWebView = false)
        assertEquals(Box(136, 63, 126, 0), layout.safeArea)
    }

    @Test
    fun bottomInset_neverNegative() {
        assertEquals(0, EdgeInsets.bottomInset(63, 900, keyboardVisible = true))
        assertEquals(63, EdgeInsets.bottomInset(63, 900, keyboardVisible = false))
    }

    @Test
    fun cssLength_convertsPixelsToDpWithTwoDecimals() {
        assertEquals("24px", EdgeInsets.cssLength(63, 2.625f))
        assertEquals("52.19px", EdgeInsets.cssLength(137, 2.625f))
        assertEquals("0.5px", EdgeInsets.cssLength(1, 2f))
        assertEquals("0.05px", EdgeInsets.cssLength(1, 20f))
        assertEquals("0px", EdgeInsets.cssLength(0, 3f))
        assertEquals("0px", EdgeInsets.cssLength(10, 0f))
    }

    @Test
    fun injectionScript_setsAllFourVariables() {
        val script = EdgeInsets.injectionScript(Box(0, 63, 0, 137), 2.625f)
        assertTrue(script.contains("s.setProperty(\"--safe-area-inset-top\",\"24px\");"))
        assertTrue(script.contains("s.setProperty(\"--safe-area-inset-right\",\"0px\");"))
        assertTrue(script.contains("s.setProperty(\"--safe-area-inset-bottom\",\"52.19px\");"))
        assertTrue(script.contains("s.setProperty(\"--safe-area-inset-left\",\"0px\");"))
        assertTrue(script.startsWith("try{"))
    }
}
