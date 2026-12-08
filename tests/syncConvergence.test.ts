import { describe, it, expect } from 'vitest';
import { World, describeFailure, generateScenario, runScenario } from './syncHarness.ts';
import type { Machine } from './syncHarness.ts';
import { revertTaskCompletion, deleteTask } from '../src/domain/taskActions.ts';
import { recordRuleViolation, undoRuleViolation } from '../src/domain/rules.ts';
import type { LifeSyncData, SubTask } from '../src/types/data.ts';
import { createRng } from './syncRandom.ts';

// 第 5 部分（P5）：多台裝置的隨機收斂測試（模擬世界在 syncHarness.ts）。
// 每個種子一個情境：2～4 台機器（之後可能有新裝置加入、整台被複製）、各自的時鐘（偏差幾分鐘、往回調、
// 約三成的情境有一台超前 100～300 天），隨機做 50 步（畫面上的操作、存檔、同步、離線、當機、載入舊備份、
// 整份還原、舊版程式改檔……），之後每台照隨機順序同步兩輪，檢查收斂、帳本、活著／刪除、資料規則，
// 再同步一輪不能寫任何東西。失敗時印出種子和對半縮小過的步驟清單。
//
// LIFESYNC_SYNC_ROUNDS：總共幾個隨機步驟（預設 2000，也就是 40 個情境；大量測試設成 20000 以上）
// LIFESYNC_SYNC_SEED：只跑某個種子（重現失敗用）

const ROUNDS = Number(process.env.LIFESYNC_SYNC_ROUNDS ?? 2000);
const STEPS_PER_SCENARIO = 50;
const ONLY = process.env.LIFESYNC_SYNC_SEED;
const SEEDS = ONLY ? [Number(ONLY)] : Array.from({ length: Math.max(1, Math.ceil(ROUNDS / STEPS_PER_SCENARIO)) }, (_, i) => i + 1);
const DAY = 24 * 3600 * 1000;

describe('隨機收斂（P5）', () => {
  it(`${SEEDS.length} 個情境 × ${STEPS_PER_SCENARIO} 步`, () => {
    const totals = { a8: 0, clones: 0, rotations: 0, ops: 0 };
    for (const seed of SEEDS) {
      const sc = generateScenario(seed, STEPS_PER_SCENARIO);
      const r = runScenario(sc);
      if (r.error) expect.fail(describeFailure(sc, r.error));
      totals.a8 += r.stats?.a8Events ?? 0;
      totals.clones += r.stats?.clone ? 1 : 0;
      totals.rotations += r.stats?.rotations ?? 0;
      totals.ops += r.stats?.ops ?? 0;
    }
    console.log(`P5：${SEEDS.length} 個情境、${totals.ops} 個操作；A8（兩台各自撤銷／刪除同一筆）${totals.a8} 件，整台複製 ${totals.clones} 次，換代號 ${totals.rotations} 次`);
  }, 1_800_000);
});

// ---------------------------------------------------------------------------
// 固定情境
// ---------------------------------------------------------------------------

/** 有完成紀錄的進行中重複任務 */
function countedTask(d: LifeSyncData): SubTask {
  const t = d.subTasks.find((s) => s.type !== 'precise' && d.taskHistory.some((h) => h.taskId === s.id));
  if (!t) throw new Error('測試資料裡要有完成過的重複任務');
  return t;
}

const screenOf = (m: Machine) => m.screen as LifeSyncData;
const taskIn = (m: Machine, id: string) => [...screenOf(m).subTasks, ...screenOf(m).archivedSubTasks].find((t) => t.id === id);

function settle(w: World) {
  const rounds = w.converge(2);
  return w.checkAll(rounds.slice(-w.machines.length));
}

describe('固定情境', () => {
  it('一台刪掉任務，另一台同時完成它：任務留下來（有提示），完成次數＝留下來的完成紀錄數', () => {
    const w = new World(12, { machines: 2 });
    const [m0, m1] = w.machines;
    const t = countedTask(screenOf(m0));
    w.apply(m0, 'deleteTask', (d) => ({ ...d, ...deleteTask(d, t.id).changes }));
    w.apply(m1, 'completeTarget', (d) => {
      const cur = d.subTasks.find((x) => x.id === t.id) as SubTask;
      const rec = { id: `rec-${t.id}`, taskId: t.id, title: cur.title, completedAt: new Date(w.now(m1)).toISOString(), rewardTickets: 1, type: cur.type };
      return { ...d, lotteryTickets: d.lotteryTickets + 1, taskHistory: [rec, ...d.taskHistory], subTasks: d.subTasks.map((x) => (x.id === t.id ? { ...x, completionCount: (x.completionCount ?? 0) + 1 } : x)) };
    });
    w.sync(m0);
    const r = w.sync(m1);
    expect(r.notices.some((n) => n.kind === 'keptAfterRemoteDelete' && n.record === `task:${t.id}`)).toBe(true);
    settle(w);
    const kept = taskIn(m0, t.id);
    expect(kept).toBeDefined();
    expect(kept?.completionCount).toBe(screenOf(m0).taskHistory.filter((h) => h.taskId === t.id).length);
    expect(kept?.completionCount).toBe(1);
  });

  it('A8：兩台在同步前各自撤銷同一筆完成：多扣一次（已決定不提示），帳本只放過這一種情況', () => {
    const w = new World(12, { machines: 2 });
    const [m0, m1] = w.machines;
    const t = countedTask(screenOf(m0));
    const revert = (d: LifeSyncData) => {
      const r = revertTaskCompletion(d, t.id, { clampCompletionCount: false });
      return r ? { ...d, ...r.changes } : null;
    };
    const before = taskIn(m0, t.id)?.completionCount ?? 0;
    expect(w.apply(m0, 'revertTask', revert)).toBe(true);
    expect(w.apply(m1, 'revertTask', revert)).toBe(true);
    const stats = settle(w);
    expect(stats.a8Events).toBeGreaterThanOrEqual(1);
    expect(taskIn(m0, t.id)?.completionCount).toBe(before - 2);
  });

  it('違反紀錄：兩台同時各記一次都留下、新的在前、各扣一次；兩台同時撤銷同一筆：紀錄刪一次，券加回兩次（已知限制）', () => {
    const w = new World(15, { machines: 2 });
    const [m0, m1] = w.machines;
    const rule = { id: 'rule-x', content: '不滑手機', penaltyTickets: 2 };
    w.apply(m0, 'addRule', (d) => ({ ...d, rules: [...d.rules, rule] }));
    settle(w);
    const start = screenOf(m0).lotteryTickets;
    w.apply(m0, 'violateRule', (d) => ({ ...d, ...recordRuleViolation(d, { rule, id: 'v-a', at: new Date(w.now(m0)).toISOString() }).changes }));
    w.apply(m1, 'violateRule', (d) => ({ ...d, ...recordRuleViolation(d, { rule, id: 'v-b', at: new Date(w.now(m1) + 60_000).toISOString() }).changes }));
    settle(w);
    for (const m of [m0, m1]) {
      expect(screenOf(m).ruleViolations.map((v) => v.id)).toEqual(['v-b', 'v-a']);
      expect(screenOf(m).lotteryTickets).toBe(start - 4);
    }
    const undo = (d: LifeSyncData) => {
      const r = undoRuleViolation(d, 'v-a');
      return r ? { ...d, ...r.changes } : null;
    };
    expect(w.apply(m0, 'undoViolation', undo)).toBe(true);
    expect(w.apply(m1, 'undoViolation', undo)).toBe(true);
    settle(w);
    for (const m of [m0, m1]) {
      expect(screenOf(m).ruleViolations.map((v) => v.id)).toEqual(['v-b']);
      expect(screenOf(m).lotteryTickets).toBe(start - 4 + 2 + 2);
    }
  });

  it('A2：兩台都刪了同一個任務，之後整份還原到刪除前：完成次數回到還原的值', () => {
    const w = new World(13, { machines: 2 });
    const [m0, m1] = w.machines;
    const t = countedTask(screenOf(m0));
    const snapshot = JSON.stringify(screenOf(m0));
    const original = t.completionCount;
    const del = (d: LifeSyncData) => ({ ...d, ...deleteTask(d, t.id).changes });
    w.apply(m0, 'deleteTask', del);
    w.apply(m1, 'deleteTask', del);
    settle(w);
    expect(taskIn(m0, t.id)).toBeUndefined();
    w.wholeRestore(m0, createRng(1), snapshot);
    settle(w);
    expect(taskIn(m1, t.id)?.completionCount).toBe(original);
  });

  it('整台機器（資料檔＋身分檔）被複製、兩台都繼續用：同步時抓到並換代號，最後裝置代號各不相同', () => {
    const w = new World(14, { machines: 2 });
    const [m0] = w.machines;
    const copy = w.cloneMachine(m0) as Machine;
    expect(copy.session?.deviceId).toBe(m0.session?.deviceId);
    w.edit(m0, 'addNote', createRng(1));
    w.edit(copy, 'addRule', createRng(2));
    w.sync(m0);
    const r = w.sync(copy);
    expect(r.rotated).toBe(true);
    expect(copy.rotations.map((x) => x.reason)).toEqual(['cloudNotLastUploaded']);
    const stats = settle(w);
    expect(stats.clone).toBe(true);
    expect(new Set(w.machines.map((m) => m.session?.deviceId)).size).toBe(3);
  });

  it('時鐘超前 200 天的裝置：照常合併、收斂', () => {
    const w = new World(15, { machines: 2, farFutureMs: 200 * DAY });
    const [m0, m1] = w.machines;
    w.edit(m1, 'addNote', createRng(3));
    w.edit(m0, 'addRule', createRng(4));
    const stats = settle(w);
    expect(stats.machines).toBe(2);
    expect(screenOf(m0).notes.length).toBe(screenOf(m1).notes.length);
  });

  it('A3：時鐘超前一年以上的裝置，它的雲端檔整個擋下不合併（有提示）', () => {
    const w = new World(16, { machines: 2, farFutureMs: 400 * DAY });
    const [m0, m1] = w.machines;
    w.edit(m1, 'addNote', createRng(3));
    w.sync(m1);
    const notesBefore = screenOf(m0).notes.length;
    const r = w.sync(m0);
    expect(r.notices.some((n) => n.kind === 'absurdClockFile' && n.deviceId === m1.session?.deviceId)).toBe(true);
    expect(screenOf(m0).notes.length).toBe(notesBefore);
    expect(screenOf(m1).notes.length).toBe(notesBefore + 1);
  });

  describe('載入舊備份之後的修改不會輸給自己以前的修改（A4 的 lastCommittedClock）', () => {
    /** 這台跟上時鐘超前 200 天的裝置後改了任務名稱、上傳；之後資料檔退回到跟上之前的備份，再改一次名稱 */
    function run(useClockFloor: boolean) {
      const w = new World(7, { machines: 2, farFutureMs: 200 * DAY });
      w.useClockFloor = useClockFloor;
      const [m0, m1] = w.machines;
      const id = screenOf(m0).subTasks[0].id;
      const rename = (title: string) => w.apply(m0, `rename:${title}`, (d) => ({ ...d, subTasks: d.subTasks.map((t) => (t.id === id ? { ...t, title } : t)) }));
      w.time += DAY;
      rename('第一次');
      w.save(m0); // 前一天的資料檔進備份
      w.edit(m1, 'addNote', createRng(1));
      w.sync(m1);
      w.sync(m0); // 時鐘跟上 m1
      rename('第二次');
      w.sync(m0);
      w.restoreStaleBackup(m0, createRng(3));
      rename('最後一次');
      w.sync(m0);
      return { w, title: () => screenOf(m0).subTasks.find((t) => t.id === id)?.title };
    }

    it('身分檔的 lastCommittedClock 交給 SyncSession：最後的名稱是最後一次改的', () => {
      const { w, title } = run(true);
      settle(w);
      expect(title()).toBe('最後一次');
    });

    it('（修正前的行為）不給的話，最後一次的修改輸給退回之前的修改；隨機測試的「只有一台寫過的欄位」檢查會抓到', () => {
      const { w, title } = run(false);
      expect(() => settle(w)).toThrow(/只有 m0 寫過/);
      expect(title()).toBe('第二次');
    });
  });
});

// 模擬世界的「載入最近備份」照一般開檔處理（強制換代號），所以會重複算。電腦版（src/platform/desktopSync.ts 的 restoreFromBackup）
// 先看雲端是否已經有這台之後寫的狀態，有的話只用備份記得的內容開，不會重複算：見 tests/desktopSync.test.ts「載入最近備份」。
// 只剩連不上雲端、雲端檔讀不出來（判斷不了）時還會發生（src/sync/backupRestore.ts）。
describe('已知限制（記錄現在的行為，不是想要的結果）', () => {
  it('舊版程式改過、還沒蓋戳記的資料檔進了每日備份，之後同步出去又「載入最近備份」：那次的扣券會再算一次', () => {
    const w = new World(17, { machines: 2 });
    w.backupUntracked = true;
    const [m0] = w.machines;
    w.time += DAY;
    // 舊版程式（不認得 _sync）扣了 3 張券
    m0.session = null;
    m0.screen = null;
    const disk = m0.disk as { text: string; ops: Set<number> };
    const parsed = JSON.parse(disk.text) as LifeSyncData & { _sync: { deviceId: string; counters: Record<string, never>; base: object } };
    const next = { ...parsed, lotteryTickets: parsed.lotteryTickets - 3 };
    const op = w.recordOp(m0, 'old:spend', parsed, next, disk.ops, parsed._sync.deviceId, parsed._sync);
    m0.disk = { text: JSON.stringify(next, null, 2), ops: new Set([...disk.ops, op]), untracked: true };
    // 新版開檔：補蓋戳記、存檔（今天第一次存檔，先把舊版改過的資料檔備份起來）、同步出去
    w.load(m0);
    expect(m0.backups.at(-1)?.untracked).toBe(true);
    w.sync(m0);
    // 資料檔壞掉，載入最近備份（強制換代號）：舊版扣的 3 張用新代號再扣一次
    w.restoreStaleBackup(m0, createRng(0));
    w.converge(2);
    expect(screenOf(m0).lotteryTickets).toBe(w.startTickets - 6);
    expect(() => w.checkAll([])).toThrow(/抽卡券帳本對不上/);
  });
});
