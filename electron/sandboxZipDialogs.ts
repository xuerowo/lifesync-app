// 沙盒自動測試用：完整備份 zip 的存檔／開檔對話框不跳視窗，改照一個答案檔回答（第 5 階段計畫 WP12、§6 的 Z1、Z2、Z5）。
//
// 只在這些條件都成立時才換掉對話框（main.ts）：
// - 是沙盒（設了 LIFESYNC_DATA_DIR），而且新同步用的是沙盒的測試設定（雲端設定來源 test，dev-sandbox.ts --new-sync）
// - 另外設了 LIFESYNC_SANDBOX_ZIP_DIALOG_DIR，值是「沙盒資料夾裡面」一個已經存在的資料夾
// 安裝版、用戶自己打開新同步時永遠是真的對話框；這個檔案不讀寫上面那個資料夾以外的任何地方。
//
// 每跳一次對話框，就讀一次資料夾裡的 next-dialog.json（讀完就刪掉，一個答案只用一次）：
//   { "save": true }            存檔：存成 <資料夾>\<畫面建議的檔名>
//   { "save": "<檔名>" }        存檔：存成 <資料夾>\<檔名>（只准檔名，不准路徑）
//   { "open": "<檔名>" }        開檔：選 <資料夾>\<檔名>
//   沒有這個檔、看不懂、{ "cancel": true }、存檔時給 open（或反過來）  → 當成按了取消
// 這樣畫面拿不到 zip 路徑的規則（C15）照樣成立：路徑只在主程序和寫答案檔的自動測試手上。

import fs from 'fs';
import path from 'path';
import type { BackupZipDialogs } from './backupZipMain.ts';

export const SANDBOX_ZIP_DIALOG_ENV = 'LIFESYNC_SANDBOX_ZIP_DIALOG_DIR';
export const ZIP_DIALOG_ANSWER_FILE = 'next-dialog.json';

const isInside = (child: string, parent: string): boolean => {
  const rel = path.relative(parent.toLowerCase(), child.toLowerCase());
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
};

/**
 * 要不要換掉對話框：回傳答案檔所在的資料夾，不換時 null。
 * @param sandboxDataDir main.ts 的 SANDBOX_DATA_DIR（不是沙盒時 null）
 * @param testConfig 新同步的雲端設定來源是不是 test（沙盒 --new-sync）
 */
export function sandboxZipDialogDir(env: NodeJS.ProcessEnv, sandboxDataDir: string | null, testConfig: boolean): string | null {
  if (!sandboxDataDir || !testConfig) return null;
  const raw = env[SANDBOX_ZIP_DIALOG_ENV];
  if (!raw || !path.isAbsolute(raw)) return null;
  const dir = path.resolve(raw);
  if (!isInside(dir, path.resolve(sandboxDataDir))) return null;
  try {
    return fs.statSync(dir).isDirectory() ? dir : null;
  } catch {
    return null;
  }
}

/** 只准單純的檔名（不准資料夾、Windows 不允許的字元） */
const plainFileName = (name: unknown): string | null =>
  typeof name === 'string' &&
  name.length > 0 &&
  name.length <= 200 &&
  path.basename(name) === name &&
  name !== '.' &&
  name !== '..' &&
  // eslint-disable-next-line no-control-regex
  !/[<>:"/\\|?*\u0000-\u001f]/.test(name)
    ? name
    : null;

/** 讀一次答案（讀完就刪）；沒有或看不懂時 null */
function takeAnswer(dir: string): Record<string, unknown> | null {
  const file = path.join(dir, ZIP_DIALOG_ANSWER_FILE);
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf-8');
  } catch {
    return null;
  }
  try {
    fs.rmSync(file, { force: true });
  } catch {
    // 刪不掉也照樣用這一次的答案
  }
  try {
    const value: unknown = JSON.parse(text);
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** 照答案檔回答的對話框（見檔案開頭） */
export function sandboxZipDialogs(dir: string): BackupZipDialogs {
  return {
    async chooseSavePath(suggestedName) {
      const answer = takeAnswer(dir);
      if (!answer || answer.cancel === true) return null;
      const name = answer.save === true ? plainFileName(suggestedName) : plainFileName(answer.save);
      return name ? path.join(dir, name) : null;
    },
    async chooseOpenPath() {
      const answer = takeAnswer(dir);
      if (!answer || answer.cancel === true) return null;
      const name = plainFileName(answer.open);
      return name ? path.join(dir, name) : null;
    },
  };
}
