import { describe, expect, it } from 'vitest';
import {
  backupsToPrune,
  corruptBaseName,
  DAILY_BACKUP_RE,
  dailyBackupName,
  ENABLE_NEW_SYNC_SNAPSHOT_RE,
  PROTECTED_ENABLE_SNAPSHOTS,
  inspectBackupText,
  isBackupFileName,
  isStaleSave,
  loadStatusText,
  numberedFileName,
  orderRestoreCandidates,
  parsesAsObject,
  pickRestoreCandidate,
  pickRestoreCandidateAsync,
  restoredFromTimeOf,
  restoreNotAllowedMessage,
  sanitizeSnapshotReason,
  saveBlockedMessage,
  saveStampOf,
  selectBackupNames,
  snapshotBaseName,
  snapshotBlockedMessage,
  SNAPSHOT_RE,
} from '../src/shared/storageRules.ts';
import type { BackupInspection } from '../src/shared/storageRules.ts';
import { SNAPSHOT_REASONS } from '../src/domain/overwriteGuard.ts';

const SNAPSHOT_REASON_ENABLE = SNAPSHOT_REASONS.enableNewSync;

const at = new Date(2026, 10, 20, 9, 3, 7);
const BOM = String.fromCharCode(0xfeff);

describe('檔名', () => {
  it('每日備份、快照、壞檔保留的檔名用本地時間', () => {
    expect(dailyBackupName(at)).toBe('lifesync-data-2026-11-20.json');
    expect(snapshotBaseName(at, 'before-sync-join')).toBe('snapshot-20261120-090307-before-sync-join');
    expect(corruptBaseName(at)).toBe('lifesync-data.corrupt-20261120-090307');
    expect(numberedFileName('x', 1)).toBe('x.json');
    expect(numberedFileName('x', 3)).toBe('x-3.json');
    expect(isBackupFileName(dailyBackupName(at))).toBe(true);
    expect(isBackupFileName(numberedFileName(snapshotBaseName(at, 'a'), 2))).toBe(true);
    expect(isBackupFileName(numberedFileName(corruptBaseName(at), 1))).toBe(false);
  });

  it('快照原因：特殊字元換成底線、最多 40 字、結尾的「-數字」改成「_數字」、空的是 manual', () => {
    expect(sanitizeSnapshotReason('a/b c')).toBe('a_b_c');
    expect(sanitizeSnapshotReason('x-2')).toBe('x_2');
    expect(sanitizeSnapshotReason('')).toBe('manual');
    expect(sanitizeSnapshotReason('雲端')).toBe('__');
    expect(sanitizeSnapshotReason('r'.repeat(60))).toHaveLength(40);
    expect(sanitizeSnapshotReason(undefined)).toBe('undefined');
  });

  it('selectBackupNames 只挑那一種、舊的在前；backupsToPrune 刪最舊的多出來那幾份', () => {
    const names = [
      'snapshot-20261120-093000-a-2.json',
      'lifesync-data-2026-11-19.json',
      'snapshot-20261120-093000-a.json',
      'my-notes.json',
      'lifesync-data-2026-11-18.json',
    ];
    expect(selectBackupNames(names, DAILY_BACKUP_RE)).toEqual(['lifesync-data-2026-11-18.json', 'lifesync-data-2026-11-19.json']);
    const snaps = selectBackupNames(names, SNAPSHOT_RE);
    expect(snaps).toEqual(['snapshot-20261120-093000-a.json', 'snapshot-20261120-093000-a-2.json']);
    expect(backupsToPrune(snaps, 1)).toEqual(['snapshot-20261120-093000-a.json']);
    expect(backupsToPrune(snaps, 2)).toEqual([]);
    expect(backupsToPrune(snaps, 5)).toEqual([]);
    expect(backupsToPrune(snaps, 0)).toEqual(snaps);
    expect(backupsToPrune(snaps, -3)).toEqual(snaps);
  });

  it('啟用新同步前的快照（before-enable-new-sync）：最新兩份不輪替、不算在保留份數裡；更舊的照一般快照輪替', () => {
    const enable = (stamp: string, n = 1) => numberedFileName(`snapshot-${stamp}-before-enable-new-sync`, n);
    expect(snapshotBaseName(at, SNAPSHOT_REASON_ENABLE)).toBe('snapshot-20261120-090307-before-enable-new-sync');
    expect(ENABLE_NEW_SYNC_SNAPSHOT_RE.test(enable('20261120-090307', 2))).toBe(true);
    expect(ENABLE_NEW_SYNC_SNAPSHOT_RE.test('snapshot-20261120-090307-before-enable-new-sync-x.json')).toBe(false);
    expect(ENABLE_NEW_SYNC_SNAPSHOT_RE.test('lifesync-data-2026-11-20.json')).toBe(false);
    expect(PROTECTED_ENABLE_SNAPSHOTS).toBe(2);

    // 一份啟用前快照 + 之後 12 份別的快照（每份都比它新）：保留 10 份時，啟用前那份還在
    const later = Array.from({ length: 12 }, (_, i) => `snapshot-20261121-0900${String(i).padStart(2, '0')}-before-cloud-restore.json`);
    const one = selectBackupNames([enable('20261120-090000'), ...later], SNAPSHOT_RE);
    const pruned = backupsToPrune(one, 10);
    expect(pruned).toEqual(later.slice(0, 2));
    expect(pruned).not.toContain(enable('20261120-090000'));

    // 三份啟用前快照：最新兩份不動，最舊的一份和一般快照一起輪替
    const three = selectBackupNames([enable('20261101-000000'), enable('20261110-000000'), enable('20261110-000000', 2), ...later], SNAPSHOT_RE);
    expect(backupsToPrune(three, 10)).toEqual([enable('20261101-000000'), ...later.slice(0, 2)]);
    // keep 是 0 也不刪最新兩份
    expect(backupsToPrune(three, 0)).toEqual([enable('20261101-000000'), ...later]);
    // 每日備份不受影響
    const daily = ['lifesync-data-2026-11-18.json', 'lifesync-data-2026-11-19.json'];
    expect(backupsToPrune(daily, 1)).toEqual(['lifesync-data-2026-11-18.json']);
  });
});

describe('錯誤訊息', () => {
  it('說明讀檔狀態的中文，不露出 ok、error 這種內部代碼', () => {
    expect(loadStatusText(null)).toBe('還沒讀取');
    expect(saveBlockedMessage('error')).toBe('資料沒有成功載入（上次讀檔失敗），已停止存檔以免覆蓋原檔');
    for (const message of [saveBlockedMessage('error'), snapshotBlockedMessage('error'), restoreNotAllowedMessage('ok')]) {
      expect(message).not.toMatch(/\b(ok|error|new)\b/);
    }
  });
});

describe('isStaleSave（A67）', () => {
  const S = (saveNo: number, deviceId = 'd') => ({ formatVersion: 1, deviceId, saveNo });
  it('同一台、號碼比較小才算晚到的舊存檔', () => {
    expect(isStaleSave(S(6), S(7))).toBe(true);
    expect(isStaleSave(S(7), S(7))).toBe(false);
    expect(isStaleSave(S(8), S(7))).toBe(false);
    expect(isStaleSave(S(1, 'other'), S(7))).toBe(false);
    expect(isStaleSave(undefined, S(7))).toBe(false);
    expect(isStaleSave(S(1), undefined)).toBe(false);
  });
  it('號碼不是安全整數時不算', () => {
    expect(saveStampOf({ deviceId: 'd', saveNo: 1.5 })).toBeNull();
    expect(saveStampOf({ deviceId: 'd', saveNo: '1' })).toBeNull();
    expect(saveStampOf([])).toBeNull();
  });
});

describe('還原時挑哪一份備份', () => {
  it('inspectBackupText：去掉 BOM、只有物件算讀得出來、有沒有 _sync', () => {
    expect(inspectBackupText(`${BOM}{"a":1}`)).toEqual({ parses: true, hasSyncMeta: false });
    expect(inspectBackupText('{"_sync":{"formatVersion":1}}')).toEqual({ parses: true, hasSyncMeta: true });
    expect(inspectBackupText('[1]')).toEqual({ parses: false, hasSyncMeta: false });
    expect(inspectBackupText('{ broken')).toEqual({ parses: false, hasSyncMeta: false });
    expect(parsesAsObject('null')).toBe(false);
    expect(parsesAsObject(`${BOM}{}`)).toBe(true);
  });

  it('orderRestoreCandidates：修改時間新的在前，相同時依檔名倒序；不改動傳入的陣列', () => {
    const list = [
      { name: 'lifesync-data-2026-11-18.json', mtime: 5 },
      { name: 'snapshot-20261119-000000-a.json', mtime: 9 },
      { name: 'lifesync-data-2026-11-19.json', mtime: 5 },
      { name: 'lifesync-data-2026-11-17.json', mtime: 0 },
    ];
    const copy = [...list];
    expect(orderRestoreCandidates(list).map((c) => c.name)).toEqual([
      'snapshot-20261119-000000-a.json',
      'lifesync-data-2026-11-19.json',
      'lifesync-data-2026-11-18.json',
      'lifesync-data-2026-11-17.json',
    ]);
    expect(list).toEqual(copy);
  });

  const cases: { name: string; texts: string[]; prefer: boolean; expected: number | undefined }[] = [
    { name: '挑最新一份讀得出來的', texts: ['{ broken', '{"a":1}', '{"b":1}'], prefer: false, expected: 1 },
    { name: 'preferSyncMeta：挑最新一份帶 _sync 的', texts: ['{"a":1}', '{"_sync":{"formatVersion":1}}'], prefer: true, expected: 1 },
    { name: '沒給 preferSyncMeta 時不管 _sync', texts: ['{"a":1}', '{"_sync":{"formatVersion":1}}'], prefer: false, expected: 0 },
    { name: 'preferSyncMeta 但都沒有 _sync：照舊挑最新的', texts: ['{ broken', '{"a":1}'], prefer: true, expected: 1 },
    { name: '都讀不出來', texts: ['{ broken', '[]'], prefer: true, expected: undefined },
  ];
  for (const c of cases) {
    it(`pickRestoreCandidate 與非同步版本結果相同：${c.name}`, async () => {
      const reads: number[] = [];
      const inspect = (i: number): BackupInspection => {
        reads.push(i);
        return inspectBackupText(c.texts[i]);
      };
      const order = c.texts.map((_, i) => i);
      expect(pickRestoreCandidate(order, c.prefer, inspect)).toBe(c.expected);
      // 每份最多讀一次
      expect(new Set(reads).size).toBe(reads.length);
      expect(await pickRestoreCandidateAsync(order, c.prefer, async (i) => inspectBackupText(c.texts[i]))).toBe(c.expected);
    });
  }

  it('restoredFromTimeOf：讀不到修改時間（0）時是 null', () => {
    expect(restoredFromTimeOf(0)).toBeNull();
    expect(restoredFromTimeOf(at.getTime())).toBe(at.toISOString());
  });
});
