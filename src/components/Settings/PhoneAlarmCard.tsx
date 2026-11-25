// 手機版設定頁的「專注計時的鬧鐘」卡片（第 4 階段計畫 P11）：手機的通知和鬧鐘設定現在有沒有問題，
// 和「重新帶我設定」（打開完整的鬧鐘設定面板）。只在 Android App 裡出現（SettingsView 只在手機上放它）。
import React, { useEffect, useEffectEvent, useState } from 'react';
import { AlarmClock, AlertTriangle, CheckCircle2, Info } from 'lucide-react';
import { useAlarmPreflight } from '../../hooks/useAlarmPreflight.ts';
import type { UseAlarmPreflightOptions } from '../../hooks/useAlarmPreflight.ts';
import { SETUP_TEXTS, issuesFromStatus, loadAlarmSetupRecord } from '../../domain/alarmSetup.ts';
import type { AlarmIssue, AlarmSetupStorage } from '../../domain/alarmSetup.ts';
import type { AlarmSetupPort } from '../../platform/alarmSetupPort.ts';

const PHONE_ALARM_TEXTS = {
  title: '專注計時的鬧鐘',
  intro: '時間到時，手機要能響鈴、跳出通知。這裡看手機的設定有沒有問題。',
  checking: '正在檢查手機的設定…',
  failed: '讀不到手機的設定。',
  allGood: '通知和鬧鐘的設定看起來都沒問題。',
  neverDone: '還沒做過第一次的鬧鐘設定。',
  /** 還沒做過設定時的按鈕 */
  firstTime: '帶我設定',
} as const;

/** 上次做完設定的日期（「上次設定：2026 年 11 月 25 日」） */
const setupDoneText = (doneAt: number): string => {
  const d = new Date(doneAt);
  return `上次設定：${d.getFullYear()} 年 ${d.getMonth() + 1} 月 ${d.getDate()} 日`;
};

/** 專注計時是不是待機中（App 一直把狀態寫在 localStorage 的 pomodoroStatus；沒有就是待機） */
const pomodoroIdleNow = (storage: Pick<Storage, 'getItem'>): boolean => {
  try {
    const status = storage.getItem('pomodoroStatus');
    return status == null || status === 'idle';
  } catch {
    return true;
  }
};

const loadDefaultPort = (): Promise<AlarmSetupPort> => import('../../platform/alarmSetupPort.ts').then(m => m.alarmSetupPort);

type Summary = { kind: 'checking' } | { kind: 'failed' } | { kind: 'ready'; issues: AlarmIssue[] };

export interface PhoneAlarmCardProps {
  /** 測試用 */
  loadPort?: () => Promise<AlarmSetupPort>;
  storage?: () => AlarmSetupStorage;
  platform?: UseAlarmPreflightOptions['platform'];
}

/** localStorage（伺服器端畫面、測試環境沒有時當成空的） */
const defaultStorage = (): AlarmSetupStorage =>
  typeof localStorage !== 'undefined' ? localStorage : { getItem: () => null, setItem: () => {} };

const PhoneAlarmCard = ({ loadPort = loadDefaultPort, storage = defaultStorage, platform }: PhoneAlarmCardProps) => {
  const [summary, setSummary] = useState<Summary>({ kind: 'checking' });
  const [doneAt, setDoneAt] = useState<number | null>(() => loadAlarmSetupRecord(storage()).doneAt);

  const refresh = async () => {
    setDoneAt(loadAlarmSetupRecord(storage()).doneAt);
    try {
      const port = await loadPort();
      setSummary({ kind: 'ready', issues: issuesFromStatus(await port.getStatus()) });
    } catch {
      setSummary({ kind: 'failed' });
    }
  };

  const preflight = useAlarmPreflight({
    pomodoroIdle: pomodoroIdleNow(storage()),
    onSheetClose: () => void refresh(),
    loadPort,
    storage,
    platform,
  });

  // 打開設定頁時讀一次；從系統的設定頁回到 App 時再讀一次
  const onResume = useEffectEvent(() => void refresh());
  useEffect(() => {
    let alive = true;
    let stop: (() => void) | null = null;
    onResume();
    void loadPort().then(port => {
      if (alive) stop = port.onResume(() => onResume());
    }, () => {});
    return () => {
      alive = false;
      stop?.();
    };
  }, [loadPort]);

  return (
    <div className="bg-white/40 backdrop-blur-xl rounded-3xl p-5 border border-white/60 shadow-xl text-sky-950">
      <h2 className="text-[20px] font-black text-sky-900 flex items-center gap-3">
        <AlarmClock className="w-6 h-6 text-sky-500" /> {PHONE_ALARM_TEXTS.title}
      </h2>
      <p className="mt-2 text-[13px] leading-relaxed text-slate-700">{PHONE_ALARM_TEXTS.intro}</p>

      <div className="mt-4 space-y-2">
        {summary.kind === 'checking' && <p className="text-[13px] font-bold text-sky-700">{PHONE_ALARM_TEXTS.checking}</p>}
        {summary.kind === 'failed' && <p className="text-[13px] font-bold text-rose-600">{PHONE_ALARM_TEXTS.failed}</p>}
        {summary.kind === 'ready' && summary.issues.length === 0 && (
          <p className="flex items-center gap-2 text-[13px] font-bold text-emerald-700">
            <CheckCircle2 className="w-4 h-4 shrink-0" /> {PHONE_ALARM_TEXTS.allGood}
          </p>
        )}
        {summary.kind === 'ready' && summary.issues.map(issue => (
          <p
            key={issue.id}
            className={`flex items-start gap-2 text-[13px] font-bold leading-snug ${issue.severity === 'warn' ? 'text-amber-700' : 'text-sky-700'}`}
          >
            {issue.severity === 'warn'
              ? <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" />
              : <Info className="w-4 h-4 mt-0.5 shrink-0" />}
            {issue.title}
          </p>
        ))}
        <p className="text-[12px] font-bold text-slate-500">{doneAt == null ? PHONE_ALARM_TEXTS.neverDone : setupDoneText(doneAt)}</p>
      </div>

      <button
        type="button"
        onClick={preflight.openSetup}
        disabled={preflight.checking}
        className="mt-4 w-full min-h-[44px] px-4 py-2.5 rounded-2xl bg-sky-500 hover:bg-sky-600 text-white text-[14px] font-black transition-all active:scale-95 disabled:opacity-50"
      >
        {doneAt == null ? PHONE_ALARM_TEXTS.firstTime : SETUP_TEXTS.again}
      </button>
      {preflight.error && <p className="mt-2 text-[12px] font-bold text-rose-600">{preflight.error}</p>}
      {preflight.sheet}
    </div>
  );
};

export default PhoneAlarmCard;
