// 「鬧鐘紀錄與小測試」（src/platform/alarmTest.ts、src/components/AlarmTest/AlarmTestPanel.tsx）的判斷和顯示文字
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ALARM_TEST_KINDS, POMODORO_BUSY_TEXT, buildLog, delayText, describeAlarmSetupRecord, describeLaunch, describeRun,
  exitRawText, exitReasonText, formatRemaining, formatWhen, isTestAppId, launchWorthShowing, notificationPermissionView,
  overdueGraceMs, pomodoroUsesAlarm, ringChannelView, ringDelaySeconds, runSourceOf, runTitleOf,
} from '../src/platform/alarmTest.ts';
import AlarmTestPanel from '../src/components/AlarmTest/AlarmTestPanel.tsx';
import { defaultAlarmSetupRecord } from '../src/domain/alarmSetup.ts';
import type { AlarmLaunch, AlarmRun } from '../src/platform/pomodoroAlarmPlugin.ts';

// 用手機的時區建立時間，顯示的時:分:秒才不受跑測試的電腦時區影響
const at = (h: number, m: number, s: number, ms = 0) => new Date(2026, 10, 24, h, m, s, ms).getTime();
const NOW = at(15, 0, 0);

const run = (extra: Partial<AlarmRun> = {}): AlarmRun => ({
  runId: 'r1',
  kind: 'screenOff',
  scheduledAtMs: at(14, 0, 0),
  triggerAtMs: at(14, 1, 0),
  ...extra,
});

describe('isTestAppId', () => {
  it('只有結尾是 .test 的才是測試版', () => {
    expect(isTestAppId('com.lifesync.app.test')).toBe(true);
    expect(isTestAppId('com.lifesync.app')).toBe(false);
    expect(isTestAppId('com.lifesync.app.testing')).toBe(false);
    expect(isTestAppId(undefined)).toBe(false);
    expect(isTestAppId(null)).toBe(false);
  });
});

describe('ringDelaySeconds、delayText', () => {
  it('晚幾秒（四捨五入）；還沒響是 null', () => {
    expect(ringDelaySeconds({ triggerAtMs: 1000, firedAtMs: 3600 })).toBe(3);
    expect(ringDelaySeconds({ triggerAtMs: 1000, firedAtMs: 400 })).toBe(-1);
    expect(ringDelaySeconds({ triggerAtMs: 1000 })).toBeNull();
  });

  it('5 秒以內算準時，之後寫晚幾秒；超過 2 分鐘也寫分鐘', () => {
    expect(delayText(0)).toBe('準時');
    expect(delayText(2)).toBe('準時（差 2 秒）');
    expect(delayText(-1)).toBe('準時（差 1 秒）');
    expect(delayText(9)).toBe('晚了 9 秒');
    expect(delayText(-30)).toBe('早了 30 秒');
    expect(delayText(125)).toBe('晚了 2 分 5 秒（125 秒）');
    expect(delayText(180)).toBe('晚了 3 分鐘（180 秒）');
  });
});

describe('formatWhen、formatRemaining', () => {
  it('同一天只有時:分:秒，不同天加上月/日', () => {
    expect(formatWhen(at(9, 5, 7), NOW)).toBe('09:05:07');
    expect(formatWhen(new Date(2026, 10, 23, 23, 59, 1).getTime(), NOW)).toBe('11/23 23:59:01');
  });

  it('剩下的時間無條件進位到秒', () => {
    expect(formatRemaining(125_000)).toBe('2 分 05 秒');
    expect(formatRemaining(59_001)).toBe('1 分 00 秒');
    expect(formatRemaining(4_200)).toBe('5 秒');
    expect(formatRemaining(-10)).toBe('0 秒');
  });
});

describe('describeRun', () => {
  it('準時響、按通知上的按鈕停掉', () => {
    const view = describeRun(run({ firedAtMs: at(14, 1, 1, 200), ringStoppedAtMs: at(14, 1, 21), ringStoppedBy: 'notification_button' }), NOW);
    expect(view.outcome).toBe('ok');
    expect(view.kindLabel).toBe('關螢幕');
    expect(view.headline).toBe('排定 14:01:00 → 實際 14:01:01，準時（差 1 秒）');
    expect(view.details).toEqual(['響了 20 秒後停止（按了通知上的「停止鈴聲」）']);
  });

  it('晚太多標成 late', () => {
    const view = describeRun(run({ firedAtMs: at(14, 1, 40) }), NOW);
    expect(view.outcome).toBe('late');
    expect(view.headline).toContain('晚了 40 秒');
  });

  it('被強制停止（系統的紀錄也這麼說）：沒有響、估計停止時間、系統記的原因', () => {
    const view = describeRun(run({
      lostDetectedAtMs: at(14, 5, 0),
      lostFate: 'LOST_FORCE_STOP',
      lostStoppedAtMs: at(14, 0, 30),
      lostStoppedAtSource: 'EXIT_INFO',
      lostConfirmedByExitReason: true,
      lostExit: { reason: 10, timestamp: at(14, 0, 30), description: '[FORCE STOP] stop', importance: 400, status: 0 },
    }), NOW);
    expect(view.outcome).toBe('missed');
    expect(view.headline).toBe('排定 14:01:00 → 沒有響');
    expect(view.details).toEqual([
      'App 被「強制停止」，鬧鐘被系統取消了',
      '估計是 14:00:30 停掉的（用被停止的時間）',
      '系統記的原因：被「強制停止」（在設定裡按了強制停止，或被手機的清理功能停掉）',
      '系統的原文（回報用）：[FORCE STOP] stop',
      '14:05:00 檢查時發現的',
    ]);
  });

  it('鬧鐘不見了，但系統沒記到強制停止：不說死', () => {
    const view = describeRun(run({
      lostDetectedAtMs: at(14, 5, 0), lostFate: 'LOST_FORCE_STOP', lostStoppedAtMs: at(14, 0, 30), lostStoppedAtSource: 'LAST_SEEN',
    }), NOW);
    expect(view.details[0]).toBe('鬧鐘被系統取消了（通常是 App 被強制停止，或被手機的清理功能停掉）');
    expect(view.details[1]).toBe('估計是 14:00:30 停掉的（用最後一次確定 App 還在跑的時間）');
  });

  it('時間過了卻沒送到（被背景限制擋下）', () => {
    const view = describeRun(run({ lostDetectedAtMs: at(14, 2, 30), lostFate: 'NOT_DELIVERED' }), NOW);
    expect(view.outcome).toBe('missed');
    expect(view.headline).toBe('排定 14:01:00 → 沒有響');
    expect(view.details).toEqual([
      '時間到了，但系統沒有讓 LifeSync 響鈴（可能被手機的背景限制擋下）',
      '可以照下面「小米手機的三項設定」設定好，再試一次。',
      '14:02:30 檢查時發現的',
    ]);
  });

  it('沒送到的鬧鐘後來才響：照實寫晚了多久', () => {
    const view = describeRun(run({ lostDetectedAtMs: at(14, 2, 30), lostFate: 'NOT_DELIVERED', firedAtMs: at(14, 10, 0), notificationShown: true }), NOW);
    expect(view.outcome).toBe('late');
    expect(view.headline).toContain('晚了 9 分鐘');
    expect(view.details[0]).toBe('檢查時還沒響，系統晚了很久才讓 LifeSync 響鈴');
  });

  it('時間到了，但鈴聲通知沒有出現：不說「準時」', () => {
    const blocked = describeRun(run({ firedAtMs: at(14, 1, 0), notificationShown: false, notificationsEnabled: false }), NOW);
    expect(blocked.outcome).toBe('silent');
    expect(blocked.headline).toBe('排定 14:01:00 → 實際 14:01:00，時間準時到了，但鈴聲通知沒有出現');
    expect(blocked.details).toEqual(['LifeSync 的通知被關掉了，請到上面「先確認這幾項」把通知打開。']);

    const channelOff = describeRun(run({ firedAtMs: at(14, 1, 40), notificationShown: false, notificationsEnabled: true }), NOW);
    expect(channelOff.headline).toBe('排定 14:01:00 → 實際 14:01:40，時間到了（晚了 40 秒），但鈴聲通知沒有出現');
    expect(channelOff.details[0]).toContain('通知權限');

    const muted = describeRun(run({ firedAtMs: at(14, 1, 0), notificationShown: true, alarmChannelImportance: 2 }), NOW);
    expect(muted.outcome).toBe('silent');
    expect(muted.headline).toContain('但鈴聲被設成不出聲');
  });

  it('舊紀錄沒有通知狀態時照常顯示', () => {
    expect(describeRun(run({ firedAtMs: at(14, 1, 0) }), NOW).outcome).toBe('ok');
    expect(describeRun(run({ firedAtMs: at(14, 1, 0), notificationShown: true, alarmChannelImportance: 4 }), NOW).outcome).toBe('ok');
  });

  it('重開機', () => {
    const view = describeRun(run({ lostDetectedAtMs: at(14, 5, 0), lostFate: 'LOST_REBOOT', lostStoppedAtMs: at(14, 0, 40), lostStoppedAtSource: 'SHUTDOWN_BROADCAST' }), NOW);
    expect(view.details[0]).toBe('手機重新開機過，鬧鐘被系統清掉了');
    expect(view.details[1]).toBe('估計是 14:00:40 停掉的（用關機的時間）');
  });

  it('取消、被新的測試取代', () => {
    expect(describeRun(run({ cancelledAtMs: at(14, 0, 10), cancelledBy: 'app' }), NOW).headline).toBe('排定 14:01:00 → 沒有響（你按了取消）');
    expect(describeRun(run({ cancelledAtMs: at(14, 0, 10), cancelledBy: 'replaced' }), NOW).outcome).toBe('cancelled');
  });

  it('還沒到時間是等待中；過了一分鐘還沒響是 overdue', () => {
    expect(describeRun(run(), at(14, 0, 30)).outcome).toBe('waiting');
    expect(describeRun(run(), at(14, 1, 59)).outcome).toBe('waiting');
    expect(describeRun(run(), at(14, 2, 1)).outcome).toBe('overdue');
    // 畫面裡不要用「我」（App 裡分不清是誰）
    expect(describeRun(run(), at(14, 2, 1)).details.join('')).not.toContain('我');
  });

  it('看不懂的測試項目寫「其他」', () => {
    expect(describeRun(run({ kind: 'whatever' }), NOW).kindLabel).toBe('其他');
  });
});

describe('describeLaunch', () => {
  const launch = (extra: Partial<AlarmLaunch> = {}): AlarmLaunch => ({ atMs: at(14, 5, 0), alarmPending: false, ...extra });

  it('鬧鐘還排著、從最近使用滑掉', () => {
    const view = describeLaunch(launch({
      fate: 'STILL_SCHEDULED', alarmPending: true,
      exit: { reason: 10, timestamp: at(14, 0, 20), description: '[REMOVE TASK] remove task', importance: 400, status: 0 },
    }), NOW);
    expect(view.warning).toBe(false);
    expect(view.headline).toBe('14:05:00 打開 App');
    expect(view.details).toEqual([
      '鬧鐘還排著，沒有被取消',
      'App 上次結束的原因：從「最近使用的 App」被滑掉或清除，系統把它關掉（14:00:20）',
      '系統的原文（回報用）：[REMOVE TASK] remove task',
    ]);
  });

  it('沒響（強制停止、重開機、沒送到）要警告；強制停止只在系統紀錄也這麼說時才說死', () => {
    expect(describeLaunch(launch({ fate: 'LOST_FORCE_STOP' }), NOW)).toMatchObject({
      warning: true,
      details: ['鬧鐘沒有響：鬧鐘被系統取消了（通常是 App 被強制停止，或被手機的清理功能停掉）'],
    });
    expect(describeLaunch(launch({ fate: 'LOST_FORCE_STOP', confirmedByExitReason: true }), NOW).details[0])
      .toBe('鬧鐘沒有響：App 被「強制停止」，鬧鐘被系統取消了');
    expect(describeLaunch(launch({ fate: 'NOT_DELIVERED', alarmPending: true }), NOW).details[0]).toContain('系統沒有讓 LifeSync 響鈴');
    const reboot = describeLaunch(launch({ fate: 'LOST_REBOOT', bootCount: 9, previousBootCount: 8 }), NOW);
    expect(reboot.warning).toBe(true);
    // 已經說了重開機，不再重複一行
    expect(reboot.details).toEqual(['鬧鐘沒有響：手機重新開機過，鬧鐘被系統清掉了']);
  });

  it('沒有在等的鬧鐘時也報重開機', () => {
    expect(describeLaunch(launch({ bootCount: 9, previousBootCount: 8 }), NOW).details).toEqual([
      '沒有在等的鬧鐘',
      '手機在上次打開之後重新開機過',
    ]);
  });
});

describe('exitReasonText', () => {
  it('常見的原因都有白話說明，不認得的寫原因不明', () => {
    expect(exitReasonText({ reason: 10, description: null })).toContain('強制停止');
    expect(exitReasonText({ reason: 3, description: null })).toBe('手機記憶體不夠，被系統關掉');
    // Android 16 的滑掉也是 10，看說明分辨
    expect(exitReasonText({ reason: 10, description: '[REMOVE TASK] remove task' })).toBe('從「最近使用的 App」被滑掉或清除，系統把它關掉');
    expect(exitReasonText({ reason: 10, description: '[KILL BACKGROUND] kill background' })).toBe('在背景被系統關掉');
    expect(exitReasonText({ reason: 10, description: '[FORCE STOP] stop com.lifesync.app.test due to from pid 10005' })).toContain('強制停止');
    expect(exitReasonText({ reason: 13, description: 'something else' })).toBe('被系統關掉（其他原因）');
    expect(exitReasonText({ reason: 0, description: null })).toBe('原因不明（例如手機關機或重新開機）');
    expect(exitReasonText({ reason: 99, description: null })).toBe('原因不明（例如手機關機或重新開機）');
  });

  it('不出現英文（App 除外）', () => {
    for (let reason = 0; reason <= 16; reason++) {
      expect(exitReasonText({ reason, description: 'remove task' }).replace(/App/g, '')).not.toMatch(/[A-Za-z]/);
    }
  });
});

describe('buildLog', () => {
  it('測試和打開 App 的檢查混在一起，新的在前', () => {
    const log = buildLog(
      [run({ runId: 'old', scheduledAtMs: at(13, 0, 0) }), run({ runId: 'new', scheduledAtMs: at(14, 0, 0) })],
      [{ atMs: at(13, 30, 0), alarmPending: true, fate: 'STILL_SCHEDULED' }],
      NOW,
    );
    expect(log.map(e => (e.type === 'run' ? e.run.runId : 'launch'))).toEqual(['new', 'launch', 'old']);
  });

  it('只列有內容的打開檢查', () => {
    const base = { atMs: at(13, 30, 0), alarmPending: false };
    const exit = { reason: 10, timestamp: at(13, 29, 0), description: null, importance: 400, status: 0 };
    expect(launchWorthShowing(base)).toBe(false);
    expect(launchWorthShowing({ ...base, bootCount: 3, previousBootCount: 3 })).toBe(false);
    expect(launchWorthShowing({ ...base, bootCount: 4, previousBootCount: 3 })).toBe(true);
    expect(launchWorthShowing({ ...base, fate: 'STILL_SCHEDULED', alarmPending: true })).toBe(true);
    expect(launchWorthShowing({ ...base, exit })).toBe(true);
    // 被清掉的那一筆測試紀錄本身會寫出來，不重複
    expect(launchWorthShowing({ ...base, fate: 'LOST_FORCE_STOP', exit })).toBe(false);
    expect(launchWorthShowing({ ...base, fate: 'LOST_REBOOT', bootCount: 4, previousBootCount: 3 })).toBe(false);
    expect(launchWorthShowing({ ...base, fate: 'NOT_DELIVERED', alarmPending: true })).toBe(false);
  });
});

describe('notificationPermissionView', () => {
  it('允許了而且開著才算好', () => {
    expect(notificationPermissionView({ notificationPermission: 'granted', notificationsEnabled: true })).toEqual({ ok: true, text: '已經允許' });
    expect(notificationPermissionView({ notificationPermission: 'granted', notificationsEnabled: false }).ok).toBe(false);
    expect(notificationPermissionView({ notificationPermission: 'denied', notificationsEnabled: false }).text).toContain('設定');
    expect(notificationPermissionView({ notificationPermission: 'prompt', notificationsEnabled: false }).text).toBe('還沒允許');
  });
});

describe('測試項目的說明', () => {
  it('每一項都有說明，而且不出現英文（App 名稱除外）', () => {
    for (const kind of ALARM_TEST_KINDS) {
      expect(kind.steps.length).toBeGreaterThan(0);
      for (const step of [kind.label, ...kind.steps]) {
        expect(step.replace(/LifeSync|App/g, '')).not.toMatch(/[A-Za-z]/);
      }
    }
  });
});

describe('誰排的鬧鐘：runSourceOf、runTitleOf', () => {
  it('小測試、專注計時、設定時試響、其他', () => {
    expect(runSourceOf('swipe')).toBe('test');
    expect(runTitleOf('swipe')).toBe('測試「滑掉 App」');
    expect(runSourceOf('pomodoro:focus')).toBe('pomodoro');
    expect(runTitleOf('pomodoro:focus')).toBe('專注計時・專注');
    expect(runTitleOf('pomodoro:break')).toBe('專注計時・休息');
    expect(runTitleOf('pomodoro:flowGuard')).toBe('專注計時・心流');
    expect(runTitleOf('pomodoro:somethingNew')).toBe('專注計時');
    expect(runSourceOf('setup:testRing')).toBe('setup');
    expect(runTitleOf('setup:testRing')).toBe('設定時試響');
    expect(runSourceOf(undefined)).toBe('other');
    expect(runTitleOf('whatever')).toBe('其他');
  });

  it('紀錄的標題跟著 kind 走；小測試照舊', () => {
    expect(describeRun(run(), NOW)).toMatchObject({ title: '測試「關螢幕」', kindLabel: '關螢幕', source: 'test' });
    expect(describeRun(run({ kind: 'pomodoro:focus' }), NOW)).toMatchObject({ title: '專注計時・專注', kindLabel: '專注計時', source: 'pomodoro' });
    expect(describeRun(run({ kind: 'setup:testRing' }), NOW)).toMatchObject({ title: '設定時試響', kindLabel: '設定時試響', source: 'setup' });
  });

  it('專注計時的鬧鐘被取消時，說是專注計時改了，不說「你按了取消」', () => {
    expect(describeRun(run({ kind: 'pomodoro:focus', cancelledAtMs: at(14, 0, 10), cancelledBy: 'app' }), NOW).headline)
      .toBe('排定 14:01:00 → 沒有響（專注計時暫停、停止或改了時間）');
    expect(describeRun(run({ kind: 'pomodoro:break', cancelledAtMs: at(14, 0, 10), cancelledBy: 'replaced' }), NOW).headline)
      .toBe('排定 14:01:00 → 沒有響（專注計時排了下一個鬧鐘）');
    // 小測試被專注計時取代也說得通
    expect(describeRun(run({ cancelledAtMs: at(14, 0, 10), cancelledBy: 'replaced' }), NOW).headline)
      .toBe('排定 14:01:00 → 沒有響（排了新的鬧鐘（新的測試或專注計時），這次就取消了）');
  });
});

describe('專注計時在用鬧鐘時不能開始測試', () => {
  const idle = { status: 'idle', showSummary: false, showSettlement: false };

  it('專注、休息、心流進行中（包含暫停、時間到在等）都算在用', () => {
    expect(pomodoroUsesAlarm(idle)).toBe(false);
    expect(pomodoroUsesAlarm({ ...idle, status: 'focus' })).toBe(true);
    expect(pomodoroUsesAlarm({ ...idle, status: 'break' })).toBe(true);
    expect(pomodoroUsesAlarm({ ...idle, status: 'flow' })).toBe(true);
  });

  it('總結、結算畫面不排鬧鐘，不擋', () => {
    expect(pomodoroUsesAlarm({ ...idle, status: 'focus', showSummary: true })).toBe(false);
    expect(pomodoroUsesAlarm({ ...idle, status: 'focus', showSettlement: true })).toBe(false);
  });

  it('手機上排著的是專注計時的鬧鐘也擋；排著小測試、設定時試響不擋', () => {
    expect(pomodoroUsesAlarm({ ...idle, activeKind: 'pomodoro:break' })).toBe(true);
    expect(pomodoroUsesAlarm({ ...idle, activeKind: 'screenOff' })).toBe(false);
    expect(pomodoroUsesAlarm({ ...idle, activeKind: 'setup:testRing' })).toBe(false);
  });

  describe('畫面', () => {
    const storage = (items: Record<string, string>) => ({ getItem: (key: string) => items[key] ?? null, setItem: () => {} });
    afterEach(() => vi.unstubAllGlobals());

    it('專注計時進行中：開始測試按不下去，並說明原因', () => {
      vi.stubGlobal('window', {
        localStorage: storage({
          pomodoroStatus: 'focus',
          pomodoroTimeline: JSON.stringify([{ type: 'focus_start', time: new Date(NOW - 60_000).toISOString() }]),
          pomodoroPhaseLength: '1500',
        }),
      });
      const html = renderToStaticMarkup(createElement(AlarmTestPanel));
      expect(html).toContain(POMODORO_BUSY_TEXT);
      expect(html).toMatch(/<button[^>]*disabled=""[^>]*>.*?開始測試<\/button>/);
    });

    it('專注計時待機時不顯示這段說明', () => {
      vi.stubGlobal('window', { localStorage: storage({ pomodoroStatus: 'idle' }) });
      const html = renderToStaticMarkup(createElement(AlarmTestPanel));
      expect(html).toContain('開始測試');
      expect(html).not.toContain(POMODORO_BUSY_TEXT);
    });
  });
});

describe('響了，有沒有聲音（響鈴服務和備用通知分開判斷）', () => {
  const fired = (extra: Partial<AlarmRun> = {}) => run({ firedAtMs: at(14, 1, 0), ringStoppedAtMs: at(14, 1, 30), ringStoppedBy: 'notification_button', ...extra });

  it('響鈴服務：通知沒出現也照響，不算「沒聲音」', () => {
    const view = describeRun(fired({ ringingMode: 'service', ringingFgsType: 'SYSTEM_EXEMPTED', notificationShown: false, notificationsEnabled: false }), NOW);
    expect(view.outcome).toBe('ok');
    expect(view.headline).toBe('排定 14:01:00 → 實際 14:01:00，準時');
    expect(view.details).toEqual([
      '鈴聲照響，但 LifeSync 的通知被關掉了，看不到「停止鈴聲」。請到上面「先確認這幾項」把通知打開。',
      '響的方式：LifeSync 自己放鈴聲（系統類型：鬧鐘專用）',
      '響了 30 秒後停止（按了通知上的「停止鈴聲」）',
    ]);
  });

  it('響鈴服務：看的是「專注計時時間到」的重要性，不看備用頻道', () => {
    const low = describeRun(fired({ ringingMode: 'service', notificationShown: true, ringChannelImportance: 3, alarmChannelImportance: 0 }), NOW);
    expect(low.outcome).toBe('ok');
    expect(low.details[0]).toBe('鈴聲照響，但「專注計時時間到」這項通知沒有設成會跳出來，螢幕關著時可能不會亮起來。');
    const high = describeRun(fired({ ringingMode: 'service', ringingFgsType: 'MEDIA_PLAYBACK', notificationShown: true, ringChannelImportance: 4 }), NOW);
    expect(high.details).toEqual(['響的方式：LifeSync 自己放鈴聲（系統類型：播放聲音）', '響了 30 秒後停止（按了通知上的「停止鈴聲」）']);
  });

  it('備用通知：通知沒出現或被設成不出聲就是沒響，指向「專注計時鈴聲（備用）」', () => {
    const hidden = describeRun(fired({ ringingMode: 'notification', ringingFallbackReason: 'start_not_allowed', notificationShown: false, notificationsEnabled: true }), NOW);
    expect(hidden.outcome).toBe('silent');
    expect(hidden.details).toEqual([
      '請檢查通知權限，還有「專注計時鈴聲（備用）」這項通知有沒有被關掉。',
      '響的方式：LifeSync 自己放鈴聲沒有成功（系統不讓 LifeSync 在背景開始響鈴），改用備用的鈴聲通知',
    ]);
    const muted = describeRun(fired({ ringingMode: 'notification', ringingFallbackReason: 'IllegalStateException', notificationShown: true, alarmChannelImportance: 2 }), NOW);
    expect(muted.outcome).toBe('silent');
    expect(muted.details[0]).toBe('「專注計時鈴聲（備用）」這項通知被設成不出聲，請到通知設定把它的聲音打開。');
    expect(muted.details[1]).toContain('其他原因（IllegalStateException）');
  });

  it('新的停止方式都有白話說明', () => {
    expect(describeRun(fired({ ringStoppedBy: 'fullscreen_button' }), NOW).details.at(-1))
      .toBe('響了 30 秒後停止（按了亮起來的畫面上的「停止鈴聲」或「打開 LifeSync」）');
    expect(describeRun(fired({ ringStoppedAtMs: at(15, 1, 0), ringStoppedBy: 'safety_limit' }), NOW).details.at(-1))
      .toBe('響了 3600 秒後停止（響了 60 分鐘，自動停了）');
    expect(describeRun(fired({ ringStoppedBy: 'process_died' }), NOW).details.at(-1))
      .toBe('響了 30 秒後停止（響到一半 App 被手機關掉，鈴聲跟著停了）');
  });
});

describe('補響（ringNow）', () => {
  it('鬧鐘自己沒響、打開 App 才補響：標成有問題', () => {
    const view = describeRun(run({ kind: 'pomodoro:focus', ringNowAtMs: at(14, 3, 0), ringNowMode: 'service', ringStoppedAtMs: at(14, 3, 20), ringStoppedBy: 'notification_tap' }), NOW);
    expect(view.outcome).toBe('late');
    expect(view.headline).toBe('排定 14:01:00 → 鬧鐘沒有自己響，14:03:00 打開 LifeSync 時補響');
    expect(view.details).toEqual([
      '14:03:00 打開 LifeSync 時，發現還沒在響，補響了一次',
      '響了 20 秒後停止（點通知打開 App）',
    ]);
  });

  it('響到一半 App 被關掉、後來補響：兩次停止都寫出來，時間從補響算', () => {
    const view = describeRun(run({
      firedAtMs: at(14, 1, 0), ringingMode: 'service',
      earlierRingStoppedAtMs: at(14, 1, 40), earlierRingStoppedBy: 'process_died',
      ringNowAtMs: at(14, 5, 0), ringNowMode: 'notification', ringStoppedAtMs: at(14, 5, 10), ringStoppedBy: 'notification_button',
    }), NOW);
    expect(view.outcome).toBe('ok');
    expect(view.details).toEqual([
      '響的方式：LifeSync 自己放鈴聲',
      '補響之前：14:01:40 停了（響到一半 App 被手機關掉，鈴聲跟著停了）',
      '14:05:00 打開 LifeSync 時，發現還沒在響，補響了一次，用備用的鈴聲通知',
      '響了 10 秒後停止（按了通知上的「停止鈴聲」）',
    ]);
  });
});

describe('不準時的鬧鐘、心流的保護鬧鐘', () => {
  it('不準時的鬧鐘：提醒一行；等待時間照系統給的範圍，不會一過時間就說沒響', () => {
    const inexact = run({ kind: 'pomodoro:focus', exact: false, scheduledAtMs: at(14, 0, 0), triggerAtMs: at(14, 25, 0) });
    // 25 分鐘的 3/4 再加 15 分鐘
    expect(overdueGraceMs(inexact)).toBe((25 * 60_000 * 3) / 4 + 15 * 60_000);
    expect(overdueGraceMs(run())).toBe(60_000);
    const waiting = describeRun(inexact, at(14, 30, 0));
    expect(waiting.outcome).toBe('waiting');
    expect(waiting.details[0]).toContain('不準時的鬧鐘');
    expect(describeRun(inexact, at(14, 59, 0)).outcome).toBe('overdue');
  });

  it('保護鬧鐘不會響：寫下一次的時間和觸發過幾次，不說「等待中」「沒有響」', () => {
    const guard = run({
      kind: 'pomodoro:flowGuard', mode: 'guard', exact: false, scheduledAtMs: at(9, 0, 0), triggerAtMs: at(19, 0, 0),
      guardFiredCount: 2, lastGuardFiredAtMs: at(14, 0, 0),
    });
    const view = describeRun(guard, NOW);
    expect(view.outcome).toBe('waiting');
    expect(view.title).toBe('專注計時・心流');
    expect(view.headline).toBe('心流的保護鬧鐘（不會響） → 下一次 19:00:00');
    expect(view.details[0]).toBe('已經觸發 2 次（最後一次 14:00:00）');
    // 一律不準時，但不提醒
    expect(view.details.join('')).not.toContain('不準時');

    expect(describeRun({ ...guard, guardFiredCount: undefined, cancelledAtMs: at(14, 30, 0), cancelledBy: 'app' }, NOW))
      .toMatchObject({ outcome: 'cancelled', headline: '心流的保護鬧鐘（不會響） → 收掉了（專注計時暫停、停止或改了時間）', details: ['還沒觸發過'] });

    const lost = describeRun({ ...guard, lostDetectedAtMs: at(14, 50, 0), lostFate: 'LOST_FORCE_STOP', lostCause: 'FORCE_STOP', lostConfirmedByExitReason: true }, NOW);
    expect(lost.outcome).toBe('missed');
    expect(lost.headline).toBe('心流的保護鬧鐘（不會響） → 被清掉了');
    expect(lost.details[0]).toBe('App 被「強制停止」，鬧鐘被系統取消了');

    const notDelivered = describeRun({ ...guard, lostDetectedAtMs: at(14, 50, 0), lostFate: 'NOT_DELIVERED' }, NOW);
    expect(notDelivered.details[0]).toBe('時間到了，但系統一直沒把它送到 LifeSync（可能被手機的背景限制擋下）');
  });
});

describe('被清掉的原因（lostCause）和系統的原文', () => {
  it('App 更新、其他原因另外說；強制停止照舊', () => {
    const lost = (extra: Partial<AlarmRun>) => describeRun(run({ lostDetectedAtMs: at(14, 5, 0), lostFate: 'LOST_FORCE_STOP', ...extra }), NOW).details[0];
    expect(lost({ lostCause: 'PACKAGE_UPDATED' })).toBe('LifeSync 更新時，鬧鐘被系統清掉了');
    expect(lost({ lostCause: 'UNKNOWN' })).toBe('鬧鐘被系統取消了（系統記的結束原因不是強制停止，可能是手機的清理功能）');
    expect(lost({ lostCause: 'FORCE_STOP', lostConfirmedByExitReason: true })).toBe('App 被「強制停止」，鬧鐘被系統取消了');
    expect(describeLaunch({ atMs: at(14, 5, 0), alarmPending: false, fate: 'LOST_FORCE_STOP', lostCause: 'PACKAGE_UPDATED' }, NOW).details[0])
      .toBe('鬧鐘沒有響：LifeSync 更新時，鬧鐘被系統清掉了');
  });

  it('系統的原文照原樣附上；沒有就不寫', () => {
    expect(exitRawText({ description: ' [FORCE STOP] stop ' })).toBe('系統的原文（回報用）：[FORCE STOP] stop');
    expect(exitRawText({ description: null })).toBeNull();
    expect(exitRawText({ description: '' })).toBeNull();
    const view = describeRun(run({
      lostDetectedAtMs: at(14, 5, 0), lostFate: 'LOST_FORCE_STOP',
      lostExit: { reason: 13, timestamp: at(14, 0, 30), description: null, importance: 400, status: 0 },
    }), NOW);
    expect(view.details.join('\n')).not.toContain('系統的原文');
  });
});

describe('打開 App 的檢查（新欄位）', () => {
  it('寫出排著的是哪一個鬧鐘', () => {
    const log = buildLog(
      [run({ runId: 'p1', kind: 'pomodoro:focus', scheduledAtMs: at(13, 0, 0), triggerAtMs: at(13, 25, 0) })],
      [{ atMs: at(13, 10, 0), alarmPending: true, fate: 'STILL_SCHEDULED', activeRunId: 'p1' }],
      NOW,
    );
    const launch = log.find(e => e.type === 'launch');
    expect(launch?.type === 'launch' && launch.launch.details[0]).toBe('鬧鐘還排著，沒有被取消（專注計時・專注）');
  });

  it('響到一半 App 被關掉：要列出來、要警告', () => {
    const died: AlarmLaunch = { atMs: at(14, 5, 0), alarmPending: false, ringingDiedRunId: 'r1' };
    expect(launchWorthShowing(died)).toBe(true);
    expect(describeLaunch(died, NOW)).toMatchObject({
      warning: true,
      details: ['沒有在等的鬧鐘', '上次響到一半，App 被手機關掉，鈴聲跟著停了'],
    });
  });
});

describe('ringChannelView', () => {
  it('「專注計時時間到」開著而且會跳出來才算好', () => {
    expect(ringChannelView({ ringChannelEnabled: true, ringChannelImportance: 4 })).toEqual({ ok: true, text: '「專注計時時間到」會跳出來' });
    expect(ringChannelView({ ringChannelEnabled: true })).toMatchObject({ ok: true });
    expect(ringChannelView({ ringChannelEnabled: true, ringChannelImportance: 3 })).toEqual({ ok: false, text: '「專注計時時間到」這項通知沒有設成會跳出來' });
    expect(ringChannelView({ ringChannelEnabled: false, ringChannelImportance: 0 })).toEqual({ ok: false, text: '「專注計時時間到」這項通知被關掉了' });
  });
});

describe('describeAlarmSetupRecord（鬧鐘設定時的回答）', () => {
  it('沒做過設定：每一項都是還沒回答', () => {
    expect(describeAlarmSetupRecord(defaultAlarmSetupRecord(), NOW)).toEqual([
      '鬧鐘設定：還沒做完',
      '「自動啟動」：還沒回答',
      '「省電策略」：還沒回答',
      '「鎖定畫面顯示、後台彈出介面」：還沒回答',
    ]);
  });

  it('做完了、答了有／沒有、按鈕打開了哪一頁', () => {
    const record = defaultAlarmSetupRecord();
    record.doneAt = at(10, 0, 0);
    record.dismissedIssueHash = 'abc';
    record.xiaomiAnswers = {
      autostart: 'yes', battery: 'no', otherPermissions: null,
      opened: { autostart: 'xiaomiAutostart', battery: 'appDetails' },
    };
    expect(describeAlarmSetupRecord(record, NOW)).toEqual([
      '鬧鐘設定：10:00:00 做完',
      '開始前的提醒：按過「先這樣，照樣開始」',
      '「自動啟動」：有看到這個開關。已經打開小米的「自動啟動」頁。',
      '「省電策略」：沒有看到這個開關。沒能直接打開那一頁，改打開了 LifeSync 的「應用程式資訊」頁。',
      '「鎖定畫面顯示、後台彈出介面」：還沒回答',
    ]);
  });
});

describe('新的說明文字不出現英文（LifeSync、App 和系統的原文除外）', () => {
  it('各種紀錄', () => {
    const views = [
      describeRun(run({ firedAtMs: at(14, 1, 0), ringingMode: 'service', ringingFgsType: 'SYSTEM_EXEMPTED', notificationShown: false, notificationsEnabled: true }), NOW),
      describeRun(run({ firedAtMs: at(14, 1, 0), ringingMode: 'notification', ringingFallbackReason: 'start_foreground_failed', notificationShown: true }), NOW),
      describeRun(run({ kind: 'pomodoro:flowGuard', mode: 'guard', guardFiredCount: 1 }), NOW),
      describeRun(run({ exact: false, ringNowAtMs: at(14, 3, 0) }), NOW),
    ];
    for (const view of views) {
      for (const line of [view.title, view.headline, ...view.details]) {
        expect(line.replace(/LifeSync|App/g, '')).not.toMatch(/[A-Za-z]/);
      }
    }
    expect(POMODORO_BUSY_TEXT).not.toMatch(/[A-Za-z]/);
  });
});