// 手機版的本機存檔點資料夾：electron/newSyncMain.ts 的 createSavepointFileStore 的非同步版本
// （第 2 階段計畫 D3、WP6a；規則見第 1 階段計畫修訂 A37、A53）。
//
// 檔案外掛（filesPlugin.ts）的 root 'data'（filesDir）裡的 sync-savepoints/<存檔點檔名>；
// 還沒上傳的另外放一個空的 <檔名>.pending 記號檔。覆蓋時雲端那份刪不掉（沒網路）的，本機那份刪掉、
// 改放一個空的 <檔名>.delete 記號檔（等下次同步刪雲端那份）。記號一律「先放」：寫到一半、刪到一半當掉時，
// 下次只會多傳一次、多刪一次，不會漏掉。
// 檔名一律先用 cloudLayout.ts 的 parseSavepointFileName 檢查，所以碰不到這個資料夾以外的檔案。
// 存檔點的內容是位元組，經過外掛時轉成 base64；寫入的完整性（暫存檔 → fsync → 改名）由外掛負責。
// 每個動作排進同一個佇列，一次只做一件（同電腦版同步呼叫的順序）。
import { base64ToBytes, bytesToBase64 } from './base64.ts';
import type { FilesRoot, LifeSyncFilesPlugin } from './filesPlugin.ts';
import type { SavepointLocalRequest, SavepointLocalResponse } from '../shared/newSyncIpc.ts';
import { parseSavepointFileName } from '../sync/cloudLayout.ts';
import type { LocalSavepointEntry, SavepointLocalStore } from '../sync/savepoints.ts';

/** root 'data' 裡放本機存檔點的子資料夾（同電腦版的 SAVEPOINT_DIR_NAME） */
export const SAVEPOINT_DIR_NAME = 'sync-savepoints';
const SAVEPOINT_ROOT: FilesRoot = 'data';
const PENDING_SUFFIX = '.pending';
const DELETING_SUFFIX = '.delete';

/** 只用到外掛的這幾個方法（測試給假的） */
export type PhoneSavepointFiles = Pick<LifeSyncFilesPlugin, 'list' | 'readBase64' | 'writeBase64' | 'writeText' | 'delete'>;

export interface PhoneSavepointStore extends SavepointLocalStore {
  /** root 'data' 裡的資料夾 */
  readonly dir: string;
  list(): Promise<LocalSavepointEntry[]>;
  read(name: unknown): Promise<Uint8Array | null>;
  write(name: unknown, bytes: Uint8Array, pending: boolean): Promise<void>;
  setPending(name: unknown, pending: boolean): Promise<void>;
  delete(name: unknown): Promise<void>;
  markDeleting(name: unknown): Promise<void>;
}

const errorCode = (error: unknown): string | undefined => {
  const code = (error as { code?: unknown } | null | undefined)?.code;
  return typeof code === 'string' ? code : undefined;
};

/** 一次只做一件；前一件失敗不影響下一件 */
function createSerialQueue() {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(fn: () => Promise<T>): Promise<T> => {
    const run = tail.then(fn, fn);
    tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };
}

export function createPhoneSavepointStore({ files, dir = SAVEPOINT_DIR_NAME }: { files: PhoneSavepointFiles; dir?: string }): PhoneSavepointStore {
  const enqueue = createSerialQueue();
  const check = (name: unknown): string => {
    if (typeof name !== 'string' || !parseSavepointFileName(name)) {
      throw Object.assign(new Error(`Not a save point file name: ${String(name)}`), { code: 'BAD_NAME' });
    }
    return name;
  };
  const at = (name: string) => `${dir}/${name}`;
  const remove = async (path: string) => {
    await files.delete({ root: SAVEPOINT_ROOT, path });
  };
  const putMarker = async (path: string) => {
    await files.writeText({ root: SAVEPOINT_ROOT, path, text: '' });
  };
  const names = async (): Promise<string[]> => (await files.list({ root: SAVEPOINT_ROOT, dir })).entries.map((e) => e.name);

  /** 名稱檢查在排進佇列之前做：檔名不對時外掛一次都不會被呼叫 */
  const op = <T>(name: unknown, fn: (n: string) => Promise<T>): Promise<T> => {
    let n: string;
    try {
      n = check(name);
    } catch (e) {
      return Promise.reject(e);
    }
    return enqueue(() => fn(n));
  };

  return {
    dir,
    list: () =>
      enqueue(async () => {
        const all = await names();
        const set = new Set(all);
        const deleting = all
          .filter((n) => n.endsWith(DELETING_SUFFIX))
          .map((n) => n.slice(0, -DELETING_SUFFIX.length))
          .filter((n) => parseSavepointFileName(n));
        const deletingSet = new Set(deleting);
        return [
          ...all.filter((n) => parseSavepointFileName(n) && !deletingSet.has(n)).map((name) => ({ name, pending: set.has(name + PENDING_SUFFIX) })),
          ...deleting.map((name) => ({ name, pending: false, deleting: true })),
        ];
      }),
    read: (name) =>
      op(name, async (n) => {
        let data: string;
        try {
          data = (await files.readBase64({ root: SAVEPOINT_ROOT, path: at(n) })).data;
        } catch (e) {
          if (errorCode(e) === 'NOT_FOUND') return null;
          throw e;
        }
        return base64ToBytes(data);
      }),
    write: (name, bytes, pending) =>
      op(name, async (n) => {
        if (!(bytes instanceof Uint8Array)) throw Object.assign(new TypeError('bytes must be a Uint8Array'), { code: 'BAD_REQUEST' });
        // 記號先放：寫到一半當掉時，下次只會多傳一次，不會漏傳
        if (pending) await putMarker(at(n) + PENDING_SUFFIX);
        await files.writeBase64({ root: SAVEPOINT_ROOT, path: at(n), data: bytesToBase64(bytes) });
        if (!pending) await remove(at(n) + PENDING_SUFFIX);
      }),
    setPending: (name, pending) =>
      op(name, async (n) => {
        if (pending) {
          // 只替還在的存檔點放記號（同電腦版）
          if (!(await names()).includes(n)) return;
          await putMarker(at(n) + PENDING_SUFFIX);
        } else {
          await remove(at(n) + PENDING_SUFFIX);
        }
      }),
    delete: (name) =>
      op(name, async (n) => {
        await remove(at(n));
        await remove(at(n) + PENDING_SUFFIX);
        await remove(at(n) + DELETING_SUFFIX);
      }),
    markDeleting: (name) =>
      op(name, async (n) => {
        // 記號先放：刪到一半當掉時，下次仍會去刪雲端那份
        await putMarker(at(n) + DELETING_SUFFIX);
        await remove(at(n));
        await remove(at(n) + PENDING_SUFFIX);
      }),
  };
}

/**
 * 手機版的 electronAPI.syncSavepointLocal（同 electron/newSyncMain.ts 的 handleSavepointRequest）：
 * 不丟錯，失敗時回 { ok: false, code, error }；code 是 BAD_NAME、BAD_REQUEST，或外掛的錯誤代號（NO_SPACE、IO_ERROR……）
 */
export async function handlePhoneSavepointRequest(store: PhoneSavepointStore, request: unknown): Promise<SavepointLocalResponse> {
  const r = (request !== null && typeof request === 'object' ? request : {}) as Partial<SavepointLocalRequest> & Record<string, unknown>;
  try {
    switch (r.op) {
      case 'list':
        return { ok: true, entries: await store.list() };
      case 'read':
        return { ok: true, bytes: await store.read(r.name) };
      case 'write': {
        if (!(r.bytes instanceof Uint8Array)) return { ok: false, code: 'BAD_REQUEST', error: 'bytes must be a Uint8Array' };
        await store.write(r.name, r.bytes, r.pending === true);
        return { ok: true };
      }
      case 'setPending':
        await store.setPending(r.name, r.pending === true);
        return { ok: true };
      case 'delete':
        await store.delete(r.name);
        return { ok: true };
      case 'markDeleting':
        await store.markDeleting(r.name);
        return { ok: true };
      default:
        return { ok: false, code: 'BAD_REQUEST', error: `Unknown op: ${String(r.op)}` };
    }
  } catch (e) {
    const message = e instanceof Error ? e.message : String((e as { message?: unknown })?.message ?? e);
    return { ok: false, code: errorCode(e) ?? 'FILE_ERROR', error: message };
  }
}
