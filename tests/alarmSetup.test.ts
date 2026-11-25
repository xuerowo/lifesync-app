// 手機版專注計時的鬧鐘設定（src/domain/alarmSetup.ts）：開始前檢查、設定步驟、紀錄
import { describe, expect, it } from 'vitest';
import {
  ALARM_SETUP_STORAGE_KEY, ALARM_SETUP_STEP_ORDER, INEXACT_ALARM_TEXT, TEST_RING_DELAY_MS,
  alarmSetupSteps, appNameOf, beforeStartDecision, defaultAlarmSetupRecord, dismissIssues, exactAlarmPageAvailable,
  isStepShown, isXiaomi, issueHash, issuesFromStatus, loadAlarmSetupRecord, markSetupDone, notificationFix,
  openedPageText, parseAlarmSetupRecord, preflightDecision, saveAlarmSetupRecord, serializeAlarmSetupRecord,
  withXiaomiAnswer, withXiaomiOpened,
} from '../src/domain/alarmSetup.ts';
import type { AlarmIssue, AlarmSetupStatus, AlarmSetupStepId, AlarmSetupStorage } from '../src/domain/alarmSetup.ts';
import type { PomodoroAlarmStatus } from '../src/platform/pomodoroAlarmPlugin.ts';

/** 全部都設好的新版手機程式 */
const good = (extra: Partial<AlarmSetupStatus> = {}): AlarmSetupStatus => ({
  sdkInt: 36,
  manufacturer: 'Google',
  model: 'Pixel',
  appId: 'com.lifesync.app',
  notificationPermission: 'granted',
  notificationsEnabled: true,
  alarmChannelEnabled: true,
  alarmChannelImportance: 4,
  countdownChannelEnabled: true,
  canScheduleExactAlarms: true,
  ignoringBatteryOptimizations: true,
  canUseFullScreenIntent: true,
  ringChannelImportance: 4,
  ringChannelLockscreenVisibility: 1,
  ringChannelEnabled: true,
  alarmVolume: 5,
  alarmVolumeMax: 7,
  ...extra,
});

/** 舊版手機程式（沒有階段 4 的欄位） */
const legacy = (extra: Partial<AlarmSetupStatus> = {}): AlarmSetupStatus => {
  const s = good(extra);
  for (const key of ['canUseFullScreenIntent', 'ringChannelImportance', 'ringChannelLockscreenVisibility', 'ringChannelEnabled', 'alarmVolume', 'alarmVolumeMax'] as const) {
    if (!(key in extra)) delete s[key];
  }
  return s;
};

const ids = (issues: AlarmIssue[]) => issues.map(i => i.id);
const stepIds = (status: AlarmSetupStatus, xiaomi: boolean): AlarmSetupStepId[] =>
  alarmSetupSteps({ status, xiaomi }).map(s => s.id);

const memoryStorage = (initial: Record<string, string> = {}): AlarmSetupStorage & { data: Record<string, string> } => {
  const data = { ...initial };
  return {
    data,
    getItem: key => (key in data ? data[key] : null),
    setItem: (key, value) => { data[key] = value; },
  };
};

describe('issuesFromStatus', () => {
  it('全部設好時沒有問題', () => {
    expect(issuesFromStatus(good())).toEqual([]);
  });

  it('外掛現在的狀態型別也能直接傳進來', () => {
    const plugin: PomodoroAlarmStatus = {
      sdkInt: 34, manufacturer: 'Xiaomi', model: '23127PN0CC', appId: 'com.lifesync.app', notificationPermission: 'granted',
      notificationsEnabled: true, alarmChannelEnabled: true, countdownChannelEnabled: true, canScheduleExactAlarms: true,
      ignoringBatteryOptimizations: false, canUseFullScreenIntent: true, ringChannelEnabled: true, ringChannelImportance: 4,
      ringChannelLockscreenVisibility: 1, alarmVolume: 5, alarmVolumeMax: 7, debugForceInexact: false,
    };
    expect(issuesFromStatus(plugin)).toEqual([]);
  });

  it('通知沒開是 warn；還沒問過就跳出詢問，拒絕過就開設定頁', () => {
    const asked = issuesFromStatus(good({ notificationsEnabled: false, notificationPermission: 'prompt' }));
    expect(ids(asked)).toEqual(['notificationsOff']);
    expect(asked[0].severity).toBe('warn');
    expect(asked[0].fix?.action).toEqual({ kind: 'requestNotificationPermission' });
    expect(issuesFromStatus(good({ notificationsEnabled: false, notificationPermission: 'prompt-with-rationale' }))[0].fix?.action)
      .toEqual({ kind: 'requestNotificationPermission' });
    const denied = issuesFromStatus(good({ notificationsEnabled: false, notificationPermission: 'denied' }));
    expect(denied[0].fix?.action).toEqual({ kind: 'openSettings', page: 'notifications' });
    // 有權限但用戶在設定裡關掉通知
    expect(issuesFromStatus(good({ notificationsEnabled: false }))[0].fix?.action).toEqual({ kind: 'openSettings', page: 'notifications' });
  });

  it('鈴聲那項通知的重要性低於「高」是 warn，打開那項通知的設定', () => {
    for (const importance of [1, 2, 3]) {
      const issues = issuesFromStatus(good({ ringChannelImportance: importance }));
      expect(ids(issues)).toEqual(['ringChannelNotHigh']);
      expect(issues[0].severity).toBe('warn');
      expect(issues[0].fix?.action).toEqual({ kind: 'openSettings', page: 'ringChannel' });
    }
    expect(issuesFromStatus(good({ ringChannelImportance: 5 }))).toEqual([]);
  });

  it('鈴聲那項通知被關掉只報一項（不另外說不會跳出來）', () => {
    expect(ids(issuesFromStatus(good({ ringChannelEnabled: false, ringChannelImportance: 0 })))).toEqual(['ringChannelOff']);
    expect(ids(issuesFromStatus(good({ ringChannelImportance: 0 })))).toEqual(['ringChannelOff']);
    expect(ids(issuesFromStatus(good({ ringChannelEnabled: false })))).toEqual(['ringChannelOff']);
    expect(ids(issuesFromStatus(good({ ringChannelEnabled: false, ringChannelLockscreenVisibility: -1 })))).toEqual(['ringChannelOff']);
  });

  it('鎖定畫面完全不顯示是 warn；隱藏內容、沒有特別設定都不算', () => {
    expect(ids(issuesFromStatus(good({ ringChannelLockscreenVisibility: -1 })))).toEqual(['ringChannelLockscreenHidden']);
    expect(issuesFromStatus(good({ ringChannelLockscreenVisibility: 0 }))).toEqual([]);
    expect(issuesFromStatus(good({ ringChannelLockscreenVisibility: -1000 }))).toEqual([]);
    expect(ids(issuesFromStatus(good({ ringChannelImportance: 3, ringChannelLockscreenVisibility: -1 }))))
      .toEqual(['ringChannelNotHigh', 'ringChannelLockscreenHidden']);
  });

  it('不能排準時鬧鐘是 warn；只有 Android 12 有按鈕', () => {
    const issues = issuesFromStatus(good({ canScheduleExactAlarms: false, sdkInt: 31 }));
    expect(ids(issues)).toEqual(['exactAlarmNotAllowed']);
    expect(issues[0].severity).toBe('warn');
    expect(issues[0].text).toBe(INEXACT_ALARM_TEXT);
    expect(issues[0].fix?.action).toEqual({ kind: 'openSettings', page: 'exactAlarm' });
    expect(issuesFromStatus(good({ canScheduleExactAlarms: false, sdkInt: 32 }))[0].fix).not.toBeNull();
    expect(issuesFromStatus(good({ canScheduleExactAlarms: false, sdkInt: 33 }))[0].fix).toBeNull();
    expect(issuesFromStatus(good({ canScheduleExactAlarms: false, sdkInt: 36 }))[0].fix).toBeNull();
    expect(exactAlarmPageAvailable(30)).toBe(false);
  });

  it('鬧鐘音量是 0 是 warn，沒有按鈕（文字裡說怎麼調）', () => {
    const issues = issuesFromStatus(good({ alarmVolume: 0 }));
    expect(ids(issues)).toEqual(['alarmVolumeZero']);
    expect(issues[0].severity).toBe('warn');
    expect(issues[0].fix).toBeNull();
    expect(issues[0].text).toContain('音量鍵');
    expect(issuesFromStatus(good({ alarmVolume: 1 }))).toEqual([]);
    // 最大值也是 0（手機沒有鬧鐘音量）不算
    expect(issuesFromStatus(good({ alarmVolume: 0, alarmVolumeMax: 0 }))).toEqual([]);
  });

  it('沒有全螢幕權限只是 info', () => {
    const issues = issuesFromStatus(good({ canUseFullScreenIntent: false }));
    expect(ids(issues)).toEqual(['fullScreenNotAllowed']);
    expect(issues[0].severity).toBe('info');
    expect(issues[0].fix?.action).toEqual({ kind: 'openSettings', page: 'fullScreenIntent' });
  });

  it('每個問題都指到處理它的那一步', () => {
    const issues = issuesFromStatus(good({
      notificationsEnabled: false, ringChannelImportance: 2, ringChannelLockscreenVisibility: -1,
      canScheduleExactAlarms: false, alarmVolume: 0, canUseFullScreenIntent: false,
    }));
    expect(issues.map(i => [i.id, i.stepId])).toEqual([
      ['notificationsOff', 'notifications'],
      ['ringChannelNotHigh', 'ringChannel'],
      ['ringChannelLockscreenHidden', 'ringChannel'],
      ['exactAlarmNotAllowed', 'exactAlarm'],
      ['alarmVolumeZero', 'alarmVolume'],
      ['fullScreenNotAllowed', 'fullScreen'],
    ]);
    // warn 在前、info 在後
    expect(issues.map(i => i.severity)).toEqual(['warn', 'warn', 'warn', 'warn', 'warn', 'info']);
  });

  it('舊版手機程式沒有新欄位：不發出假的警告', () => {
    expect(issuesFromStatus(legacy())).toEqual([]);
    // 舊欄位（階段 0 的鈴聲頻道）就算很糟也不看
    expect(issuesFromStatus(legacy({ alarmChannelEnabled: false, alarmChannelImportance: 0 }))).toEqual([]);
    // 舊版本來就有的欄位照樣檢查
    expect(ids(issuesFromStatus(legacy({ notificationsEnabled: false, canScheduleExactAlarms: false }))))
      .toEqual(['notificationsOff', 'exactAlarmNotAllowed']);
    // 只有一部分新欄位
    expect(issuesFromStatus(legacy({ alarmVolume: 3 }))).toEqual([]);
    expect(issuesFromStatus(legacy({ ringChannelLockscreenVisibility: 1 }))).toEqual([]);
  });

  it('使用者看到的文字不出現術語', () => {
    const issues = issuesFromStatus(good({
      notificationsEnabled: false, ringChannelImportance: 2, ringChannelLockscreenVisibility: -1,
      canScheduleExactAlarms: false, alarmVolume: 0, canUseFullScreenIntent: false, sdkInt: 31,
    }));
    const steps = alarmSetupSteps({ status: good({ canScheduleExactAlarms: false, canUseFullScreenIntent: false, alarmVolume: 0, ignoringBatteryOptimizations: false }), xiaomi: true });
    const texts = [
      ...issues.flatMap(i => [i.title, i.text, i.fix?.label ?? '']),
      ...steps.flatMap(s => [s.title, ...s.explanation, s.button?.label ?? '', s.question ?? '', ...s.fallback]),
    ].join('\n');
    expect(texts).not.toMatch(/頻道|前景服務|intent|channel|service|importance|權重/i);
  });
});

describe('isXiaomi', () => {
  it('小米、紅米、POCO 都算，不分大小寫', () => {
    expect(isXiaomi('Xiaomi')).toBe(true);
    expect(isXiaomi('XIAOMI')).toBe(true);
    expect(isXiaomi('Redmi')).toBe(true);
    expect(isXiaomi('POCO')).toBe(true);
    expect(isXiaomi('Google')).toBe(false);
    expect(isXiaomi('samsung')).toBe(false);
    expect(isXiaomi('')).toBe(false);
    expect(isXiaomi(null)).toBe(false);
    expect(isXiaomi(undefined)).toBe(false);
  });

  it('廠牌名稱也看', () => {
    expect(isXiaomi('Unknown', 'Redmi')).toBe(true);
    expect(isXiaomi('Google', 'google')).toBe(false);
    expect(isXiaomi('Google', null)).toBe(false);
  });

  it('測試版的手動切換蓋過廠牌', () => {
    expect(isXiaomi('Google', undefined, true)).toBe(true);
    expect(isXiaomi('Xiaomi', 'Xiaomi', false)).toBe(false);
    expect(isXiaomi('Xiaomi', undefined, null)).toBe(true);
  });
});

describe('appNameOf', () => {
  it('測試版叫 LifeSync 測試版', () => {
    expect(appNameOf('com.lifesync.app.test')).toBe('LifeSync 測試版');
    expect(appNameOf('com.lifesync.app')).toBe('LifeSync');
    expect(appNameOf(undefined)).toBe('LifeSync');
  });
});

describe('alarmSetupSteps', () => {
  it('一般手機、全部設好：通知、鈴聲通知、試一次鈴聲', () => {
    expect(stepIds(good(), false)).toEqual(['notifications', 'ringChannel', 'testRing']);
  });

  it('小米：多了自動啟動、省電策略、鎖定在最近使用、其他權限（可以不做）', () => {
    expect(stepIds(good(), true)).toEqual([
      'notifications', 'ringChannel', 'xiaomiAutostart', 'battery', 'xiaomiRecents', 'xiaomiOtherPermissions', 'testRing',
    ]);
    const steps = alarmSetupSteps({ status: good(), xiaomi: true });
    expect(steps.map(s => s.number)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(steps.find(s => s.id === 'xiaomiOtherPermissions')?.optional).toBe(true);
    expect(steps.find(s => s.id === 'xiaomiAutostart')?.optional).toBe(false);
  });

  it('有狀況時才出現的步驟：準時鬧鐘、全螢幕、鬧鐘音量、一般手機的省電', () => {
    const status = good({ canScheduleExactAlarms: false, canUseFullScreenIntent: false, alarmVolume: 0, ignoringBatteryOptimizations: false });
    expect(stepIds(status, false)).toEqual(['notifications', 'ringChannel', 'exactAlarm', 'fullScreen', 'alarmVolume', 'battery', 'testRing']);
    expect(ALARM_SETUP_STEP_ORDER).toHaveLength(10);
  });

  it('舊版手機程式：不顯示鈴聲通知那一步（沒有資料，也開不了那頁），全螢幕、音量也不顯示', () => {
    expect(stepIds(legacy(), false)).toEqual(['notifications', 'testRing']);
    expect(isStepShown('ringChannel', { status: legacy(), xiaomi: false })).toBe(false);
    expect(isStepShown('fullScreen', { status: legacy(), xiaomi: false })).toBe(false);
    expect(isStepShown('alarmVolume', { status: legacy(), xiaomi: false })).toBe(false);
  });

  it('看起來設好了沒', () => {
    const find = (status: AlarmSetupStatus, id: AlarmSetupStepId, xiaomi = false) =>
      alarmSetupSteps({ status, xiaomi }, [id])[0];
    expect(find(good(), 'notifications').looksDone).toBe(true);
    expect(find(good(), 'notifications').statusText).toBe('看起來已經設好');
    expect(find(good({ notificationsEnabled: false }), 'notifications').looksDone).toBe(false);
    expect(find(good({ notificationsEnabled: false }), 'notifications').statusText).toBe('還沒設好');
    expect(find(good(), 'ringChannel').looksDone).toBe(true);
    expect(find(good({ ringChannelImportance: 3 }), 'ringChannel').looksDone).toBe(false);
    expect(find(good({ ringChannelLockscreenVisibility: -1 }), 'ringChannel').looksDone).toBe(false);
    expect(find(good({ ringChannelEnabled: false }), 'ringChannel').looksDone).toBe(false);
    expect(find(legacy(), 'ringChannel').looksDone).toBeNull();
    expect(find(good(), 'fullScreen').looksDone).toBe(true);
    expect(find(good({ canUseFullScreenIntent: false }), 'fullScreen').looksDone).toBe(false);
    expect(find(legacy(), 'fullScreen').looksDone).toBeNull();
    expect(find(good({ alarmVolume: 0 }), 'alarmVolume').looksDone).toBe(false);
    expect(find(good(), 'alarmVolume').looksDone).toBe(true);
    // 小米的自動啟動、鎖定在最近使用、其他權限看不出來
    for (const id of ['xiaomiAutostart', 'xiaomiRecents', 'xiaomiOtherPermissions', 'testRing'] as const) {
      expect(find(good(), id, true).looksDone).toBeNull();
      expect(find(good(), id, true).statusText).toBeNull();
    }
  });

  it('省電：小米設好時說「看起來已經設好」，沒設好時不說「還沒設好」（P15）', () => {
    const xiaomiDone = alarmSetupSteps({ status: good({ ignoringBatteryOptimizations: true }), xiaomi: true }, ['battery'])[0];
    expect(xiaomiDone.looksDone).toBe(true);
    expect(xiaomiDone.statusText).toBe('看起來已經設好');
    const xiaomiUnknown = alarmSetupSteps({ status: good({ ignoringBatteryOptimizations: false }), xiaomi: true }, ['battery'])[0];
    expect(xiaomiUnknown.looksDone).toBeNull();
    expect(xiaomiUnknown.statusText).toBeNull();
    expect(xiaomiUnknown.button?.action).toEqual({ kind: 'openSettings', page: 'xiaomiBattery' });
    // 一般手機打開系統的詢問視窗，看得出來就照實說
    const other = alarmSetupSteps({ status: good({ ignoringBatteryOptimizations: false }), xiaomi: false }, ['battery'])[0];
    expect(other.looksDone).toBe(false);
    expect(other.button?.action).toEqual({ kind: 'openSettings', page: 'batteryOptimization' });
    expect(other.question).toBeNull();
  });

  it('給了 keepIds：狀態變了步驟也不會消失，只更新看起來設好了沒', () => {
    const before = alarmSetupSteps({ status: good({ canUseFullScreenIntent: false }), xiaomi: false });
    const keep = before.map(s => s.id);
    expect(keep).toContain('fullScreen');
    const after = alarmSetupSteps({ status: good({ canUseFullScreenIntent: true }), xiaomi: false }, keep);
    expect(after.map(s => s.id)).toEqual(keep);
    expect(after.find(s => s.id === 'fullScreen')?.looksDone).toBe(true);
  });

  it('小米的步驟：按鈕打開哪一頁、回來問什麼、答案記在哪、答「沒有」的說明', () => {
    const steps = alarmSetupSteps({ status: good({ appId: 'com.lifesync.app.test' }), xiaomi: true });
    const byId = Object.fromEntries(steps.map(s => [s.id, s]));
    expect(byId.xiaomiAutostart.button?.action).toEqual({ kind: 'openSettings', page: 'xiaomiAutostart' });
    expect(byId.xiaomiAutostart.question).toBe('有看到這個開關嗎？');
    expect(byId.xiaomiAutostart.answerKey).toBe('autostart');
    expect(byId.xiaomiAutostart.fallback.join('')).toContain('自動啟動');
    expect(byId.battery.answerKey).toBe('battery');
    expect(byId.battery.fallback.join('')).toContain('無限制');
    expect(byId.xiaomiOtherPermissions.button?.action).toEqual({ kind: 'openSettings', page: 'xiaomiOtherPermissions' });
    expect(byId.xiaomiOtherPermissions.answerKey).toBe('otherPermissions');
    expect(byId.xiaomiOtherPermissions.fallback.join('')).toMatch(/鎖定畫面顯示[\s\S]*後台彈出介面/);
    // 鎖定在最近使用沒有設定頁，也不記答案，但答「沒有」時有說明
    expect(byId.xiaomiRecents.button).toBeNull();
    expect(byId.xiaomiRecents.answerKey).toBeNull();
    expect(byId.xiaomiRecents.question).not.toBeNull();
    expect(byId.xiaomiRecents.explanation.join('')).toContain('鎖頭');
    expect(byId.xiaomiRecents.fallback.length).toBeGreaterThan(0);
    // 測試版用測試版的名稱
    expect(byId.xiaomiAutostart.explanation.join('')).toContain('LifeSync 測試版');
    expect(byId.xiaomiRecents.title).toContain('LifeSync 測試版');
  });

  it('通知那一步：還沒問過是「允許通知」，拒絕過是打開通知設定', () => {
    const prompt = alarmSetupSteps({ status: good({ notificationsEnabled: false, notificationPermission: 'prompt' }), xiaomi: false })[0];
    expect(prompt.button).toEqual({ label: '允許通知', action: { kind: 'requestNotificationPermission' } });
    const denied = alarmSetupSteps({ status: good({ notificationsEnabled: false, notificationPermission: 'denied' }), xiaomi: false })[0];
    expect(denied.button?.action).toEqual({ kind: 'openSettings', page: 'notifications' });
    expect(notificationFix({ notificationPermission: 'granted' }).label).toBe('打開通知設定');
  });

  it('準時鬧鐘那一步：Android 12 有按鈕，13 以上只有說明', () => {
    const a12 = alarmSetupSteps({ status: good({ canScheduleExactAlarms: false, sdkInt: 32 }), xiaomi: false }, ['exactAlarm'])[0];
    expect(a12.button?.action).toEqual({ kind: 'openSettings', page: 'exactAlarm' });
    expect(a12.explanation[0]).toBe(INEXACT_ALARM_TEXT);
    const a14 = alarmSetupSteps({ status: good({ canScheduleExactAlarms: false, sdkInt: 34 }), xiaomi: false }, ['exactAlarm'])[0];
    expect(a14.button).toBeNull();
  });

  it('試一次鈴聲：10 秒後響', () => {
    const test = alarmSetupSteps({ status: good(), xiaomi: false }).at(-1);
    expect(test?.id).toBe('testRing');
    expect(test?.button?.action).toEqual({ kind: 'testRing', delayMs: 10_000 });
    expect(TEST_RING_DELAY_MS).toBe(10_000);
  });
});

describe('openedPageText', () => {
  it('打開的就是想開的那頁', () => {
    expect(openedPageText('xiaomiAutostart', 'xiaomiAutostart')).toBe('已經打開小米的「自動啟動」頁。');
    expect(openedPageText('notifications')).toBe('已經打開 LifeSync 的通知設定。');
  });

  it('改開了別頁時說清楚', () => {
    expect(openedPageText('appDetails', 'xiaomiAutostart')).toBe('沒能直接打開那一頁，改打開了 LifeSync 的「應用程式資訊」頁。');
    expect(openedPageText('notifications', 'ringChannel')).toContain('專注計時時間到');
    expect(openedPageText('somethingNew', 'xiaomiBattery')).toBe('已經打開設定頁。');
  });
});

describe('issueHash／preflightDecision', () => {
  const warns = issuesFromStatus(good({ notificationsEnabled: false, alarmVolume: 0 }));
  const infoOnly = issuesFromStatus(good({ canUseFullScreenIntent: false }));

  it('只看 warn，順序不影響', () => {
    expect(issueHash(warns)).toBe('alarmVolumeZero,notificationsOff');
    expect(issueHash([...warns].reverse())).toBe('alarmVolumeZero,notificationsOff');
    expect(issueHash(infoOnly)).toBe('');
    expect(issueHash([])).toBe('');
  });

  it('沒有 warn 就直接開始（只有 info 也不擋）', () => {
    expect(preflightDecision([], null)).toBe('start');
    expect(preflightDecision(infoOnly, null)).toBe('start');
  });

  it('有沒答過的 warn 就跳出檢查', () => {
    expect(preflightDecision(warns, null)).toBe('showSheet');
    expect(preflightDecision(warns, undefined)).toBe('showSheet');
    expect(preflightDecision(warns, '')).toBe('showSheet');
    expect(preflightDecision(warns, 'notificationsOff')).toBe('showSheet');
  });

  it('上次說「照樣開始」的同一組（或其中幾項）就直接開始', () => {
    expect(preflightDecision(warns, issueHash(warns))).toBe('start');
    expect(preflightDecision(issuesFromStatus(good({ alarmVolume: 0 })), issueHash(warns))).toBe('start');
    // 多了一項新的 warn 就再問
    const more = issuesFromStatus(good({ notificationsEnabled: false, alarmVolume: 0, canScheduleExactAlarms: false }));
    expect(preflightDecision(more, issueHash(warns))).toBe('showSheet');
  });

  it('第一次開始先帶完整設定，做完後才看檢查', () => {
    const record = defaultAlarmSetupRecord();
    expect(beforeStartDecision(record, [])).toBe('fullSetup');
    const done = markSetupDone(record, 1000);
    expect(beforeStartDecision(done, [])).toBe('start');
    expect(beforeStartDecision(done, warns)).toBe('showSheet');
    expect(beforeStartDecision(dismissIssues(done, warns), warns)).toBe('start');
  });
});

describe('lifesyncAlarmSetup 紀錄', () => {
  it('預設值', () => {
    expect(defaultAlarmSetupRecord()).toEqual({
      v: 1, doneAt: null, dismissedIssueHash: null,
      xiaomiAnswers: { autostart: null, battery: null, otherPermissions: null, opened: {} },
    });
    expect(ALARM_SETUP_STORAGE_KEY).toBe('lifesyncAlarmSetup');
  });

  it('存了再讀回來一樣', () => {
    let record = markSetupDone(defaultAlarmSetupRecord(), 1_764_000_000_000);
    record = dismissIssues(record, issuesFromStatus(good({ alarmVolume: 0 })));
    record = withXiaomiOpened(record, 'autostart', 'xiaomiAutostart');
    record = withXiaomiAnswer(record, 'autostart', 'yes');
    record = withXiaomiOpened(record, 'battery', 'appDetails');
    record = withXiaomiAnswer(record, 'battery', 'no');
    const storage = memoryStorage();
    expect(saveAlarmSetupRecord(storage, record)).toBe(true);
    expect(JSON.parse(storage.data[ALARM_SETUP_STORAGE_KEY])).toEqual({
      v: 1, doneAt: 1_764_000_000_000, dismissedIssueHash: 'alarmVolumeZero',
      xiaomiAnswers: { autostart: 'yes', battery: 'no', otherPermissions: null, opened: { autostart: 'xiaomiAutostart', battery: 'appDetails' } },
    });
    expect(loadAlarmSetupRecord(storage)).toEqual(record);
    expect(parseAlarmSetupRecord(serializeAlarmSetupRecord(record))).toEqual(record);
  });

  it('改紀錄的小工具不改原本的物件', () => {
    const record = defaultAlarmSetupRecord();
    const next = withXiaomiOpened(withXiaomiAnswer(record, 'otherPermissions', 'yes'), 'otherPermissions', 'xiaomiOtherPermissions');
    expect(record).toEqual(defaultAlarmSetupRecord());
    expect(next.xiaomiAnswers.otherPermissions).toBe('yes');
    expect(next.xiaomiAnswers.opened.otherPermissions).toBe('xiaomiOtherPermissions');
  });

  it('沒有、不是 JSON、版本不對：預設值', () => {
    for (const raw of [null, undefined, '', '{', 'null', '[]', '"text"', '42', '{"v":2,"doneAt":5}', '{"doneAt":5}']) {
      expect(parseAlarmSetupRecord(raw)).toEqual(defaultAlarmSetupRecord());
    }
    expect(loadAlarmSetupRecord(memoryStorage())).toEqual(defaultAlarmSetupRecord());
    expect(loadAlarmSetupRecord(memoryStorage({ [ALARM_SETUP_STORAGE_KEY]: 'not json' }))).toEqual(defaultAlarmSetupRecord());
  });

  it('個別欄位壞掉只換那一欄', () => {
    const record = parseAlarmSetupRecord(JSON.stringify({
      v: 1,
      doneAt: 'yesterday',
      dismissedIssueHash: 7,
      xiaomiAnswers: { autostart: 'yes', battery: 'maybe', otherPermissions: true, opened: { autostart: 'xiaomiAutostart', battery: 3, otherPermissions: '' } },
    }));
    expect(record).toEqual({
      v: 1, doneAt: null, dismissedIssueHash: null,
      xiaomiAnswers: { autostart: 'yes', battery: null, otherPermissions: null, opened: { autostart: 'xiaomiAutostart' } },
    });
    expect(parseAlarmSetupRecord('{"v":1,"doneAt":5,"xiaomiAnswers":"x"}')).toEqual({ ...defaultAlarmSetupRecord(), doneAt: 5 });
    expect(parseAlarmSetupRecord('{"v":1,"doneAt":5,"xiaomiAnswers":{"opened":[]}}')).toEqual({ ...defaultAlarmSetupRecord(), doneAt: 5 });
  });

  it('storage 本身出錯也不丟錯誤', () => {
    const broken: AlarmSetupStorage = {
      getItem: () => { throw new Error('blocked'); },
      setItem: () => { throw new Error('quota'); },
    };
    expect(loadAlarmSetupRecord(broken)).toEqual(defaultAlarmSetupRecord());
    expect(saveAlarmSetupRecord(broken, defaultAlarmSetupRecord())).toBe(false);
  });
});
