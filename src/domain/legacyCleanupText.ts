// 「清掉舊版雲端檔案…」（第 6 階段 S8、WP8）的白話文字：設定頁「雲端同步」→「進階」裡的卡片
// （src/components/Settings/LegacyCleanupCard.tsx）和主程序最後確認的 Windows 視窗（electron/legacyCleanupWiring.ts）共用。
// 純文字，只 import src/shared 的型別和常數（主程序也會用，不能拉進畫面專用的檔案）。
// 不承諾能從雲端的垃圾桶救回：刪掉就是刪掉了（plan.md 風險 8）。

import { LEGACY_BACKUP_FILE_NAME } from '../shared/legacyCleanup.ts';
import type { CleanupConfirmSummary, LegacyCleanupBlocker, LegacyCleanupKept, LegacyCleanupKind } from '../shared/legacyCleanup.ts';

const pad2 = (n: number) => String(n).padStart(2, '0');

/** 日期時間（和設定頁其他地方一樣：2026/12/02 14:30） */
export function cleanupTimeText(ms: number | null | undefined): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return '不知道時間';
  const d = new Date(ms);
  return `${d.getFullYear()}/${pad2(d.getMonth() + 1)}/${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

/** 大小：1 MB 以上寫到小數點後一位；不到 0.1 MB 寫「不到 0.1 MB」 */
export function cleanupSizeText(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 MB';
  const mb = bytes / (1024 * 1024);
  if (mb < 0.1) return '不到 0.1 MB';
  return `${mb.toFixed(1)} MB`;
}

/** 「共 4.0 MB」「共不到 0.1 MB」 */
const totalText = (bytes: number): string => {
  const size = cleanupSizeText(bytes);
  return /^\d/.test(size) ? `共 ${size}` : `共${size}`;
};

// ── 卡片 ─────────────────────────────────────────────────────────────────────

export const CLEANUP_TITLE = '清掉舊版雲端檔案';

export const CLEANUP_INTRO =
  `電腦版以前用舊的方式備份到雲端的檔案（雲端最外層的 ${LEGACY_BACKUP_FILE_NAME}、它的舊版本，` +
  '和 gallery 資料夾裡已經複製到新同步圖庫的圖片），新同步用不到。確定新同步用起來沒問題之後，可以在這裡把它們刪掉，空出雲端空間。' +
  '新同步的資料（LifeSync 資料夾）完全不會動。';

export const CLEANUP_OPEN_BUTTON = '清掉舊版雲端檔案…';
export const CLEANUP_RECHECK_BUTTON = '重新檢查';
export const CLEANUP_CLOSE_BUTTON = '收起來';
export const CLEANUP_DELETE_BUTTON = '刪除這些檔案…';
export const CLEANUP_PLAN_RUNNING = '正在列出雲端上的舊版檔案……';
export const CLEANUP_EXECUTE_RUNNING = '正在一個一個刪除……請不要關掉 App。';

/** 不是電腦版 App，或新同步沒用自己的雲端設定開著 */
export const CLEANUP_NOT_AVAILABLE_TEXT = '只有在電腦版的 LifeSync 用自己的雲端設定開著新同步時，才能清掉舊版雲端檔案。';

/** 每一種要刪的檔案的名稱 */
export const CLEANUP_KIND_TEXT: Record<LegacyCleanupKind, string> = {
  gallery: '舊圖庫的圖片（gallery 資料夾裡、已經複製到新同步圖庫的）',
  oldVersion: '舊的整份備份的舊版本',
  mainBackup: `舊的整份備份（${LEGACY_BACKUP_FILE_NAME}，以前「上傳到雲端」的那一份）`,
};

/** 還不能清的原因（白話）；tooSoon 要給最早可以清的時間 */
export function cleanupBlockerText(blocker: LegacyCleanupBlocker | string, earliestAt: number | null): string {
  switch (blocker) {
    case 'tooSoon':
      return earliestAt === null
        ? '找不到這台啟用新同步的時間，所以還不能清。'
        : `啟用新同步還不到 7 天。先用一陣子、確定新同步沒問題，${cleanupTimeText(earliestAt)} 之後才能清。`;
    case 'galleryCopyIncomplete':
      return '舊圖庫還沒全部複製到新同步的圖庫。請先回到上面的「雲端同步」，照那裡的提示把舊圖庫複製完（要全部成功），再按「重新檢查」。';
    case 'deviceFileMissing':
      return '雲端上找不到這台電腦的同步資料，或它屬於另一組資料。請先按上面的「立即同步」，成功之後再按「重新檢查」。';
    case 'noSavepoint':
      return '這組資料在雲端上還沒有存檔點。請先在上面的「存檔點」建立一個（要存到雲端上），再按「重新檢查」。';
    case 'newSyncOff':
      return '新同步沒開。';
    default:
      return `還不能清（${blocker}）。`;
  }
}

export const CLEANUP_BLOCKED_HEADING = '現在還不能清：';

/** 要刪的檔案的總結（一行） */
export function cleanupSummaryText(summary: CleanupConfirmSummary, blocked: boolean): string {
  const lead = blocked ? '條件都符合之後，會刪掉' : '會刪掉';
  return `${lead}雲端上 ${summary.count} 個舊版檔案，${totalText(summary.totalBytes)}：`;
}

/** 每一種各幾個（只列有的） */
export function cleanupKindLines(summary: CleanupConfirmSummary): string[] {
  return (Object.keys(CLEANUP_KIND_TEXT) as LegacyCleanupKind[])
    .filter((kind) => summary.byKind[kind] > 0)
    .map((kind) => `${CLEANUP_KIND_TEXT[kind]}：${summary.byKind[kind]} 個`);
}

export const CLEANUP_NOTHING_TEXT = '雲端上沒有可以清的舊版檔案了。';

/** 一定會留著的東西（不管有沒有要刪的檔） */
export const CLEANUP_GALLERY_FOLDER_NOTE =
  'gallery 資料夾本身不會刪（裡面沒刪的圖片也都留著）。資料夾空了之後想刪掉，可以自己到雲端的網站上刪。';

/**
 * 啟用時選了「不複製舊圖庫，繼續下一步」（plan.galleryCopySkipped）：說明為什麼 gallery 資料夾裡的圖片會留著。
 * 規則和平常一樣（只刪確認複製到新同步圖庫、而且大小一樣的），只是這時大多沒有複製過去
 */
export const CLEANUP_GALLERY_SKIPPED_NOTE =
  '你在啟用時選了「不複製舊圖庫」，所以 gallery 資料夾裡的舊圖片沒有確認複製到新同步的圖庫。' +
  '為了不刪掉找不回來的圖，這裡只刪確認已經在新同步圖庫、而且大小一樣的圖片，其他的都留著' +
  '（雲端不告訴我們檔案大小時沒辦法確認，就會全部留著）。舊的整份備份和它的舊版本和圖庫無關，照樣可以清。';

/** 不刪、留著的檔案的原因 */
export const CLEANUP_KEPT_REASON_TEXT: Record<LegacyCleanupKept['reason'], string> = {
  notInNewGallery: '新同步的圖庫裡沒有這張圖（可能還沒複製過去），先留著',
  sizeMismatch: '新同步圖庫裡那份的大小對不上，不確定有沒有複製完整，先留著',
  keptSeparately: '你在啟用時選了「分開保留」：新同步圖庫裡同名的那張和這張不一樣，所以這張舊的不會刪',
  unsafeName: '檔名裡有特殊符號，為了不刪錯檔，先留著',
  notTarget: '不是 LifeSync 舊版的檔案，不會碰',
};

export const cleanupKeptHeading = (count: number): string => `會留著、不刪的 ${count} 個：`;
/** 留著的檔案太多時只列前面幾個 */
export const cleanupKeptMoreText = (more: number): string => `……還有 ${more} 個`;

/** 畫面上的確認（按「確定」之後主程序會再跳一個最後確認的視窗） */
export function confirmCleanupMessage(summary: CleanupConfirmSummary): string {
  return (
    `確定要刪掉雲端上這 ${summary.count} 個舊版檔案（${totalText(summary.totalBytes)}）嗎？\n\n` +
    '・刪掉之後不能復原，LifeSync 也沒辦法把它們找回來。\n' +
    '・之後如果關閉新同步、回到以前「上傳到雲端」的方式，雲端上就沒有舊的整份備份了，關閉後請先按一次「上傳到雲端」。\n' +
    '・新同步的資料（LifeSync 資料夾）不會動。\n\n' +
    '按「確定」之後，還會再跳出一個視窗讓你最後確認一次。'
  );
}

// ── 結果 ─────────────────────────────────────────────────────────────────────

/** 刪之前再檢查一次、決定不刪的原因（electron/legacyCleanupMain.ts 的 CLEANUP_SKIP_REASONS） */
const SKIP_REASON_TEXT: Record<string, string> = {
  alreadyGone: '雲端上已經沒有這個檔案',
  changedSincePlan: '檢查之後檔案大小變了（可能又用舊版上傳過），這次不刪',
  noLongerAllowed: '重新檢查時已經不符合刪除的條件，這次不刪',
  notAFile: '雲端說它是資料夾，不刪',
  newCopyMissing: '新同步的圖庫裡找不到複製過去的那份，不刪',
  newCopySizeMismatch: '新同步圖庫裡那份的大小不一樣，不刪',
  unverifiable: '雲端沒有給這個檔案的大小（或大小是 0），也沒有別的辦法確認它在檢查之後沒被改過；為了不刪錯，先留著',
};

export const cleanupSkipReasonText = (reason: string): string => SKIP_REASON_TEXT[reason] ?? `這次不刪（${reason}）`;

export const CLEANUP_CANCELLED_TEXT = '你在最後確認的視窗按了取消，什麼都沒有刪。要清的話，請再按一次「重新檢查」。';

/**
 * 結果的第一行。stoppedOnFailure：有檔案刪除失敗（主程序遇到失敗就停，後面的都不刪；
 * 舊的整份備份排在最後，所以這時它一定還在）
 */
export function cleanupResultHeadline(status: 'done' | 'partial', deleted: number, stoppedOnFailure: boolean): string {
  if (status === 'done') return `清好了：刪掉了 ${deleted} 個舊版檔案。`;
  return (
    `只清了一部分：刪掉了 ${deleted} 個，其他的這次沒有刪（原因在下面）。` +
    (stoppedOnFailure
      ? `有檔案刪除失敗，所以停在那裡，後面的都沒有刪；舊的整份備份（${LEGACY_BACKUP_FILE_NAME}）排在最後，還留在雲端上。`
      : '') +
    '可以按「重新檢查」再試一次，已經刪掉的不會再列出來。'
  );
}

export const cleanupFailedLine = (path: string, code: string, error: string): string => `${path}：刪除失敗（${code}：${error}）`;
export const cleanupSkippedLine = (path: string, reason: string): string => `${path}：${cleanupSkipReasonText(reason)}`;

/** 列出計畫或刪除失敗（連不上、設定不對、權杖過期…） */
const ERROR_CODE_HINTS: Record<string, string> = {
  AUTH_FAILED: '雲端不讓這個帳號登入：請確認「雲端設定」的使用者名稱和應用程式密碼。',
  NETWORK: '連不上雲端，請確認網路。',
  TIMEOUT: '雲端太久沒有回應，可能是網路不穩。',
  REDIRECT: '伺服器要求轉到別的網址，為了安全 LifeSync 不會跟著轉。',
  HOST_NOT_ALLOWED: '這個版本不准連到這個網址。',
  SERVER_ERROR: '雲端伺服器回了錯誤，可能是暫時的。',
  RATE_LIMITED: '雲端暫時拒絕太頻繁的連線，請等幾分鐘。',
  TOKEN_INVALID: '這份清理計畫已經用過或不存在了。',
  TOKEN_EXPIRED: '這份清理計畫已經過期（超過 10 分鐘）。',
  BLOCKED: '重新檢查時發現還不能清。',
  BUSY: '正在清理或列出雲端檔案。',
  CLOUD_CONFIG_MISSING: '「雲端設定」還沒填完整（伺服器網址、使用者名稱、應用程式密碼）。',
  NEW_SYNC_DISABLED: '新同步沒開。',
};

export function cleanupErrorText(code: string, error: string): string {
  const hint = ERROR_CODE_HINTS[code] ?? '請確認網路和雲端設定。';
  return `這次沒有刪任何檔案。${hint}請再按一次「重新檢查」。\n（技術細節：${code}：${error}）`;
}

// ── 主程序的最後確認視窗（electron/legacyCleanupWiring.ts） ───────────────────────

/** 視窗的標題、內容和按鈕（第一個按鈕「取消」是預設的，按 Esc 也是取消） */
export function cleanupDialogText(summary: CleanupConfirmSummary): { title: string; message: string; detail: string; buttons: [string, string] } {
  return {
    title: `LifeSync：${CLEANUP_TITLE}`,
    message: `要刪掉雲端上 ${summary.count} 個舊版檔案（${totalText(summary.totalBytes)}）嗎？`,
    detail:
      `${cleanupKindLines(summary).map((line) => `・${line}`).join('\n')}\n\n` +
      '刪掉之後不能復原，LifeSync 也沒辦法把它們找回來。新同步的資料（LifeSync 資料夾）不會動。',
    buttons: ['取消', '刪除'],
  };
}
