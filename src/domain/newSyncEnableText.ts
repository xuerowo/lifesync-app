// 電腦版「啟用自動同步」和「關閉新同步」的白話文字（第 6 階段 §2、WP7）。
// - 新同步關著時：設定頁「雲端加密備份」卡片裡的「和手機自動同步」小區塊（NewSyncActivationCard.tsx）。
//   用戶看到的功能名稱叫「自動同步」，不講以前的版本或做法。畫面上只有一顆「啟用自動同步」按鈕，
//   按下去之後檢查自動一項一項做，進行中只有一行「正在做什麼」，出錯時才多一個訊息框。
// - 用自己的雲端設定開著時：「雲端同步」裡出錯或要用戶決定時才出現的啟用提示、關閉新同步、「雲端設定」的主密碼說明
//   （NewSyncActivationProgress.tsx、NewSyncPanel.tsx 的 variant 'desktopUser'、SettingsView.tsx）。這一段還叫「新同步」，沒有改。
// 檢查圖庫和複製舊圖庫的結果在 newSyncText.ts（WP2）。純文字，不碰 React。

import { formatSyncTime, galleryNameList, legacyExistingDiffersText, legacyKeptSeparatelyText } from './newSyncText.ts';
import { galleryCopyUndecided } from '../shared/newSyncSetting.ts';
import type { ActivationRecord, NewSyncPreflightResult } from '../shared/newSyncSetting.ts';

// ── 新同步關著：「和手機自動同步」小區塊 ───────────────────────────────────────

export const ENABLE_CARD_TITLE = '和手機自動同步';

export const ENABLE_CARD_INTRO =
  '讓這台電腦和手機自動互相同步資料和圖庫。按下「啟用自動同步」後，App 會先自動檢查，再重新開一次。';

export const ENABLE_BUTTON = '啟用自動同步';

/** 不是電腦版 App（例如瀏覽器模式）：沒有開關可以改 */
export const ENABLE_NOT_AVAILABLE_TEXT = '只有在電腦版的 LifeSync App 裡才能啟用自動同步。';

// 按下「啟用自動同步」之後，依序自動做：雲端設定有沒有填好 → 測試連線 → 主密碼 → 檢查雲端 → 確認 → 啟用。出錯就停在那一步

const CONFIG_FIELD_NAMES = { url: '伺服器網址', username: '使用者名稱', password: '應用程式密碼', masterPassword: '資料加密主密碼' } as const;
export type EnableConfigField = keyof typeof CONFIG_FIELD_NAMES;

/** 雲端設定還有欄位沒填 */
export function enableConfigMissingText(missing: readonly EnableConfigField[]): string {
  return `上面的雲端設定還沒填：${missing.map((f) => `「${CONFIG_FIELD_NAMES[f]}」`).join('、')}。填好之後再按「啟用自動同步」。`;
}

export const ENABLE_MASTER_EDITING_TEXT = '主密碼還在修改中：請先在上面按「確認主密碼」，或按「取消修改」，再按「啟用自動同步」。';
export const ENABLE_CONNECTION_RUNNING = '正在檢查雲端連線……';
export const enableConnectionFailedText = (error: string): string => `連線失敗：${error}`;
/** 檢查的途中雲端設定被改了：已經檢查過的不算數，要重新按 */
export const ENABLE_CONFIG_CHANGED_TEXT = '雲端設定在檢查的途中改過了，所以這次沒有啟用。請再按一次「啟用自動同步」，會重新檢查。';

// 主密碼（雲端上還沒有雲端備份時，這一項直接當作通過，不顯示什麼）

export const ENABLE_MASTER_RUNNING = '正在檢查主密碼……';
export const ENABLE_MASTER_WRONG =
  '主密碼和雲端備份用的不一樣，所以現在不能啟用（每台裝置要用同一個主密碼）。' +
  '請在上面的「資料加密主密碼」改成上傳到雲端時用的那一個，再按一次「啟用自動同步」。';
export const enableMasterDownloadFailedText = (error: string): string =>
  `沒辦法下載雲端備份，所以還沒檢查到主密碼。請確認網路，再按一次「啟用自動同步」。\n${error}`;

// 檢查雲端（new-sync-preflight）

export const ENABLE_PREFLIGHT_RUNNING = '正在檢查雲端上的資料……';

/**
 * 檢查雲端結果的種類：first＝雲端上還沒有自動同步；cloudHasData＝要改用雲端上的；
 * resume＝這台之前開過，雲端上是同一組資料（或雲端上沒有同步檔），接著用；
 * otherDataSet＝這台之前開過，但雲端上的同步檔是另一組資料（或認不出是哪一組）：第一次同步會停下來讓用戶選
 */
export type PreflightKind = 'first' | 'cloudHasData' | 'resume' | 'otherDataSet' | 'redirect' | 'error';

export function preflightKind(result: NewSyncPreflightResult): PreflightKind {
  if (!result.ok) return result.code === 'REDIRECT' ? 'redirect' : 'error';
  if (result.localHasSync) {
    if (!result.hasDeviceFiles) return 'resume';
    // 兩邊的資料組代號都知道、而且一樣，才是接著用同一份；不知道（舊的主程序、讀不懂）時當成不一樣，寧可多問一次
    const same = typeof result.localDataSetId === 'string' && result.localDataSetId !== '' && result.localDataSetId === result.cloudDataSetId;
    return same ? 'resume' : 'otherDataSet';
  }
  if (result.hasDeviceFiles) return 'cloudHasData';
  return 'first';
}

/** 雲端上已經有自動同步的資料、這台沒開過（§2 的說法） */
export const CLOUD_HAS_DATA_TEXT = '雲端上已經有自動同步的資料，這台會改用雲端上的資料（先拍快照）。';

/** 這台之前開過自動同步，但雲端上的同步資料是另一組（otherDataSet） */
export const CLOUD_OTHER_DATA_SET_TEXT =
  '雲端上已經有自動同步的資料，但和這台之前開自動同步時用的不是同一組（可能在別台裝置上重新開始過自動同步）。';

const PREFLIGHT_CODE_HINTS: Record<string, string> = {
  AUTH_FAILED: '雲端不讓這個帳號登入：使用者名稱或應用程式密碼不對（應用程式密碼不是你的登入密碼）。',
  NETWORK: '連不上雲端，請確認網路。',
  HOST_NOT_ALLOWED: '這個版本不准連到這個網址。',
  CLEARTEXT_NOT_ALLOWED: '這個網址是 http:// 開頭、連線沒有加密，不能用。請改用 https:// 開頭的網址。',
  TIMEOUT: '雲端太久沒有回應，可能是網路不穩。',
  FORBIDDEN: '雲端拒絕了這個帳號，請確認這個帳號有讀寫的權限。',
  SERVER_ERROR: '雲端伺服器回了錯誤，可能是暫時的。',
  RATE_LIMITED: '雲端暫時拒絕太頻繁的連線，請等幾分鐘。',
  TLS_ERROR: '伺服器的安全憑證有問題，連線被擋下來了。請確認網址有沒有打錯。',
};

/** 檢查雲端沒有通過時的訊息（redirect：伺服器要求轉址；其他：連不上、不讓登入等）；通過時不顯示什麼 */
export function preflightFailedText(result: Extract<NewSyncPreflightResult, { ok: false }>): string {
  if (preflightKind(result) === 'redirect') {
    return (
      '檢查時，伺服器要求轉到別的網址。為了安全，LifeSync 不會跟著轉，所以現在不能啟用（什麼都沒有改）。' +
      '請確認上面的「WebDAV 伺服器網址」有沒有打完整（例如 Koofr 是 https://app.koofr.net/dav/Koofr）；' +
      `網址沒有錯的話，請把下面的技術細節回報給開發者。
（技術細節：${result.code}：${result.error}）`
    );
  }
  const hint = PREFLIGHT_CODE_HINTS[result.code] ?? '請確認網路和雲端設定。';
  return `沒辦法檢查雲端，所以還不能啟用。${hint}改好之後再按一次「啟用自動同步」。
（技術細節：${result.code}：${result.error}）`;
}

/**
 * 檢查雲端時，雲端上已經有自動同步的資料時，用填的主密碼解開其中一個同步檔（F10 ②）。
 * 主密碼解不開：和雲端上自動同步的資料用的不一樣（例如關閉新同步期間改了主密碼）
 */
export const ENABLE_NEW_SYNC_MASTER_WRONG =
  '主密碼和雲端上自動同步的資料用的不一樣，所以現在不能啟用（雲端上的同步資料和手機，用的都是之前開自動同步時的主密碼）。\n' +
  '請在上面的「資料加密主密碼」改回之前開自動同步時用的那一個，再按一次「啟用自動同步」。' +
  '改回去之後，如果說主密碼和雲端備份不一樣，先在上面按一次「上傳到雲端」，再按一次「啟用自動同步」。';

/** 雲端上自動同步的資料是比較新版本的 LifeSync 存的（資料格式或加密方式這一版看不懂） */
export const ENABLE_NEW_SYNC_TOO_NEW =
  '雲端上自動同步的資料是比較新版本的 LifeSync 存的，這一版看不懂，所以現在不能啟用。請先把電腦版的 LifeSync 更新到最新版，再啟用自動同步。';

/** 雲端上的同步檔讀不懂（可能另一台正在上傳），沒辦法確認主密碼 */
export const enableNewSyncUncheckedText = (code: string): string =>
  '雲端上已經有自動同步的資料，但這次讀不懂下載下來的同步檔（可能另一台裝置正在上傳），所以還沒確認到主密碼。' +
  `請等一下再按一次「啟用自動同步」。\n（技術細節：${code}）`;

/** 按「啟用自動同步」時，雲端上已經有自動同步的資料、這台沒開過：再問一次（預設按取消＝不啟用） */
export const CONFIRM_ENABLE_USE_CLOUD =
  `${CLOUD_HAS_DATA_TEXT}\n\n` +
  '這台目前的資料會先備份一份到 backups 資料夾，然後換成雲端上的那一份。\n' +
  '要找回這台原本的資料：到設定頁「本機完整備份」下面的「進階：只匯入資料檔（.json，不含圖片）」，選那份備份' +
  '（注意：匯入後另一台同步時也會跟著換成那份資料）。\n\n' +
  '確定要啟用自動同步嗎？';

/** 按「啟用自動同步」時，這台之前開過、雲端上卻是另一組資料：再問一次（預設按取消＝不啟用） */
export const CONFIRM_ENABLE_OTHER_DATA_SET =
  `${CLOUD_OTHER_DATA_SET_TEXT}\n\n` +
  '啟用時這台目前的資料會先備份一份到 backups 資料夾。啟用後第一次同步會先停下來，在「雲端同步」問你要用哪一組：\n' +
  '・用雲端的：這台的資料整個換成雲端上的那一組（換之前會再備份一份）。\n' +
  '・用這台的：雲端上那一組會另外保留在雲端上，不會直接刪掉，之後雲端只用這台這組；正在用那一組的裝置，下次同步時也要重新選擇。\n\n' +
  '確定要啟用自動同步嗎？';

// 確認與啟用

/** 雲端上還沒有資料、或這台接著用原本那份時，啟用前的確認（預設按取消＝不啟用；雲端上有資料時用下面兩個） */
export const CONFIRM_ENABLE_PLAIN = '確定要啟用自動同步嗎？App 會先備份目前的資料，再重新開一次。';


export const ENABLE_RUNNING_SNAPSHOT = '正在備份目前的資料……';
export const ENABLE_RUNNING_FLUSH = '正在存檔……';
export const ENABLE_RUNNING_SET = '正在打開自動同步……';
export const enableSnapshotFailedText = (reason: string): string =>
  `沒辦法先備份目前的資料，所以這次沒有啟用（自動同步還是關著，什麼都沒有改）。\n原因：${reason}`;
/**
 * 拍快照被略過（snapshotBeforeOverwrite 回 skipped）：畫面拿不到主程序「備份目前資料」的功能
 * （electronAPI 裡沒有 snapshotData，例如程式檔案新舊混在一起）。沒有備份就不啟用
 */
export const ENABLE_SNAPSHOT_UNAVAILABLE_TEXT =
  '沒辦法先備份目前的資料，所以這次沒有啟用（自動同步還是關著，什麼都沒有改）。\n' +
  '原因：這個 LifeSync 程式裡找不到「備份目前資料」的功能，可能是安裝不完整。請重新安裝 LifeSync 之後再試；一直這樣的話，請回報給開發者。';
export const ENABLE_FLUSH_FAILED_TEXT =
  '目前的修改沒有存好，所以這次沒有啟用（自動同步還是關著）。請等畫面上方的存檔錯誤提示消失之後，再按一次「啟用自動同步」。';
export const enableSetFailedText = (code: string, error: string): string =>
  `沒有啟用成功，自動同步還是關著。可以再按一次「啟用自動同步」；一直不行的話，請把下面的技術細節回報給開發者。\n（技術細節：${code}：${error}）`;
export const ENABLE_RELAUNCHING_TEXT = '自動同步已經打開，App 正在重新開啟……';
export const ENABLE_NO_RELAUNCH_TEXT = '自動同步的設定已經寫好，但 App 沒有自己重新開啟。請把 LifeSync 關掉再打開。';

// ── 用自己的雲端設定開著：「雲端同步」 ───────────────────────────────────────────

/** 啟用的步驟自己在做時，「雲端同步」裡的一行小字（出錯或要用戶決定時改顯示下面那些訊息） */
export const ACTIVATION_WORKING_TEXT = '正在完成自動同步的設定……請先停在這一頁。';
/** 還在檢查雲端、第一次同步時（由「立即同步」帶動），多提醒一句 */
export const ACTIVATION_WORKING_STUCK_TEXT = '正在完成自動同步的設定……請先停在這一頁；一直沒有動靜的話，請按上面的「立即同步」。';

export const ACTIVATION_PROBE_BLOCKED = '檢查雲端沒有通過，原因寫在上面的「最近一次」。改好之後按「立即同步」，會再檢查一次。';
export const ACTIVATION_GALLERY_COPY_STARTING = '準備複製舊圖庫……';

/** 圖庫檢查說伺服器不給大小（noSize）時，讓用戶選擇不複製舊圖庫、繼續往下 */
export const ACTIVATION_SKIP_COPY_HINT =
  '不複製的話，雲端上以前「上傳圖庫」的那些圖片不會放進新同步的圖庫，手機可能看不到其中一些圖片；資料的同步不受影響。' +
  '之後用「清掉舊版雲端檔案」時，這些舊圖片也會留著不刪。';
export const ACTIVATION_SKIP_COPY_BUTTON = '不複製舊圖庫，繼續下一步';

/**
 * 新同步圖庫裡本來就有同名、大小不一樣的圖片（existingDiffers）時，讓用戶選「分開保留」、繼續往下（F14）。
 * 兩邊都不刪、不蓋掉：選了之後不會少任何一張圖
 */
export const ACTIVATION_KEEP_SEPARATELY_HINT =
  '選「分開保留」的話，兩邊的圖都不會刪、也不會被蓋掉：新同步圖庫裡的那張保持原樣（手機看到的是那一張），' +
  '舊圖庫的這張留在雲端原本的 gallery 資料夾，之後用「清掉舊版雲端檔案」時也不會刪，想要的話還找得到。';
export const ACTIVATION_KEEP_SEPARATELY_BUTTON = '分開保留，繼續下一步';
/** 按了「分開保留」，但找不到上次複製的紀錄（很少見，例如紀錄被別的動作換掉了） */
export const ACTIVATION_COPY_RECORD_MISSING = '找不到上次複製舊圖庫的紀錄，請按「再試一次」重新複製（已經複製好的不會重複複製）。';

export const ACTIVATION_RETRY_BUTTON = '再試一次';
export const ACTIVATION_CANCEL_BUTTON = '取消';

/** 已經記下來的複製結果（這次開 App 還沒自己跑過時，看紀錄說上次怎樣了） */
export function galleryCopyRecordText(copy: NonNullable<ActivationRecord['galleryCopy']>): { tone: 'ok' | 'warning' | 'error'; text: string } {
  const when = formatSyncTime(copy.at);
  const counts =
    copy.total !== undefined ? `共 ${copy.total} 張：複製了 ${copy.copied ?? 0} 張，${copy.already ?? 0} 張之前就有了${copy.failed ? `，${copy.failed} 張沒有成功` : ''}。` : '';
  switch (copy.status) {
    case 'cancelled':
      return { tone: 'warning', text: `上次（${when}）取消了複製。${counts}按「再試一次」會從還沒複製的接著做。` };
    case 'failed':
      return { tone: 'error', text: `上次（${when}）複製到一半出了問題。${counts}按「再試一次」會接著做。` };
    case 'passwordMismatch':
      return { tone: 'error', text: `上次（${when}）舊圖庫的圖片用這台的主密碼解不開，一張都沒有複製。請確認以前上傳圖庫時用的主密碼。` };
    case 'unsupported':
      return { tone: 'error', text: '這個版本沒辦法複製舊圖庫。' };
    case 'done': {
      const undecided = galleryCopyUndecided(copy);
      const kept = new Set(copy.keptSeparately ?? []);
      const keptNames = (copy.existingDiffers ?? []).filter((name) => kept.has(name));
      if ((copy.failed ?? 0) > 0 || (copy.sizeMismatch?.length ?? 0) > 0) {
        const mismatch = copy.sizeMismatch?.length ? `複製過去之後大小不對的：${galleryNameList(copy.sizeMismatch)}。` : '';
        const differsNote = undecided.length > 0 ? `\n另外，${legacyExistingDiffersText(undecided)}` : '';
        return { tone: 'warning', text: `上次（${when}）複製完了，但有圖片沒有複製好。${counts}${mismatch}請按「再試一次」。${differsNote}` };
      }
      if (undecided.length > 0) {
        return { tone: 'warning', text: `上次（${when}）舊圖庫的其他圖片都複製好了，${legacyExistingDiffersText(undecided)}\n${counts}` };
      }
      return { tone: 'ok', text: `舊圖庫已經全部複製好。${counts}${keptNames.length > 0 ? `\n${legacyKeptSeparatelyText(keptNames)}` : ''}` };
    }
    case 'skipped':
      return { tone: 'ok', text: '你選了不複製舊圖庫。' };
    default:
      return { tone: 'ok', text: '雲端上沒有舊圖庫的圖片，不用複製。' };
  }
}

// 關閉新同步

export const CLOSE_NEW_SYNC_BUTTON = '關閉新同步…';
export const CLOSE_NEW_SYNC_HINT = '關閉之後這台電腦回到以前的方式（自己按「上傳到雲端」）。之後隨時可以再啟用，會接著用原本那份同步資料。';

/** 關閉新同步前的確認（§2；預設按取消＝不關） */
export const CONFIRM_CLOSE_NEW_SYNC =
  '確定要關閉新同步嗎？\n\n' +
  '・關閉後，這台電腦回到以前的方式：要自己按「上傳到雲端」，才會備份到雲端。\n' +
  '・手機會繼續同步，但這台電腦看不到手機之後的修改，手機也看不到這台之後的修改。\n' +
  '・雲端上的舊備份，是你最後一次按「上傳到雲端」時存的那一份（用「清掉舊版雲端檔案」刪掉的話就沒有了，關閉後請先按一次「上傳到雲端」）。\n' +
  '・想把一切回到啟用前的樣子：關閉後到設定頁「本機完整備份」下面的「進階：只匯入資料檔（.json，不含圖片）」，' +
  '選 backups 資料夾裡檔名有「before-enable-new-sync」的那個檔。\n\n' +
  '按「確定」後會先同步一次，然後 App 會自己重新開一次。';

export const CLOSE_RUNNING_TEXT = '正在存檔、同步，然後關閉新同步……';
export const CLOSE_FLUSH_FAILED_TEXT = '目前的修改沒有存好，所以這次沒有關閉新同步。請等畫面上方的存檔錯誤提示消失之後再試一次。';
export const closeSetFailedText = (code: string, error: string): string =>
  `沒有關閉成功，新同步還開著。可以再試一次；一直不行的話，請把下面的技術細節回報給開發者。\n（技術細節：${code}：${error}）`;
export const CLOSE_RELAUNCHING_TEXT = '新同步已經關閉，App 正在重新開啟……';
export const CLOSE_NO_RELAUNCH_TEXT = '新同步的設定已經改成關閉，但 App 沒有自己重新開啟。請把 LifeSync 關掉再打開。';

/** 「雲端設定」（新同步開著時，原本的「雲端加密備份」）的標題 */
export const DESKTOP_USER_CLOUD_SETTINGS_TITLE = '雲端設定';

/** 新同步開著時主密碼不能改（S5） */
export const MASTER_LOCKED_NOTE =
  '新同步開著時不能改主密碼：雲端上的同步資料和手機都用這個主密碼，改了之後就解不開。' +
  '關閉新同步之後改主密碼也一樣：雲端上已經有新同步的資料時，要用原本的主密碼才能再啟用。';
