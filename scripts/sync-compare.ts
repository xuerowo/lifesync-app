// 新同步的「兩台一致嗎」檢查（階段 1 完成條件 3，第 1 階段計畫修訂 A7、A18）：
// 比較兩個沙盒的資料檔，以及假雲端（npm run mock-webdav）上的同步檔，只印筆數、是非值和「哪個路徑不一樣」，不印內容。
//
// 用法（在專案資料夾執行）：
//   node scripts/sync-compare.ts <沙盒A> <沙盒B> [--cloud <假雲端資料夾>] [--config <測試用雲端設定>] [--expect-tickets <張數>] [--gallery | --gallery-referenced]
//   任一邊可以換成 adb:com.lifesync.app.test[@<裝置序號>]：模擬器（或接上的手機）裡測試版 App 的資料檔，
//   經過 `adb exec-out run-as com.lifesync.app.test cat files/lifesync-data.json` 只讀（只准測試版，正式版一律拒絕）
//   --cloud：mock-webdav 印出的資料夾（lifesync-mock-webdav-…，或它底下的 dav）；不給就不看雲端
//   --config：解開雲端檔用的測試用主密碼所在的設定檔；預設是 dev-sandbox.ts 建的那份（系統暫存資料夾\lifesync-sync-test\config.json）
//   --expect-tickets：另外記帳算出的券數，兩邊都要等於它
//   --gallery：另外比兩邊的圖庫（檔名和 SHA-256）；沙盒看 <沙盒>\gallery\，手機經過
//     `adb exec-out run-as com.lifesync.app.test sh -c '…sha256sum…'` 只讀 files/gallery/（暫存檔 *.tmp、*.part 不算）
//   --gallery-referenced：和 --gallery 一樣，但只比資料用到的圖（手機只在要顯示時才下載，平常不會有全部）
//
// 比什麼：
// - 內容：資料檔去掉只屬於這台的欄位（cloudConfig、rewardFolderPath、_sync）後，兩邊要一模一樣
// - 共用的同步資訊：_sync 去掉只屬於這台的部分（base、deviceId、saveNo、clock）後，兩邊要一模一樣
// - 每一邊：base 和內容一樣（沒有還沒蓋戳記的修改）、券數和券的計數器加總一樣
// - 雲端：每一份裝置檔都解得開；內容、共用同步資訊和兩邊一樣；這台自己的雲端檔＝這台現在會上傳的內容（再同步一次不會上傳）
// - 圖庫（--gallery）：同名的檔案 SHA-256 要一樣、不能只有一邊有（檔名大小寫不同算兩個檔）
// 結果全部一致時結束碼 0，否則 1；參數錯誤 2。
//
// 安全規則：沙盒只接受 dev-sandbox.ts 建的（isSandboxDir），adb 只接受測試版 App（com.lifesync.app.test），
// 雲端只接受系統暫存資料夾底下的 lifesync-mock-webdav-…；只讀不寫。
import { execFileSync } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { SYNC_TEST_CONFIG_DIR_NAME, isSandboxDir } from './dev-sandbox.ts';
import { canonicalJson } from '../src/sync/canonical.ts';
import { decodeLsync } from '../src/sync/cloudFile.ts';
import { SYNC_DIR, parseSyncDirName } from '../src/sync/cloudLayout.ts';
import { SYNC_META_KEY } from '../src/sync/format.ts';
import { counterTotal } from '../src/sync/model.ts';
import { referencedGalleryNames } from '../src/shared/galleryNames.ts';
import type { CounterState } from '../src/sync/model.ts';
import { LOCAL_ONLY_TOP, SETTINGS_KEY } from '../src/sync/schema.ts';

const DATA_FILE_NAME = 'lifesync-data.json';
/** 只屬於這台、兩台本來就不一樣的同步資訊欄位（retired：這台換掉的舊代號，src/sync/applySync.ts 換成這台自己的） */
export const PER_DEVICE_META_KEYS = ['base', 'deviceId', 'saveNo', 'clock', 'retired'] as const;
/** 最多列出幾個不一樣的路徑 */
const MAX_PATHS = 40;

type Json = unknown;
const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

/** 兩個 JSON 值不一樣的路徑（只有路徑，沒有值）；陣列照位置比，長度不同也列出來 */
export function diffPaths(a: Json, b: Json, at = '', out: string[] = [], names: readonly [string, string] = ['A', 'B']): string[] {
  if (out.length >= MAX_PATHS) return out;
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) out.push(`${at || '(root)'}.length`);
    for (let i = 0; i < Math.min(a.length, b.length); i++) diffPaths(a[i], b[i], `${at}[${i}]`, out, names);
    return out;
  }
  if (isObj(a) && isObj(b)) {
    const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])].sort();
    for (const k of keys) {
      const p = at ? `${at}.${k}` : k;
      if (!(k in a)) out.push(`${p} (only in ${names[1]})`);
      else if (!(k in b)) out.push(`${p} (only in ${names[0]})`);
      else diffPaths(a[k], b[k], p, out, names);
      if (out.length >= MAX_PATHS) break;
    }
    return out;
  }
  if (canonicalJson(a) !== canonicalJson(b)) out.push(at || '(root)');
  return out;
}

const equal = (a: Json, b: Json) => canonicalJson(a) === canonicalJson(b);

/** 資料檔的內容（去掉只屬於這台的欄位） */
export function contentOf(data: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(data)) if (!(LOCAL_ONLY_TOP as readonly string[]).includes(k)) out[k] = v;
  return out;
}

/** 共用的同步資訊（去掉 base、deviceId、saveNo、clock） */
export function sharedMetaOf(meta: unknown): Record<string, unknown> | null {
  if (!isObj(meta)) return null;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(meta)) if (!(PER_DEVICE_META_KEYS as readonly string[]).includes(k)) out[k] = v;
  return out;
}

/** 這台換掉的舊代號（_sync.retired） */
const retiredOf = (meta: unknown): string[] => (isObj(meta) && Array.isArray(meta.retired) ? meta.retired.filter((id): id is string => typeof id === 'string') : []);

/** 這台現在會上傳的雲端內容：base + _sync 去掉 base（engine.ts 的 cloudDocOf） */
function uploadDocOf(meta: Record<string, unknown>): Record<string, unknown> {
  const { base, ...shared } = meta;
  return { ...(isObj(base) ? base : {}), [SYNC_META_KEY]: shared };
}

const TICKET_COUNTER = `${SETTINGS_KEY}.lotteryTickets`;

export interface SideReport {
  label: string;
  converted: boolean;
  deviceId: string | null;
  tickets: unknown;
  ticketCounterTotal: number | null;
  ticketsMatchCounter: boolean;
  baseMatchesContent: boolean;
  baseDiffPaths: string[];
}

export interface CloudFileReport {
  name: string;
  deviceId: string | null;
  /** retired：A 或 B 換掉的舊代號留在雲端的檔（停在換代號前的狀態，本來就和現在不一樣，只檢查解得開） */
  owner: 'A' | 'B' | 'retired' | 'other';
  decoded: boolean;
  error?: string;
  contentEqualsA?: boolean;
  sharedMetaEqualsA?: boolean;
  /** 這台自己的檔案：和這台現在會上傳的一樣（再同步一次不會上傳） */
  equalsOwnersUpload?: boolean;
  diffPaths?: string[];
}

export interface CompareReport {
  ok: boolean;
  content: { identical: boolean; topKeys: number; diffPaths: string[] };
  sharedMeta: { identical: boolean; sameDataSet: boolean; diffPaths: string[]; recordStamps: number; counters: number; deletionMarks: number };
  sides: [SideReport, SideReport];
  tickets: { equal: boolean; expected: number | null; matchesExpected: boolean | null };
  cloud: { checked: boolean; files: CloudFileReport[]; ownFilesFound: { A: boolean; B: boolean } } | null;
  gallery: GalleryCompareReport | null;
  problems: string[];
}

/** 圖庫裡一個檔案（只有大小和 SHA-256，不看內容） */
export interface GalleryFileInfo {
  bytes: number;
  sha256: string;
}

/** 一邊的圖庫：檔名 → 大小和 SHA-256 */
export type GalleryListing = Map<string, GalleryFileInfo>;

/** all：整個圖庫；referenced：只看資料用到的圖 */
export type GalleryScope = 'all' | 'referenced';

export interface GalleryCompareReport {
  scope: GalleryScope;
  countA: number;
  countB: number;
  /** 兩邊都有、SHA-256 一樣 */
  same: number;
  onlyA: string[];
  onlyB: string[];
  /** 兩邊都有、內容不一樣 */
  differ: string[];
  /** referenced 時：資料用到、兩邊都沒有的 */
  missingBoth: string[];
}

export interface CompareOptions {
  /** 假雲端的 dav 資料夾（裡面有 LifeSync/sync/） */
  cloudDavDir?: string | null;
  masterPassword?: string | null;
  expectTickets?: number | null;
  /** 要不要比圖庫（compareSides／compareSandboxes 會讀兩邊的圖庫） */
  gallery?: GalleryScope | null;
  /** 已經讀好的兩邊圖庫（compareData 用；給了 gallery 卻沒給這個時不比） */
  galleries?: [GalleryListing, GalleryListing] | null;
}

const parseDataText = (text: string): Record<string, unknown> => {
  const data: unknown = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
  if (!isObj(data)) throw new Error(`${DATA_FILE_NAME} is not a JSON object`);
  return data;
};

function readDataFile(dir: string): Record<string, unknown> {
  return parseDataText(fs.readFileSync(path.join(dir, DATA_FILE_NAME), 'utf-8'));
}

// ── 比較的一邊：沙盒資料夾，或模擬器（手機）裡測試版 App 的資料檔 ──

/** 只准讀這個 App（測試版）的資料：正式版 com.lifesync.app 是用戶真正的資料，絕不碰 */
export const ADB_TEST_APP_ID = 'com.lifesync.app.test';

/**
 * 比較的一邊：
 * - sandbox：dev-sandbox.ts 建的沙盒資料夾
 * - adb：`adb:com.lifesync.app.test[@<裝置序號>]`，經過 `adb exec-out run-as <id> cat files/lifesync-data.json` 只讀
 */
export type CompareSide = { kind: 'sandbox'; dir: string } | { kind: 'adb'; appId: string; serial: string | null };

/** adb 裝置序號：只准英數和 . : _ -（會放進 adb 的參數，不經過 shell，也不能帶空白或選項） */
const SERIAL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9.:_-]{0,63}$/;

/** 命令列的一邊 → CompareSide；adb: 開頭但不是測試版 App、序號不合格時丟 CompareArgsError */
export function parseSide(arg: string): CompareSide {
  if (!arg.startsWith('adb:')) return { kind: 'sandbox', dir: path.resolve(arg) };
  const rest = arg.slice('adb:'.length);
  const at = rest.indexOf('@');
  const appId = at === -1 ? rest : rest.slice(0, at);
  const serial = at === -1 ? null : rest.slice(at + 1);
  if (appId !== ADB_TEST_APP_ID) throw new CompareArgsError(`only adb:${ADB_TEST_APP_ID} is allowed (got adb:${appId})`);
  if (serial !== null && !SERIAL_PATTERN.test(serial)) throw new CompareArgsError(`bad adb serial: ${serial}`);
  return { kind: 'adb', appId, serial };
}

/** 一邊的名稱（顯示用） */
export const sideLabel = (side: CompareSide): string => (side.kind === 'sandbox' ? side.dir : `adb:${side.appId}${side.serial ? `@${side.serial}` : ''}`);

/** adb 讀資料檔的參數（不經過 shell；run-as 只讀得到可除錯的測試版 App 自己的檔案） */
export function adbReadArgs(side: Extract<CompareSide, { kind: 'adb' }>): string[] {
  if (side.appId !== ADB_TEST_APP_ID) throw new CompareArgsError(`only ${ADB_TEST_APP_ID} is allowed`);
  return [...(side.serial ? ['-s', side.serial] : []), 'exec-out', 'run-as', side.appId, 'cat', `files/${DATA_FILE_NAME}`];
}

/** 執行 adb、回傳 stdout（測試給假的） */
export type AdbRunner = (args: string[]) => Buffer;

/** 預設的 adb：ANDROID_HOME（去掉前後的引號）\platform-tools\adb，找不到時用 PATH 上的 adb */
export function defaultAdbPath(env: NodeJS.ProcessEnv = process.env): string {
  const exe = process.platform === 'win32' ? 'adb.exe' : 'adb';
  for (const name of ['ANDROID_HOME', 'ANDROID_SDK_ROOT']) {
    const key = Object.keys(env).find((k) => k.toLowerCase() === name.toLowerCase());
    const raw = key ? env[key] : undefined;
    const sdk = raw?.trim().replace(/^(["'])(.*)\1$/, '$2').trim();
    if (sdk) {
      const candidate = path.join(sdk, 'platform-tools', exe);
      if (fs.existsSync(candidate)) return candidate;
    }
  }
  return 'adb';
}

const defaultAdbRunner: AdbRunner = (args) => execFileSync(defaultAdbPath(), args, { maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });

/** 讀一邊的資料檔 */
export function readSide(side: CompareSide, runAdb: AdbRunner = defaultAdbRunner): Record<string, unknown> {
  if (side.kind === 'sandbox') return readDataFile(side.dir);
  const out = runAdb(adbReadArgs(side)).toString('utf-8');
  // run-as 失敗時（沒裝、不是 debug 版）stdout 是錯誤訊息，不是 JSON（trimStart 也會去掉開頭的 BOM）
  if (!out.trimStart().startsWith('{')) throw new Error(`could not read ${DATA_FILE_NAME} from ${sideLabel(side)}`);
  return parseDataText(out);
}

function sideReport(label: string, data: Record<string, unknown>): SideReport {
  const meta = data[SYNC_META_KEY];
  const content = contentOf(data);
  const m = isObj(meta) ? meta : null;
  const counters = m && isObj(m.counters) ? (m.counters as Record<string, CounterState>) : null;
  const ticketTotal = counters ? counterTotal(counters[TICKET_COUNTER]) : null;
  const baseDiff = m ? diffPaths(m.base, content) : ['(no _sync)'];
  return {
    label,
    converted: m !== null,
    deviceId: m && typeof m.deviceId === 'string' ? m.deviceId : null,
    tickets: content.lotteryTickets,
    ticketCounterTotal: ticketTotal,
    // 沒存過計數器（券從沒變過）時，加總就是 0；券數以內容為準
    ticketsMatchCounter: ticketTotal !== null && (ticketTotal === content.lotteryTickets || (counters?.[TICKET_COUNTER] === undefined && content.lotteryTickets === 0)),
    baseMatchesContent: baseDiff.length === 0,
    baseDiffPaths: baseDiff,
  };
}

export function compareSandboxes(dirA: string, dirB: string, options: CompareOptions = {}): Promise<CompareReport> {
  return compareSides({ kind: 'sandbox', dir: dirA }, { kind: 'sandbox', dir: dirB }, options);
}

/** 比較兩邊（沙盒或 adb:com.lifesync.app.test） */
export async function compareSides(sideA: CompareSide, sideB: CompareSide, options: CompareOptions = {}, runAdb?: AdbRunner): Promise<CompareReport> {
  const galleries: [GalleryListing, GalleryListing] | null = options.gallery ? [readGallerySide(sideA, runAdb), readGallerySide(sideB, runAdb)] : null;
  return compareData(readSide(sideA, runAdb), readSide(sideB, runAdb), { ...options, galleries });
}

// ── 圖庫（--gallery）──

/** 暫存檔（兩邊的加密、下載、匯入寫一半的檔案）：不算圖庫的圖 */
export const isGalleryTempName = (name: string): boolean => /\.(tmp|part)$/i.test(name);

const sha256File = (file: string): string => {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(1024 * 1024);
    for (;;) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      hash.update(buf.subarray(0, n));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
};

/** 沙盒的圖庫（<沙盒>\gallery\；沒有這個資料夾 = 空的） */
export function readSandboxGallery(dir: string): GalleryListing {
  const galleryDir = path.join(dir, 'gallery');
  const out: GalleryListing = new Map();
  if (!fs.existsSync(galleryDir)) return out;
  for (const d of fs.readdirSync(galleryDir, { withFileTypes: true })) {
    if (!d.isFile() || isGalleryTempName(d.name)) continue;
    const file = path.join(galleryDir, d.name);
    out.set(d.name, { bytes: fs.statSync(file).size, sha256: sha256File(file) });
  }
  return out;
}

/**
 * 手機那邊算圖庫每張的大小和 SHA-256 的 shell 指令（在 App 自己的資料夾裡、用 App 的身分跑，只讀）。
 * 每個檔案一行：「<大小> <SHA-256>  ./<檔名>」。檔名有空白、中文、#、% 也沒關係（都在雙引號裡，不經過 shell 展開）。
 */
export const ADB_GALLERY_SCRIPT =
  'cd files/gallery 2>/dev/null || exit 0; for f in * .[!.]* ..?*; do [ -f "$f" ] || continue; echo "$(stat -c %s "./$f") $(sha256sum "./$f")"; done';

/** adb 讀圖庫的參數（exec-out：輸出不經過換行轉換；只准測試版 App） */
export function adbGalleryArgs(side: Extract<CompareSide, { kind: 'adb' }>): string[] {
  if (side.appId !== ADB_TEST_APP_ID) throw new CompareArgsError(`only ${ADB_TEST_APP_ID} is allowed`);
  return [...(side.serial ? ['-s', side.serial] : []), 'exec-out', `run-as ${side.appId} sh -c '${ADB_GALLERY_SCRIPT}'`];
}

/** ADB_GALLERY_SCRIPT 的輸出 → 圖庫（看不懂的行丟錯，訊息不含內容） */
export function parseAdbGalleryOutput(text: string): GalleryListing {
  const out: GalleryListing = new Map();
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    const m = /^(\d+) ([0-9a-f]{64}) {2}\.\/(.+)$/.exec(line.replace(/\r$/, ''));
    if (!m) throw new Error('could not read the phone gallery listing (run-as failed or an unexpected line)');
    if (isGalleryTempName(m[3])) continue;
    out.set(m[3], { bytes: Number(m[1]), sha256: m[2] });
  }
  return out;
}

/** 讀一邊的圖庫 */
export function readGallerySide(side: CompareSide, runAdb: AdbRunner = defaultAdbRunner): GalleryListing {
  if (side.kind === 'sandbox') return readSandboxGallery(side.dir);
  return parseAdbGalleryOutput(runAdb(adbGalleryArgs(side)).toString('utf-8'));
}

/** 比兩邊的圖庫；refs 給了時只看這些名稱（referenced） */
export function compareGalleries(a: GalleryListing, b: GalleryListing, scope: GalleryScope, refs: ReadonlySet<string> | null = null): GalleryCompareReport {
  const pick = (m: GalleryListing) => (refs ? new Map([...m].filter(([n]) => refs.has(n))) : m);
  const A = pick(a);
  const B = pick(b);
  const report: GalleryCompareReport = { scope, countA: A.size, countB: B.size, same: 0, onlyA: [], onlyB: [], differ: [], missingBoth: [] };
  for (const [name, info] of A) {
    const other = B.get(name);
    if (!other) report.onlyA.push(name);
    else if (other.sha256 !== info.sha256 || other.bytes !== info.bytes) report.differ.push(name);
    else report.same++;
  }
  for (const name of B.keys()) if (!A.has(name)) report.onlyB.push(name);
  if (refs) for (const name of refs) if (!A.has(name) && !B.has(name)) report.missingBoth.push(name);
  for (const list of [report.onlyA, report.onlyB, report.differ, report.missingBoth]) list.sort();
  return report;
}

/** 比較兩份已經讀進來的資料檔 */
export async function compareData(dataA: Record<string, unknown>, dataB: Record<string, unknown>, options: CompareOptions = {}): Promise<CompareReport> {
  const problems: string[] = [];
  const contentA = contentOf(dataA);
  const contentB = contentOf(dataB);
  const contentDiff = diffPaths(contentA, contentB);
  const metaA = sharedMetaOf(dataA[SYNC_META_KEY]);
  const metaB = sharedMetaOf(dataB[SYNC_META_KEY]);
  const metaDiff = metaA && metaB ? diffPaths(metaA, metaB) : ['(not converted)'];
  const sides: [SideReport, SideReport] = [sideReport('A', dataA), sideReport('B', dataB)];

  if (contentDiff.length) problems.push(`content differs at ${contentDiff.length}${contentDiff.length >= MAX_PATHS ? '+' : ''} path(s)`);
  if (metaDiff.length) problems.push(`shared sync meta differs at ${metaDiff.length}${metaDiff.length >= MAX_PATHS ? '+' : ''} path(s)`);
  for (const s of sides) {
    if (!s.converted) problems.push(`${s.label}: not converted (no _sync)`);
    if (!s.baseMatchesContent) problems.push(`${s.label}: _sync.base differs from content (unsaved or unstamped changes)`);
    if (!s.ticketsMatchCounter) problems.push(`${s.label}: lotteryTickets differs from its ticket counter total`);
  }
  const ticketsEqual = equal(sides[0].tickets, sides[1].tickets);
  if (!ticketsEqual) problems.push('tickets differ between A and B');
  const expected = options.expectTickets ?? null;
  const matchesExpected = expected === null ? null : sides[0].tickets === expected && sides[1].tickets === expected;
  if (matchesExpected === false) problems.push('tickets differ from the expected ledger');

  let cloud: CompareReport['cloud'] = null;
  if (options.cloudDavDir) {
    const syncDir = path.join(options.cloudDavDir, ...SYNC_DIR.split('/').filter(Boolean));
    const names = fs.existsSync(syncDir) ? fs.readdirSync(syncDir).sort() : [];
    const files: CloudFileReport[] = [];
    const retiredIds = new Set([...retiredOf(dataA[SYNC_META_KEY]), ...retiredOf(dataB[SYNC_META_KEY])]);
    const uploads = { A: isObj(dataA[SYNC_META_KEY]) ? uploadDocOf(dataA[SYNC_META_KEY] as Record<string, unknown>) : null, B: isObj(dataB[SYNC_META_KEY]) ? uploadDocOf(dataB[SYNC_META_KEY] as Record<string, unknown>) : null };
    for (const name of names) {
      const parsed = parseSyncDirName(name);
      if (!parsed || parsed.kind !== 'device') continue;
      const deviceId = parsed.deviceId;
      const owner: CloudFileReport['owner'] =
        deviceId === sides[0].deviceId ? 'A' : deviceId === sides[1].deviceId ? 'B' : retiredIds.has(deviceId) ? 'retired' : 'other';
      const report: CloudFileReport = { name, deviceId, owner, decoded: false };
      try {
        if (!options.masterPassword) throw Object.assign(new Error('no master password'), { code: 'NO_PASSWORD' });
        const { doc } = await decodeLsync(new Uint8Array(fs.readFileSync(path.join(syncDir, name))), options.masterPassword);
        report.decoded = true;
        const docContent = contentOf(doc);
        report.contentEqualsA = equal(docContent, contentA);
        report.sharedMetaEqualsA = equal(sharedMetaOf(doc[SYNC_META_KEY]), metaA);
        const paths = [...diffPaths(docContent, contentA, '', [], ['file', 'A']).map((p) => `content:${p}`), ...diffPaths(sharedMetaOf(doc[SYNC_META_KEY]), metaA, '', [], ['file', 'A']).map((p) => `meta:${p}`)];
        if (owner === 'A' || owner === 'B') {
          report.equalsOwnersUpload = equal(doc, uploads[owner]);
          if (!report.equalsOwnersUpload) paths.push(...diffPaths(doc, uploads[owner], '', [], ['file', `${owner}-upload`]).map((p) => `vs-${owner}-upload:${p}`));
        }
        report.diffPaths = paths.slice(0, MAX_PATHS);
      } catch (e) {
        report.error = (e as { code?: string }).code ?? (e as Error).name;
      }
      if (!report.decoded) problems.push(`cloud ${name}: not decoded (${report.error})`);
      else if (owner !== 'retired') {
        if (!report.contentEqualsA) problems.push(`cloud ${name}: content differs from A`);
        if (!report.sharedMetaEqualsA) problems.push(`cloud ${name}: shared sync meta differs from A`);
        if (report.equalsOwnersUpload === false) problems.push(`cloud ${name}: differs from what ${owner} would upload now (next sync would upload)`);
      }
      files.push(report);
    }
    const ownFilesFound = { A: files.some((f) => f.owner === 'A'), B: files.some((f) => f.owner === 'B') };
    if (!ownFilesFound.A) problems.push("cloud: A's device file not found");
    if (!ownFilesFound.B) problems.push("cloud: B's device file not found");
    cloud = { checked: true, files, ownFilesFound };
  }

  let gallery: GalleryCompareReport | null = null;
  if (options.gallery && options.galleries) {
    const refs = options.gallery === 'referenced' ? new Set([...referencedGalleryNames(contentA), ...referencedGalleryNames(contentB)]) : null;
    gallery = compareGalleries(options.galleries[0], options.galleries[1], options.gallery, refs);
    if (gallery.onlyA.length) problems.push(`gallery: ${gallery.onlyA.length} file(s) only in A`);
    if (gallery.onlyB.length) problems.push(`gallery: ${gallery.onlyB.length} file(s) only in B`);
    if (gallery.differ.length) problems.push(`gallery: ${gallery.differ.length} file(s) differ (SHA-256)`);
  }

  const counters = metaA && isObj(metaA.counters) ? Object.keys(metaA.counters).length : 0;
  return {
    ok: problems.length === 0,
    content: { identical: contentDiff.length === 0, topKeys: Object.keys(contentA).length, diffPaths: contentDiff },
    sharedMeta: {
      identical: metaDiff.length === 0,
      sameDataSet: Boolean(metaA && metaB && metaA.dataSetId === metaB.dataSetId),
      diffPaths: metaDiff,
      recordStamps: metaA && isObj(metaA.stamps) ? Object.keys(metaA.stamps).length : 0,
      counters,
      deletionMarks: metaA && isObj(metaA.deleted) ? Object.keys(metaA.deleted).length : 0,
    },
    sides,
    tickets: { equal: ticketsEqual, expected, matchesExpected },
    cloud,
    gallery,
    problems,
  };
}

/** 假雲端資料夾：系統暫存資料夾底下的 lifesync-mock-webdav-…（或它的 dav） → dav 資料夾 */
export function resolveMockDav(dir: string, tmpRoot = os.tmpdir()): string | null {
  const resolved = path.resolve(dir);
  const root = path.basename(resolved).toLowerCase() === 'dav' ? path.dirname(resolved) : resolved;
  if (path.dirname(root).toLowerCase() !== path.resolve(tmpRoot).toLowerCase()) return null;
  if (!path.basename(root).startsWith('lifesync-mock-webdav-')) return null;
  const dav = path.join(root, 'dav');
  return fs.existsSync(dav) && fs.statSync(dav).isDirectory() ? dav : null;
}

export function formatReport(r: CompareReport): string {
  const lines: string[] = [];
  const list = (paths: string[]) => (paths.length ? `\n    ${paths.join('\n    ')}` : '');
  lines.push(`content identical: ${r.content.identical} (top-level keys ${r.content.topKeys})${list(r.content.diffPaths)}`);
  lines.push(
    `shared sync meta identical: ${r.sharedMeta.identical} (same data set ${r.sharedMeta.sameDataSet}; records with stamps ${r.sharedMeta.recordStamps}, counters ${r.sharedMeta.counters}, deletion marks ${r.sharedMeta.deletionMarks})${list(r.sharedMeta.diffPaths)}`,
  );
  for (const s of r.sides) {
    lines.push(
      `${s.label}: converted ${s.converted}, device ${s.deviceId ?? '-'}, tickets ${String(s.tickets)}, ticket counter total ${s.ticketCounterTotal ?? '-'}, base matches content ${s.baseMatchesContent}${list(s.baseMatchesContent ? [] : s.baseDiffPaths)}`,
    );
  }
  lines.push(`tickets equal: ${r.tickets.equal}${r.tickets.expected !== null ? `; expected ${r.tickets.expected}: ${r.tickets.matchesExpected}` : ''}`);
  if (r.cloud) {
    lines.push(`cloud device files: ${r.cloud.files.length} (A's found ${r.cloud.ownFilesFound.A}, B's found ${r.cloud.ownFilesFound.B})`);
    for (const f of r.cloud.files) {
      lines.push(
        `  ${f.name} [${f.owner}]: decoded ${f.decoded}${f.error ? ` (${f.error})` : ''}${f.decoded ? `, content = A ${f.contentEqualsA}, shared meta = A ${f.sharedMetaEqualsA}${f.equalsOwnersUpload !== undefined ? `, = ${f.owner}'s next upload ${f.equalsOwnersUpload}` : ''}` : ''}${list(f.diffPaths ?? [])}`,
      );
    }
  } else lines.push('cloud: not checked (no --cloud)');
  if (r.gallery) {
    const g = r.gallery;
    // 只印個數和「只有一邊有／不一樣」的檔名，不印內容
    const named = [...g.onlyA.map((n) => `only A: ${n}`), ...g.onlyB.map((n) => `only B: ${n}`), ...g.differ.map((n) => `differ: ${n}`)].slice(0, MAX_PATHS);
    lines.push(
      `gallery (${g.scope}): A ${g.countA}, B ${g.countB}, same ${g.same}, only in A ${g.onlyA.length}, only in B ${g.onlyB.length}, differ ${g.differ.length}${g.scope === 'referenced' ? `, missing on both ${g.missingBoth.length}` : ''}${list(named)}`,
    );
  }
  lines.push(r.ok ? 'RESULT: identical' : `RESULT: ${r.problems.length} problem(s)\n  - ${r.problems.join('\n  - ')}`);
  return lines.join('\n');
}

export class CompareArgsError extends Error {}

export interface CompareArgs {
  sideA: CompareSide;
  sideB: CompareSide;
  cloud: string | null;
  config: string;
  expectTickets: number | null;
  gallery: GalleryScope | null;
}

export function parseArgs(argv: string[], tmpRoot = os.tmpdir()): CompareArgs {
  const positional: CompareSide[] = [];
  let cloud: string | null = null;
  let config = path.join(tmpRoot, SYNC_TEST_CONFIG_DIR_NAME, 'config.json');
  let expectTickets: number | null = null;
  let gallery: GalleryScope | null = null;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const value = () => {
      const v = argv[++i];
      if (v === undefined || v.startsWith('--')) throw new CompareArgsError(`${arg} needs a value`);
      return v;
    };
    if (arg === '--cloud') cloud = value();
    else if (arg === '--config') config = path.resolve(value());
    else if (arg === '--expect-tickets') {
      const v = value();
      if (!/^-?\d+$/.test(v)) throw new CompareArgsError('--expect-tickets must be an integer');
      expectTickets = Number(v);
    } else if (arg === '--gallery') gallery = gallery ?? 'all';
    else if (arg === '--gallery-referenced') gallery = 'referenced';
    else if (arg.startsWith('--')) throw new CompareArgsError(`unknown option ${arg}`);
    else positional.push(parseSide(arg));
  }
  if (positional.length !== 2) {
    throw new CompareArgsError(
      `usage: node scripts/sync-compare.ts <sandboxA|adb:${ADB_TEST_APP_ID}[@serial]> <sandboxB|adb:…> [--cloud <mock root>] [--config <file>] [--expect-tickets <n>] [--gallery | --gallery-referenced]`,
    );
  }
  return { sideA: positional[0], sideB: positional[1], cloud, config, expectTickets, gallery };
}

async function main() {
  let args: CompareArgs;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (e) {
    console.error((e as Error).message);
    process.exit(2);
  }
  for (const side of [args.sideA, args.sideB]) {
    if (side.kind === 'sandbox' && !isSandboxDir(side.dir)) {
      console.error(`not a sandbox folder made by dev-sandbox.ts: ${side.dir}`);
      process.exit(2);
    }
  }
  let cloudDavDir: string | null = null;
  let masterPassword: string | null = null;
  if (args.cloud) {
    cloudDavDir = resolveMockDav(args.cloud);
    if (!cloudDavDir) {
      console.error(`not a mock-webdav folder (lifesync-mock-webdav-… under ${os.tmpdir()}): ${args.cloud}`);
      process.exit(2);
    }
    try {
      const text = fs.readFileSync(args.config, 'utf-8');
      const c: unknown = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
      masterPassword = isObj(c) && typeof c.masterPassword === 'string' ? c.masterPassword : null;
    } catch {
      masterPassword = null;
    }
  }
  const report = await compareSides(args.sideA, args.sideB, { cloudDavDir, masterPassword, expectTickets: args.expectTickets, gallery: args.gallery });
  console.log(formatReport(report));
  process.exit(report.ok ? 0 : 1);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e: unknown) => {
    console.error(`sync-compare failed: ${(e as { code?: string }).code ?? (e as Error).name}`);
    process.exit(2);
  });
}
