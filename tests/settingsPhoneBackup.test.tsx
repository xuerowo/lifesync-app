// 手機的設定頁在第 5 階段之後的樣子（手機版第 5 階段 WP11）：「本機完整備份」是 zip 檔的匯出、還原，
// 下面是「雲端圖庫」卡片（圖庫同步的狀態、下載全部圖片、自動下載開關）。
// 畫面固定在 tests/__snapshots__/settings-phone.html（加入雲端資料之後）、settings-phone-fallback.html（同步控制器還沒建好）。
// 電腦版新同步沒打開的畫面由 tests/newSyncUi.test.tsx 的 settings-desktop-off.html 保證一個字都沒變。內容都是編的測試資料。
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { GallerySync, GallerySyncStatus } from '../src/platform/galleryTypes.ts';

vi.mock('../src/platform/detect.ts', () => ({ detectPlatform: () => 'capacitor' }));

const MB = 1024 * 1024;
const galleryStatus: GallerySyncStatus = {
  state: 'idle',
  pendingUploads: 2,
  missingLocal: 7,
  missingEverywhere: 0,
  unsafe: 0,
  tooLarge: 0,
  decryptFailed: 0,
  // 時間不放（快照不能跟著今天的日期變）
  lastPassAt: null,
  lastError: null,
  downloadAll: { state: 'idle', remaining: 7, remainingBytes: 21.3 * MB, reason: null },
};
const fakeGallery: GallerySync = {
  getStatus: () => galleryStatus,
  subscribe: () => () => {},
  markChanged: () => {},
  ensureLocal: async (name) => ({ ok: true, name }),
  downloadAll: async () => galleryStatus.downloadAll,
  stopDownloadAll: () => {},
};
vi.mock('../src/platform/gallerySyncInstance.ts', () => ({
  currentGallerySync: () => fakeGallery,
  getGallerySync: async () => fakeGallery,
}));

import SettingsView from '../src/components/Settings/SettingsView.tsx';
import { AppDataContext } from '../src/contexts/useAppData.ts';
import type { AppDataContextValue } from '../src/contexts/useAppData.ts';
import type { DesktopSync, DesktopSyncStatus } from '../src/platform/desktopSync.ts';
import { createDefaultData } from '../src/shared/defaultData.ts';

const syncStatus: DesktopSyncStatus = {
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
};

const renderSettings = (extra: Partial<AppDataContextValue> = {}) =>
  renderToStaticMarkup(
    <AppDataContext.Provider
      value={
        {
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
        } as unknown as AppDataContextValue
      }
    >
      <SettingsView />
    </AppDataContext.Provider>,
  );

describe('手機的設定頁：完整備份 zip 和雲端圖庫', () => {
  const html = renderSettings({ newSync: {} as DesktopSync, newSyncStatus: syncStatus });

  it('雲端圖庫卡片顯示圖庫同步的狀態和「下載全部圖片」', () => {
    expect(html).toContain('雲端圖庫');
    expect(html).toContain('還有 2 張等著上傳');
    expect(html).toContain('這台少了 7 張（約 21.3\u00a0MB），要看的時候會自動下載');
    expect(html).toContain('還有 7 張、約 21.3\u00a0MB');
    expect(html).toContain('自動下載全部圖片');
    expect(html).not.toContain('Wi-Fi');
  });

  it('正在做別的事時，備份按鈕和「下載全部圖片」停用', () => {
    const busy = renderSettings({ newSync: {} as DesktopSync, newSyncStatus: syncStatus, isSyncing: true });
    for (const label of ['匯出完整備份', '還原完整備份', '下載全部圖片']) {
      const button = busy.slice(busy.lastIndexOf('<button', busy.indexOf(label)), busy.indexOf(label));
      expect(button, label).toContain('disabled=""');
    }
  });

  it('畫面（加入雲端資料之後；同步控制器還沒建好）', async () => {
    await expect(html).toMatchFileSnapshot('./__snapshots__/settings-phone.html');
    await expect(renderSettings()).toMatchFileSnapshot('./__snapshots__/settings-phone-fallback.html');
  });
});
