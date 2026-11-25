/**
 * 用別的資料（雲端備份、匯入的 JSON、本機完整備份）覆蓋本機資料之前的保護：
 * 先跳確認，再請主程序把目前的資料拍一份快照存到 backups\。
 * 快照失敗就不可覆蓋。瀏覽器模式（沒有 electronAPI.snapshotData）沒辦法拍快照，只做確認。
 */

import type { LifeSyncData } from '../types/data.ts';
import type { ElectronAPI } from '../types/electronApi.ts';
import { approxSizeText } from './galleryText.ts';

export const SNAPSHOT_REASONS = {
  cloudRestore: 'before-cloud-restore',
  jsonImport: 'before-json-import',
  backupRestore: 'before-backup-restore',
  /** 第 6 階段：按「啟用新同步」時（啟用前的樣子，關閉新同步後要整個回去時用） */
  enableNewSync: 'before-enable-new-sync',
} as const;

/** snapshotBeforeOverwrite 的結果 */
export type OverwriteSnapshot =
  | { ok: true; skipped: boolean; path: string | null }
  | { ok: false; error: string; code?: string };

/** 只要有拍快照的功能就好（瀏覽器模式沒有 electronAPI，傳 undefined） */
type SnapshotApi = Partial<Pick<ElectronAPI, 'snapshotData'>> | null | undefined;

const CLOUD_CONFIG_NOTE = '雲端設定（網址、帳號、密碼、主密碼）會保留這台電腦目前的，不會被換掉。';
const PHONE_CLOUD_CONFIG_NOTE = '雲端設定（網址、帳號、密碼、主密碼）會保留這支手機目前的，不會被換掉。';

const KEEP_NOTE = '覆蓋前會先自動把目前的資料備份一份（程式資料夾裡的 backups 資料夾），萬一按錯還救得回來。';

// 瀏覽器模式沒辦法拍快照，確認文字不可以承諾會自動備份
const NO_SNAPSHOT_NOTE =
  '注意：瀏覽器模式不會在覆蓋前自動備份目前的資料。想保留的話，請先自己把資料檔（lifesync-data.json）複製一份。';

// 手機有同步控制器時，覆蓋前會先拍快照，但快照存在 App 裡面、手機版還不能打開或匯出它（階段 5 才做）。
// 所以不說「救得回來」，改請用戶先建立存檔點（存檔點在手機上就能讀回）
const PHONE_KEEP_NOTE =
  '覆蓋前會先自動把目前的資料在手機上備份一份（存在 App 裡面，目前還不能在手機上打開它）。' +
  '想保險一點，可以先在上面的「雲端同步」按「建立存檔點」，按錯時再讀回來。';

// 手機版沒有同步控制器時（第 0 階段的讀檔存檔方式），沒有覆蓋前的自動備份，也還不能匯出資料，覆蓋後就救不回來
const PHONE_NO_SNAPSHOT_NOTE =
  '注意：手機版目前不會在覆蓋前自動備份，也還不能把手機上的資料匯出保存，覆蓋之後就救不回來。' +
  '確定手機上目前的資料都不需要了，再按「確定」。';

/** 這個環境能不能在覆蓋前拍快照（桌面版可以；瀏覽器模式沒有 electronAPI.snapshotData，不行） */
export const canSnapshot = (api: SnapshotApi): boolean => typeof api?.snapshotData === 'function';

export const CONFIRM_CLOUD_RESTORE =
  '確定要用雲端上的備份，取代這台電腦上目前的資料嗎？\n\n' +
  '目前所有的計畫、任務、完成紀錄、抽卡券、筆記等，都會換成雲端那一份的內容；' +
  '在雲端那一份之後才做的修改都會不見。\n' +
  CLOUD_CONFIG_NOTE + '\n\n' +
  KEEP_NOTE;

export const CONFIRM_BACKUP_RESTORE =
  '確定要用這份完整備份，取代這台電腦上目前的資料和圖庫嗎？\n\n' +
  '目前所有的計畫、任務、完成紀錄、抽卡券、筆記等，都會換成備份裡的內容；同名的圖庫圖片也會被備份裡的蓋掉。\n' +
  CLOUD_CONFIG_NOTE + '\n\n' +
  '覆蓋前會先自動把目前的資料備份一份（程式資料夾裡的 backups 資料夾，不含圖庫圖片），萬一按錯還救得回來。';

/** 完整備份的內容（確認文字裡說明「這份備份是什麼」用） */
export interface FullBackupSummary {
  /** 'zip'：完整備份檔；'folder'：以前的備份資料夾 */
  kind: 'zip' | 'folder';
  /** 有說明檔（manifest）時：匯出時間（ISO 字串）和哪一邊匯出的；沒有時 null */
  createdAt?: string | null;
  createdBy?: 'desktop' | 'phone' | null;
  /** 能還原的圖片張數 */
  imageCount: number;
  /** 圖片合計大小；不知道時不給 */
  totalBytes?: number | null;
  /** 匯出時資料用到、但那台沒有的圖片張數 */
  missingReferencedImages?: number;
  /** 讀的時候就發現壞掉、不會還原的圖片張數 */
  badImages?: number;
}

const dateTimeText = (iso: string): string | null => {
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return null;
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}/${p(d.getMonth() + 1)}/${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
};

/** 「這份備份：…」那一段 */
export function fullBackupSummaryText(summary: FullBackupSummary): string {
  const images =
    summary.imageCount > 0
      ? `有 ${summary.imageCount} 張圖片${summary.totalBytes ? `（${approxSizeText(summary.totalBytes)}）` : ''}`
      : '沒有圖片';
  const lines: string[] = [];
  if (summary.kind === 'folder') {
    lines.push(`這個備份資料夾裡${images}。`);
  } else {
    const when = summary.createdAt ? dateTimeText(summary.createdAt) : null;
    const who = summary.createdBy === 'phone' ? '在手機上' : summary.createdBy === 'desktop' ? '在電腦上' : '';
    lines.push(
      when
        ? `這份備份：${when} ${who}匯出，${images}。`
        : `這份備份沒有說明檔（可能是把以前的備份資料夾壓縮成的 zip），${images}。`,
    );
  }
  if (summary.badImages && summary.badImages > 0) lines.push(`其中 ${summary.badImages} 張圖片壞了（內容對不上），不會還原。`);
  if (summary.missingReferencedImages && summary.missingReferencedImages > 0) {
    lines.push(
      `匯出時有 ${summary.missingReferencedImages} 張資料用到的圖片不在那台上，所以備份裡沒有；還原後雲端上有的話會自動下載。`,
    );
  }
  return lines.join('\n');
}

/**
 * 新同步打開時（手機一律是）還原完整備份（zip，或電腦上以前的備份資料夾）的確認文字。
 * 和 CONFIRM_BACKUP_RESTORE 不同：圖庫裡已經有同名的圖片一律保留這台的，不會被蓋掉（第 5 階段計畫 D17）。
 * 呼叫的地方再用 withWholeRestoreSyncNote 加上兩台一起回到這份資料的說明。
 */
export function confirmFullBackupRestoreMessage(
  summary: FullBackupSummary,
  { device = 'computer' }: { device?: 'computer' | 'phone' } = {},
): string {
  const phone = device === 'phone';
  return (
    `確定要用這份完整備份，取代${phone ? '這支手機' : '這台電腦'}上目前的資料嗎？\n\n` +
    `${fullBackupSummaryText(summary)}\n\n` +
    '目前所有的計畫、任務、完成紀錄、抽卡券、筆記等，都會換成備份裡的內容。\n' +
    `備份裡的圖片只會補上${phone ? '這支手機' : '圖庫裡'}沒有的；已經有同名的圖片一律保留原本的，不會被蓋掉。\n` +
    (phone ? PHONE_CLOUD_CONFIG_NOTE : CLOUD_CONFIG_NOTE) +
    '\n\n' +
    (phone ? PHONE_KEEP_NOTE : '覆蓋前會先自動把目前的資料備份一份（程式資料夾裡的 backups 資料夾，不含圖庫圖片），萬一按錯還救得回來。')
  );
}

/**
 * 匯入單一 JSON 檔的確認文字。
 * options.canSnapshot：覆蓋前能不能自動拍快照（用 canSnapshot(window.electronAPI) 判斷）
 * options.device：'phone' 時說「這支手機」；canSnapshot 是 true（手機有同步控制器）時說備份存在 App 裡面，
 *   false 時提醒手機版沒有自動備份
 */
export const confirmJsonImportMessage = (
  fileName: string | null | undefined,
  { canSnapshot: snapshotPossible = true, device = 'computer' }: { canSnapshot?: boolean; device?: 'computer' | 'phone' } = {},
): string => {
  const phone = device === 'phone';
  return `確定要匯入${fileName ? `「${fileName}」` : '這個資料檔'}，取代${phone ? '這支手機' : '這台電腦'}上目前的資料嗎？\n\n` +
    '檔案裡有的項目（例如計畫、任務、完成紀錄、抽卡券、筆記）會整個換成檔案裡的內容。\n' +
    (phone ? PHONE_CLOUD_CONFIG_NOTE : CLOUD_CONFIG_NOTE) + '\n\n' +
    (phone ? (snapshotPossible ? PHONE_KEEP_NOTE : PHONE_NO_SNAPSHOT_NOTE) : snapshotPossible ? KEEP_NOTE : NO_SNAPSHOT_NOTE);
};

/**
 * 請主程序拍快照。
 * 結果的 code：主程序回報的錯誤碼（例如 EEXIST、ENOSPC），snapshotFailedMessage 用它寫出白話原因；
 * skipped：瀏覽器模式，沒有拍快照；path：快照檔的完整路徑（沒有原檔可拍時是 null）
 */
export async function snapshotBeforeOverwrite(
  api: SnapshotApi,
  { reason, data }: { reason?: string; data?: LifeSyncData } = {},
): Promise<OverwriteSnapshot> {
  if (!canSnapshot(api)) return { ok: true, skipped: true, path: null };
  try {
    // canSnapshot 已經確認 api.snapshotData 是函式
    const result = await (api as Pick<ElectronAPI, 'snapshotData'>).snapshotData({ reason, data });
    if (result?.success) return { ok: true, skipped: false, path: result.path ?? null };
    // 主程序照理一定回傳 success: false 的物件；萬一不是（例如 undefined），照原本的寫法用預設文字
    const failed = result as { error?: string; code?: string } | null | undefined;
    const failure: { ok: false; error: string; code?: string } = { ok: false, error: failed?.error || '未知的錯誤' };
    if (failed?.code) failure.code = failed.code;
    return failure;
  } catch (error) {
    const thrown = error as { message?: string; code?: string } | null | undefined; // 只讀欄位；不是物件時讀到 undefined
    const failure: { ok: false; error: string; code?: string } = { ok: false, error: thrown?.message || String(error) };
    if (thrown?.code) failure.code = thrown.code;
    return failure;
  }
}

// 常見錯誤碼的白話說明（原始的英文訊息另外附在後面，方便查問題）
const SNAPSHOT_ERROR_REASONS: Record<string, string> = {
  EEXIST:
    '要建立的備份資料夾或檔案已經存在，但不是預期的樣子（例如資料資料夾裡有一個叫 backups 的「檔案」，擋住了備份資料夾）。',
  EPERM: '沒有寫入備份資料夾的權限，或檔案正被別的程式（例如防毒軟體、雲端硬碟同步軟體）使用中。',
  EACCES: '沒有寫入備份資料夾的權限，或檔案正被別的程式（例如防毒軟體、雲端硬碟同步軟體）使用中。',
  EBUSY: '檔案正被別的程式（例如防毒軟體、雲端硬碟同步軟體）使用中。等一下再試通常就會好。',
  ENOSPC: '磁碟空間不足。請先清出一些空間再試。',
  SNAPSHOT_BLOCKED: '目前的資料檔讀不出來，所以沒有替它備份。',
  SAVE_BLOCKED: '資料沒有成功載入，程式已暫停存檔。',
  FORMAT_TOO_NEW: '資料檔是比較新版本的 LifeSync 存的，這一版程式不能存檔，所以也沒辦法先把畫面上的資料存好再備份。請先把 LifeSync 更新到最新版。',
};

/**
 * 快照失敗時給使用者看的說明。
 * @param failure snapshotBeforeOverwrite 回傳的失敗結果（舊的呼叫方式只傳錯誤文字）
 */
export function snapshotFailedMessage(failure: { ok?: boolean; error?: string; code?: string } | string | null | undefined): string {
  return `沒辦法先備份目前的資料，為了安全，這次沒有覆蓋，本機資料完全沒有變動。\n\n原因：${snapshotFailureReason(failure)}`;
}

/** 快照失敗的原因（snapshotFailedMessage「原因：」後面那段；「啟用新同步」失敗時也用） */
export function snapshotFailureReason(failure: { ok?: boolean; error?: string; code?: string } | string | null | undefined): string {
  const raw = typeof failure === 'string' ? failure : failure?.error || '未知的錯誤';
  // 主程序沒帶錯誤碼時，從「EEXIST: file already exists, …」這種訊息開頭取
  const code = (typeof failure === 'object' && failure?.code) || /^([A-Z][A-Z_]+):/.exec(raw)?.[1] || '';
  const reason = SNAPSHOT_ERROR_REASONS[code];
  if (!reason) return raw;
  return `${reason}\n\n（技術細節：${raw}）`;
}

/**
 * 覆蓋成功後，告訴使用者原本的資料備份到哪裡（瀏覽器模式或沒有拍快照時回傳空字串）。
 * 手機上快照存在 App 裡面、用戶找不到，不寫路徑
 */
export const snapshotSavedNote = (
  snapshot: OverwriteSnapshot | null | undefined,
  { device = 'computer' }: { device?: 'computer' | 'phone' } = {},
): string => {
  if (!(snapshot?.ok && snapshot.path)) return '';
  return device === 'phone' ? '\n\n原本的資料已經在手機上另外備份了一份。' : `\n\n原本的資料已備份到：\n${snapshot.path}`;
};
