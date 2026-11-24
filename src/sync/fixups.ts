// 同步核心：合併後的整理（postMergeFixups）。
// 設計見手機同步設計第 5 節、第 1 階段計畫草稿第 12 點、第 1 階段計畫修訂 A5、A6、A21，決策紀錄 Q13。
//
// 兩台各自做的事單獨看都合理，合在一起可能違反規則（例如一台完成計畫、另一台同時在計畫裡加任務）。
// 這裡把合併結果整理成合乎規則的樣子：
// - 純函式、冪等：整理過的內容再整理一次，什麼都不變
// - 只在不符合規則時才寫，寫的值固定（不看時間、不看是哪台），兩台算出來一樣
// - 整理的結果交給 stampChanges 和合併結果比，改了的地方照常蓋戳記（applySync.ts）
// 整理的項目（照這個順序）：
// 1. 救回被刪掉、但底下還有活著的子紀錄的上層紀錄（merge.ts 的 dropped），提示 keptAfterRemoteDelete
// 2. 同一個集合裡同一個 id 只留一份（進行中的清單優先，再照清單順序、陣列位置）
// 3. 一次性任務有留下來的完成紀錄 ⇒ 已完成（在 archivedSubTasks、completed: true、沒有 archivedWithPlanId）
// 4. 任務跟著計畫收起來 ⇔ 計畫已完成（Q13 雙向）：
//    - 進行中的任務屬於已完成的計畫 ⇒ 照 archivePlan 收起來，completedAt 用計畫的 completedAt
//    - 跟著計畫 P 收起來的任務、P 卻在進行中 ⇒ 照 restorePlan 放回進行中（包括另一台後來才加的任務）
// 5. 已歸檔的任務不是優先任務：isPriority false、priorityOrder 0（A21）
// 6. 優先順位是 1..n、沒有缺號或重複；不是時照 renumberPriorityTasks 重新編號
// 7. 每個維度超過 3 個目標：只提示，不刪（goalsOverLimit）
// 2～6 重複做到沒有變化為止（正常一輪就穩定）。
// 純 TypeScript，手機和電腦共用。

import { comparePriorityOrder, isOneTimeTask } from '../domain/tasks.ts';
import type { SubTask } from '../types/data.ts';
import { hasRecordId, listAt } from './index.ts';
import type { DroppedRecord } from './merge.ts';
import type { RecordKey, SyncMetaShared } from './model.ts';
import { detectGoalsOverLimit } from './notices.ts';
import type { SyncNotice } from './notices.ts';
import { comparePositionKeys } from './positions.ts';
import { COLLECTION_LIST, listPathsOf, parseListPath } from './schema.ts';

type Rec = Record<string, unknown>;

const isPlainObject = (v: unknown): v is Rec => v !== null && typeof v === 'object' && !Array.isArray(v);
const hasOwn = (o: object, k: string) => Object.prototype.hasOwnProperty.call(o, k);

/** 寫入時才複製的內容（傳入的物件一律不改） */
class Draft {
  content: Rec;
  dirty = false;
  private copiedTop = false;
  private readonly copiedContainers = new Set<string>();

  constructor(src: Readonly<Rec>) {
    this.content = src as Rec;
  }

  list(path: string): unknown[] {
    const v = listAt(this.content, path);
    return Array.isArray(v) ? v : [];
  }

  set(path: string, list: unknown[]): void {
    this.dirty = true;
    if (!this.copiedTop) {
      this.content = { ...this.content };
      this.copiedTop = true;
    }
    const { top, key } = parseListPath(path);
    if (key === undefined) {
      this.content[top] = list;
      return;
    }
    if (!this.copiedContainers.has(top)) {
      const container = this.content[top];
      this.content[top] = isPlainObject(container) ? { ...container } : {};
      this.copiedContainers.add(top);
    }
    (this.content[top] as Rec)[key] = list;
  }
}

export interface FixupResult {
  /** 整理後的內容（沒有要改時是傳入的同一個物件） */
  content: Record<string, unknown>;
  notices: SyncNotice[];
  /** 救回來的上層紀錄（照紀錄鍵排序；applySync 要讓它們的復活戳記兩台一樣） */
  revived: DroppedRecord[];
  /** 有沒有改內容 */
  changed: boolean;
}

// ---------------------------------------------------------------------------
// 1. 救回上層紀錄
// ---------------------------------------------------------------------------

function revive(
  d: Draft,
  dropped: readonly DroppedRecord[],
  pos: Readonly<Record<RecordKey, string>>,
): { notices: SyncNotice[]; inserted: Set<RecordKey> } {
  const notices: SyncNotice[] = [];
  const inserted = new Set<RecordKey>();
  for (const item of dropped) {
    const list = d.list(item.listPath);
    const id = isPlainObject(item.record) ? item.record.id : undefined;
    if (id !== undefined && list.some((x) => isPlainObject(x) && x.id === id)) continue;
    // 照原本的位置鍵放回去：放在第一個位置鍵比它大（或沒有位置鍵）的紀錄前面
    let at = list.length;
    if (item.pos !== undefined) {
      at = list.findIndex((x) => {
        if (!hasRecordId(x)) return true;
        const p = pos[`${item.collection}:${x.id}`];
        return p === undefined || comparePositionKeys(p, item.pos as string) > 0;
      });
      if (at < 0) at = list.length;
    }
    d.set(item.listPath, [...list.slice(0, at), item.record, ...list.slice(at)]);
    inserted.add(item.key);
    const title = isPlainObject(item.record) && typeof item.record.title === 'string' ? item.record.title : undefined;
    const notice: SyncNotice = { kind: 'keptAfterRemoteDelete', record: item.key, deletedBy: [...item.deletedBy], children: [...item.children] };
    if (title !== undefined) notice.title = title;
    notices.push(notice);
  }
  return { notices, inserted };
}

// ---------------------------------------------------------------------------
// 2. 同一個 id 只留一份
// ---------------------------------------------------------------------------

function dedupeIds(d: Draft): void {
  for (const def of COLLECTION_LIST) {
    // 進行中的清單優先（'archived…' 開頭的排後面），其餘照清單順序
    const paths = listPathsOf(def, d.content);
    const ordered = [...paths.filter((p) => !p.startsWith('archived')), ...paths.filter((p) => p.startsWith('archived'))];
    const seen = new Set<string>();
    for (const path of ordered) {
      const list = d.list(path);
      const kept = list.filter((item) => {
        if (!hasRecordId(item)) return true;
        if (seen.has(item.id)) return false;
        seen.add(item.id);
        return true;
      });
      if (kept.length !== list.length) d.set(path, kept);
    }
  }
}

// ---------------------------------------------------------------------------
// 3. 一次性任務有完成紀錄 ⇒ 已完成
// ---------------------------------------------------------------------------

const REPEATING_TYPES: readonly unknown[] = ['daily', 'weekly', 'infinite'];
const timeOf = (rec: Rec): string =>
  typeof rec.completedAt === 'string' && rec.completedAt ? rec.completedAt : typeof rec.createdAt === 'string' ? rec.createdAt : '';

/**
 * 一次性任務有留下來的完成紀錄，就一定是「已完成」（A6）。例如一台完成任務、另一台同時完成整個計畫
 * （把任務當成沒做完收起來），狀態組是計畫那台贏，但完成紀錄還在。
 * 只看轉換後建立的紀錄（有 created），而且紀錄本身記的類型不是重複任務：
 * 舊資料裡的不一致、或重複任務改成一次性任務之前的紀錄，都不會讓任務突然變成已完成。
 */
function completeOneTimeTasks(d: Draft, created: Readonly<Record<RecordKey, string>>): void {
  const done = new Map<string, Rec>();
  for (const h of d.list('taskHistory')) {
    if (!isPlainObject(h) || typeof h.id !== 'string' || typeof h.taskId !== 'string' || h.taskId === '') continue;
    if (REPEATING_TYPES.includes(h.type) || !hasOwn(created, `taskHistory:${h.id}`)) continue;
    const cur = done.get(h.taskId);
    if (!cur || timeOf(h) > timeOf(cur) || (timeOf(h) === timeOf(cur) && (h.id as string) > (cur.id as string))) done.set(h.taskId, h);
  }
  if (done.size === 0) return;
  const qualifies = (t: unknown): t is Rec & { id: string } =>
    hasRecordId(t) && isOneTimeTask(t as unknown as Pick<SubTask, 'type'>) && done.has(t.id);
  const fixed = (t: Rec & { id: string }, wasCompleted: boolean): Rec => {
    const { archivedWithPlanId: _plan, priorityOrderBeforeArchive: _order, ...rest } = t;
    const at = wasCompleted ? t.completedAt : timeOf(done.get(t.id) as Rec) || t.completedAt;
    const out: Rec = { ...rest, completed: true, isPriority: false, priorityOrder: 0 };
    if (at !== undefined) out.completedAt = at;
    else delete out.completedAt;
    return out;
  };
  const sub = d.list('subTasks');
  const arch = d.list('archivedSubTasks');
  let archChanged = false;
  const nextArch = arch.map((t) => {
    if (!qualifies(t) || (t.completed === true && !t.archivedWithPlanId)) return t;
    archChanged = true;
    return fixed(t, t.completed === true);
  });
  const moving = sub.filter(qualifies);
  if (moving.length > 0) {
    d.set('subTasks', sub.filter((t) => !qualifies(t)));
    d.set('archivedSubTasks', [...nextArch, ...moving.map((t) => fixed(t, false))]);
  } else if (archChanged) {
    d.set('archivedSubTasks', nextArch);
  }
}

// ---------------------------------------------------------------------------
// 4. 任務跟著計畫收起來 ⇔ 計畫已完成（Q13）
// ---------------------------------------------------------------------------

function planArchiveInvariant(d: Draft): void {
  const activePlans = new Set<unknown>(d.list('majorTasks').filter(hasRecordId).map((p) => p.id));
  const archivedPlans = new Map<string, Rec>();
  for (const p of d.list('archivedTasks')) if (hasRecordId(p) && !activePlans.has(p.id)) archivedPlans.set(p.id, p);
  const sub = d.list('subTasks');
  const arch = d.list('archivedSubTasks');

  // 跟著計畫收起來、計畫卻在進行中 ⇒ 照 restorePlan 放回進行中
  const backToActive = (t: unknown): t is Rec =>
    isPlainObject(t) && typeof t.archivedWithPlanId === 'string' && t.archivedWithPlanId !== '' && activePlans.has(t.archivedWithPlanId);
  // 進行中、計畫卻已完成 ⇒ 照 archivePlan 收起來
  const toArchive = (t: unknown): t is Rec => isPlainObject(t) && typeof t.majorTaskId === 'string' && archivedPlans.has(t.majorTaskId);

  const restoring = arch.filter(backToActive);
  const archiving = sub.filter(toArchive);
  if (restoring.length === 0 && archiving.length === 0) return;

  const restored = restoring.map((t) => {
    const { archivedWithPlanId: _plan, priorityOrderBeforeArchive, completedAt: _archivedAt, ...rest } = t;
    const order = Number(priorityOrderBeforeArchive);
    const wasPriority = priorityOrderBeforeArchive !== undefined && priorityOrderBeforeArchive !== null && Number.isFinite(order) && order > 0;
    // 「原本順位 − 0.5」再重新編號（第 6 項），和 restorePlan 一樣
    return { ...rest, completed: false, isPriority: wasPriority, priorityOrder: wasPriority ? order - 0.5 : 0 };
  });
  const archived = archiving.map((t) => {
    const { priorityOrderBeforeArchive: _stale, ...rest } = t;
    const plan = archivedPlans.get(t.majorTaskId as string) as Rec;
    const out: Rec = { ...rest, completed: false, isPriority: false, priorityOrder: 0, archivedWithPlanId: plan.id };
    // completedAt 固定用計畫的完成時間（兩台算出來一樣）
    if (typeof plan.completedAt === 'string') out.completedAt = plan.completedAt;
    else delete out.completedAt;
    if (t.isPriority) out.priorityOrderBeforeArchive = t.priorityOrder;
    return out;
  });
  d.set('subTasks', [...sub.filter((t) => !toArchive(t)), ...restored]);
  d.set('archivedSubTasks', [...arch.filter((t) => !backToActive(t)), ...archived]);
}

// ---------------------------------------------------------------------------
// 5. 已歸檔的任務不是優先任務（A21）
// ---------------------------------------------------------------------------

function archivedNotPriority(d: Draft): void {
  const arch = d.list('archivedSubTasks');
  let changed = false;
  const next = arch.map((t) => {
    if (!isPlainObject(t)) return t;
    const badOrder = typeof t.priorityOrder === 'number' && t.priorityOrder !== 0;
    if (!t.isPriority && !badOrder) return t;
    changed = true;
    return { ...t, isPriority: false, priorityOrder: 0 };
  });
  if (changed) d.set('archivedSubTasks', next);
}

// ---------------------------------------------------------------------------
// 6. 優先順位 1..n
// ---------------------------------------------------------------------------

/** 和 renumberPriorityTasks（src/domain/tasks.ts）相同的規則，只換掉順位不對的那幾個 */
function renumberIfInvalid(d: Draft): void {
  const sub = d.list('subTasks');
  const ranked = sub
    .map((t, i) => ({ t, i }))
    .filter((x): x is { t: Rec; i: number } => isPlainObject(x.t) && !!x.t.isPriority)
    .sort((a, b) => comparePriorityOrder(a.t as Pick<SubTask, 'priorityOrder'>, b.t as Pick<SubTask, 'priorityOrder'>) || a.i - b.i);
  let next: unknown[] | null = null;
  ranked.forEach(({ t, i }, n) => {
    if (t.priorityOrder === n + 1) return;
    next ??= [...sub];
    next[i] = { ...t, priorityOrder: n + 1 };
  });
  if (next) d.set('subTasks', next);
}

// ---------------------------------------------------------------------------
// 全部
// ---------------------------------------------------------------------------

const MAX_ROUNDS = 5;

/**
 * 合併後的整理（見檔案開頭）。
 * @param content 合併後的內容（merge.ts 的 joinDocs）
 * @param dropped 要救回來的上層紀錄（joinDocs 的 dropped）
 * @param meta 合併後的同步資訊（用 created 判斷完成紀錄是不是轉換後建立的，用 pos 決定救回來的紀錄放哪裡）
 */
export function postMergeFixups(
  content: Readonly<Record<string, unknown>>,
  dropped: readonly DroppedRecord[],
  meta: Pick<SyncMetaShared, 'created' | 'pos'>,
): FixupResult {
  const d = new Draft(content);
  const revived = [...dropped].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const { notices, inserted } = revive(d, revived, meta.pos);
  const revivedAny = d.dirty;
  let changed = revivedAny;
  for (let round = 0; round < MAX_ROUNDS; round++) {
    d.dirty = false;
    dedupeIds(d);
    completeOneTimeTasks(d, meta.created);
    planArchiveInvariant(d);
    archivedNotPriority(d);
    renumberIfInvalid(d);
    if (!d.dirty) break;
    changed = true;
  }
  notices.push(...detectGoalsOverLimit(d.content));
  return { content: d.content, notices: [...notices], revived: revived.filter((r) => inserted.has(r.key)), changed };
}
