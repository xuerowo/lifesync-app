// 第 6 階段 WP7：電腦版設定頁「雲端」卡片最上面的「自動同步」開關（第 6 階段計畫 §2、S4、S5、F6、F7）。
// - 開關關著：打開它（AutoSyncSwitch）時，檢查（連線、主密碼、雲端）自動一項一項做；主密碼不對、轉址擋下；
//   雲端上已經有自動同步的資料時再問一次（預設取消）；啟用照「快照 → 存好 → 寫開關」的順序，快照或存檔失敗就停；設定改過要重做
// - 開關開著：啟用的步驟（NewSyncActivationProgress）自己做，畫面上只在進行中、出錯、要用戶決定時才有東西
//   （複製舊圖庫的取消和再試一次、略過複製、分開保留）；做完什麼都不顯示；
//   關閉它的確認（預設取消）、存檔和寫開關；「雲端設定」預設收起來、主密碼唯讀的規則
// - 網址或帳號改了要重新檢查雲端（cloudTargetChanged；控制器那邊的測試在 tests/newSyncActivation.test.ts）
// 主程序、控制器都是假的；內容都是編的測試資料。
import { act, useSyncExternalStore } from 'react';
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

import AutoSyncSwitch from '../src/components/Settings/AutoSyncSwitch.tsx';
import type { EnableApi } from '../src/components/Settings/AutoSyncSwitch.tsx';
import NewSyncActivationProgress from '../src/components/Settings/NewSyncActivationProgress.tsx';
import NewSyncPanel from '../src/components/Settings/NewSyncPanel.tsx';
import {
  ACTIVATION_GALLERY_COPY_STARTING,
  ACTIVATION_KEEP_SEPARATELY_BUTTON,
  ACTIVATION_KEEP_SEPARATELY_HINT,
  ACTIVATION_PROBE_BLOCKED,
  ACTIVATION_SKIP_COPY_BUTTON,
  ACTIVATION_SKIP_COPY_HINT,
  ACTIVATION_WORKING_STUCK_TEXT,
  ACTIVATION_WORKING_TEXT,
  CLOUD_HAS_DATA_TEXT,
  CLOUD_OTHER_DATA_SET_TEXT,
  CONFIRM_CLOSE_NEW_SYNC,
  CONFIRM_ENABLE_OTHER_DATA_SET,
  CONFIRM_ENABLE_PLAIN,
  CONFIRM_ENABLE_USE_CLOUD,
  AUTO_SYNC_HINT_OFF,
  AUTO_SYNC_HINT_ON,
  AUTO_SYNC_SWITCH_LABEL,
  CLOSE_FLUSH_FAILED_TEXT,
  CLOSE_RELAUNCHING_TEXT,
  CLOSE_RUNNING_TEXT,
  closeSetFailedText,
  ENABLE_CONFIG_CHANGED_TEXT,
  ENABLE_CONNECTION_RUNNING,
  ENABLE_FLUSH_FAILED_TEXT,
  ENABLE_MASTER_RUNNING,
  ENABLE_MASTER_WRONG,
  ENABLE_NOT_AVAILABLE_TEXT,
  ENABLE_PREFLIGHT_RUNNING,
  ENABLE_RELAUNCHING_TEXT,
  ENABLE_RUNNING_FLUSH,
  ENABLE_RUNNING_SET,
  ENABLE_RUNNING_SNAPSHOT,
  ENABLE_SNAPSHOT_UNAVAILABLE_TEXT,
  preflightKind,
} from '../src/domain/newSyncEnableText.ts';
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
import type { RestorePoint } from '../src/sync/savepoints.ts';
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
/** 「自動同步」開關（role=switch 的那顆） */
const switchOf = (root: FakeElement) => {
  const found = findElement(root, (el) => reactProps(el).role === 'switch');
  if (!found) throw new Error('找不到「自動同步」開關');
  return found;
};
const hasButton = (root: FakeElement, label: string) => Boolean(findElement(root, (el) => el.localName === 'button' && el.textContent.trim() === label));
const isDisabled = (el: FakeElement) => Boolean(reactProps(el).disabled);
// ── 「自動同步」開關：關著時打開它 ─────────────────────────────────────────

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
  /** 下一次測試連線的結果 */
  connection: { success: true } | { success: false; error: string };
  /** 下一次 preflight 的結果 */
  preflight: NewSyncPreflightResult;
  download: { success: true; data: Uint8Array } | { success: false; error: string };
  snapshotOk: boolean;
  flushOk: boolean;
  setResult: NewSyncSettingSetResult;
  /** 測試連線要等這個（讓測試在「正在檢查雲端連線」時看畫面） */
  gate: Promise<void> | null;
  flush: () => Promise<boolean>;
}

function fakeEnable(): FakeEnable {
  const f: FakeEnable = {
    calls: [],
    connection: { success: true },
    preflight: { ok: true, lifeSyncExists: false, hasDeviceFiles: false, localHasSync: false },
    download: { success: true, data: new Uint8Array([1, 2, 3]) },
    snapshotOk: true,
    flushOk: true,
    setResult: { ok: true, relaunching: true },
    gate: null,
    api: {},
    flush: async () => {
      f.calls.push('flush');
      return f.flushOk;
    },
  };
  f.api = {
    cloudTestConnection: async () => {
      f.calls.push('test');
      if (f.gate) await f.gate;
      return f.connection;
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
    enabled = false,
    data = filledData(),
    decrypt = async () => '{}',
    decodeDeviceFile = async () => ({}),
    confirmAction = (message: string) => (f.calls.push('confirm'), message.length > 0),
    masterEditing = false,
    busy = false,
  }: {
    enabled?: boolean;
    data?: LifeSyncData;
    decrypt?: (d: Uint8Array, p: string) => Promise<string>;
    decodeDeviceFile?: (d: Uint8Array, p: string) => Promise<unknown>;
    confirmAction?: (m: string) => boolean;
    masterEditing?: boolean;
    busy?: boolean;
  } = {},
): Mounted & { data: LifeSyncData; rerender: (d: LifeSyncData) => void } {
  const element = (d: LifeSyncData) => (
    <AutoSyncSwitch
      enabled={enabled}
      data={d}
      masterEditing={masterEditing}
      busy={busy}
      api={f.api}
      flushPendingSave={f.flush}
      decrypt={decrypt}
      decodeDeviceFile={decodeDeviceFile}
      confirmAction={confirmAction}
    />
  );
  const m = mountFake(element(data));
  return { ...m, data, rerender: (d) => m.render(element(d)) };
}

/** 按那顆「自動同步」開關，等檢查和啟用（或關閉）都做完 */
const enable = (m: Mounted) => press(switchOf(m.container));

/** 檢查（連線、主密碼、雲端）和啟用依序做的呼叫紀錄 */
const CHECKS = ['test', 'download:lifesync_backup_e2ee.dat', 'preflight'];
const ENABLE_CALLS = ['snapshot:before-enable-new-sync', 'flush', 'set:true'];

describe('「自動同步」開關：關著時打開它（檢查自動做）', () => {
  it('平時只有名稱、一句說明和一顆開關（aria-checked 是 false）；沒有步驟清單、沒有別的按鈕、沒有「啟用自動同步」', () => {
    const f = fakeEnable();
    const m = mountCard(f);
    expect(textOf(m.container)).toContain(AUTO_SYNC_SWITCH_LABEL);
    expect(textOf(m.container)).toContain(AUTO_SYNC_HINT_OFF);
    expect(AUTO_SYNC_HINT_OFF).toBe('打開後，資料和圖庫會自動和你的其他裝置同步。');
    expect(AUTO_SYNC_HINT_ON).toBe('資料和圖庫會自動和你的其他裝置同步。');
    const sw = switchOf(m.container);
    expect(reactProps(sw).role).toBe('switch');
    expect(reactProps(sw)['aria-checked']).toBe(false);
    expect(findElement(m.container, (el) => el.localName === 'li')).toBeNull();
    expect(m.html()).not.toContain('data-step');
    expect(m.html()).not.toContain('啟用自動同步');
    const buttons: string[] = [];
    findElement(m.container, (el) => (el.localName === 'button' && buttons.push(el.textContent.trim()), false));
    expect(buttons).toEqual(['']);
    expect(f.calls).toEqual([]);
    m.unmount();
  });

  it('開著時：aria-checked 是 true，說明換成開著的那一句', () => {
    const f = fakeEnable();
    const m = mountCard(f, { enabled: true });
    expect(reactProps(switchOf(m.container))['aria-checked']).toBe(true);
    expect(textOf(m.container)).toContain(AUTO_SYNC_HINT_ON);
    expect(textOf(m.container)).not.toContain(AUTO_SYNC_HINT_OFF);
    m.unmount();
  });

  it('按下去：連線 → 主密碼 → 雲端 → 確認 → 快照 → 存好 → 寫開關，一次做完；成功時說 App 正在重新開啟', async () => {
    const f = fakeEnable();
    const asked: string[] = [];
    const m = mountCard(f, { confirmAction: (msg) => (asked.push(msg), f.calls.push('confirm'), true) });
    await enable(m);
    expect(f.calls).toEqual([...CHECKS, 'confirm', ...ENABLE_CALLS]);
    // 雲端上還沒有資料：問一次簡單的確認（預設按取消）
    expect(asked).toEqual([CONFIRM_ENABLE_PLAIN]);
    expect(CONFIRM_ENABLE_PLAIN).toBe('確定要啟用自動同步嗎？App 會先備份目前的資料，再重新開一次。');
    expect(textOf(m.container)).toContain(ENABLE_RELAUNCHING_TEXT);
    m.unmount();
  });

  it('進行中：只顯示一行現在在做什麼，開關停用，重複按也只做一次', async () => {
    const f = fakeEnable();
    let open!: () => void;
    f.gate = new Promise<void>((resolve) => (open = resolve));
    const m = mountCard(f);
    await act(async () => {
      (reactProps(switchOf(m.container)).onClick as () => void)();
    });
    expect(textOf(m.container)).toContain('正在檢查雲端連線……');
    expect(isDisabled(switchOf(m.container))).toBe(true);
    await act(async () => {
      (reactProps(switchOf(m.container)).onClick as () => void)();
    });
    expect(f.calls).toEqual(['test']);
    open();
    await settle();
    expect(f.calls.filter((c) => c === 'test')).toHaveLength(1);
    expect(isDisabled(switchOf(m.container))).toBe(false);
    m.unmount();
  });

  it('進行中每一行字：正在檢查雲端連線、檢查主密碼、檢查雲端上的資料、備份目前的資料', () => {
    expect(ENABLE_CONNECTION_RUNNING).toBe('正在檢查雲端連線……');
    expect(ENABLE_MASTER_RUNNING).toBe('正在檢查主密碼……');
    expect(ENABLE_PREFLIGHT_RUNNING).toBe('正在檢查雲端上的資料……');
    expect(ENABLE_RUNNING_SNAPSHOT).toBe('正在備份目前的資料……');
    expect(ENABLE_RUNNING_FLUSH).toBe('正在存檔……');
    expect(ENABLE_RUNNING_SET).toBe('正在打開自動同步……');
  });

  it('其他雲端或備份動作正在做（busy）：開關停用', () => {
    const f = fakeEnable();
    const m = mountCard(f, { busy: true });
    expect(isDisabled(switchOf(m.container))).toBe(true);
    m.unmount();
  });

  it('雲端設定沒填完、主密碼還在修改：顯示提示，不往下做（沒有任何雲端動作）', async () => {
    const f = fakeEnable();
    const m = mountCard(f, { data: filledData({ password: '', masterPassword: '' }) });
    await enable(m);
    expect(textOf(m.container)).toContain('還沒填：「應用程式密碼」、「資料加密主密碼」');
    expect(textOf(m.container)).toContain('填好之後再打開「自動同步」');
    expect(f.calls).toEqual([]);
    m.unmount();

    const editing = mountCard(f, { masterEditing: true });
    await enable(editing);
    expect(textOf(editing.container)).toContain('主密碼還在修改中');
    expect(f.calls).toEqual([]);
    editing.unmount();
  });

  it('瀏覽器模式（沒有主程序功能）：按了說只有電腦版才能打開、關閉自動同步', async () => {
    const m = mountFake(
      <AutoSyncSwitch enabled={false} data={filledData()} masterEditing={false} busy={false} api={undefined} flushPendingSave={async () => true} />,
    );
    await enable(m);
    expect(textOf(m.container)).toContain(ENABLE_NOT_AVAILABLE_TEXT);
    m.unmount();
  });

  it('連線失敗：停下，顯示原因；不檢查主密碼、不拍快照、不寫開關；改好之後再按會從頭做', async () => {
    const f = fakeEnable();
    f.connection = { success: false, error: '連不上伺服器，請檢查網址和網路。' };
    const m = mountCard(f);
    await enable(m);
    expect(f.calls).toEqual(['test']);
    expect(textOf(m.container)).toContain('連線失敗：連不上伺服器');
    f.connection = { success: true };
    f.calls.length = 0;
    await enable(m);
    expect(f.calls).toEqual([...CHECKS, 'confirm', ...ENABLE_CALLS]);
    expect(textOf(m.container)).not.toContain('連線失敗');
    m.unmount();
  });

  it('主密碼解不開雲端備份：擋下，不檢查雲端、不問確認、不拍快照', async () => {
    const f = fakeEnable();
    const m = mountCard(f, {
      decrypt: async () => {
        throw Object.assign(new Error('bad'), { code: 'DECRYPT_FAILED' });
      },
    });
    await enable(m);
    expect(f.calls).toEqual(['test', 'download:lifesync_backup_e2ee.dat']);
    expect(textOf(m.container)).toContain(ENABLE_MASTER_WRONG);
    expect(ENABLE_MASTER_WRONG).toContain('主密碼和雲端備份用的不一樣');
    expect(ENABLE_MASTER_WRONG).toContain('再打開一次「自動同步」');
    m.unmount();
  });

  it('雲端上還沒有雲端備份：直接當作通過，往下做；下載失敗（其他原因）擋下', async () => {
    const f = fakeEnable();
    f.download = { success: false, error: `${CLOUD_DOWNLOAD_NOT_FOUND_REASON}\n（技術細節：404 Not Found）` };
    const m = mountCard(f);
    await enable(m);
    expect(f.calls).toEqual([...CHECKS, 'confirm', ...ENABLE_CALLS]);
    m.unmount();

    const g = fakeEnable();
    g.download = { success: false, error: '連不上伺服器，請檢查網址和網路。' };
    const n = mountCard(g);
    await enable(n);
    expect(g.calls).toEqual(['test', 'download:lifesync_backup_e2ee.dat']);
    expect(textOf(n.container)).toContain('沒辦法下載雲端備份');
    expect(textOf(n.container)).toContain('再打開一次「自動同步」');
    n.unmount();
  });

  it('伺服器要求轉址（REDIRECT）：擋下，請用戶檢查網址或回報；不問確認、不啟用', async () => {
    const f = fakeEnable();
    f.preflight = { ok: false, code: 'REDIRECT', error: 'server redirected to https://elsewhere.example.test/' };
    const m = mountCard(f);
    await enable(m);
    expect(f.calls).toEqual(CHECKS);
    const text = textOf(m.container);
    expect(text).toContain('伺服器要求轉到別的網址');
    expect(text).toContain('LifeSync 不會跟著轉');
    expect(text).toContain('REDIRECT');
    m.unmount();
  });

  it('檢查雲端出錯（不讓登入、連不上、主程序丟出錯誤）：擋下，說原因，不啟用', async () => {
    const f = fakeEnable();
    f.preflight = { ok: false, code: 'AUTH_FAILED', error: '401' };
    const m = mountCard(f);
    await enable(m);
    expect(f.calls).toEqual(CHECKS);
    expect(textOf(m.container)).toContain('雲端不讓這個帳號登入');
    expect(textOf(m.container)).toContain('改好之後再打開一次「自動同步」');
    m.unmount();

    const g = fakeEnable();
    g.api.newSyncPreflight = async () => {
      throw new Error('boom');
    };
    const n = mountCard(g);
    await enable(n);
    expect(textOf(n.container)).toContain('沒辦法檢查雲端');
    expect(textOf(n.container)).toContain('UNKNOWN：boom');
    expect(g.calls.some((c) => c.startsWith('snapshot') || c.startsWith('set'))).toBe(false);
    n.unmount();
  });

  it('這台之前開過自動同步、雲端上是同一組資料（資料組代號一樣）：接著用，問簡單的確認', async () => {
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
    await enable(m);
    expect(asked).toEqual([CONFIRM_ENABLE_PLAIN]);
    expect(f.calls).toEqual([...CHECKS, ...ENABLE_CALLS]);
    m.unmount();
  });

  it('這台之前開過自動同步，但雲端上是另一組資料（或認不出是哪一組）：再問一次（另一組資料的說明）；按取消什麼都不做', async () => {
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
      await enable(m);
      expect(asked, JSON.stringify(ids)).toEqual([CONFIRM_ENABLE_OTHER_DATA_SET]);
      expect(CONFIRM_ENABLE_OTHER_DATA_SET).toContain(CLOUD_OTHER_DATA_SET_TEXT);
      // 按了取消：停在確認，沒有拍快照、沒有寫開關，畫面上也沒有錯誤
      expect(f.calls).toEqual(CHECKS);
      expect(findElement(m.container, (el) => el.getAttribute('role') === 'status')).toBeNull();
      answer = true;
      f.calls.length = 0;
      await enable(m);
      expect(f.calls).toEqual([...CHECKS, ...ENABLE_CALLS]);
      m.unmount();
    }
    // 雲端上沒有同步檔（只有這台之前留下的 _sync）：接著用
    expect(preflightKind({ ok: true, lifeSyncExists: true, hasDeviceFiles: false, localHasSync: true, localDataSetId: 'aaaaaaaaaaaaaaaa', cloudDataSetId: null })).toBe('resume');
  });

  it('雲端上已經有自動同步的資料：用填的主密碼解開下載來的同步檔；解不開（關著時改了主密碼）擋下，不問確認、不啟用', async () => {
    for (const localHasSync of [true, false]) {
      const f = fakeEnable();
      f.preflight = { ok: true, lifeSyncExists: true, hasDeviceFiles: true, localHasSync, deviceFile: DEVICE_FILE };
      const tried: Array<[number, string]> = [];
      const asked: string[] = [];
      const m = mountCard(f, {
        confirmAction: (msg) => (asked.push(msg), true),
        decodeDeviceFile: async (data, password) => {
          tried.push([data.byteLength, password]);
          throw new LsyncError('LSYNC_WRONG_PASSWORD', '主密碼不正確');
        },
      });
      await enable(m);
      expect(tried).toEqual([[DEVICE_FILE.data.byteLength, 'master-1']]);
      expect(textOf(m.container)).toContain('主密碼和雲端上自動同步的資料用的不一樣');
      expect(textOf(m.container)).toContain('再打開一次「自動同步」');
      expect(asked).toEqual([]);
      expect(f.calls).toEqual(CHECKS);
      m.unmount();
    }
  });

  it('雲端上已經有自動同步的資料，但沒下載到同步檔、讀不懂、或是比較新版本存的：一樣擋下', async () => {
    const cases: Array<[NewSyncPreflightResult, (() => Promise<unknown>) | null, string]> = [
      [{ ok: true, lifeSyncExists: true, hasDeviceFiles: true, localHasSync: false }, null, 'NO_DEVICE_FILE'],
      [{ ok: true, lifeSyncExists: true, hasDeviceFiles: true, localHasSync: false, deviceFile: DEVICE_FILE }, async () => { throw new LsyncError('LSYNC_TRUNCATED', 'x'); }, 'LSYNC_TRUNCATED'],
      [{ ok: true, lifeSyncExists: true, hasDeviceFiles: true, localHasSync: false, deviceFile: DEVICE_FILE }, async () => { throw new LsyncError('LSYNC_FORMAT_TOO_NEW', 'x'); }, '更新到最新版'],
    ];
    for (const [preflight, decode, expected] of cases) {
      const f = fakeEnable();
      f.preflight = preflight;
      const m = mountCard(f, decode ? { decodeDeviceFile: decode } : {});
      await enable(m);
      expect(textOf(m.container)).toContain(expected);
      expect(f.calls).toEqual(CHECKS);
      m.unmount();
    }
  });

  it('雲端上已經有自動同步的資料、這台沒開過：再問一次（改用雲端資料的說明）；按取消就什麼都不做', async () => {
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
    await enable(m);
    expect(asked).toEqual([CONFIRM_ENABLE_USE_CLOUD]);
    expect(CONFIRM_ENABLE_USE_CLOUD).toContain(CLOUD_HAS_DATA_TEXT);
    expect(CLOUD_HAS_DATA_TEXT).toBe('雲端上已經有自動同步的資料，這台會改用雲端上的資料。');
    expect(f.calls).toEqual(CHECKS);

    answer = true;
    f.calls.length = 0;
    await enable(m);
    expect(f.calls).toEqual([...CHECKS, ...ENABLE_CALLS]);
    m.unmount();
  });

  it('雲端上沒有資料時按取消：不拍快照、不寫開關，畫面上也沒有錯誤', async () => {
    const f = fakeEnable();
    const m = mountCard(f, { confirmAction: () => false });
    await enable(m);
    expect(f.calls).toEqual(CHECKS);
    expect(findElement(m.container, (el) => el.getAttribute('role') === 'status')).toBeNull();
    m.unmount();
  });

  it('快照失敗：停下，不存檔、不寫開關；存檔失敗：不寫開關', async () => {
    const f = fakeEnable();
    f.snapshotOk = false;
    const m = mountCard(f);
    await enable(m);
    expect(f.calls).toEqual([...CHECKS, 'confirm', 'snapshot:before-enable-new-sync']);
    expect(textOf(m.container)).toContain('沒辦法先備份目前的資料，所以這次沒有啟用');
    expect(textOf(m.container)).toContain('磁碟空間不足');
    m.unmount();

    const g = fakeEnable();
    g.flushOk = false;
    const n = mountCard(g);
    await enable(n);
    expect(g.calls).toEqual([...CHECKS, 'confirm', 'snapshot:before-enable-new-sync', 'flush']);
    expect(textOf(n.container)).toContain(ENABLE_FLUSH_FAILED_TEXT);
    n.unmount();
  });

  it('拍快照被略過（主程序沒有 snapshotData）：說明真正的原因（不是「只有電腦版才能啟用」），不存檔、不寫開關', async () => {
    const f = fakeEnable();
    delete f.api.snapshotData;
    const m = mountCard(f);
    await enable(m);
    expect(f.calls).toEqual([...CHECKS, 'confirm']);
    const text = textOf(m.container);
    expect(text).toContain(ENABLE_SNAPSHOT_UNAVAILABLE_TEXT);
    expect(text).not.toContain(ENABLE_NOT_AVAILABLE_TEXT);
    expect(ENABLE_SNAPSHOT_UNAVAILABLE_TEXT).toContain('這次沒有啟用（自動同步還是關著，什麼都沒有改）');
    m.unmount();
  });

  it('寫開關失敗（主程序回錯誤、或丟出錯誤）：說沒有啟用成功，可以再按；寫好了但沒有自己重開時要用戶重開', async () => {
    const f = fakeEnable();
    f.setResult = { ok: false, code: 'WRITE_FAILED', error: 'disk full' };
    const m = mountCard(f);
    await enable(m);
    expect(textOf(m.container)).toContain('沒有啟用成功，自動同步還是關著');
    expect(textOf(m.container)).toContain('WRITE_FAILED：disk full');
    f.setResult = { ok: true, relaunching: false };
    await enable(m);
    expect(textOf(m.container)).toContain('App 沒有自己重新開啟');
    m.unmount();

    const g = fakeEnable();
    g.api.newSyncSettingSet = async () => {
      throw new Error('ipc closed');
    };
    const n = mountCard(g);
    await enable(n);
    expect(textOf(n.container)).toContain('UNKNOWN：ipc closed');
    n.unmount();
  });

  it('checkNewSyncMaster（真的加解密）：同一個主密碼解得開；換過的主密碼擋下；壞掉的檔案、沒有檔案請再按一次', async () => {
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
    expect(await checkNewSyncMaster(file, 'new-master')).toContain('主密碼和雲端上自動同步的資料用的不一樣');
    expect(await checkNewSyncMaster({ ...file, data: data.subarray(0, data.length - 5) }, 'old-master')).toContain('LSYNC_TRUNCATED');
    expect(await checkNewSyncMaster(undefined, 'old-master')).toContain('NO_DEVICE_FILE');
  });

  it('設定改過要重做：上次沒過、改了雲端設定再按，從連線開始整個重做；檢查的途中設定被改了，不啟用', async () => {
    const f = fakeEnable();
    f.connection = { success: false, error: 'x' };
    const m = mountCard(f);
    await enable(m);
    expect(f.calls).toEqual(['test']);
    f.connection = { success: true };
    f.calls.length = 0;
    m.rerender(filledData({ url: 'https://other.example.test/dav' }));
    await enable(m);
    expect(f.calls).toEqual([...CHECKS, 'confirm', ...ENABLE_CALLS]);
    m.unmount();

    // 連線檢查到一半，用戶改了網址：這次不啟用（不問確認、不拍快照），要重按
    const g = fakeEnable();
    let open!: () => void;
    g.gate = new Promise<void>((resolve) => (open = resolve));
    const n = mountCard(g);
    await act(async () => {
      (reactProps(switchOf(n.container)).onClick as () => void)();
    });
    await act(async () => n.rerender(filledData({ url: 'https://other.example.test/dav' })));
    open();
    await settle();
    expect(g.calls).toEqual(CHECKS);
    expect(textOf(n.container)).toContain(ENABLE_CONFIG_CHANGED_TEXT);
    n.unmount();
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

/** 畫面上顯示的字（沒有步驟清單，所以只看文字和按鈕） */
const shown = (m: Mounted) => textOf(m.container);

/** 畫面上不該再出現的清單、步驟名稱和說明 */
const LIST_LEFTOVERS = ['①', '②', '③', '④', '⑤', '⑥', '啟用的步驟', '看每一步的紀錄', '收起每一步的紀錄', '現在可以在手機安裝正式版', '步驟會自己一步一步往下做'];
const expectNoStepList = (m: Mounted) => {
  const text = shown(m);
  for (const word of LIST_LEFTOVERS) expect(text, word).not.toContain(word);
  expect(findElement(m.container, (el) => el.localName === 'li')).toBeNull();
};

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

describe('用自己的雲端設定開著：啟用的步驟自己做，畫面上只在進行中、出錯、要決定時才有東西', () => {
  it('不同情況畫面上顯示什麼：進行中一行小字；出錯或要決定時才有訊息和按鈕；沒有步驟清單', () => {
    type Expect = { contains: string[]; notContains?: string[]; buttons: string[] };
    const cases: [string, ActivationRecord, Partial<DesktopSyncStatus>, Expect][] = [
      ['剛開始', {}, {}, { contains: [ACTIVATION_WORKING_STUCK_TEXT], notContains: [ACTIVATION_PROBE_BLOCKED], buttons: [] }],
      [
        '檢查雲端沒通過',
        { probe: { ...ok, ok: false, detail: 'PUT FORBIDDEN' } },
        { probeBlocked: true },
        { contains: [ACTIVATION_PROBE_BLOCKED], notContains: [ACTIVATION_WORKING_STUCK_TEXT], buttons: [] },
      ],
      ['換了雲端、等著重新檢查', { probe: { ...ok, ok: false, detail: PROBE_RESET_DETAIL } }, {}, { contains: [ACTIVATION_WORKING_STUCK_TEXT], notContains: [ACTIVATION_PROBE_BLOCKED], buttons: [] }],
      ['等第一次同步', { probe: ok }, {}, { contains: [ACTIVATION_WORKING_STUCK_TEXT], buttons: [] }],
      ['馬上要檢查圖庫', { probe: ok, firstSync: ok }, {}, { contains: [ACTIVATION_WORKING_TEXT], notContains: [ACTIVATION_WORKING_STUCK_TEXT], buttons: [] }],
      [
        '圖庫檢查出錯',
        { probe: ok, firstSync: ok, galleryProbe: { ...ok, ok: false, detail: 'error', result: { ok: false, reportsSize: null, move: null, copy: null, problems: ['PUT：NETWORK'] } as never } },
        {},
        { contains: ['檢查圖庫時出了問題'], notContains: [ACTIVATION_WORKING_TEXT], buttons: ['再試一次'] },
      ],
      [
        '複製被取消',
        { probe: ok, firstSync: ok, galleryProbe: ok, galleryCopy: { ...ok, ok: false, status: 'cancelled', total: 5, copied: 2, already: 0, failed: 0 } },
        {},
        { contains: ['取消了複製'], notContains: [ACTIVATION_WORKING_TEXT], buttons: ['再試一次'] },
      ],
      [
        '複製到一半出問題',
        { probe: ok, firstSync: ok, galleryProbe: ok, galleryCopy: { ...ok, ok: false, status: 'failed', total: 5, copied: 2, already: 0, failed: 1 } },
        {},
        { contains: ['複製到一半出了問題'], buttons: ['再試一次'] },
      ],
      [
        '主密碼解不開舊圖庫',
        { probe: ok, firstSync: ok, galleryProbe: ok, galleryCopy: { ...ok, ok: false, status: 'passwordMismatch' } },
        {},
        { contains: ['用這台的主密碼解不開'], buttons: ['再試一次'] },
      ],
      [
        '存檔點還沒做',
        { probe: ok, firstSync: ok, galleryProbe: ok, galleryCopy: { ...ok, status: 'nothingToCopy' } },
        {},
        { contains: [ACTIVATION_WORKING_TEXT], buttons: [] },
      ],
    ];
    for (const [name, record, statusPatch, expected] of cases) {
      // 跑得動的步驟（③④⑤）在這裡不自動跑：新同步還沒開始（unconverted）
      const c = fakeController(record, { mode: 'unconverted', ...statusPatch });
      const m = mountProgress(c);
      for (const text of expected.contains) expect(shown(m), name).toContain(text);
      for (const text of expected.notContains ?? []) expect(shown(m), name).not.toContain(text);
      const buttons: string[] = [];
      findElement(m.container, (el) => (el.localName === 'button' && buttons.push(el.textContent.trim()), false));
      expect(buttons, name).toEqual(expected.buttons);
      expectNoStepList(m);
      m.unmount();
    }
  });

  it('全部做完：什麼都不顯示（沒有綠框、沒有「現在可以在手機安裝正式版」、沒有「看每一步的紀錄」）', () => {
    const c = fakeController({ probe: ok, firstSync: ok, galleryProbe: ok, galleryCopy: { ...ok, status: 'nothingToCopy' }, savepoint: ok, completedAt: ok.at });
    const m = mountProgress(c);
    expect(m.html()).toBe('');
    m.unmount();
  });

  it('還沒讀到啟用紀錄時什麼都不畫（讀一次紀錄）', () => {
    const c = fakeController({});
    const getActivation = vi.spyOn(c.sync, 'getActivation');
    const m = mountFake(<NewSyncActivationProgress sync={c.sync} status={{ ...c.status, activation: null }} />);
    expect(m.html()).toBe('');
    expect(getActivation).toHaveBeenCalledTimes(1);
    m.unmount();
  });

  it('第一次同步成功後自動做 ③ 檢查圖庫 → ④ 複製（有進度、取消、再試一次）→ ⑤ 存檔點 → 做完什麼都不顯示', async () => {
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
    // 複製跑的時候：一行小字、進度、「取消」；檢查圖庫那一步做完了，不留任何痕跡
    expect(shown(m)).toContain(ACTIVATION_WORKING_TEXT);
    expect(shown(m)).not.toContain('圖庫檢查通過');
    act(() => progress!({ phase: 'copying', done: 1, total: 3, current: 'cat.jpg' }));
    expect(shown(m)).toContain('正在複製第 2／3 張：cat.jpg');
    expectNoStepList(m);
    click(button(m.container, '取消'));
    expect(signal!.aborted).toBe(true);
    act(() => finishFirst!());
    await settle();
    expect(shown(m)).toContain('已經取消');
    expect(shown(m)).not.toContain(ACTIVATION_WORKING_TEXT);
    // 取消後不會自己再開始；按「再試一次」才接著做
    expect(steps.runLegacyGalleryCopy).toHaveBeenCalledTimes(1);
    expect(steps.createActivationSavepoint).not.toHaveBeenCalled();

    await press(button(m.container, '再試一次'));
    expect(steps.runLegacyGalleryCopy).toHaveBeenCalledTimes(2);
    expect(steps.createActivationSavepoint).toHaveBeenCalledTimes(1);
    expect(nextActivationStep(c.status.activation)).toBe('completed');

    // 做完：什麼都不顯示
    expect(m.html()).toBe('');
    m.unmount();
  });

  it('上次取消了（重開 App）：不自己開始，看紀錄說上次怎樣、有「再試一次」', async () => {
    const c = fakeController({ probe: ok, firstSync: ok, galleryProbe: ok, galleryCopy: { ...ok, ok: false, status: 'cancelled', total: 4, copied: 1, already: 0, failed: 0 } });
    const m = mountProgress(c);
    await settle();
    expect(steps.runLegacyGalleryCopy).not.toHaveBeenCalled();
    expect(shown(m)).toContain('取消了複製');
    expect(hasButton(m.container, '再試一次')).toBe(true);
    m.unmount();
  });

  it('檢查圖庫出錯：說明、有「再試一次」；按了就再檢查一次，通過後往下做', async () => {
    const c = fakeController({ probe: ok, firstSync: ok });
    const failed = { ok: false, reportsSize: null, move: null, copy: null, problems: ['PUT：NETWORK'] };
    steps.runGalleryProbe.mockImplementationOnce(async (ctx: { controller: DesktopSync }) => {
      await ctx.controller.recordActivation({ galleryProbe: { ...ok, ok: false, detail: 'error', result: failed as never } });
      return { status: 'error', result: failed };
    });
    steps.runGalleryProbe.mockImplementationOnce(async (ctx: { controller: DesktopSync }) => {
      await ctx.controller.recordActivation({ galleryProbe: { ...ok, detail: 'ok' }, galleryCopy: { ...ok, status: 'nothingToCopy' } });
      return { status: 'ok', result: { ok: true, reportsSize: true, move: 'keepsExisting', copy: 'keepsExisting', problems: [] } };
    });
    steps.createActivationSavepoint.mockResolvedValue({ status: 'full' });
    const m = mountProgress(c);
    await settle();
    expect(shown(m)).toContain('檢查圖庫時出了問題');
    expect(shown(m)).toContain('PUT：NETWORK');
    expect(shown(m)).not.toContain(ACTIVATION_WORKING_TEXT);
    await press(button(m.container, '再試一次'));
    expect(steps.runGalleryProbe).toHaveBeenCalledTimes(2);
    expect(shown(m)).not.toContain('檢查圖庫時出了問題');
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
    expect(shown(m)).toContain('不會告訴我們檔案有多大');
    expect(shown(m)).toContain(ACTIVATION_SKIP_COPY_HINT);
    expect(hasButton(m.container, '再試一次')).toBe(true);
    expect(steps.runLegacyGalleryCopy).not.toHaveBeenCalled();
    await press(button(m.container, ACTIVATION_SKIP_COPY_BUTTON));
    expect(steps.skipLegacyGalleryCopy).toHaveBeenCalledTimes(1);
    expect(nextActivationStep(c.status.activation)).toBe('savepoint');
    expect(steps.createActivationSavepoint).toHaveBeenCalledTimes(1);
    // 存檔點還不能建：說原因、有「再試一次」；選擇用的按鈕和說明不見了
    expect(shown(m)).toContain('現在還不能建立存檔點');
    expect(hasButton(m.container, '再試一次')).toBe(true);
    expect(hasButton(m.container, ACTIVATION_SKIP_COPY_BUTTON)).toBe(false);
    expect(shown(m)).not.toContain('不會告訴我們檔案有多大');
    m.unmount();
  });

  it('存檔點建不起來（存檔點滿了、還不能建）：說原因、有「再試一次」，按了再做一次', async () => {
    const c = fakeController({ probe: ok, firstSync: ok, galleryProbe: ok, galleryCopy: { ...ok, status: 'nothingToCopy' } });
    steps.createActivationSavepoint.mockImplementationOnce(async () => ({ status: 'full' }));
    steps.createActivationSavepoint.mockImplementationOnce(async (ctx: { controller: DesktopSync }) => {
      await ctx.controller.recordActivation({ savepoint: { ...ok, name: '啟用新同步' }, completedAt: ok.at });
      return { status: 'created', uploaded: true, result: {} };
    });
    const m = mountProgress(c);
    await settle();
    expect(steps.createActivationSavepoint).toHaveBeenCalledTimes(1);
    expect(hasButton(m.container, '再試一次')).toBe(true);
    expect(shown(m)).not.toContain(ACTIVATION_WORKING_TEXT);
    await press(button(m.container, '再試一次'));
    expect(steps.createActivationSavepoint).toHaveBeenCalledTimes(2);
    expect(m.html()).toBe('');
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
    expect(shown(m)).toContain('有 2 張沒有複製：cat.jpg、dog.png');
    expect(shown(m)).toContain('自動同步的圖庫裡本來就有同名的圖片，但檔案大小和舊圖庫的不一樣');
    expect(shown(m)).toContain(ACTIVATION_KEEP_SEPARATELY_HINT);
    expect(hasButton(m.container, ACTIVATION_KEEP_SEPARATELY_BUTTON)).toBe(true);
    expect(hasButton(m.container, '再試一次')).toBe(true);
    expect(steps.createActivationSavepoint).not.toHaveBeenCalled();

    await press(button(m.container, ACTIVATION_KEEP_SEPARATELY_BUTTON));
    expect(c.status.activation?.galleryCopy).toMatchObject({ ok: true, status: 'done', existingDiffers: ['cat.jpg', 'dog.png'], keptSeparately: ['cat.jpg', 'dog.png'] });
    expect(nextActivationStep(c.status.activation)).toBe('savepoint');
    expect(steps.createActivationSavepoint).toHaveBeenCalledTimes(1);
    // 選完了：這個選擇的訊息和按鈕都不見了
    expect(hasButton(m.container, ACTIVATION_KEEP_SEPARATELY_BUTTON)).toBe(false);
    expect(shown(m)).not.toContain(ACTIVATION_KEEP_SEPARATELY_HINT);
    expect(shown(m)).not.toContain('有 2 張沒有複製');
    m.unmount();
  });

  it('F14 第 1 點：換了雲端、步驟從頭再做（reset）：這次開 App 自動做過的步驟會再自動做一次，舊的結果不留；畫面上不寫步驟', async () => {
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
    expect(m.html()).toBe('');

    // 檢查雲端通過時發現換成 B：之前的步驟都不算數（啟用紀錄照樣寫，清掉舊版雲端檔案的條件靠它）
    await act(async () => {
      await c.sync.recordActivation({ target: B, probe: ok });
    });
    expect(c.status.activation).toEqual({ target: B, probe: ok, reset: { at: 4242, detail: 'targetChanged', from: A } });
    expect(shown(m)).toContain(ACTIVATION_WORKING_STUCK_TEXT);
    expect(shown(m)).not.toContain('從頭再做一次');
    await act(async () => {
      await c.sync.recordActivation({ firstSync: ok });
    });
    await settle();
    // ③④⑤ 對 B 再自動做一次
    expect(steps.runGalleryProbe).toHaveBeenCalledTimes(2);
    expect(steps.runLegacyGalleryCopy).toHaveBeenCalledTimes(2);
    expect(steps.createActivationSavepoint).toHaveBeenCalledTimes(2);
    expect(nextActivationStep(c.status.activation)).toBe('completed');
    expect(m.html()).toBe('');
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
    expect(shown(m)).toContain('有 1 張沒有複製：fox.gif');
    expect(hasButton(m.container, ACTIVATION_KEEP_SEPARATELY_BUTTON)).toBe(true);
    expect(hasButton(m.container, '再試一次')).toBe(true);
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
    expect(shown(first)).toContain('正在複製第 1／3 張：cat.jpg');
    // 離開設定頁：複製不會停
    first.unmount();
    expect(signal!.aborted).toBe(false);
    // 不在設定頁時進度照樣往前
    progress!({ phase: 'copying', done: 1, total: 3, current: 'dog.png' });

    // 回到設定頁：接上同一個複製
    const second = mountProgress(c);
    await settle();
    expect(steps.runLegacyGalleryCopy).toHaveBeenCalledTimes(1);
    expect(shown(second)).toContain('正在複製第 2／3 張：dog.png');
    act(() => progress!({ phase: 'copying', done: 2, total: 3, current: 'fox.gif' }));
    expect(shown(second)).toContain('正在複製第 3／3 張：fox.gif');
    // 正在跑時沒有「再試一次」（不會再開一個）
    expect(hasButton(second.container, '再試一次')).toBe(false);

    // 新畫面的「取消」停得了原本那個複製
    click(button(second.container, '取消'));
    expect(signal!.aborted).toBe(true);
    act(() => finish!());
    await settle();
    expect(shown(second)).toContain('已經取消');
    expect(steps.runLegacyGalleryCopy).toHaveBeenCalledTimes(1);

    // 再卸載、再掛上：結果還在，取消後也不會自己又開始
    second.unmount();
    const third = mountProgress(c);
    await settle();
    expect(steps.runLegacyGalleryCopy).toHaveBeenCalledTimes(1);
    expect(shown(third)).toContain('已經取消');
    expect(hasButton(third.container, '再試一次')).toBe(true);
    third.unmount();
  });

  it('同時掛著兩個（例如畫面重建）：還是只跑一個複製', async () => {
    const c = fakeController({ probe: ok, firstSync: ok, galleryProbe: ok });
    steps.runLegacyGalleryCopy.mockImplementation(() => new Promise(() => {}));
    const a = mountProgress(c);
    const b = mountProgress(c);
    await settle();
    expect(steps.runLegacyGalleryCopy).toHaveBeenCalledTimes(1);
    expect(shown(a)).toContain(ACTIVATION_GALLERY_COPY_STARTING);
    expect(shown(b)).toContain(ACTIVATION_GALLERY_COPY_STARTING);
    a.unmount();
    b.unmount();
  });

  it('檢查圖庫、建立存檔點也一樣：跑到一半卸載再掛上，不會再做一次；不在設定頁時下一步不會自己開始', async () => {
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
    expect(shown(first)).toContain(ACTIVATION_WORKING_TEXT);
    first.unmount();
    const second = mountProgress(c);
    await settle();
    expect(steps.runGalleryProbe).toHaveBeenCalledTimes(1);
    expect(shown(second)).toContain(ACTIVATION_WORKING_TEXT);
    second.unmount();

    // 不在設定頁時檢查做完：下一步（存檔點）要等回到設定頁才自動開始（所以進行中那一行要用戶先停在這一頁）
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
    expect(shown(fourth)).toContain(ACTIVATION_WORKING_TEXT);
    act(() => finishSavepoint!());
    await settle();
    expect(nextActivationStep(c.status.activation)).toBe('completed');
    expect(fourth.html()).toBe('');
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

// ── 關閉自動同步（開著的開關按下去） ───────────────────────────────────────────

/** 開著的開關：主程序的寫開關、存檔都是假的，呼叫紀錄放在 calls */
function mountClose({
  flush = async () => true,
  setResult = { ok: true as const, relaunching: true },
  confirmAction,
}: {
  flush?: () => Promise<boolean>;
  setResult?: NewSyncSettingSetResult | (() => Promise<never>);
  confirmAction?: (message: string) => boolean;
} = {}) {
  const calls: string[] = [];
  const api: EnableApi = {
    newSyncSettingSet: async (req: { enabled: boolean }) => {
      calls.push(`set:${req.enabled}`);
      if (typeof setResult === 'function') return setResult();
      return setResult;
    },
  };
  const m = mountFake(
    <AutoSyncSwitch
      enabled
      data={filledData()}
      masterEditing={false}
      busy={false}
      api={api}
      flushPendingSave={async () => (calls.push('flush'), flush())}
      {...(confirmAction ? { confirmAction } : {})}
    />,
  );
  return { m, calls };
}

describe('「自動同步」開關：開著時關閉它', () => {
  it('確認預設是不關（按取消什麼都不做）；按確定：先存好，再寫開關 enabled:false', async () => {
    const asked: string[] = [];
    let answer = false;
    const { m, calls } = mountClose({ confirmAction: (msg) => (asked.push(msg), answer) });
    await press(switchOf(m.container));
    expect(asked).toEqual([CONFIRM_CLOSE_NEW_SYNC]);
    expect(calls).toEqual([]);
    // 按了取消：開關還是開著，畫面上沒有訊息
    expect(reactProps(switchOf(m.container))['aria-checked']).toBe(true);
    expect(textOf(m.container)).not.toContain('正在');

    answer = true;
    await press(switchOf(m.container));
    expect(calls).toEqual(['flush', 'set:false']);
    expect(textOf(m.container)).toContain(CLOSE_RELAUNCHING_TEXT);
    expect(CLOSE_RELAUNCHING_TEXT).toBe('自動同步已經關閉，App 正在重新開啟……');
    m.unmount();
  });

  it('進行中：開關停用，顯示「正在存檔、同步，然後關閉自動同步……」，重複按也只做一次', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const { m, calls } = mountClose({
      confirmAction: () => true,
      flush: async () => {
        await gate;
        return true;
      },
    });
    await act(async () => {
      (reactProps(switchOf(m.container)).onClick as () => void)();
    });
    expect(textOf(m.container)).toContain(CLOSE_RUNNING_TEXT);
    expect(isDisabled(switchOf(m.container))).toBe(true);
    await act(async () => {
      (reactProps(switchOf(m.container)).onClick as () => void)();
    });
    release();
    await settle();
    expect(calls).toEqual(['flush', 'set:false']);
    m.unmount();
  });

  it('存檔沒存好：不改開關，說原因', async () => {
    const { m, calls } = mountClose({ confirmAction: () => true, flush: async () => false });
    await press(switchOf(m.container));
    expect(calls).toEqual(['flush']);
    expect(textOf(m.container)).toContain(CLOSE_FLUSH_FAILED_TEXT);
    expect(textOf(m.container)).toContain('目前的修改沒有存好');
    expect(isDisabled(switchOf(m.container))).toBe(false);
    m.unmount();
  });

  it('存檔丟出錯誤也一樣：不改開關', async () => {
    const { m, calls } = mountClose({
      confirmAction: () => true,
      flush: async () => {
        throw new Error('disk');
      },
    });
    await press(switchOf(m.container));
    expect(calls).toEqual(['flush']);
    expect(textOf(m.container)).toContain(CLOSE_FLUSH_FAILED_TEXT);
    m.unmount();
  });

  it('寫開關失敗（主程序回錯誤、或丟出錯誤）：說沒有關閉成功、自動同步還開著，可以再試', async () => {
    const failed = mountClose({ confirmAction: () => true, setResult: { ok: false, code: 'WRITE_FAILED', error: 'disk full' } });
    await press(switchOf(failed.m.container));
    expect(textOf(failed.m.container)).toContain(closeSetFailedText('WRITE_FAILED', 'disk full'));
    expect(textOf(failed.m.container)).toContain('自動同步還開著');
    expect(reactProps(switchOf(failed.m.container))['aria-checked']).toBe(true);
    failed.m.unmount();

    const thrown = mountClose({
      confirmAction: () => true,
      setResult: async () => {
        throw new Error('ipc gone');
      },
    });
    await press(switchOf(thrown.m.container));
    expect(textOf(thrown.m.container)).toContain('沒有關閉成功');
    expect(textOf(thrown.m.container)).toContain('ipc gone');
    thrown.m.unmount();

    // 寫好了但 App 沒有自己重開
    const noRelaunch = mountClose({ confirmAction: () => true, setResult: { ok: true, relaunching: false } });
    await press(switchOf(noRelaunch.m.container));
    expect(textOf(noRelaunch.m.container)).toContain('請把 LifeSync 關掉再打開');
    noRelaunch.m.unmount();
  });

  it('沒給 confirmAction 時：關閉自動同步和打開時「改用雲端上的資料」的確認，都走預設按「取消」的那種（window.confirmDestructive）', async () => {
    const win = window as unknown as { confirm?: unknown; confirmDestructive?: unknown };
    const destructive = vi.fn(() => false);
    const plain = vi.fn(() => true);
    win.confirmDestructive = destructive;
    win.confirm = plain;
    try {
      const { m, calls } = mountClose();
      await press(switchOf(m.container));
      expect(destructive.mock.calls.map((a) => (a as unknown[])[0])).toEqual([CONFIRM_CLOSE_NEW_SYNC]);
      expect(calls).toEqual([]);
      m.unmount();

      destructive.mockClear();
      const f = fakeEnable();
      f.preflight = { ok: true, lifeSyncExists: true, hasDeviceFiles: true, localHasSync: false, deviceFile: DEVICE_FILE };
      const card = mountFake(
        <AutoSyncSwitch
          enabled={false}
          data={filledData()}
          masterEditing={false}
          busy={false}
          api={f.api}
          flushPendingSave={f.flush}
          decrypt={async () => '{}'}
          decodeDeviceFile={async () => ({})}
        />,
      );
      await enable(card);
      expect(destructive.mock.calls.map((a) => (a as unknown[])[0])).toEqual([CONFIRM_ENABLE_USE_CLOUD]);
      // 預設按「取消」：檢查做完就停在確認，沒有拍快照、沒有寫開關
      expect(f.calls).toEqual(CHECKS);
      expect(plain).not.toHaveBeenCalled();
      card.unmount();
    } finally {
      delete win.confirmDestructive;
      delete win.confirm;
    }
  });

  it('確認框全文：不提「以前的方式」「舊備份」，保留手動上傳、其他裝置不再同步、可以再打開、要整個復原用 before-enable-new-sync', () => {
    expect(CONFIRM_CLOSE_NEW_SYNC).toBe(
      '確定要關閉自動同步嗎？\n\n' +
        '・關閉後，這台不會再自動同步，要自己按「上傳到雲端」才會備份到雲端。\n' +
        '・其他裝置上的修改不會再同步到這台，這台之後的修改其他裝置也看不到（其他裝置之間照常同步）。\n' +
        '・之後隨時可以再打開，會接著用原本那份同步資料。\n' +
        '・想把一切回到打開自動同步之前的樣子：關閉後到設定頁「本機完整備份」下面的「進階：只匯入資料檔（.json，不含圖片）」，' +
        '選 backups 資料夾裡檔名有「before-enable-new-sync」的那個檔。\n\n' +
        '按「確定」後會先同步一次，然後 App 會自己重新開一次。',
    );
    for (const word of ['以前', '舊備份', '新同步', '清掉舊版']) expect(CONFIRM_CLOSE_NEW_SYNC).not.toContain(word);
  });
});

// ── 電腦版自動同步開著：「雲端」卡片裡的內容（NewSyncPanel 的 variant 'desktopUser'）──────────

describe('NewSyncPanel（desktopUser）：卡片裡的內容，不是獨立的卡片', () => {
  it('沒有標題、沒有外框、沒有「進階」、沒有關閉按鈕、沒有「清掉舊版雲端檔案」；有狀態、立即同步、存檔點，圖庫在存檔點上面、雲端設定在最下面', () => {
    const c = fakeController({ probe: ok, firstSync: ok, galleryProbe: ok, galleryCopy: { ...ok, status: 'nothingToCopy' }, savepoint: ok, completedAt: ok.at });
    const m = mountFake(
      <NewSyncPanel
        sync={c.sync}
        status={c.status}
        variant="desktopUser"
        gallerySlot={<p>圖庫小區塊</p>}
        footerSlot={<p>雲端設定小區塊</p>}
      />,
    );
    const html = m.html();
    expect(findElement(m.container, (el) => el.localName === 'h2')).toBeNull();
    expect(html).not.toContain('border border-white/60 shadow-xl');
    expect(html).not.toContain('border-dashed');
    expect(html).not.toContain('violet');
    expect(html).not.toContain('新同步（測試中）');
    expect(html).not.toContain('只在測試用的沙盒裡出現');
    expect(html).not.toContain('進階');
    expect(html).not.toContain('關閉新同步');
    expect(html).not.toContain('關閉自動同步');
    expect(html).not.toContain('清掉舊版雲端檔案');
    expect(html).not.toContain('legacy-cleanup');
    expect(hasButton(m.container, '立即同步')).toBe(true);
    expect(html).toContain('存檔點');
    expect(html.indexOf('立即同步')).toBeLessThan(html.indexOf('圖庫小區塊'));
    expect(html.indexOf('圖庫小區塊')).toBeLessThan(html.indexOf('存檔點'));
    expect(html.indexOf('存檔點')).toBeLessThan(html.indexOf('雲端設定小區塊'));
    m.unmount();
  });

  it('沙盒、手機不顯示這兩個位置（gallerySlot、footerSlot 只給 desktopUser 用）', () => {
    const c = fakeController({});
    const m = mountFake(<NewSyncPanel sync={c.sync} status={c.status} gallerySlot={<p>圖庫小區塊</p>} footerSlot={<p>雲端設定小區塊</p>} />);
    expect(m.html()).not.toContain('圖庫小區塊');
    expect(m.html()).not.toContain('雲端設定小區塊');
    expect(m.html()).toContain('新同步（測試中）');
    m.unmount();
  });

  it('存檔點清單：名稱是「啟用新同步」的，電腦版和手機都顯示成「啟用自動同步」（存在資料裡的名稱不變），沙盒照舊', async () => {
    const point = { type: 'savepoint', id: 'sp1', kind: 'manual', name: '啟用新同步', nameKnown: true, time: Date.UTC(2026, 10, 25, 1, 0), deviceId: 'aaaaaaaaaaaa', local: true, cloud: true, pending: false } as unknown as RestorePoint;
    const c = fakeController({});
    const sync = { ...c.sync, listRestorePoints: async () => ({ points: [point], cloudAvailable: true }) } as unknown as DesktopSync;
    const m = mountFake(<NewSyncPanel sync={sync} status={c.status} variant="desktopUser" />);
    await press(button(m.container, '列出可以讀回的'));
    expect(textOf(m.container)).toContain('啟用自動同步');
    expect(textOf(m.container)).not.toContain('啟用新同步');
    const phone = mountFake(<NewSyncPanel sync={sync} status={c.status} variant="phone" />);
    await press(button(phone.container, '列出可以讀回的'));
    expect(textOf(phone.container)).toContain('啟用自動同步');
    expect(textOf(phone.container)).not.toContain('啟用新同步');
    const sandbox = mountFake(<NewSyncPanel sync={sync} status={c.status} variant="sandbox" />);
    await press(button(sandbox.container, '列出可以讀回的'));
    expect(textOf(sandbox.container)).toContain('啟用新同步');
    m.unmount();
    phone.unmount();
    sandbox.unmount();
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
