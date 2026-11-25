// 電腦版的完整備份 zip（FullBackupPort，src/platform/fullBackupTypes.ts），只在新同步打開時用。
// 第 5 階段 WP8 才接上主程序；在那之前一律回 null（設定頁照舊用資料夾備份）。

import type { FullBackupPort } from './fullBackupTypes.ts';

/** 電腦版的完整備份 zip；還沒做好（或新同步沒打開）時回 null */
export function createDesktopFullBackup(): FullBackupPort | null {
  return null;
}