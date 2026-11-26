// 「清掉沒用到的圖片…」的白話文字：設定頁「雲端圖庫備份」小區塊（src/components/Settings/UnusedImagesBlock.tsx）
// 和主程序最後確認的 Windows 視窗（electron/unusedImagesWiring.ts）共用。純文字，主程序也會用，不能拉進畫面專用的檔案。

import { UNUSED_IMAGES_RECENT_MS, UNUSED_IMAGES_SKIP_REASONS, UNUSED_IMAGES_THUMB_LIMIT } from '../shared/unusedImages.ts';
import type { UnusedImagesConfirmSummary, UnusedImagesPlan } from '../shared/unusedImages.ts';

/** 大小：1 MB 以上寫到小數點後一位；不到 0.1 MB 寫「不到 0.1 MB」 */
export function unusedImagesSizeText(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 MB';
  const mb = bytes / (1024 * 1024);
  if (mb < 0.1) return '不到 0.1 MB';
  return `${mb.toFixed(1)} MB`;
}

/** 「大約 4.0 MB」「不到 0.1 MB」 */
const approxSizeText = (bytes: number): string => {
  const size = unusedImagesSizeText(bytes);
  return /^\d/.test(size) ? `大約 ${size}` : size;
};

const RECENT_MINUTES = Math.round(UNUSED_IMAGES_RECENT_MS / 60000);

// ── 小區塊 ────────────────────────────────────────────────────────────────────

export const UNUSED_OPEN_BUTTON = '清掉沒用到的圖片…';
export const UNUSED_RECHECK_BUTTON = '重新檢查';
export const UNUSED_DELETE_BUTTON = '刪除這些圖片';
export const UNUSED_CANCEL_BUTTON = '取消';
export const UNUSED_PLAN_RUNNING = '正在檢查哪些圖片沒用到……';
export const UNUSED_EXECUTE_RUNNING = '正在刪除圖片……請不要關掉 App。';
export const UNUSED_NOTHING_TEXT = '沒有沒用到的圖片。';
export const UNUSED_CANCELLED_TEXT = '你在最後確認的視窗按了取消，什麼都沒有刪。';
export const UNUSED_NOT_AVAILABLE_TEXT = '這個版本沒辦法清掉沒用到的圖片。';
export const UNUSED_CLOUD_NOT_CONFIGURED_TEXT = '雲端沒有設定，這次只清這台電腦。';
export const UNUSED_LIST_SHOW_BUTTON = '看完整檔名清單';
export const UNUSED_LIST_HIDE_BUTTON = '收起檔名清單';

export const unusedSummaryText = (plan: Pick<UnusedImagesPlan, 'items' | 'totalBytes'>): string =>
  `有 ${plan.items.length} 張圖片沒有被任何卡池或抽卡紀錄用到，${approxSizeText(plan.totalBytes)}。`;

/** 兩邊各有幾張（雲端沒設定時只列這台電腦） */
export function unusedWhereLines(plan: Pick<UnusedImagesPlan, 'cloud' | 'bothCount' | 'localOnlyCount' | 'cloudOnlyCount'>): string[] {
  if (plan.cloud !== 'checked') return [`這台電腦有：${plan.localOnlyCount} 張`];
  return [
    `這台電腦和雲端都有：${plan.bothCount} 張`,
    `只在這台電腦：${plan.localOnlyCount} 張`,
    `只在雲端：${plan.cloudOnlyCount} 張`,
  ];
}

export const unusedRecentKeptText = (count: number): string => `另有 ${count} 張是剛剛才加進來的（${RECENT_MINUTES} 分鐘內），先不列入。`;

export const unusedThumbHeading = (shown: number): string =>
  shown >= UNUSED_IMAGES_THUMB_LIMIT ? `預覽（前 ${UNUSED_IMAGES_THUMB_LIMIT} 張）：` : '預覽：';

export const unusedCloudSkippedText = (count: number): string => `雲端上有 ${count} 個檔名特殊的圖片沒有檢查，不會刪。`;

export const unusedListHeading = (count: number): string => `完整檔名清單（${count} 張）：`;

// ── 結果 ──────────────────────────────────────────────────────────────────────

const SKIP_REASON_TEXT: Record<string, string> = {
  [UNUSED_IMAGES_SKIP_REASONS.alreadyGone]: '檢查之後已經不見了，不用刪',
  [UNUSED_IMAGES_SKIP_REASONS.nowInUse]: '檢查之後變成有在用了，這次不刪',
  [UNUSED_IMAGES_SKIP_REASONS.recentlyChanged]: `剛剛才有變動（${RECENT_MINUTES} 分鐘內），這次不刪`,
  [UNUSED_IMAGES_SKIP_REASONS.changedSincePlan]: '檢查之後檔案變了（大小不一樣），這次不刪',
  [UNUSED_IMAGES_SKIP_REASONS.notAFile]: '它不是一般的圖片檔，不刪',
  [UNUSED_IMAGES_SKIP_REASONS.trashFailed]: '這台電腦的這張沒辦法放進資源回收筒，所以這張兩邊（這台電腦和雲端）都先留著（為了安全，不會改成直接永久刪除）',
};

export const unusedSkipReasonText = (reason: string): string => SKIP_REASON_TEXT[reason] ?? `這次不刪（${reason}）`;
export const unusedSkippedLine = (name: string, reason: string): string => `${name}：${unusedSkipReasonText(reason)}`;
export const unusedFailedLine = (name: string, code: string, error: string, localTrashed = false): string =>
  `${name}：雲端刪除失敗（${code}：${error}）${localTrashed ? '。這台電腦的這張已經先放進資源回收筒了，雲端的那份還在' : ''}`;

/** 結果的第一行 */
export function unusedResultHeadline(status: 'done' | 'partial', result: { deleted: number; local: number; cloud: number }, stoppedOnFailure: boolean): string {
  const where: string[] = [];
  if (result.local > 0) where.push(`這台電腦 ${result.local} 張（放進資源回收筒，想救回來可以到資源回收筒還原）`);
  if (result.cloud > 0) where.push(`雲端 ${result.cloud} 張`);
  const detail = where.length > 0 ? `：${where.join('、')}` : '';
  if (status === 'done') return `清好了：刪掉了 ${result.deleted} 張沒用到的圖片${detail}。`;
  return (
    `只清了一部分：刪掉了 ${result.deleted} 張${detail}，其他的這次沒有刪（原因在下面）。` +
    (stoppedOnFailure ? '雲端刪除失敗，所以停在那裡，後面的都沒有動。' : '') +
    '可以按「重新檢查」再試一次，已經刪掉的不會再列出來。'
  );
}

/** 列出計畫或刪除失敗 */
const ERROR_CODE_HINTS: Record<string, string> = {
  NEW_SYNC_ENABLED: '自動同步已經打開，這個功能只給舊的雲端圖庫備份用。',
  INVALID_ARGUMENT: '畫面送給主程式的資料格式不對。',
  BUSY: '圖庫正在忙（有別的圖庫動作進行中），請等它做完再試。',
  TOKEN_INVALID: '這份清理計畫已經用過、不存在，或雲端設定改過了。',
  TOKEN_EXPIRED: '這份清理計畫已經過期（超過 10 分鐘）。',
  DATA_UNREADABLE: '讀不到 LifeSync 的資料檔，沒辦法確定哪些圖片有在用，為了不刪錯，這次不清。',
  DATA_LOAD_ERROR: 'LifeSync 剛才讀資料檔就出了問題，沒辦法確定哪些圖片有在用，為了不刪錯，這次不清。',
  DATA_NEW: '這台電腦的資料還是空的（第一次使用），沒辦法確定哪些圖片有在用，為了不刪錯，這次不清。',
  NO_REFERENCES: '卡池和抽卡紀錄裡一張圖片都沒有，但圖庫裡有很多張。這看起來像是資料沒讀對，為了不把全部圖片都當成沒用到，這次不清。',
  GALLERY_UNREADABLE: '讀不到這台電腦的圖庫資料夾。',
  CLOUD_CONFIG_INVALID: '雲端設定沒有填完整，或這台電腦解不開存好的雲端密碼。請到上面的雲端設定確認、按一次「測試連線」，再來清。',
  AUTH_FAILED: '雲端不讓這個帳號登入：請確認「雲端設定」的使用者名稱和應用程式密碼。',
  NETWORK: '連不上雲端，請確認網路。',
  TIMEOUT: '雲端太久沒有回應，可能是網路不穩。',
  REDIRECT: '伺服器要求轉到別的網址，為了安全 LifeSync 不會跟著轉。',
  HOST_NOT_ALLOWED: '這個版本不准連到這個網址。',
  SERVER_ERROR: '雲端伺服器回了錯誤，可能是暫時的。',
  RATE_LIMITED: '雲端暫時拒絕太頻繁的連線，請等幾分鐘。',
};

export function unusedErrorText(code: string, error: string): string {
  const hint = ERROR_CODE_HINTS[code] ?? '請確認網路和雲端設定。';
  return `這次沒有刪任何圖片。${hint}\n（技術細節：${code}：${error}）`;
}

// ── 主程序的最後確認視窗（electron/unusedImagesWiring.ts） ───────────────────────

/** 視窗的標題、內容和按鈕（第一個按鈕「取消」是預設的，按 Esc 也是取消） */
export function unusedImagesDialogText(summary: UnusedImagesConfirmSummary): { title: string; message: string; detail: string; buttons: [string, string] } {
  const local = summary.bothCount + summary.localOnlyCount;
  const cloud = summary.bothCount + summary.cloudOnlyCount;
  const lines: string[] = [];
  if (local > 0) lines.push(`・這台電腦的 ${local} 張：放進資源回收筒，救得回來。`);
  if (summary.cloudChecked) {
    if (cloud > 0) lines.push(`・雲端的 ${cloud} 張：刪了就沒有了，救不回來。`);
  } else {
    lines.push(`・${UNUSED_CLOUD_NOT_CONFIGURED_TEXT}`);
  }
  return {
    title: 'LifeSync：清掉沒用到的圖片',
    message: `要刪掉 ${summary.count} 張沒用到的圖片（${approxSizeText(summary.totalBytes)}）嗎？`,
    detail:
      `${lines.join('\n')}\n\n` +
      '以前按「上傳到雲端」存在雲端的整份備份，可能還用到這些圖片；之後如果用那些備份還原，這些圖片會變成缺圖。',
    buttons: ['取消', '刪除'],
  };
}
