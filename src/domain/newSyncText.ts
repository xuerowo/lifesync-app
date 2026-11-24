// 新同步（第 9 部分，沙盒限定）畫面上的白話文字：同步結果、提醒、擋下的原因、存檔點、欠券。
// 只在新同步打開時（沙盒加 --new-sync）才會用到；新同步沒開時畫面完全不變。
// 純函式，不碰 React；tests/newSyncText.test.ts 有對照。

import type { BlockReason, SyncOutcome } from '../sync/engine.ts';
import type { SyncNotice } from '../sync/notices.ts';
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
    default:
      return '這次同步被擋下來了。';
  }
}

/** 一次同步的結果，給畫面顯示的一句話和顏色 */
export function describeSyncOutcome(outcome: SyncOutcome): { tone: 'ok' | 'warning' | 'error'; text: string } {
  switch (outcome.status) {
    case 'synced':
      if (outcome.started === 'convert') return { tone: 'ok', text: '已經開始新同步，這台的資料已經上傳到雲端。' };
      if (outcome.started === 'join') return { tone: 'ok', text: '已經加入雲端上的資料。這台原本的資料有先備份一份。' };
      return { tone: 'ok', text: outcome.changed ? '同步完成，已經換上另一台的修改。' : '同步完成，兩邊的資料一樣。' };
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

/** 還原清單上一項的名稱 */
export function restorePointTitle(point: RestorePoint): string {
  if (point.type === 'legacy') return point.label;
  if (point.type === 'version') return '自動保留的舊版';
  if (point.kind === 'auto') return point.name ? `自動存的（${point.name}）` : '自動存的';
  if (!point.nameKnown) return '別台裝置建立的存檔點';
  return point.name ? point.name : '（沒有取名的存檔點）';
}

/** 還原清單上一項的補充說明（時間、哪台建立、有沒有上傳…） */
export function restorePointDetails(point: RestorePoint, thisDeviceId: string | null): string[] {
  const lines: string[] = [];
  if (point.type === 'legacy') {
    lines.push('舊的整份雲端備份');
    if (point.time !== null) lines.push(formatSyncTime(point.time));
    return lines;
  }
  lines.push(formatSyncTime(point.time));
  lines.push(thisDeviceId && point.deviceId === thisDeviceId ? '這台建立' : '別台裝置建立');
  if (point.type === 'savepoint') {
    if (point.pending) lines.push('還沒上傳到雲端');
    if (point.onlyThisDevice) lines.push('建立時沒連上雲端，只有那台的資料');
    if (point.unreadable) lines.push(point.unreadable === 'LSYNC_WRONG_PASSWORD' ? '主密碼不對，打不開' : '打不開');
  }
  return lines;
}

/** 讀回存檔點（或舊版、舊的雲端備份）前的確認 */
export function confirmRestorePointMessage(point: RestorePoint): string {
  return (
    `確定要讀回「${restorePointTitle(point)}」（${point.type === 'legacy' && point.time === null ? '舊的整份雲端備份' : formatSyncTime(point.time)}）嗎？\n\n` +
    '兩台裝置都會回到那個時候的資料：在那之後兩邊做的修改都會被復原。\n' +
    '另一台還沒同步上來的新紀錄會保留。\n\n' +
    '讀回前會自動先存一個「還原前」存檔點，萬一按錯可以再讀回來。'
  );
}

/** 刪除存檔點前的確認 */
export function confirmDeleteSavepointMessage(point: RestorePoint): string {
  return `確定要刪除存檔點「${restorePointTitle(point)}」（${formatSyncTime(point.time)}）嗎？\n\n這台和雲端上的這個存檔點都會刪掉，刪除後無法復原。`;
}

/** 手動存檔點滿了，選一個覆蓋 */
export function confirmReplaceSavepointMessage(point: RestorePoint, newName: string | null): string {
  return (
    `確定要用新的存檔點${newName ? `「${newName}」` : ''}取代「${restorePointTitle(point)}」（${formatSyncTime(point.time)}）嗎？\n\n` +
    '被取代的那個存檔點會刪掉，無法復原。'
  );
}

export const SAVEPOINTS_FULL_TEXT = '手動存檔點已經有 20 個，滿了。請在下面選一個要被新的取代，或先刪掉一個。';

// ── 另一組資料 ──────────────────────────────────────────────────────────────

export const CONFIRM_USE_CLOUD_SET =
  '確定要改用雲端上的那組資料嗎？\n\n' +
  '這台目前的資料會先備份一份（程式資料夾裡的 backups 資料夾），然後整個換成雲端那組。\n' +
  '這台原本那組在雲端上的檔案會移到舊版區保留，不會直接刪掉。';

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
