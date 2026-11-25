package com.lifesync.app.alarm

import android.app.ForegroundServiceStartNotAllowedException
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.media.AudioAttributes
import android.media.AudioFocusRequest
import android.media.AudioManager
import android.media.MediaPlayer
import android.media.RingtoneManager
import android.media.ToneGenerator
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import android.os.VibrationAttributes
import android.os.VibrationEffect
import android.os.Vibrator
import android.os.VibratorManager
import android.util.Log
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import org.json.JSONObject

/**
 * 時間到的響鈴服務（前景服務：App 在背景、螢幕關著也能一直響）。做法見第 4 階段計畫的 P1、P2、P18 和 §3.4：
 * - 一開始就把自己變成前景服務（類型依 [RingPolicy.fgsTypeOrder] 依序試），通知在「專注計時時間到」頻道，
 *   螢幕關著時打開全螢幕的「停止鈴聲」畫面（[AlarmRingingActivity]）。
 * - 用鬧鐘音量播系統的鬧鐘鈴聲（一直重複；放不出來就照 [RingPolicy.SOUND_ORDER] 換下一個）、一直震動，
 *   不改音量、不內建鈴聲檔。
 * - 停的方式：通知上的「停止鈴聲」、滑掉通知、全螢幕畫面的按鈕、點通知打開 App、App 呼叫 stopRinging／cancel／排新的，
 *   或響滿 [RingPolicy.SAFETY_LIMIT_MS] 自動停。一律走 [stop]，紀錄只記第一次（[AlarmEvents.ringingStopped]）。
 * - 服務起不來（手機不讓 App 從背景開前景服務）時，改用舊的一直重複的鈴聲通知（[AlarmScheduler.showRinging]）。
 *
 * 正在響的狀態記在 [AlarmStore.ringing]（程序被系統關掉後留著，外掛打開時判斷）和這個程序裡的 [ringingToken]。
 */
class RingingService : Service() {
    companion object {
        private const val TAG = "LifeSyncAlarm"
        const val ACTION_START = "com.lifesync.app.alarm.RING_START"

        /** 這個程序裡正在響的那一次（runId；沒給 runId 時是空字串）；沒在響是 null */
        @Volatile
        private var ringingToken: String? = null

        /** 活著的服務（只在主執行緒讀寫） */
        private var instance: RingingService? = null

        private val mainHandler = Handler(Looper.getMainLooper())

        /** start、stop、recordIfDied 互相排隊（外掛的執行緒、廣播接收器、主執行緒都會呼叫），不會看到對方改到一半的狀態 */
        private val lock = Any()

        /** 響鈴服務在這個程序裡響著（還沒真的開始放聲音、正在啟動時也算） */
        val isRingingInProcess: Boolean get() = ringingToken != null

        /** 鈴聲結束時送給 [AlarmRingingActivity] 的廣播（只送給自己這個 App） */
        const val ACTION_RINGING_ENDED = "com.lifesync.app.alarm.RINGING_ENDED"

        /**
         * 開始響。先試響鈴服務；系統不讓 App 從背景開前景服務時，改用備用的鈴聲通知。
         * @return 實際用的方式：service 或 notification（也記在 [AlarmStore.ringing]）
         */
        fun start(context: Context, runId: String?, title: String, text: String): String = synchronized(lock) {
            val app = context.applicationContext
            val token = runId ?: ""
            val store = AlarmStore.get(app)
            // 上一個程序響到一半被關掉留下的狀態：先記成 process_died，不要被這次蓋掉
            recordIfDied(app)
            val previous = ringingToken
            // 換成另一次的鈴聲（例如還在響時又要求響一次）：前一次記成被 App 停掉
            if (previous != null && previous != token) AlarmEvents.ringingStopped(app, previous, AlarmEvents.BY_APP)
            val since = if (previous == token) store.ringing?.optLong("sinceMs")?.takeIf { it > 0 } else null
            val sinceMs = since ?: System.currentTimeMillis()
            ringingToken = token
            store.ringing = JSONObject().put("runId", token).put("sinceMs", sinceMs).put("mode", "service")
            val intent = Intent(app, RingingService::class.java)
                .setAction(ACTION_START)
                .putExtra(AlarmScheduler.EXTRA_RUN_ID, token)
                .putExtra(AlarmScheduler.EXTRA_TITLE, title)
                .putExtra(AlarmScheduler.EXTRA_TEXT, text)
            try {
                ContextCompat.startForegroundService(app, intent)
                "service"
            } catch (e: Exception) {
                // Android 12 起從背景開前景服務被擋是 ForegroundServiceStartNotAllowedException（IllegalStateException 的一種）
                val blocked = Build.VERSION.SDK_INT >= Build.VERSION_CODES.S && e is ForegroundServiceStartNotAllowedException
                Log.w(TAG, "ringing service could not start (${if (blocked) "not allowed" else e.javaClass.simpleName}); using the backup notification")
                // 先把狀態改成備用通知、再清掉程序裡的旗標（中間不會出現「記著響鈴服務、程序裡卻沒在響」）
                startFallback(app, token, title, text, sinceMs, if (blocked) "start_not_allowed" else e.javaClass.simpleName)
                ringingToken = null
                "notification"
            }
        }

        /** 改用備用的鈴聲通知（舊頻道，鈴聲一直重複） */
        private fun startFallback(context: Context, token: String, title: String, text: String, sinceMs: Long, why: String) {
            AlarmScheduler.showRinging(context, token, title, text)
            AlarmStore.get(context).ringing = JSONObject()
                .put("runId", token).put("sinceMs", sinceMs).put("mode", "notification").put("fallbackReason", why)
        }

        /**
         * 停掉鈴聲（響鈴服務或備用通知都停）；回傳原本是不是在響。在響時記下怎麼停的（[by]，只記第一次）。
         * 哪個執行緒都可以呼叫：服務的收尾交給主執行緒。
         * @param runId 通知、全螢幕畫面帶來的那一次；沒給就用正在響的那一次
         */
        fun stop(context: Context, by: String, runId: String? = null): Boolean = synchronized(lock) {
            val app = context.applicationContext
            val store = AlarmStore.get(app)
            // 上一個程序響到一半被關掉：記成 process_died（不是這次的停止方式）
            recordIfDied(app)
            val state = store.ringing
            val token = ringingToken
            ringingToken = null
            var was = token != null
            if (AlarmScheduler.isFallbackRingingShowing(app)) {
                AlarmScheduler.cancelRinging(app)
                was = true
            }
            // 備用通知被滑掉時，通知已經不在了，但其實是在響的
            if (state?.optString("mode") == "notification") was = true
            store.ringing = null
            if (token != null) {
                runOnMain { instance?.finishRinging(token) }
            }
            val id = runId?.takeIf { it.isNotEmpty() } ?: token?.takeIf { it.isNotEmpty() } ?: state?.optString("runId")
            if (was && !id.isNullOrEmpty()) AlarmEvents.ringingStopped(app, id, by)
            if (was) app.sendBroadcast(Intent(ACTION_RINGING_ENDED).setPackage(app.packageName))
            was
        }

        /**
         * 記著響鈴服務在響、這個程序裡卻沒在響（[RingPolicy.diedWhileRinging]）：上一個程序在響的途中被系統關掉了。
         * 在那一筆記 ringStoppedBy = process_died（時間用系統記的結束時間，沒有就用現在），清掉狀態。
         * 外掛打開時（launchCheck）最先呼叫；start、stop 也會先呼叫，不讓它們悄悄蓋掉。
         * @return 有沒有發現（發現的是哪一筆 runId；沒有是 null）
         */
        fun recordIfDied(context: Context, exitTimestampMs: Long? = null): String? = synchronized(lock) {
            val app = context.applicationContext
            val store = AlarmStore.get(app)
            val state = store.ringing ?: return@synchronized null
            if (!RingPolicy.diedWhileRinging(state.optString("mode"), isRingingInProcess)) return@synchronized null
            store.ringing = null
            val runId = state.optString("runId")
            val since = state.optLong("sinceMs")
            val at = exitTimestampMs?.takeIf { it >= since && it <= System.currentTimeMillis() } ?: System.currentTimeMillis()
            Log.i(TAG, "the app was closed while ringing; recording process_died")
            if (runId.isNotEmpty()) AlarmEvents.ringingStopped(app, runId, AlarmEvents.BY_PROCESS_DIED, at)
            runId
        }

        private fun runOnMain(block: () -> Unit) {
            if (Looper.myLooper() == Looper.getMainLooper()) block() else mainHandler.post(block)
        }

        /** [RingPolicy.FgsType] → Android 的常數 */
        private fun androidType(type: RingPolicy.FgsType): Int = when (type) {
            RingPolicy.FgsType.SYSTEM_EXEMPTED -> ServiceInfo.FOREGROUND_SERVICE_TYPE_SYSTEM_EXEMPTED
            RingPolicy.FgsType.MEDIA_PLAYBACK -> ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK
            RingPolicy.FgsType.NONE -> 0
        }

        private val ALARM_AUDIO: AudioAttributes = AudioAttributes.Builder()
            .setUsage(AudioAttributes.USAGE_ALARM)
            .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
            .build()
    }

    private var currentToken: String? = null
    private var lastStartId = 0
    private var player: MediaPlayer? = null
    private var tone: ToneGenerator? = null
    private var vibrator: Vibrator? = null
    private var wakeLock: PowerManager.WakeLock? = null
    private var focusRequest: AudioFocusRequest? = null
    private val toneLoop = object : Runnable {
        override fun run() {
            tone?.startTone(ToneGenerator.TONE_PROP_BEEP2, 1_000)
            mainHandler.postDelayed(this, RingPolicy.TONE_INTERVAL_MS)
        }
    }
    private val safetyStop = Runnable { onSafetyLimit() }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        instance = this
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        lastStartId = startId
        if (intent?.action != ACTION_START) {
            // 系統重新建立服務（不會發生：START_NOT_STICKY）或看不懂的指令：什麼都不響
            stopIfIdle()
            return START_NOT_STICKY
        }
        val token = intent.getStringExtra(AlarmScheduler.EXTRA_RUN_ID) ?: ""
        val title = intent.getStringExtra(AlarmScheduler.EXTRA_TITLE) ?: "時間到了"
        val text = intent.getStringExtra(AlarmScheduler.EXTRA_TEXT) ?: "按「停止鈴聲」或點這裡打開 LifeSync"
        val notification = AlarmScheduler.buildServiceRingingNotification(this, token, title, text)

        // 用 startForegroundService 叫起來的服務，一定要先變成前景服務（否則系統會讓 App 當掉）
        val type = goForeground(notification)
        if (type == null) {
            // 每種類型都被拒絕：改用備用的鈴聲通知
            synchronized(lock) {
                if (ringingToken == token) {
                    val since = AlarmStore.get(this).ringing?.optLong("sinceMs") ?: System.currentTimeMillis()
                    startFallback(this, token, title, text, since, "start_foreground_failed")
                    ringingToken = null
                }
            }
            stopIfIdle()
            return START_NOT_STICKY
        }
        if (ringingToken != token) {
            // 服務還在啟動時，鈴聲已經被停掉了（或換成別次）
            if (ringingToken == null) {
                ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
                stopIfIdle()
            }
            return START_NOT_STICKY
        }
        AlarmStore.get(this).updateRinging { state ->
            if (state.optString("runId") != token) return@updateRinging false
            state.put("fgsType", type.name)
            true
        }
        currentToken = token
        startSound()
        startVibration()
        holdWakeLock()
        scheduleSafetyStop()
        return START_NOT_STICKY
    }

    override fun onDestroy() {
        releaseAll()
        if (instance === this) instance = null
        super.onDestroy()
    }

    /** 依序試前景服務的類型；全部被拒絕時回傳 null */
    private fun goForeground(notification: android.app.Notification): RingPolicy.FgsType? {
        val canExact = AlarmScheduler.canScheduleExactAlarms(this)
        for (type in RingPolicy.fgsTypeOrder(Build.VERSION.SDK_INT, canExact)) {
            try {
                ServiceCompat.startForeground(this, AlarmScheduler.RING_SERVICE_NOTIFICATION_ID, notification, androidType(type))
                Log.i(TAG, "ringing service is in the foreground as $type")
                return type
            } catch (e: Exception) {
                // 類型不被允許（ForegroundServiceTypeNotAllowedException）、少了權限（SecurityException）、被背景限制擋下…
                Log.w(TAG, "startForeground as $type failed: ${e.javaClass.simpleName}: ${e.message}")
            }
        }
        return null
    }

    /** 被 [stop] 叫來收尾（主執行緒）；已經換成另一次的鈴聲就不收 */
    private fun finishRinging(token: String) {
        if (currentToken != null && currentToken != token) return
        currentToken = null
        releaseAll()
        ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
        stopIfIdle()
    }

    /** 只在沒有更新的啟動要求排著時才結束服務（stopSelfResult 會比對最後一次的 startId） */
    private fun stopIfIdle() {
        if (ringingToken == null) stopSelfResult(lastStartId)
    }

    private fun onSafetyLimit() {
        val token = currentToken ?: return
        Log.i(TAG, "ringing reached the safety limit; stopping")
        stop(this, AlarmEvents.BY_SAFETY_LIMIT, token)
        val title = RingPolicy.safetyLimitText()
        AlarmScheduler.showRingNotice(this, title, "打開 LifeSync 看看現在的進度")
    }

    // ---- 聲音 ----

    private fun startSound() {
        if (player != null || tone != null) return
        requestFocus()
        for (source in RingPolicy.SOUND_ORDER) {
            if (source == RingPolicy.SoundSource.TONE) {
                startTone()
                return
            }
            val uri = soundUri(source) ?: continue
            if (startPlayer(uri)) {
                Log.i(TAG, "ringing with $source")
                return
            }
        }
    }

    private fun soundUri(source: RingPolicy.SoundSource): Uri? = when (source) {
        RingPolicy.SoundSource.ALARM -> RingtoneManager.getDefaultUri(RingtoneManager.TYPE_ALARM)
        RingPolicy.SoundSource.NOTIFICATION -> RingtoneManager.getDefaultUri(RingtoneManager.TYPE_NOTIFICATION)
        RingPolicy.SoundSource.RINGTONE -> RingtoneManager.getDefaultUri(RingtoneManager.TYPE_RINGTONE)
        RingPolicy.SoundSource.TONE -> null
    }

    private fun startPlayer(uri: Uri): Boolean {
        val mp = MediaPlayer()
        return try {
            mp.setAudioAttributes(ALARM_AUDIO)
            mp.setDataSource(this, uri)
            mp.isLooping = true
            mp.prepare()
            mp.start()
            player = mp
            true
        } catch (e: Exception) {
            // 用戶把鈴聲設成「無」、檔案不見了…：換下一個
            Log.w(TAG, "cannot play $uri: ${e.javaClass.simpleName}")
            mp.release()
            false
        }
    }

    private fun startTone() {
        try {
            tone = ToneGenerator(AudioManager.STREAM_ALARM, ToneGenerator.MAX_VOLUME)
            mainHandler.post(toneLoop)
            Log.i(TAG, "ringing with the built-in tone")
        } catch (e: Exception) {
            Log.w(TAG, "cannot start the built-in tone: ${e.javaClass.simpleName}")
        }
    }

    private fun requestFocus() {
        val audio = getSystemService(AudioManager::class.java) ?: return
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                val request = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT).setAudioAttributes(ALARM_AUDIO).build()
                focusRequest = request
                audio.requestAudioFocus(request)
            } else {
                @Suppress("DEPRECATION")
                audio.requestAudioFocus(null, AudioManager.STREAM_ALARM, AudioManager.AUDIOFOCUS_GAIN_TRANSIENT)
            }
        } catch (e: Exception) {
            // 拿不到也照樣響
        }
    }

    private fun abandonFocus() {
        val audio = getSystemService(AudioManager::class.java) ?: return
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                focusRequest?.let { audio.abandonAudioFocusRequest(it) }
            } else {
                @Suppress("DEPRECATION")
                audio.abandonAudioFocus(null)
            }
        } catch (e: Exception) {
            // 不影響
        }
        focusRequest = null
    }

    // ---- 震動 ----

    private fun startVibration() {
        if (vibrator != null) return
        val v = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            getSystemService(VibratorManager::class.java)?.defaultVibrator
        } else {
            @Suppress("DEPRECATION")
            getSystemService(Vibrator::class.java)
        } ?: return
        if (!v.hasVibrator()) return
        try {
            when {
                Build.VERSION.SDK_INT >= 33 -> v.vibrate(
                    VibrationEffect.createWaveform(RingPolicy.VIBRATION_TIMINGS, RingPolicy.VIBRATION_REPEAT_INDEX),
                    VibrationAttributes.createForUsage(VibrationAttributes.USAGE_ALARM),
                )
                Build.VERSION.SDK_INT >= Build.VERSION_CODES.O -> @Suppress("DEPRECATION") v.vibrate(
                    VibrationEffect.createWaveform(RingPolicy.VIBRATION_TIMINGS, RingPolicy.VIBRATION_REPEAT_INDEX),
                    ALARM_AUDIO,
                )
                else -> @Suppress("DEPRECATION") v.vibrate(RingPolicy.VIBRATION_TIMINGS, RingPolicy.VIBRATION_REPEAT_INDEX, ALARM_AUDIO)
            }
            vibrator = v
        } catch (e: Exception) {
            Log.w(TAG, "cannot vibrate: ${e.javaClass.simpleName}")
        }
    }

    // ---- 不讓手機睡著、自動停 ----

    private fun holdWakeLock() {
        if (wakeLock != null) return
        val lock = getSystemService(PowerManager::class.java)
            ?.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "LifeSync:ringing") ?: return
        lock.setReferenceCounted(false)
        // 多留一分鐘給收尾；不限時間時就不設上限（停的時候一定會放掉）
        val limit = RingPolicy.SAFETY_LIMIT_MS
        if (limit == Long.MAX_VALUE) lock.acquire() else lock.acquire(limit + 60_000)
        wakeLock = lock
    }

    private fun scheduleSafetyStop() {
        mainHandler.removeCallbacks(safetyStop)
        val since = AlarmStore.get(this).ringing?.optLong("sinceMs")?.takeIf { it > 0 } ?: System.currentTimeMillis()
        val remaining = RingPolicy.safetyRemainingMs(since, System.currentTimeMillis()) ?: return
        mainHandler.postDelayed(safetyStop, remaining)
    }

    private fun releaseAll() {
        mainHandler.removeCallbacks(safetyStop)
        mainHandler.removeCallbacks(toneLoop)
        player?.let {
            try {
                it.stop()
            } catch (e: Exception) {
                // 已經停了
            }
            it.release()
        }
        player = null
        tone?.let {
            it.stopTone()
            it.release()
        }
        tone = null
        vibrator?.cancel()
        vibrator = null
        abandonFocus()
        wakeLock?.let { if (it.isHeld) it.release() }
        wakeLock = null
    }
}
