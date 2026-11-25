// 「完整備份」的匯出、還原做完（或中斷）後的訊息：資料有沒有還原、備份裡的圖片放回了幾張、哪些失敗、下一步。
// - 以前的備份資料夾：主程序回傳的圖片結果見 src/types/electronApi.ts 的 BackupGalleryRestore（electron/backupGallery.ts）。
//   新同步沒打開時同名的圖照舊被蓋掉（說法和以前一模一樣）；打開時一律不蓋掉，結果多了 skippedSame、conflicts（D17）。
// - 完整備份 zip（新同步打開時的電腦、手機）：src/platform/fullBackupTypes.ts 的結果，一律不蓋掉。

import { fileErrorReason, rawErrorText } from '../shared/errorMessages.ts';
import type { BackupGalleryRestore } from '../types/electronApi.ts';
import type {
  BackupReadProblems,
  FullBackupExportResult,
  FullBackupFailure,
  GalleryRestoreResult,
} from '../platform/fullBackupTypes.ts';
import { approxSizeText } from './galleryText.ts';

/** 最多列出幾張失敗的圖片（和雲端圖庫的結果一樣） */
const MAX_LISTED_FAILURES = 3;
/** 最多列出幾張「同名但內容不同、保留這台的」圖片 */
const MAX_LISTED_CONFLICTS = 5;

/** 再試一次的方法：還原會重新複製全部圖片，資料也會再換一次 */
const RETRY_STEP =
  '再按一次「還原完整備份」、選同一個資料夾，會重新複製全部圖片（資料也會再換成備份裡的內容一次）。';

/** 不蓋掉的還原：再做一次只會補上缺的圖 */
const KEEP_RETRY_STEP =
  '再按一次「還原完整備份」、選同一份備份，會補上這次沒放進去的圖片（已經有的不會重複，資料也會再換成備份裡的內容一次）。';

type GalleryInfo = Partial<BackupGalleryRestore> | null | undefined;

/** 失敗的圖片：認得的錯誤寫白話＋技術細節，認不得的照原文 */
function failureLines(errors: ReadonlyArray<{ name?: string; reason?: unknown } | null | undefined> | undefined, failed: number): string[] {
  const listed = (Array.isArray(errors) ? errors : []).slice(0, MAX_LISTED_FAILURES);
  const lines = listed.map((e) => {
    const raw = rawErrorText(e?.reason) || '未知的錯誤';
    const plain = fileErrorReason(e?.reason, { action: 'copy-gallery-image' });
    return `・${e?.name || '（沒有檔名）'}：${plain ? `${plain}（技術細節：${raw}）` : raw}`;
  });
  if (failed > listed.length) lines.push(`……還有 ${failed - listed.length} 張沒有列出`);
  return lines;
}

/** 同名但內容不同、保留這台的圖片 */
function conflictLines(conflicts: readonly string[], device: 'computer' | 'phone'): string[] {
  if (conflicts.length === 0) return [];
  const listed = conflicts.slice(0, MAX_LISTED_CONFLICTS).map((name) => `・${name}`);
  if (conflicts.length > listed.length) listed.push(`……還有 ${conflicts.length - listed.length} 張沒有列出`);
  return [
    `有 ${conflicts.length} 張圖片${device === 'phone' ? '這支手機' : '圖庫裡'}已經有同名、但內容不一樣的，保留了原本的（沒有換成備份裡的）：`,
    ...listed,
  ];
}

/** 不蓋掉的還原：圖片的結果（新加了幾張、一樣的略過幾張、保留原本的、失敗的） */
function keepGalleryLines(
  r: { added: number; skippedSame: number; conflicts: readonly string[]; failed: number; errors?: ReadonlyArray<{ name?: string; reason?: unknown }> },
  device: 'computer' | 'phone',
): string[] {
  const where = device === 'phone' ? '這支手機' : '圖庫';
  const total = r.added + r.skippedSame + r.conflicts.length + r.failed;
  if (total === 0) return ['這份備份裡沒有圖片，圖庫沒有變動。'];
  const parts = [`新加進${where} ${r.added} 張`];
  if (r.skippedSame > 0) parts.push(`${r.skippedSame} 張${where}裡已經有、內容一樣，略過`);
  const lines = [`備份裡的圖片：${parts.join('，')}。`, ...conflictLines(r.conflicts, device)];
  if (r.failed > 0) {
    lines.push(`有 ${r.failed} 張圖片沒有放回去（讀不出來或內容壞了）${r.errors && r.errors.length > 0 ? '：' : '。'}`);
    if (r.errors && r.errors.length > 0) lines.push(...failureLines(r.errors, r.failed));
  }
  return lines;
}

/**
 * 還原成功（資料已換成備份裡的內容）時的訊息。圖片有失敗時也算還原成功，但要說清楚哪些圖片沒有複製。
 * @param gallery 主程序 import-full-backup（或新同步打開時的 import-full-backup-step）回傳的 gallery
 */
export function backupRestoreSuccessMessage(gallery: GalleryInfo): string {
  if (!gallery) {
    // 照理不會發生（主程序一定會回傳 gallery）；不知道圖片的結果，就不寫張數
    return '完整備份還原成功！資料已換成備份裡的內容，備份裡的圖片也已複製回圖庫（同名的會被蓋掉）。';
  }
  const copied = Number(gallery.copied) || 0;
  const failed = Number(gallery.failed) || 0;
  // 新同步打開時（圖庫裡已經有同名的不蓋掉）才有 conflicts
  const keep = Array.isArray(gallery.conflicts);

  if (gallery.listError) {
    return [
      '完整備份還原成功，但備份裡的圖片沒有複製回圖庫。',
      '',
      '資料：已換成備份裡的內容。',
      '備份裡的圖片：讀不到備份資料夾裡的 gallery 資料夾，一張都沒有複製。',
      gallery.listError,
      '',
      `下一步：處理好之後，${keep ? KEEP_RETRY_STEP : RETRY_STEP}`,
    ].join('\n');
  }

  if (keep) {
    const lines = keepGalleryLines(
      { added: copied, skippedSame: Number(gallery.skippedSame) || 0, conflicts: gallery.conflicts ?? [], failed, errors: gallery.errors },
      'computer',
    );
    return [
      failed > 0 ? `完整備份還原成功，但有 ${failed} 張圖片沒有複製回圖庫。` : '完整備份還原成功！',
      '',
      '資料：已換成備份裡的內容。',
      ...lines,
      ...(failed > 0
        ? ['', `下一步：關掉可能正在使用這些圖片的程式（例如看圖軟體、防毒軟體、雲端硬碟同步軟體）後，${KEEP_RETRY_STEP}`]
        : []),
    ].join('\n');
  }

  if (failed > 0) {
    return [
      `完整備份還原成功，但有 ${failed} 張圖片沒有複製回圖庫。`,
      '',
      '資料：已換成備份裡的內容。',
      `備份裡的圖片：已複製 ${copied} 張（圖庫裡同名的圖片已被蓋掉），${failed} 張失敗：`,
      ...failureLines(gallery.errors, failed),
      '',
      `下一步：關掉可能正在使用這些圖片的程式（例如看圖軟體、防毒軟體、雲端硬碟同步軟體）後，${RETRY_STEP}`,
    ].join('\n');
  }

  if (copied === 0) {
    return '完整備份還原成功！資料已換成備份裡的內容。這份備份裡沒有圖片，圖庫沒有變動。';
  }
  return `完整備份還原成功！資料已換成備份裡的內容，備份裡的 ${copied} 張圖片也已複製回圖庫（同名的會被蓋掉）。`;
}

/**
 * 按了取消、還原中斷時的訊息：資料沒有換，但已經複製過來的圖片會留著。
 * @param gallery 主程序 import-full-backup 回傳的 gallery
 */
export function backupRestoreAbortedMessage(gallery: GalleryInfo): string {
  const copied = Number(gallery?.copied) || 0;
  if (gallery && copied === 0) return '還原已中斷。目前的資料和圖庫都沒有變動。';
  const count = gallery ? ` ${copied} 張` : '';
  if (Array.isArray(gallery?.conflicts)) {
    return `還原已中斷。目前的資料沒有變動，但已經複製過來的${count}圖庫圖片會留著（原本就有的圖片都沒有被蓋掉）。`;
  }
  return `還原已中斷。目前的資料沒有變動，但已經複製過來的${count}圖庫圖片會留著（同名的圖片已被蓋掉）。`;
}

// ── 完整備份 zip（新同步打開時的電腦、手機）───────────────────────────────────

type Device = 'computer' | 'phone';

/** 還原沒做（資料沒有變動）時的結尾 */
const NOTHING_CHANGED = '目前的資料沒有變動。';

/**
 * 匯出前的確認：說清楚 zip 沒有加密（D15；用戶交代的決定：拿到檔案的人都看得到內容）。
 */
export function confirmZipExportMessage(device: Device): string {
  const where = device === 'phone' ? '接下來會讓你選要存在哪裡（例如手機的「下載」資料夾、或雲端硬碟）。' : '接下來會讓你選要存在哪裡。';
  return (
    '匯出完整備份會把所有資料和圖庫裡的每一張圖片，存成一個 zip 檔。\n\n' +
    '注意：這個 zip 檔沒有加密。拿到這個檔案的人都看得到裡面的資料和圖片，' +
    '例如存到雲端硬碟（Google 雲端硬碟、OneDrive 等）時，那個雲端硬碟的公司也看得到。請存在安全的地方。\n' +
    '備份裡不含雲端密碼和主密碼。\n\n' +
    `${where}要繼續嗎？`
  );
}

/** 匯出成功 */
export function zipExportSuccessMessage(result: Extract<FullBackupExportResult, { ok: true }>, device: Device): string {
  const lines = [
    '完整備份匯出成功！',
    `檔名：${result.fileName}`,
    `裡面有 ${result.imageCount} 張圖片，整個檔案${approxSizeText(result.totalBytes)}。`,
  ];
  if (result.missingReferencedImages > 0) {
    lines.push(`資料用到的圖片裡有 ${result.missingReferencedImages} 張${device === 'phone' ? '這支手機' : '這台電腦'}沒有，備份裡少了這幾張。`);
  }
  if (result.skippedImages && result.skippedImages > 0) {
    lines.push(`圖庫裡有 ${result.skippedImages} 個檔案的名稱有問題或太大（超過 256 MB），沒有放進備份。`);
  }
  lines.push('', '提醒：這個 zip 檔沒有加密，請存在安全的地方。備份裡不含雲端密碼和主密碼。');
  return lines.join('\n');
}

/** 匯出失敗（取消的話不用說） */
export function zipExportFailureMessage(failure: FullBackupFailure): string | null {
  if (failure.code === 'CANCELLED') return null;
  return `匯出失敗：${failure.message}`;
}

/**
 * 還原第一步（選檔、讀出、檢查）失敗：一定什麼都沒改。取消選檔不用說。
 * NOT_OPEN（App 被系統關掉過、選的檔不見了）請用戶重新選一次。
 */
export function zipOpenFailureMessage(failure: FullBackupFailure): string | null {
  if (failure.code === 'CANCELLED') return null;
  return `沒辦法還原這份備份：${failure.message}\n\n${NOTHING_CHANGED}`;
}

/** 還原圖片時失敗或取消：資料還沒換（D17），已經放進去的圖片留著，原本的圖都沒被蓋掉 */
export function zipGalleryFailureMessage(failure: FullBackupFailure, device: Device): string {
  const kept = `已經放進${device === 'phone' ? '這支手機' : '圖庫'}的圖片會留著（原本就有的圖片都沒有被蓋掉）。`;
  if (failure.code === 'CANCELLED') return `還原已取消。${NOTHING_CHANGED}${kept}`;
  if (failure.code === 'NOT_OPEN') {
    return `還原沒有完成：剛才選的備份檔已經關掉了（App 可能被系統關掉過）。請再按一次「還原完整備份」、重新選一次備份檔。\n\n${NOTHING_CHANGED}${kept}`;
  }
  return `還原沒有完成：${failure.message}\n\n${NOTHING_CHANGED}${kept}`;
}

/** 還原成功：資料換好了，圖片的結果（不蓋掉）、略過的東西 */
export function zipRestoreSuccessMessage(
  result: Extract<GalleryRestoreResult, { ok: true }> & { errors?: ReadonlyArray<{ name: string; reason: string }> },
  { device, problems, snapshotNote = '' }: { device: Device; problems?: BackupReadProblems; snapshotNote?: string },
): string {
  const lines = [
    result.failed > 0 ? `完整備份還原成功，但有 ${result.failed} 張圖片沒有放回去。` : '完整備份還原成功！',
    '',
    '資料：已換成備份裡的內容。',
    ...keepGalleryLines(result, device),
  ];
  if (problems && problems.ignoredEntries > 0) {
    lines.push(`備份檔裡有 ${problems.ignoredEntries} 個不認得的檔案，略過了（不影響還原）。`);
  }
  if (result.failed > 0) lines.push('', `下一步：${KEEP_RETRY_STEP}`);
  return lines.join('\n') + snapshotNote;
}
