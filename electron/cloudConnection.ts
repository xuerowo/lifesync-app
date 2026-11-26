// 從磁碟上的資料檔讀用戶的雲端設定（網址、使用者名稱、應用程式密碼）。只讀，不碰 storage 的狀態。
// 「清掉沒用到的圖片」（electron/unusedImagesWiring.ts）用它拿雲端連線。
// 這個檔案刻意不 import electron，能直接在 Node（Vitest）中測試。
import fs from 'fs';
import type { SyncDavConnection } from '../src/shared/syncDav.ts';

type Obj = Record<string, unknown>;
const isPlainObject = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

/** 讀不到可用的雲端設定時丟的錯（呼叫的人會轉成 { ok: false, code } 回給畫面） */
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
