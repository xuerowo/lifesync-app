import { describe, it, expect } from 'vitest';
import { SyncSession } from '../src/sync/session.ts';
import { convertLegacy } from '../src/sync/convert.ts';
import { measureSyncSize, stringifyDataFile } from '../src/sync/size.ts';
import type { SyncSizeReport } from '../src/sync/size.ts';
import type { LifeSyncData, SubTask } from '../src/types/data.ts';
import { DATA_SET, DEV_A, clockFor, fakeNow, fakeUuid, generateData } from './syncFixtures.ts';
import { createRng } from './syncRandom.ts';

const kb = (n: number) => `${(n / 1024).toFixed(1)} KB`;
function describeSize(label: string, r: SyncSizeReport): string {
  const p = r.parts;
  return (
    `${label}: 資料 ${kb(r.dataBytes)}，_sync ${kb(r.syncBytes)}（base ${kb(r.baseBytes)}、戳記 ${kb(p.stamps)}、建立時間 ${kb(p.created)}、` +
    `位置鍵 ${kb(p.pos)}、刪除記號 ${kb(p.deleted)}、計數器 ${kb(p.counters)}），整個檔案 ${kb(r.totalBytes)} = 現在的 ${r.ratio.toFixed(2)} 倍`
  );
}

describe('stringifyDataFile', () => {
  it('沒有 _sync 時和 JSON.stringify(…, null, 2) 一模一樣；有的話 _sync 寫成一行，讀回來相同', () => {
    const data = generateData({ seed: 2, history: 20 });
    expect(stringifyDataFile(data as unknown as Record<string, unknown>)).toBe(JSON.stringify(data, null, 2));
    const payload = { ...data, _sync: { formatVersion: 1, base: { a: [1, 2] }, pos: { x: 'a0' } } };
    const text = stringifyDataFile(payload);
    expect(JSON.parse(text)).toEqual(payload);
    const lines = text.split('\n');
    expect(lines.at(-2)?.startsWith('  "_sync": {"formatVersion":1')).toBe(true);
    expect(JSON.parse(stringifyDataFile({ _sync: { a: 1 } }))).toEqual({ _sync: { a: 1 } });
  });
});

describe('資料檔大小（第 1 階段計畫草稿第 16 點：目標是整個檔案不超過現在的 2.5 倍左右）', () => {
  it('約 350 KB 的資料：轉換後、再用三個月之後', () => {
    const data = generateData({ seed: 42, plans: 16, tasksPerPlan: 6, history: 600, rewards: 120, pomodoros: 28, notes: 12 });
    const now = fakeNow();
    const conv = convertLegacy(data, DEV_A, clockFor(DEV_A, now), { dataSetId: DATA_SET });
    const { session, data: d0 } = SyncSession.start(conv.content, conv.meta, { now });
    let current = d0;
    let saveNo = 1;
    const save = () => {
      const r = session.prepareSave(current, saveNo++);
      session.commit(r.seq);
      return r.payload;
    };
    const atConversion = measureSyncSize(save());

    // 三個月：每天完成 4 個任務（新的完成紀錄、完成次數、lastCompletedAt），抽 1 次卡，一輪番茄鐘，偶爾改任務、刪紀錄
    const rng = createRng(5);
    const tasks = () => current.subTasks.filter((t) => t.type !== 'precise');
    const edit = (fn: (d: LifeSyncData) => LifeSyncData) => {
      current = session.derive(current, fn(current));
    };
    for (let day = 0; day < 90; day++) {
      for (let i = 0; i < 4; i++) {
        const t = rng.pick(tasks());
        const at = new Date(Date.UTC(2026, 11, 1) + day * 86400_000 + i * 3600_000).toISOString();
        edit((d) => ({
          ...d,
          subTasks: d.subTasks.map((s): SubTask => (s.id === t.id ? { ...s, completionCount: (s.completionCount ?? 0) + 1, lastCompletedAt: at } : s)),
          taskHistory: [
            { id: fakeUuid(rng), taskId: t.id, title: t.title, majorTaskTitle: '計畫', indicatorId: t.indicatorId, completedAt: at, type: t.type, rewardTickets: 1 },
            ...d.taskHistory,
          ],
          lotteryTickets: d.lotteryTickets + 1,
        }));
        save();
      }
      edit((d) => ({
        ...d,
        lotteryTickets: d.lotteryTickets - 1,
        rewardHistory: [
          { id: fakeUuid(rng), rarity: 'N', prize: { type: 'text', content: '獎品' }, timestamp: new Date(Date.UTC(2026, 11, 1) + day * 86400_000).toISOString(), claimed: false, odds: { N: 50, R: 25, SR: 15, SSR: 8, UR: 2 } },
          ...d.rewardHistory,
        ],
      }));
      save();
      if (day % 3 === 0) {
        const t = rng.pick(current.subTasks);
        edit((d) => ({ ...d, subTasks: d.subTasks.map((s) => (s.id === t.id ? { ...s, title: `${s.title}!`, startTime: '08:00' } : s)) }));
        save();
      }
      if (day % 10 === 0) {
        edit((d) => ({ ...d, taskHistory: d.taskHistory.filter((_, i) => i !== 5) }));
        save();
      }
    }
    const after = measureSyncSize(save());

    console.log(describeSize('轉換後', atConversion));
    console.log(describeSize('用了三個月之後（多了 360 筆完成紀錄、90 筆抽卡）', after));
    expect(atConversion.dataBytes).toBeGreaterThan(330 * 1024);
    expect(atConversion.dataBytes).toBeLessThan(400 * 1024);
    expect(atConversion.ratio).toBeLessThan(2.5);
    expect(after.ratio).toBeLessThan(2.5);
    // 整份縮排寫出來會大很多（第 1 階段計畫草稿第 16 點）：一行的寫法要明顯比較小
    const pretty = new TextEncoder().encode(JSON.stringify(save(), null, 2)).length;
    console.log(`同樣內容整份縮排：${kb(pretty)}（一行寫法 ${kb(after.totalBytes)}）`);
    expect(after.totalBytes).toBeLessThan(pretty);
  });
});
