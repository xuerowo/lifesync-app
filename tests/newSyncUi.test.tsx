// 新同步（沙盒限定）的畫面：設定頁的「新同步（測試中）」只在打開時出現、沒開時設定頁和原本一樣；
// 欠券的顯示；白話文字；完成次數只在畫面上顯示 0（A13）。內容都是編的測試資料。
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import SettingsView from '../src/components/Settings/SettingsView.tsx';
import NewSyncPanel from '../src/components/Settings/NewSyncPanel.tsx';
import { AppDataContext } from '../src/contexts/useAppData.ts';
import type { AppDataContextValue } from '../src/contexts/useAppData.ts';
import {
  confirmRestorePointMessage,
  describeBlockReason,
  describeNotice,
  describeSyncOutcome,
  owedTicketsText,
  restorePointTitle,
  withWholeRestoreSyncNote,
} from '../src/domain/newSyncText.ts';
import { countIndicatorProgress } from '../src/domain/plans.ts';
import type { DesktopSync, DesktopSyncStatus } from '../src/platform/desktopSync.ts';
import { createDefaultData } from '../src/shared/defaultData.ts';
import type { SyncOutcome } from '../src/sync/engine.ts';
import type { RestorePoint } from '../src/sync/savepoints.ts';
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
    expect(describeSyncOutcome({ status: 'synced', started: 'join', changed: true, ...base } as unknown as SyncOutcome).text).toContain('備份');
    expect(describeSyncOutcome({ status: 'blocked', reason: 'wrongPassword', ...base } as unknown as SyncOutcome).tone).toBe('warning');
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
