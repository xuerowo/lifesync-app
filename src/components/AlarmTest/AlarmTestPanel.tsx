// 「鬧鐘小測試」：只在 Android 測試版的設定頁最下面出現（SettingsView 用 isTestBuild 判斷）。
// 讓用戶在自己的手機（小米 HyperOS）上確認：關螢幕、滑掉 App、按「清除全部」之後，專注計時的鈴聲還會不會準時響。
// 鬧鐘、通知、紀錄都在原生外掛（src/platform/pomodoroAlarmPlugin.ts），這裡只負責顯示和按鈕；文字和判斷在 src/platform/alarmTest.ts。
// 和真正的專注計時無關，不會動到它的狀態。
import React, { useCallback, useEffect, useState } from 'react';
import { App } from '@capacitor/app';
import { AlarmClock, BellOff, BellRing, CheckCircle2, AlertTriangle, Trash2, Settings2, Play, X, RefreshCw } from 'lucide-react';
import { PomodoroAlarm } from '../../platform/pomodoroAlarmPlugin.ts';
import type { AlarmSettingsPage, PomodoroAlarmState, PomodoroAlarmStatus } from '../../platform/pomodoroAlarmPlugin.ts';
import {
  ALARM_TEST_DELAYS_MINUTES, ALARM_TEST_KINDS, buildLog, formatClock, formatRemaining, kindInfo, notificationPermissionView,
} from '../../platform/alarmTest.ts';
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

const AlarmTestPanel: React.FC = () => {
  const [status, setStatus] = useState<PomodoroAlarmStatus | null>(null);
  const [state, setState] = useState<PomodoroAlarmState | null>(null);
  const [kind, setKind] = useState<AlarmTestKind>('screenOff');
  const [delayMinutes, setDelayMinutes] = useState(1);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);

  const refresh = useCallback(async () => {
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
  const log = state ? buildLog(state.runs, state.launches, nowMs) : [];
  const selectedKind = kindInfo(kind);

  return (
    <div className="space-y-4 text-left text-sky-950">
      <p className={note}>
        確認專注計時的鈴聲，在關螢幕、滑掉 App、按「清除全部」之後還會不會準時響。每次選一種試法，試完看下面的紀錄。只有測試版有這個畫面。
      </p>

      {/* 權限 */}
      <div className={card}>
        <h4 className={sectionTitle}>先確認這幾項</h4>
        {status ? (
          <>
            <StatusLine ok={permission!.ok} label="通知" value={permission!.text} />
            <p className={note}>倒數和時間到的鈴聲都是用「通知」顯示的，沒有允許就聽不到鈴聲。</p>
            {!permission!.ok && (
              <button className={button} disabled={busy} onClick={askNotificationPermission}>
                {status.notificationPermission === 'denied' || status.notificationPermission === 'granted' ? '到設定裡打開' : '允許通知'}
              </button>
            )}
            {status.notificationsEnabled && !status.alarmChannelEnabled && (
              <>
                <StatusLine ok={false} label="鈴聲" value="「專注計時鈴聲」這類通知被關掉了" />
                <button className={button} disabled={busy} onClick={() => openSettings('alarmChannel')}>打開鈴聲的設定</button>
              </>
            )}
            {!status.canScheduleExactAlarms && (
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
          <p className={note}>讀取中…</p>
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
        {active ? (
          <>
            <div className="flex items-center gap-2 text-sky-900">
              <AlarmClock className="w-6 h-6 text-sky-500 shrink-0" />
              <div>
                <div className="font-black text-lg">{formatClock(active.triggerAtMs)} 會響</div>
                <div className="text-sm">
                  {active.triggerAtMs > nowMs ? `還有 ${formatRemaining(active.triggerAtMs - nowMs)}` : '時間到了，正在等鈴聲（過一分鐘還沒響，下面的紀錄會寫出來）'}
                  {activeKind ? `（測試「${activeKind.label}」）` : ''}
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
            <button className={button} disabled={busy} onClick={cancelTest}><X className="w-4 h-4" /> 取消這次測試</button>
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
              disabled={busy || !status}
              onClick={startTest}
            >
              <Play className="w-5 h-5" /> 開始測試
            </button>
          </>
        )}
        {message && <p className="text-sm font-bold text-rose-600">{message}</p>}
      </div>

      {/* 紀錄 */}
      <div className={card}>
        <div className="flex items-center justify-between gap-2">
          <h4 className={sectionTitle}>測試紀錄</h4>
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
                測試「{entry.run.kindLabel}」
              </div>
              <div className={`text-sm mt-1 ${entry.run.outcome === 'missed' || entry.run.outcome === 'late' || entry.run.outcome === 'silent' || entry.run.outcome === 'overdue' ? 'text-rose-600 font-bold' : 'text-sky-900'}`}>
                {entry.run.headline}
              </div>
              {entry.run.details.map(d => <div key={d} className="text-xs text-sky-700 mt-0.5">{d}</div>)}
            </li>
          ) : (
            <li key={`launch-${entry.atMs}`} className={`rounded-2xl p-3 border ${entry.launch.warning ? 'bg-amber-50 border-amber-200' : 'bg-sky-50/60 border-sky-100'}`}>
              <div className="text-xs font-bold text-sky-800">{entry.launch.headline}</div>
              {entry.launch.details.map(d => <div key={d} className="text-xs text-sky-700 mt-0.5">{d}</div>)}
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
      </div>
    </div>
  );
};

export default AlarmTestPanel;
