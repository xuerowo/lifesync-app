// 「清掉沒用到的圖片」在主程序這一側的動作：列出本機圖庫和雲端 /gallery/、算出沒用到的圖、發權杖、一張一張刪。
// 規則（有沒有在用、哪些路徑可以刪）在 src/shared/unusedImages.ts；這裡負責讀檔案、連雲端、照規則做。
// 接線（IPC、確認視窗、讀資料檔）在 electron/unusedImagesWiring.ts；main.ts 一律註冊，但新同步打開時全部回 NEW_SYNC_ENABLED。
// 這個檔案刻意不 import electron（放進資源回收筒的 shell.trashItem 由 main.ts 傳進來），能直接在 Node（Vitest）中測試。
//
// 安全規則：
// - 只有電腦版、新同步關著時才動作（enabled 為 true 時什麼都不做、不連網路、不碰圖庫）。完全不碰 /LifeSync/。
// - 雲端連線用 createCleanupDav（單一連線、不跟轉址）；雲端設定從磁碟讀，不接受畫面傳來的網址或密碼。
//   雲端動作送出前就擋：只准列出 /gallery/，查和刪只准 '/gallery/<一層名稱>.e2ee'（isUnusedImageCloudTarget；
//   主備份 lifesync_backup_e2ee.dat、舊版 .prev-、資料夾、有 %XX 的名稱都不行），絕不送資料夾的 DELETE。
// - 「有在用」＝畫面送來的引用 ∪ 磁碟上資料檔的引用，只看最後一段檔名、不分大小寫和 NFC/NFD。backups\ 不算有在用。
// - 本機檔 10 分鐘內有新增或變動的先保留；本機只收一般檔案（不跟符號連結）。
// - 失敗就不刪：資料讀不出來、讀檔狀態不是 ok、卡池和抽卡紀錄一張圖都沒用到但圖庫有 20 張以上，都不產生計畫。
// - 雲端設定三個欄位都空白才算沒設定：只清本機（計畫會寫明）；有填但用不了、或雲端連不上：整個不產生計畫，不會只清本機。
// - 權杖只能用一次、10 分鐘內有效，綁定當時的雲端網址和帳號。execute 先拿共用鎖、問確認視窗，
//   再重新列出重新算，只處理「權杖裡有、新的計畫也還有、大小沒變」的；一張一張先看一眼雲端那份、
//   再把本機那張放進資源回收筒（救得回來的先做）、最後才刪雲端（救不回來的最後做）。
//   本機放不進資源回收筒就這張兩邊都不動、跳過；雲端刪除出錯整批停下（那張的本機已在資源回收筒）。沒有「放不進就永久刪除」的後備做法。
import crypto from 'crypto';
import fs from 'fs/promises';
import type { WebDAVClient } from 'webdav';
import { CleanupDavError, createCleanupDav } from './legacyCleanupMain.ts';
import type { CleanupDav, CleanupDavAllow, DavOptions } from './legacyCleanupMain.ts';
import { createSyncDavClient, guardModeFromEnv } from './guardedWebdav.ts';
import type { DavCredentials, GuardMode } from './guardedWebdav.ts';
import { DEFAULT_TIMEOUT_MS, errorInfoOf } from './syncDavHandlers.ts';
import { resolveInsideDir } from './galleryFiles.ts';
import { GALLERY_BUSY_MESSAGE } from './galleryLock.ts';
import type { GalleryLock } from './galleryLock.ts';
import { isSafeGalleryName } from '../src/shared/galleryNames.ts';
import { LEGACY_GALLERY_DIR } from '../src/shared/syncDav.ts';
import type { SyncDavConnection } from '../src/shared/syncDav.ts';
import {
  UNUSED_IMAGES_CODES,
  UNUSED_IMAGES_MAX_TOKEN_LENGTH,
  UNUSED_IMAGES_RECENT_MS,
  UNUSED_IMAGES_SKIP_REASONS,
  UNUSED_IMAGES_TOKEN_TTL_MS,
  cloudNameToGalleryName,
  estimatedPlainSize,
  hasGalleryImageExtension,
  isNameInUse,
  isPlainSafeString,
  isRecentlyChanged,
  isUnusedImageCloudTarget,
  parseRefs,
  planRefusalCode,
  protectionKeysOf,
  summarizeUnusedItems,
  unusedImageCloudPath,
} from '../src/shared/unusedImages.ts';
import type {
  UnusedImageItem,
  UnusedImagesConfirmSummary,
  UnusedImagesPlan,
  UnusedImagesPlanResult,
  UnusedImagesResult,
} from '../src/shared/unusedImages.ts';

type MaybePromise<T> = T | Promise<T>;
type LoadStatus = 'ok' | 'new' | 'error' | null;

export interface UnusedImagesDeps {
  /** true＝新同步打開：plan、execute 一律回 NEW_SYNC_ENABLED，什麼都不做 */
  enabled: boolean;
  /** 本機圖庫資料夾 */
  galleryDir: string;
  /** 和上傳圖庫、下載圖庫、加入圖片共用的鎖 */
  lock: GalleryLock;
  /** 主程序最近一次讀資料檔的狀態（storage 的 lastLoadStatus） */
  getLoadStatus: () => LoadStatus;
  /** 磁碟上資料檔裡的圖片引用；讀不出來時 null（或丟錯） */
  readDiskRefs: () => MaybePromise<string[] | null>;
  /** 用戶的雲端設定；沒填齊時回 null（只清本機）；其他讀不到的情況丟錯（錯誤有字串的 code 就回那個代號） */
  getCloudConnection: () => MaybePromise<SyncDavConnection | null>;
  /** 把一個本機檔放進資源回收筒（main.ts 傳 shell.trashItem；沙盒可以換成移到指定的資料夾）。丟錯＝放不進去 */
  trashItem: (filePath: string) => Promise<void>;
  now?: () => number;
  /** 「剛加入」的保護時間（毫秒）；預設 10 分鐘。只有沙盒測試會縮短（electron/unusedImagesWiring.ts 的 sandboxRecentMs） */
  recentMs?: number;
  clientFactory?: (url: string, credentials: DavCredentials) => WebDAVClient;
  mode?: GuardMode;
  timeoutMs?: number;
}

export interface UnusedImages {
  plan(refs: unknown): Promise<UnusedImagesPlanResult>;
  /** confirm 是主程序的確認視窗；回 true 才刪，回 false 或出錯＝取消。權杖不管結果如何都只能用一次 */
  execute(token: unknown, refs: unknown, confirm: (summary: UnusedImagesConfirmSummary) => MaybePromise<boolean>): Promise<UnusedImagesResult>;
}

type Failure = { ok: false; code: string; error: string };
const failure = (code: string, error: string): Failure => ({ ok: false, code, error });
const isFailure = (value: unknown): value is Failure => (value as { ok?: unknown } | null)?.ok === false;

/** 雲端這一側能做的事：列出 /gallery/，查、刪只准 '/gallery/<一層名稱>.e2ee' */
export const unusedImagesDavAllow: CleanupDavAllow = (op, path) => {
  switch (op) {
    case 'list':
      return path === LEGACY_GALLERY_DIR;
    case 'stat':
    case 'delete':
      return isUnusedImageCloudTarget(path);
    default:
      return false;
  }
};

interface Candidate {
  name: string;
  /** 本機檔大小；本機沒有時 null */
  localSize: number | null;
  /** 雲端檔大小；雲端沒有時 null（雲端清單沒給大小的檔不收，所以有的話一定是數字） */
  cloudSize: number | null;
}

interface Collected {
  items: Candidate[];
  /** 沒列入的名字和原因（used＝在用，recent＝剛加入） */
  kept: Map<string, 'used' | 'recent'>;
  cloudChecked: boolean;
  /** 雲端上檔名特殊、不處理的 .e2ee 檔數 */
  cloudSkipped: number;
}

interface IssuedToken {
  token: string;
  expiresAt: number;
  /** 雲端網址 + 帳號（沒有雲端設定時 'none'）：換了雲端設定，權杖就不算數 */
  connectionKey: string;
  items: Candidate[];
}

const connectionKeyOf = (connection: SyncDavConnection | null) => (connection ? JSON.stringify([connection.url ?? '', connection.username ?? '']) : 'none');

const sameToken = (a: string, b: string) => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

const codeOf = (error: unknown): string | null => {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && code !== '' ? code : null;
};

const toItem = (c: Candidate): UnusedImageItem => ({
  name: c.name,
  where: c.localSize !== null && c.cloudSize !== null ? 'both' : c.localSize !== null ? 'local' : 'cloud',
  size: c.localSize !== null ? c.localSize : estimatedPlainSize(c.cloudSize),
});

export function createUnusedImages(deps: UnusedImagesDeps): UnusedImages {
  const now = deps.now ?? (() => Date.now());
  const recentMs = deps.recentMs ?? UNUSED_IMAGES_RECENT_MS;
  const mode = deps.mode ?? guardModeFromEnv();
  const davOptions: DavOptions = {
    mode,
    timeoutMs: deps.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    clientFactory: deps.clientFactory ?? ((url, credentials) => createSyncDavClient(url, credentials, mode)),
  };
  let issued: IssuedToken | null = null;

  const errorResult = (error: unknown): Failure => {
    if (error instanceof CleanupDavError) return failure(error.info.code, error.info.message);
    return failure('UNKNOWN', error instanceof Error ? error.message : String(error));
  };

  /** 讀雲端設定、建連線；沒有設定時 dav 是 null */
  async function openCloud(): Promise<{ connection: SyncDavConnection | null; dav: CleanupDav | null } | Failure> {
    let connection: SyncDavConnection | null;
    try {
      connection = await deps.getCloudConnection();
    } catch (error) {
      return failure(codeOf(error) ?? UNUSED_IMAGES_CODES.cloudConfigInvalid, error instanceof Error ? error.message : String(error));
    }
    if (!connection) return { connection: null, dav: null };
    try {
      return { connection, dav: createCleanupDav(connection, '', davOptions, unusedImagesDavAllow) };
    } catch (error) {
      return errorResult(error);
    }
  }

  async function readDisk(): Promise<string[] | null> {
    try {
      return await deps.readDiskRefs();
    } catch {
      return null;
    }
  }

  /** 本機圖庫裡的一般圖片檔（不跟符號連結）：名字 → 大小和是不是剛加入 */
  async function listLocal(): Promise<Map<string, { size: number; recent: boolean }> | Failure> {
    const files = new Map<string, { size: number; recent: boolean }>();
    let dirents;
    try {
      dirents = await fs.readdir(deps.galleryDir, { withFileTypes: true });
    } catch (error) {
      if (codeOf(error) === 'ENOENT') return files;
      return failure(UNUSED_IMAGES_CODES.galleryUnreadable, error instanceof Error ? error.message : String(error));
    }
    const current = now();
    for (const dirent of dirents) {
      // isFile 對符號連結是 false：連結不收
      if (!dirent.isFile() || !isSafeGalleryName(dirent.name) || !hasGalleryImageExtension(dirent.name)) continue;
      const full = resolveInsideDir(deps.galleryDir, dirent.name);
      if (!full) continue;
      try {
        const st = await fs.lstat(full);
        if (!st.isFile()) continue;
        files.set(dirent.name, { size: st.size, recent: isRecentlyChanged(st, current, recentMs) });
      } catch {
        // 讀不到的檔案不列
      }
    }
    return files;
  }

  /** 雲端 /gallery/ 裡能刪的圖片檔（名字 → 大小）；資料夾、不能刪的寫法、清單沒給大小的都不收 */
  async function listCloud(dav: CleanupDav): Promise<{ files: Map<string, number>; skipped: number }> {
    const files = new Map<string, number>();
    let skipped = 0;
    const entries = (await dav.list(LEGACY_GALLERY_DIR)) ?? [];
    for (const entry of entries) {
      if (entry.isDir) continue;
      const name = cloudNameToGalleryName(entry.name);
      if (name !== null && typeof entry.size === 'number') files.set(name, entry.size);
      // .e2ee 檔但名稱特殊（有 %XX 等）或清單沒給大小：不處理，只數一下讓畫面告訴用戶
      else if (entry.name.endsWith('.e2ee')) skipped += 1;
    }
    return { files, skipped };
  }

  /** 列出兩邊、算出沒用到的圖。refs 是畫面送來的；磁碟上資料檔的引用另外讀，兩者取聯集 */
  async function collect(refs: string[], dav: CleanupDav | null): Promise<Collected | Failure> {
    const loadStatus = deps.getLoadStatus();
    const diskRefs = await readDisk();
    const allRefs = [...refs, ...(diskRefs ?? [])];
    const referenceCount = allRefs.filter((r) => r.replace(/[\\/]+/g, '') !== '').length;
    const early = planRefusalCode({ loadStatus, diskReadable: diskRefs !== null, referenceCount, galleryCount: 0 });
    if (early) return failure(early, `Refused to plan (${early})`);

    const local = await listLocal();
    if (isFailure(local)) return local;
    let cloud = new Map<string, number>();
    let cloudSkipped = 0;
    if (dav) {
      try {
        ({ files: cloud, skipped: cloudSkipped } = await listCloud(dav));
      } catch (error) {
        return errorResult(error);
      }
    }
    const names = [...new Set([...local.keys(), ...cloud.keys()])].sort();
    const refusal = planRefusalCode({ loadStatus, diskReadable: diskRefs !== null, referenceCount, galleryCount: names.length });
    if (refusal) return failure(refusal, `Refused to plan (${refusal}): ${referenceCount} references, ${names.length} images`);

    const keys = protectionKeysOf(allRefs);
    const items: Candidate[] = [];
    const kept = new Map<string, 'used' | 'recent'>();
    for (const name of names) {
      if (isNameInUse(name, keys)) {
        kept.set(name, 'used');
        continue;
      }
      const l = local.get(name);
      if (l?.recent) {
        kept.set(name, 'recent');
        continue;
      }
      items.push({ name, localSize: l ? l.size : null, cloudSize: cloud.has(name) ? (cloud.get(name) as number) : null });
    }
    return { items, kept, cloudChecked: dav !== null, cloudSkipped };
  }

  /** 刪之前再看一次本機那張：還在、是一般檔案、大小一樣、不是剛變動過。可以刪回 null，不可以回原因 */
  async function localRecheck(localPath: string, plannedSize: number): Promise<string | null> {
    let st;
    try {
      st = await fs.lstat(localPath);
    } catch {
      return UNUSED_IMAGES_SKIP_REASONS.alreadyGone;
    }
    if (!st.isFile()) return UNUSED_IMAGES_SKIP_REASONS.notAFile;
    if (st.size !== plannedSize) return UNUSED_IMAGES_SKIP_REASONS.changedSincePlan;
    if (isRecentlyChanged(st, now(), recentMs)) return UNUSED_IMAGES_SKIP_REASONS.recentlyChanged;
    return null;
  }

  async function plan(refsInput: unknown): Promise<UnusedImagesPlanResult> {
    if (deps.enabled) return failure(UNUSED_IMAGES_CODES.newSyncEnabled, 'Automatic sync is on; this feature is only for the old gallery backup');
    const refs = parseRefs(refsInput);
    if (!refs) return failure(UNUSED_IMAGES_CODES.invalidArgument, 'refs must be an array of strings');
    const release = deps.lock.tryAcquire();
    if (!release) return failure(UNUSED_IMAGES_CODES.busy, GALLERY_BUSY_MESSAGE);
    try {
      issued = null;
      const cloud = await openCloud();
      if (isFailure(cloud)) return cloud;
      const collected = await collect(refs, cloud.dav);
      if (isFailure(collected)) return collected;
      const items = collected.items.map(toItem);
      const summary = summarizeUnusedItems(items, collected.cloudChecked);
      let token: string | null = null;
      if (items.length > 0) {
        token = crypto.randomBytes(32).toString('hex');
        issued = { token, expiresAt: now() + UNUSED_IMAGES_TOKEN_TTL_MS, connectionKey: connectionKeyOf(cloud.connection), items: collected.items };
      }
      const result: UnusedImagesPlan = {
        token,
        cloud: collected.cloudChecked ? 'checked' : 'notConfigured',
        items,
        totalBytes: summary.totalBytes,
        bothCount: summary.bothCount,
        localOnlyCount: summary.localOnlyCount,
        cloudOnlyCount: summary.cloudOnlyCount,
        recentKeptCount: [...collected.kept.values()].filter((v) => v === 'recent').length,
        cloudSkippedCount: collected.cloudSkipped,
      };
      return { ok: true, plan: result };
    } finally {
      release();
    }
  }

  async function execute(
    tokenInput: unknown,
    refsInput: unknown,
    confirm: (summary: UnusedImagesConfirmSummary) => MaybePromise<boolean>,
  ): Promise<UnusedImagesResult> {
    if (deps.enabled) return failure(UNUSED_IMAGES_CODES.newSyncEnabled, 'Automatic sync is on; this feature is only for the old gallery backup');
    const refs = parseRefs(refsInput);
    if (!refs || !isPlainSafeString(tokenInput, UNUSED_IMAGES_MAX_TOKEN_LENGTH)) {
      return failure(UNUSED_IMAGES_CODES.invalidArgument, 'token must be a string and refs an array of strings');
    }
    const release = deps.lock.tryAcquire();
    if (!release) return failure(UNUSED_IMAGES_CODES.busy, GALLERY_BUSY_MESSAGE);
    try {
      // 1. 權杖：對、沒過期；用了就作廢（不管後面成功、取消或失敗）
      const current = issued;
      if (current === null || !sameToken(tokenInput, current.token)) {
        return failure(UNUSED_IMAGES_CODES.tokenInvalid, 'The plan was already used or does not exist');
      }
      issued = null;
      if (now() > current.expiresAt) return failure(UNUSED_IMAGES_CODES.tokenExpired, 'The plan has expired');
      const cloud = await openCloud();
      if (isFailure(cloud)) return cloud;
      if (connectionKeyOf(cloud.connection) !== current.connectionKey) {
        return failure(UNUSED_IMAGES_CODES.tokenInvalid, 'The cloud settings changed since the plan was made');
      }
      const dav = cloud.dav;

      // 2. 主程序的確認視窗：不是明確的 true 就當取消
      let confirmed = false;
      try {
        confirmed = (await confirm(summarizeUnusedItems(current.items.map(toItem), dav !== null))) === true;
      } catch {
        confirmed = false;
      }
      if (!confirmed) return { ok: true, status: 'cancelled', deleted: [], deletedLocal: 0, deletedCloud: 0, skipped: [], failed: [] };

      // 3. 重新列出、重新算一次計畫
      const fresh = await collect(refs, dav);
      if (isFailure(fresh)) return fresh;

      // 4. 只處理權杖裡有、新的計畫也還有、大小沒變的
      const deleted: string[] = [];
      const skipped: { name: string; reason: string; detail?: string }[] = [];
      const failed: { name: string; code: string; error: string }[] = [];
      let deletedLocal = 0;
      let deletedCloud = 0;
      const freshByName = new Map(fresh.items.map((i) => [i.name, i]));
      const todo: Candidate[] = [];
      for (const planned of current.items) {
        const again = freshByName.get(planned.name);
        if (!again) {
          const why = fresh.kept.get(planned.name);
          skipped.push({
            name: planned.name,
            reason: why === 'used' ? UNUSED_IMAGES_SKIP_REASONS.nowInUse : why === 'recent' ? UNUSED_IMAGES_SKIP_REASONS.recentlyChanged : UNUSED_IMAGES_SKIP_REASONS.alreadyGone,
          });
        } else if (again.localSize !== planned.localSize || again.cloudSize !== planned.cloudSize) {
          skipped.push({ name: planned.name, reason: UNUSED_IMAGES_SKIP_REASONS.changedSincePlan });
        } else {
          todo.push(planned);
        }
      }

      for (const item of todo) {
        const localPath = item.localSize !== null ? resolveInsideDir(deps.galleryDir, item.name) : null;
        if (item.localSize !== null && !localPath) {
          skipped.push({ name: item.name, reason: UNUSED_IMAGES_SKIP_REASONS.changedSincePlan });
          continue;
        }
        // 先確認本機那張還是原樣
        if (localPath) {
          const reason = await localRecheck(localPath, item.localSize as number);
          if (reason) {
            skipped.push({ name: item.name, reason });
            continue;
          }
        }
        // 先看一眼雲端那份（只查不刪）：還在、是檔案、大小一樣。查不到或連不上就整批停下，這張的本機檔還沒動
        const cloudPath = item.cloudSize !== null && dav ? unusedImageCloudPath(item.name) : null;
        if (cloudPath && dav) {
          try {
            const entry = await dav.stat(cloudPath);
            const reason =
              entry === null ? UNUSED_IMAGES_SKIP_REASONS.changedSincePlan
              : entry.isDir ? UNUSED_IMAGES_SKIP_REASONS.notAFile
              : entry.size !== item.cloudSize ? UNUSED_IMAGES_SKIP_REASONS.changedSincePlan
              : null;
            if (reason) {
              skipped.push({ name: item.name, reason });
              continue;
            }
          } catch (error) {
            const info = error instanceof CleanupDavError ? error.info : errorInfoOf(error);
            failed.push({ name: item.name, code: info.code, error: info.message });
            break;
          }
        }
        // 先把本機那張放進資源回收筒（救得回來的動作先做）；放不進去就這張兩邊都不動、跳過（絕不改成永久刪除）
        let trashed = false;
        if (localPath) {
          try {
            await deps.trashItem(localPath);
            deletedLocal += 1;
            trashed = true;
          } catch (error) {
            skipped.push({
              name: item.name,
              reason: UNUSED_IMAGES_SKIP_REASONS.trashFailed,
              detail: error instanceof Error ? error.message : String(error),
            });
            continue;
          }
        }
        // 最後才刪雲端（救不回來的動作最後做）。出錯整批停下；這張的本機檔已經在資源回收筒裡
        if (cloudPath && dav) {
          try {
            await dav.delete(cloudPath);
            deletedCloud += 1;
          } catch (error) {
            if (!(error instanceof CleanupDavError && error.info.code === 'NOT_FOUND')) {
              const info = error instanceof CleanupDavError ? error.info : errorInfoOf(error);
              failed.push({ name: item.name, code: info.code, error: info.message, ...(trashed ? { localTrashed: true } : {}) });
              break;
            }
            // 刪的當下雲端已經沒有了：目的達成
          }
        }
        deleted.push(item.name);
      }

      const status = failed.length === 0 && skipped.length === 0 ? 'done' : 'partial';
      return { ok: true, status, deleted, deletedLocal, deletedCloud, skipped, failed };
    } finally {
      release();
    }
  }

  return { plan, execute };
}
