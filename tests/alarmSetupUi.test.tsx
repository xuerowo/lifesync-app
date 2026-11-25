// 手機版的鬧鐘設定畫面（第 4 階段計畫 P10–P13、WP6）：設定面板 AlarmSetupSheet、開始前檢查 useAlarmPreflight、
// 設定頁的 PhoneAlarmCard、番茄鐘「被強制停止」的說明。手機功能一律用假的 port（不碰外掛）。
// 電腦版：beforeStart 直接開始、不載入外掛；番茄鐘的說明還是原本那一句（設定頁的快照在 newSyncUi.test.tsx）。
import { act, useEffect } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ComponentProps } from 'react';

const env = vi.hoisted(() => ({
  platform: 'electron' as 'electron' | 'capacitor' | 'browser',
  /** 真的外掛、真的 port 有沒有被載入 */
  pluginLoaded: false,
  portLoaded: false,
}));

vi.mock('../src/platform/detect.ts', () => ({ detectPlatform: () => env.platform }));
vi.mock('../src/platform/pomodoroAlarmPlugin.ts', () => {
  env.pluginLoaded = true;
  return { PomodoroAlarm: {} };
});
// 番茄鐘畫面裡和這裡無關、又需要瀏覽器的部分
vi.mock('../src/components/Pomodoro/PomodoroSummary.tsx', () => ({ default: () => null }));
vi.mock('../src/components/Pomodoro/PomodoroHistory.tsx', () => ({ default: () => null }));
vi.mock('../src/platform/alarmSetupPort.ts', () => {
  env.portLoaded = true;
  return { alarmSetupPort: {} };
});

import { useAlarmPreflight } from '../src/hooks/useAlarmPreflight.ts';
import type { AlarmPreflight, UseAlarmPreflightOptions } from '../src/hooks/useAlarmPreflight.ts';
import AlarmSetupSheet from '../src/components/Pomodoro/AlarmSetupSheet.tsx';
import PhoneAlarmCard from '../src/components/Settings/PhoneAlarmCard.tsx';
import Pomodoro from '../src/components/Pomodoro/Pomodoro.tsx';
import { AppDataContext } from '../src/contexts/useAppData.ts';
import type { AppDataContextValue } from '../src/contexts/useAppData.ts';
import { createDefaultData } from '../src/shared/defaultData.ts';
import {
  ALARM_SETUP_STORAGE_KEY,
  INEXACT_ALARM_TEXT,
  PREFLIGHT_TEXTS,
  SETUP_TEXTS,
  VOLUME_HOW_TO,
  defaultAlarmSetupRecord,
  parseAlarmSetupRecord,
  serializeAlarmSetupRecord,
} from '../src/domain/alarmSetup.ts';
import type { AlarmSetupPage, AlarmSetupRecord, AlarmSetupStatus } from '../src/domain/alarmSetup.ts';
import { DESKTOP_STOP_NOTICE, stopNoticeText } from '../src/domain/pomodoroNative.ts';
import { POMODORO_STOP_NOTICE_KEY, loadStopNotice, parseStopNotice, stopNoticeForPause } from '../src/domain/pomodoroStopNotice.ts';
import type { AlarmSetupPort, TestRingResult } from '../src/platform/alarmSetupPort.ts';
import type { PomodoroEvent } from '../src/types/data.ts';
import { click, findElement, installFakeDomGlobals, mountFake } from './fakeDom.ts';
import type { FakeElement, Mounted } from './fakeDom.ts';

// ---- 假的手機 ----

const okStatus = (patch: Partial<AlarmSetupStatus> = {}): AlarmSetupStatus => ({
  sdkInt: 36,
  manufacturer: 'Google',
  appId: 'com.lifesync.app.test',
  notificationPermission: 'granted',
  notificationsEnabled: true,
  canScheduleExactAlarms: true,
  ignoringBatteryOptimizations: true,
  canUseFullScreenIntent: true,
  ringChannelEnabled: true,
  ringChannelImportance: 4,
  ringChannelLockscreenVisibility: 1,
  alarmVolume: 5,
  alarmVolumeMax: 7,
  ...patch,
});

interface FakePhone {
  port: AlarmSetupPort;
  setStatus: (status: AlarmSetupStatus) => void;
  resume: () => void;
  getStatus: ReturnType<typeof vi.fn>;
  openSettings: ReturnType<typeof vi.fn>;
  scheduleTestRing: ReturnType<typeof vi.fn>;
  requestNotificationPermission: ReturnType<typeof vi.fn>;
}

function fakePhone(
  initial: AlarmSetupStatus,
  { xiaomi = false, opened = (page: AlarmSetupPage) => page as string, testRing = { ok: true, triggerAtMs: 1 } as TestRingResult } = {},
): FakePhone {
  let status = initial;
  const listeners = new Set<() => void>();
  const getStatus = vi.fn(async () => status);
  const openSettings = vi.fn(async (page: AlarmSetupPage) => ({ opened: opened(page), candidatesTried: [opened(page)] }));
  const scheduleTestRing = vi.fn(async () => testRing);
  const requestNotificationPermission = vi.fn(async () => {
    status = { ...status, notificationPermission: 'granted', notificationsEnabled: true };
    return status;
  });
  return {
    port: {
      getStatus,
      requestNotificationPermission,
      openSettings,
      scheduleTestRing,
      isXiaomi: () => xiaomi,
      onResume: listener => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
    setStatus: next => { status = next; },
    resume: () => listeners.forEach(l => l()),
    getStatus,
    openSettings,
    scheduleTestRing,
    requestNotificationPermission,
  };
}

const memoryStorage = (initial: Record<string, string> = {}) => {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => { map.set(k, String(v)); },
    removeItem: (k: string) => { map.delete(k); },
    map,
  };
};

const doneRecord = (patch: Partial<AlarmSetupRecord> = {}): string =>
  serializeAlarmSetupRecord({ ...defaultAlarmSetupRecord(), doneAt: 1000, ...patch });

const recordOf = (storage: ReturnType<typeof memoryStorage>) => parseAlarmSetupRecord(storage.getItem(ALARM_SETUP_STORAGE_KEY));

// ---- 畫面工具 ----

let mounts: Mounted[] = [];
beforeAll(() => installFakeDomGlobals(vi.stubGlobal));
afterAll(() => vi.unstubAllGlobals());
beforeEach(() => {
  env.platform = 'capacitor';
});
afterEach(() => {
  mounts.forEach(m => m.unmount());
  mounts = [];
  vi.useRealTimers();
});

const flush = () => act(async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
});

const textOf = (m: Mounted) => m.container.textContent;

const button = (m: Mounted, label: string): FakeElement => {
  const found = findElement(m.container, el => el.localName === 'button' && el.textContent.trim() === label);
  if (!found) throw new Error(`找不到按鈕「${label}」：${textOf(m)}`);
  return found;
};

const hasButton = (m: Mounted, label: string) =>
  findElement(m.container, el => el.localName === 'button' && el.textContent.trim() === label) != null;

/** 某一步（section）裡的按鈕 */
const buttonInStep = (m: Mounted, stepTitle: string, label: string): FakeElement => {
  const section = findElement(m.container, el => el.localName === 'section' && el.textContent.includes(stepTitle));
  if (!section) throw new Error(`找不到步驟「${stepTitle}」`);
  const found = findElement(section, el => el.localName === 'button' && el.textContent.trim() === label);
  if (!found) throw new Error(`步驟「${stepTitle}」裡找不到按鈕「${label}」`);
  return found;
};

const stepText = (m: Mounted, stepTitle: string): string =>
  findElement(m.container, el => el.localName === 'section' && el.textContent.includes(stepTitle))?.textContent ?? '';

/** 掛上 useAlarmPreflight，畫一個「開始專注」按鈕和面板 */
function mountPreflight(options: Partial<Omit<UseAlarmPreflightOptions, 'storage'>> & { phone?: FakePhone; storage: ReturnType<typeof memoryStorage> }) {
  const box: { current: AlarmPreflight | null } = { current: null };
  const start = vi.fn();
  const { phone, storage, ...rest } = options;
  const Probe = () => {
    const preflight = useAlarmPreflight({
      pomodoroIdle: true,
      loadPort: phone ? async () => phone.port : undefined,
      storage: () => storage,
      now: () => 5000,
      ...rest,
    });
    useEffect(() => { box.current = preflight; });
    return (
      <div>
        <button type="button" onClick={() => preflight.beforeStart(start)} disabled={preflight.checking}>開始專注</button>
        {preflight.sheet}
      </div>
    );
  };
  const m = mountFake(<Probe />);
  mounts.push(m);
  return { m, start, api: () => box.current as AlarmPreflight };
}

function mountSheet(props: Partial<Omit<ComponentProps<typeof AlarmSetupSheet>, 'storage' | 'port'>> & { phone: FakePhone; storage: ReturnType<typeof memoryStorage> }) {
  const onClose = vi.fn();
  const onStart = vi.fn();
  const { phone, storage, ...rest } = props;
  const m = mountFake(
    <AlarmSetupSheet
      mode="full"
      purpose="settings"
      port={phone.port}
      initialStatus={okStatus()}
      xiaomi={false}
      pomodoroIdle
      storage={storage}
      now={() => 7000}
      onClose={onClose}
      onStart={onStart}
      {...rest}
    />,
  );
  mounts.push(m);
  return { m, onClose, onStart };
}

// ---- 開始前檢查 ----

describe('按「開始專注」之前（Android）', () => {
  it('還沒做過設定 → 打開完整設定；按「設定好了，開始專注」記下完成時間並開始', async () => {
    const storage = memoryStorage();
    const phone = fakePhone(okStatus());
    const { m, start } = mountPreflight({ phone, storage });
    click(button(m, '開始專注'));
    await flush();
    expect(start).not.toHaveBeenCalled();
    expect(textOf(m)).toContain(SETUP_TEXTS.title);
    expect(textOf(m)).toContain(SETUP_TEXTS.intro);
    click(button(m, '設定好了，開始專注'));
    expect(start).toHaveBeenCalledTimes(1);
    expect(recordOf(storage).doneAt).toBe(5000);
    expect(textOf(m)).not.toContain(SETUP_TEXTS.title);
  });

  it('還沒做過設定，按「之後再說，先開始專注」：照樣開始，但不記完成（下次還會帶設定）', async () => {
    const storage = memoryStorage();
    const { m, start } = mountPreflight({ phone: fakePhone(okStatus()), storage });
    click(button(m, '開始專注'));
    await flush();
    click(button(m, '之後再說，先開始專注'));
    expect(start).toHaveBeenCalledTimes(1);
    expect(recordOf(storage).doneAt).toBeNull();
  });

  it('按 X（或返回鍵）只關掉面板，不開始', async () => {
    const storage = memoryStorage();
    const { m, start } = mountPreflight({ phone: fakePhone(okStatus()), storage });
    click(button(m, '開始專注'));
    await flush();
    const close = findElement(m.container, el => el.localName === 'button' && el.getAttribute('aria-label') === '關閉')!;
    click(close);
    expect(start).not.toHaveBeenCalled();
    expect(textOf(m)).not.toContain(SETUP_TEXTS.title);
  });

  it('做過設定、沒有問題 → 直接開始，不畫面板', async () => {
    const storage = memoryStorage({ [ALARM_SETUP_STORAGE_KEY]: doneRecord() });
    const { m, start } = mountPreflight({ phone: fakePhone(okStatus({ canUseFullScreenIntent: false })), storage });
    click(button(m, '開始專注'));
    await flush();
    // 只有 info（螢幕不會亮起來）不擋
    expect(start).toHaveBeenCalledTimes(1);
    expect(textOf(m)).not.toContain(PREFLIGHT_TEXTS.title);
  });

  it('做過設定、有新的警告 → 精簡的檢查；「先這樣，照樣開始」記下這組問題並開始', async () => {
    const storage = memoryStorage({ [ALARM_SETUP_STORAGE_KEY]: doneRecord() });
    const phone = fakePhone(okStatus({ notificationsEnabled: false, notificationPermission: 'denied', alarmVolume: 0, canScheduleExactAlarms: false }));
    const { m, start } = mountPreflight({ phone, storage });
    click(button(m, '開始專注'));
    await flush();
    expect(start).not.toHaveBeenCalled();
    const text = textOf(m);
    expect(text).toContain(PREFLIGHT_TEXTS.title);
    expect(text).toContain('LifeSync 的通知沒有打開');
    expect(text).toContain('鬧鐘音量是 0');
    expect(text).toContain(VOLUME_HOW_TO);
    expect(text).toContain(INEXACT_ALARM_TEXT);
    // 通知有修正的按鈕；音量、Android 13 以上的準時鬧鐘沒有頁面可開，只有文字
    expect(hasButton(m, '打開通知設定')).toBe(true);
    expect(hasButton(m, '打開準時鬧鐘的設定')).toBe(false);
    click(button(m, PREFLIGHT_TEXTS.startAnyway));
    expect(start).toHaveBeenCalledTimes(1);
    expect(recordOf(storage).dismissedIssueHash).toBe('alarmVolumeZero,exactAlarmNotAllowed,notificationsOff');
  });

  it('上次說過「照樣開始」的同一組問題 → 直接開始', async () => {
    const storage = memoryStorage({ [ALARM_SETUP_STORAGE_KEY]: doneRecord({ dismissedIssueHash: 'alarmVolumeZero' }) });
    const { m, start } = mountPreflight({ phone: fakePhone(okStatus({ alarmVolume: 0 })), storage });
    click(button(m, '開始專注'));
    await flush();
    expect(start).toHaveBeenCalledTimes(1);
  });

  it('修好之後回到 App：重新檢查，沒有警告了 → 「都設好了」和「開始專注」', async () => {
    const storage = memoryStorage({ [ALARM_SETUP_STORAGE_KEY]: doneRecord() });
    const phone = fakePhone(okStatus({ ringChannelImportance: 3 }));
    const { m, start } = mountPreflight({ phone, storage });
    click(button(m, '開始專注'));
    await flush();
    click(button(m, '打開這項通知的設定'));
    await flush();
    expect(phone.openSettings).toHaveBeenCalledWith('ringChannel');
    expect(textOf(m)).toContain('已經打開「專注計時時間到」這項通知的設定。');
    phone.setStatus(okStatus());
    act(() => phone.resume());
    await flush();
    expect(textOf(m)).toContain(PREFLIGHT_TEXTS.allFixed);
    expect(hasButton(m, PREFLIGHT_TEXTS.startAnyway)).toBe(false);
    // 面板裡的「開始專注」（外面那顆是測試自己的）
    const buttons: FakeElement[] = [];
    const collect = (el: FakeElement) => {
      for (const c of el.childNodes) {
        if (!(c as FakeElement).localName) continue;
        const e = c as FakeElement;
        if (e.localName === 'button' && e.textContent.trim() === PREFLIGHT_TEXTS.start) buttons.push(e);
        collect(e);
      }
    };
    collect(m.container);
    expect(buttons).toHaveLength(2);
    click(buttons[1]);
    expect(start).toHaveBeenCalledTimes(1);
  });

  it('通知還沒問過 → 「允許通知」跳出系統詢問，答完馬上更新', async () => {
    const storage = memoryStorage({ [ALARM_SETUP_STORAGE_KEY]: doneRecord() });
    const phone = fakePhone(okStatus({ notificationsEnabled: false, notificationPermission: 'prompt' }));
    const { m } = mountPreflight({ phone, storage });
    click(button(m, '開始專注'));
    await flush();
    click(button(m, '允許通知'));
    await flush();
    expect(phone.requestNotificationPermission).toHaveBeenCalledTimes(1);
    expect(textOf(m)).toContain(PREFLIGHT_TEXTS.allFixed);
  });

  it('問不到手機（失敗）→ 直接開始', async () => {
    const storage = memoryStorage();
    const phone = fakePhone(okStatus());
    phone.getStatus.mockRejectedValue(new Error('boom'));
    const { m, start } = mountPreflight({ phone, storage });
    click(button(m, '開始專注'));
    await flush();
    expect(start).toHaveBeenCalledTimes(1);
    expect(textOf(m)).not.toContain(SETUP_TEXTS.title);
  });

  it('手機 3 秒沒回應 → 直接開始；問的途中按鈕先停用', async () => {
    vi.useFakeTimers();
    const storage = memoryStorage();
    const phone = fakePhone(okStatus());
    phone.getStatus.mockReturnValue(new Promise(() => {}));
    const { m, start } = mountPreflight({ phone, storage });
    click(button(m, '開始專注'));
    await flush();
    expect(button(m, '開始專注').getAttribute('disabled')).toBe('');
    // 停用中再按也不會多問一次
    expect(phone.getStatus).toHaveBeenCalledTimes(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
    expect(start).toHaveBeenCalledTimes(1);
  });
});

describe('電腦版、瀏覽器', () => {
  it('beforeStart 直接（同步）呼叫 start，不載入外掛，也不畫面板', () => {
    for (const platform of ['electron', 'browser'] as const) {
      const storage = memoryStorage();
      const { m, start, api } = mountPreflight({ platform, storage });
      act(() => api().beforeStart(start));
      expect(start).toHaveBeenCalledTimes(1);
      act(() => api().openSetup());
      expect(api().sheet).toBeNull();
      expect(m.html()).toBe('<div><button type="button">開始專注</button></div>');
    }
    expect(env.pluginLoaded).toBe(false);
    expect(env.portLoaded).toBe(false);
    expect(memoryStorage().map.size).toBe(0);
  });
});

// ---- 完整設定的步驟 ----

describe('完整設定的步驟', () => {
  it('一般手機都設好了：通知、跳出來的通知、試響；狀態寫「看起來已經設好」', () => {
    const { m } = mountSheet({ phone: fakePhone(okStatus()), storage: memoryStorage() });
    const text = textOf(m);
    expect(text).toContain('讓 LifeSync 測試版 可以發通知');
    expect(text).toContain('時間到的通知要會跳出來、鎖定畫面也看得到');
    expect(text).toContain('試一次鈴聲');
    expect(text).not.toContain('自動啟動');
    expect(text).toContain(SETUP_TEXTS.looksDone);
    // 從設定頁打開：按鈕只有「設定好了」「之後再說」
    expect(hasButton(m, SETUP_TEXTS.done)).toBe(true);
    expect(hasButton(m, SETUP_TEXTS.later)).toBe(true);
  });

  it('從設定頁回來、狀態變了，步驟不會消失（只更新狀態）', async () => {
    const phone = fakePhone(okStatus({ canScheduleExactAlarms: false, sdkInt: 32 }));
    const { m } = mountSheet({ phone, initialStatus: okStatus({ canScheduleExactAlarms: false, sdkInt: 32 }), storage: memoryStorage() });
    expect(stepText(m, '讓鬧鐘準時響')).toContain(SETUP_TEXTS.notYet);
    click(buttonInStep(m, '讓鬧鐘準時響', '打開準時鬧鐘的設定'));
    await flush();
    expect(phone.openSettings).toHaveBeenCalledWith('exactAlarm');
    phone.setStatus(okStatus({ sdkInt: 32 }));
    act(() => phone.resume());
    await flush();
    expect(stepText(m, '讓鬧鐘準時響')).toContain(SETUP_TEXTS.looksDone);
  });

  it('「重新檢查」重新讀一次狀態（例如用音量鍵調了鬧鐘音量）', async () => {
    const phone = fakePhone(okStatus({ alarmVolume: 0 }));
    const { m } = mountSheet({ phone, initialStatus: okStatus({ alarmVolume: 0 }), storage: memoryStorage() });
    expect(stepText(m, '把鬧鐘音量調大')).toContain(SETUP_TEXTS.notYet);
    // 音量沒有頁面可開，只有說明
    expect(stepText(m, '把鬧鐘音量調大')).toContain(VOLUME_HOW_TO);
    phone.setStatus(okStatus());
    click(button(m, '重新檢查'));
    await flush();
    expect(stepText(m, '把鬧鐘音量調大')).toContain(SETUP_TEXTS.looksDone);
  });

  it('小米：打開設定頁、說實際打開了哪一頁、問「有看到嗎」；有 → 記 yes', async () => {
    const storage = memoryStorage();
    const phone = fakePhone(okStatus({ manufacturer: 'Xiaomi' }), { xiaomi: true, opened: () => 'xiaomiAppDetails' });
    const { m } = mountSheet({ phone, initialStatus: okStatus({ manufacturer: 'Xiaomi' }), xiaomi: true, storage });
    const title = '打開「自動啟動」';
    // 按按鈕之前不問
    expect(stepText(m, title)).not.toContain('有看到這個開關嗎？');
    click(buttonInStep(m, title, '打開自動啟動的設定'));
    await flush();
    expect(phone.openSettings).toHaveBeenCalledWith('xiaomiAutostart');
    expect(stepText(m, title)).toContain('沒能直接打開那一頁，改打開了小米設定裡 LifeSync 的「應用程式資訊」頁。');
    expect(recordOf(storage).xiaomiAnswers.opened.autostart).toBe('xiaomiAppDetails');
    expect(stepText(m, title)).toContain('有看到這個開關嗎？');
    click(buttonInStep(m, title, '有'));
    expect(recordOf(storage).xiaomiAnswers.autostart).toBe('yes');
    expect(stepText(m, title)).toContain(SETUP_TEXTS.answeredYes);
  });

  it('小米：答「沒有」→ 記 no，顯示自己找的方法', async () => {
    const storage = memoryStorage();
    const phone = fakePhone(okStatus({ manufacturer: 'Xiaomi' }), { xiaomi: true });
    const { m } = mountSheet({ phone, initialStatus: okStatus({ manufacturer: 'Xiaomi' }), xiaomi: true, storage });
    const title = '省電策略設成「無限制」';
    click(buttonInStep(m, title, '打開省電策略的設定'));
    await flush();
    expect(stepText(m, title)).toContain('已經打開小米的「省電策略」頁。');
    click(buttonInStep(m, title, '沒有'));
    expect(recordOf(storage).xiaomiAnswers.battery).toBe('no');
    const text = stepText(m, title);
    expect(text).toContain(SETUP_TEXTS.fallbackIntro);
    expect(text).toContain('點進去選「無限制」');
  });

  it('小米：「鎖定在最近使用」沒有按鈕，直接問；答案不記', () => {
    const storage = memoryStorage();
    const phone = fakePhone(okStatus({ manufacturer: 'Xiaomi' }), { xiaomi: true });
    const { m } = mountSheet({ phone, initialStatus: okStatus({ manufacturer: 'Xiaomi' }), xiaomi: true, storage });
    const title = '在「最近使用的 App」裡鎖定';
    expect(stepText(m, title)).toContain('卡片上有出現小鎖頭嗎？');
    click(buttonInStep(m, title, '沒有'));
    expect(stepText(m, title)).toContain('按住卡片往下拉一下');
    expect(storage.getItem(ALARM_SETUP_STORAGE_KEY)).toBeNull();
  });

  it('小米：以前答過的照樣顯示', () => {
    const storage = memoryStorage({
      [ALARM_SETUP_STORAGE_KEY]: serializeAlarmSetupRecord({
        ...defaultAlarmSetupRecord(),
        xiaomiAnswers: { autostart: 'yes', battery: null, otherPermissions: 'no', opened: {} },
      }),
    });
    const phone = fakePhone(okStatus(), { xiaomi: true });
    const { m } = mountSheet({ phone, xiaomi: true, storage });
    expect(stepText(m, '打開「自動啟動」')).toContain(SETUP_TEXTS.answeredYes);
    expect(stepText(m, '讓鬧鐘畫面直接跳出來')).toContain(SETUP_TEXTS.fallbackIntro);
  });

  it('試響：待機中排一個 10 秒後響的鈴聲，說明在等它響', async () => {
    const phone = fakePhone(okStatus());
    const { m } = mountSheet({ phone, storage: memoryStorage() });
    click(buttonInStep(m, '試一次鈴聲', '試一次鈴聲（10 秒後響）'));
    await flush();
    expect(phone.scheduleTestRing).toHaveBeenCalledWith(10_000, { title: SETUP_TEXTS.testRingTitle, text: SETUP_TEXTS.testRingText });
    expect(stepText(m, '試一次鈴聲')).toContain(SETUP_TEXTS.testRingWaiting);
  });

  it('試響：專注計時進行中不能按（只有一個鬧鐘）', () => {
    const phone = fakePhone(okStatus());
    const { m } = mountSheet({ phone, storage: memoryStorage(), pomodoroIdle: false });
    expect(hasButton(m, '試一次鈴聲（10 秒後響）')).toBe(false);
    expect(stepText(m, '試一次鈴聲')).toContain('專注計時進行中，結束這一輪後才能試響。');
  });

  it('試響：有別的鬧鐘排著 → 說明，不排', async () => {
    const phone = fakePhone(okStatus(), { testRing: { ok: false, reason: 'busy' } });
    const { m } = mountSheet({ phone, storage: memoryStorage() });
    click(buttonInStep(m, '試一次鈴聲', '試一次鈴聲（10 秒後響）'));
    await flush();
    expect(stepText(m, '試一次鈴聲')).toContain('已經有別的鬧鐘排著');
  });

  it('按鈕的動作失敗 → 請再按一次', async () => {
    const phone = fakePhone(okStatus({ notificationsEnabled: false, notificationPermission: 'denied' }));
    phone.openSettings.mockRejectedValue(new Error('nope'));
    const { m } = mountSheet({ phone, initialStatus: okStatus({ notificationsEnabled: false, notificationPermission: 'denied' }), storage: memoryStorage() });
    click(buttonInStep(m, '可以發通知', '打開通知設定'));
    await flush();
    expect(stepText(m, '可以發通知')).toContain('沒有成功，請再按一次。');
  });

  it('設定頁打開的「設定好了」：記完成時間、關掉，不開始專注', () => {
    const storage = memoryStorage();
    const { m, onClose, onStart } = mountSheet({ phone: fakePhone(okStatus()), storage });
    click(button(m, SETUP_TEXTS.done));
    expect(recordOf(storage).doneAt).toBe(7000);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onStart).not.toHaveBeenCalled();
  });
});

// ---- 設定頁的卡片 ----

describe('設定頁的「專注計時的鬧鐘」', () => {
  it('列出問題；按「帶我設定」打開完整設定（不開始專注），關掉後重新讀', async () => {
    const storage = memoryStorage({ pomodoroStatus: 'focus' });
    const phone = fakePhone(okStatus({ alarmVolume: 0, canUseFullScreenIntent: false }));
    const m = mountFake(<PhoneAlarmCard loadPort={async () => phone.port} storage={() => storage} platform="capacitor" />);
    mounts.push(m);
    await flush();
    expect(textOf(m)).toContain('專注計時的鬧鐘');
    expect(textOf(m)).toContain('鬧鐘音量是 0');
    expect(textOf(m)).toContain('螢幕關著時不會亮起來');
    expect(textOf(m)).toContain('還沒做過第一次的鬧鐘設定。');
    click(button(m, '帶我設定'));
    await flush();
    expect(textOf(m)).toContain(SETUP_TEXTS.title);
    // 專注計時進行中（pomodoroStatus 是 focus）：試響停用
    expect(textOf(m)).toContain('專注計時進行中，結束這一輪後才能試響。');
    phone.setStatus(okStatus());
    click(button(m, SETUP_TEXTS.done));
    await flush();
    expect(textOf(m)).not.toContain(SETUP_TEXTS.title);
    expect(textOf(m)).toContain('通知和鬧鐘的設定看起來都沒問題。');
    expect(textOf(m)).toContain('上次設定：');
    expect(hasButton(m, SETUP_TEXTS.again)).toBe(true);
  });

  it('讀不到手機 → 說讀不到', async () => {
    const storage = memoryStorage();
    const phone = fakePhone(okStatus());
    phone.getStatus.mockRejectedValue(new Error('boom'));
    const m = mountFake(<PhoneAlarmCard loadPort={async () => phone.port} storage={() => storage} platform="capacitor" />);
    mounts.push(m);
    await flush();
    expect(textOf(m)).toContain('讀不到手機的設定。');
    click(button(m, '帶我設定'));
    await flush();
    expect(textOf(m)).toContain('讀不到手機的鬧鐘設定，請再按一次。');
  });
});

// ---- 自動暫停的原因（pomodoroStopNotice） ----

describe('pomodoroStopNotice', () => {
  const pausedAt = Date.UTC(2026, 10, 25, 2, 0, 0);
  const timeline: PomodoroEvent[] = [
    { type: 'focus_start', time: new Date(pausedAt - 60_000).toISOString() },
    { type: 'pause_start', time: new Date(pausedAt).toISOString(), reason: 'app_closed' },
  ];
  const notice = { cause: 'forceStop' as const, atMs: pausedAt, confirmed: true };

  it('讀得懂寫進去的格式；壞掉的是 null', () => {
    expect(parseStopNotice(JSON.stringify(notice))).toEqual(notice);
    expect(parseStopNotice(JSON.stringify({ cause: 'reboot', atMs: 1 }))).toEqual({ cause: 'reboot', atMs: 1, confirmed: false });
    for (const raw of [null, '', 'x', '[]', '{"cause":"boom","atMs":1}', '{"cause":"reboot"}', '{"cause":"reboot","atMs":"1"}']) {
      expect(parseStopNotice(raw), String(raw)).toBeNull();
    }
    expect(loadStopNotice({ getItem: () => { throw new Error('no'); } })).toBeNull();
  });

  it('只有說的是時間軸上這一次自動暫停才用', () => {
    expect(stopNoticeForPause(notice, timeline)).toEqual(notice);
    // 舊的紀錄（時間對不上）
    expect(stopNoticeForPause({ ...notice, atMs: pausedAt - 3_600_000 }, timeline)).toBeNull();
    // 最後一次暫停是用戶自己按的
    expect(stopNoticeForPause(notice, [...timeline, { type: 'pause_end', time: new Date(pausedAt + 1000).toISOString() }, { type: 'pause_start', time: new Date(pausedAt + 2000).toISOString() }])).toBeNull();
    expect(stopNoticeForPause(null, timeline)).toBeNull();
  });
});

// ---- 番茄鐘畫面 ----

describe('番茄鐘：程式停掉而自動暫停的說明', () => {
  const pausedAt = Date.UTC(2026, 10, 25, 2, 0, 0);
  const timeline: PomodoroEvent[] = [
    { type: 'focus_start', time: new Date(pausedAt - 60_000).toISOString() },
    { type: 'pause_start', time: new Date(pausedAt).toISOString(), reason: 'app_closed' },
  ];

  const renderPomodoro = (patch: Partial<ComponentProps<typeof Pomodoro>> = {}) => {
    const noop = () => {};
    const props = {
      subTasks: [],
      onTaskComplete: () => null,
      onTaskRevert: noop,
      status: 'focus',
      setStatus: noop,
      settings: { focus: 25, shortBreak: 5, longBreak: 15, longBreakInterval: 4 },
      setSettings: noop,
      timeLeft: 1440,
      selectedTaskIds: [],
      setSelectedTaskIds: noop,
      sessionTasks: [],
      setSessionTasks: noop,
      completedSessionTaskIds: [],
      setCompletedSessionTaskIds: noop,
      isPaused: true,
      setIsPaused: noop,
      totalAccumulated: 60,
      currentSessionDuration: 60,
      cycles: 0,
      setCycles: noop,
      showSettlement: false,
      setShowSettlement: noop,
      sessionTimeline: timeline,
      setSessionTimeline: noop,
      showSummary: false,
      setShowSummary: noop,
      sessionStats: null,
      setSessionStats: noop,
      sessionStartTimeRef: { current: timeline[0].time },
      startFocus: () => '',
      startBreak: noop,
      enterFlow: noop,
      silenceAlarm: noop,
      ...patch,
    } as unknown as ComponentProps<typeof Pomodoro>;
    const value = { data: createDefaultData(), updateData: noop, addPomodoroRecord: noop } as unknown as AppDataContextValue;
    return renderToStaticMarkup(<AppDataContext.Provider value={value}><Pomodoro {...props} /></AppDataContext.Provider>);
  };

  it('電腦版：原本那一句，沒有「重新帶我設定」，也不讀 localStorage', () => {
    env.platform = 'electron';
    const getItem = vi.fn(() => JSON.stringify({ cause: 'forceStop', atMs: pausedAt, confirmed: true }));
    vi.stubGlobal('localStorage', { getItem });
    const html = renderPomodoro();
    expect(html).toContain(`>${DESKTOP_STOP_NOTICE}</p>`);
    expect(html).not.toContain(SETUP_TEXTS.again);
    expect(getItem).not.toHaveBeenCalled();
  });

  it('手機：被強制停止 → 說原因，多一顆「重新帶我設定」', () => {
    env.platform = 'capacitor';
    const storage = memoryStorage({ [POMODORO_STOP_NOTICE_KEY]: JSON.stringify({ cause: 'forceStop', atMs: pausedAt, confirmed: false }) });
    vi.stubGlobal('localStorage', storage);
    const html = renderPomodoro();
    expect(html).toContain(stopNoticeText('forceStop', false));
    expect(html).toContain(SETUP_TEXTS.again);
  });

  it('手機：重開機 → 重開機的說法，沒有按鈕；沒有紀錄 → 原本那一句', () => {
    env.platform = 'capacitor';
    vi.stubGlobal('localStorage', memoryStorage({ [POMODORO_STOP_NOTICE_KEY]: JSON.stringify({ cause: 'reboot', atMs: pausedAt, confirmed: true }) }));
    const html = renderPomodoro();
    expect(html).toContain(stopNoticeText('reboot'));
    expect(html).not.toContain(SETUP_TEXTS.again);
    vi.stubGlobal('localStorage', memoryStorage());
    expect(renderPomodoro()).toContain(`>${DESKTOP_STOP_NOTICE}</p>`);
  });

  it('待機畫面：電腦版的「開始專注」按鈕和以前一樣，沒有多畫東西', () => {
    env.platform = 'electron';
    vi.stubGlobal('localStorage', memoryStorage());
    const html = renderPomodoro({ status: 'idle', isPaused: false, sessionTimeline: [] });
    expect(html).toContain('開始專注');
    expect(html).not.toContain(SETUP_TEXTS.title);
    expect(html).not.toContain('role="dialog"');
  });
});
