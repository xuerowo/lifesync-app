// 新同步（第 9 部分，沙盒限定）畫面上的白話文字：同步結果、提醒、擋下的原因、存檔點、欠券。
// 只在新同步打開時（沙盒加 --new-sync）才會用到；新同步沒開時畫面完全不變。
// 純函式，不碰 React；tests/newSyncUi.test.tsx 有對照。

import type { BlockReason, SyncOutcome } from '../sync/engine.ts';
import type { SyncNotice } from '../sync/notices.ts';
import { PRE_RESTORE_SAVEPOINT_NAME as PRE_RESTORE_NAME } from '../sync/savepoints.ts';
import type { RestorePoint } from '../sync/savepoints.ts';

const pad2 = (n: number) => String(n).padStart(2, '0');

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

/** 新同步目前的狀態（設定頁「新同步（測試中）」最上面那一行） */
export function describeSyncMode(mode: 'loading' | 'unconverted' | 'active' | 'unavailable', reason: string | null): string {
  switch (mode) {
    case 'loading':
      return '正在讀取資料……';
    case 'unconverted':
      return '還沒開始（第一次同步時會自動開始）';
    case 'active':
      return '已開啟';
    default:
      if (reason === 'formatTooNew') return '暫停中：資料檔是比較新版本的程式存的，這一版看不懂';
      if (reason === 'invalidMeta') return '暫停中：資料檔裡的同步資訊壞了';
      return '暫停中：資料沒有讀進來';
  }
}

/**
 * 雲端還沒有資料、這台只能加入（手機，引擎的 allowConvert: false）時的說明。
 * 手機不會自己開始一份新的同步資料，要等電腦先放一份上雲端。階段 2 的手機只有測試版，所以說的是電腦上的測試版
 * （沙盒加 --new-sync，設定頁有「新同步（測試中）」）；正式版的說法在 WP10 依手機的面板調整。
 */
export const CLOUD_EMPTY_TEXT =
  '雲端上還沒有任何資料，這次先不同步（手機上的資料不會傳上去）。手機不會自己開一份新的資料，只會加入電腦已經放上雲端的那一份。\n' +
  '請先在電腦上打開測試版（設定頁有「新同步（測試中）」的那個），按一次「立即同步」；同步完成後，再回到手機按「立即同步」。';

/** 擋下同步的原因 */
export function describeBlockReason(reason: BlockReason, conversionCode?: string): string {
  switch (reason) {
    case 'localUnavailable':
      return '這台目前不能同步（資料檔的同步資訊有問題，或是比較新版本的程式存的）。';
    case 'differentDataSet':
      return '雲端上有另一組資料，和這台的不是同一組。要先在下面選用哪一組，才能繼續同步。';
    case 'wrongPassword':
      return '雲端上的資料用這台的主密碼解不開。請確認這台的主密碼和另一台一樣。';
    case 'cloudUnreadable':
      return '雲端上有檔案讀不出來（可能壞掉，或另一台還在上傳），這次先不同步，等一下會再試。';
    case 'formatTooNew':
      return '雲端上的資料是比較新版本的 LifeSync 寫的，這一版看不懂。請先把這台的 LifeSync 更新到最新版。';
    case 'conversionFailed':
      return `這台的資料有地方要先整理，才能開始新同步${conversionCode ? `（代號：${conversionCode}）` : ''}。`;
    case 'adoptDeclined':
      return '這次沒有換上雲端的資料。';
    case 'busy':
      return '你一直在修改資料，同步先等一下，稍後會再試。';
    case 'commitFailed':
      return '同步後的資料沒能存進這台電腦，所以這次沒有上傳。請看畫面上方的存檔錯誤。';
    case 'cloudBusy':
      return '另一台裝置正在上傳它的第一份資料，等一下再試。';
    case 'cloudEmpty':
      return CLOUD_EMPTY_TEXT;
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
  { joinBackupPath = null }: { joinBackupPath?: string | null } = {},
): { tone: 'ok' | 'warning' | 'error'; text: string } {
  switch (outcome.status) {
    case 'synced':
      if (outcome.started === 'convert') return { tone: 'ok', text: '已經開始新同步，這台的資料已經上傳到雲端。' };
      if (outcome.started === 'join') return { tone: 'ok', text: joinedText(joinBackupPath) };
      return { tone: 'ok', text: syncedText(outcome) };
    case 'blocked':
      return { tone: 'warning', text: describeBlockReason(outcome.reason, outcome.conversionCode) };
    case 'offline':
      return { tone: 'warning', text: '連不上雲端，等連得上時會再同步。這台的修改都有存在電腦裡。' };
    default:
      return { tone: 'error', text: `同步時發生錯誤，等一下會再試。（技術細節：${outcome.step}／${outcome.code}：${outcome.message}）` };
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
    case 'clockSkew':
      return `這台電腦的時間和雲端差了大約 ${Math.round(Math.abs(notice.offsetMs) / 60000)} 分鐘，請檢查電腦的時間設定。同步還是會照常進行。`;
    case 'absurdClockFile':
      return '雲端上有一台裝置的檔案時間不合理（在很遠的未來），這次先不採用它。請檢查那台裝置的時間設定。';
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
  return [...new Set(notices.map(describeNotice))];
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

/** 讀回成功後的說明：萬一讀錯了怎麼回去；snapshotPath 是讀回前拍的快照（backups 資料夾裡的檔） */
export function restoredText(snapshotPath: string | null): string {
  return (
    '已經讀回。另一台裝置下次同步時也會回到這份資料。\n' +
    `萬一讀錯了：在下面清單的「${RESTORE_GROUP_TEXT.auto.heading}」讀回最新的那一個，就會回到讀回前的樣子。` +
    (snapshotPath ? `\n讀回前的資料也另外備份到：\n${snapshotPath}` : '')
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

// ── 整份還原（完整備份、匯入 JSON、舊的雲端備份）在新同步打開時的補充 ─────────

export const WHOLE_RESTORE_SYNC_NOTE =
  '新同步已經打開：還原之後，另一台裝置同步時也會跟著回到這份資料，在那之後兩邊做的修改都會被復原（另一台還沒同步上來的新紀錄會保留）。';

/** 在原本的確認文字後面加上新同步的說明 */
export const withWholeRestoreSyncNote = (message: string): string => `${message}\n\n${WHOLE_RESTORE_SYNC_NOTE}`;

// ── 手機的雲端設定讀不到（src/platform/phoneSyncApi.ts 的 configError；WP10 依手機的面板再調整說法）──

/** 測試版建置時沒帶到測試用的雲端設定（NO_CLOUD_CONFIG） */
export const PHONE_TEST_CONFIG_MISSING_TEXT =
  '這個測試版建置時沒有帶到測試用的雲端設定。請在電腦上用 npm run android:apk 重新建置、重新安裝這個 App。';

/** 正式版還沒填雲端設定（NO_CLOUD_CONFIG） */
export const PHONE_USER_CONFIG_MISSING_TEXT = '還沒設定雲端。請在下面填好雲端網址、帳號、應用程式密碼和主密碼。';

/** 正式版存的雲端設定讀不出來（CLOUD_CONFIG_UNREADABLE） */
export const PHONE_USER_CONFIG_UNREADABLE_TEXT = '這台存的雲端設定讀不出來了（可能是手機的安全金鑰換掉了）。請重新輸入一次雲端設定。';
