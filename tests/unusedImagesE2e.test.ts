// scripts/unused-images-e2e.ts 的參數和判斷規則（真的開沙盒的部分不在這裡測）
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { UnusedImagesE2eArgsError, checkUnusedImagesRequests, hashTree, isCloudGalleryFilePath, parseUnusedImagesArgs } from '../scripts/unused-images-e2e.ts';

describe('參數', () => {
  it('--keep、--help；別的參數丟錯', () => {
    expect(parseUnusedImagesArgs([])).toEqual({ keep: false, help: false });
    expect(parseUnusedImagesArgs(['--keep'])).toEqual({ keep: true, help: false });
    expect(parseUnusedImagesArgs(['--help'])).toEqual({ keep: false, help: true });
    expect(() => parseUnusedImagesArgs(['--port', '1'])).toThrow(UnusedImagesE2eArgsError);
  });
});

describe('假雲端請求的檢查', () => {
  const del = (p: string) => ({ method: 'DELETE', path: p });
  const list = { method: 'PROPFIND', path: '/gallery' };

  it('只有列出、查單一檔、刪 /gallery/<名稱>.e2ee，而且刪的清單剛好對：沒有問題', () => {
    expect(isCloudGalleryFilePath('/gallery/a.png.e2ee')).toBe(true);
    expect(checkUnusedImagesRequests([list, { method: 'PROPFIND', path: '/gallery/a.png.e2ee' }, del('/gallery/a.png.e2ee')], ['/gallery/a.png.e2ee'])).toEqual([]);
    expect(checkUnusedImagesRequests([list], [])).toEqual([]);
  });

  it('資料夾、.dat、.prev-、/LifeSync/、多層路徑、別的方法、清單不對：都會被抓到', () => {
    const bads = [
      del('/gallery'),
      del('/gallery/'),
      del('/gallery/sub/a.png.e2ee'),
      del('/lifesync_backup_e2ee.dat'),
      del('/lifesync_backup_e2ee.prev-20261101-000000Z.dat'),
      del('/LifeSync/gallery/a.png.e2ee'),
      del('/'),
      { method: 'PUT', path: '/gallery/a.png.e2ee' },
      { method: 'PROPFIND', path: '/LifeSync' },
      { method: 'GET', path: '/gallery/a.png.e2ee' },
    ];
    for (const bad of bads) expect(checkUnusedImagesRequests([bad], []).length, `${bad.method} ${bad.path}`).toBeGreaterThan(0);
    expect(checkUnusedImagesRequests([del('/gallery/a.png.e2ee')], [])[0]).toContain('DELETE 清單不對');
    expect(checkUnusedImagesRequests([], ['/gallery/a.png.e2ee'])[0]).toContain('DELETE 清單不對');
  });
});

describe('hashTree', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lifesync-unused-e2e-test-'));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('每個檔的相對路徑 → 雜湊；資料夾不存在時是空的；內容變了雜湊就變', () => {
    expect(hashTree(path.join(dir, 'nope'))).toEqual({});
    fs.mkdirSync(path.join(dir, 'sub'));
    fs.writeFileSync(path.join(dir, 'a.txt'), 'A');
    fs.writeFileSync(path.join(dir, 'sub', 'b.txt'), 'B');
    const before = hashTree(dir);
    expect(Object.keys(before).sort()).toEqual(['a.txt', 'sub/b.txt']);
    fs.writeFileSync(path.join(dir, 'a.txt'), 'A2');
    expect(hashTree(dir)['a.txt']).not.toBe(before['a.txt']);
    expect(hashTree(dir)['sub/b.txt']).toBe(before['sub/b.txt']);
  });
});
