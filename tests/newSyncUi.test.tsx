// 新同步（沙盒限定）的畫面：設定頁的「新同步（測試中）」只在打開時出現、沒開時設定頁和原本一樣；
// 欠券的顯示；白話文字；完成次數只在畫面上顯示 0（A13）。內容都是編的測試資料。
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import SettingsView from '../src/components/Settings/SettingsView.tsx';
import NewSyncPanel from '../src/components/Settings/NewSyncPanel.tsx';
import { AppDataContext } from '../src/contexts/useAppData.ts';
import type { AppDataContextValue } from '../src/contexts/useAppData.ts';
import {
  RESTORE_GROUP_TEXT,
  confirmDeleteSavepointMessage,
  confirmRestorePointMessage,
  describeBlockReason,
  describeNotice,
  describeSyncOutcome,
  formatSyncTime,
  groupRestorePoints,
  joinedText,
  owedTicketsText,
  restoredText,
  restorePointRow,
  restorePointTitle,
  withWholeRestoreSyncNote,
} from '../src/domain/newSyncText.ts';
import { countIndicatorProgress } from '../src/domain/plans.ts';
import type { DesktopSync, DesktopSyncStatus } from '../src/platform/desktopSync.ts';
import { createDefaultData } from '../src/shared/defaultData.ts';
import type { SyncOutcome, SyncStats } from '../src/sync/engine.ts';
import { ABSURD_FUTURE_MS, formatHlc } from '../src/sync/hlc.ts';
import type { Hlc } from '../src/sync/hlc.ts';
import type { RestorePoint, SavepointRestorePoint } from '../src/sync/savepoints.ts';
import type { LifeSyncData } from '../src/types/data.ts';

const status = (patch: Partial<DesktopSyncStatus> = {}): DesktopSyncStatus => ({
  mode: 'active',
  unavailableReason: null,
  syncing: false,
  lastOutcome: null,
  lastOutcomeAt: null,
  lastSuccessAt: null,
  notices: [],
  conflict: false,
  configError: null,
  deviceId: 'aaaaaaaaaaaa',
  loadWarning: null,
  joinBackupPath: null,
  ...patch,
});

const fakeSync = {} as DesktopSync;

const renderSettings = (extra: Partial<AppDataContextValue>) => {
  const value = {
    data: createDefaultData(),
    setData: () => {},
    updateData: () => {},
    isSyncing: false,
    setIsSyncing: () => {},
    setSyncProgress: () => {},
    markSecretReentered: () => {},
    newSync: null,
    newSyncStatus: null,
    ...extra,
  } as unknown as AppDataContextValue;
  return renderToStaticMarkup(
    <AppDataContext.Provider value={value}>
      <SettingsView />
    </AppDataContext.Provider>,
  );
};

describe('設定頁', () => {
  it('新同步沒開：沒有「新同步（測試中）」，「上傳到雲端」照舊', () => {
    const html = renderSettings({});
    expect(html).not.toContain('新同步（測試中）');
    expect(html).toContain('上傳到雲端</button>');
    expect(html).toContain('從雲端還原');
  });

  it('新同步打開：出現「新同步（測試中）」，不提供整份「上傳到雲端」', () => {
    const html = renderSettings({ newSync: fakeSync, newSyncStatus: status() });
    expect(html).toContain('新同步（測試中）');
    expect(html).toContain('立即同步');
    expect(html).toContain('建立存檔點');
    expect(html).not.toContain('上傳到雲端</button>');
    expect(html).toContain('從雲端還原');
  });

  it('另一組資料時才出現「用雲端的／用這台的」', () => {
    expect(renderToStaticMarkup(<NewSyncPanel sync={fakeSync} status={status()} />)).not.toContain('用雲端的');
    const html = renderToStaticMarkup(<NewSyncPanel sync={fakeSync} status={status({ conflict: true })} />);
    expect(html).toContain('用雲端的');
    expect(html).toContain('用這台的');
  });

  it('顯示上次同步成功的時間和最近一次的結果', () => {
    const outcome = { status: 'offline', step: 'list', code: 'NETWORK', message: 'x', notices: [], stats: {} } as unknown as SyncOutcome;
    const html = renderToStaticMarkup(
      <NewSyncPanel sync={fakeSync} status={status({ lastOutcome: outcome, lastOutcomeAt: Date.UTC(2026, 10, 24, 6, 3), lastSuccessAt: null })} />,
    );
    expect(html).toContain('還沒有成功同步過');
    expect(html).toContain('連不上雲端');
  });
});

// 手機版的設定頁（WP10）加進來之前存下的畫面：電腦版（新同步沒開、沙盒加 --new-sync）和沙盒的面板要逐字一樣。
// 檔案在 tests/__snapshots__/；真的要改電腦版畫面時才用 vitest -u 更新。
// 第 3 階段 WP8 更新過一次：只多了 max-md:（768 寬以下才生效）的樣式，768 以上的畫面經截圖比對沒有變。
// 第 6 階段 WP7 再更新一次（S4）：settings-desktop-off.html 在「雲端加密備份」卡片的「雲端圖庫備份」下面、「* 提醒」上面，
// 多了一個「自動同步」小區塊（標題、一句說明、一顆「啟用自動同步」按鈕），其他逐字一樣；沙盒的兩個快照沒有變。
// 之後又改了一次：電腦版的雲端合併成一張「雲端」卡片，最上面是「自動同步」開關（role=switch，關著），下面是雲端設定、
// 測試連線、上傳到雲端、從雲端還原、雲端圖庫備份、提醒；settings-desktop-off.html 因此大改（用 -u 更新）。沙盒的兩個快照照舊沒有變
describe('電腦版、沙盒的畫面和手機版加入前逐字一樣', () => {
  const at = new Date(2026, 10, 24, 14, 3).getTime();
  const offline = { status: 'offline', step: 'list', code: 'NETWORK', message: 'x', notices: [], stats: {} } as unknown as SyncOutcome;
  const joined = { status: 'synced', started: 'join', changed: true, notices: [], stats: {} } as unknown as SyncOutcome;
  const blocked = { status: 'blocked', reason: 'differentDataSet', notices: [], stats: {} } as unknown as SyncOutcome;

  it('設定頁：新同步沒開（你裝的電腦版）', async () => {
    await expect(renderSettings({})).toMatchFileSnapshot('./__snapshots__/settings-desktop-off.html');
  });

  it('設定頁：沙盒打開新同步', async () => {
    await expect(renderSettings({ newSync: fakeSync, newSyncStatus: status() })).toMatchFileSnapshot('./__snapshots__/settings-sandbox.html');
  });

  it('沙盒的面板：各種狀態', async () => {
    const panels = [
      status({ mode: 'unconverted' }),
      status({ mode: 'loading', configError: '讀不到 config.json' }),
      status({ lastOutcome: offline, lastOutcomeAt: at, lastSuccessAt: at, notices: [{ kind: 'clockSkew', offsetMs: 10 * 60_000 }] }),
      status({ lastOutcome: joined, lastOutcomeAt: at, joinBackupPath: 'C:\\x\\backups\\snap.json' }),
      status({ lastOutcome: blocked, lastOutcomeAt: at, conflict: true }),
      status({ mode: 'unavailable', unavailableReason: 'formatTooNew', syncing: true }),
    ].map((s) => renderToStaticMarkup(<NewSyncPanel sync={fakeSync} status={s} />));
    await expect(panels.join('\n\n')).toMatchFileSnapshot('./__snapshots__/sandbox-panel.html');
  });
});

describe('欠券', () => {
  it('負數顯示「欠 N 張」，0 和正數照原本的方式顯示', () => {
    expect(owedTicketsText(-2)).toBe('欠 2 張');
    expect(owedTicketsText(-1)).toBe('欠 1 張');
    expect(owedTicketsText(0)).toBeNull();
    expect(owedTicketsText(5)).toBeNull();
    expect(owedTicketsText(undefined)).toBeNull();
  });
});

describe('完成次數只在畫面上顯示 0（A13）', () => {
  const data = {
    subTasks: [
      { id: 't1', type: 'daily', indicatorId: 'health', completionCount: -2 },
      { id: 't2', type: 'daily', indicatorId: 'health', completionCount: 3 },
    ],
    archivedSubTasks: [],
  } as unknown as Pick<LifeSyncData, 'subTasks' | 'archivedSubTasks'>;

  it('不給選項時和原本一樣（照實加總）', () => {
    expect(countIndicatorProgress(data, 'total')).toBe(1);
  });

  it('新同步啟用時負的當成 0', () => {
    expect(countIndicatorProgress(data, 'total', { clampCompletionCount: true })).toBe(3);
  });
});

describe('白話文字', () => {
  it('同步結果', () => {
    const base = { notices: [], stats: {} };
    expect(describeSyncOutcome({ status: 'synced', started: 'convert', changed: false, ...base } as unknown as SyncOutcome).text).toContain('開始新同步');
    expect(describeSyncOutcome({ status: 'blocked', reason: 'wrongPassword', ...base } as unknown as SyncOutcome).tone).toBe('warning');
  });

  it('帳號密碼不對（AUTH_FAILED）時說要去雲端設定改，不說「等一下會再試」', () => {
    const outcome = { status: 'error', step: 'list', code: 'AUTH_FAILED', message: '401', notices: [], stats: {} } as unknown as SyncOutcome;
    for (const device of ['sandbox', 'phoneTest', 'phoneUser'] as const) {
      const result = describeSyncOutcome(outcome, { device });
      expect(result.tone).toBe('error');
      expect(result.text).toContain('使用者名稱或應用程式密碼不對');
      expect(result.text).toContain('「雲端設定」');
      expect(result.text).not.toContain('等一下會再試');
      expect(result.text).toContain('技術細節：list／AUTH_FAILED：401');
    }
    const other = { ...outcome, code: 'SERVER_ERROR' } as unknown as SyncOutcome;
    expect(describeSyncOutcome(other).text).toContain('同步時發生錯誤，等一下會再試。');
  });

  it('一般同步成功時說這次實際做了什麼（看 changed 和 stats.uploaded）', () => {
    const synced = (changed: boolean, stats: Partial<SyncStats>) =>
      describeSyncOutcome({ status: 'synced', changed, notices: [], stats: { uploaded: false, savepointsUploaded: 0, ...stats } } as unknown as SyncOutcome).text;
    expect(synced(false, { uploaded: true })).toBe('同步完成：已把這台的變動傳上雲端。');
    expect(synced(true, { uploaded: false })).toBe('同步完成：已拿到另一台的變動。');
    expect(synced(true, { uploaded: true })).toBe('同步完成：已拿到另一台的變動，這台目前的資料也傳上雲端了。');
    expect(synced(false, {})).toBe('同步完成：沒有新的變動。');
    expect(synced(false, { savepointsUploaded: 2 })).toBe('同步完成：沒有新的變動。之前沒傳上去的 2 個存檔點也補傳了。');
    // 舊的說法不再出現（有傳上去或拿到變動時也說「兩邊一樣」會誤導）
    for (const text of [synced(false, { uploaded: true }), synced(true, {}), synced(false, {})]) expect(text).not.toContain('兩邊的資料一樣');
  });

  it('加入雲端那組：說備份在哪、怎麼找回來', () => {
    const joined = { status: 'synced', started: 'join', changed: true, notices: [], stats: {} } as unknown as SyncOutcome;
    const path = 'C:\\Temp\\sandbox\\backups\\snapshot-20261125-101500-before-sync-join.json';
    const text = describeSyncOutcome(joined, { joinBackupPath: path }).text;
    expect(text).toContain(`這台原本的資料先備份到：\n${path}`);
    expect(text).toContain('「進階：只匯入資料檔（.json，不含圖片）」');
    expect(text).toContain('另一台同步時也會跟著換成那份資料');
    expect(joinedText(null)).toContain('backups 資料夾');
    expect(joinedText(null)).not.toContain('null');
  });

  it('面板上「最近一次」的加入訊息帶備份路徑', () => {
    const joined = { status: 'synced', started: 'join', changed: true, notices: [], stats: {} } as unknown as SyncOutcome;
    const html = renderToStaticMarkup(
      <NewSyncPanel
        sync={fakeSync}
        status={status({ lastOutcome: joined, lastOutcomeAt: Date.UTC(2026, 10, 25, 2, 15), joinBackupPath: 'C:\\x\\backups\\snap.json' })}
      />,
    );
    expect(html).toContain('C:\\x\\backups\\snap.json');
  });

  it('每個擋下原因都有說明', () => {
    for (const reason of [
      'localUnavailable', 'differentDataSet', 'wrongPassword', 'cloudUnreadable', 'formatTooNew',
      'conversionFailed', 'adoptDeclined', 'busy', 'commitFailed', 'cloudBusy',
    ] as const) {
      expect(describeBlockReason(reason).length).toBeGreaterThan(5);
    }
  });

  it('提醒', () => {
    expect(describeNotice({ kind: 'clockSkew', offsetMs: 10 * 60_000 })).toContain('10 分鐘');
    expect(describeNotice({ kind: 'undecryptableFile', file: '/x', code: 'LSYNC_WRONG_PASSWORD' })).toContain('主密碼');
    expect(describeNotice({ kind: 'keptAfterRemoteDelete', record: 'notes:n1', title: '購物清單', deletedBy: [], children: [] })).toContain('購物清單');
  });

  it('時間在很遠未來的檔案：說明改回時間也不會馬上恢復，以及大約哪天以後才會採用', () => {
    // 那台的時鐘停在 2028/06/15 中午（本地時間）：要等這台到 2027/06/16 左右（減一年，2028 是閏年）才會採用
    const futureMs = new Date(2028, 5, 15, 12, 0).getTime();
    const clock = formatHlc({ ms: futureMs, counter: 3, deviceId: 'aaaaaaaaaaaa' });
    const text = describeNotice({ kind: 'absurdClockFile', file: '/LifeSync/sync/aaaaaaaaaaaa.lsync', deviceId: 'aaaaaaaaaaaa', clock });
    expect(text).toContain('請檢查那台裝置的時間設定');
    expect(text).toContain('改回來也不會馬上恢復');
    expect(text).toContain(`${formatSyncTime(futureMs - ABSURD_FUTURE_MS).slice(0, 10)} 以後`);
    expect(text).toContain('2027/06/16');
    expect(text).toContain('不會不見');
    // 時鐘格式壞掉時只留原本那一句，不寫奇怪的日期
    const broken = describeNotice({ kind: 'absurdClockFile', file: '/x', deviceId: 'aaaaaaaaaaaa', clock: 'not-a-clock' as Hlc });
    expect(broken).toBe('雲端上有一台裝置的檔案時間不合理（在很遠的未來），這次先不採用它。請檢查那台裝置的時間設定。');
  });

  it('讀回的確認文字說明兩台都會回去', () => {
    const point = {
      type: 'savepoint', id: 'x', kind: 'manual', name: '整理前', nameKnown: true, time: Date.UTC(2026, 10, 1),
      deviceId: 'aaaaaaaaaaaa', local: true, cloud: true, pending: false, onlyThisDevice: false,
    } as RestorePoint;
    expect(restorePointTitle(point)).toBe('整理前');
    const text = confirmRestorePointMessage(point);
    expect(text).toContain('兩台裝置都會回到');
    expect(text).toContain('還原前');
    expect(withWholeRestoreSyncNote('原本的文字')).toContain('另一台裝置同步時也會跟著回到');
  });
});

describe('還原清單', () => {
  // 這台電腦的時間（formatSyncTime 用這台的時區）
  const at = (h: number, m: number, s = 0) => new Date(2026, 10, 24, h, m, s).getTime();
  const me = 'aaaaaaaaaaaa';
  const other = 'bbbbbbbbbbbb';
  const savepoint = (patch: Partial<SavepointRestorePoint>): SavepointRestorePoint => ({
    type: 'savepoint', id: `sp-${Math.random()}`, kind: 'manual', name: null, nameKnown: true, time: at(9, 0),
    deviceId: me, local: true, cloud: true, pending: false, onlyThisDevice: false, ...patch,
  });
  const manualMine = savepoint({ id: 'm1', name: '整理前', time: at(14, 3) });
  const manualOther = savepoint({ id: 'm2', name: null, deviceId: other, local: false, time: at(13, 0) });
  const autoPoint = savepoint({ id: 'a1', kind: 'auto', name: '還原前', deviceId: other, time: at(12, 30) });
  const version: RestorePoint = { type: 'version', id: 'v1', time: at(11, 45, 27), deviceId: me };
  const legacy: RestorePoint = { type: 'legacy', legacy: true, id: 'legacy-cloud-backup', label: '設定頁「上傳到雲端」存的那份', time: null, load: async () => ({}) };

  it('分成四組，照「你建立的 → 還原前自動存的 → 雲端舊版 → 舊的整份雲端備份」排', () => {
    const groups = groupRestorePoints([manualMine, manualOther, autoPoint, version, legacy]);
    expect(groups.map((g) => RESTORE_GROUP_TEXT[g.group].heading)).toEqual(['你建立的存檔點', '還原前自動存的', '雲端自動保留的舊版', '舊的整份雲端備份']);
    expect(groups[0].points).toEqual([manualMine, manualOther]);
    expect(groupRestorePoints([version])).toHaveLength(1);
  });

  it('你建立的存檔點：名稱、日期時間、這台／另一台', () => {
    expect(restorePointRow(manualMine, me)).toEqual({ title: '整理前', details: ['2026/11/24 14:03', '這台建立的'] });
    expect(restorePointRow(manualOther, me)).toEqual({ title: '（沒有取名）', details: ['2026/11/24 13:00', '另一台建立的'] });
    expect(restorePointRow(savepoint({ nameKnown: false, deviceId: other, unreadable: 'LSYNC_WRONG_PASSWORD' }), me).details).toContain('主密碼不對，打不開');
  });

  it('自動存的和雲端舊版不標「這台／另一台建立」', () => {
    expect(restorePointRow(autoPoint, me)).toEqual({ title: '2026/11/24 12:30', details: [] });
    expect(restorePointRow(version, me)).toEqual({ title: '2026/11/24 11:45:27', details: [] });
    expect(restorePointRow({ ...version, deviceId: other }, me)).toEqual({ title: '2026/11/24 11:45:27', details: [] });
    expect(restorePointRow(savepoint({ kind: 'auto', name: '還原前', pending: true }), me).details).toEqual(['還沒上傳到雲端']);
    expect(restorePointRow(legacy, me)).toEqual({ title: '設定頁「上傳到雲端」存的那份', details: [] });
  });

  it('確認文字說是哪一種、哪個時間', () => {
    expect(confirmRestorePointMessage(manualMine)).toContain('確定要讀回你建立的存檔點「整理前」（2026/11/24 14:03）嗎？');
    expect(confirmRestorePointMessage(manualOther)).toContain('確定要讀回你建立的存檔點（2026/11/24 13:00，沒有取名）嗎？');
    expect(confirmRestorePointMessage(autoPoint)).toContain('確定要讀回還原前自動存的存檔點（2026/11/24 12:30）嗎？');
    expect(confirmRestorePointMessage(version)).toContain('確定要讀回雲端自動保留的舊版（2026/11/24 11:45:27）嗎？');
    expect(confirmRestorePointMessage(legacy)).toContain('確定要讀回舊的整份雲端備份（設定頁「上傳到雲端」存的那份）嗎？');
    expect(confirmDeleteSavepointMessage(manualMine)).toContain('確定要刪除你建立的存檔點「整理前」（2026/11/24 14:03）嗎？');
  });

  it('讀回成功：說萬一讀錯怎麼回去，和讀回前的備份在哪', () => {
    const text = restoredText('C:\\x\\backups\\snap.json');
    expect(text).toContain('「還原前自動存的」');
    expect(text).toContain('C:\\x\\backups\\snap.json');
    expect(restoredText(null)).not.toContain('備份到');
  });
});
