import { describe, it, expect } from 'vitest';
import {
  GALLERY_DIR,
  LIFESYNC_DIR,
  MAX_AUTO_SAVEPOINTS,
  MAX_MANUAL_SAVEPOINTS,
  SAVEPOINTS_DIR,
  SYNC_DIR,
  VERSIONS_DIR,
  deviceFileName,
  deviceFilePath,
  galleryFilePath,
  galleryTempPath,
  latestVersionOf,
  listSavepoints,
  manualSavepointsLeft,
  nextSavepointFileName,
  nextVersionFileName,
  parseGalleryDirName,
  parseSavepointFileName,
  parseSyncDirName,
  parseVersionFileName,
  probeFilePath,
  savepointFileName,
  savepointFilePath,
  selectAutoSavepointsToPrune,
  selectVersionsToKeep,
  selectVersionsToPrune,
  tempFilePath,
  versionFileName,
  versionFilePath,
} from '../src/sync/cloudLayout.ts';
import type { SavepointKind } from '../src/sync/cloudLayout.ts';
import { PROTECTED_SYNC_DAV_FOLDERS, SYNC_DAV_ROOT, isProtectedSyncDavFolder, normalizeSyncDavPath } from '../src/shared/syncDav.ts';
import { galleryCloudName } from '../src/shared/galleryNames.ts';
import { createRng } from './syncRandom.ts';

const A = 'a1b2c3d4e5f6';
const B = '0123456789ab';
const NOW = Date.UTC(2026, 10, 24, 15, 30, 0); // 2026-11-24 15:30 UTC
const DAY = 24 * 60 * 60 * 1000;

const v = (device: string, ms: number, n = 1) => versionFileName(device, new Date(ms), n);

describe('雲端路徑與檔名', () => {
  it('每台裝置的檔案、暫存檔、探測檔、舊版', () => {
    expect(LIFESYNC_DIR).toBe('/LifeSync/');
    expect(SYNC_DIR).toBe('/LifeSync/sync/');
    expect(VERSIONS_DIR).toBe('/LifeSync/sync/versions/');
    expect(deviceFileName(A)).toBe('a1b2c3d4e5f6.lsync');
    expect(deviceFilePath(A)).toBe('/LifeSync/sync/a1b2c3d4e5f6.lsync');
    expect(tempFilePath(A)).toBe('/LifeSync/sync/a1b2c3d4e5f6.lsync.tmp');
    expect(probeFilePath(A)).toBe('/LifeSync/sync/a1b2c3d4e5f6.probe');
    expect(versionFileName(A, new Date(Date.UTC(2026, 10, 20, 1, 41, 12)))).toBe('a1b2c3d4e5f6.prev-20261120-014112Z.lsync');
    expect(versionFileName(A, new Date(Date.UTC(2026, 10, 20, 1, 41, 12)), 3)).toBe('a1b2c3d4e5f6.prev-20261120-014112Z-3.lsync');
    expect(versionFilePath('x.lsync')).toBe('/LifeSync/sync/versions/x.lsync');
    expect(SAVEPOINTS_DIR).toBe('/LifeSync/savepoints/');
    expect(GALLERY_DIR).toBe('/LifeSync/gallery/');
  });

  it('每個資料夾都在路徑檢查准許的範圍內，而且都是受保護的資料夾（和 src/shared/syncDav.ts 一致）', () => {
    expect(LIFESYNC_DIR).toBe(SYNC_DAV_ROOT);
    const dirs = [LIFESYNC_DIR, SYNC_DIR, VERSIONS_DIR, SAVEPOINTS_DIR, GALLERY_DIR];
    expect([...PROTECTED_SYNC_DAV_FOLDERS].sort()).toEqual([...dirs].sort());
    for (const dir of dirs) {
      expect(normalizeSyncDavPath(dir)).toBe(dir);
      expect(isProtectedSyncDavFolder(dir)).toBe(true);
    }
    const files = [
      deviceFilePath(A),
      tempFilePath(A),
      probeFilePath(A),
      versionFilePath(versionFileName(A, new Date(NOW), 2)),
      savepointFilePath(savepointFileName(A, new Date(NOW), 'manual', 3)),
      savepointFilePath(savepointFileName(A, new Date(NOW), 'auto')),
    ];
    for (const file of files) {
      expect(normalizeSyncDavPath(file)).toBe(file);
      expect(isProtectedSyncDavFolder(file)).toBe(false);
    }
  });

  it('裝置代號不合規則時丟錯（不會組出跑出資料夾的路徑）', () => {
    for (const bad of ['../etc', 'A1B2C3D4E5F6', '', 'a1b2c3d4e5f6/x']) {
      expect(() => deviceFilePath(bad)).toThrow(RangeError);
      expect(() => probeFilePath(bad)).toThrow(RangeError);
      expect(() => versionFileName(bad, new Date(NOW))).toThrow(RangeError);
    }
    expect(() => versionFileName(A, new Date(NaN))).toThrow(RangeError);
    expect(() => versionFileName(A, new Date(NOW), 0)).toThrow(RangeError);
  });

  it('認得 /LifeSync/sync/ 裡的檔名，其他的不認', () => {
    expect(parseSyncDirName('a1b2c3d4e5f6.lsync')).toEqual({ kind: 'device', deviceId: A });
    expect(parseSyncDirName('a1b2c3d4e5f6.lsync.tmp')).toEqual({ kind: 'temp', deviceId: A });
    expect(parseSyncDirName('a1b2c3d4e5f6.probe')).toEqual({ kind: 'probe', deviceId: A });
    for (const other of ['versions', 'A1B2C3D4E5F6.lsync', 'a1b2c3d4e5f6.LSYNC', 'abc.lsync', 'a1b2c3d4e5f6.lsync.bak', 'lifesync_backup_e2ee.dat']) {
      expect(parseSyncDirName(other)).toBeNull();
    }
  });

  it('解析舊版檔名；不符合規則或日期不存在的不認', () => {
    const ms = Date.UTC(2026, 10, 20, 1, 41, 12);
    expect(parseVersionFileName(v(A, ms, 2))).toEqual({
      name: 'a1b2c3d4e5f6.prev-20261120-014112Z-2.lsync',
      deviceId: A,
      stamp: '20261120-014112',
      n: 2,
      time: ms,
    });
    for (const bad of [
      'a1b2c3d4e5f6.prev-20261320-014112Z.lsync',
      'a1b2c3d4e5f6.prev-20261131-014112Z.lsync',
      'a1b2c3d4e5f6.prev-20261120-246000Z.lsync',
      'a1b2c3d4e5f6.prev-20261120-014112Z-1.lsync',
      'a1b2c3d4e5f6.prev-20261120-014112.lsync',
      'a1b2c3d4e5f6.lsync',
      'lifesync_backup_e2ee.prev-20261120-014112Z.dat',
    ]) {
      expect(parseVersionFileName(bad)).toBeNull();
    }
  });

  it('nextVersionFileName：同一秒已經有了就加 -2、-3', () => {
    const at = new Date(NOW);
    expect(nextVersionFileName(A, at, [])).toBe(v(A, NOW));
    expect(nextVersionFileName(A, at, [v(A, NOW)])).toBe(v(A, NOW, 2));
    expect(nextVersionFileName(A, at, [v(A, NOW), v(A, NOW, 2)])).toBe(v(A, NOW, 3));
  });

  it('latestVersionOf：只看這台的，照（時間, 序號）', () => {
    const names = [v(A, NOW - DAY), v(A, NOW - 1000, 2), v(A, NOW - 1000), v(B, NOW), 'junk'];
    expect(latestVersionOf(names, A)?.name).toBe(v(A, NOW - 1000, 2));
    expect(latestVersionOf(names, B)?.name).toBe(v(B, NOW));
    expect(latestVersionOf(names, 'ffffffffffff')).toBeNull();
  });
});

describe('selectVersionsToKeep（最新 5 份 + 最近 14 天每天最後一份）', () => {
  it('5 份以內全部保留', () => {
    const names = [0, 1, 2, 3, 4].map((i) => v(A, NOW - i * 60_000));
    expect(selectVersionsToKeep(names, NOW)).toEqual(names);
    expect(selectVersionsToPrune(names, NOW)).toEqual([]);
  });

  it('同一天很多份：保留最新 5 份（當天最後一份就在裡面）', () => {
    const names = Array.from({ length: 12 }, (_, i) => v(A, NOW - i * 60_000));
    expect(selectVersionsToKeep(names, NOW)).toEqual(names.slice(0, 5));
    expect(selectVersionsToPrune(names, NOW)).toEqual(names.slice(5));
  });

  it('每天最後一份保留 14 天（含今天），第 15 天以前的只靠「最新 5 份」', () => {
    // 今天 10 份，之前 20 天每天 3 份（每天 01:00、12:00、23:00 UTC）
    const today = Array.from({ length: 10 }, (_, i) => v(A, NOW - i * 60_000));
    const midnight = Math.floor(NOW / DAY) * DAY;
    const earlier: string[][] = [];
    for (let d = 1; d <= 20; d++) {
      const base = midnight - d * DAY;
      earlier.push([v(A, base + 1 * 3600_000), v(A, base + 12 * 3600_000), v(A, base + 23 * 3600_000)]);
    }
    const names = [...today, ...earlier.flat()];
    const keep = new Set(selectVersionsToKeep(names, NOW));
    const expected = new Set([...today.slice(0, 5), ...earlier.slice(0, 13).map((day) => day[2])]);
    expect(keep).toEqual(expected);
    const prune = selectVersionsToPrune(names, NOW);
    expect(prune.length + keep.size).toBe(names.length);
    expect(prune.some((n) => keep.has(n))).toBe(false);
  });

  it('UTC 日界線：23:59:59 和隔天 00:00:00 是不同天', () => {
    const midnight = Math.floor(NOW / DAY) * DAY;
    const lateYesterday = v(A, midnight - 1000);
    const earlyYesterday = v(A, midnight - DAY + 1000);
    const recent = Array.from({ length: 5 }, (_, i) => v(A, NOW - i * 1000));
    const keep = selectVersionsToKeep([...recent, lateYesterday, earlyYesterday], NOW);
    expect(keep).toContain(lateYesterday);
    expect(keep).not.toContain(earlyYesterday);
  });

  it('每台裝置各自算；不符合命名規則的檔案不保留也不刪', () => {
    const aNames = Array.from({ length: 8 }, (_, i) => v(A, NOW - i * 1000));
    const bNames = Array.from({ length: 3 }, (_, i) => v(B, NOW - i * 1000));
    const junk = ['notes.txt', 'lifesync_backup_e2ee.prev-20261120-014112Z.dat'];
    const names = [...junk, ...aNames, ...bNames];
    expect(selectVersionsToKeep(names, NOW)).toEqual([...aNames.slice(0, 5), ...bNames]);
    expect(selectVersionsToPrune(names, NOW)).toEqual(aNames.slice(5));
  });

  it('同一秒的 -2、-3 照序號排新舊', () => {
    const names = [v(A, NOW, 1), v(A, NOW, 2), v(A, NOW, 3), ...[1, 2, 3, 4].map((i) => v(A, NOW - i * 1000))];
    expect(selectVersionsToPrune(names, new Date(NOW))).toEqual([v(A, NOW - 3000), v(A, NOW - 4000)]);
  });

  it('隨機測試：保留的數量合理、順序不影響結果、重複執行不再刪', () => {
    const rng = createRng(11);
    for (let round = 0; round < 300; round++) {
      const names = [...new Set(Array.from({ length: rng.int(60) }, () => v(rng.pick([A, B]), NOW - rng.int(40 * DAY), 1 + rng.int(2))))];
      const keep = selectVersionsToKeep(names, NOW);
      const keepShuffled = selectVersionsToKeep(rng.shuffle(names), NOW);
      expect(new Set(keepShuffled)).toEqual(new Set(keep));
      for (const dev of [A, B]) {
        const own = names.filter((n) => n.startsWith(dev));
        const ownKept = keep.filter((n) => n.startsWith(dev));
        expect(ownKept.length).toBeLessThanOrEqual(5 + 14);
        expect(ownKept.length).toBeGreaterThanOrEqual(Math.min(5, own.length));
      }
      expect(selectVersionsToPrune(keep, NOW)).toEqual([]);
    }
  });
});

const sp = (device: string, ms: number, kind: SavepointKind, n = 1) => savepointFileName(device, new Date(ms), kind, n);

describe('存檔點（/LifeSync/savepoints/）', () => {
  it('檔名：時間在前，手動是 .lsync、自動是 .auto.lsync；名稱不在檔名裡', () => {
    const at = new Date(Date.UTC(2026, 10, 24, 15, 30, 0));
    expect(savepointFileName(A, at, 'manual')).toBe('20261124-153000Z-a1b2c3d4e5f6.lsync');
    expect(savepointFileName(A, at, 'manual', 2)).toBe('20261124-153000Z-a1b2c3d4e5f6-2.lsync');
    expect(savepointFileName(A, at, 'auto')).toBe('20261124-153000Z-a1b2c3d4e5f6.auto.lsync');
    expect(savepointFileName(A, at, 'auto', 3)).toBe('20261124-153000Z-a1b2c3d4e5f6-3.auto.lsync');
    expect(savepointFilePath('x.lsync')).toBe('/LifeSync/savepoints/x.lsync');
    expect(MAX_MANUAL_SAVEPOINTS).toBe(20);
    expect(MAX_AUTO_SAVEPOINTS).toBe(5);
  });

  it('裝置代號、時間、序號、種類不對時丟錯', () => {
    for (const bad of ['../etc', 'A1B2C3D4E5F6', '', 'a1b2c3d4e5f6/x']) {
      expect(() => savepointFileName(bad, new Date(NOW), 'manual')).toThrow(RangeError);
    }
    expect(() => savepointFileName(A, new Date(NaN), 'auto')).toThrow(RangeError);
    expect(() => savepointFileName(A, new Date(NOW), 'manual', 0)).toThrow(RangeError);
    expect(() => savepointFileName(A, new Date(NOW), 'manual', 1.5)).toThrow(RangeError);
    expect(() => savepointFileName(A, new Date(NOW), 'other' as SavepointKind)).toThrow(RangeError);
  });

  it('解析：產生的檔名都解得回來；不符合規則的不認', () => {
    for (const kind of ['manual', 'auto'] as const) {
      for (const n of [1, 2, 17]) {
        const name = sp(A, NOW, kind, n);
        expect(parseSavepointFileName(name)).toEqual({ name, kind, deviceId: A, stamp: '20261124-153000', n, time: NOW });
      }
    }
    for (const bad of [
      '20261124-153000Z-a1b2c3d4e5f6-1.lsync',
      '20261124-153000Z-a1b2c3d4e5f6.AUTO.lsync',
      '20261124-153000Z-a1b2c3d4e5f6.auto-2.lsync',
      '20261124-153000Z-A1B2C3D4E5F6.lsync',
      '20261131-153000Z-a1b2c3d4e5f6.lsync',
      '20261124-246000Z-a1b2c3d4e5f6.lsync',
      '20261124-153000-a1b2c3d4e5f6.lsync',
      '20261124-153000Z-a1b2c3d4e5f6.lsync.tmp',
      '20261124-153000Z-a1b2c3d4e5f6.manual.lsync',
      '20261124-153000Z-a1b2c3d4e5f6-我的存檔.lsync',
      'a1b2c3d4e5f6.prev-20261124-153000Z.lsync',
      'a1b2c3d4e5f6.lsync',
      'lifesync_backup_e2ee.dat',
    ]) {
      expect([bad, parseSavepointFileName(bad)]).toEqual([bad, null]);
    }
  });

  it('listSavepoints：新的在前、重複的只留一個、不認得的略過；照檔名排序就是時間順序', () => {
    const names = [sp(A, NOW - DAY, 'manual'), 'junk.txt', sp(B, NOW, 'auto'), sp(A, NOW, 'manual', 2), sp(A, NOW, 'manual'), sp(B, NOW, 'auto')];
    expect(listSavepoints(names).map((s) => s.name)).toEqual([
      sp(A, NOW, 'manual', 2),
      // 同一秒、同序號：照檔名（大的在前），結果固定
      sp(A, NOW, 'manual'),
      sp(B, NOW, 'auto'),
      sp(A, NOW - DAY, 'manual'),
    ]);
    const byTime = [sp(B, NOW - 2 * DAY, 'auto'), sp(A, NOW - DAY, 'manual'), sp(B, NOW, 'manual')];
    expect([...byTime].sort()).toEqual(byTime);
  });

  it('nextSavepointFileName：同一秒、同一台、同一種已經有了就加 -2、-3；手動和自動不互相影響', () => {
    const at = new Date(NOW);
    expect(nextSavepointFileName(A, at, 'manual', [])).toBe(sp(A, NOW, 'manual'));
    expect(nextSavepointFileName(A, at, 'manual', [sp(A, NOW, 'manual')])).toBe(sp(A, NOW, 'manual', 2));
    expect(nextSavepointFileName(A, at, 'manual', [sp(A, NOW, 'manual'), sp(A, NOW, 'manual', 2)])).toBe(sp(A, NOW, 'manual', 3));
    expect(nextSavepointFileName(A, at, 'auto', [sp(A, NOW, 'manual')])).toBe(sp(A, NOW, 'auto'));
    expect(nextSavepointFileName(A, at, 'manual', [sp(B, NOW, 'manual')])).toBe(sp(A, NOW, 'manual'));
  });

  it('manualSavepointsLeft：只算手動的，最多 20 個', () => {
    const manual = Array.from({ length: 19 }, (_, i) => sp(A, NOW - i * 1000, 'manual'));
    const auto = Array.from({ length: 8 }, (_, i) => sp(B, NOW - i * 1000, 'auto'));
    expect(manualSavepointsLeft([])).toBe(20);
    expect(manualSavepointsLeft([...manual, ...auto, 'junk'])).toBe(1);
    expect(manualSavepointsLeft([...manual, sp(B, NOW, 'manual')])).toBe(0);
    expect(manualSavepointsLeft([...manual, sp(B, NOW, 'manual'), sp(B, NOW, 'manual', 2)])).toBe(0);
  });

  it('selectAutoSavepointsToPrune：自動的全部裝置合計留最新 5 個；手動的和不認得的永遠不刪', () => {
    const manual = Array.from({ length: 30 }, (_, i) => sp(A, NOW - i * DAY, 'manual'));
    const autoA = Array.from({ length: 4 }, (_, i) => sp(A, NOW - (2 * i + 1) * 1000, 'auto'));
    const autoB = Array.from({ length: 4 }, (_, i) => sp(B, NOW - (2 * i + 2) * 1000, 'auto'));
    const names = ['junk.auto.lsync', ...manual, ...autoB, ...autoA];
    // 新到舊：A1 B1 A2 B2 A3 | B3 A4 B4
    expect(selectAutoSavepointsToPrune(names)).toEqual([autoB[2], autoB[3], autoA[3]]);
    expect(selectAutoSavepointsToPrune([...manual, ...autoA])).toEqual([]);
    expect(selectAutoSavepointsToPrune(manual)).toEqual([]);
  });

  it('selectAutoSavepointsToPrune：alsoKeep 的一定留（例如時間慢了的裝置剛存好的）', () => {
    const recent = Array.from({ length: 5 }, (_, i) => sp(A, NOW - i * 1000, 'auto'));
    const justSaved = sp(B, NOW - 10 * DAY, 'auto');
    expect(selectAutoSavepointsToPrune([...recent, justSaved])).toEqual([justSaved]);
    expect(selectAutoSavepointsToPrune([...recent, justSaved], [justSaved])).toEqual([]);
  });

  it('隨機測試：留下的正好是最新的 5 個自動存檔點、順序不影響、重複執行不再刪、手動的不刪', () => {
    const rng = createRng(23);
    for (let round = 0; round < 300; round++) {
      const names = [
        ...new Set(
          Array.from({ length: rng.int(40) }, () =>
            sp(rng.pick([A, B]), NOW - rng.int(5) * 1000 - rng.int(3) * DAY, rng.pick(['manual', 'auto'] as const), 1 + rng.int(2)),
          ),
        ),
      ];
      const prune = selectAutoSavepointsToPrune(names);
      expect(new Set(selectAutoSavepointsToPrune(rng.shuffle(names)))).toEqual(new Set(prune));
      const left = names.filter((n) => !prune.includes(n));
      const autoLeft = listSavepoints(left).filter((s) => s.kind === 'auto');
      const autoAll = listSavepoints(names).filter((s) => s.kind === 'auto');
      expect(autoLeft.map((s) => s.name)).toEqual(autoAll.slice(0, MAX_AUTO_SAVEPOINTS).map((s) => s.name));
      expect(prune.every((n) => parseSavepointFileName(n)?.kind === 'auto')).toBe(true);
      expect(selectAutoSavepointsToPrune(left)).toEqual([]);
    }
  });
});
describe('圖庫的雲端路徑（/LifeSync/gallery/）', () => {
  it('正式檔、暫存檔', () => {
    expect(GALLERY_DIR).toBe('/LifeSync/gallery/');
    expect(galleryFilePath('cat.jpg')).toBe('/LifeSync/gallery/cat.jpg.e2ee');
    expect(galleryTempPath('cat.jpg', A)).toBe(`/LifeSync/gallery/cat.jpg.e2ee.${A}.tmp`);
    expect(galleryFilePath(galleryCloudName('50% #1 ~.png'))).toBe('/LifeSync/gallery/50~25 ~231 ~7E.png.e2ee');
  });

  it('不是 galleryCloudName 寫法的名稱、不對的裝置代號一律丟錯（路徑只會有一層）', () => {
    for (const bad of ['', 'a/b.png', '..', 'a%20b.png', 'a#b.png', 'x~41.png', ' lead.png', 'CON.png', 'a\\b.png']) {
      expect(() => galleryFilePath(bad), bad).toThrow(RangeError);
      expect(() => galleryTempPath(bad, A), bad).toThrow(RangeError);
    }
    expect(() => galleryTempPath('cat.jpg', 'ABCDEF012345')).toThrow(RangeError);
    expect(() => galleryTempPath('cat.jpg', '../x')).toThrow(RangeError);
  });

  it('產生的路徑都過得了新同步的路徑檢查', () => {
    for (const name of ['cat.jpg', '我的 圖片 (1).jpg', ' 前後空白 .png', '　全形.png', '100%.png', '#tag.png', '~.png', '~~', 'wow...png', 'end.', '   ']) {
      const cloud = galleryCloudName(name);
      expect(normalizeSyncDavPath(galleryFilePath(cloud)), name).toBe(galleryFilePath(cloud));
      expect(normalizeSyncDavPath(galleryTempPath(cloud, B)), name).toBe(galleryTempPath(cloud, B));
    }
  });

  it('parseGalleryDirName：final、temp、ignored', () => {
    expect(parseGalleryDirName('cat.jpg.e2ee')).toEqual({ kind: 'final', cloudName: 'cat.jpg', name: 'cat.jpg' });
    expect(parseGalleryDirName('50~25.png.e2ee')).toEqual({ kind: 'final', cloudName: '50~25.png', name: '50%.png' });
    expect(parseGalleryDirName('a.e2ee.e2ee')).toEqual({ kind: 'final', cloudName: 'a.e2ee', name: 'a.e2ee' });
    expect(parseGalleryDirName(`cat.jpg.e2ee.${A}.tmp`)).toEqual({ kind: 'temp', cloudName: 'cat.jpg', name: 'cat.jpg', deviceId: A });
    for (const ignored of [
      'cat.jpg', // 沒加密的
      '.e2ee', // 空名稱
      'x~41.png.e2ee', // 不是我們的跳脫寫法
      'a%b.png.e2ee',
      'CON.e2ee',
      'a.png.download.tmp.e2ee',
      `cat.jpg.e2ee.${A.toUpperCase()}.tmp`, // 裝置代號大小寫不對
      'cat.jpg.e2ee.123.tmp',
      'cat.jpg.tmp',
      `cat.jpg.${A}.tmp`,
      'cat.jpg.E2EE',
      'probe.probe.tmp',
    ]) {
      expect(parseGalleryDirName(ignored), ignored).toEqual({ kind: 'ignored' });
    }
  });

  it('路徑和解析互相對得上', () => {
    for (const name of ['cat.jpg', '50% #1 ~.png', ' x ', 'IMG_1-0123456789abcdef.jpg']) {
      const cloud = galleryCloudName(name);
      const file = galleryFilePath(cloud).slice(GALLERY_DIR.length);
      const temp = galleryTempPath(cloud, B).slice(GALLERY_DIR.length);
      expect(parseGalleryDirName(file)).toEqual({ kind: 'final', cloudName: cloud, name });
      expect(parseGalleryDirName(temp)).toEqual({ kind: 'temp', cloudName: cloud, name, deviceId: B });
    }
  });
});