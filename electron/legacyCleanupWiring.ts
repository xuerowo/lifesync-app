// 「清掉舊版雲端檔案」（第 6 階段 S8）接到 main.ts 的部分（WP8）：IPC、從資料檔讀雲端設定和 _sync、最後確認的 Windows 視窗。
// 清理本身（列出、算計畫、發權杖、一個一個刪）在 electron/legacyCleanupMain.ts。
//
// - 只有新同步用「用戶自己的雲端設定」開著時（configSource 'user'）main.ts 才呼叫 setupLegacyCleanupHandlers；
//   關著、或沙盒 --new-sync（測試用雲端設定）時不註冊（同 sync-test-config-get、sync-savepoint-local 的做法，
//   tests/mainOffInert.test.ts、tests/mainOnWiring.test.ts 檢查）。畫面只在那種情況才顯示這張卡片。
// - 雲端設定、_sync 每次都從磁碟上的資料檔讀（只讀，不碰 storage 的狀態）；應用程式密碼用和 storage 一樣的方式解開。
// - 最後確認：主程序的 Windows 訊息框，「取消」是預設按鈕（按 Enter、Esc 都是取消），一定要按「刪除」才刪。
//   只有沙盒（LIFESYNC_DATA_DIR）裡另外設了 LIFESYNC_SANDBOX_CLEANUP_DIALOG=confirm|cancel 時，才不跳視窗、直接照那個值回答
//   （CDP 按不到 Windows 的訊息框；自動測試用）。安裝版一律跳視窗。
// 這個檔案刻意不 import electron（視窗由 main.ts 傳進來），能直接在 Node（Vitest）中測試。
import fs from 'fs';
import type { IpcMain, MessageBoxOptions } from 'electron';
import { LEGACY_CLEANUP_IPC } from '../src/shared/legacyCleanup.ts';
import type { CleanupConfirmSummary, CleanupPlanResult, CleanupResult } from '../src/shared/legacyCleanup.ts';
import type { SyncDavConnection } from '../src/shared/syncDav.ts';
import { cleanupDialogText } from '../src/domain/legacyCleanupText.ts';
import type { LegacyCleanup } from './legacyCleanupMain.ts';

type Obj = Record<string, unknown>;
const isPlainObject = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

/** 讀不到可用的雲端設定時丟的錯（legacyCleanupMain 會轉成 { ok: false, code } 回給畫面） */
export class CleanupConfigError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'CleanupConfigError';
    this.code = code;
  }
}

function readDataFile(dataFile: string): Obj | null {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(dataFile, 'utf-8').replace(/^\uFEFF/, ''));
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * 從資料檔讀用戶的雲端設定（網址、使用者名稱、應用程式密碼；主密碼用不到、不讀）。只讀。
 * 應用程式密碼在檔案裡是加密的，用 decrypt 解開（同 storage）；沒填、解不開時丟 CleanupConfigError。
 */
export function readUserCloudConnection(dataFile: string, decrypt: (stored: string) => string): SyncDavConnection {
  const data = readDataFile(dataFile);
  const cloud = data && isPlainObject(data.cloudConfig) ? data.cloudConfig : null;
  const url = typeof cloud?.url === 'string' ? cloud.url.trim() : '';
  const username = typeof cloud?.username === 'string' ? cloud.username.trim() : '';
  const stored = typeof cloud?.password === 'string' ? cloud.password : '';
  if (!url || !username || !stored) throw new CleanupConfigError('CLOUD_CONFIG_MISSING', 'The cloud settings are incomplete (url, username or app password missing)');
  let password: string;
  try {
    password = decrypt(stored);
  } catch {
    throw new CleanupConfigError('CLOUD_CONFIG_MISSING', 'The saved app password cannot be decrypted on this computer');
  }
  if (!password) throw new CleanupConfigError('CLOUD_CONFIG_MISSING', 'The app password is empty');
  return { url, username, password };
}

/** 資料檔的 _sync（只讀）；沒有、讀不到時 null */
export function readDataFileSyncMeta(dataFile: string): { dataSetId?: unknown } | null {
  const data = readDataFile(dataFile);
  return data && isPlainObject(data._sync) ? data._sync : null;
}

/** 最後確認視窗的設定：type warning，「取消」是預設（defaultId、cancelId 都是 0），「刪除」是 1 */
export function buildCleanupDialogOptions(summary: CleanupConfirmSummary): MessageBoxOptions {
  const text = cleanupDialogText(summary);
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
export const cleanupDialogConfirmed = (response: unknown): boolean => response === 1;

export const SANDBOX_CLEANUP_DIALOG_ENV = 'LIFESYNC_SANDBOX_CLEANUP_DIALOG';

/**
 * 沙盒自動回答（見檔案開頭）：只有 sandbox 為 true（main.ts：設了 LIFESYNC_DATA_DIR）而且環境變數是 confirm 或 cancel 時才有；
 * 其他情況回 null＝照常跳視窗
 */
export function sandboxDialogAnswer(env: NodeJS.ProcessEnv, sandbox: boolean): boolean | null {
  if (!sandbox) return null;
  const value = env[SANDBOX_CLEANUP_DIALOG_ENV];
  if (value === 'confirm') return true;
  if (value === 'cancel') return false;
  return null;
}

export interface LegacyCleanupHandlerOptions {
  cleanup: LegacyCleanup;
  /** 顯示最後確認的視窗，回傳按了第幾個按鈕（main.ts：dialog.showMessageBox） */
  showDialog: (options: MessageBoxOptions) => Promise<{ response: number }>;
  /** 沙盒自動回答（sandboxDialogAnswer 的結果）；null＝照常跳視窗 */
  autoAnswer?: boolean | null;
  log?: (message: string) => void;
}

/** 註冊 legacy-cleanup-plan、legacy-cleanup-execute（只在新同步用用戶自己的雲端設定開著時呼叫） */
export function setupLegacyCleanupHandlers(
  ipcMain: Pick<IpcMain, 'handle'>,
  { cleanup, showDialog, autoAnswer = null, log = (m) => console.warn(m) }: LegacyCleanupHandlerOptions,
): void {
  ipcMain.handle(LEGACY_CLEANUP_IPC.plan, (): Promise<CleanupPlanResult> => cleanup.plan());
  ipcMain.handle(LEGACY_CLEANUP_IPC.execute, (_event, request: unknown): Promise<CleanupResult> => {
    const token = isPlainObject(request) ? request.token : undefined;
    return cleanup.execute(token, async (summary) => {
      const options = buildCleanupDialogOptions(summary);
      if (autoAnswer !== null) {
        log(`[legacy-cleanup] 沙盒自動回答最後確認（${autoAnswer ? '刪除' : '取消'}）：${options.message}\n${options.detail}`);
        return autoAnswer;
      }
      const { response } = await showDialog(options);
      return cleanupDialogConfirmed(response);
    });
  });
}
