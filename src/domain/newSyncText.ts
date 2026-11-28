// 新同步畫面上的白話文字：同步結果、提醒、擋下的原因、存檔點、欠券。
// 電腦版只在新同步打開時（沙盒加 --new-sync）才會用到；新同步沒開時畫面完全不變。
// 手機（Android App）的設定頁「雲端同步」也用這一份：有不一樣說法的函式多一個 device 參數（SyncTextDevice），
// 不給時是沙盒的說法，和原本逐字一樣。
// 第 6 階段：安裝版的電腦打開新同步（用戶自己的雲端設定）用 device 'desktopUser'，大多和沙盒一樣，
// 只有標題、主密碼解不開、檢查雲端擋下時不一樣；啟用步驟、檢查圖庫、複製舊圖庫的文字在最後面。
// 純函式，不碰 React；tests/newSyncUi.test.tsx、tests/phoneSettings.test.tsx、tests/newSyncActivation.test.ts 有對照。

import type { ActivationStep, GalleryProbeRun, LegacyCopyRun, NotReadyReason } from '../platform/newSyncActivation.ts';
import type { LegacyCopyProgress } from '../platform/legacyGalleryCopy.ts';
import type { BlockReason, SyncOutcome } from '../sync/engine.ts';
import type { SyncNotice } from '../sync/notices.ts';
import { ABSURD_FUTURE_MS, parseHlc } from '../sync/hlc.ts';
import { PRE_RESTORE_SAVEPOINT_NAME as PRE_RESTORE_NAME } from '../sync/savepoints.ts';
import type { RestorePoint } from '../sync/savepoints.ts';

const pad2 = (n: number) => String(n).padStart(2, '0');

/**
 * 文字是給哪裡看的：
 * - sandbox：電腦上測試用的電腦版（沙盒加 --new-sync），預設，和原本的說法一樣
 * - phoneTest：手機測試版（「LifeSync 測試版」，只連電腦上的模擬雲端，設定是建置時內建的）
 * - phoneUser：手機正式版（用戶自己填雲端設定）
 * - desktopUser：安裝版的電腦打開了新同步（第 6 階段，用戶自己的雲端設定）
 */
export type SyncTextDevice = 'sandbox' | 'phoneTest' | 'phoneUser' | 'desktopUser';

const isPhone = (device: SyncTextDevice) => device === 'phoneTest' || device === 'phoneUser';

/** 毫秒 → 「2026/11/24 14:03」（這台電腦的時間）；沒有時間時是「不知道時間」 */
export function formatSyncTime(ms: number | null | undefined): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return '不知道時間';
  const d = new Date(ms);
  return `${d.getFullYear()}/${pad2(d.getMonth() + 1)}/${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

/** 抽卡券是負數時的顯示（例如「欠 2 張」）；不是負數時回傳 null（照原本的方式顯示） */
export function owedTicketsText(tickets: unknown): string | null {
  const n = Number(tickets);
  if (!Number.isFinite(n) || n >= 0) return null;
  return `欠 ${Math.abs(Math.trunc(n))} 張`;
}

/** 欠券時的說明（為什麼會欠） */
export const OWED_TICKETS_NOTE = '兩台裝置同時用了券，或撤銷了已經花掉的券，所以先欠著；之後完成任務拿到的券會先補上欠的。';

/** 開檔時資料檔格式比這版新（A24） */
export const FORMAT_TOO_NEW_LOAD_WARNING =
  '這份資料檔是比較新版本的 LifeSync 存的，這一版看不懂其中的同步資訊。你可以照常查看資料，但這一版不會存檔、也不會同步，以免把它弄壞。請先把 LifeSync 更新到最新版。';

/** 開檔時資料檔裡的同步資訊壞掉了 */
export const INVALID_SYNC_META_WARNING =
  '資料檔裡的同步資訊看起來壞掉了，這次先不同步（資料照常可以看、可以改、會存檔）。';

/** 新同步目前的狀態（設定頁「新同步（測試中）」、手機「雲端同步」最上面那一行） */
export function describeSyncMode(
  mode: 'loading' | 'unconverted' | 'active' | 'unavailable',
  reason: string | null,
  device: SyncTextDevice = 'sandbox',
): string {
  switch (mode) {
    case 'loading':
      return '正在讀取資料……';
    case 'unconverted':
      // 手機不會自己開始一份新的同步資料，只會加入雲端上已經有的那一份（第 2 階段計畫修訂 B5）
      return isPhone(device) ? '還沒加入雲端上的資料' : '還沒開始（第一次同步時會自動開始）';
    case 'active':
      return '已開啟';
    default:
      if (reason === 'formatTooNew') return '暫停中：資料檔是比較新版本的程式存的，這一版看不懂';
      if (reason === 'invalidMeta') return '暫停中：資料檔裡的同步資訊壞了';
      return '暫停中：資料沒有讀進來';
  }
}

/** 手機還沒加入雲端上的資料時（狀態那一行下面的說明）：同步成功時會發生什麼事 */
export const PHONE_UNCONVERTED_HINT =
  '第一次同步成功時，這台會加入雲端上的資料：這台目前的資料會換成雲端上的（換之前會先另外備份一份）。';

/**
 * 雲端還沒有資料、這台只能加入（手機，引擎的 allowConvert: false）時的說明：手機測試版的說法。
 * 手機不會自己開始一份新的同步資料，要等電腦先放一份上雲端。測試版連的是電腦上的模擬雲端，
 * 要先在電腦上測試用的電腦版（沙盒加 --new-sync，設定頁有「新同步（測試中）」）同步一次。
 */
export const CLOUD_EMPTY_TEXT =
  '雲端上還沒有任何資料，這次先不同步（手機上的資料不會傳上去）。手機不會自己開一份新的資料，只會加入電腦已經放上雲端的那一份。\n' +
  '請先在電腦上打開測試用的電腦版（設定頁有「新同步（測試中）」的那一個），按一次「立即同步」；同步完成後，再回到手機按「立即同步」。';

/** 同上，手機正式版的說法：電腦版要先在「雲端」卡片打開「自動同步」（階段 6 的電腦版才有這個開關） */
export const PHONE_USER_CLOUD_EMPTY_TEXT =
  '雲端上還沒有 LifeSync 的同步資料，這次先不同步（這台的資料不會傳上去）。這裡不能自己開一份新的資料，只能加入電腦版已經放上雲端的那一份。\n' +
  '請先在電腦版設定頁的「雲端」卡片打開「自動同步」，等它同步完成，再回來按「立即同步」。如果電腦版已經在同步了，請確認這裡填的雲端網址和帳號跟電腦版一樣。';

/** 擋下同步的原因 */
export function describeBlockReason(reason: BlockReason, conversionCode?: string, device: SyncTextDevice = 'sandbox'): string {
  switch (reason) {
    case 'localUnavailable':
      return '這台目前不能同步（資料檔的同步資訊有問題，或是比較新版本的程式存的）。';
    case 'differentDataSet':
      // 手機只能用雲端的那組（沒有「用這台的」）
      return isPhone(device)
        ? '雲端上有另一組資料，和這台的不是同一組。要先在下面按「用雲端的」，才能繼續同步。'
        : '雲端上有另一組資料，和這台的不是同一組。要先在下面選用哪一組，才能繼續同步。';
    case 'wrongPassword':
      // 測試版的主密碼是建置時內建的：解不開多半是電腦上的測試用設定重新產生過，要重新建置（plan D6）
      if (device === 'phoneTest') {
        return '雲端上的資料用這個測試版內建的主密碼解不開，可能是電腦上的測試用雲端設定換過了。請在電腦上用 npm run android:apk 重新建置，再重新安裝這個 App。';
      }
      if (device === 'phoneUser') {
        return '雲端上的資料用這台存的主密碼解不開。請在下面的「雲端設定」重新輸入主密碼（要和你其他裝置用的一樣），再按「儲存並同步」。';
      }
      if (device === 'desktopUser') return DESKTOP_USER_WRONG_PASSWORD_TEXT;
      return '雲端上的資料用這台的主密碼解不開。請確認這台的主密碼和另一台一樣。';
    case 'cloudUnreadable':
      return '雲端上有檔案讀不出來（可能壞掉，或另一台還在上傳），這次先不同步，等一下會再試。';
    case 'formatTooNew':
      return '雲端上的資料是比較新版本的 LifeSync 寫的，這一版看不懂。請先把這台的 LifeSync 更新到最新版。';
    case 'conversionFailed':
      return `這台的資料有地方要先整理，才能開始${device === 'desktopUser' ? '自動同步' : '新同步'}${conversionCode ? `（代號：${conversionCode}）` : ''}。`;
    case 'adoptDeclined':
      return '這次沒有換上雲端的資料。';
    case 'busy':
      return '你一直在修改資料，同步先等一下，稍後會再試。';
    case 'commitFailed':
      return `同步後的資料沒能存進這台，所以這次沒有上傳。請看畫面上方的存檔錯誤。`;
    case 'cloudBusy':
      return '另一台裝置正在上傳它的第一份資料，等一下再試。';
    case 'cloudEmpty':
      return device === 'phoneUser' ? PHONE_USER_CLOUD_EMPTY_TEXT : CLOUD_EMPTY_TEXT;
    default:
      return '這次同步被擋下來了。';
  }
}

/** 找回「加入前備份」的地方（設定頁「本機完整備份」區塊裡的連結文字，SettingsView.tsx） */
const IMPORT_JSON_ENTRY = '設定頁「本機完整備份」下面的「進階：只匯入資料檔（.json，不含圖片）」';

/**
 * 加入雲端那組資料之後的說明：這台原本的資料備份在哪、怎麼找回來。
 * backupPath 是加入前拍的快照（backups 資料夾裡的檔）；不知道路徑時只說在 backups 資料夾。
 */
export function joinedText(backupPath: string | null | undefined): string {
  const where = backupPath ? `這台原本的資料先備份到：\n${backupPath}` : '這台原本的資料先備份到程式資料夾裡的 backups 資料夾。';
  return (
    '已經加入雲端上的資料，這台現在和另一台用同一份資料。\n' +
    `${where}\n` +
    `要找回原本的資料：到${IMPORT_JSON_ENTRY}，選這個檔（注意：匯入後另一台同步時也會跟著換成那份資料）。` +
    'backups 資料夾只保留最近 10 份這種備份，想長期留著請另外複製一份。'
  );
}

/**
 * 手機加入雲端那組資料之後的說明。加入前的快照存在 App 裡面（backups 資料夾），手機上還沒有打開它的方法
 * （要等階段 5 的匯出），所以不提路徑、也不叫用戶去匯入檔案（plan 風險 6）
 */
export const PHONE_JOINED_TEXT =
  '已經加入雲端上的資料，這台現在和另一台用同一份資料。\n' +
  '這台原本的資料先另外備份了一份（存在 App 裡面；目前還不能在 App 裡打開它，之後的版本會加上匯出的方法）。';

const PHONE_OFFLINE_TEXT = '連不上雲端，等連得上時會再同步。這台的修改都有存起來。';

/** 手機測試版連不上時補一句：模擬雲端在電腦上，電腦沒開著它就連不上（手機版計畫） */
export const PHONE_TEST_CLOUD_NOTE = '\n測試版只會連到電腦上的模擬雲端，電腦沒開著模擬雲端時連不上是正常的。';

/** 一般同步成功時說這次做了什麼：拿到另一台的變動（changed）、把這台的資料傳上雲端（stats.uploaded） */
function syncedText(outcome: Extract<SyncOutcome, { status: 'synced' }>): string {
  const uploaded = outcome.stats?.uploaded === true;
  let text: string;
  if (outcome.changed && uploaded) text = '同步完成：已拿到另一台的變動，這台目前的資料也傳上雲端了。';
  else if (outcome.changed) text = '同步完成：已拿到另一台的變動。';
  else if (uploaded) text = '同步完成：已把這台的變動傳上雲端。';
  else text = '同步完成：沒有新的變動。';
  const savepoints = outcome.stats?.savepointsUploaded ?? 0;
  if (savepoints > 0) text += `之前沒傳上去的 ${savepoints} 個存檔點也補傳了。`;
  return text;
}

/**
 * 一次同步的結果，給畫面顯示的一句話和顏色。
 * joinBackupPath：加入雲端那組資料前拍的快照路徑（DesktopSyncStatus.joinBackupPath），加入時用來說備份在哪
 */
export function describeSyncOutcome(
  outcome: SyncOutcome,
  { joinBackupPath = null, device = 'sandbox' }: { joinBackupPath?: string | null; device?: SyncTextDevice } = {},
): { tone: 'ok' | 'warning' | 'error'; text: string } {
  switch (outcome.status) {
    case 'synced':
      if (outcome.started === 'convert') return { tone: 'ok', text: device === 'desktopUser' ? '已經開始自動同步，這台的資料已經上傳到雲端。' : '已經開始新同步，這台的資料已經上傳到雲端。' };
      if (outcome.started === 'join') return { tone: 'ok', text: isPhone(device) ? PHONE_JOINED_TEXT : joinedText(joinBackupPath) };
      return { tone: 'ok', text: syncedText(outcome) };
    case 'blocked':
      return { tone: 'warning', text: describeBlockReason(outcome.reason, outcome.conversionCode, device) };
    case 'offline':
      if (device === 'phoneTest') return { tone: 'warning', text: `${PHONE_OFFLINE_TEXT}${PHONE_TEST_CLOUD_NOTE}` };
      if (device === 'phoneUser') return { tone: 'warning', text: PHONE_OFFLINE_TEXT };
      return { tone: 'warning', text: '連不上雲端，等連得上時會再同步。這台的修改都有存起來。' };
    default: {
      // 第 6 階段：第一次同步前的檢查雲端沒通過（S6）
      if (device === 'desktopUser' && outcome.step === 'probe') return { tone: 'error', text: probeFailureText(outcome.code, outcome.message) };
      const detail = `（技術細節：${outcome.step}／${outcome.code}：${outcome.message}）`;
      // 帳號密碼不對：再試幾次也不會好，要用戶自己去改，所以不說「等一下會再試」
      if (outcome.code === 'AUTH_FAILED') {
        return {
          tone: 'error',
          text: `雲端不讓這個帳號登入：使用者名稱或應用程式密碼不對（應用程式密碼不是你的登入密碼）。請在「雲端設定」重新填一次，修好之前不會同步。${detail}`,
        };
      }
      return { tone: 'error', text: `同步時發生錯誤，等一下會再試。${detail}` };
    }
  }
}

/** 位元組 → MB（取到小數一位，整數時不帶小數） */
const megabytes = (bytes: number) => String(Math.round((bytes / (1024 * 1024)) * 10) / 10);

/** 一則同步提醒的白話說明 */
export function describeNotice(notice: SyncNotice): string {
  switch (notice.kind) {
    case 'keptAfterRemoteDelete':
      return `另一台裝置刪掉了${notice.title ? `「${notice.title}」` : '一筆資料'}，但這台在那之後還改過它，所以先保留下來。不需要的話可以再刪一次。`;
    case 'duplicateCompletion':
      return `同一個任務${notice.date ? `在 ${notice.date} ` : ''}被兩台裝置各完成了一次，兩筆紀錄都留著。如果其實只做了一次，可以在多的那一筆按「撤銷這一筆」。`;
    case 'goalsOverLimit':
      return `有一個維度的目標太多了（共 ${notice.count} 個），請刪掉一些。`;
    case 'clockSkew': {
      const minutes = Math.round(Math.abs(notice.offsetMs) / 60000);
      return `這台的時間和雲端差了大約 ${minutes} 分鐘，請檢查這台的時間設定。同步還是會照常進行。`;
    }
    case 'absurdClockFile': {
      // 那台的同步時鐘只會往前走：時間被調到未來存過一次檔，之後就算改回正確時間，它的檔案仍標著未來的時間，
      // 要等這台的時間追到「那個時間減一年」（ABSURD_FUTURE_MS）才會被採用。只叫用戶檢查時間設定會讓人以為改好就沒事
      const parts = parseHlc(notice.clock);
      const acceptedFrom = parts ? formatSyncTime(parts.ms - ABSURD_FUTURE_MS).slice(0, 10) : null;
      return '雲端上有一台裝置的檔案時間不合理（在很遠的未來），這次先不採用它。請檢查那台裝置的時間設定。'
        + (acceptedFrom
          ? `如果那台的時間曾經被調到未來、後來才改回來，改回來也不會馬上恢復：那台的修改大約要到 ${acceptedFrom} 以後才會同步到這台（在那之前兩邊的資料都各自留著，不會不見）。`
          : '');
    }
    case 'undecryptableFile':
      return notice.code === 'LSYNC_WRONG_PASSWORD'
        ? '雲端上有一份檔案用這台的主密碼解不開，這次先略過。請確認每台裝置的主密碼都一樣。'
        : '雲端上有一份檔案讀不出來（可能壞掉，或還在上傳），這次先略過。';
    case 'formatTooNewFile':
      return '雲端上有一份檔案是比較新版本的 LifeSync 寫的，這一版看不懂，先略過。請把這台的 LifeSync 更新到最新版。';
    case 'differentDataSet':
      return '雲端上有另一組資料，和這台的不是同一組。';
    case 'regressionRotated':
      return '這台的同步身分換了一個新的（可能是資料檔被換成舊的，或是從別台複製過來）。資料不會因此不見。';
    case 'fileTooLarge':
      return `雲端上有一台裝置的同步檔太大（超過 ${megabytes(notice.limit)} MB），這次先略過它，其他的照常同步。請檢查那台裝置的資料是不是突然變得很大。`;
    case 'uploadLarge':
      return `這台的同步檔已經有 ${megabytes(notice.size)} MB，比平常大很多；超過 ${megabytes(notice.limit)} MB 後其他裝置會讀不到。請檢查資料是不是突然變得很大。`;
    default:
      return '同步時有一件事要注意。';
  }
}

/** 同一種提醒只留一則（例如好幾個檔案都是另一組資料） */
export function noticeLines(notices: readonly SyncNotice[]): string[] {
  return [...new Set(notices.map((n) => describeNotice(n)))];
}

// ── 重複完成（撤銷其中一筆）──────────────────────────────────────────────────

/** 重複完成清單上面的說明；title 是任務名稱，date 是每日、每週任務重複的那一天 */
export function duplicateCompletionHeading(title: string, date?: string): string {
  return (
    `「${title}」${date ? `在 ${date} ` : ''}被兩台裝置各完成了一次，兩筆紀錄都留著。` +
    '如果其實只做了一次，在多的那一筆按「撤銷這一筆」，會刪掉那筆紀錄，並把它多給的券和次數扣回來。'
  );
}

/** 一筆紀錄是哪台完成的 */
export function recordOriginText(origin: 'this' | 'other' | null): string | null {
  if (origin === 'this') return '這台完成的';
  if (origin === 'other') return '另一台裝置完成的';
  return null;
}

/** 「撤銷這一筆」前的確認 */
export function confirmRevertDuplicateMessage(info: {
  title: string;
  /** 完成時間（毫秒）；不知道時是 null */
  time: number | null;
  origin: 'this' | 'other' | null;
  /** 會扣回幾張券（那筆紀錄記的張數） */
  tickets: number;
  /** 任務有完成次數（每日、每週、隨時挑戰），撤銷後會減 1 */
  countsCompletion: boolean;
  /** 撤銷後持有的券（負數表示欠券） */
  ticketsAfter: number;
}): string {
  const origin = recordOriginText(info.origin);
  const head = `確定要撤銷這一筆嗎？\n「${info.title}」${formatSyncTime(info.time)}${origin ? `（${origin}）` : ''}`;
  const effects = ['刪掉這筆完成紀錄'];
  if (info.tickets > 0) effects.push(`扣回它給的 ${info.tickets} 張抽卡券`);
  if (info.countsCompletion) effects.push('完成次數減 1');
  const lines = [`會${effects.join('、')}。`];
  if (info.tickets <= 0) lines.push('這筆沒有給券，所以不會扣券。');
  else if (info.ticketsAfter < 0) lines.push(`券不夠扣，扣完會先欠 ${Math.abs(info.ticketsAfter)} 張，之後拿到的券會先補上。`);
  lines.push('任務本身不會變（另一筆紀錄還在）。另一台裝置下次同步時也會跟著撤銷。');
  return `${head}\n\n${lines.join('\n')}`;
}

// ── 存檔點 ──────────────────────────────────────────────────────────────────

/** 還原清單的四種（清單照這個順序分組：手動 → 還原前自動存的 → 雲端舊版 → 舊的整份雲端備份） */
export type RestorePointGroup = 'manual' | 'auto' | 'version' | 'legacy';

export const RESTORE_GROUP_ORDER: readonly RestorePointGroup[] = ['manual', 'auto', 'version', 'legacy'];

/** 每一種的名稱和一句說明（清單上每組的標題） */
export const RESTORE_GROUP_TEXT: Record<RestorePointGroup, { heading: string; hint: string }> = {
  manual: { heading: '你建立的存檔點', hint: '你按「建立存檔點」存下來的。' },
  auto: { heading: '還原前自動存的', hint: '每次讀回之前自動存的，讀回錯了可以用它回到讀回前的樣子。只留最新 5 個。' },
  version: { heading: '雲端自動保留的舊版', hint: '同步時雲端自動留下的較早資料，太舊的會自動清掉。' },
  legacy: { heading: '舊的整份雲端備份', hint: '以前在設定頁按「上傳到雲端」存的那一份。' },
};

/** 清單上的一項屬於哪一種 */
export function restorePointGroup(point: RestorePoint): RestorePointGroup {
  if (point.type === 'savepoint') return point.kind === 'auto' ? 'auto' : 'manual';
  return point.type;
}

/** 毫秒 → 「2026/11/24 14:03:27」（這台電腦的時間，帶秒；雲端舊版同一分鐘可能有好幾份） */
function formatSyncTimeWithSeconds(ms: number): string {
  const d = new Date(ms);
  return `${formatSyncTime(ms)}:${pad2(d.getSeconds())}`;
}

/** 清單上一項的時間（這台電腦的時間）；舊的整份雲端備份不知道時間時是 null */
export function restorePointTimeText(point: RestorePoint): string | null {
  if (point.type === 'legacy') return point.time === null ? null : formatSyncTime(point.time);
  if (point.type === 'version') return formatSyncTimeWithSeconds(point.time);
  return formatSyncTime(point.time);
}

/** 存檔點的名稱（你建立的存檔點用；沒取名、讀不到名稱時有說明） */
export function restorePointTitle(point: RestorePoint): string {
  if (point.type === 'legacy') return point.label;
  if (point.type === 'version') return RESTORE_GROUP_TEXT.version.heading;
  if (point.kind === 'auto') return point.name && point.name !== PRE_RESTORE_NAME ? `${RESTORE_GROUP_TEXT.auto.heading}（${point.name}）` : RESTORE_GROUP_TEXT.auto.heading;
  if (!point.nameKnown) return '（讀不到名稱）';
  return point.name ? point.name : '（沒有取名）';
}

/** 打開自動同步時建的那個存檔點，存在資料裡的名稱（src/platform/newSyncActivation.ts 的 ACTIVATION_SAVEPOINT_NAME；tests/newSyncActivation.test.ts 對照兩邊一樣） */
export const ACTIVATION_SAVEPOINT_STORED_NAME = '啟用新同步';
/** 電腦版畫面上顯示的名稱 */
export const ACTIVATION_SAVEPOINT_DISPLAY_NAME = '啟用自動同步';

/**
 * 電腦版（desktopUser）顯示存檔點時：名稱是「啟用新同步」的，畫面上叫「啟用自動同步」。
 * 只換畫面上的名稱，存在資料和雲端的名稱不變（手機看到的還是原本的名稱）；其他存檔點原樣回傳
 */
export function desktopUserSavepointName(point: RestorePoint): RestorePoint {
  return point.type === 'savepoint' && point.name === ACTIVATION_SAVEPOINT_STORED_NAME ? { ...point, name: ACTIVATION_SAVEPOINT_DISPLAY_NAME } : point;
}

/**
 * 清單上一列：主要的一行（你建立的存檔點是名稱、其他是時間）和補充說明。
 * 「這台建立的／另一台建立的」只在你建立的存檔點上標（自動存的、雲端舊版不是誰「建立」的）。
 */
export function restorePointRow(point: RestorePoint, thisDeviceId: string | null): { title: string; details: string[] } {
  const time = restorePointTimeText(point);
  if (point.type === 'legacy') return { title: point.label, details: time ? [time] : [] };
  if (point.type === 'version') return { title: time as string, details: [] };
  const details: string[] = [];
  let title: string;
  if (point.kind === 'manual') {
    title = restorePointTitle(point);
    details.push(time as string);
    details.push(thisDeviceId && point.deviceId === thisDeviceId ? '這台建立的' : '另一台建立的');
  } else {
    title = time as string;
    if (point.name && point.name !== PRE_RESTORE_NAME) details.push(point.name);
  }
  if (point.pending) details.push('還沒上傳到雲端');
  if (point.onlyThisDevice) details.push('建立時沒連上雲端，只有建立那台的資料');
  if (point.unreadable) details.push(point.unreadable === 'LSYNC_WRONG_PASSWORD' ? '主密碼不對，打不開' : '打不開');
  return { title, details };
}

/** 把還原清單照種類分組（每組裡保持原本的順序：新的在前） */
export function groupRestorePoints(points: readonly RestorePoint[]): { group: RestorePointGroup; points: RestorePoint[] }[] {
  return RESTORE_GROUP_ORDER.map((group) => ({ group, points: points.filter((p) => restorePointGroup(p) === group) })).filter(
    (g) => g.points.length > 0,
  );
}

/** 確認文字裡怎麼稱呼這一項，例如「你建立的存檔點「整理前」（2026/11/24 14:03）」 */
export function describeRestorePoint(point: RestorePoint): string {
  const time = restorePointTimeText(point);
  const group = RESTORE_GROUP_TEXT[restorePointGroup(point)].heading;
  if (point.type === 'legacy') return `${group}（${point.label}${time ? `，${time}` : ''}）`;
  if (point.type === 'version') return `${group}（${time}）`;
  if (point.kind === 'auto') return `${group}存檔點（${time}）`;
  if (!point.nameKnown) return `${group}（${time}，讀不到名稱）`;
  return point.name ? `${group}「${point.name}」（${time}）` : `${group}（${time}，沒有取名）`;
}

/** 讀回存檔點（或舊版、舊的雲端備份）前的確認 */
export function confirmRestorePointMessage(point: RestorePoint): string {
  return (
    `確定要讀回${describeRestorePoint(point)}嗎？\n\n` +
    '兩台裝置都會回到那個時候的資料：在那之後兩邊做的修改都會被復原。\n' +
    '另一台還沒同步上來的新紀錄會保留。\n\n' +
    '讀回前會自動先存一個「還原前自動存的」存檔點，萬一按錯可以再讀回來。'
  );
}

/**
 * 讀回成功後的說明：萬一讀錯了怎麼回去；snapshotPath 是讀回前拍的快照（backups 資料夾裡的檔）。
 * 手機上那份快照存在 App 裡面、用戶找不到，不寫路徑
 */
export function restoredText(snapshotPath: string | null, device: SyncTextDevice = 'sandbox'): string {
  const snapshotNote = !snapshotPath ? '' : isPhone(device) ? '\n讀回前的資料也另外備份了一份。' : `\n讀回前的資料也另外備份到：\n${snapshotPath}`;
  return (
    '已經讀回。另一台裝置下次同步時也會回到這份資料。\n' +
    `萬一讀錯了：在下面清單的「${RESTORE_GROUP_TEXT.auto.heading}」讀回最新的那一個，就會回到讀回前的樣子。` +
    snapshotNote
  );
}

/** 刪除存檔點前的確認 */
export function confirmDeleteSavepointMessage(point: RestorePoint): string {
  return `確定要刪除${describeRestorePoint(point)}嗎？\n\n這台和雲端上的這個存檔點都會刪掉，刪除後無法復原。`;
}

/** 手動存檔點滿了，選一個覆蓋 */
export function confirmReplaceSavepointMessage(point: RestorePoint, newName: string | null): string {
  return (
    `確定要用新的存檔點${newName ? `「${newName}」` : ''}取代${describeRestorePoint(point)}嗎？\n\n` +
    '被取代的那個存檔點會刪掉，無法復原。'
  );
}

export const SAVEPOINTS_FULL_TEXT = '手動存檔點已經有 20 個，滿了。請在下面選一個要被新的取代，或先刪掉一個。';

// ── 另一組資料 ──────────────────────────────────────────────────────────────

export const CONFIRM_USE_CLOUD_SET =
  '確定要改用雲端上的那組資料嗎？\n\n' +
  '這台目前的資料會先備份一份（程式資料夾裡的 backups 資料夾），然後整個換成雲端那組。\n' +
  '這台原本那組在雲端上的檔案會移到舊版區保留，不會直接刪掉。';

/** 手機版的「用雲端的」確認（手機只能選這個；備份存在 App 裡面） */
export const PHONE_CONFIRM_USE_CLOUD_SET =
  '確定要改用雲端上的那組資料嗎？\n\n' +
  '這台目前的資料會先備份一份，然後整個換成雲端那組。\n' +
  '這台原本那組在雲端上的檔案會移到舊版區保留，不會直接刪掉。';

/** 選了「用這台的」之後 */
export const KEPT_LOCAL_SET_TEXT = '已保留這台的資料。雲端上另一組資料已經移到舊版區保留，之後雲端只用這台這組。';

export const CONFIRM_USE_LOCAL_SET =
  '確定要保留這台的資料嗎？\n\n' +
  '雲端上另一組資料會移到舊版區保留（不會直接刪掉），之後雲端只用這台這組。\n' +
  '正在用另一組資料的裝置，下次同步時也要重新選擇。';

// ── 載入最近備份：備份是開始新同步之前存的 ──────────────────────────────────

export const OLD_BACKUP_WHOLE_RESTORE_CONFIRM =
  '找到的備份是開始新同步之前存的，要怎麼用它？\n\n' +
  '按「確定」：兩台裝置都回到這份備份的內容。在那之後兩邊做的修改（包括另一台的）都會被復原。\n\n' +
  '按「取消」：另一台不受影響，這台改用雲端上目前的資料。這份備份的內容會先另外存一份，之後還找得回來。\n\n' +
  '雲端上還沒有資料時，兩個選擇的結果一樣。';

/** 同上，安裝版電腦的說法：用戶看到的名稱是「自動同步」 */
export const DESKTOP_USER_OLD_BACKUP_WHOLE_RESTORE_CONFIRM = OLD_BACKUP_WHOLE_RESTORE_CONFIRM.replace('開始新同步之前存的', '開始自動同步之前存的');

/**
 * 同上，手機版的說法（第 2 階段計畫修訂 B17）：手機沒有「新同步」和舊方式之分，備份沒有同步資訊＝加入雲端同步之前存的。
 * 手機不會自己開始一份新的同步資料，雲端是空的時要等電腦版先放一份上去
 */
export const PHONE_OLD_BACKUP_WHOLE_RESTORE_CONFIRM =
  '找到的備份是這台加入雲端同步之前存的，要怎麼用它？\n\n' +
  '按「確定」：所有裝置都回到這份備份的內容。在那之後各裝置做的修改都會被復原。\n\n' +
  '按「取消」：其他裝置不受影響，這台改用雲端上目前的資料。這份備份的內容會先另外存一份。\n\n' +
  '雲端上還沒有資料時，要等電腦版開始同步之後，這台才會照你的選擇處理。';

/** 「載入最近備份」找到沒有同步資訊的備份時的確認（手機、電腦說法不同） */
export const oldBackupWholeRestoreConfirm = (device: SyncTextDevice = 'sandbox'): string =>
  isPhone(device) ? PHONE_OLD_BACKUP_WHOLE_RESTORE_CONFIRM : device === 'desktopUser' ? DESKTOP_USER_OLD_BACKUP_WHOLE_RESTORE_CONFIRM : OLD_BACKUP_WHOLE_RESTORE_CONFIRM;

// ── 整份還原（完整備份、匯入 JSON、舊的雲端備份）在新同步打開時的補充 ─────────

export const WHOLE_RESTORE_SYNC_NOTE =
  '新同步已經打開：還原之後，另一台裝置同步時也會跟著回到這份資料，在那之後兩邊做的修改都會被復原（另一台還沒同步上來的新紀錄會保留）。';

/** 安裝版電腦的說法：用戶看到的名稱是「自動同步」 */
export const DESKTOP_USER_WHOLE_RESTORE_SYNC_NOTE = WHOLE_RESTORE_SYNC_NOTE.replace('新同步已經打開', '自動同步已經打開');

/** 手機版的說法：手機的同步一直都是開著的，不用說「新同步已經打開」 */
export const PHONE_WHOLE_RESTORE_SYNC_NOTE =
  '還原之後，另一台裝置同步時也會跟著回到這份資料，在那之後兩邊做的修改都會被復原（另一台還沒同步上來的新紀錄會保留）。';

/** 在原本的確認文字後面加上新同步的說明 */
export const withWholeRestoreSyncNote = (message: string, device: SyncTextDevice = 'sandbox'): string =>
  `${message}\n\n${isPhone(device) ? PHONE_WHOLE_RESTORE_SYNC_NOTE : device === 'desktopUser' ? DESKTOP_USER_WHOLE_RESTORE_SYNC_NOTE : WHOLE_RESTORE_SYNC_NOTE}`;

// ── 手機的雲端設定讀不到（src/platform/phoneSyncApi.ts 的 configError；手機的面板用 phoneConfigErrorText 顯示）──

/** 測試版建置時沒帶到測試用的雲端設定（NO_CLOUD_CONFIG） */
export const PHONE_TEST_CONFIG_MISSING_TEXT =
  '這個測試版建置時沒有帶到測試用的雲端設定。請在電腦上用 npm run android:apk 重新建置、重新安裝這個 App。';

/** 正式版還沒填雲端設定（NO_CLOUD_CONFIG） */
export const PHONE_USER_CONFIG_MISSING_TEXT = '還沒設定雲端。請在下面填好雲端網址、帳號、應用程式密碼和主密碼。';

/** 正式版存的雲端設定讀不出來（CLOUD_CONFIG_UNREADABLE） */
export const PHONE_USER_CONFIG_UNREADABLE_TEXT = '這台存的雲端設定讀不出來了（可能是這台的安全金鑰換掉了）。請重新輸入一次雲端設定。';

// ── 手機的「雲端同步」區塊（設定頁；NewSyncPanel 的 variant 'phone'、PhoneCloudSettings.tsx）──────────

export const PHONE_PANEL_TITLE = '雲端同步';

/** 測試版的標籤（正式版沒有） */
export const PHONE_TEST_BADGE = '測試版：連到電腦上的模擬雲端';

/** 什麼時候會自動同步（手機版計畫「同步會怎麼運作」） */
export const PHONE_AUTO_SYNC_HINT = '打開 App、切回 App、改完資料過 30 秒，以及離開 App 時，都會自動同步。';

/** 雲端上有另一組資料：手機只能改用雲端那組（沒有「用這台的」，plan D11） */
export const PHONE_CONFLICT_TEXT =
  '雲端上有另一組資料，和這台的不是同一組。這裡只能改用雲端上的那組：按「用雲端的」之後，這台目前的資料會先備份一份，再整個換成雲端那組。';

/** 還沒加入雲端上的資料時按「建立存檔點」 */
export const PHONE_SAVEPOINT_UNAVAILABLE_TEXT = '現在還不能建立存檔點：要先和雲端同步成功一次（先按「立即同步」）。';

/** 雲端設定讀不到（configError 已經是完整的一句話，見 phoneSyncApi.ts） */
export const phoneConfigErrorText = (configError: string): string => `沒辦法同步：${configError}`;

/** 手機的同步控制器沒建起來（phoneSync.ts 的 getPhoneSyncStartupError()） */
export const phoneSyncStartupErrorText = (error: string): string =>
  `雲端同步沒有啟動，這次不會同步。請把 App 完全關掉（從最近使用的 App 畫面滑掉）再打開一次。\n（技術細節：${error}）`;

export const PHONE_SYNC_STARTING_TEXT = '正在準備雲端同步……';

// 雲端設定（PhoneCloudSettings.tsx）

export const PHONE_CLOUD_SETTINGS_HEADING = '雲端設定';

/** 測試版：設定是建置時內建的，只能看 */
export const PHONE_TEST_CLOUD_INTRO =
  '這個測試版只會連到電腦上的模擬雲端。網址、帳號、密碼和主密碼都是建置時放進來的測試用設定，不能修改。';

/** 測試版：密碼和主密碼那一列 */
export const PHONE_TEST_CLOUD_SECRETS = '已內建（測試用，不顯示）';

/** 正式版：密碼存在哪裡、主密碼為什麼重要（一句話） */
export const PHONE_SECRETS_NOTE =
  '網址、帳號和兩組密碼只加密存在這台的安全儲存區，不會放進備份；主密碼是用來把資料加密後才放上雲端的，忘記的話雲端上的資料就再也打不開，請另外記好。';

export const PHONE_URL_HINT = '和你其他裝置填的一樣，例如 Koofr 是 https://app.koofr.net/dav/Koofr。';
export const PHONE_PASSWORD_HINT = '到雲端服務網站的設定裡，建立一組給 LifeSync 用的「應用程式密碼」（不是你的登入密碼）。';
export const PHONE_MASTER_HINT = '要和你其他裝置用的主密碼一樣。';
/** 已經存了密碼時，密碼欄的提示文字（不會把存的密碼顯示出來） */
export const PHONE_SAVED_SECRET_PLACEHOLDER = '已經存好了，不改的話留空';

/** 測試連線成功 */
export function phoneConnectionOkText(folderExists: boolean, device: SyncTextDevice): string {
  if (folderExists) return '連線成功，雲端上已經有 LifeSync 的資料夾。';
  if (device === 'phoneTest') {
    return '連線成功，但模擬雲端上還沒有 LifeSync 的資料。要先在電腦上測試用的電腦版按一次「立即同步」，手機才能加入。';
  }
  return '連線成功，但雲端上還沒有 LifeSync 的資料夾。要等電腦版打開「自動同步」、放一份資料上去，這裡才能加入；如果電腦版已經在同步了，請確認網址和使用者名稱跟電腦版一樣。';
}

/** 雲端連線、存設定失敗的白話說明（代號來自 phoneSync.ts 的 phoneCloud：WebDav 外掛、雲端設定外掛） */
const PHONE_CLOUD_ERROR_REASONS: Record<string, string> = {
  AUTH_FAILED: '使用者名稱或應用程式密碼不對，請再確認一次（應用程式密碼不是你的登入密碼）。',
  FORBIDDEN: '雲端拒絕了這個帳號，請確認這個帳號可以用 WebDAV 連線。',
  NETWORK: '連不上伺服器，請檢查網址和網路。',
  TIMEOUT: '伺服器太久沒有回應，請檢查網路，或等一下再試。',
  TLS_ERROR: '伺服器的安全憑證有問題，連線被擋下來了。請確認網址有沒有打錯。',
  HOST_NOT_ALLOWED: '這個版本是測試用的，只准連到電腦上的測試伺服器，不能連這個網址。',
  CLEARTEXT_NOT_ALLOWED: '這個網址是 http:// 開頭、連線沒有加密，不能用。請改用 https:// 開頭的網址。',
  REDIRECT: '伺服器要求轉到別的網址，請確認網址有沒有打完整（例如 Koofr 是 https://app.koofr.net/dav/Koofr）。',
  HTTP_ERROR: '雲端伺服器回了錯誤，請確認這是 WebDAV 的網址，或等一下再試。',
  SERVER_ERROR: '雲端伺服器回了錯誤，請確認這是 WebDAV 的網址，或等一下再試。',
  BAD_RESPONSE: '雲端伺服器的回應看不懂，請確認這是 WebDAV 的網址。',
  RATE_LIMITED: '雲端暫時拒絕太頻繁的連線，請等幾分鐘再試。',
  INVALID_ARGUMENT: '填的內容格式不對：網址要是 https:// 或 http:// 開頭、前後不能有空白，也不能把帳號密碼寫在網址裡。',
  KEYSTORE_ERROR: '這台的安全儲存區出了問題，這次沒存成。請再試一次；一直不行的話，把這台重新開機後再試。',
  NO_SPACE: '這台的空間不夠，這次沒存成（原本的設定不受影響）。',
  IO_ERROR: '存設定時出了問題，這次沒存成（原本的設定不受影響）。請再試一次。',
};

/** 錯誤訊息本身就是給用戶看的白話（phoneCloud、phoneSyncApi.ts 寫好的），原樣顯示 */
const PHONE_CLOUD_PLAIN_CODES: ReadonlySet<string> = new Set([
  'PASSWORD_REQUIRED',
  'MASTER_PASSWORD_REQUIRED',
  'NO_CLOUD_CONFIG',
  'CLOUD_CONFIG_UNREADABLE',
  'BAD_TEST_CONFIG',
]);

/** 測試連線、儲存失敗時的說明：白話原因在前，原本的訊息接在後面當技術細節 */
export function phoneCloudFailureText(failure: { code: string; error: string }, device: SyncTextDevice): string {
  if (PHONE_CLOUD_PLAIN_CODES.has(failure.code)) return failure.error;
  const reason = PHONE_CLOUD_ERROR_REASONS[failure.code];
  const detail = `（技術細節：${failure.code}：${failure.error}）`;
  if (!reason) return `沒有成功。\n${detail}`;
  const testNote = device === 'phoneTest' && (failure.code === 'NETWORK' || failure.code === 'TIMEOUT') ? PHONE_TEST_CLOUD_NOTE : '';
  return `${reason}${testNote}\n${detail}`;
}

/** 按「儲存並同步」之後：存好了，接著那次同步的結果（outcome 是 null：還不能同步，例如資料還沒讀完） */
export function phoneCloudSavedText(
  outcome: SyncOutcome | null,
  device: SyncTextDevice,
): { tone: 'ok' | 'warning' | 'error'; text: string } {
  if (!outcome) return { tone: 'warning', text: '已經儲存雲端設定。這次還沒能同步，等一下會自動再試，也可以按上面的「立即同步」。' };
  const result = describeSyncOutcome(outcome, { device });
  return { tone: result.tone, text: `已經儲存雲端設定。${result.text}` };
}

// ── 第 6 階段：安裝版的電腦打開新同步（device 'desktopUser'）─────────────────────────────

/** 主密碼解不開雲端上的同步資料（新同步開著時不能改主密碼，S5） */
export const DESKTOP_USER_WRONG_PASSWORD_TEXT =
  '雲端上的同步資料用這台的主密碼解不開，這次先不同步（這台的資料沒有動）。每台裝置的主密碼要一樣。' +
  '自動同步開著時不能改主密碼：要改的話，請先把「自動同步」關掉，在「雲端設定」改好主密碼，再重新打開。';

/** 雲端設定的欄位（缺哪些時說給用戶聽） */
export type CloudConfigField = 'url' | 'username' | 'password' | 'masterPassword';

const CLOUD_CONFIG_FIELD_NAMES: Record<CloudConfigField, string> = {
  url: '伺服器網址',
  username: '使用者名稱',
  password: '應用程式密碼',
  masterPassword: '資料加密主密碼',
};

/** 雲端設定沒填完整（控制器的 configError；不連雲端） */
export function desktopUserConfigMissingText(missing: readonly CloudConfigField[]): string {
  const names = missing.map((f) => `「${CLOUD_CONFIG_FIELD_NAMES[f]}」`).join('、');
  return `雲端設定還沒填完整（缺少${names}），所以還不能同步。請在下面的「雲端設定」填好。`;
}

/** 檢查雲端沒通過時，看錯誤代號補一句該怎麼做 */
const PROBE_CODE_HINTS: Record<string, string> = {
  AUTH_FAILED: '使用者名稱或應用程式密碼不對（應用程式密碼不是你的登入密碼），請在「雲端設定」重新填一次。',
  FORBIDDEN: '雲端拒絕了這個帳號，請確認這個帳號可以用 WebDAV 連線、而且有寫入的權限。',
  INSUFFICIENT_STORAGE: '雲端的空間不夠了，請先在雲端服務網站清出一些空間。',
  RATE_LIMITED: '雲端暫時拒絕太頻繁的連線，請等幾分鐘再按「立即同步」。',
  SERVER_ERROR: '雲端伺服器回了錯誤，可能是暫時的，請等一下再按「立即同步」。',
  LOCKED: '雲端上的檔案被鎖住了，請等一下再按「立即同步」。',
  UNSUPPORTED_METHOD: '這個雲端不支援自動同步一定要用到的動作，目前沒辦法用自動同步。',
  TLS_ERROR: '伺服器的安全憑證有問題，連線被擋下來了。請確認網址有沒有打錯。',
  HOST_NOT_ALLOWED: '這個版本不准連到這個網址。',
  CLEARTEXT_NOT_ALLOWED: '這個網址是 http:// 開頭、連線沒有加密，不能用。請改用 https:// 開頭的網址。',
};

/** 檢查雲端被擋下時都會說的：什麼都沒動 */
const PROBE_NOTHING_CHANGED = '這台的資料沒有轉換，也還沒有上傳任何資料。';

/** 伺服器要求轉址（REDIRECT）：不跟著轉，請用戶檢查網址或回報 */
export const PROBE_REDIRECT_TEXT =
  '檢查雲端時，伺服器要求轉到別的網址。為了安全，LifeSync 不會跟著轉，所以先不開始同步。' +
  PROBE_NOTHING_CHANGED +
  '\n請確認「雲端設定」的網址有沒有打完整（例如 Koofr 是 https://app.koofr.net/dav/Koofr）。網址沒有錯的話，請把下面的技術細節回報給開發者。';

/**
 * 第一次同步前的檢查雲端沒通過（S6；describeSyncOutcome 的 desktopUser 在 step 'probe' 時用）。
 * 改好之後按「立即同步」會再檢查一次
 */
export function probeFailureText(code: string, message: string): string {
  const detail = `（技術細節：檢查雲端／${code}：${message}）`;
  if (code === 'REDIRECT') return `${PROBE_REDIRECT_TEXT}\n${detail}`;
  const hint =
    PROBE_CODE_HINTS[code] ?? '請確認「雲端設定」的網址是 WebDAV 的網址，再按「立即同步」試一次；一直不行的話，請把下面的技術細節回報給開發者。';
  return `檢查雲端時，有一個自動同步一定要用到的動作（建資料夾、放檔案或列出檔案）沒有成功，所以先不開始同步。${PROBE_NOTHING_CHANGED}\n${hint}\n${detail}`;
}

// 啟用的步驟（§2「Desktop ON」：① 檢查雲端 ② 第一次同步 ③ 檢查圖庫 ④ 複製舊圖庫 ⑤ 建立存檔點 ⑥ 完成）

/** 還不能做這步的原因 */
export const ACTIVATION_NOT_READY_TEXT: Record<NotReadyReason, string> = {
  firstSyncPending: '要先第一次同步成功，才能做這一步。',
  galleryProbePending: '要先通過圖庫檢查，才能複製舊圖庫。',
  notActive: '自動同步還沒開始（要先第一次同步成功），這一步先等一下。',
  noCloudAccess: '現在連不上雲端（或雲端設定沒填好），等一下再試。',
};

/** ③ 檢查圖庫的結果 */
export function galleryProbeText(run: GalleryProbeRun): { tone: 'ok' | 'warning' | 'error'; text: string } {
  switch (run.status) {
    case 'notReady':
      return { tone: 'warning', text: ACTIVATION_NOT_READY_TEXT[run.reason] };
    case 'ok':
      return { tone: 'ok', text: '圖庫檢查通過，可以開始複製舊圖庫。' };
    case 'overwrote':
      return {
        tone: 'warning',
        text: '圖庫檢查發現：這個雲端就算被要求「不要蓋掉」，還是會把已經有的檔案蓋掉。複製時會先看雲端上有沒有那張才放，所以照樣可以複製；這件事會記下來。',
      };
    case 'noSize':
      return {
        tone: 'error',
        text: '圖庫檢查發現：這個雲端不會告訴我們檔案有多大，沒辦法確認圖片有完整複製過去，所以先不複製舊圖庫。資料的同步不受影響。請把這個情況回報給開發者。',
      };
    default:
      return {
        tone: 'error',
        text: `檢查圖庫時出了問題（可能是連不上雲端），等一下再按「再試一次」。${run.result.problems.length ? `\n（技術細節：${run.result.problems.join('；')}）` : ''}`,
      };
  }
}

/** ④ 複製舊圖庫的進度（例如「正在複製第 3／120 張：cat.jpg」） */
export function legacyCopyProgressText(p: LegacyCopyProgress): string {
  switch (p.phase) {
    case 'checking':
      return '正在確認主密碼解得開舊圖庫……';
    case 'verifying':
      return '複製完了，正在核對每張圖片的大小……';
    default:
      return `正在複製第 ${Math.min(p.done + 1, p.total)}／${p.total} 張${p.current ? `：${p.current}` : ''}`;
  }
}

const copyErrorDetail = (errors: readonly { name: string; code: string }[]) =>
  errors.length ? `\n（技術細節：${errors.slice(0, 3).map((e) => `${e.name ? `${e.name}：` : ''}${e.code}`).join('；')}）` : '';

/** ④ 複製舊圖庫的結果 */
export function legacyCopyResultText(run: LegacyCopyRun): { tone: 'ok' | 'warning' | 'error'; text: string } {
  if (run.status === 'notReady') return { tone: 'warning', text: ACTIVATION_NOT_READY_TEXT[run.reason] };
  const r = run.result;
  const skipped = r.skippedUnsafe + r.skippedNames.length;
  const skippedNote = skipped > 0 ? `\n有 ${skipped} 個檔名不安全的檔案沒有複製（留在原本的地方）。` : '';
  switch (r.status) {
    case 'nothingToCopy':
      return { tone: 'ok', text: `雲端上沒有舊圖庫的圖片，不用複製。${skippedNote}` };
    case 'passwordMismatch':
      return {
        tone: 'error',
        text: '舊圖庫的圖片用這台的主密碼解不開，所以一張都沒有複製（新舊圖庫要用同一個主密碼，其他裝置才看得到）。請確認以前上傳圖庫時用的主密碼。',
      };
    case 'cancelled':
      return { tone: 'warning', text: `已經取消。這次複製了 ${r.copied} 張；已經複製好的會留著，之後按「再試一次」會從還沒複製的接著做。` };
    case 'unsupported':
      return { tone: 'error', text: '這個版本沒辦法複製舊圖庫。' };
    case 'failed':
      return {
        tone: 'error',
        text: `複製到一半出了問題（可能是連不上雲端），先停下來。這次複製了 ${r.copied} 張；已經複製好的會留著，之後按「再試一次」會接著做。${copyErrorDetail(r.errors)}`,
      };
    default: {
      const counts = `共 ${r.total} 張：這次複製了 ${r.copied} 張，${r.already} 張之前就有了。`;
      const kept = new Set(run.record.keptSeparately ?? []);
      const undecided = r.existingDiffers.filter((name) => !kept.has(name));
      const keptNow = r.existingDiffers.filter((name) => kept.has(name));
      const problems: string[] = [];
      if (r.failed > 0) problems.push(`有 ${r.failed} 張沒有複製成功`);
      if (r.sizeMismatch.length > 0) problems.push(`有 ${r.sizeMismatch.length} 張複製過去之後大小不對，可能沒有複製完整（${galleryNameList(r.sizeMismatch)}）`);
      if (problems.length > 0) {
        const differsNote = undecided.length > 0 ? `\n另外，${legacyExistingDiffersText(undecided)}` : '';
        return { tone: 'warning', text: `舊圖庫複製完了，但${problems.join('，')}。請按「再試一次」。\n${counts}${differsNote}${skippedNote}${copyErrorDetail(r.errors)}` };
      }
      if (undecided.length > 0) {
        return { tone: 'warning', text: `舊圖庫的其他圖片都複製好了，${legacyExistingDiffersText(undecided)}\n${counts}${skippedNote}` };
      }
      const overwroteNote = run.overwroteServer ? '（這個雲端會蓋掉已有的檔案，所以每張都先確認過才放。）' : '';
      const keptNote = keptNow.length > 0 ? `\n${legacyKeptSeparatelyText(keptNow)}` : '';
      return { tone: 'ok', text: `舊圖庫已經全部複製好。${counts}${overwroteNote}${keptNote}${skippedNote}` };
    }
  }
}

/** 列出圖片的檔名（最多 5 個，多的寫「等 N 張」） */
export const galleryNameList = (names: readonly string[]): string =>
  names.length > 5 ? `${names.slice(0, 5).join('、')} 等 ${names.length} 張` : names.join('、');

/**
 * 自動同步的圖庫裡本來就有同名、大小不一樣的圖片（LegacyCopyResult.existingDiffers）：哪幾張、為什麼沒複製、為什麼再試也一樣。
 * 下面接著「分開保留，繼續下一步」的按鈕和說明（ACTIVATION_KEEP_SEPARATELY_HINT）
 */
export const legacyExistingDiffersText = (names: readonly string[]): string =>
  `有 ${names.length} 張沒有複製：${galleryNameList(names)}。\n` +
  '原因：自動同步的圖庫裡本來就有同名的圖片，但檔案大小和舊圖庫的不一樣。' +
  '可能是另一台裝置放了一張不同的圖片剛好同名，也可能是以前複製到一半留下的。' +
  '為了不蓋掉任何一張圖，LifeSync 不會自己覆蓋，所以按幾次「再試一次」結果都一樣，要請你決定。';

/** 用戶已經選了「分開保留」的那幾張（看結果、看紀錄時） */
export const legacyKeptSeparatelyText = (names: readonly string[]): string =>
  `有 ${names.length} 張你選了分開保留（${galleryNameList(names)}）：自動同步圖庫裡同名的那張沒動，舊圖庫的這張留在雲端原本的地方。`;

/** ⑤ 建立「啟用自動同步」存檔點的結果（ActivationSavepointRun 的 status；created 但還沒上傳時用 pendingUpload） */
export function activationSavepointText(status: 'created' | 'pendingUpload' | 'full' | 'unavailable'): { tone: 'ok' | 'warning'; text: string } {
  switch (status) {
    case 'created':
      return { tone: 'ok', text: '已經建立存檔點「啟用自動同步」。' };
    case 'pendingUpload':
      return { tone: 'ok', text: '已經建立存檔點「啟用自動同步」（先存在這台，連上雲端時會自動補傳）。' };
    case 'full':
      return { tone: 'warning', text: SAVEPOINTS_FULL_TEXT };
    default:
      return { tone: 'warning', text: '現在還不能建立存檔點：要先和雲端同步成功一次（先按「立即同步」）。' };
  }
}
