// 計畫與任務的排列順序（純函式；主程序、畫面都會用到，不可 import 瀏覽器或 Electron 專用模組）。
//
// 2026-11-22 起，進行中的計畫（majorTasks）和計畫裡的任務（subTasks）都由使用者自己排順序：
// - 每一筆有一個數字欄位 sortOrder，畫面照它由小到大排。
// - 新增的計畫、任務放最上面：sortOrder 取同一組裡最小的再減 1。
// - 拖曳換位置時，通常只改被拖的那一筆（取新位置前後兩筆的中間值）；數值擠在一起時才整組重新編號。
// 用數字欄位、不用陣列的先後，是為了以後電腦和手機同步時能逐筆合併。
//
// 舊資料沒有 sortOrder：讀檔時（normalizeData）照「升級前畫面上的順序」補上，升級後畫面不會亂跳。
// - 計畫：升級前是自動排序（有優先任務的在前 → 今天還能做的任務多的在前 → 開始日期早的在前 → 建立早的在前）。
// - 任務：升級前就是陣列裡的先後。
// 之後才出現、沒有 sortOrder 的（例如舊版程式新增的），一律放在那一組的最上面。
//
// 這裡的函式只用到 id、sortOrder 等少數欄位，所以參數只要求這些欄位（計畫、任務都能用），
// 回傳時保留傳入的型別。陣列裡可能混著壞資料（null、不是物件），都要能處理。

/** 拖曳時用的 id（和 @dnd-kit 的 UniqueIdentifier 相同：字串或數字） */
export type SortableId = string | number;

/** 排順序用得到的欄位 */
export interface Sortable {
  id?: SortableId;
  sortOrder?: number;
}

/** 有 sortOrder（而且是正常的數字） */
const hasOrder = (item: unknown): item is { sortOrder: number } =>
  item !== null &&
  item !== undefined &&
  typeof (item as { sortOrder?: unknown }).sortOrder === 'number' && // 只讀一個欄位；不是物件時讀到 undefined（和原本的 item?.sortOrder 相同）
  Number.isFinite((item as { sortOrder: number }).sortOrder);

const isObject = (t: unknown): t is object => !!t && typeof t === 'object';

/** 依 sortOrder 由小到大排；沒有 sortOrder 的排最前面，彼此維持原本先後（不改動傳入的陣列） */
export function sortBySortOrder<T>(items: readonly T[] | null | undefined): T[] {
  return (Array.isArray(items) ? items : [])
    .map((item: T, index: number) => ({ item, index }))
    .sort((a, b) => {
      const ao = hasOrder(a.item) ? a.item.sortOrder : -Infinity;
      const bo = hasOrder(b.item) ? b.item.sortOrder : -Infinity;
      if (ao !== bo) return ao < bo ? -1 : 1;
      return a.index - b.index;
    })
    .map((x) => x.item);
}

/** 放到這一組最上面要用的 sortOrder */
export function topSortOrder(items: readonly unknown[] | null | undefined): number {
  const orders = (Array.isArray(items) ? items : []).filter(hasOrder).map((t) => t.sortOrder);
  return orders.length > 0 ? Math.min(...orders) - 1 : 0;
}

const pad2 = (n: number) => String(n).padStart(2, '0');
const localDateStr = (d: Date) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;

/** 舊的計畫自動排序用得到的計畫欄位 */
export interface LegacyPlanFields {
  id?: SortableId;
  startDate?: string;
  createdAt?: string;
}

/** 舊的計畫自動排序用得到的任務欄位 */
export interface LegacyTaskFields {
  majorTaskId?: SortableId;
  isPriority?: boolean;
  priorityOrder?: number;
  type?: string;
  lastCompletedAt?: string | null;
  days?: number[];
  completed?: boolean;
}

/**
 * 升級前「進行中的計畫」的自動排序（只用來幫舊資料補 sortOrder）。
 * 規則照搬 2026-11-22 以前 TasksView.jsx 的排序。
 * 壞資料：不是物件的計畫不放進結果；不是物件的任務略過；沒有 id 的計畫不算擁有任何任務。
 */
export function legacyPlanSort<T extends LegacyPlanFields | null | undefined>(
  majorTasks: readonly T[] | null | undefined,
  subTasks: readonly (LegacyTaskFields | null | undefined)[] | null | undefined,
  now: Date = new Date(),
): NonNullable<T>[] {
  const subs = (Array.isArray(subTasks) ? subTasks : []).filter((s): s is LegacyTaskFields => isObject(s));
  const todayStr = localDateStr(now);
  const currentDay = now.getDay();

  // 沒有 id 的計畫：不拿「majorTaskId 也是空的任務」來算（它們不屬於這個計畫）
  const tasksOf = (planId: SortableId | undefined) =>
    planId === undefined || planId === null ? [] : subs.filter((s) => s.majorTaskId === planId);
  const highestPriority = (planId: SortableId | undefined) => {
    const p = tasksOf(planId).filter((s) => s.isPriority);
    if (p.length === 0) return Infinity;
    return Math.min(...p.map((s) => orElse(() => Number(s.priorityOrder || Infinity), Infinity)));
  };
  const activeUnfinished = (planId: SortableId | undefined) => tasksOf(planId).filter((s) => {
    if (s.type === 'daily' || s.type === 'weekly') {
      const doneToday = typeof s.lastCompletedAt === 'string' && s.lastCompletedAt.startsWith(todayStr);
      const wrongDay = s.type === 'weekly' && !(Array.isArray(s.days) && s.days.includes(currentDay));
      return !doneToday && !wrongDay;
    }
    return !s.completed;
  }).length;

  return (Array.isArray(majorTasks) ? majorTasks : [])
    .filter((item): item is NonNullable<T> => isObject(item))
    .map((item, index) => {
      const plan: LegacyPlanFields = item;
      return {
        item,
        index,
        priority: highestPriority(plan.id),
        active: activeUnfinished(plan.id),
        start: orElse(() => String(plan.startDate ?? ''), ''),
        created: orElse(() => new Date(plan.createdAt || 0).getTime() || 0, 0),
      };
    })
    .sort((x, y) => {
      if (x.priority !== y.priority) return x.priority - y.priority;
      if (x.active !== y.active) return y.active - x.active;
      if (x.start !== y.start) return x.start.localeCompare(y.start);
      if (x.created !== y.created) return x.created - y.created;
      return x.index - y.index;
    })
    .map((x) => x.item);
}

// 資料檔是 JSON，欄位可能是 {"toString": ""} 這種轉不成文字、數字的物件：String()、new Date()、Math.min 會丟錯，
// 而這裡在 normalizeData 裡跑，丟錯就整份資料讀不進來。轉不了的當成沒有這個欄位
function orElse<R>(convert: () => R, fallback: R): R {
  try {
    return convert();
  } catch {
    return fallback;
  }
}

// 幫 ordered（已經照想要的先後排好）裡沒有 sortOrder 的項目補上：放在有 sortOrder 的項目前面
function fillMissing<T>(ordered: readonly T[], existing: readonly T[]): Map<T, number> {
  const missing = ordered.filter((t) => isObject(t) && !hasOrder(t));
  if (missing.length === 0) return new Map();
  const start = topSortOrder(existing) - (existing.some(hasOrder) ? missing.length - 1 : 0);
  return new Map(missing.map((t, i) => [t, start + i]));
}

const applyOrders = <T>(list: T[], orders: Map<T, number>): T[] =>
  orders.size === 0 ? list : list.map((t) => (orders.has(t) ? { ...t, sortOrder: orders.get(t) } : t));

/** 進行中的計畫補上 sortOrder（沒有缺的就原樣回傳同一個陣列） */
export function fillPlanSortOrders<T extends LegacyPlanFields | null | undefined>(
  majorTasks: T[],
  subTasks: readonly (LegacyTaskFields | null | undefined)[] | null | undefined,
  now: Date = new Date(),
): T[] {
  // 判斷函式寫明回傳 boolean：不寫的話 TypeScript 會把它當成型別判斷，讓後面的 majorTasks 型別變窄而對不上
  if (!Array.isArray(majorTasks) || majorTasks.every((t): boolean => !isObject(t) || hasOrder(t))) return majorTasks;
  const orders = fillMissing(legacyPlanSort(majorTasks, subTasks, now), majorTasks);
  return applyOrders(majorTasks, orders);
}

/** 計畫裡的任務補上 sortOrder，每個計畫各自一組（沒有缺的就原樣回傳同一個陣列） */
export function fillTaskSortOrders<T extends { majorTaskId?: SortableId } | null | undefined>(subTasks: T[]): T[] {
  // 判斷函式寫明回傳 boolean，原因同 fillPlanSortOrders
  if (!Array.isArray(subTasks) || subTasks.every((t): boolean => !isObject(t) || hasOrder(t))) return subTasks;
  const groups = new Map<SortableId | undefined, T[]>();
  for (const t of subTasks) {
    if (!t || typeof t !== 'object') continue;
    const key = t.majorTaskId;
    let group = groups.get(key);
    if (!group) {
      group = [];
      groups.set(key, group);
    }
    group.push(t);
  }
  const orders = new Map<T, number>();
  for (const group of groups.values()) {
    for (const [t, o] of fillMissing(group, group)) orders.set(t, o);
  }
  return applyOrders(subTasks, orders);
}

/**
 * 拖曳換位置：把 activeId 移到 overId 的位置，回傳 Map(id → 新的 sortOrder)。
 * items：同一組的全部項目（例如全部進行中的計畫）。
 * visibleIds：畫面上看得到、可以拖的那些（篩選維度時只有一部分）；看不到的項目彼此先後不變。
 * 通常只改被拖的那一筆：sortOrder 設成新位置前後兩筆的中間值（以後兩台裝置同步時，各自拖動不同項目才不會互相衝突）。
 * 前後兩筆的值太接近、或有項目沒有 sortOrder 時，才整組重新編號成 0、1、2……
 * 找不到 activeId／overId 或位置沒變時回傳空的 Map。
 */
export function reorderSortOrders(
  items: readonly (Sortable | null | undefined)[] | null | undefined,
  visibleIds: readonly (SortableId | undefined)[] | null | undefined,
  activeId: SortableId,
  overId: SortableId,
): Map<SortableId | undefined, number> {
  const result = reorderedList(items, visibleIds, activeId, overId);
  if (!result) return new Map();
  const index = result.findIndex((t) => t.id === activeId);
  const before = result[index - 1];
  const after = result[index + 1];
  const neighboursOk = (!before || hasOrder(before)) && (!after || hasOrder(after));
  if (neighboursOk) {
    // neighboursOk 為 true 時，存在的前後兩筆一定有 sortOrder
    const beforeOrder = before?.sortOrder as number;
    const afterOrder = after?.sortOrder as number;
    let value: number;
    if (before && after) value = (beforeOrder + afterOrder) / 2;
    else if (before) value = beforeOrder + 1;
    else if (after) value = afterOrder - 1;
    else value = 0;
    const roomy = (!before || value - beforeOrder > 1e-6) && (!after || afterOrder - value > 1e-6);
    if (roomy) return new Map([[activeId, value]]);
  }
  return new Map(result.map((t, i) => [t.id, i]));
}

// 換位置之後整組的新先後（找不到或沒移動時回傳 null）。
// 只有被拖的那一筆換位置：往上拖就插到目標前面、往下拖就插到目標後面，其他項目（包括看不到的）彼此先後不變。
function reorderedList(
  items: readonly (Sortable | null | undefined)[] | null | undefined,
  visibleIds: readonly (SortableId | undefined)[] | null | undefined,
  activeId: SortableId,
  overId: SortableId,
): Sortable[] | null {
  if (activeId === overId) return null;
  const ordered = sortBySortOrder(items).filter((t): t is Sortable => !!t && typeof t === 'object');
  const visible = new Set(visibleIds ?? ordered.map((t) => t.id));
  const from = ordered.findIndex((t) => t.id === activeId);
  const to = ordered.findIndex((t) => t.id === overId);
  if (from < 0 || to < 0 || !visible.has(activeId) || !visible.has(overId)) return null;
  const result = [...ordered];
  const [item] = result.splice(from, 1);
  const overIndex = result.findIndex((t) => t.id === overId);
  result.splice(from < to ? overIndex + 1 : overIndex, 0, item);
  return result;
}

/**
 * 番茄鐘清單等「跨計畫」的任務列表：照計畫的順序、再照計畫裡任務的順序排，和計畫清單看到的一致。
 * 找不到所屬計畫的任務排在最後，彼此維持原本先後。
 * 壞資料：不是物件的任務不放進結果（呼叫端會讀每一筆的欄位）；不是物件或沒有 id 的計畫略過。
 */
export function sortTasksLikePlanList<T extends (Sortable & { majorTaskId?: SortableId }) | null | undefined>(
  subTasks: readonly T[] | null | undefined,
  majorTasks: readonly (Sortable | null | undefined)[] | null | undefined,
): NonNullable<T>[] {
  const plans = sortBySortOrder(majorTasks).filter((p): p is Sortable => isObject(p) && p.id !== undefined && p.id !== null);
  const planRank = new Map<SortableId | undefined, number>(plans.map((p, i) => [p.id, i]));
  const tasks = (Array.isArray(subTasks) ? subTasks : []).filter((t): t is NonNullable<T> => isObject(t));
  const taskRank = new Map(sortBySortOrder(tasks).map((t, i) => [t, i]));
  const rankOf = (t: NonNullable<T>): number => planRank.get(t.majorTaskId) ?? Infinity;
  return tasks
    .map((t, index) => ({ t, index }))
    .sort((a, b) => {
      const pa = rankOf(a.t);
      const pb = rankOf(b.t);
      if (pa !== pb) return pa < pb ? -1 : 1;
      const ta = taskRank.get(a.t) ?? a.index;
      const tb = taskRank.get(b.t) ?? b.index;
      if (ta !== tb) return ta - tb;
      return a.index - b.index;
    })
    .map((x) => x.t);
}

/** 把 reorderSortOrders 的結果套回陣列（沒變的項目沿用原本的物件） */
export function applySortOrders<T extends Sortable | null | undefined>(
  list: T[],
  orders: Map<SortableId | undefined, number> | null | undefined,
): T[] {
  if (!orders || orders.size === 0) return list;
  return list.map((t) => (t && orders.has(t.id) && t.sortOrder !== orders.get(t.id) ? { ...t, sortOrder: orders.get(t.id) } : t));
}
