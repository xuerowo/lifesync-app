// 測試用：放在記憶體裡的檔案外掛（src/platform/filesPlugin.ts 的 LifeSyncFiles），照 Kotlin 外掛的規則（第 2 階段計畫 WP2）：
// - root 'data'、'identity' 各自分開；路徑最多 3 層，每層 ^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$，不准 . 和 ..，否則 INVALID_PATH
// - 寫入是完整的（要嘛整個換上去，要嘛完全沒變）；上層資料夾自動建立；list 只列那一層的檔案，資料夾不存在時是空的
// - rename 的目的地已經存在時 ALREADY_EXISTS；readText 保留 BOM
// 另外記下每個呼叫（順序），可以讓下一次某個方法失敗（模擬磁碟滿、讀不到），也可以讓寫入停住等測試放行。
import type { FilesEntry, FilesErrorCode, FilesRoot, LifeSyncFilesPlugin } from '../src/platform/filesPlugin.ts';

type Method = keyof LifeSyncFilesPlugin;

export interface FakeFilesCall {
  method: Method;
  root: FilesRoot;
  /** path、dir，或 copy/rename 的 'from -> to' */
  target: string;
}

export interface FakeFilesPlugin extends LifeSyncFilesPlugin {
  /** root → 路徑 → 內容 */
  readonly roots: Record<FilesRoot, Map<string, Uint8Array>>;
  readonly calls: FakeFilesCall[];
  /** 下一次（或接下來 times 次）呼叫 method 時丟這個錯誤代號，檔案不變 */
  failNext(method: Method, code: FilesErrorCode, times?: number): void;
  /** 之後的 writeText/writeBase64 先停住，等 release() 才真的寫 */
  holdWrites(): { release: () => void; readonly waiting: number };
  /** 同時在寫的最大數量（應該永遠是 1） */
  readonly maxConcurrentWrites: number;
  /** 方便測試：直接放一個檔 */
  put(root: FilesRoot, path: string, content: string | Uint8Array): void;
  /** 方便測試：讀出文字（沒有時 undefined） */
  text(root: FilesRoot, path: string): string | undefined;
}

const SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

const fail = (code: FilesErrorCode, message: string): never => {
  throw Object.assign(new Error(message), { code });
};

/** Kotlin 外掛的路徑規則 */
function checkPath(path: unknown, { allowEmpty = false } = {}): string {
  if (typeof path !== 'string') return fail('INVALID_PATH', 'path must be a string');
  if (path === '' && allowEmpty) return '';
  const segments = path.split('/');
  if (segments.length > 3 || segments.some((s) => s === '.' || s === '..' || !SEGMENT_RE.test(s))) {
    return fail('INVALID_PATH', `Invalid path: ${path}`);
  }
  return path;
}

const checkRoot = (root: unknown): FilesRoot => (root === 'data' || root === 'identity' ? root : fail('INVALID_PATH', `Unknown root: ${String(root)}`));

export function createFakeFilesPlugin(): FakeFilesPlugin {
  const roots: Record<FilesRoot, Map<string, Uint8Array>> = { data: new Map(), identity: new Map() };
  const calls: FakeFilesCall[] = [];
  const failures: { method: Method; code: FilesErrorCode; times: number }[] = [];
  let hold: { promise: Promise<void>; release: () => void; waiting: number } | null = null;
  let writing = 0;
  let maxConcurrentWrites = 0;
  const modified = new Map<string, number>();
  let clock = 1_700_000_000_000;

  const begin = (method: Method, root: unknown, target: string) => {
    const r = checkRoot(root);
    calls.push({ method, root: r, target });
    const i = failures.findIndex((f) => f.method === method);
    if (i >= 0) {
      const f = failures[i];
      if (--f.times <= 0) failures.splice(i, 1);
      fail(f.code, `Injected ${f.code} for ${method}`);
    }
    return r;
  };

  const store = (root: FilesRoot, path: string, bytes: Uint8Array) => {
    roots[root].set(path, bytes.slice());
    modified.set(`${root}:${path}`, ++clock);
  };

  const write = async (method: 'writeText' | 'writeBase64', root: unknown, path: unknown, bytes: () => Uint8Array) => {
    const r = begin(method, root, String(path));
    const p = checkPath(path);
    const content = bytes();
    writing++;
    maxConcurrentWrites = Math.max(maxConcurrentWrites, writing);
    try {
      if (hold) {
        hold.waiting++;
        await hold.promise;
      }
      // 真的外掛寫入要一點時間（經過原生的背景執行緒）：讓出去一下，同時在寫的才看得出來
      await new Promise((resolve) => setTimeout(resolve, 0));
      store(r, p, content);
    } finally {
      writing--;
    }
  };

  const read = (method: Method, root: unknown, path: unknown): Uint8Array => {
    const r = begin(method, root, String(path));
    const p = checkPath(path);
    const bytes = roots[r].get(p);
    if (!bytes) return fail('NOT_FOUND', `No such file: ${p}`);
    return bytes;
  };

  const plugin: FakeFilesPlugin = {
    roots,
    calls,
    get maxConcurrentWrites() {
      return maxConcurrentWrites;
    },
    failNext(method, code, times = 1) {
      failures.push({ method, code, times });
    },
    holdWrites() {
      let release!: () => void;
      const promise = new Promise<void>((resolve) => {
        release = resolve;
      });
      const h = {
        promise,
        waiting: 0,
        release: () => {
          if (hold === h) hold = null;
          release();
        },
      };
      hold = h;
      return {
        release: h.release,
        get waiting() {
          return h.waiting;
        },
      };
    },
    put(root, path, content) {
      store(root, path, typeof content === 'string' ? new TextEncoder().encode(content) : content);
    },
    text(root, path) {
      const bytes = roots[root].get(path);
      return bytes ? new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes) : undefined;
    },

    async list({ root, dir }) {
      const r = begin('list', root, String(dir));
      const d = checkPath(dir, { allowEmpty: true });
      const prefix = d === '' ? '' : d + '/';
      const entries: FilesEntry[] = [];
      for (const [path, bytes] of roots[r]) {
        if (!path.startsWith(prefix)) continue;
        const rest = path.slice(prefix.length);
        if (rest.includes('/')) continue;
        entries.push({ name: rest, size: bytes.length, modifiedMs: modified.get(`${r}:${path}`) ?? 0 });
      }
      return { entries };
    },
    async readText({ root, path }) {
      // ignoreBOM：開頭的 BOM 原樣留在文字裡（同 Kotlin 外掛）
      return { text: new TextDecoder('utf-8', { ignoreBOM: true }).decode(read('readText', root, path)) };
    },
    async readBase64({ root, path }) {
      return { data: Buffer.from(read('readBase64', root, path)).toString('base64') };
    },
    async writeText({ root, path, text }) {
      await write('writeText', root, path, () => new TextEncoder().encode(String(text)));
    },
    async writeBase64({ root, path, data }) {
      await write('writeBase64', root, path, () => new Uint8Array(Buffer.from(String(data), 'base64')));
    },
    async copy({ root, from, to }) {
      const r = begin('copy', root, `${from} -> ${to}`);
      const f = checkPath(from);
      const t = checkPath(to);
      const bytes = roots[r].get(f) ?? fail('NOT_FOUND', `No such file: ${f}`);
      store(r, t, bytes);
    },
    async rename({ root, from, to }) {
      const r = begin('rename', root, `${from} -> ${to}`);
      const f = checkPath(from);
      const t = checkPath(to);
      const bytes = roots[r].get(f) ?? fail('NOT_FOUND', `No such file: ${f}`);
      if (roots[r].has(t)) fail('ALREADY_EXISTS', `Already exists: ${t}`);
      roots[r].delete(f);
      store(r, t, bytes);
    },
    async delete({ root, path }) {
      const r = begin('delete', root, String(path));
      const p = checkPath(path);
      return { existed: roots[r].delete(p) };
    },
  };
  return plugin;
}
