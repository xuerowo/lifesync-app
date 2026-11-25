// 第 6 階段 WP7：電腦版設定頁的「啟用新同步」畫面（第 6 階段計畫 §2、S4、S5、F6、F7）。
// - 新同步關著：「雲端同步（新）」卡片的檢查清單（NewSyncActivationCard）：一項過了才開下一項；主密碼不對、轉址擋下；
//   雲端上已經有新同步的資料時再問一次；啟用照「快照 → 存好 → 寫開關」的順序，快照或存檔失敗就停
// - 用自己的雲端設定開著：啟用進度（NewSyncActivationProgress）每一步的樣子、複製舊圖庫的取消和再試一次、略過複製；
//   「關閉新同步…」的確認；「雲端設定」的主密碼唯讀規則
// - 網址或帳號改了要重新檢查雲端（cloudTargetChanged；控制器那邊的測試在 tests/newSyncActivation.test.ts）
// 主程序、控制器都是假的；內容都是編的測試資料。
import { act, useSyncExternalStore } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const steps = vi.hoisted(() => ({
  runGalleryProbe: vi.fn(),
  runLegacyGalleryCopy: vi.fn(),
  createActivationSavepoint: vi.fn(),
  skipLegacyGalleryCopy: vi.fn(),
}));

// 啟用步驟 ③④⑤ 換成假的（判斷下一步的 nextActivationStep 等照用真的）
vi.mock('../src/platform/newSyncActivation.ts', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/platform/newSyncActivation.ts')>();
  return { ...real, ...steps };
});

import NewSyncActivationCard from '../src/components/Settings/NewSyncActivationCard.tsx';
import type { EnableApi } from '../src/components/Settings/NewSyncActivationCard.tsx';
import NewSyncActivationProgress from '../src/components/Settings/NewSyncActivationProgress.tsx';
import NewSyncPanel from '../src/components/Settings/NewSyncPanel.tsx';
import LegacyCleanupCard from '../src/components/Settings/LegacyCleanupCard.tsx';
import SettingsView from '../src/components/Settings/SettingsView.tsx';
import { AppDataContext } from '../src/contexts/useAppData.ts';
import type { AppDataContextValue } from '../src/contexts/useAppData.ts';
import {
  CLOUD_HAS_DATA_TEXT,
  CLOUD_OTHER_DATA_SET_TEXT,
  CONFIRM_CLOSE_NEW_SYNC,
  CONFIRM_ENABLE_OTHER_DATA_SET,
  CONFIRM_ENABLE_USE_CLOUD,
  ENABLE_FLUSH_FAILED_TEXT,
  ENABLE_MASTER_NO_BACKUP,
  ENABLE_MASTER_OK,
  ENABLE_MASTER_WRONG,
  ENABLE_NOT_AVAILABLE_TEXT,
  ENABLE_RELAUNCHING_TEXT,
  ENABLE_SNAPSHOT_UNAVAILABLE_TEXT,
  ENABLE_STEP_TEXT,
  MASTER_LOCKED_NOTE,
  ACTIVATION_KEEP_SEPARATELY_BUTTON,
  ACTIVATION_KEEP_SEPARATELY_HINT,
  activationResetText,
  enableStepStateText,
  preflightKind,
} from '../src/domain/newSyncEnableText.ts';
import { ACTIVATION_STEP_TEXT } from '../src/domain/newSyncText.ts';
import type { DesktopSync, DesktopSyncStatus } from '../src/platform/desktopSync.ts';
import { PROBE_RESET_DETAIL, cloudTargetChanged, nextActivationStep } from '../src/platform/newSyncActivation.ts';
import type { LegacyCopyResult, LegacyCopyProgress } from '../src/platform/legacyGalleryCopy.ts';
import { createDefaultData } from '../src/shared/defaultData.ts';
import { CLOUD_DOWNLOAD_NOT_FOUND_REASON } from '../src/shared/errorMessages.ts';
import { mergeActivationRecord } from '../src/shared/newSyncSetting.ts';
import type { ActivationRecord, NewSyncPreflightResult, NewSyncSettingSetResult } from '../src/shared/newSyncSetting.ts';
import { LsyncError, encodeLsync } from '../src/sync/cloudFile.ts';
import { ZERO_HLC, formatHlc } from '../src/sync/hlc.ts';
import { checkNewSyncMaster } from '../src/components/Settings/newSyncMasterCheck.ts';
import type { LifeSyncData } from '../src/types/data.ts';
import { click, findElement, installFakeDomGlobals, mountFake, reactProps } from './fakeDom.ts';
import type { FakeElement, Mounted } from './fakeDom.ts';

beforeAll(() => installFakeDomGlobals(vi.stubGlobal));
afterAll(() => vi.unstubAllGlobals());
beforeEach(() => {
  for (const fn of Object.values(steps)) fn.mockReset();
});

/** 等非同步的按鈕動作做完 */
const settle = async () => {
  for (let i = 0; i < 10; i++) await act(async () => {});
};

const textOf = (el: FakeElement | null) => (el ? el.textContent : '');
/** 按按鈕，等它的非同步動作做完（fakeDom 的 click 會把 onClick 回傳的 Promise 交給 act，這裡不交） */
const press = async (el: FakeElement) => {
  await act(async () => {
    (reactProps(el).onClick as (e: unknown) => void)({ stopPropagation: () => {}, preventDefault: () => {}, target: el, currentTarget: el });
  });
  await settle();
};
const button = (root: FakeElement, label: string) => {
  const found = findElement(root, (el) => el.localName === 'button' && el.textContent.trim() === label);
  if (!found) throw new Error(`找不到按鈕「${label}」`);
  return found;
};
const hasButton = (root: FakeElement, label: string) => Boolean(findElement(root, (el) => el.localName === 'button' && el.textContent.trim() === label));
const isDisabled = (el: FakeElement) => Boolean(reactProps(el).disabled);
const stepItem = (root: FakeElement, step: string) => {
  const found = findElement(root, (el) => el.localName === 'li' && el.getAttribute('data-step') === step);
  if (!found) throw new Error(`找不到第 ${step} 項`);
  return found;
};

// ── 新同步關著：「雲端同步（新）」卡片 ─────────────────────────────────────────

const filledData = (patch: Partial<LifeSyncData['cloudConfig']> = {}): LifeSyncData => {
  const d = createDefaultData();
  d.cloudConfig = { ...d.cloudConfig, url: 'https://dav.example.test/dav', username: 'someone@example.test', password: 'app-pass', masterPassword: 'master-1', ...patch };
  return d;
};

/** 主程序下載來的同步檔（內容是假的；畫面怎麼解開由 decodeDeviceFile 決定，真的解法在 newSyncMasterCheck 的測試） */
const DEVICE_FILE = { name: '0123456789ab.lsync', data: new Uint8Array([1, 2, 3, 4]) };

interface FakeEnable {
  api: EnableApi;
  calls: string[];
  /** 下一次 preflight 的結果 */
  preflight: NewSyncPreflightResult;
  download: { success: true; data: Uint8Array } | { success: false; error: string };
  snapshotOk: boolean;
  flushOk: boolean;
  setResult: NewSyncSettingSetResult;
  flush: () => Promise<boolean>;
}

function fakeEnable(): FakeEnable {
  const f: FakeEnable = {
    calls: [],
    preflight: { ok: true, lifeSyncExists: false, hasDeviceFiles: false, localHasSync: false },
    download: { success: true, data: new Uint8Array([1, 2, 3]) },
    snapshotOk: true,
    flushOk: true,
    setResult: { ok: true, relaunching: true },
    api: {},
    flush: async () => {
      f.calls.push('flush');
      return f.flushOk;
    },
  };
  f.api = {
    cloudTestConnection: async () => {
      f.calls.push('test');
      return { success: true };
    },
    cloudDownload: async (payload) => {
      f.calls.push(`download:${payload.fileName}`);
      return f.download;
    },
    newSyncPreflight: async () => {
      f.calls.push('preflight');
      return f.preflight;
    },
    snapshotData: async (payload) => {
      f.calls.push(`snapshot:${payload.reason}`);
      return f.snapshotOk ? { success: true, path: 'C:\\fake\\backups\\snap.json' } : { success: false, code: 'ENOSPC', error: 'ENOSPC: no space left on device' };
    },
    newSyncSettingSet: async (req) => {
      f.calls.push(`set:${req.enabled}`);
      return f.setResult;
    },
  };
  return f;
}

function mountCard(
  f: FakeEnable,
  {
    data = filledData(),
    decrypt = async () => '{}',
    decodeDeviceFile = async () => ({}),
    confirmAction = () => true,
    masterEditing = false,
  }: {
    data?: LifeSyncData;
    decrypt?: (d: Uint8Array, p: string) => Promise<string>;
    decodeDeviceFile?: (d: Uint8Array, p: string) => Promise<unknown>;
    confirmAction?: (m: string) => boolean;
    masterEditing?: boolean;
  } = {},
): Mounted & { data: LifeSyncData; rerender: (d: LifeSyncData) => void } {
  const element = (d: LifeSyncData) => (
    <NewSyncActivationCard
      data={d}
      masterEditing={masterEditing}
      busy={false}
      api={f.api}
      flushPendingSave={f.flush}
      onCloudUpload={async () => {
        f.calls.push('upload');
        return true;
      }}
      decrypt={decrypt}
      decodeDeviceFile={decodeDeviceFile}
      confirmAction={confirmAction}
    />
  );
  const m = mountFake(element(data));
  return { ...m, data, rerender: (d) => m.render(element(d)) };
}

const checkInstaller = (root: FakeElement) => {
  // react-dom 把 input 的 type、name 設成屬性值（property），假 DOM 的 attributes 裡沒有：用旁邊的文字找
  const label = findElement(root, (el) => el.localName === 'label' && el.textContent.includes('我已經留好安裝檔了'));
  const box = label && findElement(label, (el) => el.localName === 'input');
  act(() => (reactProps(box!).onChange as (e: unknown) => void)({ target: { checked: true } }));
};

/** 走到某一項之前的所有檢查 */
async function passUntil(m: Mounted, last: '②' | '③' | '④') {
  click(button(m.container, '啟用新同步…'));
  checkInstaller(m.container);
  await press(button(stepItem(m.container, '②'), '測試連線'));
  if (last === '②') return;
  await press(button(stepItem(m.container, '③'), '檢查主密碼'));
  if (last === '③') return;
  await press(button(stepItem(m.container, '④'), '檢查雲端'));
}

const stateOf = (m: Mounted, step: string) => {
  const li = stepItem(m.container, step);
  return findElement(li, (el) => el.localName === 'span' && el.getAttribute('class')?.includes('text-sky-600') === true)?.textContent;
};

describe('新同步關著：「雲端同步（新）」卡片的檢查清單', () => {
  it('收著時只有說明和「啟用新同步…」；打開後一項過了才開下一項（①→②→③→④→⑤⑥）', async () => {
    const f = fakeEnable();
    const m = mountCard(f);
    expect(m.html()).toContain('雲端同步（新）');
    expect(m.html()).not.toContain('data-step');
    click(button(m.container, '啟用新同步…'));
    expect(stateOf(m, '①')).toBe(enableStepStateText('todo'));
    // ① 要留的是更新前（沒有新同步）的那一版；只裝回舊版不會關掉新同步（F12 第 2 點）
    expect(textOf(stepItem(m.container, '①'))).toContain(ENABLE_STEP_TEXT.installer.title);
    expect(textOf(stepItem(m.container, '①'))).toContain(ENABLE_STEP_TEXT.installer.hint);
    expect(ENABLE_STEP_TEXT.installer.title).toBe('先留一份更新前那一版的安裝檔');
    expect(ENABLE_STEP_TEXT.installer.hint).toContain('更新到這一版之前用的那份 LifeSync 安裝檔');
    expect(ENABLE_STEP_TEXT.installer.hint).toContain('只裝回舊版不會關掉新同步');
    expect(ENABLE_STEP_TEXT.installer.hint).toContain('「關閉新同步…」');
    expect(ENABLE_STEP_TEXT.installer.hint).not.toContain('重新安裝這一版');
    for (const s of ['②', '③', '④', '⑤', '⑥']) expect(stateOf(m, s)).toBe(enableStepStateText('locked'));
    // 鎖著的項目沒有按鈕
    expect(hasButton(stepItem(m.container, '②'), '測試連線')).toBe(false);

    checkInstaller(m.container);
    expect(stateOf(m, '①')).toBe(enableStepStateText('done'));
    expect(stateOf(m, '②')).toBe(enableStepStateText('todo'));
    expect(stateOf(m, '③')).toBe(enableStepStateText('locked'));

    await press(button(stepItem(m.container, '②'), '測試連線'));
    expect(stateOf(m, '②')).toBe(enableStepStateText('done'));
    expect(stateOf(m, '③')).toBe(enableStepStateText('todo'));
    expect(stateOf(m, '④')).toBe(enableStepStateText('locked'));

    await press(button(stepItem(m.container, '③'), '檢查主密碼'));
    expect(textOf(stepItem(m.container, '③'))).toContain(ENABLE_MASTER_OK);
    expect(stateOf(m, '④')).toBe(enableStepStateText('todo'));
    expect(stateOf(m, '⑥')).toBe(enableStepStateText('locked'));

    await press(button(stepItem(m.container, '④'), '檢查雲端'));
    expect(stateOf(m, '④')).toBe(enableStepStateText('done'));
    expect(textOf(stepItem(m.container, '④'))).toContain('雲端上還沒有新同步的資料');
    expect(stateOf(m, '⑤')).toBe(enableStepStateText('optional'));
    expect(stateOf(m, '⑥')).toBe(enableStepStateText('todo'));
    expect(f.calls).toEqual(['test', 'download:lifesync_backup_e2ee.dat', 'preflight']);
    // 只讀：還沒拍快照、還沒改開關
    expect(f.calls.some((c) => c.startsWith('snapshot') || c.startsWith('set'))).toBe(false);
    m.unmount();
  });

  it('雲端設定沒填完、主密碼還在修改：「測試連線」按不下去', async () => {
    const f = fakeEnable();
    const m = mountCard(f, { data: filledData({ password: '', masterPassword: '' }) });
    click(button(m.container, '啟用新同步…'));
    checkInstaller(m.container);
    expect(textOf(stepItem(m.container, '②'))).toContain('還沒填：「應用程式密碼」、「資料加密主密碼」');
    expect(isDisabled(button(stepItem(m.container, '②'), '測試連線'))).toBe(true);
    m.unmount();

    const editing = mountCard(f, { masterEditing: true });
    click(button(editing.container, '啟用新同步…'));
    checkInstaller(editing.container);
    expect(textOf(stepItem(editing.container, '②'))).toContain('主密碼還在修改中');
    expect(isDisabled(button(stepItem(editing.container, '②'), '測試連線'))).toBe(true);
    editing.unmount();
  });

  it('主密碼解不開雲端上的舊備份：擋下，④ 不會打開', async () => {
    const f = fakeEnable();
    const m = mountCard(f, {
      decrypt: async () => {
        throw Object.assign(new Error('bad'), { code: 'DECRYPT_FAILED' });
      },
    });
    await passUntil(m, '③');
    expect(stateOf(m, '③')).toBe(enableStepStateText('failed'));
    expect(textOf(stepItem(m.container, '③'))).toContain(ENABLE_MASTER_WRONG);
    expect(ENABLE_MASTER_WRONG).toContain('主密碼和雲端上舊備份用的不一樣');
    expect(stateOf(m, '④')).toBe(enableStepStateText('locked'));
    expect(stateOf(m, '⑥')).toBe(enableStepStateText('locked'));
    m.unmount();
  });

  it('雲端上沒有舊備份：說明一下，可以往下做；下載失敗（其他原因）擋下', async () => {
    const f = fakeEnable();
    f.download = { success: false, error: `${CLOUD_DOWNLOAD_NOT_FOUND_REASON}\n（技術細節：404 Not Found）` };
    const m = mountCard(f);
    await passUntil(m, '③');
    expect(textOf(stepItem(m.container, '③'))).toContain(ENABLE_MASTER_NO_BACKUP);
    expect(stateOf(m, '④')).toBe(enableStepStateText('todo'));
    m.unmount();

    const g = fakeEnable();
    g.download = { success: false, error: '連不上伺服器，請檢查網址和網路。' };
    const n = mountCard(g);
    await passUntil(n, '③');
    expect(stateOf(n, '③')).toBe(enableStepStateText('failed'));
    expect(stateOf(n, '④')).toBe(enableStepStateText('locked'));
    n.unmount();
  });

  it('伺服器要求轉址（REDIRECT）：擋下，請用戶檢查網址或回報；⑥ 不會打開', async () => {
    const f = fakeEnable();
    f.preflight = { ok: false, code: 'REDIRECT', error: 'server redirected to https://elsewhere.example.test/' };
    const m = mountCard(f);
    await passUntil(m, '④');
    expect(stateOf(m, '④')).toBe(enableStepStateText('failed'));
    const text = textOf(stepItem(m.container, '④'));
    expect(text).toContain('伺服器要求轉到別的網址');
    expect(text).toContain('LifeSync 不會跟著轉');
    expect(text).toContain('REDIRECT');
    expect(stateOf(m, '⑤')).toBe(enableStepStateText('locked'));
    expect(stateOf(m, '⑥')).toBe(enableStepStateText('locked'));
    m.unmount();
  });

  it('這台以前開過新同步、雲端上是同一組資料（資料組代號一樣）：說「接著用」，啟用時不再問', async () => {
    const f = fakeEnable();
    f.preflight = {
      ok: true,
      lifeSyncExists: true,
      hasDeviceFiles: true,
      localHasSync: true,
      localDataSetId: 'aaaaaaaaaaaaaaaa',
      cloudDataSetId: 'aaaaaaaaaaaaaaaa',
      deviceFile: DEVICE_FILE,
    };
    const asked: string[] = [];
    const m = mountCard(f, { confirmAction: (msg) => (asked.push(msg), true) });
    await passUntil(m, '④');
    expect(textOf(stepItem(m.container, '④'))).toContain('這次會接著用原本那份同步資料');
    expect(stateOf(m, '⑥')).toBe(enableStepStateText('todo'));
    f.calls.length = 0;
    await press(button(stepItem(m.container, '⑥'), '啟用新同步'));
    expect(asked).toEqual([]);
    expect(f.calls).toEqual(['snapshot:before-enable-new-sync', 'flush', 'set:true']);
    m.unmount();
  });

  it('這台以前開過新同步，但雲端上是另一組資料（或認不出是哪一組）：不說「接著用」，啟用時再問一次；按取消什麼都不做', async () => {
    const cases: Array<Partial<Extract<NewSyncPreflightResult, { ok: true }>>> = [
      { localDataSetId: 'aaaaaaaaaaaaaaaa', cloudDataSetId: 'bbbbbbbbbbbbbbbb' },
      { localDataSetId: null, cloudDataSetId: 'bbbbbbbbbbbbbbbb' },
      // 舊的主程序：沒有這兩欄
      {},
    ];
    for (const ids of cases) {
      const f = fakeEnable();
      f.preflight = { ok: true, lifeSyncExists: true, hasDeviceFiles: true, localHasSync: true, deviceFile: DEVICE_FILE, ...ids };
      const asked: string[] = [];
      let answer = false;
      const m = mountCard(f, { confirmAction: (msg) => (asked.push(msg), answer) });
      await passUntil(m, '④');
      const text = textOf(stepItem(m.container, '④'));
      expect(text, JSON.stringify(ids)).toContain(CLOUD_OTHER_DATA_SET_TEXT);
      expect(text).not.toContain('這次會接著用原本那份同步資料');
      expect(stateOf(m, '⑥')).toBe(enableStepStateText('todo'));
      f.calls.length = 0;
      await press(button(stepItem(m.container, '⑥'), '啟用新同步'));
      expect(asked).toEqual([CONFIRM_ENABLE_OTHER_DATA_SET]);
      expect(f.calls).toEqual([]);
      answer = true;
      await press(button(stepItem(m.container, '⑥'), '啟用新同步'));
      expect(f.calls).toEqual(['snapshot:before-enable-new-sync', 'flush', 'set:true']);
      m.unmount();
    }
    // 雲端上沒有同步檔（只有這台以前留下的 _sync）：接著用
    expect(preflightKind({ ok: true, lifeSyncExists: true, hasDeviceFiles: false, localHasSync: true, localDataSetId: 'aaaaaaaaaaaaaaaa', cloudDataSetId: null })).toBe('resume');
  });

  it('雲端上已經有新同步的資料：用填的主密碼解開下載來的同步檔；解不開（關著時改了主密碼）擋下，⑤⑥ 不會打開', async () => {
    for (const localHasSync of [true, false]) {
      const f = fakeEnable();
      f.preflight = { ok: true, lifeSyncExists: true, hasDeviceFiles: true, localHasSync, deviceFile: DEVICE_FILE };
      const tried: Array<[number, string]> = [];
      const m = mountCard(f, {
        decodeDeviceFile: async (data, password) => {
          tried.push([data.byteLength, password]);
          throw new LsyncError('LSYNC_WRONG_PASSWORD', '主密碼不正確');
        },
      });
      await passUntil(m, '④');
      expect(tried).toEqual([[DEVICE_FILE.data.byteLength, 'master-1']]);
      expect(stateOf(m, '④')).toBe(enableStepStateText('failed'));
      expect(textOf(stepItem(m.container, '④'))).toContain('主密碼和雲端上新同步的資料用的不一樣');
      expect(stateOf(m, '⑤')).toBe(enableStepStateText('locked'));
      expect(stateOf(m, '⑥')).toBe(enableStepStateText('locked'));
      m.unmount();
    }
  });

  it('雲端上已經有新同步的資料，但沒下載到同步檔、讀不懂、或是比較新版本存的：一樣擋下', async () => {
    const cases: Array<[NewSyncPreflightResult, (() => Promise<unknown>) | null, string]> = [
      [{ ok: true, lifeSyncExists: true, hasDeviceFiles: true, localHasSync: false }, null, 'NO_DEVICE_FILE'],
      [{ ok: true, lifeSyncExists: true, hasDeviceFiles: true, localHasSync: false, deviceFile: DEVICE_FILE }, async () => { throw new LsyncError('LSYNC_TRUNCATED', 'x'); }, 'LSYNC_TRUNCATED'],
      [{ ok: true, lifeSyncExists: true, hasDeviceFiles: true, localHasSync: false, deviceFile: DEVICE_FILE }, async () => { throw new LsyncError('LSYNC_FORMAT_TOO_NEW', 'x'); }, '更新到最新版'],
    ];
    for (const [preflight, decode, expected] of cases) {
      const f = fakeEnable();
      f.preflight = preflight;
      const m = mountCard(f, decode ? { decodeDeviceFile: decode } : {});
      await passUntil(m, '④');
      expect(stateOf(m, '④')).toBe(enableStepStateText('failed'));
      expect(textOf(stepItem(m.container, '④'))).toContain(expected);
      expect(stateOf(m, '⑥')).toBe(enableStepStateText('locked'));
      m.unmount();
    }
  });

  it('啟用：照「快照 before-enable-new-sync → 存好 → 寫開關」的順序；成功時說 App 正在重新開啟', async () => {
    const f = fakeEnable();
    const m = mountCard(f);
    await passUntil(m, '④');
    f.calls.length = 0;
    await press(button(stepItem(m.container, '⑥'), '啟用新同步'));
    expect(f.calls).toEqual(['snapshot:before-enable-new-sync', 'flush', 'set:true']);
    expect(textOf(stepItem(m.container, '⑥'))).toContain(ENABLE_RELAUNCHING_TEXT);
    m.unmount();
  });

  it('快照失敗：停下，不存檔、不寫開關；存檔失敗：不寫開關', async () => {
    const f = fakeEnable();
    f.snapshotOk = false;
    const m = mountCard(f);
    await passUntil(m, '④');
    f.calls.length = 0;
    await press(button(stepItem(m.container, '⑥'), '啟用新同步'));
    expect(f.calls).toEqual(['snapshot:before-enable-new-sync']);
    expect(textOf(stepItem(m.container, '⑥'))).toContain('沒辦法先備份目前的資料，所以這次沒有啟用');
    expect(textOf(stepItem(m.container, '⑥'))).toContain('磁碟空間不足');
    m.unmount();

    const g = fakeEnable();
    g.flushOk = false;
    const n = mountCard(g);
    await passUntil(n, '④');
    g.calls.length = 0;
    await press(button(stepItem(n.container, '⑥'), '啟用新同步'));
    expect(g.calls).toEqual(['snapshot:before-enable-new-sync', 'flush']);
    expect(textOf(stepItem(n.container, '⑥'))).toContain(ENABLE_FLUSH_FAILED_TEXT);
    n.unmount();
  });

  it('拍快照被略過（主程序沒有 snapshotData）：說明真正的原因（不是「只有電腦版才能啟用」），不存檔、不寫開關', async () => {
    const f = fakeEnable();
    delete f.api.snapshotData;
    const m = mountCard(f);
    await passUntil(m, '④');
    f.calls.length = 0;
    await press(button(stepItem(m.container, '⑥'), '啟用新同步'));
    expect(f.calls).toEqual([]);
    const text = textOf(stepItem(m.container, '⑥'));
    expect(text).toContain(ENABLE_SNAPSHOT_UNAVAILABLE_TEXT);
    expect(text).not.toContain(ENABLE_NOT_AVAILABLE_TEXT);
    expect(ENABLE_SNAPSHOT_UNAVAILABLE_TEXT).toContain('這次沒有啟用（新同步還是關著，什麼都沒有改）');
    m.unmount();
  });

  it('雲端上已經有新同步的資料、這台沒開過：④ 先說，按啟用時再問一次；按取消就什麼都不做', async () => {
    const f = fakeEnable();
    f.preflight = { ok: true, lifeSyncExists: true, hasDeviceFiles: true, localHasSync: false, deviceFile: DEVICE_FILE };
    const asked: string[] = [];
    let answer = false;
    const m = mountCard(f, {
      confirmAction: (msg) => {
        asked.push(msg);
        return answer;
      },
    });
    await passUntil(m, '④');
    expect(textOf(stepItem(m.container, '④'))).toContain(CLOUD_HAS_DATA_TEXT);
    expect(CLOUD_HAS_DATA_TEXT).toBe('雲端上已經有新同步的資料，這台會改用雲端上的資料（先拍快照）。');
    f.calls.length = 0;
    await press(button(stepItem(m.container, '⑥'), '啟用新同步'));
    expect(asked).toEqual([CONFIRM_ENABLE_USE_CLOUD]);
    expect(f.calls).toEqual([]);

    answer = true;
    await press(button(stepItem(m.container, '⑥'), '啟用新同步'));
    expect(f.calls).toEqual(['snapshot:before-enable-new-sync', 'flush', 'set:true']);
    m.unmount();
  });

  it('checkNewSyncMaster（真的加解密）：同一個主密碼解得開；換過的主密碼擋下；壞掉的檔案、沒有檔案請再檢查一次', async () => {
    const deviceId = '0123456789ab';
    const doc = {
      notes: [],
      _sync: {
        formatVersion: 1,
        dataSetId: '0123456789abcdef',
        deviceId,
        saveNo: 3,
        clock: formatHlc({ ms: 1_800_000_000_000, counter: 0, deviceId }),
        floor: ZERO_HLC,
        stamps: {},
        created: {},
        pos: {},
        deleted: {},
        counters: {},
      },
    };
    const data = await encodeLsync(doc as never, 'old-master');
    const file = { name: `${deviceId}.lsync`, data };
    expect(await checkNewSyncMaster(file, 'old-master')).toBeNull();
    expect(await checkNewSyncMaster(file, 'new-master')).toContain('主密碼和雲端上新同步的資料用的不一樣');
    expect(await checkNewSyncMaster({ ...file, data: data.subarray(0, data.length - 5) }, 'old-master')).toContain('LSYNC_TRUNCATED');
    expect(await checkNewSyncMaster(undefined, 'old-master')).toContain('NO_DEVICE_FILE');
  });

  it('檢查過之後改了雲端設定：②③④ 要重做，⑥ 又鎖起來', async () => {
    const f = fakeEnable();
    const m = mountCard(f);
    await passUntil(m, '④');
    expect(stateOf(m, '⑥')).toBe(enableStepStateText('todo'));
    m.rerender(filledData({ url: 'https://other.example.test/dav' }));
    expect(stateOf(m, '②')).toBe(enableStepStateText('todo'));
    expect(stateOf(m, '③')).toBe(enableStepStateText('locked'));
    expect(stateOf(m, '⑥')).toBe(enableStepStateText('locked'));
    expect(textOf(stepItem(m.container, '②'))).toContain('雲端設定改過了');
    m.unmount();
  });

  it('⑤ 可以不做；按了就用設定頁原本的「上傳到雲端」', async () => {
    const f = fakeEnable();
    const m = mountCard(f);
    await passUntil(m, '④');
    await press(button(stepItem(m.container, '⑤'), '上傳到雲端'));
    expect(f.calls).toContain('upload');
    expect(stateOf(m, '⑤')).toBe(enableStepStateText('done'));
    m.unmount();
  });
});

// ── 用自己的雲端設定開著：啟用進度 ─────────────────────────────────────────────

const ok = { at: Date.UTC(2026, 10, 25, 1, 0), ok: true };

const baseStatus = (patch: Partial<DesktopSyncStatus> = {}): DesktopSyncStatus => ({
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
  activation: {},
  probeBlocked: false,
  ...patch,
});

/** 假的控制器：recordActivation 合併進 status.activation（和真的一樣） */
function fakeController(initial: ActivationRecord, statusPatch: Partial<DesktopSyncStatus> = {}) {
  let status = baseStatus({ activation: structuredClone(initial), ...statusPatch });
  const listeners = new Set<() => void>();
  const sync = {
    configSource: 'user' as const,
    getStatus: () => status,
    subscribe: (l: () => void) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    getActivation: async () => status.activation ?? null,
    recordActivation: async (patch: Partial<ActivationRecord>) => {
      status = { ...status, activation: mergeActivationRecord(status.activation ?? {}, patch, 4242) };
      for (const l of listeners) l();
      return status.activation ?? null;
    },
    getCloudAccess: async () => null,
    createSavepoint: async () => null,
  };
  return { sync: sync as unknown as DesktopSync, get status() { return status; } };
}

/** 掛上啟用進度，控制器的狀態變了就重畫（和 AppDataContext 一樣用 useSyncExternalStore） */
function ProgressHarness({ c }: { c: ReturnType<typeof fakeController> }) {
  const status = useSyncExternalStore(c.sync.subscribe, () => c.status);
  return <NewSyncActivationProgress sync={c.sync} status={status} />;
}
const mountProgress = (c: ReturnType<typeof fakeController>) => mountFake(<ProgressHarness c={c} />);

const stepState = (m: Mounted, step: string) => stepItem(m.container, step).getAttribute('data-state');

const copyResult = (patch: Partial<LegacyCopyResult> = {}): LegacyCopyResult =>
  ({
    status: 'done',
    total: 3,
    copied: 3,
    already: 0,
    failed: 0,
    skippedUnsafe: 0,
    skippedNames: [],
    sizeMismatch: [],
    existingDiffers: [],
    errors: [],
    ...patch,
  }) as LegacyCopyResult;

describe('用自己的雲端設定開著：啟用進度 ①–⑥', () => {
  it('每一步的樣子照 nextActivationStep：做完的打勾、正在做的那步、還沒到的', () => {
    const cases: [ActivationRecord, Partial<DesktopSyncStatus>, Record<string, string>][] = [
      [{}, {}, { probe: 'current', firstSync: 'pending', completed: 'pending' }],
      [{ probe: { ...ok, ok: false, detail: 'PUT FORBIDDEN' } }, { probeBlocked: true }, { probe: 'failed', firstSync: 'pending' }],
      [{ probe: { ...ok, ok: false, detail: PROBE_RESET_DETAIL } }, {}, { probe: 'current' }],
      [{ probe: ok }, {}, { probe: 'done', firstSync: 'current', galleryProbe: 'pending' }],
      [{ probe: ok, firstSync: ok, galleryProbe: { ...ok, ok: false, detail: 'error' } }, {}, { firstSync: 'done', galleryProbe: 'failed' }],
      [
        { probe: ok, firstSync: ok, galleryProbe: ok, galleryCopy: { ...ok, ok: false, status: 'cancelled', total: 5, copied: 2, already: 0, failed: 0 } },
        {},
        { galleryProbe: 'done', galleryCopy: 'current', savepoint: 'pending' },
      ],
      [{ probe: ok, firstSync: ok, galleryProbe: ok, galleryCopy: { ...ok, ok: false, status: 'failed', total: 5, copied: 2, already: 0, failed: 1 } }, {}, { galleryCopy: 'failed' }],
    ];
    for (const [record, statusPatch, expected] of cases) {
      // 跑得動的步驟（③④⑤）在這裡不自動跑：新同步還沒開始（unconverted）
      const c = fakeController(record, { mode: 'unconverted', ...statusPatch });
      const m = mountProgress(c);
      for (const [step, state] of Object.entries(expected)) expect(stepState(m, step), `${JSON.stringify(record)} ${step}`).toBe(state);
      m.unmount();
    }
  });

  it('還沒讀到啟用紀錄時什麼都不畫（讀一次紀錄）', () => {
    const c = fakeController({});
    const getActivation = vi.spyOn(c.sync, 'getActivation');
    const m = mountFake(<NewSyncActivationProgress sync={c.sync} status={{ ...c.status, activation: null }} />);
    expect(m.html()).toBe('');
    expect(getActivation).toHaveBeenCalledTimes(1);
    m.unmount();
  });

  it('第一次同步成功後自動做 ③ 檢查圖庫 → ④ 複製（有進度、取消、再試一次）→ ⑤ 存檔點 → 收起來只留 ⑥', async () => {
    const c = fakeController({ probe: ok, firstSync: ok });
    steps.runGalleryProbe.mockImplementation(async (ctx: { controller: DesktopSync }) => {
      await ctx.controller.recordActivation({ galleryProbe: { ...ok, detail: 'ok' } });
      return { status: 'ok', result: { ok: true, reportsSize: true, move: 'keepsExisting', copy: 'keepsExisting', problems: [] } };
    });
    // 第一次複製：等測試按「取消」
    let progress: ((p: LegacyCopyProgress) => void) | undefined;
    let signal: { aborted: boolean } | undefined;
    let finishFirst: (() => void) | undefined;
    steps.runLegacyGalleryCopy.mockImplementationOnce(
      (ctx: { controller: DesktopSync }, options: { onProgress: (p: LegacyCopyProgress) => void; signal: { aborted: boolean } }) => {
        progress = options.onProgress;
        signal = options.signal;
        return new Promise((resolve) => {
          finishFirst = () => {
            const record = { ...ok, ok: false, status: 'cancelled' as const, total: 3, copied: 1, already: 0, failed: 0 };
            void ctx.controller
              .recordActivation({ galleryCopy: record })
              .then(() => resolve({ status: 'ran', result: copyResult({ status: 'cancelled', copied: 1 }), overwroteServer: false, record }));
          };
        });
      },
    );
    steps.runLegacyGalleryCopy.mockImplementationOnce(async (ctx: { controller: DesktopSync }) => {
      const record = { ...ok, status: 'done' as const, total: 3, copied: 2, already: 1, failed: 0, sizeMismatch: [] };
      await ctx.controller.recordActivation({ galleryCopy: record });
      return { status: 'ran', result: copyResult({ copied: 2, already: 1 }), overwroteServer: false, record };
    });
    steps.createActivationSavepoint.mockImplementation(async (ctx: { controller: DesktopSync }) => {
      await ctx.controller.recordActivation({ savepoint: { ...ok, name: '啟用新同步' }, completedAt: ok.at });
      return { status: 'created', uploaded: true, result: {} };
    });

    const m = mountProgress(c);
    await settle();
    expect(steps.runGalleryProbe).toHaveBeenCalledTimes(1);
    expect(steps.runLegacyGalleryCopy).toHaveBeenCalledTimes(1);
    expect(stepState(m, 'galleryProbe')).toBe('done');
    expect(stepState(m, 'galleryCopy')).toBe('current');

    act(() => progress!({ phase: 'copying', done: 1, total: 3, current: 'cat.jpg' }));
    expect(textOf(stepItem(m.container, 'galleryCopy'))).toContain('正在複製第 2／3 張：cat.jpg');
    click(button(stepItem(m.container, 'galleryCopy'), '取消'));
    expect(signal!.aborted).toBe(true);
    act(() => finishFirst!());
    await settle();
    expect(textOf(stepItem(m.container, 'galleryCopy'))).toContain('已經取消');
    // 取消後不會自己再開始；按「再試一次」才接著做
    expect(steps.runLegacyGalleryCopy).toHaveBeenCalledTimes(1);
    expect(steps.createActivationSavepoint).not.toHaveBeenCalled();

    await press(button(stepItem(m.container, 'galleryCopy'), '再試一次'));
    expect(steps.runLegacyGalleryCopy).toHaveBeenCalledTimes(2);
    expect(steps.createActivationSavepoint).toHaveBeenCalledTimes(1);
    expect(nextActivationStep(c.status.activation)).toBe('completed');

    // 做完：收起來，只留 ⑥ 和「看每一步的紀錄」
    expect(m.html()).toContain('data-activation="done"');
    expect(m.html()).toContain(ACTIVATION_STEP_TEXT.completed.title);
    expect(m.html()).toContain('現在可以在手機安裝正式版');
    expect(m.html()).not.toContain('data-step=');
    click(button(m.container, '看每一步的紀錄'));
    for (const s of ['probe', 'firstSync', 'galleryProbe', 'galleryCopy', 'savepoint', 'completed']) expect(stepState(m, s)).toBe('done');
    m.unmount();
  });

  it('上次取消了（重開 App）：不自己開始，看紀錄說上次怎樣、有「再試一次」', async () => {
    const c = fakeController({ probe: ok, firstSync: ok, galleryProbe: ok, galleryCopy: { ...ok, ok: false, status: 'cancelled', total: 4, copied: 1, already: 0, failed: 0 } });
    const m = mountProgress(c);
    await settle();
    expect(steps.runLegacyGalleryCopy).not.toHaveBeenCalled();
    expect(textOf(stepItem(m.container, 'galleryCopy'))).toContain('取消了複製');
    expect(hasButton(stepItem(m.container, 'galleryCopy'), '再試一次')).toBe(true);
    m.unmount();
  });

  it('圖庫檢查說伺服器不給大小（noSize）：說明、可以選不複製舊圖庫，然後往下做存檔點', async () => {
    const c = fakeController({ probe: ok, firstSync: ok });
    steps.runGalleryProbe.mockImplementation(async (ctx: { controller: DesktopSync }) => {
      const result = { ok: true, reportsSize: false, move: 'keepsExisting', copy: 'keepsExisting', problems: [] };
      await ctx.controller.recordActivation({ galleryProbe: { ...ok, ok: false, detail: 'noSize', result: result as never } });
      return { status: 'noSize', result };
    });
    steps.skipLegacyGalleryCopy.mockImplementation(async (ctx: { controller: DesktopSync }) =>
      ctx.controller.recordActivation({ galleryCopy: { ...ok, status: 'skipped' } }),
    );
    steps.createActivationSavepoint.mockResolvedValue({ status: 'unavailable', reason: 'notReady' });
    const m = mountProgress(c);
    await settle();
    expect(stepState(m, 'galleryProbe')).toBe('failed');
    expect(textOf(stepItem(m.container, 'galleryProbe'))).toContain('不會告訴我們檔案有多大');
    expect(steps.runLegacyGalleryCopy).not.toHaveBeenCalled();
    await press(button(stepItem(m.container, 'galleryProbe'), '不複製舊圖庫，繼續下一步'));
    expect(steps.skipLegacyGalleryCopy).toHaveBeenCalledTimes(1);
    expect(nextActivationStep(c.status.activation)).toBe('savepoint');
    expect(steps.createActivationSavepoint).toHaveBeenCalledTimes(1);
    // 存檔點還不能建：有「再試一次」
    expect(stepState(m, 'savepoint')).toBe('failed');
    expect(hasButton(stepItem(m.container, 'savepoint'), '再試一次')).toBe(true);
    m.unmount();
  });

  it('新圖庫本來就有同名、大小不一樣的（F14）：說出是哪幾張、為什麼；可以選「分開保留」往下做，不會一直卡住', async () => {
    const c = fakeController({ probe: ok, firstSync: ok, galleryProbe: ok });
    steps.runLegacyGalleryCopy.mockImplementation(async (ctx: { controller: DesktopSync }) => {
      const record = { ...ok, ok: false, status: 'done' as const, total: 4, copied: 2, already: 2, failed: 0, sizeMismatch: [], existingDiffers: ['cat.jpg', 'dog.png'] };
      await ctx.controller.recordActivation({ galleryCopy: record });
      return { status: 'ran', result: copyResult({ total: 4, copied: 2, already: 2, existingDiffers: ['cat.jpg', 'dog.png'] }), overwroteServer: false, record };
    });
    steps.createActivationSavepoint.mockResolvedValue({ status: 'unavailable', reason: 'notReady' });
    const m = mountProgress(c);
    await settle();
    expect(steps.runLegacyGalleryCopy).toHaveBeenCalledTimes(1);
    const item = () => stepItem(m.container, 'galleryCopy');
    expect(stepState(m, 'galleryCopy')).toBe('current');
    expect(textOf(item())).toContain('有 2 張沒有複製：cat.jpg、dog.png');
    expect(textOf(item())).toContain('新同步的圖庫裡本來就有同名的圖片，但檔案大小和舊圖庫的不一樣');
    expect(textOf(item())).toContain(ACTIVATION_KEEP_SEPARATELY_HINT);
    expect(hasButton(item(), '再試一次')).toBe(true);
    expect(steps.createActivationSavepoint).not.toHaveBeenCalled();

    await press(button(item(), ACTIVATION_KEEP_SEPARATELY_BUTTON));
    expect(c.status.activation?.galleryCopy).toMatchObject({ ok: true, status: 'done', existingDiffers: ['cat.jpg', 'dog.png'], keptSeparately: ['cat.jpg', 'dog.png'] });
    expect(nextActivationStep(c.status.activation)).toBe('savepoint');
    expect(stepState(m, 'galleryCopy')).toBe('done');
    expect(textOf(item())).toContain('有 2 張你選了分開保留（cat.jpg、dog.png）');
    expect(steps.createActivationSavepoint).toHaveBeenCalledTimes(1);
    m.unmount();
  });

  it('F14 第 1 點：換了雲端、步驟從頭再做（reset）：清單上面說明原因；這次開 App 自動做過的步驟會再自動做一次，舊的結果不留', async () => {
    const A = { url: 'https://a.example.test/dav', username: 'u' };
    const B = { url: 'https://b.example.test/dav', username: 'u' };
    const c = fakeController({ target: A, probe: ok, firstSync: ok });
    steps.runGalleryProbe.mockImplementation(async (ctx: { controller: DesktopSync }) => {
      await ctx.controller.recordActivation({ galleryProbe: { ...ok, detail: 'ok' } });
      return { status: 'ok', result: { ok: true, reportsSize: true, move: 'keepsExisting', copy: 'keepsExisting', problems: [] } };
    });
    steps.runLegacyGalleryCopy.mockImplementation(async (ctx: { controller: DesktopSync }) => {
      const record = { ...ok, status: 'nothingToCopy' as const, total: 0 };
      await ctx.controller.recordActivation({ galleryCopy: record });
      return { status: 'ran', result: copyResult({ status: 'nothingToCopy', total: 0, copied: 0 }), overwroteServer: false, record };
    });
    steps.createActivationSavepoint.mockImplementation(async (ctx: { controller: DesktopSync }) => {
      await ctx.controller.recordActivation({ savepoint: { ...ok, name: '啟用新同步' }, completedAt: ok.at });
      return { status: 'created', uploaded: true, result: {} };
    });
    const m = mountProgress(c);
    await settle();
    expect(nextActivationStep(c.status.activation)).toBe('completed');
    expect(steps.runGalleryProbe).toHaveBeenCalledTimes(1);
    expect(m.html()).not.toContain('從頭再做一次');

    // 檢查雲端通過時發現換成 B：之前的步驟都不算數
    await act(async () => {
      await c.sync.recordActivation({ target: B, probe: ok });
    });
    expect(c.status.activation).toEqual({ target: B, probe: ok, reset: { at: 4242, detail: 'targetChanged', from: A } });
    expect(textOf(m.container)).toContain(activationResetText(c.status.activation!.reset!));
    expect(textOf(m.container)).toContain('之前是 https://a.example.test/dav');
    await act(async () => {
      await c.sync.recordActivation({ firstSync: ok });
    });
    await settle();
    // ③④⑤ 對 B 再自動做一次
    expect(steps.runGalleryProbe).toHaveBeenCalledTimes(2);
    expect(steps.runLegacyGalleryCopy).toHaveBeenCalledTimes(2);
    expect(steps.createActivationSavepoint).toHaveBeenCalledTimes(2);
    expect(nextActivationStep(c.status.activation)).toBe('completed');
    m.unmount();
  });

  it('重開 App 時紀錄只差「分開保留」：看紀錄說是哪幾張，也有「分開保留」的按鈕', async () => {
    const c = fakeController({
      probe: ok,
      firstSync: ok,
      galleryProbe: ok,
      galleryCopy: { ...ok, ok: false, status: 'done', total: 2, copied: 1, already: 1, failed: 0, sizeMismatch: [], existingDiffers: ['fox.gif'] },
    });
    const m = mountProgress(c);
    await settle();
    // 有紀錄：不自己再跑一次
    expect(steps.runLegacyGalleryCopy).not.toHaveBeenCalled();
    const item = stepItem(m.container, 'galleryCopy');
    expect(textOf(item)).toContain('有 1 張沒有複製：fox.gif');
    expect(hasButton(item, ACTIVATION_KEEP_SEPARATELY_BUTTON)).toBe(true);
    expect(hasButton(item, '再試一次')).toBe(true);
    m.unmount();
  });
});

describe('啟用步驟同時只跑一個：離開設定頁再回來會接上正在跑的那一步（F12 第 3 點）', () => {
  it('複製舊圖庫跑到一半卸載 → 再掛上：不會再開一個複製，看得到進度，「取消」照樣有用，結果留著', async () => {
    const c = fakeController({ probe: ok, firstSync: ok, galleryProbe: ok });
    let progress: ((p: LegacyCopyProgress) => void) | undefined;
    let signal: { aborted: boolean } | undefined;
    let finish: (() => void) | undefined;
    steps.runLegacyGalleryCopy.mockImplementation(
      (ctx: { controller: DesktopSync }, options: { onProgress: (p: LegacyCopyProgress) => void; signal: { aborted: boolean } }) => {
        progress = options.onProgress;
        signal = options.signal;
        return new Promise((resolve) => {
          finish = () => {
            const record = { ...ok, ok: false, status: 'cancelled' as const, total: 3, copied: 2, already: 0, failed: 0 };
            void ctx.controller
              .recordActivation({ galleryCopy: record })
              .then(() => resolve({ status: 'ran', result: copyResult({ status: 'cancelled', copied: 2 }), overwroteServer: false, record }));
          };
        });
      },
    );
    steps.createActivationSavepoint.mockResolvedValue({ status: 'unavailable', reason: 'notReady' });

    const first = mountProgress(c);
    await settle();
    expect(steps.runLegacyGalleryCopy).toHaveBeenCalledTimes(1);
    act(() => progress!({ phase: 'copying', done: 0, total: 3, current: 'cat.jpg' }));
    expect(textOf(stepItem(first.container, 'galleryCopy'))).toContain('正在複製第 1／3 張：cat.jpg');
    // 離開設定頁：複製不會停
    first.unmount();
    expect(signal!.aborted).toBe(false);
    // 不在設定頁時進度照樣往前
    progress!({ phase: 'copying', done: 1, total: 3, current: 'dog.png' });

    // 回到設定頁：接上同一個複製
    const second = mountProgress(c);
    await settle();
    expect(steps.runLegacyGalleryCopy).toHaveBeenCalledTimes(1);
    expect(stepState(second, 'galleryCopy')).toBe('current');
    expect(textOf(stepItem(second.container, 'galleryCopy'))).toContain('正在複製第 2／3 張：dog.png');
    act(() => progress!({ phase: 'copying', done: 2, total: 3, current: 'fox.gif' }));
    expect(textOf(stepItem(second.container, 'galleryCopy'))).toContain('正在複製第 3／3 張：fox.gif');
    // 正在跑時沒有「再試一次」（不會再開一個）
    expect(hasButton(stepItem(second.container, 'galleryCopy'), '再試一次')).toBe(false);

    // 新畫面的「取消」停得了原本那個複製
    click(button(stepItem(second.container, 'galleryCopy'), '取消'));
    expect(signal!.aborted).toBe(true);
    act(() => finish!());
    await settle();
    expect(textOf(stepItem(second.container, 'galleryCopy'))).toContain('已經取消');
    expect(steps.runLegacyGalleryCopy).toHaveBeenCalledTimes(1);

    // 再卸載、再掛上：結果還在，取消後也不會自己又開始
    second.unmount();
    const third = mountProgress(c);
    await settle();
    expect(steps.runLegacyGalleryCopy).toHaveBeenCalledTimes(1);
    expect(textOf(stepItem(third.container, 'galleryCopy'))).toContain('已經取消');
    expect(hasButton(stepItem(third.container, 'galleryCopy'), '再試一次')).toBe(true);
    third.unmount();
  });

  it('同時掛著兩個（例如畫面重建）：還是只跑一個複製', async () => {
    const c = fakeController({ probe: ok, firstSync: ok, galleryProbe: ok });
    steps.runLegacyGalleryCopy.mockImplementation(() => new Promise(() => {}));
    const a = mountProgress(c);
    const b = mountProgress(c);
    await settle();
    expect(steps.runLegacyGalleryCopy).toHaveBeenCalledTimes(1);
    expect(stepState(a, 'galleryCopy')).toBe('current');
    expect(stepState(b, 'galleryCopy')).toBe('current');
    a.unmount();
    b.unmount();
  });

  it('檢查圖庫、建立存檔點也一樣：跑到一半卸載再掛上，不會再做一次', async () => {
    const c = fakeController({ probe: ok, firstSync: ok });
    let finishProbe: (() => void) | undefined;
    steps.runGalleryProbe.mockImplementation(
      (ctx: { controller: DesktopSync }) =>
        new Promise((resolve) => {
          finishProbe = () => {
            void ctx.controller
              .recordActivation({ galleryProbe: { ...ok, detail: 'ok' }, galleryCopy: { ...ok, status: 'nothingToCopy', total: 0 } })
              .then(() => resolve({ status: 'ok', result: { ok: true, reportsSize: true, move: 'keepsExisting', copy: 'keepsExisting', problems: [] } }));
          };
        }),
    );
    let finishSavepoint: (() => void) | undefined;
    steps.createActivationSavepoint.mockImplementation(
      (ctx: { controller: DesktopSync }) =>
        new Promise((resolve) => {
          finishSavepoint = () => {
            void ctx.controller
              .recordActivation({ savepoint: { ...ok, name: '啟用新同步' }, completedAt: ok.at })
              .then(() => resolve({ status: 'created', uploaded: true, result: {} }));
          };
        }),
    );

    const first = mountProgress(c);
    await settle();
    expect(steps.runGalleryProbe).toHaveBeenCalledTimes(1);
    first.unmount();
    const second = mountProgress(c);
    await settle();
    expect(steps.runGalleryProbe).toHaveBeenCalledTimes(1);
    expect(textOf(stepItem(second.container, 'galleryProbe'))).toContain('正在檢查圖庫');
    second.unmount();

    // 不在設定頁時檢查做完：下一步（存檔點）要等回到設定頁才自動開始
    finishProbe!();
    await settle();
    expect(steps.createActivationSavepoint).not.toHaveBeenCalled();
    const third = mountProgress(c);
    await settle();
    expect(steps.createActivationSavepoint).toHaveBeenCalledTimes(1);
    third.unmount();
    const fourth = mountProgress(c);
    await settle();
    expect(steps.createActivationSavepoint).toHaveBeenCalledTimes(1);
    expect(textOf(stepItem(fourth.container, 'savepoint'))).toContain('正在建立存檔點');
    act(() => finishSavepoint!());
    await settle();
    expect(nextActivationStep(c.status.activation)).toBe('completed');
    expect(fourth.html()).toContain('data-activation="done"');
    fourth.unmount();
  });
});

describe('nextActivationStep：選了不複製舊圖庫（skipped）時，圖庫檢查沒通過也往下走', () => {
  it('noSize + skipped → savepoint；沒有 skipped 時停在 galleryProbe', () => {
    const base: ActivationRecord = { probe: ok, firstSync: ok, galleryProbe: { ...ok, ok: false, detail: 'noSize' } };
    expect(nextActivationStep(base)).toBe('galleryProbe');
    expect(nextActivationStep({ ...base, galleryCopy: { ...ok, status: 'skipped' } })).toBe('savepoint');
  });
});

// ── 關閉新同步 ─────────────────────────────────────────────────────────────

describe('「關閉新同步…」', () => {
  it('確認預設是不關（按取消什麼都不做）；按確定：先存好，再寫開關 enabled:false', async () => {
    const c = fakeController({ probe: ok, firstSync: ok, galleryProbe: ok, galleryCopy: { ...ok, status: 'nothingToCopy' }, savepoint: ok, completedAt: ok.at });
    const calls: string[] = [];
    const asked: string[] = [];
    let answer = false;
    const controls = {
      settingApi: {
        newSyncSettingSet: async (req: { enabled: boolean }) => {
          calls.push(`set:${req.enabled}`);
          return { ok: true as const, relaunching: true };
        },
      },
      flushPendingSave: async () => {
        calls.push('flush');
        return true;
      },
      confirmAction: (msg: string) => {
        asked.push(msg);
        return answer;
      },
      cleanupSlot: <LegacyCleanupCard api={undefined} />,
    };
    const m = mountFake(<NewSyncPanel sync={c.sync} status={c.status} variant="desktopUser" desktopUser={controls} />);
    expect(m.html()).toContain('雲端同步');
    // 「進階」裡有「清掉舊版雲端檔案…」（WP8）
    expect(m.html()).toContain('data-slot="legacy-cleanup"');
    expect(m.html()).toContain('清掉舊版雲端檔案…');
    expect(m.html()).not.toContain('新同步（測試中）');
    expect(m.html()).not.toContain('只在測試用的沙盒裡出現');
    // 外觀和設定頁其他卡片一樣（F10 ③）：沒有「測試中」的紫色虛線框、圖示不是紫色
    expect(m.html()).toContain('border border-white/60 shadow-xl');
    expect(m.html()).not.toContain('border-dashed');
    expect(m.html()).not.toContain('violet');
    await press(button(m.container, '關閉新同步…'));
    expect(asked).toEqual([CONFIRM_CLOSE_NEW_SYNC]);
    expect(calls).toEqual([]);

    answer = true;
    await press(button(m.container, '關閉新同步…'));
    expect(calls).toEqual(['flush', 'set:false']);
    expect(m.html()).toContain('新同步已經關閉，App 正在重新開啟');
    m.unmount();
  });

  it('存檔沒存好：不改開關', async () => {
    const c = fakeController({});
    const calls: string[] = [];
    const m = mountFake(
      <NewSyncPanel
        sync={c.sync}
        status={c.status}
        variant="desktopUser"
        desktopUser={{
          settingApi: { newSyncSettingSet: async () => (calls.push('set'), { ok: true, relaunching: true }) },
          flushPendingSave: async () => false,
          confirmAction: () => true,
        }}
      />,
    );
    await press(button(m.container, '關閉新同步…'));
    expect(calls).toEqual([]);
    expect(m.html()).toContain('目前的修改沒有存好');
    m.unmount();
  });

  it('沒給 confirmAction 時：「關閉新同步…」和啟用時「改用雲端上的資料」的確認，都走預設按「取消」的那種（window.confirmDestructive）', async () => {
    const win = window as unknown as { confirm?: unknown; confirmDestructive?: unknown };
    const destructive = vi.fn(() => false);
    const plain = vi.fn(() => true);
    win.confirmDestructive = destructive;
    win.confirm = plain;
    try {
      const c = fakeController({});
      const calls: string[] = [];
      const panel = mountFake(
        <NewSyncPanel
          sync={c.sync}
          status={c.status}
          variant="desktopUser"
          desktopUser={{ settingApi: { newSyncSettingSet: async () => (calls.push('set'), { ok: true, relaunching: true }) }, flushPendingSave: async () => true }}
        />,
      );
      await press(button(panel.container, '關閉新同步…'));
      expect(destructive.mock.calls.map((a) => (a as unknown[])[0])).toEqual([CONFIRM_CLOSE_NEW_SYNC]);
      expect(calls).toEqual([]);
      panel.unmount();

      destructive.mockClear();
      const f = fakeEnable();
      f.preflight = { ok: true, lifeSyncExists: true, hasDeviceFiles: true, localHasSync: false, deviceFile: DEVICE_FILE };
      const card = mountFake(
        <NewSyncActivationCard
          data={filledData()}
          masterEditing={false}
          busy={false}
          api={f.api}
          flushPendingSave={f.flush}
          onCloudUpload={async () => true}
          decrypt={async () => '{}'}
          decodeDeviceFile={async () => ({})}
        />,
      );
      await passUntil(card, '④');
      f.calls.length = 0;
      await press(button(stepItem(card.container, '⑥'), '啟用新同步'));
      expect(destructive.mock.calls.map((a) => (a as unknown[])[0])).toEqual([CONFIRM_ENABLE_USE_CLOUD]);
      expect(f.calls).toEqual([]);
      expect(plain).not.toHaveBeenCalled();
      card.unmount();
    } finally {
      delete win.confirmDestructive;
      delete win.confirm;
    }
  });

  it('確認文字照 §2：回到手動上傳、手機繼續同步但電腦看不到、舊備份是最後一次上傳、要整個復原用 before-enable-new-sync', () => {
    expect(CONFIRM_CLOSE_NEW_SYNC).toContain('上傳到雲端');
    expect(CONFIRM_CLOSE_NEW_SYNC).toContain('手機會繼續同步，但這台電腦看不到手機之後的修改');
    expect(CONFIRM_CLOSE_NEW_SYNC).toContain('最後一次按「上傳到雲端」');
    expect(CONFIRM_CLOSE_NEW_SYNC).toContain('before-enable-new-sync');
  });
});

// ── 設定頁：「雲端設定」 ─────────────────────────────────────────────────────

const renderSettings = (extra: Partial<AppDataContextValue>) => {
  const value = {
    data: createDefaultData(),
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
  return renderToStaticMarkup(
    <AppDataContext.Provider value={value}>
      <SettingsView />
    </AppDataContext.Provider>,
  );
};

const userSync = { configSource: 'user' } as unknown as DesktopSync;

describe('設定頁：新同步開著（用自己的雲端設定）', () => {
  it('「雲端加密備份」變成「雲端設定」：欄位和測試連線；沒有上傳到雲端、上傳圖庫／下載圖庫、從雲端還原；沒有「雲端同步（新）」卡片', () => {
    const html = renderSettings({ data: filledData(), newSync: userSync, newSyncStatus: baseStatus({ activation: null }) });
    expect(html).toContain('雲端設定</h2>');
    expect(html).not.toContain('雲端加密備份</h2>');
    expect(html).toContain('測試連線');
    expect(html).toContain('WebDAV 伺服器網址');
    expect(html).not.toContain('上傳到雲端</button>');
    expect(html).not.toContain('上傳圖庫');
    expect(html).not.toContain('下載圖庫');
    expect(html).not.toContain('從雲端還原');
    expect(html).not.toContain('雲端同步（新）');
    expect(html).not.toContain('新同步（測試中）');
    expect(html).toContain('關閉新同步…');
  });

  it('主密碼唯讀、有說明（先關閉新同步）；這台沒有存好的主密碼（空的、解不開）時可以填', () => {
    const locked = renderSettings({ data: filledData(), newSync: userSync, newSyncStatus: baseStatus({ activation: null }) });
    expect(locked).toMatch(/name="masterPassword"[^>]*readOnly=""|readOnly=""[^>]*name="masterPassword"/);
    expect(locked).toContain(MASTER_LOCKED_NOTE);
    expect(locked).not.toContain('再輸入一次主密碼');

    const empty = renderSettings({ data: filledData({ masterPassword: '' }), newSync: userSync, newSyncStatus: baseStatus({ activation: null }) });
    expect(empty).not.toContain(MASTER_LOCKED_NOTE);
    expect(empty).toContain('再輸入一次主密碼');
    expect(empty).not.toMatch(/name="masterPassword"[^>]*readOnly/);
  });

  it('新同步關著：主密碼可以改，有「雲端同步（新）」卡片', () => {
    const html = renderSettings({ data: filledData() });
    expect(html).toContain('雲端同步（新）');
    expect(html).toContain('啟用新同步…');
    expect(html).not.toContain(MASTER_LOCKED_NOTE);
    expect(html).toContain('再輸入一次主密碼');
  });
});

// ── 網址或帳號改了要重新檢查雲端 ───────────────────────────────────────────────

describe('cloudTargetChanged：網址或使用者名稱改了才重新檢查雲端（F6）', () => {
  it('網址、使用者名稱 → true；只改應用程式密碼、主密碼 → false', () => {
    const a = filledData().cloudConfig;
    expect(cloudTargetChanged(a, { ...a, url: 'https://other.example.test/dav' })).toBe(true);
    expect(cloudTargetChanged(a, { ...a, username: 'other@example.test' })).toBe(true);
    expect(cloudTargetChanged(a, { ...a, password: 'new-app-pass' })).toBe(false);
    expect(cloudTargetChanged(a, { ...a, masterPassword: 'x' })).toBe(false);
  });
});
