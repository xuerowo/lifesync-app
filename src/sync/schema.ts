// 同步核心：資料檔裡哪些東西是「紀錄」、放在哪些清單、哪些欄位要一起合併（集合登記表）。
// 照第 1 階段計畫草稿「Collections」，並依 src/types/data.ts 與 normalizeData（src/shared/defaultData.ts）核對過。
//
// 合併的單位：
// - 每筆紀錄的每個頂層欄位各自比戳記（欄位的值整個比，例如抽卡紀錄的 odds、番茄鐘紀錄的 timeline 都是一整個），
//   除了下面三種：
// - 狀態組（statusFields）：「在哪個清單」和這裡列的欄位一起變，合併時整組比一個戳記（STATUS_GROUP），
//   不然會拼出不可能的組合（例如計畫完成把任務收起來，另一台同時完成同一個任務，第 1 階段計畫草稿 S1-7）
// - 位置鍵：自己一個戳記（POSITION_STAMP），不在狀態組裡（理由見 POSITION_STAMP 的說明）
// - 計數器（counters）：各裝置累計增減，不比戳記（model.ts 的 CounterState）
// - id：紀錄的身分，不合併
// 不屬於任何集合、也不是只屬於這台的頂層欄位，合在一筆固定的「頂層設定」紀錄（SETTINGS_KEY）裡，每個欄位整個比
// （包括看不懂的欄位，例如舊版的 diaries），抽卡券數是計數器。
// 純 TypeScript，手機和電腦共用；這裡只 import 型別。

import type {
  ArchivedGoal,
  ArchivedSubTask,
  LifeSyncData,
  MajorTask,
  PomodoroRecord,
  RewardHistoryRecord,
  RuleViolation,
  TaskHistoryRecord,
} from '../types/data.ts';
// 格式版本（SYNC_FORMAT_VERSION）和 _sync 這個欄位名稱只定義在 format.ts
import { SYNC_META_KEY } from './format.ts';

/** 頂層設定那筆紀錄的紀錄鍵 */
export const SETTINGS_KEY = '@settings';

/** 狀態組在戳記裡的欄位鍵（「在哪個清單」+ statusFields） */
export const STATUS_GROUP = '@status';

/**
 * 位置鍵在戳記裡的欄位鍵。位置鍵刻意不放進狀態組：
 * 放在同一組時，B 只是拖曳調整順序（換了位置鍵、蓋了新的組戳記），就會把 A 同時做的完成、歸檔
 * （清單和狀態欄位）整組蓋掉；調順序絕不能撤銷完成。分開之後：
 * - 只調順序：只蓋 POSITION_STAMP
 * - 在清單之間搬動（完成、歸檔、恢復）：同一個 tick 同時蓋 STATUS_GROUP（清單屬於狀態）
 *   和 POSITION_STAMP（在新清單裡的位置）
 * - 合併時兩個各自取最新的；每個清單照（位置鍵, 同分規則, 紀錄鍵）排序，不管位置鍵是哪台贏的。
 *   贏的位置鍵就算是替另一個清單算的也無妨：位置鍵只決定先後，不決定在哪個清單
 * - 位置鍵相同、順序又符合同分規則的紀錄不換鍵（positions.ts 的 assignPositions，A16），
 *   所以不會每次存檔都蓋新戳記
 */
export const POSITION_STAMP = '@pos';

/**
 * 復活戳記在戳記裡的欄位鍵（第 1 階段計畫修訂 A5）：有刪除記號的紀錄又出現在要存的內容裡
 * （整份還原、匯入把它帶回來）時，同一個 tick 蓋上這個戳記。
 * 合併時，被刪除的紀錄只有「建立時間（created）或復活戳記比刪除記號新」才算活著；
 * 一般欄位的修改（重新編號、改名）再新也不會讓它復活，所以要另外記這個戳記，合併才分得出是復活還是一般修改。
 */
export const REVIVAL_STAMP = '@revive';

/** 只屬於這台裝置、不同步的頂層欄位（雲端設定、上次選的圖片資料夾、同步資訊本身） */
export const LOCAL_ONLY_TOP = ['cloudConfig', 'rewardFolderPath', SYNC_META_KEY] as const satisfies readonly (
  | keyof LifeSyncData
  | typeof SYNC_META_KEY
)[];

export type CollectionName =
  | 'plan'
  | 'task'
  | 'goal'
  | 'prize'
  | 'taskHistory'
  | 'rewardHistory'
  | 'pomodoroHistory'
  | 'achievements'
  | 'notes'
  | 'rules'
  | 'ruleViolations';

/** 以鍵分組的清單：頂層物件，每個鍵底下一個陣列，清單路徑寫成 '<頂層>/<鍵>'（例如 'goals/growth'） */
export interface KeyedLists {
  readonly top: keyof LifeSyncData;
  /** normalizeData 保證一定有的鍵（固定順序）；物件裡其他值是陣列的鍵也當成清單 */
  readonly knownKeys: readonly string[];
}

export interface CollectionDef {
  readonly name: CollectionName;
  /** 固定的清單：頂層陣列欄位；紀錄在這幾個清單之間搬動（例如 subTasks ↔ archivedSubTasks） */
  readonly lists: readonly (keyof LifeSyncData)[];
  /** 以鍵分組的清單（目標的各維度、卡池的各稀有度） */
  readonly keyedLists?: KeyedLists;
  /** 和「在哪個清單」一起合併的欄位（STATUS_GROUP）；位置鍵另外蓋 POSITION_STAMP */
  readonly statusFields: readonly string[];
  /** 計數器欄位 */
  readonly counters: readonly string[];
  /** 這個欄位指向的上層紀錄：上層被刪、底下還有新的紀錄時，上層要救回來（第 1 階段計畫草稿 S1-4、A5） */
  readonly parent?: { readonly field: string; readonly collection: CollectionName };
  /**
   * 位置鍵相同時的同分規則：依這幾個時間欄位（第一個有值的）新的排前面。
   * 歷史類清單都是「新的在最前面」，兩台同時各加一筆會拿到相同的位置鍵（第 1 階段計畫草稿第 20 點）。
   * 沒有時用紀錄鍵比。
   */
  readonly newestFirstBy?: readonly string[];
}

// 每個欄位名稱都用 satisfies 對過 src/types/data.ts，型別改名時這裡會編譯失敗

const PLAN_STATUS = ['completed', 'completedAt'] as const satisfies readonly (keyof MajorTask)[];
const TASK_STATUS = [
  'completed',
  'completedAt',
  'stoppedAt',
  'archivedWithPlanId',
  'priorityOrderBeforeArchive',
] as const satisfies readonly (keyof ArchivedSubTask)[];
const GOAL_STATUS = ['indicatorId', 'completedAt'] as const satisfies readonly (keyof ArchivedGoal)[];

const TASK_COUNTERS = ['completionCount'] as const satisfies readonly (keyof ArchivedSubTask)[];
const TASK_PARENT = 'majorTaskId' satisfies keyof ArchivedSubTask;
const HISTORY_PARENT = 'taskId' satisfies keyof TaskHistoryRecord;

// completedAt 很舊的紀錄可能沒有，畫面改看 createdAt（src/types/data.ts）
const TASK_HISTORY_TIME = ['completedAt', 'createdAt'] as const satisfies readonly (keyof TaskHistoryRecord)[];
const REWARD_HISTORY_TIME = ['timestamp'] as const satisfies readonly (keyof RewardHistoryRecord)[];
const POMODORO_HISTORY_TIME = ['startTime'] as const satisfies readonly (keyof PomodoroRecord)[];
const RULE_VIOLATION_TIME = ['violatedAt'] as const satisfies readonly (keyof RuleViolation)[];

/** 目標的維度（和 src/shared/defaultData.ts 的 GOAL_CATEGORIES 相同，測試會核對） */
export const GOAL_KEYS = ['growth', 'health', 'happiness'] as const;
/** 卡池的稀有度（和 src/shared/defaultData.ts 的 RARITIES 相同，測試會核對） */
export const PRIZE_KEYS = ['N', 'R', 'SR', 'SSR', 'UR'] as const;

/** 集合登記表（固定順序：計畫、任務、目標、獎品、完成紀錄、抽卡紀錄、番茄鐘紀錄、成就、筆記、行動準則、違反紀錄） */
export const COLLECTIONS: Readonly<Record<CollectionName, CollectionDef>> = Object.freeze({
  plan: { name: 'plan', lists: ['majorTasks', 'archivedTasks'], statusFields: PLAN_STATUS, counters: [] },
  task: {
    name: 'task',
    lists: ['subTasks', 'archivedSubTasks'],
    statusFields: TASK_STATUS,
    counters: TASK_COUNTERS,
    parent: { field: TASK_PARENT, collection: 'plan' },
  },
  goal: {
    name: 'goal',
    lists: ['archivedGoals'],
    keyedLists: { top: 'goals', knownKeys: GOAL_KEYS },
    statusFields: GOAL_STATUS,
    counters: [],
  },
  prize: { name: 'prize', lists: [], keyedLists: { top: 'lotteryPrizes', knownKeys: PRIZE_KEYS }, statusFields: [], counters: [] },
  taskHistory: {
    name: 'taskHistory',
    lists: ['taskHistory'],
    statusFields: [],
    counters: [],
    parent: { field: HISTORY_PARENT, collection: 'task' },
    newestFirstBy: TASK_HISTORY_TIME,
  },
  rewardHistory: { name: 'rewardHistory', lists: ['rewardHistory'], statusFields: [], counters: [], newestFirstBy: REWARD_HISTORY_TIME },
  pomodoroHistory: {
    name: 'pomodoroHistory',
    lists: ['pomodoroHistory'],
    statusFields: [],
    counters: [],
    newestFirstBy: POMODORO_HISTORY_TIME,
  },
  achievements: { name: 'achievements', lists: ['achievements'], statusFields: [], counters: [] },
  notes: { name: 'notes', lists: ['notes'], statusFields: [], counters: [] },
  rules: { name: 'rules', lists: ['rules'], statusFields: [], counters: [] },
  // 不設 parent：準則刪掉後違反紀錄照樣留著，不必把準則救回來
  ruleViolations: { name: 'ruleViolations', lists: ['ruleViolations'], statusFields: [], counters: [], newestFirstBy: RULE_VIOLATION_TIME },
} satisfies Record<CollectionName, CollectionDef>);

/** 所有集合（固定順序） */
export const COLLECTION_LIST: readonly CollectionDef[] = Object.freeze(Object.values(COLLECTIONS));

/** 頂層設定（SETTINGS_KEY）裡特別處理的欄位；其他頂層欄位（包括看不懂的）一律整個比 */
export const SETTINGS = Object.freeze({
  /** 整個值一起合併、不拆開的欄位（各稀有度機率拆開合併會拼出加起來不是 100 的組合） */
  atomic: ['lotteryProbability'] as const satisfies readonly (keyof LifeSyncData)[],
  /** 計數器 */
  counters: ['lotteryTickets'] as const satisfies readonly (keyof LifeSyncData)[],
});

// ---------------------------------------------------------------------------
// 清單路徑
// ---------------------------------------------------------------------------

/** 清單路徑：'majorTasks' 或 'goals/growth' */
export function listPath(top: string, key?: string): string {
  if (top === '' || top.includes('/')) throw new RangeError(`頂層欄位名稱不合規則：${top}`);
  return key === undefined ? top : `${top}/${key}`;
}

/** 拆開清單路徑（鍵裡有「/」也沒關係，從第一個「/」切） */
export function parseListPath(path: string): { top: string; key?: string } {
  const at = path.indexOf('/');
  return at < 0 ? { top: path } : { top: path.slice(0, at), key: path.slice(at + 1) };
}

const isPlainObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

/**
 * 這個集合在這份內容裡的所有清單路徑（固定順序）：固定的清單，加上以鍵分組的清單
 * （先是 knownKeys，再是物件裡其他值是陣列的鍵，照字串排序）。
 * 以鍵分組的物件裡值不是陣列的鍵不算清單（normalizeData 會原樣保留它們；合併時要另外保留，不能丟掉）。
 */
export function listPathsOf(def: CollectionDef, content: Readonly<Record<string, unknown>>): string[] {
  const paths: string[] = def.lists.map((top) => listPath(top));
  if (def.keyedLists) {
    const { top, knownKeys } = def.keyedLists;
    const container = content[top];
    const extra = isPlainObject(container)
      ? Object.keys(container).filter((k) => !knownKeys.includes(k) && Array.isArray(container[k])).sort()
      : [];
    for (const key of [...knownKeys, ...extra]) paths.push(listPath(top, key));
  }
  return paths;
}

/** 頂層欄位 → 負責它的集合（只有清單欄位、以鍵分組的物件有） */
const TOP_OWNER: ReadonlyMap<string, CollectionName> = new Map(
  COLLECTION_LIST.flatMap((def) => [
    ...def.lists.map((top): [string, CollectionName] => [top, def.name]),
    ...(def.keyedLists ? [[def.keyedLists.top, def.name] as [string, CollectionName]] : []),
  ]),
);

export type TopKeyKind =
  | { kind: 'collection'; collection: CollectionName }
  | { kind: 'localOnly' }
  | { kind: 'settings' };

/** 頂層欄位歸誰管：某個集合的清單、只屬於這台、或頂層設定（其他所有欄位，包括看不懂的） */
export function classifyTopKey(key: string): TopKeyKind {
  const owner = TOP_OWNER.get(key);
  if (owner) return { kind: 'collection', collection: owner };
  if ((LOCAL_ONLY_TOP as readonly string[]).includes(key)) return { kind: 'localOnly' };
  return { kind: 'settings' };
}

/**
 * 紀錄的某個欄位在戳記裡的欄位鍵：狀態組的欄位回傳 STATUS_GROUP，計數器回傳 null（不蓋戳記），
 * id 回傳 null（身分，不合併），其他欄位回傳欄位名稱。
 */
export function stampKeyOf(def: CollectionDef, field: string): string | null {
  if (field === 'id') return null;
  if (def.counters.includes(field)) return null;
  if (def.statusFields.includes(field)) return STATUS_GROUP;
  return field;
}

/** 頂層設定的某個欄位在戳記裡的欄位鍵：計數器回傳 null，其他回傳欄位名稱 */
export function settingsStampKeyOf(field: string): string | null {
  return (SETTINGS.counters as readonly string[]).includes(field) ? null : field;
}

/**
 * 位置鍵相同時的同分規則（見 CollectionDef.newestFirstBy）：a 該排在 b 前面回傳負數；分不出來回傳 0
 * （呼叫端再用紀錄鍵比，見 positions.ts 的 positionComparator）。
 * 時間欄位是 ISO 字串（UTC），直接比字串；有時間的排在沒有時間的前面。
 */
export function compareTieBreak(def: CollectionDef, a: unknown, b: unknown): number {
  const fields = def.newestFirstBy;
  if (!fields) return 0;
  const timeOf = (rec: unknown): string | null => {
    if (!isPlainObject(rec)) return null;
    for (const f of fields) {
      const v = rec[f];
      if (typeof v === 'string' && v !== '') return v;
    }
    return null;
  };
  const ta = timeOf(a);
  const tb = timeOf(b);
  if (ta === tb) return 0;
  if (ta === null) return 1;
  if (tb === null) return -1;
  return ta > tb ? -1 : 1;
}
