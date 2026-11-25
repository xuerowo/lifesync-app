// 設定頁拿「完整備份 zip」和「這台圖庫裡有哪些檔」的地方（手機版第 5 階段 WP11）。
// - 手機：動態載入 phoneFullBackup.ts、phoneGalleryPort.ts（電腦版和瀏覽器永遠不載入，tests/phoneWiring.test.ts 檢查）
// - 電腦：desktopFullBackup.ts（只在新同步打開時才會被叫到；沒開時設定頁照舊用資料夾備份）
// - 瀏覽器模式（開發用）：沒有完整備份 zip
// 建一次就記住（同一個畫面裡的匯出、還原用同一個，手機的外掛一次只做一件事）。

import { detectPlatform } from './detect.ts';
import { createDesktopFullBackup } from './desktopFullBackup.ts';
import type { FullBackupPort } from './fullBackupTypes.ts';

let shared: Promise<FullBackupPort | null> | null = null;

/** 這個平台的完整備份 zip；不支援時 null */
export function loadFullBackupPort(): Promise<FullBackupPort | null> {
  shared ??= (async () => {
    const platform = detectPlatform();
    if (platform === 'capacitor') return (await import('./phoneFullBackup.ts')).createPhoneFullBackup();
    if (platform === 'electron') return createDesktopFullBackup();
    return null;
  })().catch((e: unknown) => {
    console.error('[fullBackup] 載入失敗:', e);
    shared = null;
    return null;
  });
  return shared;
}

/**
 * 手機圖庫裡現在有的檔名（匯出前算「資料用到、但這支手機沒有」的張數，D18）。
 * 不在手機上、或讀不到時回 null（呼叫的地方改用圖庫同步的狀態估）。
 */
export async function loadPhoneGalleryNames(): Promise<Set<string> | null> {
  if (detectPlatform() !== 'capacitor') return null;
  try {
    const { createPhoneGalleryPort } = await import('./phoneGalleryPort.ts');
    const listed = await createPhoneGalleryPort().list();
    return listed.ok ? new Set(listed.files.map((f) => f.name)) : null;
  } catch (e) {
    console.error('[fullBackup] 讀不到手機圖庫的清單:', e);
    return null;
  }
}
