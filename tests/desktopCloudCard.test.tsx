// 電腦版設定頁的「雲端」卡片：雲端的東西全部在最上面的一張卡片裡，最上面一顆「自動同步」開關。
// - 關著：雲端設定欄位（展開）、測試連線、上傳到雲端、從雲端還原、雲端圖庫備份（上傳圖庫、下載圖庫、清掉沒用到的圖片）、提醒
// - 開著：同步狀態和立即同步、圖庫同步狀態（卡片裡的小區塊，不是獨立卡片）、存檔點、預設收起來的「雲端設定」（主密碼唯讀）
// - 設定頁沒有「進階」，也沒有「清掉舊版雲端檔案」「關閉新同步…」
// 開關本身的打開、關閉流程（檢查、確認框、快照、存檔、寫開關）在 tests/newSyncActivationUi.test.tsx。
// 主程序、控制器、圖庫同步都是假的；內容都是編的測試資料。
import { act } from 'react';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { GallerySync, GallerySyncStatus } from '../src/platform/galleryTypes.ts';

const galleryStatus: GallerySyncStatus = {
  state: 'idle',
  pendingUploads: 2,
  missingLocal: 3,
  missingEverywhere: 0,
  unsafe: 0,
  tooLarge: 0,
  decryptFailed: 0,
  lastPassAt: null,
  lastError: null,
  downloadAll: null,
};
const fakeGallery: GallerySync = {
  getStatus: () => galleryStatus,
  subscribe: () => () => {},
  markChanged: () => {},
  ensureLocal: async (name) => ({ ok: true, name }),
  downloadAll: async () => galleryStatus.downloadAll as never,
  stopDownloadAll: () => {},
};
vi.mock('../src/platform/gallerySyncInstance.ts', () => ({
  currentGallerySync: () => fakeGallery,
  getGallerySync: async () => fakeGallery,
}));

import SettingsView from '../src/components/Settings/SettingsView.tsx';
import { AppDataContext } from '../src/contexts/useAppData.ts';
import type { AppDataContextValue } from '../src/contexts/useAppData.ts';
import {
  AUTO_SYNC_HINT_OFF,
  AUTO_SYNC_HINT_ON,
  CLOSE_RELAUNCHING_TEXT,
  CONFIRM_CLOSE_NEW_SYNC,
  MASTER_LOCKED_NOTE,
} from '../src/domain/newSyncEnableText.ts';
import type { DesktopSync, DesktopSyncStatus } from '../src/platform/desktopSync.ts';
import { createDefaultData } from '../src/shared/defaultData.ts';
import type { LifeSyncData } from '../src/types/data.ts';
import { findElement, installFakeDomGlobals, mountFake, reactProps } from './fakeDom.ts';
import type { FakeElement, Mounted } from './fakeDom.ts';

beforeAll(() => installFakeDomGlobals(vi.stubGlobal));
afterAll(() => vi.unstubAllGlobals());
afterEach(() => {
  delete (window as unknown as { electronAPI?: unknown }).electronAPI;
  const g = globalThis as { confirm?: unknown; alert?: unknown };
  delete g.confirm;
  delete g.alert;
});

const settle = async () => {
  for (let i = 0; i < 10; i++) await act(async () => {});
};
const press = async (el: FakeElement) => {
  await act(async () => {
    (reactProps(el).onClick as (e: unknown) => void)({ stopPropagation: () => {}, preventDefault: () => {}, target: el, currentTarget: el });
  });
  await settle();
};
const all = (root: FakeElement, match: (el: FakeElement) => boolean): FakeElement[] => {
  const found: FakeElement[] = [];
  findElement(root, (el) => (match(el) && found.push(el), false));
  return found;
};
const buttonWith = (root: FakeElement, label: string) => {
  const found = findElement(root, (el) => el.localName === 'button' && el.textContent.trim().startsWith(label));
  if (!found) throw new Error(`找不到按鈕「${label}」`);
  return found;
};
const hasButton = (root: FakeElement, label: string) => Boolean(findElement(root, (el) => el.localName === 'button' && el.textContent.trim().startsWith(label)));
const switchOf = (root: FakeElement) => {
  const found = findElement(root, (el) => reactProps(el).role === 'switch');
  if (!found) throw new Error('找不到「自動同步」開關');
  return found;
};
/** 開關旁邊那一句說明 */
const hintOf = (m: Mounted) => findElement(m.container, (el) => reactProps(el).id === 'auto-sync-switch-hint')?.textContent.trim();
const headings = (m: Mounted, tag: 'h2' | 'h3') => all(m.container, (el) => el.localName === tag).map((el) => el.textContent.trim());

const filledData = (patch: Partial<LifeSyncData['cloudConfig']> = {}): LifeSyncData => {
  const d = createDefaultData();
  d.cloudConfig = { ...d.cloudConfig, url: 'https://dav.example.test/dav', username: 'someone@example.test', password: 'app-pass', masterPassword: 'master-1', ...patch };
  return d;
};

const ok = { at: Date.UTC(2026, 10, 25, 1, 0), ok: true };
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
  // 啟用的步驟都做完了：進度區什麼都不顯示
  activation: { probe: ok, firstSync: ok, galleryProbe: ok, galleryCopy: { ...ok, status: 'nothingToCopy' }, savepoint: ok, completedAt: ok.at },
  probeBlocked: false,
  ...patch,
});

/** 假的控制器：自動同步開著（用自己的雲端設定） */
const fakeUserSync = (st: DesktopSyncStatus) =>
  ({
    configSource: 'user' as const,
    getStatus: () => st,
    subscribe: () => () => {},
    getActivation: async () => st.activation ?? null,
    recordActivation: async () => st.activation ?? null,
    getCloudAccess: async () => null,
    createSavepoint: async () => null,
    listRestorePoints: async () => ({ points: [], cloudAvailable: true }),
    syncNow: async () => null,
  }) as unknown as DesktopSync;

interface ElectronCalls {
  calls: string[];
}

/** window.electronAPI：每個用到的功能只記下被叫了什麼 */
function installElectron(setResult: { ok: true; relaunching: boolean } = { ok: true, relaunching: true }): ElectronCalls {
  const rec: ElectronCalls = { calls: [] };
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    cloudTestConnection: async (config: { url: string }) => (rec.calls.push(`test:${config.url}`), { success: true }),
    cloudUpload: async (req: { fileName: string }) => (rec.calls.push(`upload:${req.fileName}`), { success: true, versions: [] }),
    cloudDownload: async (req: { fileName: string }) => (rec.calls.push(`download:${req.fileName}`), { success: false, error: 'nope' }),
    cloudSyncGallery: async () => (rec.calls.push('gallery-up'), { success: true, results: [], aborted: false }),
    cloudRestoreGallery: async () => (rec.calls.push('gallery-down'), { success: true, results: [], aborted: false }),
    newSyncSettingSet: async (req: { enabled: boolean }) => (rec.calls.push(`set:${req.enabled}`), setResult),
    newSyncPreflight: async () => ({ ok: true, lifeSyncExists: false, hasDeviceFiles: false, localHasSync: false }),
    snapshotData: async () => ({ success: true, path: 'C:\\backups\\x.json' }),
    unusedImagesPlan: async () => ({ ok: false, code: 'X', error: 'x' }),
    unusedImagesExecute: async () => ({ ok: false, code: 'X', error: 'x' }),
  };
  return rec;
}

function mountSettings(extra: Partial<AppDataContextValue> = {}): Mounted {
  const value = {
    data: filledData(),
    setData: () => {},
    updateData: () => {},
    isSyncing: false,
    setIsSyncing: () => {},
    setSyncProgress: () => {},
    markSecretReentered: () => {},
    flushPendingSave: async () => true,
    newSync: null,
    newSyncStatus: null,
    ...extra,
  } as unknown as AppDataContextValue;
  return mountFake(
    <AppDataContext.Provider value={value}>
      <SettingsView />
    </AppDataContext.Provider>,
  );
}

const mountOn = (extra: Partial<AppDataContextValue> = {}) => {
  const st = status();
  return mountSettings({ newSync: fakeUserSync(st), newSyncStatus: st, ...extra });
};

const at = (html: string, text: string) => {
  const i = html.indexOf(text);
  if (i < 0) throw new Error(`畫面上找不到「${text}」`);
  return i;
};

describe('電腦版設定頁：自動同步關著', () => {
  it('雲端只有一張卡片「雲端」，最上面是「自動同步」開關（aria-checked 是 false）；沒有「雲端加密備份」「雲端同步」「雲端圖庫」「進階」', async () => {
    const m = mountSettings();
    await settle();
    expect(headings(m, 'h2')).toEqual(['雲端', '本機完整備份']);
    const sw = switchOf(m.container);
    expect(reactProps(sw).role).toBe('switch');
    expect(reactProps(sw)['aria-checked']).toBe(false);
    expect(all(m.container, (el) => reactProps(el).role === 'switch')).toHaveLength(1);
    const html = m.html();
    expect(hintOf(m)).toBe(AUTO_SYNC_HINT_OFF);
    for (const word of ['雲端加密備份', '雲端同步', '進階</h3>', '清掉舊版雲端檔案', '關閉新同步', '啟用自動同步', '新同步（測試中）']) {
      expect(html, word).not.toContain(word);
    }
    // 「進階：只匯入資料檔」是本機完整備份底下的另一個東西，不是被拿掉的「進階」區塊
    expect(html).toContain('進階：只匯入資料檔');
    m.unmount();
  });

  it('由上到下：開關 → 雲端設定（展開）→ 測試連線、上傳到雲端、從雲端還原 → 雲端圖庫備份 → 提醒 → 本機完整備份', async () => {
    const m = mountSettings();
    await settle();
    const html = m.html();
    const order = ['自動同步</p>', '雲端設定</h3>', 'WebDAV 伺服器網址', '測試連線', '上傳到雲端', '從雲端還原', '雲端圖庫備份', '* 提醒：', '本機完整備份'];
    const positions = order.map((t) => at(html, t));
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
    // 欄位是展開的（要用），沒有「展開／收起」按鈕
    expect(html).toContain('資料加密主密碼');
    expect(hasButton(m.container, '雲端設定')).toBe(false);
    // 主密碼可以改
    expect(html).toContain('再輸入一次主密碼');
    expect(html).not.toContain(MASTER_LOCKED_NOTE);
    m.unmount();
  });

  it('雲端圖庫備份裡有上傳圖庫、下載圖庫、清掉沒用到的圖片；沒有獨立的「雲端圖庫」卡片、沒有圖庫同步狀態', async () => {
    const m = mountSettings();
    await settle();
    for (const label of ['上傳圖庫', '下載圖庫', '清掉沒用到的圖片']) expect(hasButton(m.container, label), label).toBe(true);
    expect(headings(m, 'h3')).toContain('雲端圖庫備份');
    expect(headings(m, 'h2')).not.toContain('雲端圖庫');
    expect(m.html()).not.toContain('這台少了');
    m.unmount();
  });

  it('測試連線、上傳到雲端、從雲端還原、上傳圖庫、下載圖庫都照常做', async () => {
    const rec = installElectron();
    const g = globalThis as { confirm?: unknown; alert?: unknown };
    const alerts: string[] = [];
    g.confirm = () => true;
    g.alert = (message: string) => alerts.push(message);
    const m = mountSettings();
    await settle();
    await press(buttonWith(m.container, '測試連線'));
    expect(rec.calls).toEqual(['test:https://dav.example.test/dav']);
    expect(m.html()).toContain('連線成功');
    await press(buttonWith(m.container, '上傳到雲端'));
    // 加密要等一下（金鑰推導）
    await vi.waitFor(() => expect(rec.calls).toContain('upload:lifesync_backup_e2ee.dat'));
    await press(buttonWith(m.container, '從雲端還原'));
    await press(buttonWith(m.container, '上傳圖庫'));
    await press(buttonWith(m.container, '下載圖庫'));
    expect(rec.calls).toEqual(['test:https://dav.example.test/dav', 'upload:lifesync_backup_e2ee.dat', 'download:lifesync_backup_e2ee.dat', 'gallery-up', 'gallery-down']);
    // 每個按鈕都真的走到主程序；假的主程序回「下載失敗」，畫面照常告訴用戶、不動資料
    expect(alerts.some((message) => message.startsWith('下載失敗：nope'))).toBe(true);
    expect(alerts.some((message) => message.startsWith('上傳失敗') || message.includes('發生錯誤'))).toBe(false);
    m.unmount();
  });

  it('按開關：雲端設定沒填完就不往下做，說還沒填哪幾項（沒有任何雲端動作）', async () => {
    const rec = installElectron();
    const m = mountSettings({ data: filledData({ password: '', masterPassword: '' }) });
    await settle();
    await press(switchOf(m.container));
    expect(m.html()).toContain('下面的雲端設定還沒填');
    expect(m.html()).toContain('填好之後再打開「自動同步」');
    expect(rec.calls).toEqual([]);
    m.unmount();
  });
});

describe('電腦版設定頁：自動同步開著', () => {
  it('開關 aria-checked 是 true，說明是開著的那一句；整張卡片只有一張，標題「雲端」', async () => {
    const m = mountOn();
    await settle();
    expect(reactProps(switchOf(m.container))['aria-checked']).toBe(true);
    expect(hintOf(m)).toBe(AUTO_SYNC_HINT_ON);
    expect(headings(m, 'h2')).toEqual(['雲端', '本機完整備份']);
    m.unmount();
  });

  it('由上到下：開關 → 狀態和立即同步 → 圖庫同步狀態 → 存檔點 → 雲端設定；圖庫是卡片裡的小區塊（h3），不是獨立卡片', async () => {
    const m = mountOn();
    await settle();
    const html = m.html();
    const order = ['自動同步</p>', '狀態：', '立即同步', '雲端圖庫</h3>', '還有 2 張', '存檔點</h3>', '雲端設定', '本機完整備份'];
    const positions = order.map((t) => at(html, t));
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
    expect(headings(m, 'h3')).toContain('雲端圖庫');
    expect(headings(m, 'h2')).not.toContain('雲端圖庫');
    m.unmount();
  });

  it('沒有「進階」、「清掉舊版雲端檔案」、「關閉新同步…」；沒有上傳到雲端、從雲端還原、上傳圖庫、下載圖庫', async () => {
    const m = mountOn();
    await settle();
    const html = m.html();
    for (const word of ['進階</h3>', '清掉舊版雲端檔案', 'legacy-cleanup', '關閉新同步', '關閉自動同步', '雲端同步</h2>', '新同步（測試中）']) {
      expect(html, word).not.toContain(word);
    }
    for (const label of ['上傳到雲端', '從雲端還原', '上傳圖庫', '下載圖庫', '清掉沒用到的圖片']) expect(hasButton(m.container, label), label).toBe(false);
    m.unmount();
  });

  it('「雲端設定」預設收起來（沒有欄位）；按「雲端設定」展開，再按收起', async () => {
    const m = mountOn();
    await settle();
    const toggle = () => buttonWith(m.container, '雲端設定');
    expect(reactProps(toggle())['aria-expanded']).toBe(false);
    expect(m.html()).not.toContain('WebDAV 伺服器網址');
    expect(m.html()).not.toContain('測試連線');

    await press(toggle());
    expect(reactProps(toggle())['aria-expanded']).toBe(true);
    expect(m.html()).toContain('WebDAV 伺服器網址');
    expect(m.html()).toContain('使用者名稱');
    expect(m.html()).toContain('應用程式密碼');
    expect(m.html()).toContain('測試連線');
    // 展開後也沒有上傳、還原和舊的圖庫按鈕
    for (const label of ['上傳到雲端', '從雲端還原', '上傳圖庫', '下載圖庫']) expect(hasButton(m.container, label), label).toBe(false);

    await press(toggle());
    expect(reactProps(toggle())['aria-expanded']).toBe(false);
    expect(m.html()).not.toContain('WebDAV 伺服器網址');
    m.unmount();
  });

  it('展開後主密碼唯讀、有說明（先把「自動同步」關掉）；這台沒有存好的主密碼時可以填', async () => {
    const locked = mountOn();
    await settle();
    await press(buttonWith(locked.container, '雲端設定'));
    const input = findElement(locked.container, (el) => reactProps(el).name === 'masterPassword');
    expect(input && reactProps(input).readOnly).toBe(true);
    expect(locked.html()).toContain(MASTER_LOCKED_NOTE);
    expect(MASTER_LOCKED_NOTE).toContain('請先把上面的「自動同步」關掉');
    expect(locked.html()).not.toContain('再輸入一次主密碼');
    locked.unmount();

    const empty = mountOn({ data: filledData({ masterPassword: '' }) });
    await settle();
    await press(buttonWith(empty.container, '雲端設定'));
    expect(empty.html()).not.toContain(MASTER_LOCKED_NOTE);
    expect(empty.html()).toContain('再輸入一次主密碼');
    const editable = findElement(empty.container, (el) => reactProps(el).name === 'masterPassword');
    expect(editable && reactProps(editable).readOnly).toBeFalsy();
    empty.unmount();
  });

  it('按開關：確認框是 CONFIRM_CLOSE_NEW_SYNC（預設取消）；按取消什麼都不做，按確定才存檔、寫開關 enabled:false', async () => {
    const rec = installElectron();
    const asked: string[] = [];
    let answer = false;
    const win = window as unknown as { confirmDestructive?: (m: string) => boolean };
    win.confirmDestructive = (message) => (asked.push(message), answer);
    const m = mountOn();
    await settle();
    await press(switchOf(m.container));
    expect(asked).toEqual([CONFIRM_CLOSE_NEW_SYNC]);
    expect(rec.calls).toEqual([]);

    answer = true;
    await press(switchOf(m.container));
    expect(rec.calls).toEqual(['set:false']);
    expect(m.html()).toContain(CLOSE_RELAUNCHING_TEXT);
    delete win.confirmDestructive;
    m.unmount();
  });
});

describe('電腦版設定頁：開關和同步面板互相鎖住', () => {
  const isDisabled = (el: FakeElement) => Boolean(reactProps(el).disabled);

  it('同步進行中（status.syncing）：開關是停用的，不能在同步到一半時關掉', async () => {
    const st = status({ syncing: true });
    const m = mountSettings({ newSync: fakeUserSync(st), newSyncStatus: st });
    await settle();
    expect(isDisabled(switchOf(m.container))).toBe(true);
    m.unmount();
  });

  it('按「立即同步」做到一半：開關停用；做完就能按', async () => {
    installElectron();
    const st = status();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const sync = { ...fakeUserSync(st), syncNow: async () => (await gate, null) } as unknown as DesktopSync;
    const m = mountSettings({ newSync: sync, newSyncStatus: st });
    await settle();
    expect(isDisabled(switchOf(m.container))).toBe(false);
    await act(async () => {
      (reactProps(buttonWith(m.container, '立即同步')).onClick as () => void)();
    });
    expect(isDisabled(switchOf(m.container))).toBe(true);
    release();
    await settle();
    expect(isDisabled(switchOf(m.container))).toBe(false);
    m.unmount();
  });

  it('關閉進行中：開關有 aria-busy，面板的「立即同步」「建立存檔點」「列出可以讀回的」都停用；做完（失敗）後恢復', async () => {
    installElectron();
    const win = window as unknown as { confirmDestructive?: (m: string) => boolean };
    win.confirmDestructive = () => true;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const st = status();
    const m = mountSettings({
      newSync: fakeUserSync(st),
      newSyncStatus: st,
      flushPendingSave: async () => (await gate, false),
    });
    await settle();
    expect(reactProps(switchOf(m.container))['aria-busy']).toBeUndefined();
    await act(async () => {
      (reactProps(switchOf(m.container)).onClick as () => void)();
    });
    await settle();
    expect(reactProps(switchOf(m.container))['aria-busy']).toBe(true);
    for (const label of ['立即同步', '建立存檔點', '列出可以讀回的']) expect(isDisabled(buttonWith(m.container, label)), label).toBe(true);
    release();
    await settle();
    expect(reactProps(switchOf(m.container))['aria-busy']).toBeUndefined();
    for (const label of ['立即同步', '建立存檔點', '列出可以讀回的']) expect(isDisabled(buttonWith(m.container, label)), label).toBe(false);
    delete win.confirmDestructive;
    m.unmount();
  });

  it('「雲端設定」收起時沒有 aria-controls（不指向不存在的元素）', async () => {
    const m = mountOn();
    await settle();
    expect(reactProps(buttonWith(m.container, '雲端設定'))['aria-controls']).toBeUndefined();
    m.unmount();
  });
});
