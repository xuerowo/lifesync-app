// 電腦版「新同步」開關（第 6 階段 S1–S3）在主程序和畫面之間的格式。
// 開關存在 <userData>/lifesync-new-sync.json，和裝置身分檔分開；檔案不存在或壞掉＝關（只記錄，不自動改寫）。
// 主程序那一側在 electron/newSyncSetting.ts；不 import 任何 Node 或瀏覽器專用的東西。

// 下面兩個型別照 src/sync/engine.ts 的 ProbeResult／DavSupport 和 src/platform/legacyGalleryCopy.ts 的 GalleryProbeResult
// 抄一份（不 import：主程序的型別檢查不能把畫面專用的檔案拉進來）；tests 會檢查兩邊一樣。

export interface ActivationProbeResult {
  mkcol: boolean | null;
  put: boolean | null;
  propfind: boolean | null;
  copy: boolean | null;
  move: boolean | null;
  delete: boolean | null;
  errors: { op: string; code: string; message: string }[];
}

export interface ActivationSupport {
  copy?: boolean;
  move?: boolean;
}

export type ActivationGalleryProbeVerdict = 'keepsExisting' | 'overwrote' | 'unsupported' | 'error';

export interface ActivationGalleryProbeResult {
  ok: boolean;
  reportsSize: boolean;
  move: ActivationGalleryProbeVerdict;
  copy: ActivationGalleryProbeVerdict;
  problems: string[];
}

export const NEW_SYNC_SETTING_FILE_NAME = 'lifesync-new-sync.json';
export const NEW_SYNC_SETTING_VERSION = 1;

/** IPC 頻道名稱 */
export const NEW_SYNC_IPC = {
  settingGet: 'new-sync-setting-get',
  /** 寫入開關後主程序會重新啟動 App（S2），所以成功時畫面通常收不到回覆 */
  settingSet: 'new-sync-setting-set',
  activationRecord: 'new-sync-activation-record',
  /**
   * 啟用前的唯讀檢查：對 /LifeSync/ 做一次 PROPFIND Depth 1；裡面有 sync/ 資料夾時再對 /LifeSync/sync/ 做一次
   * （看有沒有裝置檔）；有裝置檔時再 GET 最小的那一個（給畫面確認主密碼）。最多三個請求，都唯讀、不跟轉址
   * （electron/syncDavHandlers.ts 的 performNewSyncPreflight）
   */
  preflight: 'new-sync-preflight',
} as const;

/** 一個啟用步驟的紀錄 */
export interface ActivationStepRecord {
  /** 做完的時間（毫秒） */
  at: number;
  ok: boolean;
  /** 白話的結果或錯誤代號（給之後看紀錄的人） */
  detail?: string;
}

/** 啟用紀錄是對哪個雲端做的（網址＋使用者名稱，整理過；絕不含密碼） */
export interface ActivationTarget {
  url: string;
  username: string;
}

/** 換了雲端、啟用的步驟從頭再做時留的紀錄 */
export interface ActivationReset {
  at: number;
  detail: typeof ACTIVATION_RESET_DETAIL;
  /** 之前那個雲端 */
  from?: ActivationTarget;
}

/** ActivationReset.detail：雲端網址或使用者名稱和之前做步驟時的不一樣 */
export const ACTIVATION_RESET_DETAIL = 'targetChanged';

/** 啟用的進度（§2 電腦版 ON 的六步）；每一步做完記一次，之後重開 App 從沒做完的那步接著做 */
export interface ActivationRecord {
  /**
   * 這些步驟是對哪個雲端做的（檢查雲端通過時記下）。之後檢查雲端通過時的雲端和這個不一樣，
   * 之前的步驟都不算數，從頭再做（mergeActivationRecord），留下 reset
   */
  target?: ActivationTarget;
  /** 最近一次因為換了雲端、步驟從頭再做的紀錄 */
  reset?: ActivationReset;
  /** ① 檢查雲端（S6）：engine.probe() 的結果；有值才會開始第一次同步 */
  probe?: ActivationStepRecord & { result?: ActivationProbeResult; support?: ActivationSupport };
  /** ② 第一次同步（轉換、上傳）成功 */
  firstSync?: ActivationStepRecord;
  /** ③ 檢查圖庫（probeGallery） */
  galleryProbe?: ActivationStepRecord & { result?: ActivationGalleryProbeResult };
  /** ④ 複製舊圖庫（copyLegacyGallery）；status 照 LegacyCopyResult.status */
  galleryCopy?: ActivationStepRecord & {
    status: 'done' | 'nothingToCopy' | 'passwordMismatch' | 'cancelled' | 'unsupported' | 'failed' | 'skipped';
    total?: number;
    copied?: number;
    already?: number;
    failed?: number;
    sizeMismatch?: string[];
    /** 新圖庫本來就有同名、但大小不一樣的（圖庫檔名；LegacyCopyResult.existingDiffers）：沒有複製、也沒有蓋掉 */
    existingDiffers?: string[];
    /**
     * 用戶選了「分開保留」的（圖庫檔名，existingDiffers 裡的）：不算複製失敗，啟用可以往下走；
     * 舊圖庫的這幾張留在原本的地方，清掉舊版雲端檔案時也不會刪（大小對不上）
     */
    keptSeparately?: string[];
    /** 伺服器不理 Overwrite: F 時仍然複製了（S7） */
    overwroteServer?: boolean;
  };
  /** ⑤ 建立存檔點「啟用新同步」 */
  savepoint?: ActivationStepRecord & { name?: string };
  /** ⑥ 全部做完的時間 */
  completedAt?: number;
}

/**
 * 整理成可以比較的雲端：網址去掉頭尾空白、網址裡的帳號密碼、結尾的斜線，協定和主機名稱改小寫（URL 的規則）；
 * 使用者名稱去掉頭尾空白。網址看不懂時只去掉空白和結尾斜線
 */
export function activationTargetOf(url: string, username: string): ActivationTarget {
  const trimmed = url.trim();
  let normalized: string;
  try {
    const u = new URL(trimmed);
    u.username = '';
    u.password = '';
    u.hash = '';
    normalized = `${u.protocol}//${u.host}${u.pathname.replace(/\/+$/, '')}${u.search}`;
  } catch {
    normalized = trimmed.replace(/\/+$/, '');
  }
  return { url: normalized, username: username.trim() };
}

export const sameActivationTarget = (a: ActivationTarget | null | undefined, b: ActivationTarget | null | undefined): boolean =>
  Boolean(a && b && a.url === b.url && a.username === b.username);

/**
 * 把一部分合併進啟用紀錄（主程序的開關檔、畫面寫不進去時記憶體裡的那份、測試的假的都照這個）：
 * patch 裡有的步驟整個換掉，沒有的保留。patch 帶了 target、而且和紀錄裡的不一樣（換了雲端）時，
 * 之前的步驟都不算數：全部拿掉，留下 reset（什麼時候、之前是哪個雲端），再放上 patch。
 * 紀錄裡還沒有 target（第一次、或舊版的紀錄）時直接記上，不拿掉步驟
 */
export function mergeActivationRecord(base: ActivationRecord, patch: ActivationRecordPatch, now: number): ActivationRecord {
  if (patch.target && base.target && !sameActivationTarget(patch.target, base.target)) {
    return { ...patch, reset: { at: now, detail: ACTIVATION_RESET_DETAIL, from: base.target } };
  }
  return { ...base, ...patch };
}

/** 新圖庫本來就有、大小不一樣，用戶還沒選「分開保留」的（圖庫檔名） */
export function galleryCopyUndecided(copy: ActivationRecord['galleryCopy'] | null | undefined): string[] {
  const kept = new Set(copy?.keptSeparately ?? []);
  return (copy?.existingDiffers ?? []).filter((name) => !kept.has(name));
}

/**
 * 舊圖庫「複製完了」（啟用的第 ④ 步、清掉舊版雲端檔案的條件共用）：沒東西要複製；或做完了，沒有失敗、
 * 這次複製的大小都對，新圖庫本來就有、大小不一樣的每一張用戶都選了「分開保留」。不含用戶選了不複製（skipped）
 */
export function galleryCopyComplete(copy: ActivationRecord['galleryCopy'] | null | undefined): boolean {
  if (!copy) return false;
  if (copy.status === 'nothingToCopy') return true;
  return copy.status === 'done' && (copy.failed ?? 0) === 0 && (copy.sizeMismatch?.length ?? 0) === 0 && galleryCopyUndecided(copy).length === 0;
}

/** 開關檔的內容 */
export interface NewSyncSetting {
  v: typeof NEW_SYNC_SETTING_VERSION;
  enabled: boolean;
  /** 最近一次打開的時間（毫秒）；清舊雲端檔案的「至少 7 天」從這裡算（S8） */
  enabledAt: number | null;
  disabledAt: number | null;
  activation: ActivationRecord;
}

/** 新同步用哪一份雲端設定（S3）：test＝沙盒的測試設定（環境變數）；user＝用戶自己的 data.cloudConfig */
export type NewSyncConfigSource = 'test' | 'user';

/** IPC new-sync-setting-get 的回傳值 */
export interface NewSyncSettingResult {
  /** 這次啟動實際有沒有開新同步（啟動時決定，改開關要重開 App 才生效） */
  active: boolean;
  /** active 時用哪一份雲端設定；沒開時 null */
  configSource: NewSyncConfigSource | null;
  /** 開關檔的內容；沒有檔或檔壞掉時 null（＝關） */
  setting: NewSyncSetting | null;
  /** 檔案壞掉（讀不懂）時 true：當成關，不會自動改寫 */
  corrupt: boolean;
}

/** IPC new-sync-setting-set 的請求 */
export type NewSyncSettingSetRequest = { enabled: boolean };

export type NewSyncSettingSetResult =
  | { ok: true; relaunching: boolean }
  | { ok: false; code: 'WRITE_FAILED' | 'SAVE_PENDING_FAILED' | 'BAD_REQUEST'; error: string };

/** IPC new-sync-activation-record 的請求：把這些步驟合併進 activation（不會刪掉其他步驟） */
export type ActivationRecordPatch = Partial<ActivationRecord>;

export type ActivationRecordResult =
  | { ok: true; activation: ActivationRecord }
  | { ok: false; code: 'NEW_SYNC_DISABLED' | 'WRITE_FAILED' | 'BAD_REQUEST'; error: string };

/** IPC new-sync-preflight 的回傳值 */
export type NewSyncPreflightResult =
  | {
      ok: true;
      /** /LifeSync/ 存在嗎（不存在＝第一次在這個雲端用新同步） */
      lifeSyncExists: boolean;
      /** /LifeSync/sync/ 裡有沒有裝置檔（*.lsync）：有＝雲端上已經有新同步的資料 */
      hasDeviceFiles: boolean;
      /** 本機資料已經有 _sync（之前開過新同步）；雲端上的同步檔也是同一組資料（見下面兩個代號）時，這次是「接著用」 */
      localHasSync: boolean;
      /** 本機 _sync 的資料組代號；沒有 _sync 或格式不對時 null（舊的主程序沒有這欄） */
      localDataSetId?: string | null;
      /** 下載來的同步檔（deviceFile）明文檔頭裡的資料組代號；沒有同步檔或讀不懂時 null（舊的主程序沒有這欄） */
      cloudDataSetId?: string | null;
      /**
       * hasDeviceFiles 時才有：雲端上最小的那個裝置檔（/LifeSync/sync/<name>）原樣的內容（最多 32 MB）。
       * 畫面用填的主密碼解開它（src/sync/cloudFile.ts 的 decodeLsync），解不開＝主密碼和雲端上新同步的資料不一樣（F10 ②）
       */
      deviceFile?: { name: string; data: Uint8Array };
    }
  | {
      ok: false;
      /** REDIRECT＝伺服器要求轉址（不跟，要回報）；AUTH_FAILED、OFFLINE、TIMEOUT、BAD_RESPONSE 等照 sync-dav 的代號 */
      code: string;
      error: string;
    };
