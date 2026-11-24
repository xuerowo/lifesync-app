import { describe, it, expect } from 'vitest';
import { EDIT_OPS, EDIT_WEIGHTS, TZ, World, check, checkNoDuplicateIds } from './syncHarness.ts';
import type { Machine, OpSet } from './syncHarness.ts';
import { SyncSessionError } from '../src/sync/session.ts';
import type { SyncSession } from '../src/sync/session.ts';
import type { ApplySyncResult } from '../src/sync/applySync.ts';
import { withLocalOnly } from '../src/sync/index.ts';
import { toSharedMeta } from '../src/sync/metaIo.ts';
import { stringifyDataFile } from '../src/sync/size.ts';
import type { CloudDoc } from '../src/sync/model.ts';
import type { LifeSyncData } from '../src/types/data.ts';
import { createRng } from './syncRandom.ts';
import type { Rng } from './syncRandom.ts';

// 第 5 部分（P5b）：一台裝置在「畫面 + 0.5 秒延遲存檔 + 存檔佇列 + 同步」之間交錯的隨機測試（A1、A32、A33、A46）。
// 用虛擬時間的事件佇列模擬（不是真的 React、計時器、檔案）：
// - 用戶改資料：screen = session.derive(prev, next)，0.5 秒後存檔（每次改都重新計時；計時器抓的是排程當時的資料）
// - 存檔：先把身分檔的存檔序號加 1（A4），prepareSave，排進一個一次寫一個的佇列；寫入要花時間、可能失敗；
//   關視窗時的同步存檔（saveSync）會讓還在排隊的舊寫入變成「被取代」（不 commit），和 electron/storage.ts 一樣
// - 同步：先把等著的存檔立刻存、讀雲端（要花時間）、用當時畫面的資料計算；裝進畫面前畫面已經換了就丟掉重算（A46）；
//   裝進去之後存檔，等寫進資料檔（commit）才上傳那份（S1-3b）
// - 當機：還沒寫完的寫入可能寫完也可能沒有；計時器、同步都不見；重新開檔（身分檔的序號比檔案新就換代號，A33）
// - 偶爾拿舊的、或不是這個 session 的資料物件去存（舊計時器、StrictMode 重跑），prepareSave 要照獨立的家譜模型接受或拒絕
// 同時另一台（m1，World 的一般機器）隨機改資料、同步。最後讓這台安靜下來，兩台照一般流程同步兩輪，用 P5 的所有檢查，
// 另外檢查：寫進過資料檔的操作最後都還在（沒有東西不見）、每次接受的存檔都包含上一次接受的存檔的所有操作（不會把新的改回去）。
//
// LIFESYNC_SESSION_ROUNDS：情境數（預設 30，每個情境 150 個事件）；LIFESYNC_SESSION_SEED：只跑某個種子（失敗時印出最後發生的事）

const SCENARIOS = Number(process.env.LIFESYNC_SESSION_ROUNDS ?? 30);
const EVENTS = 150;
const EDIT_ENTRIES = Object.entries(EDIT_WEIGHTS).filter(([k]) => k !== 'pomodoro' && k !== 'settlePomodoro');

type Data = LifeSyncData;

interface Lineage {
  gen: number;
  order: number;
}

interface PendingWrite {
  seq: number;
  gen: number;
  text: string;
  ops: OpSet;
  fail: boolean;
  doneAt: number;
}

interface SyncRun {
  phase: 'fetch' | 'compute' | 'install' | 'awaitCommit';
  remotes: { doc: CloudDoc; ops: OpSet }[];
  basis?: Data;
  result?: ApplySyncResult;
  rescued?: OpSet;
  retries: number;
  targetSeq?: number;
  waits: number;
}

type Event = { at: number; n: number; run: () => void };

class AppSim {
  readonly w: World;
  readonly m: Machine;
  readonly peer: Machine;
  readonly rng: Rng;
  private queue: Event[] = [];
  private n = 0;
  /** 每個資料物件含有哪些操作 */
  private objOps = new WeakMap<object, OpSet>();
  /** 獨立的家譜模型（和 SyncSession 的實作分開寫，用來核對 prepareSave 該不該接受） */
  private lineage = new WeakMap<object, Lineage>();
  private gen = 0;
  private order = 0;
  private baseOrder = 0;
  /** 畫面出現過的資料物件（拿來試存舊的） */
  private history: Data[] = [];
  private lastAccepted: OpSet = new Set();
  private debounce: { token: number; data: Data } | null = null;
  private token = 0;
  private writes: PendingWrite[] = [];
  private busy: PendingWrite | null = null;
  private generation = 0;
  private committedGeneration = 0;
  /** 最後一次 commit 的寫入含有哪些操作（上傳的就是這份） */
  private committedOps: OpSet = new Set();
  private sync: SyncRun | null = null;
  private open = true;
  /** 安靜下來的階段：寫入不再失敗 */
  private calm = false;
  /** 寫進過資料檔的操作（最後一定都要在） */
  readonly everCommitted: OpSet = new Set();
  /** 發生過的事（失敗時印最後幾行） */
  readonly trace: string[] = [];
  readonly stats = { edits: 0, saves: 0, rejected: 0, superseded: 0, failed: 0, syncs: 0, installs: 0, discarded: 0, crashes: 0, closes: 0, uploads: 0 };

  constructor(seed: number) {
    this.w = new World(seed, { machines: 2 });
    this.m = this.w.machines[0];
    this.peer = this.w.machines[1];
    this.rng = createRng(seed * 31 + 7);
    this.adoptLoaded();
  }

  // ---- 事件佇列 ----

  private at(delay: number, run: () => void): void {
    this.queue.push({ at: this.w.time + Math.max(0, Math.round(delay)), n: ++this.n, run });
    this.queue.sort((a, b) => a.at - b.at || a.n - b.n);
  }

  private step(): boolean {
    const e = this.queue.shift();
    if (!e) return false;
    this.w.time = Math.max(this.w.time, e.at);
    e.run();
    return true;
  }

  private note(text: string): void {
    this.trace.push(`${this.w.time - 1_700_000_000_000} ${text}`);
  }

  private opsText(ops: OpSet | undefined): string {
    return ops ? [...ops].filter((x) => x !== 0).sort((a, b) => a - b).join(',') : '-';
  }

  // ---- 家譜模型 ----

  private session(): SyncSession {
    check(this.m.session, '這台沒有 session');
    return this.m.session;
  }

  /** 開檔或裝進同步結果：新的一代 */
  private newGeneration(data: Data, ops: OpSet): void {
    this.gen += 1;
    this.order += 1;
    this.lineage.set(data, { gen: this.gen, order: this.order });
    this.baseOrder = this.order;
    this.objOps.set(data, ops);
    this.setScreen(data);
  }

  private setScreen(data: Data): void {
    this.m.screen = data;
    this.m.memOps = this.objOps.get(data) as OpSet;
    this.history.push(data);
    if (this.history.length > 12) this.history.shift();
    check(this.session().isCurrent(data), '畫面上的資料不能存（不是這一代、或比已存的舊）');
  }

  /** 開檔之後（World.load）：畫面換成讀出來的資料 */
  private adoptLoaded(): void {
    const disk = this.m.disk as { ops: OpSet };
    this.committedOps = disk.ops;
    this.newGeneration(this.m.screen as Data, disk.ops);
    this.lastAccepted = disk.ops;
  }

  // ---- 用戶 ----

  userEdit(): void {
    if (!this.open) return;
    const before = this.m.screen as Data;
    let after: Data | null = null;
    let kind = '';
    for (let i = 0; i < 4 && !after; i++) {
      kind = pickWeighted(this.rng, EDIT_ENTRIES);
      after = EDIT_OPS[kind](before, this.w.ctx(this.m, this.rng));
    }
    if (!after || after === before) return;
    const id = this.w.recordOp(this.m, kind, before, after, this.objOps.get(before) as OpSet, this.session().deviceId, this.session().head.counters);
    const next = this.session().derive(before, after);
    if (this.rng.chance(0.2)) check(this.session().derive(before, after) === next, 'derive 重跑（StrictMode）結果不同');
    const prevTag = this.lineage.get(before) as Lineage;
    this.order += 1;
    this.lineage.set(next, { gen: prevTag.gen, order: this.order });
    this.objOps.set(next, new Set([...(this.objOps.get(before) as OpSet), id]));
    this.setScreen(next);
    this.m.dirty = true;
    this.stats.edits += 1;
    this.note(`edit #${id} ${kind}`);
    this.scheduleSave(next);
  }

  private scheduleSave(data: Data): void {
    const token = ++this.token;
    this.debounce = { token, data };
    this.at(500, () => {
      if (this.debounce?.token !== token || !this.open) return;
      this.debounce = null;
      this.save(data);
    });
  }

  // ---- 存檔 ----

  /** prepareSave（會照家譜模型核對）＋排進寫入佇列；回傳寫入序號，拒絕時是 null */
  private save(data: Data): number | null {
    const s = this.session();
    const tag = this.lineage.get(data);
    const expected = !!tag && tag.gen === this.gen && tag.order >= this.baseOrder;
    // A4：存檔序號先加 1 寫進身分檔，才寫資料檔（被拒絕的不寫，也不用加）
    const saveNo = this.m.identity.saveNo + 1;
    let prepared;
    try {
      prepared = s.prepareSave(data, saveNo);
      this.m.identity = { ...this.m.identity, saveNo };
    } catch (err) {
      check(err instanceof SyncSessionError, () => `prepareSave 丟了不是 SyncSessionError 的錯誤：${String(err)}`);
      check(!expected, () => `prepareSave 拒絕了該接受的資料（${(err as SyncSessionError).code}）`);
      this.stats.rejected += 1;
      this.note(`save rejected ${(err as SyncSessionError).code}`);
      return null;
    }
    check(expected, 'prepareSave 接受了不該接受的資料（不是這一代、比已存的舊、或不是這個 session 的）');
    const ops = this.objOps.get(data) as OpSet;
    for (const op of this.lastAccepted) check(ops.has(op), () => `存檔會把操作 ${op} 改回去（不包含上一次存的操作）`);
    this.lastAccepted = ops;
    this.baseOrder = (tag as Lineage).order;
    this.stats.saves += 1;
    this.note(`save seq ${prepared.seq} saveNo ${saveNo} ops ${this.opsText(ops)}`);
    this.writes.push({ seq: prepared.seq, gen: ++this.generation, text: stringifyDataFile(prepared.payload), ops, fail: !this.calm && this.rng.chance(0.06), doneAt: 0 });
    this.pump();
    return prepared.seq;
  }

  private pump(): void {
    if (this.busy || this.writes.length === 0) return;
    const job = this.writes.shift() as PendingWrite;
    this.busy = job;
    job.doneAt = this.w.time + 20 + this.rng.int(400);
    this.at(job.doneAt - this.w.time, () => {
      if (this.busy !== job) return;
      this.finishWrite(job);
      this.busy = null;
      this.pump();
    });
  }

  private finishWrite(job: PendingWrite): void {
    if (this.committedGeneration > job.gen) {
      this.stats.superseded += 1;
      this.note(`write seq ${job.seq} superseded`);
      return;
    }
    if (job.fail) {
      this.stats.failed += 1;
      this.note(`write seq ${job.seq} failed`);
      this.m.dirty = true;
      return;
    }
    this.commitWrite(job);
  }

  private commitWrite(job: Pick<PendingWrite, 'seq' | 'gen' | 'text' | 'ops'>): void {
    this.m.disk = { text: job.text, ops: job.ops };
    this.committedOps = job.ops;
    this.note(`commit seq ${job.seq} ops ${this.opsText(job.ops)}`);
    this.committedGeneration = Math.max(this.committedGeneration, job.gen);
    check(this.session().commit(job.seq), () => `commit(${job.seq}) 失敗`);
    this.m.identity = { ...this.m.identity, lastCommittedClock: this.session().committedState.meta.clock };
    for (const op of job.ops) this.everCommitted.add(op);
    if (this.objOps.get(this.m.screen as Data) === job.ops && !this.debounce) this.m.dirty = false;
  }

  /**
   * 拿舊的（或不是這個 session 的）資料物件去存：計時器抓到的舊資料、複製出來的物件、從複製的物件再改出來的物件。
   * 也拿去當同步的計算基準（session.sync 要和 prepareSave 一樣拒絕）
   */
  staleSave(): void {
    if (!this.open) return;
    const r = this.rng.next();
    let pick: Data;
    if (r < 0.15) pick = structuredClone(this.m.screen) as Data;
    else if (r < 0.25) {
      const clone = structuredClone(this.m.screen) as Data;
      pick = this.session().derive(clone, { ...clone, lotteryTickets: clone.lotteryTickets + 1 });
    } else pick = this.rng.pick(this.history);
    if (!this.lineage.has(pick)) this.objOps.set(pick, new Set());
    if (this.rng.chance(0.3)) {
      const tag = this.lineage.get(pick);
      const expected = !!tag && tag.gen === this.gen && tag.order >= this.baseOrder;
      let accepted = true;
      try {
        this.session().sync(pick, []);
      } catch (err) {
        check(err instanceof SyncSessionError, () => `session.sync 丟了不是 SyncSessionError 的錯誤：${String(err)}`);
        accepted = false;
      }
      check(accepted === expected, () => `session.sync ${accepted ? '接受了不該接受' : '拒絕了該接受'}的計算基準`);
      return;
    }
    this.save(pick);
  }

  // ---- 關視窗、當機、重新開啟 ----

  /** 關視窗：同步存檔（saveSync）畫面上的資料，取代還在排隊的寫入；之後重新開啟 */
  close(): void {
    if (!this.open) return;
    this.debounce = null;
    const s = this.session();
    const saveNo = this.m.identity.saveNo + 1;
    this.m.identity = { ...this.m.identity, saveNo };
    const prepared = s.prepareSave(this.m.screen as Data, saveNo);
    const ops = this.objOps.get(this.m.screen as Data) as OpSet;
    this.commitWrite({ seq: prepared.seq, gen: ++this.generation, text: stringifyDataFile(prepared.payload), ops });
    // 還在排隊、正在寫的舊寫入之後才跑完：都被取代（不 commit、不蓋掉資料檔）
    for (const job of [...(this.busy ? [this.busy] : []), ...this.writes]) this.finishWrite(job);
    this.stats.closes += 1;
    this.note('close');
    this.shutdown(false);
  }

  /** 當機：正在寫的那一筆可能寫完也可能沒有；其他都不見 */
  crash(): void {
    if (!this.open) return;
    if (this.busy && this.rng.chance(0.5) && this.committedGeneration <= this.busy.gen && !this.busy.fail) this.commitWrite(this.busy);
    this.stats.crashes += 1;
    this.note('crash');
    this.shutdown(true);
  }

  private shutdown(crashed: boolean): void {
    this.open = false;
    this.debounce = null;
    this.writes = [];
    this.busy = null;
    this.sync = null;
    this.queue = this.queue.filter((e) => e.run === this.peerAction);
    // 身分檔的序號已經加 1、資料檔沒寫成功的情況：重新開檔時換代號（A4、A33）
    this.at(crashed ? 200 + this.rng.int(2000) : 100, () => this.reopen());
  }

  private reopen(): void {
    this.m.session = null;
    this.m.screen = null;
    const before = this.m.identity.saveNo;
    this.w.load(this.m);
    // World.load 開檔有變動時會立刻存一次（同步寫入）
    if (this.m.identity.saveNo !== before) {
      this.generation += 1;
      this.committedGeneration = this.generation;
      for (const op of (this.m.disk as { ops: OpSet }).ops) this.everCommitted.add(op);
    }
    this.history = [];
    this.adoptLoaded();
    this.note(`reopen ${this.session().deviceId} rotations ${this.m.rotations.length} disk ops ${this.opsText(this.m.disk?.ops)}`);
    this.m.dirty = false;
    this.open = true;
  }

  // ---- 同步 ----

  startSync(): void {
    if (!this.open || this.sync) return;
    this.stats.syncs += 1;
    // 等著的存檔立刻存
    if (this.debounce) {
      const d = this.debounce.data;
      this.debounce = null;
      this.save(d);
    }
    const run: SyncRun = { phase: 'fetch', remotes: [], retries: 0, waits: 0 };
    this.sync = run;
    this.at(30 + this.rng.int(600), () => {
      if (this.sync !== run) return;
      run.remotes = this.w.readableFiles(this.m, () => true, this.session().deviceId).map((f) => ({ doc: f.doc, ops: f.ops }));
      run.phase = 'compute';
      this.note(`sync fetched ${run.remotes.map((f) => this.opsText(f.ops)).join(' | ')}`);
      this.compute(run);
    });
  }

  private compute(run: SyncRun): void {
    const basis = this.m.screen as Data;
    run.basis = basis;
    const r = this.session().sync(basis, run.remotes.map((f) => f.doc), { offsetMinutes: TZ });
    if (!r.changed) {
      this.upload(run);
      return;
    }
    const merged = this.w.withRescues(this.m, new Set([...(this.objOps.get(basis) as OpSet), ...run.remotes.flatMap((f) => [...f.ops])]), r.notices, this.session().deviceId);
    run.result = r;
    run.rescued = merged;
    run.phase = 'install';
    // 交給畫面（setData）要等一下；這段時間用戶可能又改了資料
    this.at(this.rng.int(80), () => {
      if (this.sync !== run) return;
      if (this.m.screen !== basis) {
        this.stats.discarded += 1;
        this.note('sync result discarded (screen changed)');
        run.retries += 1;
        if (run.retries > 3) {
          this.sync = null;
          return;
        }
        this.compute(run);
        return;
      }
      const s = this.session();
      const installed = s.install(withLocalOnly(r.content, basis as unknown as Record<string, unknown>) as unknown as Data, r.meta);
      checkNoDuplicateIds(installed, '裝進畫面的同步結果');
      this.note(`install ops ${this.opsText(merged)}`);
      this.newGeneration(installed, merged);
      this.lastAccepted = new Set([...this.lastAccepted].filter((op) => merged.has(op)));
      this.stats.installs += 1;
      this.m.dirty = true;
      run.targetSeq = this.save(installed) ?? undefined;
      run.phase = 'awaitCommit';
      this.upload(run);
    });
  }

  /** 等這次同步的存檔寫進資料檔，再上傳寫進資料檔的那份 */
  private upload(run: SyncRun): void {
    const s = this.session();
    if (run.targetSeq !== undefined && s.committedState.seq < run.targetSeq) {
      if (++run.waits > 30) {
        this.sync = null;
        return;
      }
      this.at(100, () => {
        if (this.sync === run) this.upload(run);
      });
      return;
    }
    this.at(30 + this.rng.int(400), () => {
      if (this.sync !== run) return;
      this.sync = null;
      const s2 = this.session();
      const meta = s2.committedState.meta;
      if (meta.deviceId !== s2.deviceId) return;
      const text = JSON.stringify({ ...meta.base, _sync: toSharedMeta(meta) });
      const ops = this.committedOps;
      const cur = this.w.cloud.get(meta.deviceId);
      if (cur?.text !== text) {
        if (cur) this.w.cloudHistory.push(cur.text);
        this.w.cloud.set(meta.deviceId, { text, saveNo: meta.saveNo, ops });
        for (const op of ops) this.w.uploaded.add(op);
        this.stats.uploads += 1;
        this.note(`upload ${meta.deviceId} seq ${s2.committedState.seq} ops ${this.opsText(ops)}`);
      }
      this.m.identity = { ...this.m.identity, lastUploaded: text };
    });
  }

  // ---- 另一台、用戶的節奏 ----

  readonly peerAction = (): void => {
    const r = this.rng.next();
    if (r < 0.55) this.w.edit(this.peer, pickWeighted(this.rng, EDIT_ENTRIES), this.rng);
    else if (r < 0.65 && this.peer.dirty) this.w.save(this.peer);
    else {
      const rep = this.w.sync(this.peer);
      this.note(`peer sync changed=${rep.changed} uploaded=${rep.uploaded} peer ops ${this.opsText(this.peer.memOps)}`);
    }
  };

  /** 隨機排一個事件 */
  schedule(): void {
    const r = this.rng.next();
    const delay = 50 + this.rng.int(750);
    if (r < 0.5) this.at(delay, () => this.userEdit());
    else if (r < 0.62) this.at(delay, () => this.startSync());
    else if (r < 0.75) this.at(delay, this.peerAction);
    else if (r < 0.82) this.at(delay, () => this.staleSave());
    else if (r < 0.86) this.at(delay, () => this.crash());
    else if (r < 0.89) this.at(delay, () => this.close());
    else this.at(this.rng.int(200), () => undefined);
  }

  /** 跑 count 個隨機事件 */
  run(count: number): void {
    for (let i = 0; i < count; i++) {
      this.schedule();
      this.step();
    }
  }

  /** 安靜下來：沒有新的事件、寫入都不再失敗，把等著的事做完，再存一次、同步一次 */
  quiesce(): void {
    this.calm = true;
    for (const wr of this.writes) wr.fail = false;
    if (this.busy) this.busy.fail = false;
    for (let guard = 0; this.queue.length > 0 && guard < 10_000; guard++) this.step();
    if (!this.open) this.reopen();
    if (this.m.dirty) {
      this.save(this.m.screen as Data);
      for (let guard = 0; this.queue.length > 0 && guard < 10_000; guard++) this.step();
    }
    this.sync = null;
    this.startSync();
    for (let guard = 0; this.queue.length > 0 && guard < 10_000; guard++) this.step();
    check(!this.sync && this.writes.length === 0 && !this.busy, '安靜下來之後還有同步或寫入沒做完');
    const onScreen = this.opsText(this.objOps.get(this.m.screen as Data));
    check(this.m.disk && onScreen === this.opsText(this.m.disk.ops), () => `安靜下來之後畫面的資料沒有寫進資料檔：畫面 ${onScreen}，資料檔 ${this.opsText(this.m.disk?.ops)}`);
    this.m.dirty = false;
  }
}

function pickWeighted(rng: Rng, entries: readonly [string, number][]): string {
  const total = entries.reduce((s, [, w]) => s + w, 0);
  let x = rng.next() * total;
  for (const [name, w] of entries) {
    x -= w;
    if (x < 0) return name;
  }
  return entries[entries.length - 1][0];
}

function runSessionScenario(seed: number) {
  const app = new AppSim(seed);
  try {
    return finishScenario(app);
  } catch (err) {
    (err as { trace?: string[] }).trace = app.trace;
    throw err;
  }
}

function finishScenario(app: AppSim) {
  app.run(EVENTS);
  app.quiesce();
  const rounds = app.w.converge(2);
  const stats = app.w.checkAll(rounds.slice(-app.w.machines.length));
  for (const r of app.w.converge(1)) check(!r.changed && !r.saved && !r.uploaded && !r.rotated, '收斂後再同步一輪還在變');
  const final = app.w.finalOps();
  for (const op of app.everCommitted) check(final.has(op), () => `操作 ${op}（${app.w.ops.get(op)?.kind}）寫進過資料檔，最後卻不見了`);
  return { app, stats };
}

describe('SyncSession 和存檔、同步交錯（P5b）', () => {
  it(`${SCENARIOS} 個情境 × ${EVENTS} 個事件`, () => {
    const sum = { edits: 0, saves: 0, rejected: 0, superseded: 0, failed: 0, syncs: 0, installs: 0, discarded: 0, crashes: 0, closes: 0, uploads: 0 };
    const seeds = process.env.LIFESYNC_SESSION_SEED ? [Number(process.env.LIFESYNC_SESSION_SEED)] : Array.from({ length: SCENARIOS }, (_, i) => i + 1);
    for (const seed of seeds) {
      let app: AppSim | null = null;
      try {
        app = runSessionScenario(seed).app;
      } catch (err) {
        expect.fail(`P5b 失敗：種子 ${seed}（LIFESYNC_SESSION_SEED=${seed} 只跑這個）\n${(err as Error).message}\n最後發生的事：\n${(err as { trace?: string[] }).trace?.slice(-40).join('\n') ?? ''}`);
      }
      for (const k of Object.keys(sum) as (keyof typeof sum)[]) sum[k] += app.stats[k];
    }
    console.log(`P5b：${JSON.stringify(sum)}`);
    // 確定真的有交錯到：有被拒絕的舊資料、被丟掉重算的同步結果、被取代的寫入、當機
    expect(sum.rejected).toBeGreaterThan(0);
    expect(sum.discarded).toBeGreaterThan(0);
    expect(sum.installs).toBeGreaterThan(0);
    expect(sum.crashes).toBeGreaterThan(0);
  }, 600_000);
});
