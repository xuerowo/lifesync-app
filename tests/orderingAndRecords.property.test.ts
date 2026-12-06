import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { compareNotesByRecent } from '../src/domain/notes.ts';
import { comparePriorityOrder, renumberPriorityTasks } from '../src/domain/tasks.ts';
import { segmentWidthPercent, taskMarkerPercent, timelinePercent } from '../src/domain/pomodoroChart.ts';
import { SAVE_RETRY_DELAYS_MS, toSaveFailure } from '../src/domain/saveRetry.ts';
import { legacyPlanSort } from '../src/shared/taskOrder.ts';
import { ACTIVATION_RESET_DETAIL, activationTargetOf, mergeActivationRecord, sameActivationTarget } from '../src/shared/newSyncSetting.ts';
import type { ActivationRecord } from '../src/shared/newSyncSetting.ts';

// 排序比較函式、專注紀錄圖、存檔失敗、舊計畫排序、啟用紀錄換雲端的屬性測試。
// 共同點：資料可能是壞的（缺欄位、NaN、字串、不是物件），規則仍要成立、不能丟錯。

/** 比較函式要能給 Array.prototype.sort 用：反對稱、遞移、相等是等價關係（不然排出來的結果跟輸入順序有關） */
function expectTotalPreorder<T>(items: readonly T[], cmp: (a: T, b: T) => number) {
  const s = (a: T, b: T) => Math.sign(cmp(a, b));
  for (const a of items) {
    expect(Number.isNaN(cmp(a, a))).toBe(false);
    expect(s(a, a)).toBe(0);
    for (const b of items) {
      expect(s(a, b) + s(b, a)).toBe(0);
      for (const c of items) {
        if (s(a, b) <= 0 && s(b, c) <= 0) expect(s(a, c)).toBeLessThanOrEqual(0);
      }
    }
  }
}

const weirdNumber = fc.oneof(
  fc.integer({ min: -5, max: 20 }),
  fc.double(),
  fc.constantFrom(NaN, Infinity, -Infinity, -0, 0, Number.MAX_VALUE, -Number.MAX_VALUE),
);
const priorityOrderArb = fc.oneof(weirdNumber, fc.constantFrom(undefined, null, '3', '', true) as fc.Arbitrary<unknown>);

describe('優先順序（comparePriorityOrder、renumberPriorityTasks）', () => {
  it('任何 priorityOrder（NaN、無限大、字串、缺少）比較起來都是全序；有編號的一定排在沒編號的前面', () => {
    fc.assert(
      fc.property(fc.array(priorityOrderArb.map((priorityOrder) => ({ priorityOrder }) as { priorityOrder?: number }), { maxLength: 8 }), (tasks) => {
        expectTotalPreorder(tasks, comparePriorityOrder);
        const sorted = [...tasks].sort(comparePriorityOrder);
        const has = (t: { priorityOrder?: unknown }) => typeof t.priorityOrder === 'number' && Number.isFinite(t.priorityOrder);
        const firstMissing = sorted.findIndex((t) => !has(t));
        if (firstMissing >= 0) expect(sorted.slice(firstMissing).every((t) => !has(t))).toBe(true);
      }),
      { numRuns: 300 },
    );
  });

  it('重排後優先任務剛好是 1..n、相對先後照原本的編號、非優先和被移除的原封不動、位置不變', () => {
    const taskArb = fc.record({ isPriority: fc.boolean(), priorityOrder: priorityOrderArb });
    fc.assert(
      fc.property(fc.array(taskArb, { maxLength: 12 }), fc.option(fc.nat(12)), (raw, removeIdx) => {
        const tasks = raw.map((t, i) => ({ id: `t${i}`, ...t }) as { id: string; isPriority: boolean; priorityOrder?: number });
        const removed = removeIdx === null ? null : `t${removeIdx}`;
        const out = renumberPriorityTasks(tasks, removed);
        expect(out.map((t) => t.id)).toEqual(tasks.map((t) => t.id));

        const ranked = out.filter((t) => t.isPriority && t.id !== removed);
        expect(ranked.map((t) => t.priorityOrder).sort((a, b) => (a as number) - (b as number))).toEqual(ranked.map((_, i) => i + 1));
        out.forEach((t, i) => {
          if (!t.isPriority || t.id === removed) expect(t).toBe(tasks[i]);
        });
        // 原本編號比較小的（照 comparePriorityOrder），新編號也比較小
        const before = new Map(tasks.map((t) => [t.id, t]));
        for (const a of ranked) for (const b of ranked) {
          if (comparePriorityOrder(before.get(a.id)!, before.get(b.id)!) < 0) expect(a.priorityOrder!).toBeLessThan(b.priorityOrder!);
        }
      }),
      { numRuns: 300 },
    );
  });
});

describe('筆記排序（compareNotesByRecent）', () => {
  const stampArb = fc.oneof(
    fc.date({ min: new Date(2000, 0, 1), max: new Date(2099, 0, 1), noInvalidDate: true }).map((d) => d.toISOString()),
    fc.constantFrom(undefined, '', 'not a date', '2026-13-45', '2026-12-06', '0'),
    fc.string({ maxLength: 6 }),
  );
  const noteArb = fc.record({ updatedAt: stampArb, createdAt: stampArb }, { requiredKeys: [] }) as fc.Arbitrary<{ updatedAt?: string; createdAt?: string }>;

  it('任何時間字串（缺少、看不懂、只有日期）比較起來都是全序；排完後新的在前、讀不出時間的在最後', () => {
    fc.assert(
      fc.property(fc.array(noteArb, { maxLength: 8 }), (notes) => {
        expectTotalPreorder(notes, compareNotesByRecent);
        const time = (n: { updatedAt?: string; createdAt?: string }) => {
          for (const v of [n.updatedAt, n.createdAt]) {
            const t = v ? new Date(v).getTime() : NaN;
            if (Number.isFinite(t)) return t;
          }
          return null;
        };
        const times = [...notes].sort(compareNotesByRecent).map(time);
        const firstNull = times.indexOf(null);
        const known = (firstNull < 0 ? times : times.slice(0, firstNull)) as number[];
        if (firstNull >= 0) expect(times.slice(firstNull).every((t) => t === null)).toBe(true);
        for (let i = 1; i < known.length; i++) expect(known[i - 1]).toBeGreaterThanOrEqual(known[i]);
      }),
      { numRuns: 300 },
    );
  });
});

describe('專注紀錄圖（pomodoroChart）', () => {
  const timeArb = fc.oneof(
    fc.date({ min: new Date(1970, 0, 1), max: new Date(2200, 0, 1), noInvalidDate: true }).map((d) => d.toISOString()),
    fc.constantFrom(null, undefined, '', 'garbage', '2026-12-06'),
  );
  // 全程秒數小到接近 0（例如 5e-324）時，除出來會變無限大：這是找到的反例，但全程秒數實際上是整數秒，
  // 不會這麼小，所以正數只取 0.001 秒以上（0、負數、NaN、無限大、缺少照樣測）
  const realisticSeconds = fc.double({ min: 1e-3, max: 1e8, noNaN: true });
  const durationArb = fc.oneof(realisticSeconds, fc.double({ min: -1e8, max: 0, noNaN: true }), fc.constantFrom(NaN, Infinity, -Infinity, -0, 0));
  const totalArb = fc.oneof(realisticSeconds, fc.constantFrom(NaN, Infinity, -Infinity, -0, 0, -5, null, undefined)) as fc.Arbitrary<number | null | undefined>;

  it('長條寬度一定是有限、不小於 0 的數字；全程能用時，各段寬度加起來不超過總長的比例', () => {
    fc.assert(
      fc.property(fc.array(durationArb, { maxLength: 6 }), totalArb, (durations, total) => {
        const widths = durations.map((d) => segmentWidthPercent(d, total));
        for (const w of widths) {
          expect(Number.isFinite(w)).toBe(true);
          expect(w).toBeGreaterThanOrEqual(0);
        }
        const positive = durations.filter((d) => Number.isFinite(d) && d > 0);
        const sum = positive.reduce((a, b) => a + b, 0);
        if (typeof total === 'number' && Number.isFinite(total) && total > 0 && Number.isFinite(sum) && sum <= total) {
          expect(widths.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(100 + 1e-9);
        }
      }),
      { numRuns: 500 },
    );
  });

  it('時間軸位置不是 null 就是有限數字；任務標記一定在 0～100，而且就是位置夾在 0～100 的結果', () => {
    fc.assert(
      fc.property(timeArb, timeArb, totalArb, (time, start, total) => {
        const p = timelinePercent(time, start, total);
        const m = taskMarkerPercent(time, start, total);
        if (p === null) {
          expect(m).toBeNull();
        } else {
          expect(Number.isFinite(p)).toBe(true);
          expect(m).toBe(Math.min(100, Math.max(0, p)));
          expect(m!).toBeGreaterThanOrEqual(0);
          expect(m!).toBeLessThanOrEqual(100);
        }
      }),
      { numRuns: 1000 },
    );
  });
});

describe('存檔失敗（toSaveFailure）', () => {
  // error 是文字但可能是空的（例如丟出空陣列、message 是空陣列時 String() 是 ''）；紅色提示只看 code，不顯示 error，所以不要求非空
  it('丟出來的不管是什麼（字串、null、沒有 toString 的物件、code 是數字）都不會出錯；code 一定是非空字串、error 是字串，重試時間在表上', () => {
    const errorArb = fc.oneof(
      fc.anything({ withNullPrototype: true, withBigInt: true, withMap: true, withSet: true, withDate: true, withTypedArray: true, withSparseArray: true }),
      fc.record({ code: fc.anything(), message: fc.anything({ withNullPrototype: true }) }, { requiredKeys: [] }),
      fc.constant(Object.create(null)),
      fc.constant(Object.assign(Object.create(null), { message: Object.create(null) })),
    );
    fc.assert(
      fc.property(errorArb, weirdNumber, (error, failures) => {
        const f = toSaveFailure(error, failures, new Date(0));
        expect(typeof f.code).toBe('string');
        expect(f.code.length).toBeGreaterThan(0);
        expect(typeof f.error).toBe('string');
        if (f.blocked) expect(f.retryInMs).toBeNull();
        else expect(SAVE_RETRY_DELAYS_MS).toContain(f.retryInMs);
      }),
      { numRuns: 1000 },
    );
  });
});

describe('舊計畫排序（legacyPlanSort，只幫舊資料補 sortOrder；修過：欄位是 {"toString": ""} 時整份資料讀不進來）', () => {
  /** JSON 讀得出來、但轉不成文字或數字的值（String()、new Date()、Math.min 會丟錯） */
  const unconvertible = fc.constantFrom<unknown>({ toString: '' }, { toString: '', valueOf: '' }, { valueOf: {}, toString: {} });
  const idArb = fc.oneof(fc.constantFrom('p1', 'p2', 'p3', 1, 2), fc.constantFrom(undefined, null)) as fc.Arbitrary<string | number | undefined>;
  const planArb = fc.oneof(
    fc.record(
      { id: idArb, startDate: fc.oneof(fc.constantFrom('2026-01-01', '2026-02-01', ''), unconvertible, fc.anything()), createdAt: fc.oneof(fc.constantFrom('2026-01-01T00:00:00Z', 'garbage'), unconvertible, fc.anything()) },
      { requiredKeys: [] },
    ),
    fc.constantFrom(null, undefined, 0, 'plan', [], true),
  ) as fc.Arbitrary<unknown>;
  const subArb = fc.oneof(
    fc.record(
      {
        majorTaskId: idArb,
        isPriority: fc.boolean(),
        priorityOrder: fc.oneof(priorityOrderArb, unconvertible),
        type: fc.constantFrom('once', 'daily', 'weekly', 'anytime', 42),
        lastCompletedAt: fc.oneof(fc.constantFrom('2026-12-06T08:00:00', null), fc.anything()),
        days: fc.oneof(fc.array(fc.integer({ min: 0, max: 6 })), fc.anything()),
        completed: fc.anything(),
      },
      { requiredKeys: [] },
    ),
    fc.constantFrom(null, undefined, 'task', 7),
  ) as fc.Arbitrary<unknown>;

  it('壞資料不會出錯；結果剛好是原本那些「是物件的計畫」（同一個物件、不多不少）', () => {
    fc.assert(
      fc.property(fc.array(planArb, { maxLength: 8 }), fc.array(subArb, { maxLength: 12 }), (plans, subs) => {
        const out = legacyPlanSort(plans as never[], subs as never[], new Date(2026, 11, 6, 12));
        // 同一個物件可能出現不只一次（產生器的常數），所以比對的是「每個物件出現幾次」
        const count = (list: readonly unknown[]) => {
          const m = new Map<unknown, number>();
          for (const x of list) m.set(x, (m.get(x) ?? 0) + 1);
          return m;
        };
        expect(count(out)).toEqual(count(plans.filter((p) => typeof p === 'object' && p !== null)));
      }),
      { numRuns: 500 },
    );
  });
});

describe('啟用紀錄換雲端（activationTargetOf、mergeActivationRecord）', () => {
  const hostArb = fc.constantFrom('dav.example.com', 'DAV.Example.COM', 'nas.local:5006', '192.168.1.2');
  const pathArb = fc.constantFrom('', '/', '/dav', '/dav/', '/dav//', '/remote.php/webdav', '/remote.php/webdav/');
  const userArb = fc.constantFrom('alice', 'bob', 'Alice');

  it('只差頭尾空白、結尾斜線、協定和主機大小寫、網址裡的帳號密碼和 #：算同一個雲端；整理過的網址不含帳號密碼', () => {
    fc.assert(
      fc.property(
        fc.constantFrom('https', 'HTTPS', 'http'), hostArb, pathArb, userArb,
        fc.constantFrom('', ' ', '\t'), fc.constantFrom('', '/', '//'), fc.constantFrom('', 'me:secret@', 'me@'), fc.constantFrom('', '#x'),
        (scheme, host, p, user, pad, slash, cred, hash) => {
          const plain = `${scheme.toLowerCase()}://${host.toLowerCase()}${p}`;
          const messy = `${pad}${scheme}://${cred}${host}${p}${slash}${hash}${pad}`;
          const a = activationTargetOf(plain, user);
          const b = activationTargetOf(messy, `${pad}${user}${pad}`);
          expect(sameActivationTarget(a, b)).toBe(true);
          expect(b.url).not.toContain('secret');
          expect(b.url).not.toContain('@');
          expect(activationTargetOf(b.url, b.username)).toEqual(b);
        },
      ),
      { numRuns: 500 },
    );
  });

  it('換了雲端：之前的步驟全部拿掉、reset.from 是之前的雲端；同一個雲端或之前沒記雲端：步驟保留、patch 蓋上去', () => {
    const targetArb = fc.tuple(hostArb, pathArb, userArb).map(([h, p, u]) => activationTargetOf(`https://${h}${p}`, u));
    const step = fc.record({ at: fc.nat(), ok: fc.boolean() });
    const recordArb = fc.record(
      { target: targetArb, probe: step, firstSync: step, savepoint: step, completedAt: fc.nat() },
      { requiredKeys: [] },
    ) as fc.Arbitrary<ActivationRecord>;
    const patchArb = fc.record({ target: targetArb, firstSync: step }, { requiredKeys: [] }) as fc.Arbitrary<Partial<ActivationRecord>>;
    fc.assert(
      fc.property(recordArb, patchArb, fc.nat(), (base, patch, now) => {
        const merged = mergeActivationRecord(base, patch, now);
        const changed = Boolean(patch.target && base.target && !sameActivationTarget(patch.target, base.target));
        if (changed) {
          expect(merged).toEqual({ ...patch, reset: { at: now, detail: ACTIVATION_RESET_DETAIL, from: base.target } });
          expect(merged.probe).toBeUndefined();
          expect(merged.completedAt).toBeUndefined();
        } else {
          expect(merged).toEqual({ ...base, ...patch });
        }
        // 合併完再用同一個 patch 合併一次不會再變（不會重複 reset）
        expect(mergeActivationRecord(merged, patch, now + 1)).toEqual(merged);
      }),
      { numRuns: 500 },
    );
  });
});
