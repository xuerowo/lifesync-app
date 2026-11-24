import { describe, it, expect } from 'vitest';
import {
  SYNC_DIR,
  VERSIONS_DIR,
  deviceFileName,
  deviceFilePath,
  latestVersionOf,
  nextVersionFileName,
  parseSyncDirName,
  parseVersionFileName,
  probeFilePath,
  selectVersionsToKeep,
  selectVersionsToPrune,
  tempFilePath,
  versionFileName,
  versionFilePath,
} from '../src/sync/cloudLayout.ts';
import { createRng } from './syncRandom.ts';

const A = 'a1b2c3d4e5f6';
const B = '0123456789ab';
const NOW = Date.UTC(2026, 10, 24, 15, 30, 0); // 2026-11-24 15:30 UTC
const DAY = 24 * 60 * 60 * 1000;

const v = (device: string, ms: number, n = 1) => versionFileName(device, new Date(ms), n);

describe('雲端路徑與檔名', () => {
  it('每台裝置的檔案、暫存檔、探測檔、舊版', () => {
    expect(SYNC_DIR).toBe('/lifesync-sync/');
    expect(VERSIONS_DIR).toBe('/lifesync-sync/versions/');
    expect(deviceFileName(A)).toBe('a1b2c3d4e5f6.lsync');
    expect(deviceFilePath(A)).toBe('/lifesync-sync/a1b2c3d4e5f6.lsync');
    expect(tempFilePath(A)).toBe('/lifesync-sync/a1b2c3d4e5f6.lsync.tmp');
    expect(probeFilePath(A)).toBe('/lifesync-sync/a1b2c3d4e5f6.probe');
    expect(versionFileName(A, new Date(Date.UTC(2026, 10, 20, 1, 41, 12)))).toBe('a1b2c3d4e5f6.prev-20261120-014112Z.lsync');
    expect(versionFileName(A, new Date(Date.UTC(2026, 10, 20, 1, 41, 12)), 3)).toBe('a1b2c3d4e5f6.prev-20261120-014112Z-3.lsync');
    expect(versionFilePath('x.lsync')).toBe('/lifesync-sync/versions/x.lsync');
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

  it('認得 /lifesync-sync/ 裡的檔名，其他的不認', () => {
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
