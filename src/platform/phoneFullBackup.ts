// 手機版的完整備份 zip（FullBackupPort，src/platform/fullBackupTypes.ts）。
// 第 5 階段 WP9 才接上 LifeSyncBackup 外掛；在那之前一律回 null。

import type { FullBackupPort } from './fullBackupTypes.ts';

/** 手機版的完整備份 zip；還沒做好時回 null */
export function createPhoneFullBackup(): FullBackupPort | null {
  return null;
}