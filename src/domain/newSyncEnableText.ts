// 電腦版「啟用新同步」和「關閉新同步」的白話文字（第 6 階段 §2、WP7）。
// - 新同步關著時：設定頁最上面的「雲端同步（新）」卡片和裡面的檢查清單（NewSyncActivationCard.tsx）
// - 用自己的雲端設定開著時：「雲端同步」裡的啟用進度、關閉新同步、「雲端設定」的主密碼說明
//   （NewSyncActivationProgress.tsx、NewSyncPanel.tsx 的 variant 'desktopUser'、SettingsView.tsx）
// 啟用步驟每一步的名稱和說明、檢查圖庫和複製舊圖庫的結果在 newSyncText.ts（WP2）。純文字，不碰 React。

import { formatSyncTime, galleryNameList, legacyExistingDiffersText, legacyKeptSeparatelyText } from './newSyncText.ts';
import { galleryCopyUndecided } from '../shared/newSyncSetting.ts';
import type { ActivationRecord, NewSyncPreflightResult } from '../shared/newSyncSetting.ts';

// ── 新同步關著：「雲端同步（新）」卡片 ─────────────────────────────────────────

export const ENABLE_CARD_TITLE = '雲端同步（新）';

export const ENABLE_CARD_INTRO =
  '新同步會讓這台電腦和手機自動互相同步資料和圖庫，不用再自己按「上傳到雲端」。' +
  '打開之前要先做幾項檢查，每一項過了才能做下一項；最後按「啟用新同步」，App 會自己重新開一次。';

export const ENABLE_OPEN_BUTTON = '啟用新同步…';
export const ENABLE_CLOSE_BUTTON = '先不要，收起來';

/** 不是電腦版 App（例如瀏覽器模式）：沒有開關可以改 */
export const ENABLE_NOT_AVAILABLE_TEXT = '只有在電腦版的 LifeSync App 裡才能啟用新同步。';

/** 檢查清單每一項的名稱和說明（照順序；⑤ 可以不做） */
export const ENABLE_STEP_TEXT = {
  installer: {
    title: '先留一份更新前那一版的安裝檔',
    hint:
      '請把更新到這一版之前用的那份 LifeSync 安裝檔（沒有新同步的舊版「LifeSync Setup ….exe」）另外留一份在你找得到的地方，' +
      '萬一啟用之後出了問題，可以用它裝回舊版。' +
      '但只裝回舊版不會關掉新同步：要先用設定頁的「關閉新同步…」關掉（或照啟用指南的「退回」步驟做），再裝。',
    checkbox: '我已經留好安裝檔了',
  },
  connection: {
    title: '填好雲端設定，按「測試連線」',
    hint: '在下面的「雲端加密備份」填好伺服器網址、使用者名稱、應用程式密碼和資料加密主密碼，再按這裡的「測試連線」。',
    button: '測試連線',
  },
  master: {
    title: '確認主密碼',
    hint:
      '用你填的主密碼打開雲端上的舊備份（以前按「上傳到雲端」存的那份），確認是同一個主密碼。' +
      '只會下載來看，不會改雲端上的任何東西。',
    button: '檢查主密碼',
  },
  preflight: {
    title: '看看雲端上有沒有新同步的資料',
    hint:
      '列出雲端上新同步的資料夾裡有什麼；已經有新同步的資料時，再下載其中一個同步檔，用你填的主密碼試著打開，確認是同一個主密碼' +
      '（只會列出來、下載來看，不會改任何東西）。',
    button: '檢查雲端',
  },
  upload: {
    title: '（建議）啟用前再按一次「上傳到雲端」',
    hint:
      '把這台現在的資料再存一份到雲端上的舊備份。萬一之後要關閉新同步、回到以前的方式，雲端上的舊備份就是最新的。這一項可以不做。',
    button: '上傳到雲端',
  },
  enable: {
    title: '啟用新同步',
    hint:
      '按下去之後會先把目前的資料備份一份（程式資料夾裡 backups 資料夾中，檔名有「before-enable-new-sync」的那個檔；' +
      '最近兩次啟用前的這種備份會一直留著，不會被之後的備份擠掉），存好資料，再打開新同步，App 會自己重新開一次。' +
      '重新開啟後，到設定頁最上面的「雲端同步」看接下來的步驟。',
    button: '啟用新同步',
  },
} as const;

/** 每一項後面的小字 */
export function enableStepStateText(state: 'done' | 'locked' | 'todo' | 'failed' | 'optional'): string {
  switch (state) {
    case 'done':
      return '完成';
    case 'locked':
      return '要先做完上一項';
    case 'failed':
      return '沒有通過';
    case 'optional':
      return '可以不做';
    default:
      return '還沒做';
  }
}

// ② 雲端設定、測試連線

const CONFIG_FIELD_NAMES = { url: '伺服器網址', username: '使用者名稱', password: '應用程式密碼', masterPassword: '資料加密主密碼' } as const;
export type EnableConfigField = keyof typeof CONFIG_FIELD_NAMES;

/** 雲端設定還有欄位沒填 */
export function enableConfigMissingText(missing: readonly EnableConfigField[]): string {
  return `下面的「雲端加密備份」還沒填：${missing.map((f) => `「${CONFIG_FIELD_NAMES[f]}」`).join('、')}。填好之後再按「測試連線」。`;
}

export const ENABLE_MASTER_EDITING_TEXT = '主密碼還在修改中：請先在下面按「確認主密碼」，或按「取消修改」，再按「測試連線」。';
export const ENABLE_CONNECTION_RUNNING = '正在測試連線……';
export const ENABLE_CONNECTION_OK = '連線成功。';
export const enableConnectionFailedText = (error: string): string => `連線失敗：${error}`;
/** 檢查過之後改了雲端設定：前面做過的檢查要重做 */
export const ENABLE_CONFIG_CHANGED_TEXT = '雲端設定改過了，請再按一次「測試連線」，後面的檢查也要重新做。';

// ③ 主密碼

export const ENABLE_MASTER_RUNNING = '正在下載雲端上的舊備份並檢查……';
export const ENABLE_MASTER_OK = '主密碼正確，打得開雲端上的舊備份。';
export const ENABLE_MASTER_NO_BACKUP =
  '雲端上沒有舊備份（以前沒有按過「上傳到雲端」，或已經用「清掉舊版雲端檔案」刪掉了），這一項不用檢查，可以往下做。之後手機要填和這台一樣的主密碼。';
export const ENABLE_MASTER_WRONG =
  '主密碼和雲端上舊備份用的不一樣，所以現在不能啟用（每台裝置要用同一個主密碼）。' +
  '請在下面的「資料加密主密碼」改成以前上傳時用的那一個，再按一次「檢查主密碼」。';
export const enableMasterDownloadFailedText = (error: string): string =>
  `沒辦法下載雲端上的舊備份，所以還沒檢查到主密碼。請確認網路，再按一次「檢查主密碼」。\n${error}`;

// ④ 啟用前檢查（new-sync-preflight）

export const ENABLE_PREFLIGHT_RUNNING = '正在列出雲端上的資料……';

/**
 * 檢查雲端結果的種類：first＝雲端上還沒有新同步；cloudHasData＝要改用雲端上的；
 * resume＝這台以前開過，雲端上是同一組資料（或雲端上沒有同步檔），接著用；
 * otherDataSet＝這台以前開過，但雲端上的同步檔是另一組資料（或認不出是哪一組）：第一次同步會停下來讓用戶選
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

/** 雲端上已經有新同步的資料、這台沒開過（§2 的說法） */
export const CLOUD_HAS_DATA_TEXT = '雲端上已經有新同步的資料，這台會改用雲端上的資料（先拍快照）。';

/** 這台以前開過新同步，但雲端上的同步資料是另一組（otherDataSet） */
export const CLOUD_OTHER_DATA_SET_TEXT =
  '雲端上已經有新同步的資料，但和這台以前開新同步時用的不是同一組（可能在別台裝置上重新開始過新同步）。';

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

/** 檢查雲端的結果（tone：ok＝可以往下做；warning＝可以往下做但要注意；error＝不能啟用） */
export function preflightResultText(result: NewSyncPreflightResult): { tone: 'ok' | 'warning' | 'error'; text: string } {
  switch (preflightKind(result)) {
    case 'first':
      return { tone: 'ok', text: '雲端上還沒有新同步的資料。啟用後，會用這台的資料開始新同步，放上雲端。' };
    case 'resume':
      return {
        tone: 'ok',
        text: '這台以前開過新同步，這次會接著用原本那份同步資料，不會重新開始一份。關閉期間在這台做的修改，啟用後會一起同步上去。',
      };
    case 'cloudHasData':
      return {
        tone: 'warning',
        text:
          `${CLOUD_HAS_DATA_TEXT}\n` +
          '換之前，這台目前的資料會先備份到 backups 資料夾；換了之後，這台和雲端上的是同一份資料。按「啟用新同步」時會再問你一次。',
      };
    case 'otherDataSet':
      return {
        tone: 'warning',
        text:
          `${CLOUD_OTHER_DATA_SET_TEXT}\n` +
          '啟用後第一次同步會先停下來，在設定頁最上面的「雲端同步」問你要「用雲端的」還是「用這台的」；選之前，兩邊的資料都不會被換掉。' +
          '按「啟用新同步」時會再問你一次。',
      };
    case 'redirect': {
      const r = result as Extract<NewSyncPreflightResult, { ok: false }>;
      return {
        tone: 'error',
        text:
          '檢查時，伺服器要求轉到別的網址。為了安全，LifeSync 不會跟著轉，所以現在不能啟用（什麼都沒有改）。' +
          '請確認下面的「WebDAV 伺服器網址」有沒有打完整（例如 Koofr 是 https://app.koofr.net/dav/Koofr）；' +
          `網址沒有錯的話，請把下面的技術細節回報給開發者。\n（技術細節：${r.code}：${r.error}）`,
      };
    }
    default: {
      const r = result as Extract<NewSyncPreflightResult, { ok: false }>;
      const hint = PREFLIGHT_CODE_HINTS[r.code] ?? '請確認網路和雲端設定。';
      return { tone: 'error', text: `沒辦法檢查雲端，所以還不能啟用。${hint}改好之後再按一次「檢查雲端」。\n（技術細節：${r.code}：${r.error}）` };
    }
  }
}

/**
 * ④ 雲端上已經有新同步的資料時，用填的主密碼解開其中一個同步檔（F10 ②）。
 * 主密碼解不開：和雲端上新同步的資料用的不一樣（例如關閉新同步期間改了主密碼）
 */
export const ENABLE_NEW_SYNC_MASTER_WRONG =
  '主密碼和雲端上新同步的資料用的不一樣，所以現在不能啟用（雲端上的同步資料和手機，用的都是以前開新同步時的主密碼）。\n' +
  '請在下面的「資料加密主密碼」改回以前開新同步時用的那一個，再從「測試連線」重新做一次。' +
  '改回去之後，如果「檢查主密碼」說和雲端上的舊備份不一樣，先在下面按一次「上傳到雲端」，再檢查一次。';

/** 雲端上新同步的資料是比較新版本的 LifeSync 存的（資料格式或加密方式這一版看不懂） */
export const ENABLE_NEW_SYNC_TOO_NEW =
  '雲端上新同步的資料是比較新版本的 LifeSync 存的，這一版看不懂，所以現在不能啟用。請先把電腦版的 LifeSync 更新到最新版，再啟用新同步。';

/** 雲端上的同步檔讀不懂（可能另一台正在上傳），沒辦法確認主密碼 */
export const enableNewSyncUncheckedText = (code: string): string =>
  '雲端上已經有新同步的資料，但這次讀不懂下載下來的同步檔（可能另一台裝置正在上傳），所以還沒確認到主密碼。' +
  `請等一下再按一次「檢查雲端」。\n（技術細節：${code}）`;

/** 按「啟用新同步」時，雲端上已經有新同步的資料、這台沒開過：再問一次（預設按取消＝不啟用） */
export const CONFIRM_ENABLE_USE_CLOUD =
  `${CLOUD_HAS_DATA_TEXT}\n\n` +
  '這台目前的資料會先備份一份到 backups 資料夾，然後換成雲端上的那一份。\n' +
  '要找回這台原本的資料：到設定頁「本機完整備份」下面的「進階：只匯入資料檔（.json，不含圖片）」，選那份備份' +
  '（注意：匯入後另一台同步時也會跟著換成那份資料）。\n\n' +
  '確定要啟用新同步嗎？';

/** 按「啟用新同步」時，這台以前開過、雲端上卻是另一組資料：再問一次（預設按取消＝不啟用） */
export const CONFIRM_ENABLE_OTHER_DATA_SET =
  `${CLOUD_OTHER_DATA_SET_TEXT}\n\n` +
  '啟用時這台目前的資料會先備份一份到 backups 資料夾。啟用後第一次同步會先停下來，在「雲端同步」問你要用哪一組：\n' +
  '・用雲端的：這台的資料整個換成雲端上的那一組（換之前會再備份一份）。\n' +
  '・用這台的：雲端上那一組會移到雲端的舊版區保留，之後雲端只用這台這組；正在用那一組的裝置，下次同步時也要重新選擇。\n\n' +
  '確定要啟用新同步嗎？';

// ⑤ 再上傳一次

export const ENABLE_UPLOAD_DONE = '已經上傳到雲端。';

// ⑥ 啟用

export const ENABLE_RUNNING_SNAPSHOT = '正在備份目前的資料……';
export const ENABLE_RUNNING_FLUSH = '正在存檔……';
export const ENABLE_RUNNING_SET = '正在打開新同步……';
export const enableSnapshotFailedText = (reason: string): string =>
  `沒辦法先備份目前的資料，所以這次沒有啟用（新同步還是關著，什麼都沒有改）。\n原因：${reason}`;
/**
 * 拍快照被略過（snapshotBeforeOverwrite 回 skipped）：畫面拿不到主程序「備份目前資料」的功能
 * （electronAPI 裡沒有 snapshotData，例如程式檔案新舊混在一起）。沒有備份就不啟用
 */
export const ENABLE_SNAPSHOT_UNAVAILABLE_TEXT =
  '沒辦法先備份目前的資料，所以這次沒有啟用（新同步還是關著，什麼都沒有改）。\n' +
  '原因：這個 LifeSync 程式裡找不到「備份目前資料」的功能，可能是安裝不完整。請重新安裝 LifeSync 之後再試；一直這樣的話，請回報給開發者。';
export const ENABLE_FLUSH_FAILED_TEXT =
  '目前的修改沒有存好，所以這次沒有啟用（新同步還是關著）。請等畫面上方的存檔錯誤提示消失之後，再按一次「啟用新同步」。';
export const enableSetFailedText = (code: string, error: string): string =>
  `沒有啟用成功，新同步還是關著。可以再按一次「啟用新同步」；一直不行的話，請把下面的技術細節回報給開發者。\n（技術細節：${code}：${error}）`;
export const ENABLE_RELAUNCHING_TEXT = '新同步已經打開，App 正在重新開啟……';
export const ENABLE_NO_RELAUNCH_TEXT = '新同步的設定已經寫好，但 App 沒有自己重新開啟。請把 LifeSync 關掉再打開。';

// ── 用自己的雲端設定開著：「雲端同步」 ───────────────────────────────────────────

/** 啟用進度清單的標題和說明 */
export const ACTIVATION_PROGRESS_HEADING = '啟用的步驟';
export const ACTIVATION_PROGRESS_HINT = '這一頁開著時，步驟會自己一步一步往下做；沒做完就關掉 App 也沒關係，下次打開這一頁會接著做。';
export const ACTIVATION_DONE_HEADING = '啟用的步驟都做完了';
export const ACTIVATION_SHOW_STEPS = '看每一步的紀錄';
export const ACTIVATION_HIDE_STEPS = '收起每一步的紀錄';

/**
 * 換了雲端、啟用的步驟從頭再做（activation.reset）時，步驟清單上面的說明（全部做完就不顯示）。
 * from 是之前那個雲端的網址（沒記到時不說）
 */
export function activationResetText(reset: NonNullable<ActivationRecord['reset']>): string {
  const from = reset.from?.url ? `（之前是 ${reset.from.url}）` : '';
  return (
    `現在的雲端網址或使用者名稱，和上次做這些步驟時的不一樣${from}，所以下面的步驟會對現在這個雲端從頭再做一次。` +
    '之前那個雲端上的檔案不會被動到。'
  );
}

/** 正在做的那一步，下面那一行說明（還沒有這次的結果時） */
export const ACTIVATION_PROBE_WAITING = '第一次同步之前會先做這一步。一直停在這裡的話，請按上面的「立即同步」。';
export const ACTIVATION_PROBE_RESET = '雲端網址或使用者名稱改過了，下一次同步之前會再檢查一次雲端。';
export const ACTIVATION_PROBE_BLOCKED = '檢查雲端沒有通過，原因寫在上面的「最近一次」。改好之後按「立即同步」，會再檢查一次。';
export const ACTIVATION_FIRST_SYNC_WAITING = '檢查雲端通過了，接著是第一次同步，結果會寫在上面的「最近一次」。一直停在這裡的話，請按「立即同步」。';
export const ACTIVATION_GALLERY_PROBE_RUNNING = '正在檢查圖庫……';
export const ACTIVATION_GALLERY_COPY_STARTING = '準備複製舊圖庫……';
export const ACTIVATION_SAVEPOINT_RUNNING = '正在建立存檔點「啟用新同步」……';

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

/** 一步做完的時間（看紀錄時每一步後面的小字） */
export const activationStepTimeText = (at: number | undefined): string => (at ? formatSyncTime(at) : '');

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
