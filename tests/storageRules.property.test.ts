import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import {
  backupsToPrune,
  compareBackupNames,
  ENABLE_NEW_SYNC_SNAPSHOT_RE,
  isBackupFileName,
  isStaleSave,
  numberedFileName,
  orderRestoreCandidates,
  pickRestoreCandidate,
  pickRestoreCandidateAsync,
  PROTECTED_ENABLE_SNAPSHOTS,
  selectBackupNames,
  snapshotBaseName,
  SNAPSHOT_RE,
  timeStamp,
} from '../src/shared/storageRules.ts';
import type { BackupInspection } from '../src/shared/storageRules.ts';
import { SNAPSHOT_REASONS } from '../src/domain/overwriteGuard.ts';

// 備份檔名、輪替、晚到存檔、挑還原來源的屬性測試（隨機產生輸入，檢查規則永遠成立）

const dateArb = fc.date({ min: new Date(2000, 0, 1), max: new Date(2099, 11, 31), noInvalidDate: true });
/** 快照原因：程式真的會用的、任意字串、純數字、結尾是「-數字」的 */
const reasonArb = fc.oneof(
  fc.constantFrom(...Object.values(SNAPSHOT_REASONS)),
  fc.string({ maxLength: 50 }),
  fc.stringMatching(/^\d{1,6}$/),
  fc.stringMatching(/^[a-z]{0,4}-\d{1,3}$/),
);
const seqArb = fc.integer({ min: 1, max: 30 });

interface Snap {
  date: Date;
  reason: string;
  seq: number;
  name: string;
}
const snapArb: fc.Arbitrary<Snap> = fc
  .record({ date: dateArb, reason: reasonArb, seq: seqArb })
  .map((s) => ({ ...s, name: numberedFileName(snapshotBaseName(s.date, s.reason), s.seq) }));

describe('快照檔名（修過：同一秒內第 2 份排在第 1 份前面、啟用前快照被輪替掉）', () => {
  it('程式產生的快照名稱一定認得出是備份檔', () => {
    fc.assert(
      fc.property(snapArb, (s) => {
        expect(SNAPSHOT_RE.test(s.name)).toBe(true);
        expect(isBackupFileName(s.name)).toBe(true);
      }),
    );
  });

  it('同一個原因的快照：排序結果就是（時間、同一秒內的序號）的順序', () => {
    fc.assert(
      fc.property(reasonArb, fc.uniqueArray(fc.tuple(dateArb, seqArb), { minLength: 2, maxLength: 12, selector: ([d, n]) => `${timeStamp(d)}#${n}` }), (reason, picks) => {
        const snaps = picks.map(([date, seq]) => ({ key: [timeStamp(date), seq] as const, name: numberedFileName(snapshotBaseName(date, reason), seq) }));
        const expected = [...snaps].sort((a, b) => (a.key[0] < b.key[0] ? -1 : a.key[0] > b.key[0] ? 1 : a.key[1] - b.key[1])).map((s) => s.name);
        expect(selectBackupNames(snaps.map((s) => s.name), SNAPSHOT_RE)).toEqual(expected);
      }),
    );
  });

  it('同一秒、同一個原因：第 n 份一定排在第 n+1 份前面', () => {
    fc.assert(
      fc.property(dateArb, reasonArb, fc.uniqueArray(seqArb, { minLength: 2, maxLength: 6 }), (date, reason, seqs) => {
        const names = seqs.map((n) => numberedFileName(snapshotBaseName(date, reason), n));
        const expected = [...seqs].sort((a, b) => a - b).map((n) => numberedFileName(snapshotBaseName(date, reason), n));
        expect(selectBackupNames(names, SNAPSHOT_RE)).toEqual(expected);
      }),
    );
  });

  it('compareBackupNames 是全序：結果和輸入順序無關', () => {
    fc.assert(
      fc.property(fc.uniqueArray(snapArb, { maxLength: 12, selector: (s) => s.name }), fc.integer(), (snaps, salt) => {
        const names = snaps.map((s) => s.name);
        const shuffled = [...names].sort((a, b) => ((hash(a) ^ salt) - (hash(b) ^ salt)) || (a < b ? -1 : 1));
        expect([...shuffled].sort(compareBackupNames)).toEqual([...names].sort(compareBackupNames));
        for (const a of names) for (const b of names) expect(Math.sign(compareBackupNames(a, b)) + Math.sign(compareBackupNames(b, a))).toBe(0);
      }),
    );
  });
});

describe('backupsToPrune（只留最新 keep 份；最新兩份啟用前快照永遠不刪）', () => {
  const enableReason = SNAPSHOT_REASONS.enableNewSync;
  const mixedArb = fc.uniqueArray(
    fc.record({ date: dateArb, seq: seqArb, enable: fc.boolean() }).map((s) => numberedFileName(snapshotBaseName(s.date, s.enable ? enableReason : 'before-json-import'), s.seq)),
    { maxLength: 30 },
  );

  it('刪的都在清單裡、刪的都是輪替的裡面最舊的、剩下的輪替份數剛好是 keep（不夠就全留）', () => {
    fc.assert(
      fc.property(mixedArb, fc.integer({ min: -2, max: 15 }), (names, keep) => {
        const sorted = selectBackupNames(names, SNAPSHOT_RE);
        const pruned = backupsToPrune(sorted, keep);
        const enable = sorted.filter((n) => ENABLE_NEW_SYNC_SNAPSHOT_RE.test(n));
        const protectedNames = new Set(enable.slice(-PROTECTED_ENABLE_SNAPSHOTS));
        const rotating = sorted.filter((n) => !protectedNames.has(n));

        for (const p of pruned) expect(sorted).toContain(p);
        for (const p of protectedNames) expect(pruned).not.toContain(p);
        expect(new Set(pruned).size).toBe(pruned.length);
        expect(rotating.length - pruned.length).toBe(Math.min(rotating.length, Math.max(0, keep)));
        const kept = rotating.filter((n) => !pruned.includes(n));
        for (const p of pruned) for (const k of kept) expect(compareBackupNames(p, k)).toBeLessThan(0);
      }),
    );
  });

  it('連續輪替（每次加一份新的再刪）：最近兩次啟用前的快照一直都在', () => {
    fc.assert(
      fc.property(fc.array(fc.boolean(), { minLength: 1, maxLength: 40 }), fc.integer({ min: 0, max: 10 }), (kinds, keep) => {
        let folder: string[] = [];
        const enableTaken: string[] = [];
        kinds.forEach((enable, i) => {
          const name = numberedFileName(snapshotBaseName(new Date(2026, 0, 1, 0, 0, i), enable ? enableReason : 'before-cloud-restore'), 1);
          if (enable) enableTaken.push(name);
          folder.push(name);
          const pruned = new Set(backupsToPrune(selectBackupNames(folder, SNAPSHOT_RE), keep));
          folder = folder.filter((n) => !pruned.has(n));
          for (const n of enableTaken.slice(-PROTECTED_ENABLE_SNAPSHOTS)) expect(folder).toContain(n);
        });
      }),
    );
  });
});

describe('isStaleSave（修過：晚到的舊存檔讓資料檔的存檔號碼倒退）', () => {
  const syncOf = (deviceId: string, saveNo: number) => ({ deviceId, saveNo, formatVersion: 1 });

  it('任意到達順序：資料檔上是同一台時，新寫入的號碼不比它小；只有一台時，最後一定是送出過的最大號碼（不同裝置代號之間的先後由主程序的寫入世代號碼擋下，見 electron/storage.ts，不在這條規則裡）', () => {
    fc.assert(
      fc.property(
        fc.array(fc.record({ device: fc.constantFrom('aaaaaaaaaaaa', 'bbbbbbbbbbbb'), saveNo: fc.integer({ min: 1, max: 50 }) }), { minLength: 1, maxLength: 30 }),
        (arrivals) => {
          let committed: ReturnType<typeof syncOf> | null = null;
          const lastWritten = new Map<string, number>();
          for (const a of arrivals) {
            const next = syncOf(a.device, a.saveNo);
            if (isStaleSave(next, committed)) continue;
            const prev = lastWritten.get(a.device);
            if (committed?.deviceId === a.device) expect(a.saveNo).toBeGreaterThanOrEqual(prev ?? 0);
            committed = next;
            lastWritten.set(a.device, a.saveNo);
          }
          // 只有一台時，最後的號碼一定是最大的
          if (new Set(arrivals.map((a) => a.device)).size === 1) {
            expect(committed?.saveNo).toBe(Math.max(...arrivals.map((a) => a.saveNo)));
          }
        },
      ),
    );
  });

  it('兩份存檔不會互相判定對方是舊的', () => {
    const stampArb = fc.oneof(
      fc.record({ deviceId: fc.constantFrom('aaaaaaaaaaaa', 'bbbbbbbbbbbb'), saveNo: fc.oneof(fc.integer(), fc.double()) }),
      fc.anything(),
    );
    fc.assert(
      fc.property(stampArb, stampArb, (a, b) => {
        expect(isStaleSave(a, b) && isStaleSave(b, a)).toBe(false);
      }),
    );
  });
});

describe('還原時挑哪一份備份', () => {
  const candArb = fc.uniqueArray(
    fc.record({ name: fc.string({ minLength: 1, maxLength: 8 }), mtime: fc.oneof(fc.constant(0), fc.integer({ min: 0, max: 1e6 })), parses: fc.boolean(), hasSyncMeta: fc.boolean() }),
    { maxLength: 12, selector: (c) => c.name },
  );

  it('orderRestoreCandidates：新的在前、不多不少', () => {
    fc.assert(
      fc.property(candArb, (cands) => {
        const ordered = orderRestoreCandidates(cands);
        expect([...ordered].map((c) => c.name).sort()).toEqual(cands.map((c) => c.name).sort());
        for (let i = 1; i < ordered.length; i++) expect(ordered[i - 1].mtime).toBeGreaterThanOrEqual(ordered[i].mtime);
      }),
    );
  });

  it('同步版和非同步版挑同一份；每份最多讀一次；挑的是規則說的那份', async () => {
    await fc.assert(
      fc.asyncProperty(candArb, fc.boolean(), async (cands, preferSyncMeta) => {
        const inspection = (c: (typeof cands)[number]): BackupInspection => ({ parses: c.parses, hasSyncMeta: c.parses && c.hasSyncMeta });
        const reads = new Map<string, number>();
        const counted = (c: (typeof cands)[number]) => {
          reads.set(c.name, (reads.get(c.name) ?? 0) + 1);
          return inspection(c);
        };
        const picked = pickRestoreCandidate(cands, preferSyncMeta, counted);
        for (const n of reads.values()) expect(n).toBe(1);
        const pickedAsync = await pickRestoreCandidateAsync(cands, preferSyncMeta, async (c) => inspection(c));
        expect(pickedAsync).toBe(picked);

        const withSync = cands.find((c) => c.parses && c.hasSyncMeta);
        const expected = (preferSyncMeta ? withSync : undefined) ?? cands.find((c) => c.parses);
        expect(picked).toBe(expected);
      }),
    );
  });
});

function hash(s: string): number {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (Math.imul(h, 31) + s.charCodeAt(i)) | 0;
  return h;
}
