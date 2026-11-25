package com.lifesync.app.alarm

import android.app.Activity
import android.app.KeyguardManager
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.os.Build
import android.os.Bundle
import android.view.WindowManager
import android.widget.Button
import android.widget.TextView
import androidx.core.content.ContextCompat
import com.lifesync.app.R

/**
 * 時間到、螢幕關著（或在鎖定畫面）時，全螢幕通知打開的畫面：顯示這次是什麼時間到了、大大的「停止鈴聲」，
 * 和「打開 LifeSync」（先請系統解鎖，再打開 App）。做法見第 4 階段計畫的 P4。
 * - 只是原生的小畫面：鎖定畫面上絕不顯示 App 本身的網頁畫面（裡面有個人資料）。
 * - 按返回鍵只關掉這個畫面，鈴聲照響（還可以從通知停）。
 * - 鈴聲從別的地方停了（通知上的按鈕、App、響太久自動停），這個畫面也跟著關掉。
 */
class AlarmRingingActivity : Activity() {
    private var runId: String? = null

    /** 按了「打開 LifeSync」、正在等解鎖：鈴聲停了也先不關畫面（關了系統就不解鎖） */
    private var opening = false

    private val endedReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) {
            if (!opening) finish()
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        showOverLockScreen()
        setContentView(R.layout.activity_alarm_ringing)
        ContextCompat.registerReceiver(
            this, endedReceiver, IntentFilter(RingingService.ACTION_RINGING_ENDED), ContextCompat.RECEIVER_NOT_EXPORTED,
        )
        bind(intent)
        findViewById<Button>(R.id.alarm_ringing_stop).setOnClickListener {
            RingingService.stop(this, AlarmEvents.BY_FULLSCREEN_BUTTON, runId)
            finish()
        }
        findViewById<Button>(R.id.alarm_ringing_open).setOnClickListener { openApp() }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        bind(intent)
    }

    override fun onResume() {
        super.onResume()
        // 打開前鈴聲就已經停了（例如很快就按了通知上的停止）：不用再顯示
        if (!opening && !AlarmScheduler.isRinging(this)) finish()
    }

    override fun onDestroy() {
        try {
            unregisterReceiver(endedReceiver)
        } catch (e: IllegalArgumentException) {
            // 已經取消登記
        }
        super.onDestroy()
    }

    private fun bind(intent: Intent?) {
        runId = intent?.getStringExtra(AlarmScheduler.EXTRA_RUN_ID)
        val title = intent?.getStringExtra(AlarmScheduler.EXTRA_TITLE)?.takeIf { it.isNotEmpty() }
            ?: getString(R.string.alarm_ringing_default_title)
        val text = intent?.getStringExtra(AlarmScheduler.EXTRA_TEXT)?.takeIf { it.isNotEmpty() } ?: ""
        findViewById<TextView>(R.id.alarm_ringing_title).text = title
        findViewById<TextView>(R.id.alarm_ringing_text).text = text
    }

    /** 在鎖定畫面上顯示、把螢幕點亮、響的時候螢幕不要自己關掉 */
    private fun showOverLockScreen() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O_MR1) {
            setShowWhenLocked(true)
            setTurnScreenOn(true)
        } else {
            @Suppress("DEPRECATION")
            window.addFlags(WindowManager.LayoutParams.FLAG_SHOW_WHEN_LOCKED or WindowManager.LayoutParams.FLAG_TURN_SCREEN_ON)
        }
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
    }

    /** 停掉鈴聲，請系統解鎖（要輸入密碼的話由用戶輸入），解鎖後打開 App */
    private fun openApp() {
        opening = true
        RingingService.stop(this, AlarmEvents.BY_FULLSCREEN_BUTTON, runId)
        val keyguard = getSystemService(KeyguardManager::class.java)
        if (keyguard == null || !keyguard.isKeyguardLocked) {
            startActivity(AlarmScheduler.openAppIntent(this))
            finish()
            return
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            keyguard.requestDismissKeyguard(this, object : KeyguardManager.KeyguardDismissCallback() {
                override fun onDismissSucceeded() {
                    startActivity(AlarmScheduler.openAppIntent(this@AlarmRingingActivity))
                    finish()
                }

                override fun onDismissCancelled() {
                    // 用戶沒有解鎖：鈴聲已經停了，畫面也關掉，之後自己打開 App
                    finish()
                }

                override fun onDismissError() {
                    finish()
                }
            })
        } else {
            @Suppress("DEPRECATION")
            window.addFlags(WindowManager.LayoutParams.FLAG_DISMISS_KEYGUARD)
            startActivity(AlarmScheduler.openAppIntent(this))
            finish()
        }
    }
}
