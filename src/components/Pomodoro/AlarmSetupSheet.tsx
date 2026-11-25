// 手機版專注計時的「鬧鐘設定」面板（第 4 階段計畫 P11、P12）。只在 Android App 裡出現，電腦版不會打開。
// - full（完整設定）：第一次按「開始專注」，或設定頁按「重新帶我設定」、強制停止的說明旁按「重新帶我設定」時。
//   一步一步帶用戶打開設定頁；小米的步驟回來後問「有看到嗎？」有／沒有，答案記在 lifesyncAlarmSetup。
// - preflight（開始前檢查）：做過設定之後，按「開始專注」時發現新的問題，只列問題和修正的按鈕，可以「照樣開始」。
// 步驟、問題、文字、紀錄都在 src/domain/alarmSetup.ts（純函式）；手機的功能從 port 來（src/platform/alarmSetupPort.ts）。
import React, { useEffect, useEffectEvent, useState } from 'react';
import { createPortal } from 'react-dom';
import { AlarmClock, AlertTriangle, CheckCircle2, Info, RefreshCw, X } from 'lucide-react';
import { useBackHandler } from '../../hooks/useBackHandler.ts';
import { SHEET_BACKDROP, SHEET_PANEL } from '../Shared/phoneSheet.ts';
import {
  ANSWER_LABELS,
  PREFLIGHT_TEXTS,
  SETUP_TEXTS,
  alarmSetupSteps,
  dismissIssues,
  issuesFromStatus,
  loadAlarmSetupRecord,
  markSetupDone,
  openedPageText,
  saveAlarmSetupRecord,
  withXiaomiAnswer,
  withXiaomiOpened,
} from '../../domain/alarmSetup.ts';
import type {
  AlarmIssue,
  AlarmSetupAction,
  AlarmSetupButton,
  AlarmSetupRecord,
  AlarmSetupStatus,
  AlarmSetupStep,
  AlarmSetupStepId,
  AlarmSetupStorage,
  XiaomiAnswer,
} from '../../domain/alarmSetup.ts';
import type { AlarmSetupPort } from '../../platform/alarmSetupPort.ts';

/** 這個畫面自己的文字（其他都在 domain/alarmSetup.ts） */
const SHEET_TEXTS = {
  close: '關閉',
  recheck: '重新檢查',
  rechecking: '檢查中…',
  /** 從「開始專注」打開時，底下兩個按鈕會順便開始 */
  doneAndStart: `${SETUP_TEXTS.done}，開始專注`,
  laterAndStart: `${SETUP_TEXTS.later}，先開始專注`,
  /** 試響：專注計時還在進行（只有一個鬧鐘可以用） */
  testRingNotIdle: '專注計時進行中，結束這一輪後才能試響。',
  /** 試響：已經有別的鬧鐘排著或正在響 */
  testRingBusy: '已經有別的鬧鐘排著（例如「鬧鐘小測試」），等它響完再試。',
  /** 按鈕的動作失敗 */
  failed: '沒有成功，請再按一次。',
} as const;

export type AlarmSetupSheetMode = 'full' | 'preflight';
/** start：按「開始專注」時打開（結束時會開始專注）；settings：只是來設定（結束時只關掉） */
export type AlarmSetupSheetPurpose = 'start' | 'settings';

export interface AlarmSetupSheetProps {
  mode: AlarmSetupSheetMode;
  purpose: AlarmSetupSheetPurpose;
  port: AlarmSetupPort;
  /** 打開時讀到的手機狀態（步驟清單照它決定，之後只更新「看起來設好了沒」） */
  initialStatus: AlarmSetupStatus;
  /** 要不要顯示小米的步驟 */
  xiaomi: boolean;
  /** 專注計時是不是待機中（試響和專注計時共用同一個鬧鐘，只有待機時能試） */
  pomodoroIdle: boolean;
  storage: AlarmSetupStorage;
  now?: () => number;
  /** 關掉面板（返回鍵、X、背景也是這個；不會開始專注） */
  onClose: () => void;
  /** purpose 是 start 時：用戶選了開始（面板已經關掉） */
  onStart?: () => void;
}

type Feedback = Partial<Record<string, string>>;

const panelButton =
  'w-full min-h-[44px] px-4 py-2.5 rounded-2xl text-[14px] font-black transition-all active:scale-95 disabled:opacity-50';
const primaryButton = `${panelButton} bg-sky-500 hover:bg-sky-600 text-white shadow-sm`;
const secondaryButton = `${panelButton} bg-white border-2 border-sky-200 text-sky-700`;

const AlarmSetupSheet = ({
  mode,
  purpose,
  port,
  initialStatus,
  xiaomi,
  pomodoroIdle,
  storage,
  now = Date.now,
  onClose,
  onStart,
}: AlarmSetupSheetProps) => {
  useBackHandler(true, onClose); // Android 返回鍵＝按 X

  const [status, setStatus] = useState(initialStatus);
  // 步驟清單在打開時決定一次：從設定頁回來、狀態變了，步驟也不會從畫面上消失
  const [stepIds] = useState<AlarmSetupStepId[]>(() => alarmSetupSteps({ status: initialStatus, xiaomi }).map(s => s.id));
  const steps = alarmSetupSteps({ status, xiaomi }, stepIds);
  const issues = issuesFromStatus(status);
  const warnLeft = issues.some(i => i.severity === 'warn');

  const [feedback, setFeedback] = useState<Feedback>({});
  const [pressed, setPressed] = useState<ReadonlySet<string>>(() => new Set());
  const [answers, setAnswers] = useState<Partial<Record<AlarmSetupStepId, XiaomiAnswer>>>(() => {
    // 以前答過的小米問題照樣顯示（重新設定時看得到上次的結果，也可以改答）
    const record = loadAlarmSetupRecord(storage);
    const initial: Partial<Record<AlarmSetupStepId, XiaomiAnswer>> = {};
    for (const step of alarmSetupSteps({ status: initialStatus, xiaomi })) {
      const saved = step.answerKey ? record.xiaomiAnswers[step.answerKey] : null;
      if (saved) initial[step.id] = saved;
    }
    return initial;
  });
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [rechecking, setRechecking] = useState(false);

  const updateRecord = (change: (record: AlarmSetupRecord) => AlarmSetupRecord) => {
    saveAlarmSetupRecord(storage, change(loadAlarmSetupRecord(storage)));
  };

  const refresh = async () => {
    try {
      setStatus(await port.getStatus());
    } catch {
      // 問不到就留著原本的狀態
    }
  };

  // 從設定頁回到 App 時重新讀一次狀態
  const onResume = useEffectEvent(() => void refresh());
  useEffect(() => port.onResume(() => onResume()), [port]);

  const recheck = async () => {
    setRechecking(true);
    await refresh();
    setRechecking(false);
  };

  const say = (key: string, text: string | null) => setFeedback(prev => ({ ...prev, [key]: text ?? undefined }));

  const runAction = async (key: string, action: AlarmSetupAction, step?: AlarmSetupStep) => {
    if (action.kind === 'testRing' && !pomodoroIdle) {
      say(key, SHEET_TEXTS.testRingNotIdle);
      return;
    }
    setBusyKey(key);
    try {
      if (action.kind === 'requestNotificationPermission') {
        setStatus(await port.requestNotificationPermission());
        say(key, null);
      } else if (action.kind === 'openSettings') {
        const { opened } = await port.openSettings(action.page);
        if (step?.answerKey) {
          const answerKey = step.answerKey;
          updateRecord(record => withXiaomiOpened(record, answerKey, opened));
        }
        say(key, openedPageText(opened, action.page));
      } else {
        const result = await port.scheduleTestRing(action.delayMs, {
          title: SETUP_TEXTS.testRingTitle,
          text: SETUP_TEXTS.testRingText,
        });
        say(key, result.ok ? SETUP_TEXTS.testRingWaiting : SHEET_TEXTS.testRingBusy);
      }
      if (step) setPressed(prev => new Set(prev).add(step.id));
    } catch {
      say(key, SHEET_TEXTS.failed);
    } finally {
      setBusyKey(null);
    }
  };

  const answer = (step: AlarmSetupStep, value: XiaomiAnswer) => {
    setAnswers(prev => ({ ...prev, [step.id]: value }));
    // 「鎖定在最近使用」那一步只問、不記
    if (step.answerKey) {
      const answerKey = step.answerKey;
      updateRecord(record => withXiaomiAnswer(record, answerKey, value));
    }
  };

  const finish = (markDone: boolean) => {
    if (markDone) updateRecord(record => markSetupDone(record, now()));
    onClose();
    if (purpose === 'start') onStart?.();
  };

  const startAnyway = () => {
    updateRecord(record => dismissIssues(record, issues));
    onClose();
    onStart?.();
  };

  const startNow = () => {
    onClose();
    onStart?.();
  };

  const actionButton = (key: string, button: AlarmSetupButton, step?: AlarmSetupStep) => (
    <button
      type="button"
      onClick={() => void runAction(key, button.action, step)}
      disabled={busyKey !== null}
      className={`${primaryButton} mt-3`}
    >
      {button.label}
    </button>
  );

  const feedbackLine = (key: string) =>
    feedback[key] ? <p className="mt-2 text-[12px] font-bold leading-relaxed text-sky-700">{feedback[key]}</p> : null;

  const renderQuestion = (step: AlarmSetupStep) => {
    if (!step.question) return null;
    const given = answers[step.id];
    if (!given && step.button && !pressed.has(step.id)) return null;
    return (
      <div className="mt-3 rounded-2xl bg-sky-50/80 border border-sky-100 p-3">
        <p className="text-[13px] font-black text-sky-900">{step.question}</p>
        <div className="mt-2 flex gap-2">
          {(['yes', 'no'] as const).map(value => (
            <button
              key={value}
              type="button"
              onClick={() => answer(step, value)}
              aria-pressed={given === value}
              className={`flex-1 min-h-[44px] rounded-2xl text-[14px] font-black border-2 transition-all active:scale-95 ${
                given === value ? 'bg-sky-500 border-sky-500 text-white' : 'bg-white border-sky-200 text-sky-700'
              }`}
            >
              {ANSWER_LABELS[value]}
            </button>
          ))}
        </div>
        {given === 'yes' && (
          <p className="mt-2 text-[13px] font-bold text-emerald-700">{SETUP_TEXTS.answeredYes}</p>
        )}
        {given === 'no' && (
          <div className="mt-2">
            <p className="text-[13px] font-bold text-slate-700">{SETUP_TEXTS.fallbackIntro}</p>
            <ol className="mt-1 list-decimal pl-5 space-y-1 text-[13px] leading-relaxed text-slate-700">
              {step.fallback.map(line => <li key={line}>{line}</li>)}
            </ol>
          </div>
        )}
      </div>
    );
  };

  const renderStep = (step: AlarmSetupStep) => (
    <section key={step.id} className="rounded-2xl border border-sky-100 bg-white/80 p-4" aria-labelledby={`alarm-step-${step.id}`}>
      <div className="flex items-start gap-3">
        <span className="w-7 h-7 rounded-full bg-sky-500 text-white flex items-center justify-center text-[13px] font-black shrink-0">
          {step.number}
        </span>
        <div className="min-w-0 flex-1">
          <h4 id={`alarm-step-${step.id}`} className="text-[15px] font-black leading-snug text-sky-900">{step.title}</h4>
          {step.statusText && (
            <span className={`mt-1 inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[12px] font-bold ${
              step.looksDone ? 'bg-emerald-100 text-emerald-700' : 'bg-amber-100 text-amber-700'
            }`}>
              {step.looksDone ? <CheckCircle2 className="w-3.5 h-3.5" /> : <AlertTriangle className="w-3.5 h-3.5" />}
              {step.statusText}
            </span>
          )}
        </div>
      </div>
      <div className="mt-2 space-y-1.5">
        {step.explanation.map(line => (
          <p key={line} className="text-[13px] leading-relaxed text-slate-700">{line}</p>
        ))}
      </div>
      {step.button?.action.kind === 'testRing' && !pomodoroIdle ? (
        <p className="mt-3 text-[12px] font-bold text-amber-700">{SHEET_TEXTS.testRingNotIdle}</p>
      ) : (
        step.button && actionButton(step.id, step.button, step)
      )}
      {feedbackLine(step.id)}
      {renderQuestion(step)}
    </section>
  );

  const renderIssue = (issue: AlarmIssue) => (
    <section
      key={issue.id}
      className={`rounded-2xl border p-4 ${issue.severity === 'warn' ? 'border-amber-200 bg-amber-50/80' : 'border-sky-100 bg-sky-50/80'}`}
    >
      <h4 className={`flex items-start gap-2 text-[15px] font-black leading-snug ${issue.severity === 'warn' ? 'text-amber-800' : 'text-sky-900'}`}>
        {issue.severity === 'warn'
          ? <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" />
          : <Info className="w-4 h-4 mt-0.5 shrink-0" />}
        {issue.title}
      </h4>
      <p className="mt-1.5 text-[13px] leading-relaxed text-slate-700">{issue.text}</p>
      {issue.severity === 'info' && <p className="mt-1 text-[12px] font-bold text-sky-600">{PREFLIGHT_TEXTS.infoNote}</p>}
      {issue.fix && actionButton(issue.id, issue.fix)}
      {feedbackLine(issue.id)}
    </section>
  );

  const title = mode === 'full' ? SETUP_TEXTS.title : PREFLIGHT_TEXTS.title;
  const intro = mode === 'full' ? SETUP_TEXTS.intro : PREFLIGHT_TEXTS.intro;

  const content = (
    <div
      className={`fixed inset-0 z-[450] flex items-center justify-center safe-p-4 ${SHEET_BACKDROP}`}
      role="dialog"
      aria-modal="true"
      aria-labelledby="alarm-setup-title"
    >
      <div className="absolute inset-0 bg-sky-950/40 backdrop-blur-sm" onClick={onClose} />
      <div className={`relative w-full max-w-md bg-white/95 backdrop-blur-2xl rounded-[32px] shadow-2xl border border-white/60 flex flex-col max-h-[85vh] animate-in fade-in ${SHEET_PANEL}`}>
        <div className="flex items-center justify-between gap-3 p-4 border-b border-sky-100">
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-10 h-10 rounded-2xl bg-sky-500 text-white flex items-center justify-center shrink-0">
              <AlarmClock className="w-5 h-5" />
            </div>
            <h3 id="alarm-setup-title" className="text-[17px] font-black leading-snug text-sky-900">{title}</h3>
          </div>
          <button
            type="button"
            onClick={onClose}
            title={SHEET_TEXTS.close}
            aria-label={SHEET_TEXTS.close}
            className="p-2 rounded-full text-sky-400 hover:text-sky-600 hover:bg-sky-50 transition-colors shrink-0 touch-target"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="p-4 overflow-y-auto custom-scrollbar space-y-3">
          <p className="text-[13px] leading-relaxed text-slate-700">{intro}</p>
          <button
            type="button"
            onClick={() => void recheck()}
            disabled={rechecking}
            className="inline-flex items-center gap-1.5 min-h-[36px] px-3 rounded-full bg-sky-50 text-sky-700 text-[12px] font-black border border-sky-100 disabled:opacity-60"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${rechecking ? 'animate-spin' : ''}`} />
            {rechecking ? SHEET_TEXTS.rechecking : SHEET_TEXTS.recheck}
          </button>
          {mode === 'full' ? steps.map(renderStep) : (
            <>
              {issues.map(renderIssue)}
              {!warnLeft && (
                <p className="flex items-center gap-2 rounded-2xl bg-emerald-50 border border-emerald-200 p-4 text-[14px] font-black text-emerald-700">
                  <CheckCircle2 className="w-5 h-5 shrink-0" /> {PREFLIGHT_TEXTS.allFixed}
                </p>
              )}
            </>
          )}
        </div>

        <div className="p-4 max-md:pb-[max(1rem,var(--app-safe-bottom))] border-t border-sky-50 space-y-2">
          {mode === 'full' ? (
            <>
              <button type="button" onClick={() => finish(true)} className={primaryButton}>
                {purpose === 'start' ? SHEET_TEXTS.doneAndStart : SETUP_TEXTS.done}
              </button>
              <button type="button" onClick={() => finish(false)} className={secondaryButton}>
                {purpose === 'start' ? SHEET_TEXTS.laterAndStart : SETUP_TEXTS.later}
              </button>
            </>
          ) : warnLeft ? (
            <button type="button" onClick={startAnyway} className={secondaryButton}>{PREFLIGHT_TEXTS.startAnyway}</button>
          ) : (
            <button type="button" onClick={startNow} className={primaryButton}>{PREFLIGHT_TEXTS.start}</button>
          )}
        </div>
      </div>
    </div>
  );

  // 測試環境（沒有 document）直接畫在原地
  return typeof document !== 'undefined' && document.body ? createPortal(content, document.body) : content;
};

export default AlarmSetupSheet;
