// 清掉舊版雲端檔案（第 6 階段 S8，WP3）：src/shared/legacyCleanup.ts 的純規則，
// 和 electron/legacyCleanupMain.ts 真的連本機測試伺服器（scripts/mock-webdav.ts）的動作。重點：
// - 四個硬性條件（7 天、舊圖庫複製完、這台的裝置檔、這組資料的存檔點）每個都擋得住
// - 選了「不複製舊圖庫」（skipped）不擋清理，但舊圖庫照樣一個一個核對：沒確認複製過去的都留著
// - 新圖庫沒有、名稱不安全、大小不合的舊圖庫檔留著
// - 請求紀錄裡只有「檔案」的 DELETE；/gallery/ 資料夾本身還在；/LifeSync/ 一個位元組都沒變
// - 再跑一次什麼都不刪；中途失敗時主備份一定還在；過期、用過的權杖不收；取消什麼都不刪
// - sync-dav 照樣碰不到根目錄和 /gallery/（迴歸測試）
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { parseVersionName } from '../electron/cloudVersions.ts';
import { createSyncDavClient } from '../electron/guardedWebdav.ts';
import { CLEANUP_MAX_HEADER_FILE_BYTES, CLEANUP_SKIP_REASONS, createLegacyCleanup } from '../electron/legacyCleanupMain.ts';
import type { LegacyCleanupConfig } from '../electron/legacyCleanupMain.ts';
import { performSyncDav } from '../electron/syncDavHandlers.ts';
import { CLEANUP_KEPT_REASON_TEXT, cleanupSkipReasonText } from '../src/domain/legacyCleanupText.ts';
import { MOCK_PASSWORD, MOCK_USERNAME, startMockWebDav } from '../scripts/mock-webdav.ts';
import type { MockRequestEntry, MockWebDavServer } from '../scripts/mock-webdav.ts';
import {
  LEGACY_BACKUP_PATH,
  LEGACY_CLEANUP_TOKEN_TTL_MS,
  LEGACY_CLEANUP_WAIT_MS,
  buildCleanupPlan,
  isLegacyCleanupTarget,
  newGalleryPathFor,
  parseLegacyVersionName,
} from '../src/shared/legacyCleanup.ts';
import type { CleanupPlanInput, CleanupPlanResult, CleanupResult } from '../src/shared/legacyCleanup.ts';
import type { ActivationRecord } from '../src/shared/newSyncSetting.ts';
import { encodeLsync } from '../src/sync/cloudFile.ts';
import { MAX_DEVICE_FILE_BYTES } from '../src/sync/engine.ts';
import { ZERO_HLC, formatHlc } from '../src/sync/hlc.ts';
import type { CloudDoc } from '../src/sync/model.ts';

const DEVICE = 'a1b2c3d4e5f6';
const OTHER_DEVICE = '0f0e0d0c0b0a';
const DATA_SET = '0123456789abcdef';
const OTHER_DATA_SET = 'fedcba9876543210';
const PASSWORD = '測試用主密碼';
const NOW = Date.UTC(2026, 10, 25, 12, 0, 0);
const ENABLED_AT = NOW - LEGACY_CLEANUP_WAIT_MS - 60_000;
const DEVICE_FILE = `${DEVICE}.lsync`;
const SAVEPOINT = `20261118-120000Z-${DEVICE}.lsync`;
const OTHER_SAVEPOINT = `20261119-120000Z-${OTHER_DEVICE}.lsync`;

const COPY_DONE: ActivationRecord = {
  galleryCopy: { at: ENABLED_AT + 1000, ok: true, status: 'done', total: 3, copied: 3, already: 0, failed: 0, sizeMismatch: [] },
};

/** 一個 .lsync 檔（明文檔頭有 dataSetId、deviceId） */
function lsyncBytes(dataSetId: string, deviceId: string): Promise<Uint8Array> {
  const clock = formatHlc({ ms: NOW - 1000, counter: 0, deviceId });
  const doc: CloudDoc = {
    notes: [],
    _sync: { formatVersion: 1, dataSetId, deviceId, saveNo: 1, clock, floor: ZERO_HLC, stamps: {}, created: {}, pos: {}, deleted: {}, counters: {} },
  };
  return encodeLsync(doc, PASSWORD);
}

// ── 純規則 ───────────────────────────────────────────────────────────────────

describe('isLegacyCleanupTarget', () => {
  it('只認三種檔', () => {
    for (const p of [
      '/lifesync_backup_e2ee.dat',
      '/lifesync_backup_e2ee.prev-20261120-014112Z.dat',
      '/lifesync_backup_e2ee.prev-20261120-014112Z-2.dat',
      '/gallery/cat.jpg.e2ee',
      '/gallery/貓 咪.png.e2ee',
      '/gallery/a#b.jpg.e2ee',
      '/gallery/~tilde.jpg.e2ee',
    ]) {
      expect(isLegacyCleanupTarget(p), p).toBe(true);
    }
  });

  it('資料夾、/LifeSync/ 底下、大小寫不同、多層、編碼的花招一律不算', () => {
    for (const p of [
      '/',
      '',
      'lifesync_backup_e2ee.dat',
      '//lifesync_backup_e2ee.dat',
      '/lifesync_backup_e2ee.dat/',
      '/LIFESYNC_BACKUP_E2EE.DAT',
      '/lifesync_backup_e2ee.dat.tmp',
      '/lifesync_backup_e2ee.dat?x=1',
      '/lifesync_backup_e2ee.dat#x',
      '/lifesync_backup_e2ee.dat\u0000',
      '/lifesync_backup_e2ee%2Edat',
      '/sub/lifesync_backup_e2ee.dat',
      '/LifeSync/lifesync_backup_e2ee.dat',
      '/LifeSync/',
      '/LifeSync/gallery/cat.jpg.e2ee',
      '/LifeSync/sync/a1b2c3d4e5f6.lsync',
      '/lifesync_backup_e2ee.prev-2026112-014112Z.dat',
      '/lifesync_backup_e2ee.prev-20261120-014112.dat',
      '/lifesync_backup_e2ee.prev-20261120-014112Z.dat/',
      '/lifesync_backup_e2ee.prev-２０２６1120-014112Z.dat',
      '/gallery',
      '/gallery/',
      '/Gallery/cat.jpg.e2ee',
      '/gallery/cat.jpg',
      '/gallery/cat.jpg.E2EE',
      '/gallery/cat.jpg.e2ee/',
      '/gallery/sub/cat.jpg.e2ee',
      '/gallery/../lifesync_backup_e2ee.dat',
      '/gallery/..',
      '/gallery/.e2ee',
      '/gallery/..e2ee',
      '/gallery/a%2Fb.jpg.e2ee',
      '/gallery/%2e%2e.e2ee',
      '/gallery/x%41.jpg.e2ee',
      '/gallery/a\\b.jpg.e2ee',
      '/gallery/a?b.jpg.e2ee',
      '/gallery/a\u0001b.jpg.e2ee',
      '/gallery/con.e2ee',
      '/gallery/ cat.jpg.e2ee',
      '/gallery/cat .e2ee',
      '/gallery/cat..e2ee',
      `/gallery/${'長'.repeat(80)}.e2ee`,
    ]) {
      expect(isLegacyCleanupTarget(p), JSON.stringify(p)).toBe(false);
    }
    expect(isLegacyCleanupTarget(null)).toBe(false);
    expect(isLegacyCleanupTarget(42)).toBe(false);
    expect(isLegacyCleanupTarget(['/lifesync_backup_e2ee.dat'])).toBe(false);
  });

  it('舊版的檔名規則和 electron/cloudVersions.ts 的 parseVersionName 完全相同', () => {
    const names = [
      'lifesync_backup_e2ee.prev-20261120-014112Z.dat',
      'lifesync_backup_e2ee.prev-20261120-014112Z-2.dat',
      'lifesync_backup_e2ee.prev-20261120-014112Z-10.dat',
      'lifesync_backup_e2ee.prev-20261120-014112Z-0.dat',
      'lifesync_backup_e2ee.prev-20261120-014112Z-.dat',
      'lifesync_backup_e2ee.prev-20261120-014112z.dat',
      'lifesync_backup_e2ee.prev-20261120-014112Z.dat.dat',
      'lifesync_backup_e2ee.prev-20261320-014112Z.dat',
      'lifesync_backup_e2ee.prev-x0261120-014112Z.dat',
      'lifesync_backup_e2ee.dat',
      'lifesync_backup_e2eeXprev-20261120-014112Z.dat',
      'Lifesync_backup_e2ee.prev-20261120-014112Z.dat',
      ' lifesync_backup_e2ee.prev-20261120-014112Z.dat',
    ];
    for (const name of names) {
      const theirs = parseVersionName('lifesync_backup_e2ee.dat', name);
      const ours = parseLegacyVersionName(name);
      expect(ours === null, name).toBe(theirs === null);
      if (ours && theirs) expect(ours).toEqual({ stamp: theirs.stamp, n: theirs.n });
    }
  });

  it('舊圖庫檔對應到新圖庫的檔名照 copyLegacyGallery 的換法（% # ? ~ 和前後空白換成 ~XX）', () => {
    expect(newGalleryPathFor('/gallery/cat.jpg.e2ee')).toBe('/LifeSync/gallery/cat.jpg.e2ee');
    expect(newGalleryPathFor('/gallery/a#b.jpg.e2ee')).toBe('/LifeSync/gallery/a~23b.jpg.e2ee');
    expect(newGalleryPathFor('/gallery/~t.jpg.e2ee')).toBe('/LifeSync/gallery/~7Et.jpg.e2ee');
    expect(newGalleryPathFor('/gallery/x%41.jpg.e2ee')).toBeNull();
    expect(newGalleryPathFor('/lifesync_backup_e2ee.dat')).toBeNull();
  });

  it('讀檔頭的下載上限和同步一樣（32 MB）', () => {
    expect(CLEANUP_MAX_HEADER_FILE_BYTES).toBe(MAX_DEVICE_FILE_BYTES);
  });
});

/** 每個條件都滿足的輸入 */
function okInput(): CleanupPlanInput {
  return {
    newSyncEnabled: true,
    enabledAt: ENABLED_AT,
    activation: structuredClone(COPY_DONE),
    deviceId: DEVICE,
    localDataSetId: DATA_SET,
    deviceFileDataSetId: DATA_SET,
    savepointHeaders: [{ name: SAVEPOINT, dataSetId: DATA_SET }],
    listings: {
      root: [
        { name: 'lifesync_backup_e2ee.dat', isDir: false, size: 100 },
        { name: 'lifesync_backup_e2ee.prev-20261102-000000Z.dat', isDir: false, size: 20 },
        { name: 'lifesync_backup_e2ee.prev-20261101-000000Z-2.dat', isDir: false, size: 30 },
        { name: 'lifesync_backup_e2ee.prev-20261101-000000Z.dat', isDir: false, size: 40 },
        { name: 'gallery', isDir: true, size: null },
        { name: 'LifeSync', isDir: true, size: null },
        { name: 'notes.txt', isDir: false, size: 5 },
      ],
      legacyGallery: [
        { name: 'cat.jpg.e2ee', isDir: false, size: 50 },
        { name: 'a#b.jpg.e2ee', isDir: false, size: 60 },
      ],
      newGallery: [
        { name: 'cat.jpg.e2ee', isDir: false, size: 50 },
        { name: 'a~23b.jpg.e2ee', isDir: false, size: 60 },
      ],
      sync: [{ name: DEVICE_FILE, isDir: false, size: 999 }],
      savepoints: [{ name: SAVEPOINT, isDir: false, size: 999 }],
    },
  };
}

describe('buildCleanupPlan：條件', () => {
  it('全部滿足時沒有 blockers，順序是圖庫檔 → 舊版（舊的先）→ 主備份', () => {
    const plan = buildCleanupPlan(okInput(), NOW);
    expect(plan.blockers).toEqual([]);
    expect(plan.token).toBeNull();
    expect(plan.items.map((i) => [i.kind, i.path])).toEqual([
      ['gallery', '/gallery/a#b.jpg.e2ee'],
      ['gallery', '/gallery/cat.jpg.e2ee'],
      ['oldVersion', '/lifesync_backup_e2ee.prev-20261101-000000Z.dat'],
      ['oldVersion', '/lifesync_backup_e2ee.prev-20261101-000000Z-2.dat'],
      ['oldVersion', '/lifesync_backup_e2ee.prev-20261102-000000Z.dat'],
      ['mainBackup', LEGACY_BACKUP_PATH],
    ]);
    expect(plan.totalBytes).toBe(50 + 60 + 40 + 30 + 20 + 100);
    expect(plan.enabledAt).toBe(ENABLED_AT);
    expect(plan.earliestAt).toBe(ENABLED_AT + LEGACY_CLEANUP_WAIT_MS);
    // 根目錄不相干的東西不列、不碰
    expect(plan.kept).toEqual([]);
  });

  const cases: [string, (i: CleanupPlanInput) => void, string | string[]][] = [
    ['新同步沒開', (i) => (i.newSyncEnabled = false), 'newSyncOff'],
    ['啟用才 1 天', (i) => (i.enabledAt = NOW - 24 * 60 * 60 * 1000), 'tooSoon'],
    ['剛好 7 天減 1 毫秒', (i) => (i.enabledAt = NOW - LEGACY_CLEANUP_WAIT_MS + 1), 'tooSoon'],
    ['沒有啟用時間', (i) => (i.enabledAt = null), 'tooSoon'],
    ['這台的時間比啟用時間早', (i) => (i.enabledAt = NOW + 1000), 'tooSoon'],
    ['沒有複製舊圖庫的紀錄', (i) => (i.activation = {}), 'galleryCopyIncomplete'],
    ['沒有 activation', (i) => (i.activation = null), 'galleryCopyIncomplete'],
    ['複製被取消', (i) => (i.activation!.galleryCopy!.status = 'cancelled'), 'galleryCopyIncomplete'],
    ['複製失敗', (i) => (i.activation!.galleryCopy!.status = 'failed'), 'galleryCopyIncomplete'],
    ['主密碼不合', (i) => (i.activation!.galleryCopy!.status = 'passwordMismatch'), 'galleryCopyIncomplete'],
    ['有失敗的', (i) => (i.activation!.galleryCopy!.failed = 1), 'galleryCopyIncomplete'],
    ['有大小不合的', (i) => (i.activation!.galleryCopy!.sizeMismatch = ['cat.jpg']), 'galleryCopyIncomplete'],
    ['雲端沒有這台的裝置檔', (i) => (i.listings.sync = []), 'deviceFileMissing'],
    ['/LifeSync/sync/ 不存在', (i) => (i.listings.sync = null), 'deviceFileMissing'],
    ['裝置檔是資料夾', (i) => (i.listings.sync = [{ name: DEVICE_FILE, isDir: true, size: null }]), 'deviceFileMissing'],
    ['裝置檔屬於別組資料', (i) => (i.deviceFileDataSetId = OTHER_DATA_SET), 'deviceFileMissing'],
    ['裝置檔讀不懂', (i) => (i.deviceFileDataSetId = null), 'deviceFileMissing'],
    ['本機沒有 _sync（也就找不到這組資料的存檔點）', (i) => (i.localDataSetId = null), ['deviceFileMissing', 'noSavepoint']],
    ['裝置代號不對', (i) => (i.deviceId = 'xyz'), 'deviceFileMissing'],
    ['沒有存檔點', (i) => (i.listings.savepoints = []), 'noSavepoint'],
    ['存檔點屬於別組資料', (i) => (i.savepointHeaders = [{ name: SAVEPOINT, dataSetId: OTHER_DATA_SET }]), 'noSavepoint'],
    ['檔頭是讀過了，但清單裡沒有那個存檔點', (i) => (i.listings.savepoints = [{ name: OTHER_SAVEPOINT, isDir: false, size: 1 }]), 'noSavepoint'],
    ['存檔點的名稱不合規則', (i) => {
      i.listings.savepoints = [{ name: 'my-savepoint.lsync', isDir: false, size: 1 }];
      i.savepointHeaders = [{ name: 'my-savepoint.lsync', dataSetId: DATA_SET }];
    }, 'noSavepoint'],
  ];
  it.each(cases)('%s → %s', (_label, change, blocker) => {
    const input = okInput();
    change(input);
    const plan = buildCleanupPlan(input, NOW);
    expect(plan.blockers).toEqual([blocker].flat());
    // 擋住時照樣列出會刪哪些（給畫面看），但沒有權杖
    expect(plan.token).toBeNull();
  });

  it('nothingToCopy 也算複製完；別台的存檔點只要是這組資料也算', () => {
    const input = okInput();
    input.activation = { galleryCopy: { at: 1, ok: true, status: 'nothingToCopy', total: 0 } };
    input.listings.savepoints = [{ name: OTHER_SAVEPOINT, isDir: false, size: 1 }];
    input.savepointHeaders = [{ name: OTHER_SAVEPOINT, dataSetId: DATA_SET }];
    expect(buildCleanupPlan(input, NOW).blockers).toEqual([]);
  });

  it('選了不複製舊圖庫（skipped）：不擋清理；伺服器不給大小時舊圖庫全部留著，根目錄的 .dat 和舊版本照樣可以清', () => {
    const input = okInput();
    input.activation = { galleryCopy: { at: ENABLED_AT + 1000, ok: true, status: 'skipped' } };
    // 伺服器不給大小（noSize）：新圖庫裡就算有同名的檔，也確認不了大小
    input.listings.newGallery = [
      { name: 'cat.jpg.e2ee', isDir: false, size: null },
      { name: 'a~23b.jpg.e2ee', isDir: false, size: null },
    ];
    input.listings.legacyGallery = [
      { name: 'cat.jpg.e2ee', isDir: false, size: null },
      { name: 'a#b.jpg.e2ee', isDir: false, size: null },
      { name: 'dog.png.e2ee', isDir: false, size: null },
    ];
    const plan = buildCleanupPlan(input, NOW);
    expect(plan.blockers).toEqual([]);
    expect(plan.galleryCopySkipped).toBe(true);
    expect(plan.items.map((i) => [i.kind, i.path])).toEqual([
      ['oldVersion', '/lifesync_backup_e2ee.prev-20261101-000000Z.dat'],
      ['oldVersion', '/lifesync_backup_e2ee.prev-20261101-000000Z-2.dat'],
      ['oldVersion', '/lifesync_backup_e2ee.prev-20261102-000000Z.dat'],
      ['mainBackup', LEGACY_BACKUP_PATH],
    ]);
    expect(plan.kept).toEqual([
      { path: '/gallery/cat.jpg.e2ee', reason: 'sizeMismatch' },
      { path: '/gallery/a#b.jpg.e2ee', reason: 'sizeMismatch' },
      { path: '/gallery/dog.png.e2ee', reason: 'notInNewGallery' },
    ]);
    // skipped 只放寬圖庫這一項：其他條件照樣擋
    input.listings.savepoints = [];
    expect(buildCleanupPlan(input, NOW).blockers).toEqual(['noSavepoint']);
    input.enabledAt = NOW - 1000;
    expect(buildCleanupPlan(input, NOW).blockers).toEqual(['tooSoon', 'noSavepoint']);
  });

  it('選了不複製舊圖庫、但新圖庫裡有大小一樣的同名檔：那幾張照樣可以清（逐檔核對，和平常一樣）', () => {
    const input = okInput();
    input.activation = { galleryCopy: { at: ENABLED_AT + 1000, ok: true, status: 'skipped' } };
    const plan = buildCleanupPlan(input, NOW);
    expect(plan.blockers).toEqual([]);
    expect(plan.items.filter((i) => i.kind === 'gallery').map((i) => i.path)).toEqual(['/gallery/a#b.jpg.e2ee', '/gallery/cat.jpg.e2ee']);
    // 平常（複製完）的計畫不會標 galleryCopySkipped
    expect(buildCleanupPlan(okInput(), NOW).galleryCopySkipped).toBe(false);
  });

  it('新圖庫本來就有同名、大小不一樣的（F14）：還沒選分開保留時擋；選了之後不擋，那幾張舊圖照樣留著（原因是 keptSeparately）', () => {
    const input = okInput();
    input.listings.legacyGallery = [...input.listings.legacyGallery!, { name: 'dog.png.e2ee', isDir: false, size: 80 }];
    input.listings.newGallery = [...input.listings.newGallery!, { name: 'dog.png.e2ee', isDir: false, size: 33 }];
    input.activation!.galleryCopy = { ...input.activation!.galleryCopy!, existingDiffers: ['dog.png'] };
    expect(buildCleanupPlan(input, NOW).blockers).toEqual(['galleryCopyIncomplete']);

    input.activation!.galleryCopy!.keptSeparately = ['dog.png'];
    const plan = buildCleanupPlan(input, NOW);
    expect(plan.blockers).toEqual([]);
    expect(plan.items.filter((i) => i.kind === 'gallery').map((i) => i.path)).toEqual(['/gallery/a#b.jpg.e2ee', '/gallery/cat.jpg.e2ee']);
    expect(plan.kept).toEqual([{ path: '/gallery/dog.png.e2ee', reason: 'keptSeparately' }]);
    expect(CLEANUP_KEPT_REASON_TEXT.keptSeparately).toContain('分開保留');

    // 大小後來變得一樣（例如手機把那張換回來了）：和平常一樣，確認複製過去了才刪
    input.listings.newGallery = input.listings.newGallery!.map((e) => (e.name === 'dog.png.e2ee' ? { ...e, size: 80 } : e));
    expect(buildCleanupPlan(input, NOW).items.map((i) => i.path)).toContain('/gallery/dog.png.e2ee');
  });

  it('剛好滿 7 天就可以', () => {
    const input = okInput();
    input.enabledAt = NOW - LEGACY_CLEANUP_WAIT_MS;
    expect(buildCleanupPlan(input, NOW).blockers).toEqual([]);
  });
});

describe('buildCleanupPlan：留下哪些', () => {
  it('新圖庫沒有、大小不合、大小不明、名稱不安全、資料夾、不是 .e2ee 的都留著並列出原因', () => {
    const input = okInput();
    input.listings.legacyGallery = [
      { name: 'cat.jpg.e2ee', isDir: false, size: 50 },
      { name: 'dog.png.e2ee', isDir: false, size: 10 },
      { name: 'big.jpg.e2ee', isDir: false, size: 70 },
      { name: 'nosize.jpg.e2ee', isDir: false, size: null },
      { name: 'x%41.jpg.e2ee', isDir: false, size: 5 },
      { name: 'con.e2ee', isDir: false, size: 5 },
      { name: 'trap.jpg.e2ee', isDir: true, size: null },
      { name: 'readme.txt', isDir: false, size: 5 },
      { name: 'cat.jpg.e2ee', isDir: false, size: 50 },
    ];
    input.listings.newGallery = [
      { name: 'cat.jpg.e2ee', isDir: false, size: 50 },
      { name: 'big.jpg.e2ee', isDir: false, size: 71 },
      { name: 'nosize.jpg.e2ee', isDir: false, size: 9 },
      { name: 'x~2541.jpg.e2ee', isDir: false, size: 5 },
      { name: 'trap.jpg.e2ee', isDir: false, size: 3 },
    ];
    input.listings.root = [
      ...input.listings.root,
      { name: 'lifesync_backup_e2ee.dat.tmp', isDir: false, size: 1 },
      { name: 'lifesync_backup_e2ee.prev-20261103-000000Z.dat', isDir: true, size: null },
    ];
    const plan = buildCleanupPlan(input, NOW);
    expect(plan.items.filter((i) => i.kind === 'gallery').map((i) => i.path)).toEqual(['/gallery/cat.jpg.e2ee']);
    expect(plan.kept).toEqual([
      { path: '/gallery/dog.png.e2ee', reason: 'notInNewGallery' },
      { path: '/gallery/big.jpg.e2ee', reason: 'sizeMismatch' },
      { path: '/gallery/nosize.jpg.e2ee', reason: 'sizeMismatch' },
      { path: '/gallery/x%41.jpg.e2ee', reason: 'unsafeName' },
      { path: '/gallery/con.e2ee', reason: 'unsafeName' },
      { path: '/gallery/trap.jpg.e2ee/', reason: 'notTarget' },
      { path: '/gallery/readme.txt', reason: 'notTarget' },
      { path: '/lifesync_backup_e2ee.dat.tmp', reason: 'notTarget' },
      { path: '/lifesync_backup_e2ee.prev-20261103-000000Z.dat/', reason: 'notTarget' },
    ]);
    // 資料夾絕不會變成要刪的項目
    expect(plan.items.some((i) => i.path.endsWith('/') || i.path.includes('trap'))).toBe(false);
  });

  it('/LifeSync/gallery/ 或 /gallery/ 不存在時沒有圖庫檔可刪', () => {
    const a = okInput();
    a.listings.newGallery = null;
    expect(buildCleanupPlan(a, NOW).items.filter((i) => i.kind === 'gallery')).toEqual([]);
    const b = okInput();
    b.listings.legacyGallery = null;
    expect(buildCleanupPlan(b, NOW).kept).toEqual([]);
  });
});

// ── 主程序的動作（連本機測試伺服器）─────────────────────────────────────────

let tmpRoot: string;
let server: MockWebDavServer;
const log: MockRequestEntry[] = [];
let deviceFileBytes: Uint8Array;
let otherDataSetBytes: Uint8Array;
let savepointBytes: Uint8Array;

const davFile = (...segments: string[]) => path.join(server.davDir, ...segments);
const write = (rel: string, content: string | Uint8Array) => {
  const file = davFile(...rel.split('/').filter(Boolean));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
};
const exists = (rel: string) => fs.existsSync(davFile(...rel.split('/').filter(Boolean)));

/** 資料夾底下每個檔的相對路徑 → SHA-256（資料夾也列，值是 'dir'） */
function treeHash(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string, rel: string) => {
    for (const name of fs.readdirSync(d).sort()) {
      const full = path.join(d, name);
      const r = rel ? `${rel}/${name}` : name;
      if (fs.statSync(full).isDirectory()) {
        out[r] = 'dir';
        walk(full, r);
      } else {
        out[r] = crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex');
      }
    }
  };
  walk(dir, '');
  return out;
}

let clock = NOW;
let config: LegacyCleanupConfig | null;
let localSync: { dataSetId?: unknown } | null;

function freshConfig(): LegacyCleanupConfig {
  return {
    connection: { url: server.url, username: MOCK_USERNAME, password: MOCK_PASSWORD },
    deviceId: DEVICE,
    setting: { enabled: true, enabledAt: ENABLED_AT, activation: structuredClone(COPY_DONE) },
  };
}

const makeCleanup = () =>
  createLegacyCleanup({
    getConfig: () => config,
    readLocalSync: () => localSync,
    now: () => clock,
    mode: 'loopback-only',
  });

const yes = () => true;

/** plan 一定要成功、有權杖 */
function tokenOf(result: CleanupPlanResult): string {
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error(result.error);
  expect(result.plan.blockers).toEqual([]);
  expect(result.plan.token).toMatch(/^[0-9a-f]{64}$/);
  return result.plan.token!;
}

function okResult(result: CleanupResult) {
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error(`${result.code} ${result.error}`);
  return result;
}

const deletes = () => log.filter((e) => e.method === 'DELETE');
const writes = () => log.filter((e) => !['PROPFIND', 'GET', 'DELETE'].includes(e.method));

const OLD_V1 = '/lifesync_backup_e2ee.prev-20261101-000000Z.dat';
const OLD_V2 = '/lifesync_backup_e2ee.prev-20261102-000000Z.dat';

beforeAll(async () => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lifesync-legacy-cleanup-'));
  server = await startMockWebDav({ root: tmpRoot, port: 0, onRequest: (e) => log.push(e) });
  [deviceFileBytes, otherDataSetBytes, savepointBytes] = await Promise.all([
    lsyncBytes(DATA_SET, DEVICE),
    lsyncBytes(OTHER_DATA_SET, DEVICE),
    lsyncBytes(DATA_SET, DEVICE),
  ]);
});
afterAll(async () => {
  await server?.close();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});
beforeEach(() => {
  fs.rmSync(server.davDir, { recursive: true, force: true });
  fs.mkdirSync(server.davDir, { recursive: true });
  server.faults.clear();
  // 舊雲端
  write(LEGACY_BACKUP_PATH, 'main old backup');
  write(OLD_V1, 'old version 1');
  write(OLD_V2, 'old version 2!');
  write('/lifesync_backup_e2ee.dat.tmp', 'not ours');
  write('/notes.txt', 'unrelated user file');
  fs.mkdirSync(davFile('lifesync_backup_e2ee.prev-20261103-000000Z.dat'));
  write('/lifesync_backup_e2ee.prev-20261103-000000Z.dat/inside.txt', 'a folder that looks like a version');
  write('/gallery/cat.jpg.e2ee', 'cat-bytes');
  write('/gallery/a#b.jpg.e2ee', 'hash-name-bytes');
  write('/gallery/dog.png.e2ee', 'dog-not-copied');
  write('/gallery/big.jpg.e2ee', 'big-old');
  write('/gallery/x%41.jpg.e2ee', 'percent');
  write('/gallery/readme.txt', 'readme');
  write('/gallery/trap.jpg.e2ee/inner.jpg.e2ee', 'inside a folder named like a file');
  // 新同步
  write('/LifeSync/gallery/cat.jpg.e2ee', 'cat-bytes');
  write('/LifeSync/gallery/a~23b.jpg.e2ee', 'hash-name-bytes');
  write('/LifeSync/gallery/big.jpg.e2ee', 'big-new-different');
  write('/LifeSync/gallery/x~2541.jpg.e2ee', 'percent');
  write('/LifeSync/gallery/trap.jpg.e2ee', 'xyz');
  write(`/LifeSync/sync/${DEVICE_FILE}`, deviceFileBytes);
  write(`/LifeSync/savepoints/${SAVEPOINT}`, savepointBytes);
  clock = NOW;
  config = freshConfig();
  localSync = { dataSetId: DATA_SET };
  log.length = 0;
});

const EXPECTED_DELETES = ['/gallery/a#b.jpg.e2ee', '/gallery/cat.jpg.e2ee', OLD_V1, OLD_V2, LEGACY_BACKUP_PATH];

describe('createLegacyCleanup：整個流程', () => {
  it('只刪驗證過的檔案，一次一個、照順序；/gallery/ 資料夾還在，/LifeSync/ 一個位元組都沒變', async () => {
    const before = treeHash(davFile('LifeSync'));
    const cleanup = makeCleanup();
    const planned = await cleanup.plan();
    const token = tokenOf(planned);
    if (!planned.ok) return;
    expect(planned.plan.items.map((i) => i.path)).toEqual(EXPECTED_DELETES);
    expect(planned.plan.kept.map((k) => [k.path, k.reason])).toEqual([
      ['/gallery/big.jpg.e2ee', 'sizeMismatch'],
      ['/gallery/dog.png.e2ee', 'notInNewGallery'],
      ['/gallery/readme.txt', 'notTarget'],
      ['/gallery/trap.jpg.e2ee/', 'notTarget'],
      ['/gallery/x%41.jpg.e2ee', 'unsafeName'],
      ['/lifesync_backup_e2ee.dat.tmp', 'notTarget'],
      ['/lifesync_backup_e2ee.prev-20261103-000000Z.dat/', 'notTarget'],
    ]);
    // plan 只讀不寫
    expect(deletes()).toEqual([]);
    expect(writes()).toEqual([]);

    log.length = 0;
    const result = okResult(await cleanup.execute(token, yes));
    expect(result.status).toBe('done');
    expect(result.deleted).toEqual(EXPECTED_DELETES);
    expect(result.skipped).toEqual([]);
    expect(result.failed).toEqual([]);

    // 請求紀錄：只有這幾個檔案的 DELETE（照順序，每個刪之前都存在），沒有任何資料夾的 DELETE，也沒有寫入
    expect(deletes().map((e) => e.path)).toEqual(EXPECTED_DELETES);
    expect(deletes().every((e) => e.targetExisted && e.status === 204)).toBe(true);
    expect(log.some((e) => e.method === 'DELETE' && (e.path === '/gallery' || e.path === '/' || e.path.startsWith('/LifeSync')))).toBe(false);
    expect(writes()).toEqual([]);
    // 主備份是最後一個 DELETE
    expect(deletes().at(-1)!.path).toBe(LEGACY_BACKUP_PATH);

    // 雲端上的結果
    for (const p of EXPECTED_DELETES) expect(exists(p), p).toBe(false);
    for (const p of [
      '/gallery',
      '/gallery/dog.png.e2ee',
      '/gallery/big.jpg.e2ee',
      '/gallery/x%41.jpg.e2ee',
      '/gallery/readme.txt',
      '/gallery/trap.jpg.e2ee/inner.jpg.e2ee',
      '/lifesync_backup_e2ee.dat.tmp',
      '/lifesync_backup_e2ee.prev-20261103-000000Z.dat/inside.txt',
      '/notes.txt',
    ]) {
      expect(exists(p), p).toBe(true);
    }
    expect(treeHash(davFile('LifeSync'))).toEqual(before);
  });

  it('再跑一次什麼都不刪（沒有東西可刪時沒有權杖）', async () => {
    const cleanup = makeCleanup();
    okResult(await cleanup.execute(tokenOf(await cleanup.plan()), yes));
    log.length = 0;
    const again = await cleanup.plan();
    expect(again.ok).toBe(true);
    if (!again.ok) return;
    expect(again.plan.blockers).toEqual([]);
    expect(again.plan.items).toEqual([]);
    expect(again.plan.token).toBeNull();
    expect(again.plan.totalBytes).toBe(0);
    expect(deletes()).toEqual([]);
    // 沒有權杖可以用
    const refused = await cleanup.execute('0'.repeat(64), yes);
    expect(refused).toMatchObject({ ok: false, code: 'TOKEN_INVALID' });
    expect(deletes()).toEqual([]);
  });

  it('中途刪失敗就停：後面的不刪，主備份一定還在', async () => {
    server.faults.add({ method: 'DELETE', path: OLD_V2, action: { type: 'status', status: 500 } });
    const cleanup = makeCleanup();
    const result = okResult(await cleanup.execute(tokenOf(await cleanup.plan()), yes));
    expect(result.status).toBe('partial');
    expect(result.deleted).toEqual(['/gallery/a#b.jpg.e2ee', '/gallery/cat.jpg.e2ee', OLD_V1]);
    expect(result.failed).toEqual([expect.objectContaining({ path: OLD_V2, code: 'SERVER_ERROR' })]);
    expect(exists(LEGACY_BACKUP_PATH)).toBe(true);
    expect(exists(OLD_V2)).toBe(true);
    expect(deletes().map((e) => e.path)).not.toContain(LEGACY_BACKUP_PATH);
  });

  it('第一個就失敗（伺服器回 207 部分失敗也算失敗）時什麼都沒刪', async () => {
    server.faults.add({ method: 'DELETE', action: { type: 'status', status: 207 }, times: 1 });
    const cleanup = makeCleanup();
    const result = okResult(await cleanup.execute(tokenOf(await cleanup.plan()), yes));
    expect(result.status).toBe('partial');
    expect(result.deleted).toEqual([]);
    expect(result.failed).toEqual([expect.objectContaining({ path: '/gallery/a#b.jpg.e2ee', code: 'PARTIAL_FAILURE' })]);
    expect(deletes()).toHaveLength(1);
    for (const p of EXPECTED_DELETES) expect(exists(p), p).toBe(true);
  });

  it('刪之前查詢失敗（連不上）也停下來，主備份還在', async () => {
    server.faults.add({ method: 'PROPFIND', path: OLD_V1, action: { type: 'status', status: 503 } });
    const cleanup = makeCleanup();
    // plan 不會單獨查 OLD_V1（只列根目錄），所以 plan 照樣成功
    const result = okResult(await cleanup.execute(tokenOf(await cleanup.plan()), yes));
    expect(result.status).toBe('partial');
    expect(result.failed.map((f) => f.path)).toEqual([OLD_V1]);
    expect(exists(LEGACY_BACKUP_PATH)).toBe(true);
    expect(deletes().map((e) => e.path)).toEqual(['/gallery/a#b.jpg.e2ee', '/gallery/cat.jpg.e2ee']);
  });

  it('每個圖庫檔刪之前才再查一次新圖庫那份：就在那之前變了大小 → 不刪；每個請求都用新的單一連線用戶端', async () => {
    let clients = 0;
    const cleanup = createLegacyCleanup({
      getConfig: () => config,
      readLocalSync: () => localSync,
      now: () => clock,
      mode: 'loopback-only',
      clientFactory: (url, credentials) => {
        clients += 1;
        const client = createSyncDavClient(url, credentials, 'loopback-only');
        const original = client.customRequest.bind(client);
        client.customRequest = (p, options) => {
          const headers = (options.headers ?? {}) as Record<string, string>;
          // 模擬「重新算完計畫之後、刪 cat 之前」新圖庫那份被換掉
          if (options.method === 'PROPFIND' && headers.Depth === '0' && String(options.url).endsWith('/LifeSync/gallery/cat.jpg.e2ee')) {
            write('/LifeSync/gallery/cat.jpg.e2ee', 'cat-bytes-but-longer');
          }
          return original(p, options);
        };
        return client;
      },
    });
    const result = okResult(await cleanup.execute(tokenOf(await cleanup.plan()), yes));
    expect(result.skipped).toEqual([{ path: '/gallery/cat.jpg.e2ee', reason: CLEANUP_SKIP_REASONS.newCopySizeMismatch }]);
    expect(result.deleted).toEqual(EXPECTED_DELETES.filter((p) => p !== '/gallery/cat.jpg.e2ee'));
    expect(result.status).toBe('partial');
    expect(exists('/gallery/cat.jpg.e2ee')).toBe(true);
    expect(clients).toBe(log.length);
  });

  /** 伺服器的 PROPFIND 回應拿掉某些屬性（模擬不給大小、不給 ETag、不給最後修改時間的伺服器） */
  const cleanupWithout = (props: readonly string[]) =>
    createLegacyCleanup({
      getConfig: () => config,
      readLocalSync: () => localSync,
      now: () => clock,
      mode: 'loopback-only',
      clientFactory: (url, credentials) => {
        const client = createSyncDavClient(url, credentials, 'loopback-only');
        const original = client.customRequest.bind(client);
        client.customRequest = async (p, options) => {
          const response = await original(p, options);
          if (options.method !== 'PROPFIND') return response;
          let xml = await response.text();
          for (const prop of props) xml = xml.replace(new RegExp(`<d:${prop}>[^<]*</d:${prop}>`, 'g'), '');
          const headers: Record<string, string> = {};
          response.headers.forEach((value, key) => {
            headers[key] = value;
          });
          // 用戶端只用 status、headers.get、text()，全域的 Response 就夠用
          return new Response(xml, { status: response.status, headers }) as unknown as typeof response;
        };
        return client;
      },
    });

  it('伺服器不給大小：根目錄的檔計畫裡大小是 0，刪之前改比 ETag；計畫之後被改過的不刪，沒改過的照刪', async () => {
    const cleanup = cleanupWithout(['getcontentlength']);
    const planned = await cleanup.plan();
    const token = tokenOf(planned);
    if (!planned.ok) return;
    // 不給大小：圖庫檔確認不了，全部留著；根目錄的檔大小記 0
    expect(planned.plan.items.map((i) => [i.path, i.size])).toEqual([
      [OLD_V1, 0],
      [OLD_V2, 0],
      [LEGACY_BACKUP_PATH, 0],
    ]);
    // 計畫之後，主備份又被舊版上傳了一次（內容變了）
    write(LEGACY_BACKUP_PATH, 'a newer old-style upload, longer');
    log.length = 0;
    const result = okResult(await cleanup.execute(token, yes));
    expect(result.deleted).toEqual([OLD_V1, OLD_V2]);
    expect(result.skipped).toEqual([{ path: LEGACY_BACKUP_PATH, reason: CLEANUP_SKIP_REASONS.changedSincePlan }]);
    expect(result.status).toBe('partial');
    expect(exists(LEGACY_BACKUP_PATH)).toBe(true);
    expect(deletes().map((e) => e.path)).toEqual([OLD_V1, OLD_V2]);
  });

  it('伺服器不給大小也不給 ETag：改比最後修改時間；計畫之後改過的不刪', async () => {
    const cleanup = cleanupWithout(['getcontentlength', 'getetag']);
    const token = tokenOf(await cleanup.plan());
    // 舊版 1 被換掉（修改時間不同）；其他的沒動
    const file = davFile(...OLD_V1.split('/').filter(Boolean));
    fs.writeFileSync(file, 'replaced');
    const later = new Date(Date.UTC(2026, 10, 20, 1, 2, 3));
    fs.utimesSync(file, later, later);
    const result = okResult(await cleanup.execute(token, yes));
    expect(result.deleted).toEqual([OLD_V2, LEGACY_BACKUP_PATH]);
    expect(result.skipped).toEqual([{ path: OLD_V1, reason: CLEANUP_SKIP_REASONS.changedSincePlan }]);
    expect(exists(OLD_V1)).toBe(true);
  });

  it('大小、ETag、最後修改時間都不給：確認不了有沒有被改過，一個都不刪（unverifiable），主備份留著', async () => {
    const cleanup = cleanupWithout(['getcontentlength', 'getetag', 'getlastmodified']);
    const token = tokenOf(await cleanup.plan());
    log.length = 0;
    const result = okResult(await cleanup.execute(token, yes));
    expect(result.deleted).toEqual([]);
    expect(result.skipped).toEqual([OLD_V1, OLD_V2, LEGACY_BACKUP_PATH].map((p) => ({ path: p, reason: CLEANUP_SKIP_REASONS.unverifiable })));
    expect(result.status).toBe('partial');
    expect(deletes()).toEqual([]);
    for (const p of [OLD_V1, OLD_V2, LEGACY_BACKUP_PATH]) expect(exists(p), p).toBe(true);
    expect(cleanupSkipReasonText(CLEANUP_SKIP_REASONS.unverifiable)).toContain('先留著');
  });

  it('按取消（或確認視窗出錯）什麼都不刪，權杖也作廢', async () => {
    const cleanup = makeCleanup();
    const token = tokenOf(await cleanup.plan());
    log.length = 0;
    expect(okResult(await cleanup.execute(token, () => false)).status).toBe('cancelled');
    expect(log).toEqual([]);
    expect(await cleanup.execute(token, yes)).toMatchObject({ ok: false, code: 'TOKEN_INVALID' });

    const token2 = tokenOf(await cleanup.plan());
    log.length = 0;
    const thrown = okResult(
      await cleanup.execute(token2, () => {
        throw new Error('dialog failed');
      }),
    );
    expect(thrown).toEqual({ ok: true, status: 'cancelled', deleted: [], skipped: [], failed: [] });
    // 不是明確的 true 也算取消
    const token3 = tokenOf(await cleanup.plan());
    expect(okResult(await cleanup.execute(token3, () => 'yes' as unknown as boolean)).status).toBe('cancelled');
    expect(deletes()).toEqual([]);
    for (const p of EXPECTED_DELETES) expect(exists(p), p).toBe(true);
  });

  it('過期、用過、亂填、被新計畫取代的權杖都不收', async () => {
    const cleanup = makeCleanup();
    const token = tokenOf(await cleanup.plan());
    clock = NOW + LEGACY_CLEANUP_TOKEN_TTL_MS + 1;
    expect(await cleanup.execute(token, yes)).toMatchObject({ ok: false, code: 'TOKEN_EXPIRED' });
    // 過期的也作廢了
    clock = NOW;
    expect(await cleanup.execute(token, yes)).toMatchObject({ ok: false, code: 'TOKEN_INVALID' });

    const first = tokenOf(await cleanup.plan());
    const second = tokenOf(await cleanup.plan());
    expect(second).not.toBe(first);
    expect(await cleanup.execute(first, yes)).toMatchObject({ ok: false, code: 'TOKEN_INVALID' });
    expect(await cleanup.execute(undefined, yes)).toMatchObject({ ok: false, code: 'TOKEN_INVALID' });
    expect(await cleanup.execute(second.slice(0, 10), yes)).toMatchObject({ ok: false, code: 'TOKEN_INVALID' });
    // 亂填的不會讓有效的作廢
    okResult(await cleanup.execute(second, yes));
    // 用過了
    expect(await cleanup.execute(second, yes)).toMatchObject({ ok: false, code: 'TOKEN_INVALID' });
  });

  it('剛好 10 分鐘還有效；換了雲端設定就不算數', async () => {
    const cleanup = makeCleanup();
    const token = tokenOf(await cleanup.plan());
    config = { ...freshConfig(), connection: { ...freshConfig().connection, username: 'someone-else' } };
    expect(await cleanup.execute(token, yes)).toMatchObject({ ok: false, code: 'TOKEN_INVALID' });
    config = freshConfig();
    const token2 = tokenOf(await cleanup.plan());
    clock = NOW + LEGACY_CLEANUP_TOKEN_TTL_MS;
    expect(okResult(await cleanup.execute(token2, yes)).status).toBe('done');
  });

  it('同時按兩次：第二次回 BUSY', async () => {
    const cleanup = makeCleanup();
    const token = tokenOf(await cleanup.plan());
    let release!: (v: boolean) => void;
    const gate = new Promise<boolean>((resolve) => (release = resolve));
    const running = cleanup.execute(token, () => gate);
    expect(await cleanup.execute(token, yes)).toMatchObject({ ok: false, code: 'BUSY' });
    expect(await cleanup.plan()).toMatchObject({ ok: false, code: 'BUSY' });
    release(true);
    expect(okResult(await running).status).toBe('done');
  });

  it('計畫之後雲端變了：新圖庫那份不見了、主備份被別台用舊版重新上傳 → 那些不刪', async () => {
    const cleanup = makeCleanup();
    const token = tokenOf(await cleanup.plan());
    fs.rmSync(davFile('LifeSync', 'gallery', 'cat.jpg.e2ee'));
    write(LEGACY_BACKUP_PATH, 'a newer old-style upload, longer');
    fs.rmSync(davFile(...OLD_V1.split('/').filter(Boolean)));
    const result = okResult(await cleanup.execute(token, yes));
    expect(result.deleted).toEqual(['/gallery/a#b.jpg.e2ee', OLD_V2]);
    expect(result.skipped).toEqual(
      expect.arrayContaining([
        { path: '/gallery/cat.jpg.e2ee', reason: CLEANUP_SKIP_REASONS.noLongerAllowed },
        { path: OLD_V1, reason: CLEANUP_SKIP_REASONS.alreadyGone },
        { path: LEGACY_BACKUP_PATH, reason: CLEANUP_SKIP_REASONS.changedSincePlan },
      ]),
    );
    expect(result.status).toBe('partial');
    expect(exists('/gallery/cat.jpg.e2ee')).toBe(true);
    expect(exists(LEGACY_BACKUP_PATH)).toBe(true);
    expect(deletes().map((e) => e.path)).toEqual(['/gallery/a#b.jpg.e2ee', OLD_V2]);
  });

  it('重新算計畫時條件不再滿足（裝置檔不見了）→ BLOCKED，什麼都不刪', async () => {
    const cleanup = makeCleanup();
    const token = tokenOf(await cleanup.plan());
    fs.rmSync(davFile('LifeSync', 'sync', DEVICE_FILE));
    expect(await cleanup.execute(token, yes)).toMatchObject({ ok: false, code: 'BLOCKED' });
    expect(deletes()).toEqual([]);
  });

  it('伺服器要轉址時不跟（REDIRECT），什麼都不刪', async () => {
    server.faults.add({ method: 'PROPFIND', path: '/gallery', action: { type: 'redirect', location: 'http://127.0.0.1:1/elsewhere/' } });
    const result = await makeCleanup().plan();
    expect(result).toMatchObject({ ok: false, code: 'REDIRECT' });
    expect(deletes()).toEqual([]);
  });
});

describe('createLegacyCleanup：條件（連本機測試伺服器）', () => {
  const blockersOf = async () => {
    const result = await makeCleanup().plan();
    expect(result.ok).toBe(true);
    if (!result.ok) return [];
    if (result.plan.blockers.length > 0) expect(result.plan.token).toBeNull();
    return result.plan.blockers;
  };

  it('啟用不到 7 天', async () => {
    config!.setting!.enabledAt = NOW - LEGACY_CLEANUP_WAIT_MS + 60_000;
    expect(await blockersOf()).toEqual(['tooSoon']);
  });

  it('舊圖庫還沒複製完', async () => {
    config!.setting!.activation = { galleryCopy: { at: 1, ok: false, status: 'done', failed: 2 } };
    expect(await blockersOf()).toEqual(['galleryCopyIncomplete']);
  });

  it('選了不複製舊圖庫（skipped）、新圖庫裡一張都沒有：只刪舊版本和主備份，/gallery/ 裡的檔全部留著', async () => {
    config!.setting!.activation = { galleryCopy: { at: ENABLED_AT + 1000, ok: true, status: 'skipped' } };
    fs.rmSync(davFile('LifeSync', 'gallery'), { recursive: true, force: true });
    const legacyBefore = treeHash(davFile('gallery'));
    const cleanup = makeCleanup();
    const planned = await cleanup.plan();
    const token = tokenOf(planned);
    if (!planned.ok) return;
    expect(planned.plan.galleryCopySkipped).toBe(true);
    expect(planned.plan.items.map((i) => i.path)).toEqual([OLD_V1, OLD_V2, LEGACY_BACKUP_PATH]);
    expect(planned.plan.kept.filter((k) => k.reason === 'notInNewGallery').map((k) => k.path)).toEqual([
      '/gallery/a#b.jpg.e2ee',
      '/gallery/big.jpg.e2ee',
      '/gallery/cat.jpg.e2ee',
      '/gallery/dog.png.e2ee',
    ]);
    const result = okResult(await cleanup.execute(token, yes));
    expect(result.status).toBe('done');
    expect(result.deleted).toEqual([OLD_V1, OLD_V2, LEGACY_BACKUP_PATH]);
    expect(deletes().map((e) => e.path)).toEqual([OLD_V1, OLD_V2, LEGACY_BACKUP_PATH]);
    expect(treeHash(davFile('gallery'))).toEqual(legacyBefore);
  });

  it('雲端上這台的裝置檔屬於另一組資料', async () => {
    write(`/LifeSync/sync/${DEVICE_FILE}`, otherDataSetBytes);
    expect(await blockersOf()).toEqual(['deviceFileMissing']);
  });

  it('裝置檔壞了（讀不懂檔頭）', async () => {
    write(`/LifeSync/sync/${DEVICE_FILE}`, 'not an lsync file');
    expect(await blockersOf()).toEqual(['deviceFileMissing']);
  });

  it('本機資料組代號不同或沒有', async () => {
    localSync = { dataSetId: OTHER_DATA_SET };
    expect(await blockersOf()).toEqual(['deviceFileMissing', 'noSavepoint']);
    localSync = null;
    expect(await blockersOf()).toEqual(['deviceFileMissing', 'noSavepoint']);
  });

  it('沒有存檔點、或存檔點都是別組資料的', async () => {
    fs.rmSync(davFile('LifeSync', 'savepoints', SAVEPOINT));
    expect(await blockersOf()).toEqual(['noSavepoint']);
    write(`/LifeSync/savepoints/${OTHER_SAVEPOINT}`, otherDataSetBytes);
    expect(await blockersOf()).toEqual(['noSavepoint']);
    // 別台存的、但屬於這組資料的也算
    write(`/LifeSync/savepoints/20261117-000000Z-${OTHER_DEVICE}.auto.lsync`, savepointBytes);
    expect(await blockersOf()).toEqual([]);
  });

  it('新同步沒開：開關檔 enabled 是 false 時列出 newSyncOff；沒有設定時回 NEW_SYNC_DISABLED', async () => {
    config!.setting!.enabled = false;
    expect(await blockersOf()).toEqual(['newSyncOff']);
    config = null;
    const cleanup = makeCleanup();
    expect(await cleanup.plan()).toMatchObject({ ok: false, code: 'NEW_SYNC_DISABLED' });
    expect(await cleanup.execute('x', yes)).toMatchObject({ ok: false, code: 'TOKEN_INVALID' });
    expect(deletes()).toEqual([]);
  });
});

describe('sync-dav 照樣碰不到根目錄和 /gallery/（迴歸測試）', () => {
  const enabled = { enabled: true, mode: 'loopback-only' as const };
  const connection = () => ({ url: server.url, username: MOCK_USERNAME, password: MOCK_PASSWORD });
  it.each([
    ['list', '/'],
    ['list', '/gallery/'],
    ['stat', '/lifesync_backup_e2ee.dat'],
    ['get', '/lifesync_backup_e2ee.dat'],
    ['delete', '/'],
    ['delete', '/gallery/'],
    ['delete', '/gallery'],
    ['delete', '/gallery/cat.jpg.e2ee'],
    ['delete', '/lifesync_backup_e2ee.dat'],
    ['delete', OLD_V1],
    ['delete', '/LifeSync/../lifesync_backup_e2ee.dat'],
    ['delete', '/LifeSync/'],
  ])('%s %s → PATH_NOT_ALLOWED，伺服器一個請求都沒收到', async (op, p) => {
    const result = await performSyncDav({ connection: connection(), op, path: p }, enabled);
    expect(result).toMatchObject({ ok: false, error: { code: 'PATH_NOT_ALLOWED' } });
    expect(log).toEqual([]);
    expect(exists('/gallery/cat.jpg.e2ee')).toBe(true);
    expect(exists(LEGACY_BACKUP_PATH)).toBe(true);
  });
});
