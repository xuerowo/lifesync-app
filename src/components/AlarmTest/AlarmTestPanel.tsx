// 「鬧鐘紀錄與小測試」：只在 Android 測試版的設定頁最下面出現（SettingsView 用 isTestBuild 判斷，正式版永遠不顯示）。
// 讓用戶在自己的手機（小米 HyperOS）上確認：關螢幕、滑掉 App、按「清除全部」之後，專注計時的鈴聲還會不會準時響；
// 也列出真正的專注計時、鬧鐘設定時試響的紀錄，和鬧鐘設定時的回答，方便回報。
// 鬧鐘、通知、紀錄都在原生外掛（src/platform/pomodoroAlarmPlugin.ts），這裡只負責顯示和按鈕；文字和判斷在 src/platform/alarmTest.ts。
// 手機同時只能排一個鬧鐘：專注計時在進行時不能開始測試（不然會把專注計時的鬧鐘換掉），也不提供取消專注計時鬧鐘的按鈕。
import React, { useCallback, useEffect, useState } from 'react';
import { App } from '@capacitor/app';
import { AlarmClock, BellOff, BellRing, CheckCircle2, AlertTriangle, Trash2, Settings2, Play, X, RefreshCw } from 'lucide-react';
import { PomodoroAlarm } from '../../platform/pomodoroAlarmPlugin.ts';
import type { AlarmSettingsPage, PomodoroAlarmState, PomodoroAlarmStatus } from '../../platform/pomodoroAlarmPlugin.ts';
import {
  ALARM_TEST_DELAYS_MINUTES, ALARM_TEST_KINDS, POMODORO_BUSY_TEXT, buildLog, describeAlarmSetupRecord, formatClock,
  formatRemaining, kindInfo, notificationPermissionView, pomodoroUsesAlarm, ringChannelView, runSourceOf, runTitleOf,
} from '../../platform/alarmTest.ts';
import { loadPomodoroState } from '../../domain/pomodoroClock.ts';
import { loadAlarmSetupRecord } from '../../domain/alarmSetup.ts';
import type { AlarmSetupRecord } from '../../domain/alarmSetup.ts';
import type { AlarmTestKind } from '../../platform/alarmTest.ts';

// 手機上（768 以下）卡片留白小一點，「幾分鐘後響」四個按鈕比較不擠
const card = 'bg-white/60 rounded-3xl p-5 max-md:p-4 border border-white shadow-sm space-y-3';
const sectionTitle = 'text-base font-black text-sky-900';
const note = 'text-xs text-sky-700 leading-relaxed';
const button = 'px-4 py-3 rounded-2xl bg-white border-2 border-sky-400 text-sky-700 font-bold text-sm flex items-center justify-center gap-2 disabled:opacity-50 active:scale-95 transition-transform';

const StatusLine: React.FC<{ ok: boolean; label: string; value: string }> = ({ ok, label, value }) => (
  <div className="flex items-start gap-2 text-sm">
    {ok
      ? <CheckCircle2 className="w-5 h-5 shrink-0 text-emerald-500" />
      : <AlertTriangle className="w-5 h-5 shrink-0 text-amber-500" />}
    <span className="text-sky-900"><span className="font-bold">{label}：</span>{value}</span>
  </div>
);

/** 專注計時存在這支手機上的狀態（Pomodoro 畫面寫的）；只讀不寫，讀不到當成待機 */
const readPomodoroLocal = (): { status: string; showSummary: boolean; showSettlement: boolean } => {
  try {
    const loaded = loadPomodoroState(window.localStorage, Date.now(), { closeRule: 'native' });
    return { status: loaded.status, showSummary: loaded.showSummary, showSettlement: loaded.showSettlement };
  } catch {
    return { status: 'idle', showSummary: false, showSettlement: false };
  }
};

/** 鬧鐘設定記下的回答（lifesyncAlarmSetup）；讀不到是 null */
const readSetupRecord = (): AlarmSetupRecord | null => {
  try {
    return loadAlarmSetupRecord(window.localStorage);
  } catch {
    return null;
  }
};

const AlarmTestPanel: React.FC = () => {
  const [status, setStatus] = useState<PomodoroAlarmStatus | null>(null);
  const [state, setState] = useState<PomodoroAlarmState | null>(null);
  const [pomodoroLocal, setPomodoroLocal] = useState(readPomodoroLocal);
  const [setupRecord, setSetupRecord] = useState(readSetupRecord);
  const [kind, setKind] = useState<AlarmTestKind>('screenOff');
  const [delayMinutes, setDelayMinutes] = useState(1);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);

  const refresh = useCallback(async () => {
    setPomodoroLocal(readPomodoroLocal());
    setSetupRecord(readSetupRecord());
    try {
      const [nextStatus, nextState] = await Promise.all([PomodoroAlarm.getStatus(), PomodoroAlarm.getState()]);
      setStatus(nextStatus);
      setState(nextState);
      setNowMs(Date.now());
    } catch (e) {
      setMessage(`讀不到鬧鐘的狀態：${e instanceof Error ? e.message : String(e)}`);
    }
  }, []);

  useEffect(() => {
    void refresh();
    const handles = [
      PomodoroAlarm.addListener('alarmFired', () => void refresh()),
      PomodoroAlarm.addListener('ringingStopped', () => void refresh()),
      // 從系統設定頁回來時，權限可能變了
      App.addListener('resume', () => void refresh()),
    ];
    const tick = setInterval(() => setNowMs(Date.now()), 1000);
    const poll = setInterval(() => void refresh(), 5000);
    return () => {
      clearInterval(tick);
      clearInterval(poll);
      handles.forEach(h => void h.then(x => x.remove()));
    };
  }, [refresh]);

  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    setMessage(null);
    try {
      await action();
    } catch (e) {
      setMessage(`沒有成功：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setBusy(false);
      void refresh();
    }
  };

  const openSettings = (page: AlarmSettingsPage) => run(async () => {
    await PomodoroAlarm.openSettings({ page });
  });

  const permission = status ? notificationPermissionView(status) : null;

  const askNotificationPermission = () => run(async () => {
    if (status?.notificationPermission === 'denied') {
      await PomodoroAlarm.openSettings({ page: 'notifications' });
      return;
    }
    const next = await PomodoroAlarm.requestNotificationPermission();
    setStatus(next);
    if (next.notificationPermission === 'denied') setMessage('手機不再跳出詢問了，請按「到設定裡打開」，把「允許通知」打開。');
  });

  const startTest = () => run(async () => {
    // 按下去的這一刻再確認一次：專注計時剛開始的話，排測試會把它的鬧鐘換掉
    const latest = await PomodoroAlarm.getState();
    if (pomodoroUsesAlarm({ ...readPomodoroLocal(), activeKind: latest.active?.kind })) {
      setMessage(POMODORO_BUSY_TEXT);
      return;
    }
    if (status && status.notificationPermission !== 'granted' && status.notificationPermission !== 'denied') {
      await PomodoroAlarm.requestNotificationPermission();
    }
    const triggerAtMs = Date.now() + delayMinutes * 60 * 1000;
    const label = kindInfo(kind)?.label ?? '測試';
    await PomodoroAlarm.schedule({
      triggerAtMs,
      runId: `test-${Date.now()}`,
      kind,
      alarmTitle: '鬧鐘小測試：時間到了',
      alarmText: '按「停止鈴聲」讓它停下來',
      countdownTitle: '鬧鐘小測試倒數中',
      countdownText: `測試「${label}」，預計 ${formatClock(triggerAtMs)} 響`,
    });
  });

  const cancelTest = () => run(async () => {
    await PomodoroAlarm.cancel();
  });

  const stopRinging = () => run(async () => {
    await PomodoroAlarm.stopRinging();
  });

  // 測試版專用：假裝沒有準時鬧鐘權限（之後排的鬧鐘都不準時），用來試沒有權限時會怎樣
  const toggleForceInexact = () => run(async () => {
    await PomodoroAlarm.setDebug({ forceInexact: !status?.debugForceInexact });
  });

  const clearLog = () => {
    if (!confirmClear) {
      setConfirmClear(true);
      return;
    }
    setConfirmClear(false);
    void run(async () => {
      await PomodoroAlarm.clearHistory();
    });
  };

  const active = state?.active;
  const activeKind = kindInfo(active?.kind);
  const activeSource = runSourceOf(active?.kind);
  const log = state ? buildLog(state.runs, state.launches, nowMs) : [];
  const selectedKind = kindInfo(kind);
  const pomodoroBusy = pomodoroUsesAlarm({ ...pomodoroLocal, activeKind: active?.kind });
  const ringChannel = status ? ringChannelView(status) : null;

  return (
    <div className="space-y-4 text-left text-sky-950">
      <p className={note}>
        這裡記下手機上每一次鬧鐘的結果：專注計時、鬧鐘設定時的試響，還有在這裡做的小測試。
        小測試用來確認鈴聲在關螢幕、滑掉 App、按「清除全部」之後還會不會準時響：每次選一種試法，試完看下面的紀錄。只有測試版有這個畫面。
      </p>

      {/* 權限 */}
      <div className={card}>
        <h4 className={sectionTitle}>先確認這幾項</h4>
        {status ? (
          <>
            <StatusLine ok={permission!.ok} label="通知" value={permission!.text} />
            <p className={note}>沒有允許通知，時間到通常還是會響，但看不到倒數，也看不到「停止鈴聲」的按鈕，要打開 LifeSync 才能停。</p>
            {!permission!.ok && (
              <button className={button} disabled={busy} onClick={askNotificationPermission}>
                {status.notificationPermission === 'denied' || status.notificationPermission === 'granted' ? '到設定裡打開' : '允許通知'}
              </button>
            )}
            {status.notificationsEnabled && ringChannel && (
              <>
                <StatusLine ok={ringChannel.ok} label="時間到的通知" value={ringChannel.text} />
                {!ringChannel.ok && (
                  <>
                    <p className={note}>鈴聲不靠這項通知，但要設成會跳出來，螢幕關著時才會亮起來、顯示「停止鈴聲」。</p>
                    <button className={button} disabled={busy} onClick={() => openSettings('ringChannel')}>打開這項通知的設定</button>
                  </>
                )}
              </>
            )}
            {status.debugForceInexact && (
              <StatusLine ok={false} label="準時鬧鐘" value="現在假裝沒有（下面「測試用的開關」打開了）" />
            )}
            {!status.canScheduleExactAlarms && !status.debugForceInexact && (
              <>
                <StatusLine ok={false} label="準時鬧鐘" value="沒有允許，鬧鐘可能不準時" />
                <button className={button} disabled={busy} onClick={() => openSettings('exactAlarm')}>到設定裡允許</button>
              </>
            )}
            <StatusLine
              ok={status.ignoringBatteryOptimizations}
              label="電池限制"
              value={status.ignoringBatteryOptimizations ? '已經不限制' : '系統可能在背景限制 LifeSync'}
            />
            {!status.ignoringBatteryOptimizations && (
              <button className={button} disabled={busy} onClick={() => openSettings('batteryOptimization')}>解除電池限制</button>
            )}
            <p className={note}>鈴聲用的是手機的「鬧鐘」音量，先確認鬧鐘音量沒有調到最小。</p>
          </>
        ) : (
          <p className={note}>讀取中……</p>
        )}
      </div>

      {/* 停止鈴聲 */}
      {state?.ringing && (
        <button
          className="w-full px-4 py-4 rounded-2xl bg-rose-500 text-white font-black text-base flex items-center justify-center gap-2 shadow-lg active:scale-95 transition-transform"
          disabled={busy}
          onClick={stopRinging}
        >
          <BellOff className="w-5 h-5" /> 停止鈴聲
        </button>
      )}

      {/* 開始測試 */}
      <div className={card}>
        <h4 className={sectionTitle}>開始一次測試</h4>
        {active && activeSource === 'pomodoro' ? (
          // 專注計時排的鬧鐘：只顯示，不給取消（取消會讓專注計時時間到不響）
          <>
            <div className="flex items-center gap-2 text-sky-900">
              <AlarmClock className="w-6 h-6 text-sky-500 shrink-0" />
              <div>
                <div className="font-black text-lg">
                  {active.mode === 'guard' ? '心流的保護鬧鐘排著（不會響）' : `${formatClock(active.triggerAtMs)} 會響`}
                </div>
                <div className="text-sm">
                  {runTitleOf(active.kind)}
                  {active.mode !== 'guard' && active.triggerAtMs > nowMs ? `，還有 ${formatRemaining(active.triggerAtMs - nowMs)}` : ''}
                </div>
              </div>
            </div>
            <p className={note}>{POMODORO_BUSY_TEXT}</p>
          </>
        ) : active ? (
          <>
            <div className="flex items-center gap-2 text-sky-900">
              <AlarmClock className="w-6 h-6 text-sky-500 shrink-0" />
              <div>
                <div className="font-black text-lg">{formatClock(active.triggerAtMs)} 會響</div>
                <div className="text-sm">
                  {active.triggerAtMs > nowMs ? `還有 ${formatRemaining(active.triggerAtMs - nowMs)}` : '時間到了，正在等鈴聲（過一分鐘還沒響，下面的紀錄會寫出來）'}
                  {activeSource !== 'other' ? `（${runTitleOf(active.kind)}）` : ''}
                </div>
              </div>
            </div>
            {activeKind && (
              <ol className="list-decimal pl-5 space-y-1 text-sm text-sky-900">
                {activeKind.steps.map(step => <li key={step}>{step}</li>)}
              </ol>
            )}
            <p className={note}>時間到了沒響？等 1 分鐘後打開 LifeSync，回到這一頁，紀錄會寫出鬧鐘是不是被系統取消了。</p>
            <p className={note}>響的時候也請留意：鈴聲會不會一直響到你按「停止鈴聲」？把通知列拉下來時，鈴聲有沒有自己停掉？可以記下來，回報給開發者。</p>
            <button className={button} disabled={busy} onClick={cancelTest}>
              <X className="w-4 h-4" /> {activeSource === 'setup' ? '取消這次試響' : '取消這次測試'}
            </button>
          </>
        ) : (
          <>
            <div className="text-sm font-bold text-sky-900">1. 這次要試什麼</div>
            <div className="grid grid-cols-2 gap-2">
              {ALARM_TEST_KINDS.map(k => (
                <button
                  key={k.id}
                  className={`px-3 py-3 rounded-2xl text-sm font-bold border-2 ${kind === k.id ? 'bg-sky-500 border-sky-500 text-white' : 'bg-white border-sky-200 text-sky-700'}`}
                  onClick={() => setKind(k.id)}
                >
                  {k.label}
                </button>
              ))}
            </div>
            <div className="text-sm font-bold text-sky-900">2. 幾分鐘後響</div>
            {/* 很窄的螢幕（380 寬以下）一排放不下四個「30 分鐘」，改成兩排 */}
            <div className="grid grid-cols-4 max-[380px]:grid-cols-2 gap-2">
              {ALARM_TEST_DELAYS_MINUTES.map(m => (
                <button
                  key={m}
                  className={`px-1 py-3 rounded-2xl text-sm font-bold whitespace-nowrap border-2 ${delayMinutes === m ? 'bg-sky-500 border-sky-500 text-white' : 'bg-white border-sky-200 text-sky-700'}`}
                  onClick={() => setDelayMinutes(m)}
                >
                  {m} 分鐘
                </button>
              ))}
            </div>
            {selectedKind && (
              <>
                <div className="text-sm font-bold text-sky-900">3. 按開始，然後照著做</div>
                <ol className="list-decimal pl-5 space-y-1 text-sm text-sky-900">
                  {selectedKind.steps.map(step => <li key={step}>{step}</li>)}
                </ol>
              </>
            )}
            <button
              className="w-full px-4 py-4 rounded-2xl bg-sky-500 text-white font-black text-base flex items-center justify-center gap-2 shadow-lg disabled:opacity-50 active:scale-95 transition-transform"
              disabled={busy || !status || pomodoroBusy}
              onClick={startTest}
            >
              <Play className="w-5 h-5" /> 開始測試
            </button>
            {pomodoroBusy && <p className={note}>{POMODORO_BUSY_TEXT}</p>}
          </>
        )}
        {message && <p className="text-sm font-bold text-rose-600">{message}</p>}
      </div>

      {/* 測試用的開關（只有測試版有這整個畫面；正式版的外掛也會拒絕） */}
      {status && (
        <div className={card}>
          <h4 className={sectionTitle}>測試用的開關</h4>
          <button
            role="switch"
            aria-checked={status.debugForceInexact}
            className="w-full px-4 py-3 rounded-2xl bg-white border-2 border-sky-400 text-sky-700 font-bold text-sm text-left flex items-center justify-between gap-2 disabled:opacity-50 active:scale-95 transition-transform"
            disabled={busy}
            onClick={toggleForceInexact}
          >
            <span>假裝沒有準時鬧鐘權限（測試用）</span>
            <span className={`shrink-0 px-2 py-0.5 rounded-full text-xs ${status.debugForceInexact ? 'bg-amber-400 text-white' : 'bg-sky-100 text-sky-700'}`}>
              {status.debugForceInexact ? '開' : '關'}
            </span>
          </button>
          <p className={note}>
            打開後，之後排的鬧鐘（小測試和專注計時都是）會改用不準時的鬧鐘，用來試「手機沒給準時鬧鐘權限」時會怎樣：時間到可能晚很久才響。已經排好的不會變。試完記得關掉。
          </p>
        </div>
      )}

      {/* 紀錄 */}
      <div className={card}>
        <div className="flex items-center justify-between gap-2">
          <h4 className={sectionTitle}>鬧鐘紀錄</h4>
          <button className="p-2 rounded-xl text-sky-500" onClick={() => void refresh()} aria-label="重新整理">
            <RefreshCw className="w-4 h-4" />
          </button>
        </div>
        {log.length === 0 && <p className={note}>還沒有紀錄。</p>}
        <ul className="space-y-2">
          {log.map(entry => entry.type === 'run' ? (
            <li key={`run-${entry.run.runId}`} className="rounded-2xl bg-white p-3 border border-sky-100">
              <div className="flex items-center gap-2 text-sm font-black text-sky-900">
                {entry.run.outcome === 'ok' && <BellRing className="w-4 h-4 text-emerald-500 shrink-0" />}
                {(entry.run.outcome === 'late' || entry.run.outcome === 'silent' || entry.run.outcome === 'missed' || entry.run.outcome === 'overdue')
                  && <AlertTriangle className="w-4 h-4 text-rose-500 shrink-0" />}
                {(entry.run.outcome === 'waiting' || entry.run.outcome === 'cancelled') && <AlarmClock className="w-4 h-4 text-sky-400 shrink-0" />}
                {entry.run.title}
              </div>
              <div className={`text-sm mt-1 ${entry.run.outcome === 'missed' || entry.run.outcome === 'late' || entry.run.outcome === 'silent' || entry.run.outcome === 'overdue' ? 'text-rose-600 font-bold' : 'text-sky-900'}`}>
                {entry.run.headline}
              </div>
              {/* 系統的原文是一長串英文，要能換行，手機上才不會撐出橫向捲動 */}
              {entry.run.details.map(d => <div key={d} className="text-xs text-sky-700 mt-0.5 break-words">{d}</div>)}
            </li>
          ) : (
            <li key={`launch-${entry.atMs}`} className={`rounded-2xl p-3 border ${entry.launch.warning ? 'bg-amber-50 border-amber-200' : 'bg-sky-50/60 border-sky-100'}`}>
              <div className="text-xs font-bold text-sky-800">{entry.launch.headline}</div>
              {entry.launch.details.map(d => <div key={d} className="text-xs text-sky-700 mt-0.5 break-words">{d}</div>)}
            </li>
          ))}
        </ul>
        {log.length > 0 && (
          <button className={`${button} w-full`} disabled={busy} onClick={clearLog}>
            <Trash2 className="w-4 h-4" /> {confirmClear ? '再按一次，確定清除' : '清除紀錄'}
          </button>
        )}
      </div>

      {/* 小米的三項設定 */}
      <div className={card}>
        <h4 className={sectionTitle}>小米手機的三項設定</h4>
        <p className={note}>
          {'小米的系統清理背景 App 很積極，可能連鬧鐘一起取消。做好下面三項應該能避免。'
            + '選項的名稱可能和你手機上看到的不太一樣，找意思相近的就可以。按鈕打開的如果不是對的頁面，就在打開的「應用程式資訊」頁裡找。'}
        </p>
        <div className="space-y-2">
          <div className="text-sm font-bold text-sky-900">1. 打開「自動啟動」</div>
          <button className={`${button} w-full`} disabled={busy} onClick={() => openSettings('xiaomiAutostart')}>
            <Settings2 className="w-4 h-4" /> 打開自動啟動的設定
          </button>
        </div>
        <div className="space-y-2">
          <div className="text-sm font-bold text-sky-900">2. 「省電策略」設成「無限制」</div>
          <button className={`${button} w-full`} disabled={busy} onClick={() => openSettings('xiaomiBattery')}>
            <Settings2 className="w-4 h-4" /> 打開省電策略的設定
          </button>
        </div>
        <div className="space-y-2">
          <div className="text-sm font-bold text-sky-900">3. 在「最近使用的 App」裡鎖定 LifeSync</div>
          <p className={note}>
            從螢幕最下面往上滑、停一下，打開最近使用的 App；長按「LifeSync 測試版」的卡片，按鎖頭圖示。鎖定後按「清除全部」也不會清掉它。這一項沒有設定頁可以直接打開。
          </p>
        </div>
        <button className={`${button} w-full`} disabled={busy} onClick={() => openSettings('appDetails')}>
          打開 LifeSync 的應用程式資訊
        </button>
        {/* 專注計時第一次開始時的「鬧鐘設定」記下的回答（存在 lifesyncAlarmSetup），回報問題時一起截圖 */}
        {setupRecord && (
          <div className="space-y-1 pt-1">
            <div className="text-sm font-bold text-sky-900">鬧鐘設定時的回答</div>
            {describeAlarmSetupRecord(setupRecord, nowMs).map(line => (
              <div key={line} className="text-xs text-sky-700 break-words">{line}</div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
};

export default AlarmTestPanel;
