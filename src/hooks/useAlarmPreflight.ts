// 手機版按「開始專注」之前的鬧鐘檢查（第 4 階段計畫 P11、P12），和打開「鬧鐘設定」面板。
// - 電腦版、瀏覽器：beforeStart(start) 直接呼叫 start()，不載入外掛，也不畫任何東西（畫面和以前完全一樣）。
// - Android App：先問手機的狀態（getStatus），還沒做過設定 → 完整設定；有新的問題 → 開始前檢查；都沒問題 → 直接開始。
//   問不到手機（失敗或 3 秒沒回應）→ 直接開始，不擋用戶。
// 面板（AlarmSetupSheet）由呼叫的畫面放在自己的畫面裡（回傳的 sheet）。
import { createElement, useEffect, useRef, useState } from 'react';
import type { ReactElement } from 'react';
import AlarmSetupSheet from '../components/Pomodoro/AlarmSetupSheet.tsx';
import type { AlarmSetupSheetMode, AlarmSetupSheetPurpose } from '../components/Pomodoro/AlarmSetupSheet.tsx';
import { beforeStartDecision, issuesFromStatus, loadAlarmSetupRecord } from '../domain/alarmSetup.ts';
import type { AlarmSetupStatus, AlarmSetupStorage } from '../domain/alarmSetup.ts';
import { detectPlatform } from '../platform/detect.ts';
import type { PlatformKind } from '../platform/detect.ts';
import type { AlarmSetupPort } from '../platform/alarmSetupPort.ts';

/** 問手機狀態最多等多久（和打開 App 時的判斷一樣 3 秒） */
export const PREFLIGHT_STATUS_TIMEOUT_MS = 3000;

/** 打開設定面板時問不到手機 */
export const SETUP_OPEN_FAILED_TEXT = '讀不到手機的鬧鐘設定，請再按一次。';

/** 外掛只在 Android App 裡用 import() 載入 */
const loadDefaultPort = (): Promise<AlarmSetupPort> => import('../platform/alarmSetupPort.ts').then(m => m.alarmSetupPort);

const defaultStorage = (): AlarmSetupStorage =>
  typeof localStorage !== 'undefined' ? localStorage : { getItem: () => null, setItem: () => {} };

export interface UseAlarmPreflightOptions {
  /** 專注計時是不是待機中（試響只在待機時可以用） */
  pomodoroIdle: boolean;
  /** 面板關掉時（例如設定頁要重新讀狀態） */
  onSheetClose?: () => void;
  /** 測試用：當成在哪一種環境（預設 detectPlatform()） */
  platform?: PlatformKind;
  /** 測試用：換掉手機功能 */
  loadPort?: () => Promise<AlarmSetupPort>;
  /** 測試用：換掉 localStorage */
  storage?: () => AlarmSetupStorage;
  now?: () => number;
}

export interface AlarmPreflight {
  /** 從待機按「開始專注」：該檢查就先檢查，最後（用戶選了開始時）呼叫 start */
  beforeStart: (start: () => void) => void;
  /** 打開完整設定（設定頁、強制停止的說明旁的「重新帶我設定」）；結束時不會開始專注 */
  openSetup: () => void;
  /** 正在問手機的狀態（按鈕先停用，免得按兩次） */
  checking: boolean;
  /** openSetup 問不到手機時的說明；沒有是 null */
  error: string | null;
  /** 要畫在畫面上的面板；沒打開是 null */
  sheet: ReactElement | null;
}

interface OpenSheet {
  mode: AlarmSetupSheetMode;
  purpose: AlarmSetupSheetPurpose;
  port: AlarmSetupPort;
  status: AlarmSetupStatus;
  xiaomi: boolean;
  onStart?: () => void;
  /** 每次打開都換一個，面板重新開始（步驟清單重算） */
  key: number;
}

const withTimeout = <T>(promise: Promise<T>, ms: number): Promise<T> =>
  new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timeout')), ms);
    promise.then(
      value => { clearTimeout(timer); resolve(value); },
      error => { clearTimeout(timer); reject(error); },
    );
  });

export function useAlarmPreflight(options: UseAlarmPreflightOptions): AlarmPreflight {
  const {
    pomodoroIdle,
    onSheetClose,
    platform = detectPlatform(),
    loadPort = loadDefaultPort,
    storage = defaultStorage,
    now = Date.now,
  } = options;
  const onPhone = platform === 'capacitor';
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<OpenSheet | null>(null);
  const busy = useRef(false);
  const alive = useRef(true);
  const nextKey = useRef(0);

  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  /** 載入手機功能、讀狀態；失敗回傳 null */
  const readPhone = async (): Promise<{ port: AlarmSetupPort; status: AlarmSetupStatus } | null> => {
    try {
      const port = await loadPort();
      const status = await withTimeout(port.getStatus(), PREFLIGHT_STATUS_TIMEOUT_MS);
      return { port, status };
    } catch {
      return null;
    }
  };

  const run = async (purpose: AlarmSetupSheetPurpose, start?: () => void) => {
    if (busy.current) return;
    busy.current = true;
    setChecking(true);
    setError(null);
    const phone = await readPhone();
    busy.current = false;
    if (!alive.current) return;
    setChecking(false);
    if (!phone) {
      if (purpose === 'start') start?.();
      else setError(SETUP_OPEN_FAILED_TEXT);
      return;
    }
    const { port, status } = phone;
    let mode: AlarmSetupSheetMode = 'full';
    if (purpose === 'start') {
      const decision = beforeStartDecision(loadAlarmSetupRecord(storage()), issuesFromStatus(status));
      if (decision === 'start') {
        start?.();
        return;
      }
      mode = decision === 'fullSetup' ? 'full' : 'preflight';
    }
    nextKey.current += 1;
    setOpen({ mode, purpose, port, status, xiaomi: port.isXiaomi(status), onStart: start, key: nextKey.current });
  };

  const beforeStart = (start: () => void) => {
    if (!onPhone) {
      start();
      return;
    }
    if (open) return;
    void run('start', start);
  };

  const openSetup = () => {
    if (!onPhone || open) return;
    void run('settings');
  };

  const close = () => {
    setOpen(null);
    onSheetClose?.();
  };

  const sheet = open
    ? createElement(AlarmSetupSheet, {
      key: open.key,
      mode: open.mode,
      purpose: open.purpose,
      port: open.port,
      initialStatus: open.status,
      xiaomi: open.xiaomi,
      pomodoroIdle,
      storage: storage(),
      now,
      onClose: close,
      onStart: open.onStart,
    })
    : null;

  return { beforeStart, openSetup, checking, error, sheet };
}
