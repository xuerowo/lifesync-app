package com.lifesync.app.alarm

import org.json.JSONObject

/**
 * 外掛收到的參數怎麼讀、哪些不合格（純函式，不碰 Android，方便在電腦上測：AlarmRequestTest）。
 * 欄位的意思見 src/platform/pomodoroAlarmPlugin.ts 的 ScheduleOptions、OngoingSpec。
 */
object AlarmRequest {
    /** 排鬧鐘要用的內容（已經檢查過） */
    data class Schedule(
        /** 實際排的時間（保護鬧鐘給了過去的時間時，改成 300 分鐘後） */
        val triggerAtMs: Long,
        val runId: String?,
        val kind: String?,
        val alarmTitle: String?,
        val alarmText: String?,
        val stateKey: String?,
        val mode: AlarmScheduler.Mode,
        val allowInexact: Boolean,
        /** 計時中的常駐通知；null = 不顯示（也會收掉前一次的） */
        val ongoing: OngoingSpec?,
        /** 會不會用準時鬧鐘（響鈴的、而且准用準時鬧鐘）；保護鬧鐘一律 false */
        val exact: Boolean,
    )

    /** 讀參數的結果：成功，或失敗（code 是 [PomodoroAlarmPlugin.ErrorCode] 的代號） */
    sealed class Parsed<out T> {
        data class Ok<T>(val value: T) : Parsed<T>()
        data class Error(val code: String, val message: String) : Parsed<Nothing>()
    }

    const val INVALID_ARGUMENT = "INVALID_ARGUMENT"
    const val EXACT_ALARM_NOT_ALLOWED = "EXACT_ALARM_NOT_ALLOWED"

    /** 舊寫法（showCountdown）沒給標題、內文時用的字 */
    const val LEGACY_COUNTDOWN_TITLE = "計時中"
    const val LEGACY_COUNTDOWN_TEXT = "時間到時會響鈴"

    /**
     * 讀 schedule 的參數。
     * - triggerAtMs 一定要有；響鈴的要是未來的時間。保護鬧鐘（mode = guard）給了現在或過去的時間時，
     *   改排 300 分鐘後（plan P8：已經滿 300 分鐘時下一次就是 300 分鐘後）。
     * - mode：ring（預設）或 guard；其他字 → INVALID_ARGUMENT。
     * - allowInexact（預設 true）：響鈴的鬧鐘不准用準時鬧鐘時，是否改用可能晚幾分鐘的鬧鐘；false 又不准 → EXACT_ALARM_NOT_ALLOWED。
     * - ongoing：有這個欄位就照它（null = 不顯示常駐通知）；沒有這個欄位時照舊寫法
     *   showCountdown（預設 true，倒數到 triggerAtMs）、countdownTitle、countdownText。保護鬧鐘沒給 ongoing 就不顯示。
     * @param exactAllowed 這次能不能用準時鬧鐘（[AlarmScheduler.exactAlarmsAllowed]）
     */
    fun parseSchedule(data: JSONObject, nowMs: Long, exactAllowed: Boolean): Parsed<Schedule> {
        val trigger = longOf(data, "triggerAtMs")
            ?: return invalid("triggerAtMs must be a number (ms since 1970)")

        val modeValue = data.opt("mode")
        val mode = when {
            isMissing(modeValue) -> AlarmScheduler.Mode.RING
            modeValue == AlarmScheduler.Mode.RING.id -> AlarmScheduler.Mode.RING
            modeValue == AlarmScheduler.Mode.GUARD.id -> AlarmScheduler.Mode.GUARD
            else -> return invalid("Unknown mode: $modeValue (use ring or guard)")
        }

        val triggerAtMs = when {
            trigger > nowMs -> trigger
            mode == AlarmScheduler.Mode.GUARD -> RingPolicy.nextGuardTrigger(nowMs)
            else -> return invalid("triggerAtMs must be a time in the future (ms since 1970)")
        }

        val allowInexactValue = data.opt("allowInexact")
        val allowInexact = when {
            isMissing(allowInexactValue) -> true
            allowInexactValue is Boolean -> allowInexactValue
            else -> return invalid("allowInexact must be true or false")
        }
        if (mode == AlarmScheduler.Mode.RING && !exactAllowed && !allowInexact) {
            return Parsed.Error(EXACT_ALARM_NOT_ALLOWED, "Exact alarms are not allowed for this app")
        }

        val strings = HashMap<String, String?>()
        for (key in listOf("runId", "kind", "alarmTitle", "alarmText", "stateKey")) {
            when (val parsed = optionalString(data, key)) {
                is Parsed.Ok -> strings[key] = parsed.value
                is Parsed.Error -> return parsed
            }
        }

        val ongoing: OngoingSpec? = if (data.has("ongoing")) {
            when (val parsed = parseOngoing(data.opt("ongoing"))) {
                is Parsed.Ok -> parsed.value
                is Parsed.Error -> return parsed
            }
        } else if (mode == AlarmScheduler.Mode.RING && data.opt("showCountdown") != false) {
            // 舊寫法（鬧鐘小測試還在用）
            OngoingSpec(
                legacyText(data, "countdownTitle") ?: LEGACY_COUNTDOWN_TITLE,
                legacyText(data, "countdownText") ?: LEGACY_COUNTDOWN_TEXT,
                OngoingSpec.Chronometer.DOWN,
                triggerAtMs,
            )
        } else {
            null
        }

        return Parsed.Ok(
            Schedule(
                triggerAtMs = triggerAtMs,
                runId = strings["runId"],
                kind = strings["kind"],
                alarmTitle = strings["alarmTitle"],
                alarmText = strings["alarmText"],
                stateKey = strings["stateKey"],
                mode = mode,
                allowInexact = allowInexact,
                ongoing = ongoing,
                exact = mode == AlarmScheduler.Mode.RING && exactAllowed,
            ),
        )
    }

    /**
     * 讀常駐通知的內容（schedule 的 ongoing、setOngoing 的 spec）。null／沒給 = 不顯示。
     * title、text 要是字串（title 不能空白）；chronometer 只能是 down、up，有 chronometer 就一定要有 baseMs。
     */
    fun parseOngoing(value: Any?): Parsed<OngoingSpec?> {
        if (isMissing(value)) return Parsed.Ok(null)
        val json = value as? JSONObject ?: return invalid("ongoing must be an object or null")
        val title = json.opt("title") as? String
        if (title.isNullOrBlank()) return invalid("ongoing.title must be a non-empty string")
        val text = json.opt("text") as? String ?: return invalid("ongoing.text must be a string")
        val chronometerValue = json.opt("chronometer")
        val chronometer = when {
            isMissing(chronometerValue) -> null
            chronometerValue == "down" -> OngoingSpec.Chronometer.DOWN
            chronometerValue == "up" -> OngoingSpec.Chronometer.UP
            else -> return invalid("ongoing.chronometer must be down or up")
        }
        if (chronometer == null) return Parsed.Ok(OngoingSpec(title, text))
        val baseMs = longOf(json, "baseMs") ?: return invalid("ongoing.baseMs is required with a chronometer")
        return Parsed.Ok(OngoingSpec(title, text, chronometer, baseMs))
    }

    /** ringNow 的內容 */
    data class RingNow(val runId: String?, val title: String, val text: String)

    /** 讀 ringNow 的參數：title、text 一定要是字串（title 不能空白），runId 可以不給 */
    fun parseRingNow(data: JSONObject): Parsed<RingNow> {
        val runId = when (val parsed = optionalString(data, "runId")) {
            is Parsed.Ok -> parsed.value
            is Parsed.Error -> return parsed
        }
        val title = data.opt("title") as? String
        if (title.isNullOrBlank()) return invalid("title must be a non-empty string")
        val text = data.opt("text") as? String ?: return invalid("text must be a string")
        return Parsed.Ok(RingNow(runId, title, text))
    }

    /** setDebug 只在測試版（dev）能用；正式版（prod）一律拒絕 */
    fun debugAllowed(flavor: String): Boolean = flavor == "dev"

    // ---- 內部 ----

    private fun invalid(message: String) = Parsed.Error(INVALID_ARGUMENT, message)

    /** 沒給、null（JS 的 undefined、null）都當成沒給 */
    private fun isMissing(value: Any?): Boolean = value == null || value == JSONObject.NULL

    /** 有限的數字才算（JS 的 NaN、Infinity 不算），小數無條件捨去 */
    private fun longOf(json: JSONObject, key: String): Long? {
        val number = json.opt(key) as? Number ?: return null
        val d = number.toDouble()
        if (d.isNaN() || d.isInfinite()) return null
        return number.toLong()
    }

    /** 可以不給；給了就要是字串。空字串當成沒給 */
    private fun optionalString(json: JSONObject, key: String): Parsed<String?> {
        val value = json.opt(key)
        if (isMissing(value)) return Parsed.Ok(null)
        val text = value as? String ?: return invalid("$key must be a string")
        return Parsed.Ok(text.takeIf { it.isNotEmpty() })
    }

    /** 舊寫法的欄位照舊寬鬆：不是字串或空字串就用預設的字 */
    private fun legacyText(json: JSONObject, key: String): String? = (json.opt(key) as? String)?.takeIf { it.isNotEmpty() }
}
