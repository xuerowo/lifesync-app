// 新同步的「試轉換」：在沙盒裡的資料檔複本上跑一次舊資料 → 新格式的轉換，只印數字、不寫任何東西。
// 設計見第 1 階段計畫草稿 P3.5、第 1 階段計畫修訂 A9、A18、A31、A34。
// 另外量 A47：轉換後的資料本來就違反哪些規則，第一次同步時合併後的整理（postMergeFixups）會改掉幾筆。
//
// 用法（在專案資料夾執行）：
//   node scripts/dev-sandbox.ts --copy-installed --no-launch     先複製一份資料進沙盒（印出沙盒資料夾）
//   node scripts/sync-dry-run.ts <沙盒資料夾>                      在那份複本上試轉換
//
// 安全規則：
// - 只接受 dev-sandbox.ts 建立的沙盒資料夾（isSandboxDir：系統暫存資料夾底下、名稱以 lifesync-sandbox- 開頭），
//   另外擋掉指向別處的連結（資料夾或資料檔是捷徑、硬連結）。真實資料一律只能透過沙盒的複本來看
// - 只讀不寫：整個流程只呼叫 fs.readFileSync，轉換結果都在記憶體裡
// - 複本裡是個人資料：只印筆數、大小、雜湊、錯誤代碼和是非值；任何錯誤訊息都不印原文（JSON 解析錯誤、
//   轉換錯誤的訊息裡會帶資料內容或 id），只印錯誤代碼或種類
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { isSandboxDir } from './dev-sandbox.ts';
import { countIndicatorProgress } from '../src/domain/plans.ts';
import { isOneTimeTask } from '../src/domain/tasks.ts';
import { normalizeData } from '../src/shared/defaultData.ts';
import { applySync } from '../src/sync/applySync.ts';
import { deepEqual } from '../src/sync/canonical.ts';
import { ConversionError, convertLegacy, fixLegacyIdentity } from '../src/sync/convert.ts';
import { stampChanges } from '../src/sync/diff.ts';
import { postMergeFixups } from '../src/sync/fixups.ts';
import { SYNC_META_KEY, stripSyncMeta } from '../src/sync/format.ts';
import { createClock } from '../src/sync/hlc.ts';
import { EXTRAS_GROUP, hasRecordId, indexRecords, listAt, materialize, syncContentOf, withLocalOnly } from '../src/sync/index.ts';
import type { RecordIndex } from '../src/sync/index.ts';
import { toSharedMeta } from '../src/sync/metaIo.ts';
import { newDeviceId } from '../src/sync/model.ts';
import type { CloudDoc, SyncMetaLocal } from '../src/sync/model.ts';
import { detectDuplicateCompletions, detectGoalsOverLimit, originResolver } from '../src/sync/notices.ts';
import type { SyncNotice } from '../src/sync/notices.ts';
import { COLLECTION_LIST, LOCAL_ONLY_TOP, SETTINGS_KEY, listPathsOf } from '../src/sync/schema.ts';
import { SyncSession } from '../src/sync/session.ts';
import { measureSyncSize, stringifyDataFile } from '../src/sync/size.ts';
import type { AchievementCategory, LifeSyncData, SubTask } from '../src/types/data.ts';

const DATA_FILE_NAME = 'lifesync-data.json';
const DIMENSIONS: readonly AchievementCategory[] = ['growth', 'health', 'happiness', 'total'];
/** 畫面會用到的頂層欄位名稱（schema 的名字，不是使用者的內容，可以印出來）；其他頂層欄位只印「看不懂的欄位 #n」 */
const KNOWN_TOP_KEYS: readonly string[] = [
  'goals',
  'majorTasks',
  'subTasks',
  'archivedTasks',
  'archivedSubTasks',
  'lotteryPrizes',
  'lotteryProbability',
  'rewardHistory',
  'archivedGoals',
  'achievements',
  'notes',
  'rules',
  'ruleViolations',
  'pomodoroHistory',
  'lotteryTickets',
  'taskHistory',
  ...LOCAL_ONLY_TOP,
];

/** 拒絕執行（路徑不是沙盒、資料檔不對）：只帶代碼和不含資料內容的說明 */
export class DryRunRefusal extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'DryRunRefusal';
    this.code = code;
  }
}

const sameDir = (a: string, b: string) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();

/**
 * 確認 dir 是 dev-sandbox.ts 建立的沙盒，回傳裡面資料檔的路徑。
 * 擋掉：不是沙盒（isSandboxDir）、沙盒資料夾本身是連結（實際位置在別處）、資料檔不存在、
 * 資料檔是連結或硬連結（可能接到真實資料）、資料檔不是一般檔案。
 */
export function resolveSandboxDataFile(dir: string, tmpRoot = os.tmpdir()): string {
  const resolved = path.resolve(dir);
  if (!isSandboxDir(resolved, tmpRoot)) {
    throw new DryRunRefusal('NOT_SANDBOX', `不是 dev-sandbox.ts 建立的沙盒資料夾（必須在 ${tmpRoot} 底下，名稱以 lifesync-sandbox- 開頭）`);
  }
  if (fs.lstatSync(resolved).isSymbolicLink() || !sameDir(fs.realpathSync(resolved), resolved)) {
    throw new DryRunRefusal('SANDBOX_IS_LINK', '沙盒資料夾是連結，實際位置不在暫存資料夾裡');
  }
  const file = path.join(resolved, DATA_FILE_NAME);
  let st: fs.Stats;
  try {
    st = fs.lstatSync(file);
  } catch {
    throw new DryRunRefusal('NO_DATA_FILE', `沙盒裡沒有 ${DATA_FILE_NAME}（要用 --copy 或 --copy-installed 建立沙盒）`);
  }
  if (st.isSymbolicLink()) throw new DryRunRefusal('DATA_FILE_IS_LINK', '沙盒裡的資料檔是連結');
  if (!st.isFile()) throw new DryRunRefusal('DATA_FILE_NOT_FILE', '沙盒裡的資料檔不是一般檔案');
  if (st.nlink > 1) throw new DryRunRefusal('DATA_FILE_HARD_LINK', '沙盒裡的資料檔有其他硬連結（可能接到真實資料）');
  if (!sameDir(path.dirname(fs.realpathSync(file)), resolved)) {
    throw new DryRunRefusal('DATA_FILE_ELSEWHERE', '沙盒裡的資料檔實際位置不在沙盒裡');
  }
  return file;
}

// ---------------------------------------------------------------------------
// 報告（只有數字、是非值、代碼、雜湊）
// ---------------------------------------------------------------------------

export interface TimingStat {
  runs: number;
  medianMs: number;
  maxMs: number;
}

export interface DiffSummary {
  /** 不一樣的頂層欄位（schema 的名字；看不懂的欄位寫成 unknownTopKey#n） */
  topKeys: string[];
  /** 各群組：只在原本有、只在轉換後有、內容不同、順序不同的紀錄數 */
  groups: Record<string, { onlyBefore: number; onlyAfter: number; contentDiffers: number; orderDiffers: boolean }>;
}

export interface DryRunReport {
  file: { bytes: number; sha256Prefix: string; hasSyncMeta: boolean };
  /** 各集合的紀錄數（indexRecords 的群組；@settings 是頂層設定的欄位數，@extra 是額外欄位紀錄數） */
  recordsPerGroup: Record<string, number>;
  legacy: {
    /** 沒有 id（會補上固定 id）的紀錄 */
    withoutId: { total: number; perCollection: Record<string, number> };
    /** 不是物件的清單項目 */
    nonObjectItems: number;
    /** id 不是字串 */
    nonStringIds: number;
    /** 同一個集合裡重複的 id（A9） */
    duplicateIds: {
      distinctIds: number;
      occurrences: number;
      collections: string[];
      /** 重複出現在不同清單（例如 subTasks 和 archivedSubTasks） */
      acrossLists: number;
      /** 同一個清單裡出現兩次以上 */
      withinOneList: number;
      /** 每一份內容都完全一樣的 */
      identicalCopies: number;
    };
    /** 寫成字串、換成數字的計數器（轉換沒跑時是 null） */
    coercedCounters: number | null;
    invalidCounters: number | null;
  };
  conversion: { ok: true; ms: number } | { ok: false; code: string };
  size?: {
    /** 沙盒裡的檔案（dev-sandbox 照原檔解析後縮排寫出） */
    sandboxFileBytes: number;
    /** 現在的程式會寫的大小：normalizeData 後 JSON.stringify(…, null, 2) */
    todayBytes: number;
    /** 轉換後用 stringifyDataFile 寫的大小（A34） */
    afterConversionBytes: number;
    ratio: number;
    syncBytes: number;
    baseBytes: number;
    parts: Record<string, number>;
  };
  roundTrip?: {
    /** materialize(轉換結果) 和原本畫面看到的內容（normalizeData 後、去掉只屬於這台的欄位）完全相同 */
    materializeEqualsOriginal: boolean;
    /** materialize(轉換結果) 和轉換後的內容相同（補 id 之類的改動不算差異） */
    materializeEqualsConverted: boolean;
    /** 寫成檔案再讀回來（JSON → normalizeData）後和原本相同 */
    reloadEqualsOriginal: boolean;
    /** 讀回來開 session 時不必補蓋戳記 */
    reloadNoNewStamps: boolean;
    diffVsOriginal?: DiffSummary;
  };
  counts?: {
    completionByDimension: Record<string, { before: number; after: number; equal: boolean }>;
    lotteryTickets: { before: number | null; after: number | null; equal: boolean };
  };
  timing?: {
    /** 沒有變動的存檔（清單和 base 是同一個陣列，平常存檔的情況） */
    stampNoChange: TimingStat;
    /** 沒有變動、但每個清單都要逐筆比（開檔時的情況） */
    stampNoChangeFullCompare: TimingStat;
    /** 改一筆任務（完成次數 +1、最後完成時間）或沒有任務時改券數 */
    stampOneSmallChange: TimingStat;
    /** 改的是哪一種 */
    smallChangeKind: 'task' | 'lotteryTickets';
    /** 每次都真的有蓋戳記 */
    smallChangeStamped: boolean;
    /** 兩種「沒有變動」的存檔都沒有蓋任何戳記 */
    noChangeStampedNothing: boolean;
  };
  /** 轉換後的資料本來就違反的規則（A47；直接數，不經過 fixups） */
  invariants?: InvariantReport;
  /** 第一次同步時，合併後的整理（postMergeFixups）會改掉這台多少原有的資料（A47） */
  fixups?: {
    /** (a) 只對轉換後的內容跑 postMergeFixups（沒有要救回的紀錄） */
    contentOnly: FixupImpact;
    /** (b1) 轉換的這台第一次同步、雲端上還沒有別台的檔案：applySync(remotes = []) */
    firstSyncAlone: SyncImpact;
    /** (b2) 第二台加入：它的資料是從雲端這份開始的，第一次同步時雲端只有轉換那台的檔案 */
    firstSyncSecondDevice: SyncImpact;
  };
}

export interface InvariantReport {
  /** 進行中的任務，所屬計畫在已完成的計畫裡（Q13：fixups 會照 archivePlan 把它收起來） */
  activeTasksUnderArchivedPlan: number;
  /** 進行中的任務，所屬計畫哪裡都找不到（fixups 不處理，只供參考） */
  activeTasksWithMissingPlan: number;
  /** 跟著計畫收起來的任務，計畫卻在進行中（Q13 反向：fixups 會照 restorePlan 放回進行中） */
  archivedTasksWithActivePlan: number;
  /** 已歸檔的任務還是優先任務（isPriority 為真或 priorityOrder 不是 0；A21） */
  archivedStillPriority: number;
  priority: {
    /** 進行中的優先任務數 */
    activePriorityTasks: number;
    /** 順位不等於重新編號後的名次（fixups 會改的筆數） */
    outOfPlace: number;
    /** 重複的順位（多出來的筆數） */
    duplicateValues: number;
    /** 1..n 裡沒有出現的號碼數 */
    missingNumbers: number;
    /** 順位不是正整數（沒有、小數、0、負數） */
    notPositiveInteger: number;
    /** 進行中、不是優先任務，priorityOrder 卻不是 0（fixups 不處理，只供參考） */
    nonPriorityWithOrder: number;
  };
  /** 目標超過上限的維度數（goalsOverLimit 提示；不刪） */
  dimensionsOverGoalLimit: number;
  /** 照現有規則算的重複完成（只有一個來源，應該是 0） */
  duplicateCompletions: number;
  /** 一次性任務有完成紀錄卻不是「已完成」（轉換前就有的紀錄，A44 刻意不處理，只供參考） */
  oneTimeTasksWithHistoryNotCompleted: number;
}

/** 各種整理改了幾筆紀錄（比較整理前後的內容算出來的，不是重新實作 fixups） */
export interface FixupCounts {
  revive: number;
  oneCopyPerId: number;
  oneTimeCompletion: number;
  q13Archive: number;
  q13Restore: number;
  a21PriorityClear: number;
  priorityRenumber: number;
  /** 不屬於上面任何一種的改動（應該是 0） */
  other: number;
}

export interface FixupImpact {
  /** 內容有沒有被改 */
  changed: boolean;
  byKind: FixupCounts;
  /** 提示的種類 → 則數 */
  notices: Record<string, number>;
  /** 整理後的內容再整理一次不會再變 */
  idempotent: boolean;
  /** 整理前後各維度累計完成次數都一樣 */
  completionCountsUnchanged: boolean;
  lotteryTicketsUnchanged: boolean;
}

export interface SyncImpact {
  /** applySync 認為有沒有變動（false：什麼都不用做） */
  changed: boolean;
  byKind: FixupCounts;
  notices: Record<string, number>;
  /** 同步結果的內容和 (a) 整理後的內容一樣 */
  contentEqualsContentOnly: boolean;
  completionCountsUnchanged: boolean;
  lotteryTicketsUnchanged: boolean;
}

const utf8Bytes = (s: string) => Buffer.byteLength(s, 'utf-8');
const stripBom = (s: string) => (s.charCodeAt(0) === 0xfeff ? s.slice(1) : s);
const isPlainObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const round = (n: number, digits = 3) => Number(n.toFixed(digits));

function timeIt(runs: number, fn: () => void): TimingStat {
  fn(); // 暖身
  const times: number[] = [];
  for (let i = 0; i < runs; i++) {
    const t0 = performance.now();
    fn();
    times.push(performance.now() - t0);
  }
  times.sort((a, b) => a - b);
  return { runs, medianMs: round(times[Math.floor(runs / 2)]), maxMs: round(times[runs - 1]) };
}

function countGroups(idx: RecordIndex): Record<string, number> {
  const out: Record<string, number> = {};
  for (const def of COLLECTION_LIST) out[def.name] = 0;
  for (const [, rec] of idx) {
    if (rec.group === SETTINGS_KEY) {
      out[SETTINGS_KEY] = isPlainObject(rec.record) ? Object.keys(rec.record).length : 0;
    } else {
      out[rec.group] = (out[rec.group] ?? 0) + 1;
    }
  }
  out[EXTRAS_GROUP] ??= 0;
  return out;
}

/** 兩份內容哪裡不同：只回報頂層欄位名稱（schema 的名字）和各群組的筆數 */
export function summarizeDiff(before: Record<string, unknown>, after: Record<string, unknown>): DiffSummary {
  const unknownNames = new Map<string, string>();
  const nameOf = (key: string) => {
    if (KNOWN_TOP_KEYS.includes(key)) return key;
    let n = unknownNames.get(key);
    if (!n) unknownNames.set(key, (n = `unknownTopKey#${unknownNames.size + 1}`));
    return n;
  };
  const topKeys: string[] = [];
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (!deepEqual(before[key], after[key])) topKeys.push(nameOf(key));
  }
  const a = indexRecords(before);
  const b = indexRecords(after);
  const groups: DiffSummary['groups'] = {};
  const entry = (g: string) => (groups[g] ??= { onlyBefore: 0, onlyAfter: 0, contentDiffers: 0, orderDiffers: false });
  for (const [key, rec] of a) {
    const other = b.get(key);
    if (!other) entry(rec.group).onlyBefore += 1;
    else if (!deepEqual(rec.record, other.record) || rec.listPath !== other.listPath) entry(rec.group).contentDiffers += 1;
  }
  for (const [key, rec] of b) if (!a.has(key)) entry(rec.group).onlyAfter += 1;
  // 順序：各清單裡共同紀錄的先後
  const orderOf = (idx: RecordIndex) => {
    const lists = new Map<string, string[]>();
    for (const [key, rec] of idx) {
      if (rec.listPath === null) continue;
      let l = lists.get(rec.listPath);
      if (!l) lists.set(rec.listPath, (l = []));
      l.push(key);
    }
    return lists;
  };
  const oa = orderOf(a);
  const ob = orderOf(b);
  for (const [listPath, keysA] of oa) {
    const keysB = ob.get(listPath) ?? [];
    const common = new Set(keysA.filter((k) => keysB.includes(k)));
    const seqA = keysA.filter((k) => common.has(k));
    const seqB = keysB.filter((k) => common.has(k));
    const group = seqA.length > 0 ? a.get(seqA[0])?.group : undefined;
    if (group && seqA.some((k, i) => k !== seqB[i])) entry(group).orderDiffers = true;
  }
  return { topKeys, groups };
}

// ---------------------------------------------------------------------------
// A47：第一次同步時 fixups 會不會改到原有的資料
// ---------------------------------------------------------------------------

type Rec = Record<string, unknown>;

const listOf = (content: Readonly<Rec>, top: string): unknown[] => {
  const v = content[top];
  return Array.isArray(v) ? v : [];
};
const idsOf = (list: readonly unknown[]) => new Set(list.filter(hasRecordId).map((x) => x.id));
const hasPriorityMark = (t: Rec) => !!t.isPriority || (typeof t.priorityOrder === 'number' && t.priorityOrder !== 0);

/** 直接數轉換後的內容違反了哪些規則（和 fixups.ts 的判斷條件相同，但不經過它） */
export function checkInvariants(content: Readonly<Rec>, meta: SyncMetaLocal): InvariantReport {
  const activePlans = idsOf(listOf(content, 'majorTasks'));
  const archivedPlans = new Set([...idsOf(listOf(content, 'archivedTasks'))].filter((id) => !activePlans.has(id)));
  const sub = listOf(content, 'subTasks').filter(isPlainObject);
  const arch = listOf(content, 'archivedSubTasks').filter(isPlainObject);

  const planOf = (t: Rec) => (typeof t.majorTaskId === 'string' ? t.majorTaskId : null);
  const priority = sub.filter((t) => !!t.isPriority);
  const orders = priority.map((t) => t.priorityOrder);
  const n = priority.length;
  const ranked = priority
    .map((t, i) => ({ t, i }))
    .sort((a, b) => {
      const oa = a.t.priorityOrder;
      const ob = b.t.priorityOrder;
      const ha = typeof oa === 'number' && Number.isFinite(oa);
      const hb = typeof ob === 'number' && Number.isFinite(ob);
      if (ha && hb) return (oa as number) - (ob as number) || a.i - b.i;
      if (ha) return -1;
      if (hb) return 1;
      return a.i - b.i;
    });
  const seen = new Map<unknown, number>();
  for (const o of orders) seen.set(o, (seen.get(o) ?? 0) + 1);
  let missingNumbers = 0;
  for (let k = 1; k <= n; k++) if (!seen.has(k)) missingNumbers += 1;

  // 一次性任務有完成紀錄卻不是「已完成」：不看紀錄是不是轉換後建立的（A44 的條件之外的全部）
  const withHistory = new Set<string>();
  for (const h of listOf(content, 'taskHistory')) {
    if (isPlainObject(h) && typeof h.taskId === 'string' && h.taskId !== '' && !['daily', 'weekly', 'infinite'].includes(h.type as string)) {
      withHistory.add(h.taskId);
    }
  }
  const oneTimeNotDone = (t: Rec, archived: boolean) =>
    hasRecordId(t) &&
    withHistory.has(t.id) &&
    isOneTimeTask(t as unknown as Pick<SubTask, 'type'>) &&
    !(archived && t.completed === true && !t.archivedWithPlanId);

  return {
    activeTasksUnderArchivedPlan: sub.filter((t) => planOf(t) !== null && archivedPlans.has(planOf(t) as string)).length,
    activeTasksWithMissingPlan: sub.filter((t) => planOf(t) !== null && !activePlans.has(planOf(t) as string) && !archivedPlans.has(planOf(t) as string))
      .length,
    archivedTasksWithActivePlan: arch.filter((t) => typeof t.archivedWithPlanId === 'string' && t.archivedWithPlanId !== '' && activePlans.has(t.archivedWithPlanId))
      .length,
    archivedStillPriority: arch.filter(hasPriorityMark).length,
    priority: {
      activePriorityTasks: n,
      outOfPlace: ranked.filter(({ t }, rank) => t.priorityOrder !== rank + 1).length,
      duplicateValues: [...seen.values()].reduce((sum, c) => sum + (c > 1 ? c - 1 : 0), 0),
      missingNumbers,
      notPositiveInteger: orders.filter((o) => !(typeof o === 'number' && Number.isInteger(o) && o > 0)).length,
      nonPriorityWithOrder: sub.filter((t) => !t.isPriority && typeof t.priorityOrder === 'number' && t.priorityOrder !== 0).length,
    },
    dimensionsOverGoalLimit: detectGoalsOverLimit(content).length,
    duplicateCompletions: detectDuplicateCompletions(content, meta, originResolver([meta])).length,
    oneTimeTasksWithHistoryNotCompleted: sub.filter((t) => oneTimeNotDone(t, false)).length + arch.filter((t) => oneTimeNotDone(t, true)).length,
  };
}

/** 每個 id 第一次出現的任務（和 fixups 的「同一個 id 只留一份」同一個規則：進行中的清單優先） */
function taskPlaces(content: Readonly<Rec>): Map<string, { archived: boolean; rec: Rec }> {
  const out = new Map<string, { archived: boolean; rec: Rec }>();
  for (const [top, archived] of [['subTasks', false], ['archivedSubTasks', true]] as const) {
    for (const t of listOf(content, top)) if (hasRecordId(t) && !out.has(t.id)) out.set(t.id, { archived, rec: t });
  }
  return out;
}

/** 各集合裡「同一個 id 多出來的份數」 */
function extraCopies(content: Readonly<Rec>): Map<string, number> {
  const out = new Map<string, number>();
  for (const def of COLLECTION_LIST) {
    let total = 0;
    const ids = new Set<string>();
    for (const p of listPathsOf(def, content)) {
      const list = listAt(content, p);
      if (!Array.isArray(list)) continue;
      for (const item of list) {
        if (!hasRecordId(item)) continue;
        total += 1;
        ids.add(item.id);
      }
    }
    out.set(def.name, total - ids.size);
  }
  return out;
}

/**
 * 比較整理前後的內容，把每一筆改動歸到 fixups 的某一種整理（fixups.ts 不回報各種的筆數，也不能改它，
 * 所以從結果反推）。同一筆被好幾種整理改到時只算最主要的那一種（例如放回進行中後又重新編號，算 q13Restore）。
 */
export function attributeFixups(before: Readonly<Rec>, after: Readonly<Rec>, revivedKeys: readonly string[]): FixupCounts {
  const extraBefore = extraCopies(before);
  const extraAfter = extraCopies(after);
  const removedCopies = (group: string) => Math.max(0, (extraBefore.get(group) ?? 0) - (extraAfter.get(group) ?? 0));
  const counts: FixupCounts = {
    revive: revivedKeys.length,
    oneCopyPerId: COLLECTION_LIST.reduce((n, def) => n + removedCopies(def.name), 0),
    oneTimeCompletion: 0,
    q13Archive: 0,
    q13Restore: 0,
    a21PriorityClear: 0,
    priorityRenumber: 0,
    other: 0,
  };
  const b = taskPlaces(before);
  const a = taskPlaces(after);
  for (const [id, x] of b) {
    const y = a.get(id);
    if (!y) {
      counts.other += 1;
      continue;
    }
    if (!x.archived && y.archived) {
      if (typeof y.rec.archivedWithPlanId === 'string' && y.rec.archivedWithPlanId !== '') counts.q13Archive += 1;
      else counts.oneTimeCompletion += 1;
    } else if (x.archived && !y.archived) {
      counts.q13Restore += 1;
    } else if (!deepEqual(x.rec, y.rec)) {
      const keys = new Set([...Object.keys(x.rec), ...Object.keys(y.rec)]);
      const changedKeys = [...keys].filter((k) => !deepEqual(x.rec[k], y.rec[k]));
      const onlyPriority = changedKeys.every((k) => k === 'isPriority' || k === 'priorityOrder');
      if (onlyPriority) {
        if (x.archived) counts.a21PriorityClear += 1;
        else counts.priorityRenumber += 1;
      } else if (x.archived) {
        counts.oneTimeCompletion += 1;
      } else {
        counts.other += 1;
      }
    }
  }
  // 任務以外的集合：救回的紀錄、去掉的重複份數另外算過，剩下的改動都算 other
  const revivedSet = new Set(revivedKeys);
  const ia = indexRecords(before);
  const ib = indexRecords(after);
  const onlyBefore = new Map<string, number>();
  for (const [key, rec] of ia) {
    if (rec.group === 'task') continue;
    const o = ib.get(key);
    if (!o) onlyBefore.set(rec.group, (onlyBefore.get(rec.group) ?? 0) + 1);
    else if (!deepEqual(rec.record, o.record) || rec.listPath !== o.listPath) counts.other += 1;
  }
  for (const [group, n] of onlyBefore) counts.other += Math.max(0, n - removedCopies(group));
  for (const [key, rec] of ib) if (rec.group !== 'task' && !ia.has(key) && !revivedSet.has(key)) counts.other += 1;
  return counts;
}

function noticeCounts(notices: readonly SyncNotice[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const n of notices) out[n.kind] = (out[n.kind] ?? 0) + 1;
  return out;
}

function sameUserCounts(before: Readonly<Rec>, after: Readonly<Rec>): { completion: boolean; tickets: boolean } {
  const b = before as unknown as LifeSyncData;
  const a = after as unknown as LifeSyncData;
  return {
    completion: DIMENSIONS.every((dim) => countIndicatorProgress(b, dim) === countIndicatorProgress(a, dim)),
    tickets: b.lotteryTickets === a.lotteryTickets,
  };
}

/**
 * A47：轉換後的資料在第一次同步時，fixups 會改掉多少筆。都在記憶體裡算，傳入的物件不改。
 * @param content 轉換後的內容（convertLegacy 的 content）
 * @param meta 轉換後的同步資訊
 */
export function measureFirstSync(content: Readonly<Rec>, meta: SyncMetaLocal): NonNullable<DryRunReport['fixups']> {
  const before = syncContentOf(content);
  const full = (c: Readonly<Rec>) => withLocalOnly(c, content);

  // (a) 只對內容跑
  const f = postMergeFixups(before, [], meta);
  const fCounts = sameUserCounts(full(before), full(f.content));
  const contentOnly: FixupImpact = {
    changed: f.changed,
    byKind: attributeFixups(before, f.content, f.revived.map((r) => r.key)),
    notices: noticeCounts(f.notices),
    idempotent: !postMergeFixups(f.content, [], meta).changed,
    completionCountsUnchanged: fCounts.completion,
    lotteryTicketsUnchanged: fCounts.tickets,
  };

  const impact = (localMeta: SyncMetaLocal, remotes: CloudDoc[]): SyncImpact => {
    const clock = createClock({ deviceId: localMeta.deviceId, last: localMeta.clock });
    const r = applySync({ meta: localMeta, data: content, remotes, clock });
    const c = sameUserCounts(full(before), full(r.content));
    return {
      changed: r.changed,
      byKind: attributeFixups(before, r.content, r.steps.fixups.revived.map((x) => x.key)),
      notices: noticeCounts(r.notices),
      contentEqualsContentOnly: deepEqual(r.content, f.content),
      completionCountsUnchanged: c.completion,
      lotteryTicketsUnchanged: c.tickets,
    };
  };

  // (b2) 第二台：從雲端這份開始（同一份資料、同一份同步資訊），換成自己的裝置代號、存檔序號從 0 開始
  let second = newDeviceId();
  while (second === meta.deviceId) second = newDeviceId();
  const cloudDoc = { ...meta.base, [SYNC_META_KEY]: toSharedMeta(meta) } as CloudDoc;
  const secondMeta: SyncMetaLocal = { ...meta, deviceId: second, saveNo: 0 };
  delete secondMeta.retired;

  return {
    contentOnly,
    firstSyncAlone: impact(meta, []),
    firstSyncSecondDevice: impact(secondMeta, [cloudDoc]),
  };
}

function errorCode(err: unknown): string {
  if (err instanceof ConversionError) return err.code;
  if (err instanceof Error) return `EXCEPTION:${err.name}`;
  return 'EXCEPTION:unknown';
}

export interface DryRunOptions {
  /** 系統暫存資料夾（測試用） */
  tmpRoot?: string;
  /** 量時間各跑幾次 */
  timingRuns?: number;
}

/**
 * 在沙盒的資料檔複本上試轉換，回傳只有數字的報告。不寫任何檔案。
 * @throws DryRunRefusal 路徑不是沙盒、資料檔不是一般檔案、不是 JSON 物件
 */
export function runDryRun(sandboxDir: string, options: DryRunOptions = {}): DryRunReport {
  const file = resolveSandboxDataFile(sandboxDir, options.tmpRoot);
  const runs = options.timingRuns ?? 20;
  const raw = fs.readFileSync(file);
  const text = stripBom(raw.toString('utf-8'));

  // 和程式讀檔一樣（electron/storage.ts doLoad）：去 BOM → JSON.parse → 要是物件 → normalizeData
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new DryRunRefusal('PARSE_ERROR', '資料檔不是有效的 JSON');
  }
  if (!isPlainObject(parsed)) throw new DryRunRefusal('INVALID_FORMAT', '資料檔的內容不是物件');
  const hasSyncMeta = parsed[SYNC_META_KEY] !== undefined;
  const normalized = normalizeData(parsed) as unknown as Record<string, unknown>;
  const original = syncContentOf(normalized);

  const identity = fixLegacyIdentity(normalized);
  const lr = identity.report;
  const withoutIdPer: Record<string, number> = {};
  for (const a of lr.assignedIds) withoutIdPer[a.collection] = (withoutIdPer[a.collection] ?? 0) + 1;
  const dupCollections = [...new Set(lr.duplicateIds.map((d) => d.collection))];
  let acrossLists = 0;
  let withinOneList = 0;
  let identicalCopies = 0;
  for (const d of lr.duplicateIds) {
    const paths = d.places.map((p) => p.listPath);
    if (new Set(paths).size > 1) acrossLists += 1;
    if (new Set(paths).size < paths.length) withinOneList += 1;
    const items = d.places.map((p) => (listAt(normalized, p.listPath) as unknown[])[p.index]);
    if (items.every((it) => deepEqual(it, items[0]))) identicalCopies += 1;
  }

  const report: DryRunReport = {
    file: {
      bytes: raw.length,
      sha256Prefix: crypto.createHash('sha256').update(raw).digest('hex').slice(0, 16),
      hasSyncMeta,
    },
    recordsPerGroup: countGroups(indexRecords(identity.content)),
    legacy: {
      withoutId: { total: lr.assignedIds.length, perCollection: withoutIdPer },
      nonObjectItems: lr.opaqueItems.length,
      nonStringIds: lr.unsupportedIds.length,
      duplicateIds: {
        distinctIds: lr.duplicateIds.length,
        occurrences: lr.duplicateIds.reduce((n, d) => n + d.places.length, 0),
        collections: dupCollections,
        acrossLists,
        withinOneList,
        identicalCopies,
      },
      coercedCounters: null,
      invalidCounters: null,
    },
    conversion: { ok: false, code: 'NOT_RUN' },
  };

  const deviceId = newDeviceId();
  const clock = createClock({ deviceId });
  let conv: ReturnType<typeof convertLegacy>;
  try {
    const t0 = performance.now();
    conv = convertLegacy(normalized, deviceId, clock);
    report.conversion = { ok: true, ms: round(performance.now() - t0, 1) };
  } catch (err) {
    // 轉換錯誤的訊息裡有 id，只記代碼
    report.conversion = { ok: false, code: errorCode(err) };
    return report;
  }
  const { meta } = conv;
  report.legacy.coercedCounters = conv.report.coercedCounters.length;
  report.legacy.invalidCounters = conv.report.invalidCounters.length;

  // 大小（A34）
  const payload = { ...conv.content, [SYNC_META_KEY]: meta };
  const written = stringifyDataFile(payload);
  const sizes = measureSyncSize(payload);
  const todayBytes = utf8Bytes(JSON.stringify(normalized, null, 2));
  report.size = {
    sandboxFileBytes: raw.length,
    todayBytes,
    afterConversionBytes: utf8Bytes(written),
    ratio: round(utf8Bytes(written) / todayBytes, 2),
    syncBytes: sizes.syncBytes,
    baseBytes: sizes.baseBytes,
    parts: sizes.parts,
  };

  // 組回去和原本一樣嗎
  const materialized = materialize(indexRecords(meta.base), meta);
  const reparsed = JSON.parse(written) as Record<string, unknown>;
  const reloaded = syncContentOf(normalizeData(stripSyncMeta(reparsed)));
  const loaded = SyncSession.fromLoaded(reparsed, { deviceId, saveNo: meta.saveNo });
  const materializeEqualsOriginal = deepEqual(materialized, original);
  report.roundTrip = {
    materializeEqualsOriginal,
    materializeEqualsConverted: deepEqual(materialized, syncContentOf(conv.content)),
    reloadEqualsOriginal: deepEqual(reloaded, original),
    reloadNoNewStamps: loaded.status === 'active' && loaded.rotation === null && !loaded.loadChanged,
  };
  if (!materializeEqualsOriginal) report.roundTrip.diffVsOriginal = summarizeDiff(original, materialized);

  // 各維度累計完成次數、抽卡券
  const before = normalized as unknown as LifeSyncData;
  const after = withLocalOnly(materialized, conv.content) as unknown as LifeSyncData;
  const completionByDimension: Record<string, { before: number; after: number; equal: boolean }> = {};
  for (const dim of DIMENSIONS) {
    const b = countIndicatorProgress(before, dim);
    const a = countIndicatorProgress(after, dim);
    completionByDimension[dim] = { before: b, after: a, equal: b === a };
  }
  const ticketsOf = (d: LifeSyncData) => (typeof d.lotteryTickets === 'number' ? d.lotteryTickets : null);
  report.counts = {
    completionByDimension,
    lotteryTickets: { before: ticketsOf(before), after: ticketsOf(after), equal: ticketsOf(before) === ticketsOf(after) },
  };

  // 存檔時蓋戳記要多久（stampChanges；都在記憶體裡，從轉換完的同步資訊開始）
  const content = conv.content;
  const fullCopy = JSON.parse(JSON.stringify(content)) as Record<string, unknown>;
  const tasks = Array.isArray(content.subTasks) ? (content.subTasks as Record<string, unknown>[]) : [];
  let smallChangeStamped = true;
  const smallChange = (): Record<string, unknown> => {
    if (tasks.length > 0) {
      const t = tasks[0];
      const count = typeof t.completionCount === 'number' ? t.completionCount : 0;
      return { ...content, subTasks: [{ ...t, completionCount: count + 1, lastCompletedAt: new Date().toISOString() }, ...tasks.slice(1)] };
    }
    const tickets = typeof content.lotteryTickets === 'number' ? content.lotteryTickets : 0;
    return { ...content, lotteryTickets: tickets + 1 };
  };
  report.timing = {
    stampNoChange: timeIt(runs, () => {
      stampChanges(meta, content, clock);
    }),
    stampNoChangeFullCompare: timeIt(runs, () => {
      stampChanges(meta, fullCopy, clock);
    }),
    stampOneSmallChange: timeIt(runs, () => {
      if (!stampChanges(meta, smallChange(), clock).changed) smallChangeStamped = false;
    }),
    smallChangeKind: tasks.length > 0 ? 'task' : 'lotteryTickets',
    smallChangeStamped,
    noChangeStampedNothing: !stampChanges(meta, content, clock).changed && !stampChanges(meta, fullCopy, clock).changed,
  };

  // A47：原有資料違反的規則、第一次同步時 fixups 會改多少筆
  report.invariants = checkInvariants(syncContentOf(content), meta);
  report.fixups = measureFirstSync(content, meta);
  return report;
}

function main(): void {
  const args = process.argv.slice(2);
  if (args.length !== 1 || args[0].startsWith('--')) {
    console.error('用法：node scripts/sync-dry-run.ts <dev-sandbox.ts 建立的沙盒資料夾>');
    process.exit(2);
  }
  try {
    const report = runDryRun(args[0]);
    console.log(JSON.stringify(report, null, 2));
  } catch (err) {
    if (err instanceof DryRunRefusal) {
      console.error(`[sync-dry-run] 拒絕執行（${err.code}）：${err.message}`);
      process.exit(2);
    }
    // 其他錯誤的訊息可能帶資料內容，只印種類
    console.error(`[sync-dry-run] 失敗：${errorCode(err)}`);
    process.exit(1);
  }
}

// 直接執行時才跑；被測試 import 時只提供函式
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
