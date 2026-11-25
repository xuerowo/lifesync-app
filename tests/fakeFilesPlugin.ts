// 記憶體裡的假 LifeSyncFiles 外掛（src/platform/filesPlugin.ts），照第 2 階段計畫 WP2 的約定：
// - 路徑是相對路徑，最多 3 層，每層符合 ^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$，不合的一律 INVALID_PATH；
// - list 只列那一層的檔案，資料夾不存在時是 []；
// - 寫入、複製是原子的（要嘛整個換掉、要嘛完全沒動）；rename 目標已存在時 ALREADY_EXISTS；
// - 失敗時 reject 的錯誤物件帶 code（NOT_FOUND、ALREADY_EXISTS、INVALID_PATH、NO_SPACE、IO_ERROR）。
//
// 另外給測試用的工具：直接看、改「磁碟」內容，指定某個操作失敗，以及模擬 App 在任意一步被殺掉
// （crashAfter(n)：前 n 個會改動檔案的操作照做，之後每個操作都失敗；reopen() 是重新打開 App，同一份磁碟、沒有故障）。

import type { FilesEntry, FilesErrorCode, FilesRoot, LifeSyncFilesPlugin } from '../src/platform/filesPlugin.ts';

const SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const MUTATING = new Set(['writeText', 'writeBase64', 'copy', 'rename', 'delete']);

export type FakeFilesOp = 'list' | 'readText' | 'readBase64' | 'writeText' | 'writeBase64' | 'copy' | 'rename' | 'delete';

interface FakeFile {
  bytes: Buffer;
  modifiedMs: number;
}

/** 磁碟內容：「root:相對路徑」→ 檔案 */
export type FakeDisk = Map<string, FakeFile>;

interface Failure {
  op: FakeFilesOp;
  code: FilesErrorCode;
  /** 只在路徑（rename、copy 是 from 或 to）符合時失敗；沒給就是每次 */
  match?: (path: string) => boolean;
  /** 只失敗一次 */
  once: boolean;
}

export interface FakeFilesPlugin extends LifeSyncFilesPlugin {
  disk: FakeDisk;
  /** 每次呼叫的紀錄，例如 'writeText data:lifesync-data.json' */
  calls: string[];
  /** 直接放一個檔案（不經過故障模擬） */
  put(path: string, text: string, options?: { root?: FilesRoot; modifiedMs?: number }): void;
  /** 直接讀一個檔案的文字；沒有就是 undefined */
  get(path: string, root?: FilesRoot): string | undefined;
  has(path: string, root?: FilesRoot): boolean;
  /** 某一層資料夾裡的檔名（'' 是 root 本身），排好序 */
  names(dir?: string, root?: FilesRoot): string[];
  setModified(path: string, modifiedMs: number, root?: FilesRoot): void;
  /** 讓某個操作失敗（once：只失敗一次） */
  fail(op: FakeFilesOp, code: FilesErrorCode, options?: { match?: (path: string) => boolean; once?: boolean }): void;
  clearFailures(): void;
  /** 前 n 個會改動檔案的操作照做，之後每個操作都以 IO_ERROR 失敗（模擬 App 在這裡被殺掉） */
  crashAfter(n: number): void;
  /** 有沒有因為 crashAfter 而開始失敗 */
  readonly crashed: boolean;
  /** 重新打開 App：同一份磁碟、新的外掛（沒有故障、紀錄清空） */
  reopen(): FakeFilesPlugin;
}

const filesError = (code: FilesErrorCode, message: string) => Object.assign(new Error(message), { code });

const checkPath = (path: string): string => {
  if (typeof path !== 'string') throw filesError('INVALID_PATH', `不是字串：${String(path)}`);
  const segments = path.split('/');
  if (segments.length > 3 || !segments.every((s) => SEGMENT_RE.test(s))) throw filesError('INVALID_PATH', `路徑不合規定：${path}`);
  return path;
};

export function createFakeFilesPlugin(
  options: { disk?: FakeDisk; clock?: () => number } = {},
): FakeFilesPlugin {
  const disk: FakeDisk = options.disk ?? new Map();
  // 預設的修改時間：每次寫入往後一秒，順序固定
  let tick = 0;
  const clock = options.clock ?? (() => Date.UTC(2026, 0, 1) + ++tick * 1000);
  const calls: string[] = [];
  let failures: Failure[] = [];
  let crashBudget = Infinity;
  let crashed = false;

  const key = (root: FilesRoot, path: string) => `${root}:${path}`;

  /** 每個操作開始前：記錄、檢查故障 */
  const begin = (op: FakeFilesOp, root: FilesRoot, paths: string[]) => {
    calls.push(`${op} ${root}:${paths.join(' -> ')}`);
    if (crashed) throw filesError('IO_ERROR', 'App 已經被殺掉了（模擬）');
    if (MUTATING.has(op) && crashBudget <= 0) {
      crashed = true;
      throw filesError('IO_ERROR', 'App 已經被殺掉了（模擬）');
    }
    const hit = failures.find((f) => f.op === op && (!f.match || paths.some((p) => f.match!(p))));
    if (hit) {
      if (hit.once) failures = failures.filter((f) => f !== hit);
      throw filesError(hit.code, `模擬失敗：${op} ${paths.join(' -> ')}`);
    }
  };
  const done = (op: FakeFilesOp) => {
    if (MUTATING.has(op)) crashBudget--;
  };

  const readFile = (root: FilesRoot, path: string): FakeFile => {
    const file = disk.get(key(root, checkPath(path)));
    if (!file) throw filesError('NOT_FOUND', `沒有這個檔案：${path}`);
    return file;
  };
  const writeFile = (root: FilesRoot, path: string, bytes: Buffer) => {
    disk.set(key(root, checkPath(path)), { bytes: Buffer.from(bytes), modifiedMs: clock() });
  };

  const names = (dir = '', root: FilesRoot = 'data'): string[] => {
    const prefix = `${root}:${dir === '' ? '' : `${dir}/`}`;
    return [...disk.keys()]
      .filter((k) => k.startsWith(prefix) && !k.slice(prefix.length).includes('/'))
      .map((k) => k.slice(prefix.length))
      .sort();
  };

  const plugin: FakeFilesPlugin = {
    disk,
    calls,
    get crashed() {
      return crashed;
    },

    async list({ root, dir = '' }) {
      begin('list', root, [dir]);
      checkPath(dir);
      const entries: FilesEntry[] = names(dir, root).map((name) => {
        const file = disk.get(key(root, `${dir}/${name}`))!;
        return { name, size: file.bytes.length, modifiedMs: file.modifiedMs };
      });
      return { entries };
    },
    async readText({ root, path }) {
      begin('readText', root, [path]);
      // 和 Kotlin 一樣不去掉 BOM
      return { text: readFile(root, path).bytes.toString('utf8') };
    },
    async readBase64({ root, path }) {
      begin('readBase64', root, [path]);
      return { data: readFile(root, path).bytes.toString('base64') };
    },
    async writeText({ root, path, text }) {
      begin('writeText', root, [path]);
      writeFile(root, path, Buffer.from(text, 'utf8'));
      done('writeText');
    },
    async writeBase64({ root, path, data }) {
      begin('writeBase64', root, [path]);
      writeFile(root, path, Buffer.from(data, 'base64'));
      done('writeBase64');
    },
    async copy({ root, from, to }) {
      begin('copy', root, [from, to]);
      checkPath(to);
      writeFile(root, to, readFile(root, from).bytes);
      done('copy');
    },
    async rename({ root, from, to }) {
      begin('rename', root, [from, to]);
      const file = readFile(root, from);
      if (disk.has(key(root, checkPath(to)))) throw filesError('ALREADY_EXISTS', `目標已經存在：${to}`);
      disk.delete(key(root, from));
      // 改名不改修改時間（和 java.io.File.renameTo 一樣）
      disk.set(key(root, to), file);
      done('rename');
    },
    async delete({ root, path }) {
      begin('delete', root, [path]);
      const existed = disk.delete(key(root, checkPath(path)));
      done('delete');
      return { existed };
    },

    put(path, text, { root = 'data', modifiedMs } = {}) {
      disk.set(key(root, checkPath(path)), { bytes: Buffer.from(text, 'utf8'), modifiedMs: modifiedMs ?? clock() });
    },
    get(path, root = 'data') {
      return disk.get(key(root, path))?.bytes.toString('utf8');
    },
    has(path, root = 'data') {
      return disk.has(key(root, path));
    },
    names,
    setModified(path, modifiedMs, root = 'data') {
      const file = disk.get(key(root, path));
      if (!file) throw new Error(`沒有這個檔案：${path}`);
      file.modifiedMs = modifiedMs;
    },
    fail(op, code, { match, once = false } = {}) {
      failures.push({ op, code, match, once });
    },
    clearFailures() {
      failures = [];
    },
    crashAfter(n) {
      crashBudget = n;
    },
    reopen() {
      return createFakeFilesPlugin({ disk, clock });
    },
  };
  return plugin;
}
