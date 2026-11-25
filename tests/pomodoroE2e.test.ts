// scripts/pomodoro-e2e.ts（專注計時鬧鐘的模擬器測試）的參數和 dumpsys 解析。
// 範例文字取自 Medium_Phone_API_36.0 模擬器的實際輸出（刪掉不相關的行）。
import { describe, it, expect } from 'vitest'
import {
  POMODORO_SCENARIO_IDS,
  PomodoroE2eArgsError,
  centerOf,
  formatPomodoroReport,
  parseAudioPlayers,
  parseKeyguardShowing,
  parseNotifications,
  parsePendingAlarms,
  parsePomodoroE2eArgs,
  parseServices,
  parseTopActivity,
  parseUiNodes,
  parseWakefulness,
  pomodoroScenariosToRun,
} from '../scripts/pomodoro-e2e.ts'

const PKG = 'com.lifesync.app.test'

describe('parsePomodoroE2eArgs', () => {
  it('預設：全部情境、要建置', () => {
    const o = parsePomodoroE2eArgs([])
    expect(o.skipBuild).toBe(false)
    expect(o.only).toBeNull()
    expect(pomodoroScenariosToRun(o.only)).toEqual([...POMODORO_SCENARIO_IDS])
    expect(POMODORO_SCENARIO_IDS).toHaveLength(19)
  })

  it('--only 照 E1～E19 的順序、大小寫不分', () => {
    const o = parsePomodoroE2eArgs(['--only', 'e7,E1', '--skip-build'])
    expect(pomodoroScenariosToRun(o.only)).toEqual(['E1', 'E7'])
    expect(o.skipBuild).toBe(true)
  })

  it('只准模擬器：實體手機的序號、--allow-physical 都拒絕', () => {
    expect(() => parsePomodoroE2eArgs(['--serial', 'R5CT1234'])).toThrow(PomodoroE2eArgsError)
    expect(() => parsePomodoroE2eArgs(['--serial', 'emulator-5554', '--allow-physical'])).toThrow(PomodoroE2eArgsError)
    expect(parsePomodoroE2eArgs(['--serial', 'emulator-5556']).serial).toBe('emulator-5556')
  })

  it('看不懂的參數、壞掉的 --only 都拒絕', () => {
    expect(() => parsePomodoroE2eArgs(['--only', 'E20'])).toThrow(PomodoroE2eArgsError)
    expect(() => parsePomodoroE2eArgs(['--only'])).toThrow(PomodoroE2eArgsError)
    expect(() => parsePomodoroE2eArgs(['--what'])).toThrow(PomodoroE2eArgsError)
  })
})

const ALARM_DUMP = `
  43 pending alarms:
    RTC_WAKEUP #1: Alarm{da6fbb type 0 origWhen 1795585414898 whenElapsed 15908475 com.lifesync.app.test}
      tag=*walarm*:com.lifesync.app.alarm.FIRE
      type=RTC_WAKEUP origWhen=2026-11-25 05:43:34.898 window=0 exactAllowReason=policy_permission repeatInterval=0 count=0 flags=0x3
      whenElapsed=+30s844ms maxWhenElapsed=+30s844ms
      Alarm clock:
        triggerTime=2026-11-25 05:43:34.898
      operation=PendingIntent{f006831: PendingIntentRecord{9d17b16 com.lifesync.app.test broadcastIntent}}
    ELAPSED #2: Alarm{ab64c97 type 3 origWhen 15933578 whenElapsed 15933578 android}
      tag=*alarm*:TIME_TICK
      type=ELAPSED origWhen=+55s947ms window=0 exactAllowReason=allow-listed repeatInterval=0 count=0 flags=0x9
    RTC_WAKEUP #3: Alarm{1 type 0 origWhen 1795603414000 whenElapsed 1 com.lifesync.app.test}
      tag=*walarm*:com.lifesync.app.alarm.FIRE
      type=RTC_WAKEUP origWhen=2026-11-25 10:43:34.000 window=+3h45m0s0ms exactAllowReason=-- repeatInterval=0 count=0 flags=0x8

  Next wake from idle: Alarm{da6fbb type 0 origWhen 1795585414898 whenElapsed 15908475 com.lifesync.app.test}
    tag=*walarm*:com.lifesync.app.alarm.FIRE
    Alarm clock:
`

describe('parsePendingAlarms', () => {
  it('只取 pending 區塊裡這個 App 的鬧鐘，分得出鬧鐘時鐘和時間窗', () => {
    const alarms = parsePendingAlarms(ALARM_DUMP, PKG)
    expect(alarms).toEqual([
      { type: 'RTC_WAKEUP', pkg: PKG, origWhenMs: 1795585414898, tag: '*walarm*:com.lifesync.app.alarm.FIRE', alarmClock: true, window: '0' },
      { type: 'RTC_WAKEUP', pkg: PKG, origWhenMs: 1795603414000, tag: '*walarm*:com.lifesync.app.alarm.FIRE', alarmClock: false, window: '+3h45m0s0ms' },
    ])
  })

  it('沒有 pending 區塊時是空的', () => {
    expect(parsePendingAlarms('nothing here', PKG)).toEqual([])
  })
})

const NOTIFICATION_DUMP = `Current Notification Manager state:
  Notification List:
    NotificationRecord(0x0caf8b4f: pkg=com.lifesync.app.test user=UserHandle{0} id=7102 tag=null importance=4 key=0|com.lifesync.app.test|7102|null|10216: Notification(channel=pomodoro_ring_v2 shortcut=null contentView=null vibrate=null sound=null defaults=0 flags=ONLY_ALERT_ONCE|NO_CLEAR|FOREGROUND_SERVICE|HIGH_PRIORITY color=0x00000000 category=alarm actions=1 vis=PUBLIC))
      uid=10216 userId=0
      flags=ONLY_ALERT_ONCE|NO_CLEAR|FOREGROUND_SERVICE|HIGH_PRIORITY
      notification=
            extras={
                android.title=String (專注時間到)
                android.text=String (完成第 1 輪，回到 LifeSync 按『開始休息』)
            }
    NotificationRecord(0x1: pkg=com.android.systemui user=UserHandle{0} id=5566 tag=x importance=2 key=k: Notification(channel=other shortcut=null))
                android.title=String (別的)
    NotificationRecord(0x0a32b4dd: pkg=com.lifesync.app.test user=UserHandle{0} id=7100 tag=null importance=2 key=0|com.lifesync.app.test|7100|null|10216: Notification(channel=pomodoro_countdown_v1 shortcut=null))
                android.title=String (專注中（第 1 輪）)
                android.text=String (已暫停・剩 0:40)
  mKeys [whatever]
    NotificationRecord(0x9: pkg=com.lifesync.app.test user=UserHandle{0} id=1 tag=null importance=1 key=k: Notification(channel=archived shortcut=null))
`

describe('parseNotifications', () => {
  it('取這個 App 的通知：id、重要性、頻道、標題、內文', () => {
    expect(parseNotifications(NOTIFICATION_DUMP, PKG)).toEqual([
      { id: 7102, importance: 4, channel: 'pomodoro_ring_v2', title: '專注時間到', text: '完成第 1 輪，回到 LifeSync 按『開始休息』', flags: 'ONLY_ALERT_ONCE|NO_CLEAR|FOREGROUND_SERVICE|HIGH_PRIORITY' },
      { id: 7100, importance: 2, channel: 'pomodoro_countdown_v1', title: '專注中（第 1 輪）', text: '已暫停・剩 0:40', flags: null },
    ])
  })
})

describe('parseServices', () => {
  it('前景服務的類型', () => {
    const dump = `ACTIVITY MANAGER SERVICES (dumpsys activity services)
  User 0 active services:
  * ServiceRecord{9c98738 u0 com.lifesync.app.test/com.lifesync.app.alarm.RingingService c:com.lifesync.app.test}
    intent={act=com.lifesync.app.alarm.RING_START cmp=com.lifesync.app.test/com.lifesync.app.alarm.RingingService}
    isForeground=true foregroundId=7102 types=0x00000400 foregroundNoti=Notification(channel=pomodoro_ring_v2)
  * ServiceRecord{f3b2ad3 u0 com.lifesync.app.test/org.chromium.content.app.SandboxedProcessService0:0 c:com.lifesync.app.test}
    createTime=-1m27s792ms startingBgTimeout=--`
    expect(parseServices(dump)).toEqual([
      { name: 'com.lifesync.app.alarm.RingingService', foreground: true, types: 0x400, foregroundId: 7102 },
      { name: 'org.chromium.content.app.SandboxedProcessService0:0', foreground: false, types: null, foregroundId: null },
    ])
  })
})

describe('parseAudioPlayers', () => {
  it('只取這個 uid 的播放器', () => {
    const dump = `  players:
  AudioPlaybackConfiguration piid:215 deviceIds:[2] type:android.media.MediaPlayer u/pid:10216/13606 state:started attr:AudioAttributes: usage=USAGE_ALARM content=CONTENT_TYPE_SONIFICATION flags=0x800 tags= bundle=null sessionId:217
(not logged)  AudioPlaybackConfiguration piid:79 deviceIds:[] type:android.media.SoundPool u/pid:1000/724 state:idle attr:AudioAttributes: usage=USAGE_ASSISTANCE_SONIFICATION content=CONTENT_TYPE_SONIFICATION`
    expect(parseAudioPlayers(dump, 10216)).toEqual([{ type: 'android.media.MediaPlayer', state: 'started', usage: 'USAGE_ALARM' }])
    expect(parseAudioPlayers(dump, 1000)).toEqual([{ type: 'android.media.SoundPool', state: 'idle', usage: 'USAGE_ASSISTANCE_SONIFICATION' }])
  })
})

describe('鎖定畫面、最上層畫面、螢幕', () => {
  it('讀 dumpsys activity activities 和 dumpsys power', () => {
    const activities = `      topResumedActivity=ActivityRecord{254196242 u0 com.lifesync.app.test/com.lifesync.app.alarm.AlarmRingingActivity t24}
    mKeyguardShowing=true`
    expect(parseTopActivity(activities)).toBe('com.lifesync.app.test/com.lifesync.app.alarm.AlarmRingingActivity')
    expect(parseKeyguardShowing(activities)).toBe(true)
    expect(parseTopActivity('  ResumedActivity: ActivityRecord{1 u0 com.android.settings/.SubSettings t5}')).toBe('com.android.settings/com.android.settings.SubSettings')
    expect(parseTopActivity('nothing')).toBeNull()
    expect(parseKeyguardShowing('nothing')).toBeNull()
    expect(parseWakefulness('  mWakefulness=Asleep\n')).toBe('Asleep')
  })
})

describe('parseUiNodes', () => {
  it('節點的文字、id、位置（XML 字元還原）', () => {
    const xml = `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?><hierarchy rotation="0"><node index="0" text="" resource-id="" class="android.widget.FrameLayout" package="com.lifesync.app.test" content-desc="" clickable="false" checked="false" bounds="[0,0][1080,2400]"><node index="1" text="停止鈴聲 &amp; 關掉" resource-id="com.lifesync.app.test:id/alarm_ringing_stop" class="android.widget.Button" package="com.lifesync.app.test" content-desc="" clickable="true" checked="false" bounds="[100,1500][980,1700]" /></node></hierarchy>`
    const nodes = parseUiNodes(xml)
    expect(nodes).toHaveLength(2)
    expect(nodes[1]).toMatchObject({ text: '停止鈴聲 & 關掉', resourceId: 'com.lifesync.app.test:id/alarm_ringing_stop', clickable: true, bounds: [100, 1500, 980, 1700] })
    expect(centerOf(nodes[1])).toEqual([540, 1600])
  })
})

describe('formatPomodoroReport', () => {
  it('表格一列一個情境，說明用 note 或最後一條證據；| 要跳脫', () => {
    const md = formatPomodoroReport([
      { id: 'E1', title: 't1', status: 'PASS', evidence: ['a', '晚 19 ms | ok'], ms: 1200 },
      { id: 'E15', title: 't15', status: 'MANUAL', evidence: ['x'], note: '要在小米上看', ms: 500 },
    ])
    expect(md).toContain('| E1 | PASS | 晚 19 ms \\| ok |')
    expect(md).toContain('| E15 | MANUAL | 要在小米上看 |')
    expect(md).toContain('PASS 1、FAIL 0、MANUAL 1、SKIP 0')
  })
})
