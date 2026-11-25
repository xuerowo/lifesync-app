package com.lifesync.app.ui

import android.app.Activity
import android.view.WindowManager
import android.webkit.WebView
import androidx.core.graphics.Insets
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import com.getcapacitor.Bridge
import com.getcapacitor.WebViewListener
import java.util.Locale
import kotlin.math.max
import kotlin.math.roundToLong

/**
 * 全螢幕（畫面延伸到狀態列、手勢列底下）時，系統列佔掉多少位置的計算（第 2 階段計畫 D9）。
 * 純函式，不碰 Android，方便在電腦上測（EdgeInsetsTest）；接上 Android 的部分在 [EdgeInsetsListener]。
 *
 * 照搬 Capacitor 8.6.2 SystemBars.java「把邊距交給網頁」那一支（passthrough）的算法，但不分 WebView 版本一律走這條路：
 * - 畫面一律畫到系統列底下，系統列的位置（含瀏海、挖孔）用 CSS 變數 --safe-area-inset-* 告訴網頁，由網頁自己讓開。
 *   WebView 140 以前的 env(safe-area-inset-*) 不可靠（https://issues.chromium.org/issues/40699457），所以自己注入。
 * - 鍵盤打開時，整個畫面的底部往上縮鍵盤的高度（原生留白，鍵盤不會蓋住輸入框）；
 *   這時手勢列被鍵盤蓋住，網頁底部不用再讓開手勢列（只剩鍵盤沒蓋到的部分，浮動鍵盤時就是整條手勢列）。
 */
object EdgeInsets {
    /** 四邊的距離（像素，或換算後的 dp） */
    data class Box(val left: Int, val top: Int, val right: Int, val bottom: Int) {
        companion object {
            val ZERO = Box(0, 0, 0, 0)
        }
    }

    /** 一次邊距變化的處理結果 */
    data class Layout(
        /** 整個畫面（decor view）底部要留白多少像素：只有鍵盤打開時才有 */
        val decorBottomPadding: Int,
        /** 網頁要讓開的系統列（含瀏海）位置，像素；同時交給 WebView 和注入成 CSS 變數 */
        val safeArea: Box,
        /** 鍵盤直接蓋在畫面上（adjustNothing）時，不把鍵盤的邊距交給 WebView（見 [compute]） */
        val hideImeFromWebView: Boolean,
    )

    /**
     * @param systemBars 系統列加瀏海的邊距（像素）
     * @param ime 鍵盤的邊距（像素）
     * @param imeVisible 鍵盤是否打開
     * @param keyboardOverlaysWebView 視窗設成 adjustNothing：鍵盤直接蓋在畫面上，當成沒有鍵盤處理。
     *   這時 WebView 139 以上會因為收到鍵盤邊距而縮小可見範圍、讓頁面可以往上推，所以不把鍵盤邊距交給它
     *   （Capacitor 的 withoutOverlayingKeyboard）。這個 App 沒有設 adjustNothing，平常不會走到。
     */
    fun compute(systemBars: Box, ime: Box, imeVisible: Boolean, keyboardOverlaysWebView: Boolean): Layout {
        val keyboardVisible = !keyboardOverlaysWebView && imeVisible
        return Layout(
            decorBottomPadding = if (keyboardVisible) ime.bottom else 0,
            safeArea = systemBars.copy(bottom = bottomInset(systemBars.bottom, ime.bottom, keyboardVisible)),
            hideImeFromWebView = keyboardOverlaysWebView,
        )
    }

    /**
     * 網頁底部要讓開多少：鍵盤打開時只剩手勢列沒被鍵盤蓋到的部分（一般鍵盤是 0，浮動鍵盤是整條手勢列）。
     * 和 Capacitor 的 getBottomInset 一樣，不看 WebView 版本（Capacitor 實測 Chromium 只在 Android 15 以上自己修正）。
     */
    fun bottomInset(systemBarsBottom: Int, imeBottom: Int, keyboardVisible: Boolean): Int =
        if (keyboardVisible) max(0, systemBarsBottom - imeBottom) else systemBarsBottom

    /**
     * 像素換成 CSS 的 px（＝Android 的 dp），四捨五入到小數兩位，例如 "24px"、"52.19px"。
     * Capacitor 直接捨去小數；這裡保留小數，和 WebView 140 以上 env() 算出來的值一致，也不會少讓開半個像素。
     */
    fun cssLength(px: Int, density: Float): String {
        if (density <= 0f) return "0px"
        val hundredths = (px / density * 100).roundToLong()
        val whole = hundredths / 100
        val frac = hundredths % 100
        return when {
            frac == 0L -> "${whole}px"
            frac % 10 == 0L -> "$whole.${frac / 10}px"
            else -> String.format(Locale.US, "%d.%02dpx", whole, frac)
        }
    }

    /** 注入 --safe-area-inset-* 的 JavaScript（和 Capacitor 注入的變數同名，網頁那邊見 src/index.css 的 :root） */
    fun injectionScript(safeArea: Box, density: Float): String {
        val values = listOf(
            "top" to safeArea.top,
            "right" to safeArea.right,
            "bottom" to safeArea.bottom,
            "left" to safeArea.left,
        ).joinToString("") { (side, px) ->
            "s.setProperty(\"--safe-area-inset-$side\",\"${cssLength(px, density)}\");"
        }
        return "try{var s=document.documentElement.style;$values}catch(e){console.error('safe area inject failed',e)}"
    }
}

/**
 * 把 [EdgeInsets] 接上 Android：MainActivity 在 super.onCreate 之後呼叫 [install]。
 * capacitor.config.ts 的 SystemBars.insetsHandling 設成 'disable'，Capacitor 自己不處理邊距，全部由這裡負責。
 */
class EdgeInsetsListener private constructor(private val activity: Activity, private val bridge: Bridge) {
    /** 最近一次算出的網頁讓開範圍（像素）；網頁重新載入後要再注入一次 */
    private var lastSafeArea: EdgeInsets.Box? = null

    companion object {
        @JvmStatic
        fun install(activity: Activity, bridge: Bridge?) {
            // 這台裝置沒有可用的 WebView 時，BridgeActivity 只顯示錯誤畫面、沒有 bridge
            if (bridge == null) return
            EdgeInsetsListener(activity, bridge).attach()
        }
    }

    private fun attach() {
        val window = activity.window
        // Android 15 以上本來就強制全螢幕；更舊的版本要自己打開，畫面才會畫到系統列底下
        // （不然系統自己讓開，再加上網頁讓開就會空兩次）。系統列也一併設成透明。
        WindowCompat.enableEdgeToEdge(window)

        val barsAndCutout = WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout()
        val imeType = WindowInsetsCompat.Type.ime()
        ViewCompat.setOnApplyWindowInsetsListener(window.decorView) { view, insets ->
            val softInputAdjust = window.attributes.softInputMode and WindowManager.LayoutParams.SOFT_INPUT_MASK_ADJUST
            val layout = EdgeInsets.compute(
                systemBars = insets.getInsets(barsAndCutout).toBox(),
                ime = insets.getInsets(imeType).toBox(),
                imeVisible = insets.isVisible(imeType),
                keyboardOverlaysWebView = softInputAdjust == WindowManager.LayoutParams.SOFT_INPUT_ADJUST_NOTHING,
            )
            view.setPadding(0, 0, 0, layout.decorBottomPadding)

            val safe = layout.safeArea
            val builder = WindowInsetsCompat.Builder(insets)
                .setInsets(barsAndCutout, Insets.of(safe.left, safe.top, safe.right, safe.bottom))
            if (layout.hideImeFromWebView) {
                builder.setInsets(imeType, Insets.NONE).setVisible(imeType, false)
            }
            inject(safe)
            builder.build()
        }

        // 網頁重新載入（或第一次載入完成）時，之前注入的變數已經不在了：再注入一次，並請系統重新送一次邊距
        bridge.addWebViewListener(object : WebViewListener() {
            override fun onPageCommitVisible(view: WebView?, url: String?) {
                super.onPageCommitVisible(view, url)
                lastSafeArea?.let { inject(it) }
                window.decorView.requestApplyInsets()
            }
        })
    }

    private fun inject(safeArea: EdgeInsets.Box) {
        lastSafeArea = safeArea
        val density = activity.resources.displayMetrics.density
        bridge.webView?.evaluateJavascript(EdgeInsets.injectionScript(safeArea, density), null)
    }

    private fun Insets.toBox() = EdgeInsets.Box(left, top, right, bottom)
}
