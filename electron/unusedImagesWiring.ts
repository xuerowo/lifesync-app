// 「清掉沒用到的圖片」接到 main.ts 的部分：IPC、從資料檔讀圖片引用和雲端設定、最後確認的 Windows 視窗、沙盒用的替身。
// 清理本身（列出、算計畫、發權杖、一張一張刪）在 electron/unusedImagesMain.ts。
//
// - main.ts 一律註冊這兩個頻道；新同步打開時（enabled）一律回 NEW_SYNC_ENABLED，什麼都不做（不連網路、不碰圖庫、不跳視窗）。
// - 圖片引用、雲端設定每次都從磁碟上的資料檔讀（只讀）；應用程式密碼用和 storage 一樣的方式解開。
//   雲端設定沒填齊（或密碼解不開）時回 null＝只清這台電腦；不接受畫面傳來的網址或密碼。
// - 最後確認：主程序的 Windows 訊息框，「取消」是預設按鈕（按 Enter、Esc 都是取消），一定要按「刪除」才刪。
//   只有沙盒（LIFESYNC_DATA_DIR）裡另外設了 LIFESYNC_SANDBOX_UNUSED_IMAGES_DIALOG=confirm|cancel 時，才不跳視窗、直接照那個值回答
//   （CDP 按不到 Windows 的訊息框；自動測試用）。安裝版一律跳視窗。
// - 放進資源回收筒是 main.ts 傳進來的 shell.trashItem。沙盒裡另外設了 LIFESYNC_SANDBOX_TRASH_DIR（必須在沙盒資料夾裡面）時，
//   改成把檔案移進那個資料夾（自動測試用，才不會真的動到用戶的資源回收筒）。
// 這個檔案刻意不 import electron（視窗由 main.ts 傳進來），能直接在 Node（Vitest）中測試。
import fs from 'fs';
import fsp from 'fs/promises';
import path from 'path';
import type { IpcMain, MessageBoxOptions } from 'electron';
import { CleanupConfigError, readUserCloudConnection } from './legacyCleanupWiring.ts';
import type { SyncDavConnection } from '../src/shared/syncDav.ts';
import { UNUSED_IMAGES_CODES, UNUSED_IMAGES_IPC, UNUSED_IMAGES_RECENT_MS, imageReferencesOf } from '../src/shared/unusedImages.ts';
import type { UnusedImagesPlanResult, UnusedImagesResult } from '../src/shared/unusedImages.ts';
import { unusedImagesDialogText } from '../src/domain/unusedImagesText.ts';
import type { UnusedImages } from './unusedImagesMain.ts';

type Obj = Record<string, unknown>;
const isPlainObject = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

/** 磁碟上資料檔裡每一個圖片引用（只讀）；沒有檔案、讀不出來、不是物件時 null */
export function readDiskImageRefs(dataFile: string): string[] | null {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(dataFile, 'utf-8').replace(/^\u{FEFF}/u, ''));
    return isPlainObject(parsed) ? imageReferencesOf(parsed) : null;
  } catch {
    return null;
  }
}

const isBlank = (v: unknown): boolean => v === undefined || v === null || (typeof v === 'string' && v.trim() === '');

/**
 * 用戶的雲端設定。只有網址、帳號、應用程式密碼三個都真的是空白（或根本沒有 cloudConfig）才算「沒設定」，回 null＝這次只清這台電腦。
 * 只填一部分、密碼這台電腦解不開、資料檔暫時讀不到或壞掉：都丟 CleanupConfigError（CLOUD_CONFIG_INVALID），
 * 不產生計畫——這些情況雲端其實有設定，只清本機會讓雲端留著本機已刪的圖，狀態會亂。
 * （readUserCloudConnection 本身不改，「清掉舊版雲端檔案」也在用它。）
 */
export function userCloudConnectionOrNull(dataFile: string, decrypt: (stored: string) => string): SyncDavConnection | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(dataFile, 'utf-8').replace(/^\u{FEFF}/u, ''));
  } catch {
    throw new CleanupConfigError(UNUSED_IMAGES_CODES.cloudConfigInvalid, 'The data file could not be read, so the cloud settings are unknown');
  }
  if (!isPlainObject(parsed)) throw new CleanupConfigError(UNUSED_IMAGES_CODES.cloudConfigInvalid, 'The data file is not in the expected format');
  const cloud = isPlainObject(parsed.cloudConfig) ? parsed.cloudConfig : null;
  if (!cloud || (isBlank(cloud.url) && isBlank(cloud.username) && isBlank(cloud.password))) return null;
  try {
    return readUserCloudConnection(dataFile, decrypt);
  } catch (error) {
    throw new CleanupConfigError(UNUSED_IMAGES_CODES.cloudConfigInvalid, error instanceof Error ? error.message : String(error));
  }
}

/** 最後確認視窗的設定：type warning，「取消」是預設（defaultId、cancelId 都是 0），「刪除」是 1 */
export function buildUnusedImagesDialogOptions(summary: Parameters<typeof unusedImagesDialogText>[0]): MessageBoxOptions {
  const text = unusedImagesDialogText(summary);
  return {
    type: 'warning',
    title: text.title,
    message: text.message,
    detail: text.detail,
    buttons: text.buttons,
    defaultId: 0,
    cancelId: 0,
    noLink: true,
  };
}

/** 按了第幾個按鈕 → 要不要刪（只有「刪除」＝1 才是 true） */
export const unusedImagesDialogConfirmed = (response: unknown): boolean => response === 1;

export const SANDBOX_UNUSED_IMAGES_DIALOG_ENV = 'LIFESYNC_SANDBOX_UNUSED_IMAGES_DIALOG';
export const SANDBOX_TRASH_DIR_ENV = 'LIFESYNC_SANDBOX_TRASH_DIR';
export const SANDBOX_RECENT_MS_ENV = 'LIFESYNC_SANDBOX_UNUSED_IMAGES_RECENT_MS';

/**
 * 沙盒裡縮短「剛加入」的保護時間（自動測試用：檔案的變動時間改不了，總不能每次測試都等 10 分鐘）：
 * 只有沙盒、值是 0 到 10 分鐘之間的整數（毫秒）時才有；只能縮短、不能加長；其他情況 undefined＝照常 10 分鐘（安裝版一律如此）
 */
export function sandboxRecentMs(env: NodeJS.ProcessEnv, sandbox: boolean): number | undefined {
  if (!sandbox) return undefined;
  const value = env[SANDBOX_RECENT_MS_ENV];
  if (typeof value !== 'string' || !/^\d{1,9}$/.test(value)) return undefined;
  const ms = Number(value);
  return ms <= UNUSED_IMAGES_RECENT_MS ? ms : undefined;
}

/** 沙盒自動回答（見檔案開頭）：只有 sandbox 為 true 而且環境變數是 confirm 或 cancel 時才有；其他情況 null＝照常跳視窗 */
export function sandboxUnusedImagesDialogAnswer(env: NodeJS.ProcessEnv, sandbox: boolean): boolean | null {
  if (!sandbox) return null;
  const value = env[SANDBOX_UNUSED_IMAGES_DIALOG_ENV];
  if (value === 'confirm') return true;
  if (value === 'cancel') return false;
  return null;
}

/** 沙盒的「資源回收筒」資料夾：只有在沙盒、環境變數有設、而且在沙盒資料夾裡面（不是它自己）時才有；否則 null＝用真的資源回收筒 */
export function sandboxTrashDir(env: NodeJS.ProcessEnv, sandboxDir: string | null): string | null {
  if (!sandboxDir) return null;
  const value = env[SANDBOX_TRASH_DIR_ENV];
  if (typeof value !== 'string' || value === '' || value.includes('\0')) return null;
  const root = path.resolve(sandboxDir);
  const dir = path.resolve(value);
  const rel = path.relative(root, dir);
  if (rel === '' || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return null;
  return dir;
}

/** 把檔案移進沙盒的「資源回收筒」資料夾（同名時加編號）；移不進去就丟錯（不會刪檔） */
export function moveToSandboxTrash(dir: string): (filePath: string) => Promise<void> {
  return async (filePath) => {
    await fsp.mkdir(dir, { recursive: true });
    const base = path.basename(filePath);
    let target = path.join(dir, base);
    for (let n = 1; fs.existsSync(target); n++) target = path.join(dir, `${n}-${base}`);
    await fsp.rename(filePath, target);
  };
}

export interface UnusedImagesHandlerOptions {
  unused: UnusedImages;
  /** true＝新同步打開：一律回 NEW_SYNC_ENABLED，不呼叫 unused */
  enabled: boolean;
  /** 顯示最後確認的視窗，回傳按了第幾個按鈕（main.ts：dialog.showMessageBox） */
  showDialog: (options: MessageBoxOptions) => Promise<{ response: number }>;
  /** 沙盒自動回答（sandboxUnusedImagesDialogAnswer 的結果）；null＝照常跳視窗 */
  autoAnswer?: boolean | null;
  log?: (message: string) => void;
}

const newSyncEnabledFailure = () => ({
  ok: false as const,
  code: UNUSED_IMAGES_CODES.newSyncEnabled,
  error: 'Automatic sync is on; this feature is only for the old gallery backup',
});

/** 註冊 unused-images-plan、unused-images-execute */
export function setupUnusedImagesHandlers(
  ipcMain: Pick<IpcMain, 'handle'>,
  { unused, enabled, showDialog, autoAnswer = null, log = (m) => console.warn(m) }: UnusedImagesHandlerOptions,
): void {
  ipcMain.handle(UNUSED_IMAGES_IPC.plan, (_event, request: unknown): Promise<UnusedImagesPlanResult> | UnusedImagesPlanResult => {
    if (enabled) return newSyncEnabledFailure();
    return unused.plan(isPlainObject(request) ? request.refs : undefined);
  });
  ipcMain.handle(UNUSED_IMAGES_IPC.execute, (_event, request: unknown): Promise<UnusedImagesResult> | UnusedImagesResult => {
    if (enabled) return newSyncEnabledFailure();
    const token = isPlainObject(request) ? request.token : undefined;
    const refs = isPlainObject(request) ? request.refs : undefined;
    return unused.execute(token, refs, async (summary) => {
      const options = buildUnusedImagesDialogOptions(summary);
      if (autoAnswer !== null) {
        log(`[unused-images] 沙盒自動回答最後確認（${autoAnswer ? '刪除' : '取消'}）：${options.message}\n${options.detail}`);
        return autoAnswer;
      }
      const { response } = await showDialog(options);
      return unusedImagesDialogConfirmed(response);
    });
  });
}
