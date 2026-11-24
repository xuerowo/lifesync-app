// 鬧鐘小測試（src/platform/alarmTest.ts）的判斷和顯示文字
import { describe, expect, it } from 'vitest';
import {
  ALARM_TEST_KINDS, buildLog, delayText, describeLaunch, describeRun, exitReasonText, formatRemaining, formatWhen,
  isTestAppId, launchWorthShowing, notificationPermissionView, ringDelaySeconds,
} from '../src/platform/alarmTest.ts';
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
      '測試的鬧鐘還排著，沒有被取消',
      'App 上次結束的原因：從「最近使用的 App」被滑掉或清除，系統把它關掉（14:00:20）',
    ]);
  });

  it('沒響（強制停止、重開機、沒送到）要警告；強制停止只在系統紀錄也這麼說時才說死', () => {
    expect(describeLaunch(launch({ fate: 'LOST_FORCE_STOP' }), NOW)).toMatchObject({
      warning: true,
      details: ['測試的鬧鐘沒有響：鬧鐘被系統取消了（通常是 App 被強制停止，或被手機的清理功能停掉）'],
    });
    expect(describeLaunch(launch({ fate: 'LOST_FORCE_STOP', confirmedByExitReason: true }), NOW).details[0])
      .toBe('測試的鬧鐘沒有響：App 被「強制停止」，鬧鐘被系統取消了');
    expect(describeLaunch(launch({ fate: 'NOT_DELIVERED', alarmPending: true }), NOW).details[0]).toContain('系統沒有讓 LifeSync 響鈴');
    const reboot = describeLaunch(launch({ fate: 'LOST_REBOOT', bootCount: 9, previousBootCount: 8 }), NOW);
    expect(reboot.warning).toBe(true);
    // 已經說了重開機，不再重複一行
    expect(reboot.details).toEqual(['測試的鬧鐘沒有響：手機重新開機過，鬧鐘被系統清掉了']);
  });

  it('沒有在等的鬧鐘時也報重開機', () => {
    expect(describeLaunch(launch({ bootCount: 9, previousBootCount: 8 }), NOW).details).toEqual([
      '沒有在等的測試鬧鐘',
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
