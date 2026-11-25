import { describe, it, expect } from 'vitest';
import {
  BACKUP_FORMAT,
  BACKUP_VERSION,
  DATA_ENTRY,
  MANIFEST_ENTRY,
  MAX_DATA_BYTES,
  MAX_IMAGE_BYTES,
  backupDataJson,
  backupZipFileName,
  classifyEntryName,
  createManifest,
  detectBackupLayout,
  galleryEntryName,
  parseManifest,
} from '../src/shared/backupZip.ts';
import type { BackupManifest } from '../src/shared/backupZip.ts';
import { toOutgoingData } from '../src/shared/cloudSecrets.ts';

const SHA = 'a'.repeat(64);
const SHA2 = 'b'.repeat(64);

const manifest = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  format: BACKUP_FORMAT,
  version: 1,
  createdAt: '2026-11-25T01:30:00.000Z',
  createdBy: 'phone',
  data: { bytes: 1234, sha256: SHA },
  gallery: [
    { name: 'cat.jpg', bytes: 10, sha256: SHA2 },
    { name: '我的 圖片 #1.png', bytes: 0, sha256: SHA },
  ],
  missingReferencedImages: 0,
  ...over,
});

describe('parseManifest', () => {
  it('正確的 manifest（文字或物件都可以），多的欄位不管', () => {
    const m = manifest({ extra: 'later field' });
    const fromText = parseManifest(JSON.stringify(m));
    const fromValue = parseManifest(m);
    expect(fromText).toEqual(fromValue);
    expect(fromText.ok).toBe(true);
    if (!fromText.ok) return;
    expect(fromText.manifest).not.toHaveProperty('extra');
    expect(fromText.manifest.gallery).toHaveLength(2);
    expect(Object.keys(fromText.manifest)).toEqual(['format', 'version', 'createdAt', 'createdBy', 'data', 'gallery', 'missingReferencedImages']);
  });

  it('不是 JSON、不是我們的格式', () => {
    expect(parseManifest('{oops')).toMatchObject({ ok: false, code: 'NOT_JSON' });
    expect(parseManifest(manifest({ format: 'something-else' }))).toMatchObject({ ok: false, code: 'NOT_BACKUP' });
    expect(parseManifest(null)).toMatchObject({ ok: false, code: 'NOT_BACKUP' });
    expect(parseManifest([])).toMatchObject({ ok: false, code: 'NOT_BACKUP' });
  });

  it('版本比 1 新一律拒絕（就算其他欄位不一樣）', () => {
    expect(parseManifest(manifest({ version: 2 }))).toMatchObject({ ok: false, code: 'TOO_NEW' });
    expect(parseManifest({ format: BACKUP_FORMAT, version: 99 })).toMatchObject({ ok: false, code: 'TOO_NEW' });
    for (const v of [0, -1, 1.5, '1', null, undefined]) {
      expect(parseManifest(manifest({ version: v })), String(v)).toMatchObject({ ok: false, code: 'BAD_MANIFEST' });
    }
  });

  it('欄位不對算 BAD_MANIFEST', () => {
    const bad: Array<Record<string, unknown>> = [
      { createdAt: 'yesterday' },
      { createdAt: 5 },
      { createdBy: 'tablet' },
      { data: null },
      { data: { bytes: -1, sha256: SHA } },
      { data: { bytes: MAX_DATA_BYTES + 1, sha256: SHA } },
      { data: { bytes: 1, sha256: SHA.toUpperCase() } },
      { data: { bytes: 1, sha256: 'abc' } },
      { gallery: 'x' },
      { gallery: [{ name: 'a/b.png', bytes: 1, sha256: SHA }] },
      { gallery: [{ name: '..', bytes: 1, sha256: SHA }] },
      { gallery: [{ name: 'CON.png', bytes: 1, sha256: SHA }] },
      { gallery: [{ name: 'a.png', bytes: MAX_IMAGE_BYTES + 1, sha256: SHA }] },
      { gallery: [{ name: 'a.png', bytes: 1.5, sha256: SHA }] },
      { gallery: [{ name: 'a.png', bytes: 1, sha256: SHA }, { name: 'a.png', bytes: 2, sha256: SHA2 }] },
      { gallery: [null] },
      { missingReferencedImages: -1 },
      { missingReferencedImages: '0' },
    ];
    for (const over of bad) {
      expect(parseManifest(manifest(over)), JSON.stringify(over)).toMatchObject({ ok: false, code: 'BAD_MANIFEST' });
    }
  });

  it('大小寫不同的檔名（Cat.JPG、cat.jpg）可以同時存在', () => {
    const r = parseManifest(manifest({ gallery: [{ name: 'Cat.JPG', bytes: 1, sha256: SHA }, { name: 'cat.jpg', bytes: 1, sha256: SHA }] }));
    expect(r.ok).toBe(true);
  });

  it('createManifest 的結果讀得回來', () => {
    const m: BackupManifest = createManifest({
      createdAt: new Date(Date.UTC(2026, 10, 25)).toISOString(),
      createdBy: 'desktop',
      data: { bytes: 5, sha256: SHA },
      gallery: [{ name: 'x.png', bytes: 3, sha256: SHA2 }],
      missingReferencedImages: 2,
    });
    expect(m.format).toBe(BACKUP_FORMAT);
    expect(m.version).toBe(BACKUP_VERSION);
    expect(parseManifest(JSON.stringify(m))).toEqual({ ok: true, manifest: m });
  });
});

describe('zip 裡的項目名稱', () => {
  it('galleryEntryName', () => {
    expect(galleryEntryName('cat.jpg')).toBe('gallery/cat.jpg');
    expect(() => galleryEntryName('../x.png')).toThrow(RangeError);
    expect(() => galleryEntryName('a\\b.png')).toThrow(RangeError);
  });

  it('最上層的 manifest、資料、圖片', () => {
    expect(classifyEntryName(MANIFEST_ENTRY)).toEqual({ kind: 'manifest' });
    expect(classifyEntryName(DATA_ENTRY)).toEqual({ kind: 'data' });
    expect(classifyEntryName('gallery/cat.jpg')).toEqual({ kind: 'gallery', name: 'cat.jpg' });
    expect(classifyEntryName('gallery/我的 圖片 #1.png')).toEqual({ kind: 'gallery', name: '我的 圖片 #1.png' });
    expect(classifyEntryName('gallery/')).toEqual({ kind: 'directory' });
  });

  it('不安全或不認得的略過（不會跑到資料夾外面）', () => {
    for (const e of [
      '../lifesync-data.json',
      'gallery/../../evil.png',
      'gallery/a/b.png',
      'gallery/..',
      'gallery/CON.png',
      'gallery/a.png.download.tmp',
      'gallery\\a.png',
      '/gallery/a.png',
      'C:/gallery/a.png',
      'C:gallery/a.png',
      './lifesync-data.json',
      'gallery//a.png',
      'gallery/a\u0000.png',
      'other.txt',
      '_sync/x',
      'Manifest.json',
      'LIFESYNC-DATA.JSON',
      'Folder/manifest.json',
      '',
    ]) {
      expect(classifyEntryName(e), JSON.stringify(e)).toEqual({ kind: 'ignored' });
    }
    expect(classifyEntryName('../')).toEqual({ kind: 'ignored' });
  });

  it('往下一層的舊資料夾備份（root 是資料夾）', () => {
    const root = 'LifeSync_Backup_20261125_093000/';
    expect(classifyEntryName(`${root}${DATA_ENTRY}`, root)).toEqual({ kind: 'data' });
    expect(classifyEntryName(`${root}gallery/cat.jpg`, root)).toEqual({ kind: 'gallery', name: 'cat.jpg' });
    // manifest 只認最上層
    expect(classifyEntryName(`${root}${MANIFEST_ENTRY}`, root)).toEqual({ kind: 'ignored' });
    // root 以外的
    expect(classifyEntryName(DATA_ENTRY, root)).toEqual({ kind: 'ignored' });
    expect(classifyEntryName('gallery/cat.jpg', root)).toEqual({ kind: 'ignored' });
    expect(classifyEntryName('Other/gallery/cat.jpg', root)).toEqual({ kind: 'ignored' });
  });

  it('detectBackupLayout', () => {
    expect(detectBackupLayout([MANIFEST_ENTRY, DATA_ENTRY, 'gallery/a.png'])).toEqual({ ok: true, hasManifest: true, root: '' });
    expect(detectBackupLayout([MANIFEST_ENTRY, 'gallery/a.png'])).toEqual({ ok: false, code: 'NO_DATA' });
    expect(detectBackupLayout([DATA_ENTRY, 'gallery/a.png'])).toEqual({ ok: true, hasManifest: false, root: '' });
    expect(detectBackupLayout(['B/', `B/${DATA_ENTRY}`, 'B/gallery/', 'B/gallery/a.png'])).toEqual({ ok: true, hasManifest: false, root: 'B/' });
    expect(detectBackupLayout([`A/${DATA_ENTRY}`, `B/${DATA_ENTRY}`])).toEqual({ ok: false, code: 'AMBIGUOUS' });
    expect(detectBackupLayout([`A/B/${DATA_ENTRY}`])).toEqual({ ok: false, code: 'NOT_BACKUP' });
    expect(detectBackupLayout([`../${DATA_ENTRY}`])).toEqual({ ok: false, code: 'NOT_BACKUP' });
    expect(detectBackupLayout([])).toEqual({ ok: false, code: 'NOT_BACKUP' });
    // 最上層優先於下一層
    expect(detectBackupLayout([DATA_ENTRY, `A/${DATA_ENTRY}`])).toEqual({ ok: true, hasManifest: false, root: '' });
  });
});

describe('其他', () => {
  it('backupZipFileName 用當地時間', () => {
    expect(backupZipFileName(new Date(2026, 10, 5, 9, 3, 7))).toBe('LifeSync_Backup_20261105_090307.zip');
    expect(backupZipFileName(new Date(2026, 0, 1, 0, 0, 0))).toBe('LifeSync_Backup_20260101_000000.zip');
    expect(() => backupZipFileName(new Date(Number.NaN))).toThrow(RangeError);
  });

  it('backupDataJson 和資料夾備份的寫法相同（去掉密碼和 _sync，縮排 2）', () => {
    const data = { tasks: [{ id: 'a' }], cloudConfig: { url: 'https://x', password: 'secret', masterPassword: 'm' }, _sync: { x: 1 } };
    expect(backupDataJson(data)).toBe(JSON.stringify(toOutgoingData(data), null, 2));
    expect(backupDataJson(data)).not.toContain('secret');
    expect(backupDataJson(data)).not.toContain('_sync');
  });
});
