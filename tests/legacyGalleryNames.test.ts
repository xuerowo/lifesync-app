// src/shared/legacyGalleryNames.ts：舊版雲端檔案的名稱規則（「清掉沒用到的圖片」靠它判斷哪些是舊圖庫的圖片）。
import { describe, expect, it } from 'vitest';
import { parseVersionName } from '../electron/cloudVersions.ts';
import { isLegacyCloudFile, parseLegacyVersionName } from '../src/shared/legacyGalleryNames.ts';

describe('isLegacyCloudFile', () => {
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
      expect(isLegacyCloudFile(p), p).toBe(true);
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
      expect(isLegacyCloudFile(p), JSON.stringify(p)).toBe(false);
    }
    expect(isLegacyCloudFile(null)).toBe(false);
    expect(isLegacyCloudFile(42)).toBe(false);
    expect(isLegacyCloudFile(['/lifesync_backup_e2ee.dat'])).toBe(false);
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
});
