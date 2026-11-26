// 「啟用自動同步」③ 檢查雲端時，雲端上已經有自動同步的資料：用填的主密碼解開主程序下載來的一個同步檔
// （new-sync-preflight 的 deviceFile），確認主密碼和雲端上新同步的資料一樣（第 6 階段 F10 ②：
// 關閉新同步期間改了主密碼、再重新啟用時，只比對舊的 .dat 會漏掉）。NewSyncActivationCard.tsx 用。

import { ENABLE_NEW_SYNC_MASTER_WRONG, ENABLE_NEW_SYNC_TOO_NEW, enableNewSyncUncheckedText } from '../../domain/newSyncEnableText.ts';
import { decodeLsync, isLsyncError } from '../../sync/cloudFile.ts';

/** 解開雲端上的同步檔（測試可以換掉）；只看解不解得開，內容不用 */
export type DecodeDeviceFile = (data: Uint8Array, password: string) => Promise<unknown>;

/**
 * 解得開回 null（可以往下），解不開回擋下的原因（白話）：
 * - 主密碼不對 → ENABLE_NEW_SYNC_MASTER_WRONG
 * - 比較新版本的 LifeSync 存的（資料格式、檔頭版本、加密次數這一版看不懂）→ ENABLE_NEW_SYNC_TOO_NEW
 * - 沒有下載到、檔案讀不懂（可能另一台正在上傳）→ 請再檢查一次
 */
export async function checkNewSyncMaster(
  deviceFile: { name: string; data: Uint8Array } | undefined,
  masterPassword: string,
  decode: DecodeDeviceFile = decodeLsync,
): Promise<string | null> {
  if (!deviceFile || !(deviceFile.data instanceof Uint8Array)) return enableNewSyncUncheckedText('NO_DEVICE_FILE');
  try {
    await decode(deviceFile.data, masterPassword);
    return null;
  } catch (error) {
    if (isLsyncError(error, 'LSYNC_WRONG_PASSWORD')) return ENABLE_NEW_SYNC_MASTER_WRONG;
    if (isLsyncError(error, 'LSYNC_FORMAT_TOO_NEW') || isLsyncError(error, 'LSYNC_HEADER_TOO_NEW') || isLsyncError(error, 'LSYNC_UNSUPPORTED_KDF')) {
      return ENABLE_NEW_SYNC_TOO_NEW;
    }
    return enableNewSyncUncheckedText(isLsyncError(error) ? error.code : 'UNKNOWN');
  }
}
