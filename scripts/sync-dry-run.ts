// 新同步的「試轉換」：在沙盒裡的資料檔複本上跑一次舊資料 → 新格式的轉換，只印數字、不寫任何東西。
// 設計見第 1 階段計畫草稿 P3.5、第 1 階段計畫修訂 A9、A18、A31、A34。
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
import { normalizeData } from '../src/shared/defaultData.ts';
import { deepEqual } from '../src/sync/canonical.ts';
import { ConversionError, convertLegacy, fixLegacyIdentity } from '../src/sync/convert.ts';
import { stampChanges } from '../src/sync/diff.ts';
import { SYNC_META_KEY, stripSyncMeta } from '../src/sync/format.ts';
import { createClock } from '../src/sync/hlc.ts';
import { EXTRAS_GROUP, indexRecords, listAt, materialize, syncContentOf, withLocalOnly } from '../src/sync/index.ts';
import type { RecordIndex } from '../src/sync/index.ts';
import { newDeviceId } from '../src/sync/model.ts';
import { COLLECTION_LIST, LOCAL_ONLY_TOP, SETTINGS_KEY } from '../src/sync/schema.ts';
import { SyncSession } from '../src/sync/session.ts';
import { measureSyncSize, stringifyDataFile } from '../src/sync/size.ts';
import type { AchievementCategory, LifeSyncData } from '../src/types/data.ts';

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
