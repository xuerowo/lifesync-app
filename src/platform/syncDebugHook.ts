// 新同步的除錯掛鉤（只給測試版用；第 2 階段計畫 D12、WP11）：
// 把 window.__lifesyncSyncDebug 掛上去，讓自動測試（scripts/phone-e2e.ts 經過 CDP，也就是 Chrome 的遠端除錯協定）
// 直接看同步狀態、立即同步、讀畫面上的資料、像畫面一樣改資料，不必點畫面。
//
// 什麼時候掛（shouldInstallSyncDebugHook）：一定要有同步控制器，而且
// - 電腦版：只有新同步是沙盒的測試開關打開的（雲端設定來源 test：要同時有 LIFESYNC_DATA_DIR 和 LIFESYNC_NEW_SYNC=1，
//   electron/syncIdentity.ts 的 newSyncConfigSource）。第 6 階段起用戶可以在設定頁打開新同步（來源 user），
//   那時也有控制器，但永遠不掛（存檔點、還原、資料組衝突的轉接不能出現在用戶的 App 裡，plan 風險 11）。
//   來源問主程序（newSyncSettingGet）；問不到、出錯一律當成不是 test。新同步沒開時沒有控制器，這個檔根本不會載入
// - 手機：只有測試版（com.lifesync.app.test，isTestBuild()）；正式版永遠不掛
// - 瀏覽器模式：不掛（也不會有控制器）
//
// 掛鉤只是控制器既有方法的轉接，不多做任何事；改資料（apply）走的就是畫面改資料的同一條路（存檔、30 秒後同步都照常）。
// 除了 D12 的五個（status、syncNow、currentData、apply、deviceId），另外轉接存檔點、還原、資料組衝突的選擇，
// 讓自動測試不必依賴設定頁的文字（第 2 階段計畫修訂 B16）。
// 第 5 階段（第 5 階段計畫 WP12）再加圖庫和完整備份的入口：copyLegacyGallery（舊圖庫複製到新的，只有電腦版）、
// exportZipTo（照指定的檔名匯出完整備份 zip，選位置的對話框照常出現）、restoreZip／restoreFolderBackup（和設定頁同一套
// 還原流程，確認一律回答「要」）、cancelFullBackup（取消正在做的匯出或還原）、importFromCache（手機測試版把 cacheDir 裡的圖片加進圖庫並建一個卡池，和「從相簿加入圖片」
// 同一套規則），以及圖庫同步的狀態、跑一輪、要一張、下載全部。這些入口只在掛鉤本身能掛的時候才有（同上面的條件），
// 用到時才載入對應的檔案；正式版、安裝版的電腦永遠碰不到。

import { detectPlatform } from './detect.ts';
import type { PlatformKind } from './detect.ts';
import type { DesktopSyncStatus, SyncController, WholeRestoreBegin } from './desktopSync.ts';
import type { CreateSavepointResult, DeleteSavepointResult, RestorePointList, SyncOutcome } from '../sync/engine.ts';
import type { RestorePoint } from '../sync/savepoints.ts';
import type { LifeSyncData } from '../types/data.ts';
import type { NewSyncConfigSource } from '../shared/newSyncSetting.ts';
import type { LegacyCopyResult } from './legacyGalleryCopy.ts';
import type { FullBackupExportResult } from './fullBackupTypes.ts';
import type { GalleryDownloadAllStatus, GalleryEnsureResult, GallerySyncStatus } from './galleryTypes.ts';
import type { Rarity } from '../types/data.ts';

/** 掛在 window 上的名稱 */
export const SYNC_DEBUG_GLOBAL = '__lifesyncSyncDebug';

/** 還原清單上的一項（拿掉函式，經過 CDP 傳得出去） */
export type DebugRestorePoint = Omit<RestorePoint, 'load'>;

export interface SyncDebugHook {
  /** 控制器目前的狀態（每次都是新的物件） */
  status(): DesktopSyncStatus;
  /** 立即同步一次（和「立即同步」按鈕一樣，trigger 預設 'manual'） */
  syncNow(trigger?: string): Promise<SyncOutcome | null>;
  /** 畫面上的資料（還沒讀完是 null） */
  currentData(): LifeSyncData | null;
  /** 像畫面一樣改資料（之後照常 0.5 秒後存檔、最後一次修改 30 秒後同步） */
  apply(action: LifeSyncData | ((prev: LifeSyncData) => LifeSyncData)): void;
  /** 這台的裝置代號（還不知道時 null） */
  deviceId(): string | null;
  /** 建一個手動存檔點 */
  createSavepoint(name?: string | null): Promise<CreateSavepointResult | null>;
  /** 還原清單（先看雲端） */
  listRestorePoints(): Promise<{ points: DebugRestorePoint[]; cloudAvailable: boolean } | null>;
  /** 照清單上的 id 還原（找不到時回 NOT_FOUND） */
  restorePoint(id: string): Promise<WholeRestoreBegin>;
  /** 刪掉一個存檔點 */
  deleteSavepoint(id: string): Promise<DeleteSavepointResult | null>;
  /** 雲端有另一組資料時的選擇 */
  resolveConflict(choice: 'useCloud' | 'useLocal'): Promise<SyncOutcome | null>;

  // ── 圖庫、完整備份（第 5 階段 WP12）──
  /**
   * 把舊的雲端圖庫（根目錄 /gallery/）複製到 /LifeSync/gallery/（legacyGalleryCopy.ts，只有電腦版的 transport 有舊圖庫的動作）。
   * masterPassword：測「主密碼不同」時換一個；不給用這台的。還沒連上雲端（沒有 getCloudAccess）時 status 'noCloudAccess'
   */
  copyLegacyGallery(options?: { masterPassword?: string }): Promise<LegacyCopyResult | { status: 'noCloudAccess' }>;
  /** 匯出完整備份 zip，選位置的對話框預設用 suggestedName（不問確認、不問缺圖；手機缺的張數照實算進 manifest） */
  exportZipTo(suggestedName?: string | null): Promise<FullBackupExportResult>;
  /** 還原完整備份 zip（和設定頁的「還原完整備份」同一套流程，確認一律回答要）；回傳要給用戶看的訊息 */
  restoreZip(): Promise<string | null>;
  /** 電腦版新同步打開時「還原以前的資料夾備份」（不跳選資料夾的視窗，直接用 dir）；手機回 null */
  restoreFolderBackup(dir: string): Promise<string | null>;
  /** 取消正在做的完整備份匯出、讀取或解圖庫（和進度視窗的「取消」一樣；測「取消匯出會刪掉寫到一半的檔」用） */
  cancelFullBackup(): Promise<void>;
  /**
   * 手機測試版：把 App cacheDir 裡的圖片（相對路徑）加進圖庫，建一個圖庫卡池（和「從相簿加入圖片」同一套規則）。
   * 電腦回 { ok: false, code: 'NOT_AVAILABLE' }
   */
  importFromCache(paths: string[], options?: { poolName?: string; rarity?: Rarity }): Promise<DebugImportResult>;
  /** 圖庫同步的狀態（沒有圖庫同步時 null） */
  galleryStatus(): Promise<GallerySyncStatus | null>;
  /** 馬上跑一輪圖庫同步，跑完回傳狀態 */
  galleryPass(): Promise<GallerySyncStatus | null>;
  /** 要一張圖（和畫面顯示時一樣） */
  galleryEnsure(name: string, autoDownload?: 'always' | 'unmetered'): Promise<GalleryEnsureResult | null>;
  /** 手機的「下載全部圖片」 */
  galleryDownloadAll(): Promise<GalleryDownloadAllStatus | null>;
  galleryStopDownloadAll(): Promise<void>;
}

/** importFromCache 的結果（經過 CDP 傳得出去） */
export type DebugImportResult =
  | {
      ok: true;
      /** 加進圖庫（或本來就有）的檔名，照順序 */
      names: string[];
      added: number;
      failed: number;
      /** 每張失敗的原因代號 */
      failureCodes: string[];
      /** 新卡池的 id；一張都沒加進來時 null */
      prizeId: string | null;
      headline: string;
    }
  | { ok: false; code: string; message: string };

/** 圖庫、完整備份入口的實作（測試時換成假的；預設用到時才載入真的檔案） */
export interface SyncDebugExtras {
  copyLegacyGallery: SyncDebugHook['copyLegacyGallery'];
  exportZipTo: SyncDebugHook['exportZipTo'];
  restoreZip: SyncDebugHook['restoreZip'];
  restoreFolderBackup: SyncDebugHook['restoreFolderBackup'];
  cancelFullBackup: SyncDebugHook['cancelFullBackup'];
  importFromCache: SyncDebugHook['importFromCache'];
  galleryStatus: SyncDebugHook['galleryStatus'];
  galleryPass: SyncDebugHook['galleryPass'];
  galleryEnsure: SyncDebugHook['galleryEnsure'];
  galleryDownloadAll: SyncDebugHook['galleryDownloadAll'];
  galleryStopDownloadAll: SyncDebugHook['galleryStopDownloadAll'];
}

const plainPoint = (point: RestorePoint): DebugRestorePoint => {
  if (point.type !== 'legacy') return point;
  const { load: _load, ...rest } = point;
  return rest;
};

const plainList = (list: RestorePointList | null) => (list ? { points: list.points.map(plainPoint), cloudAvailable: list.cloudAvailable } : null);

/** 只准 cacheDir 底下的相對路徑（外掛自己也會擋；這裡先擋掉明顯不對的） */
export function isSafeCacheRelPath(rel: unknown): rel is string {
  return (
    typeof rel === 'string' &&
    rel.length > 0 &&
    rel.length <= 300 &&
    !rel.startsWith('/') &&
    !rel.includes('\\') &&
    // eslint-disable-next-line no-control-regex
    !/[\u0000-\u001f]/.test(rel) &&
    rel.split('/').every((seg) => seg !== '' && seg !== '.' && seg !== '..')
  );
}

const RARITIES: readonly Rarity[] = ['N', 'R', 'SR', 'SSR', 'UR'];

/** 預設的實作：用到時才載入圖庫、完整備份的檔案（和設定頁、獎勵庫用的同一套） */
export function defaultSyncDebugExtras(controller: SyncController, platform: PlatformKind = detectPlatform()): SyncDebugExtras {
  const device = platform === 'capacitor' ? 'phone' : 'computer';
  const syncDevice = platform === 'capacitor' ? 'phoneTest' : 'sandbox';
  const gallerySync = async () => (await import('./gallerySyncInstance.ts')).getGallerySync();
  const markGalleryChanged = () => void gallerySync().then((g) => g?.markChanged());
  type Coordinator = { runPass?: () => Promise<void> };
  return {
    async copyLegacyGallery(options = {}) {
      const access = await controller.getCloudAccess();
      const deviceId = controller.getStatus().deviceId;
      if (!access || !deviceId) return { status: 'noCloudAccess' };
      const { copyLegacyGallery } = await import('./legacyGalleryCopy.ts');
      return copyLegacyGallery({ transport: access.transport, masterPassword: options.masterPassword ?? access.masterPassword, deviceId });
    },
    async exportZipTo(suggestedName) {
      const [{ loadFullBackupPort, loadPhoneGalleryNames }, { backupDataJson, backupZipFileName }, { referencedGalleryNames }] = await Promise.all([
        import('./fullBackupInstance.ts'),
        import('../shared/backupZip.ts'),
        import('../shared/galleryNames.ts'),
      ]);
      const port = await loadFullBackupPort();
      if (!port) return { ok: false, code: 'UNKNOWN', message: 'no full backup port on this platform' };
      const data = controller.currentData();
      const local = await loadPhoneGalleryNames();
      const missing = local ? referencedGalleryNames(data).filter((n) => !local.has(n)).length : 0;
      return port.exportZip({ dataJson: backupDataJson(data), suggestedName: suggestedName || backupZipFileName(new Date()), missingReferencedImages: missing });
    },
    async restoreZip() {
      const [{ loadFullBackupPort }, { runZipRestore }] = await Promise.all([import('./fullBackupInstance.ts'), import('../components/Settings/fullBackupFlow.ts')]);
      return runZipRestore({
        port: await loadFullBackupPort(),
        sync: controller,
        syncActive: controller.getStatus().mode === 'active',
        device,
        syncDevice,
        confirm: () => true,
        markGalleryChanged,
      });
    },
    async restoreFolderBackup(dir) {
      const api = typeof window !== 'undefined' ? window.electronAPI : undefined;
      if (platform !== 'electron' || !api || typeof dir !== 'string' || !dir) return null;
      const { runFolderRestore } = await import('../components/Settings/fullBackupFlow.ts');
      return runFolderRestore({
        api: { selectDirectory: async () => dir, readFullBackupData: (d) => api.readFullBackupData(d), restoreFullBackupGallery: (d) => api.restoreFullBackupGallery(d) },
        sync: controller,
        syncDevice,
        confirm: () => true,
        markGalleryChanged,
      });
    },
    async cancelFullBackup() {
      const { loadFullBackupPort } = await import('./fullBackupInstance.ts');
      await (await loadFullBackupPort())?.cancel();
    },
    async importFromCache(paths, options = {}) {
      if (platform !== 'capacitor') return { ok: false, code: 'NOT_AVAILABLE', message: 'importFromCache is only on the phone test build' };
      if (!Array.isArray(paths) || paths.length === 0 || !paths.every(isSafeCacheRelPath)) {
        return { ok: false, code: 'INVALID_ARGUMENT', message: 'paths must be relative paths inside the app cache folder' };
      }
      const rarity = options.rarity && RARITIES.includes(options.rarity) ? options.rarity : 'N';
      const [{ LifeSyncGallery }, { pickGalleryImages }, { planGalleryImport, checkGalleryPoolName, defaultGalleryPoolName }] = await Promise.all([
        import('./galleryStorePlugin.ts'),
        import('./phoneGalleryPort.ts'),
        import('../domain/galleryImport.ts'),
      ]);
      const name = checkGalleryPoolName(options.poolName ?? defaultGalleryPoolName(new Date()));
      if (!name.ok) return { ok: false, code: 'INVALID_ARGUMENT', message: name.message };
      // 和「從相簿加入圖片」同一條路：只是挑選器換成 cacheDir 裡的檔案
      const picked = await pickGalleryImages({}, { pickImages: () => LifeSyncGallery.importFromCache({ paths }) });
      if (!picked.ok) return { ok: false, code: picked.code, message: picked.message };
      const plan = planGalleryImport(picked, { id: crypto.randomUUID(), poolName: name.name, rarity });
      const prize = plan?.prize ?? null;
      if (prize) {
        controller.apply((prev) => ({ ...prev, lotteryPrizes: { ...prev.lotteryPrizes, [rarity]: [...prev.lotteryPrizes[rarity], prize] } }));
        markGalleryChanged();
      }
      return {
        ok: true,
        names: picked.names,
        added: plan?.added ?? 0,
        failed: plan?.failed ?? 0,
        failureCodes: picked.items.flatMap((i) => (i.ok ? [] : [i.code])),
        prizeId: prize?.id ?? null,
        headline: plan?.headline ?? '',
      };
    },
    async galleryStatus() {
      return (await gallerySync())?.getStatus() ?? null;
    },
    async galleryPass() {
      const g = await gallerySync();
      if (!g) return null;
      const runPass = (g as unknown as Coordinator).runPass;
      if (typeof runPass === 'function') await runPass.call(g);
      return g.getStatus();
    },
    async galleryEnsure(name, autoDownload = 'always') {
      const g = await gallerySync();
      return g ? g.ensureLocal(name, { autoDownload }) : null;
    },
    async galleryDownloadAll() {
      const g = await gallerySync();
      return g ? g.downloadAll() : null;
    },
    async galleryStopDownloadAll() {
      (await gallerySync())?.stopDownloadAll();
    },
  };
}

/** 包一層控制器（只是轉接）；extras 是圖庫、完整備份入口的實作（不給用預設的） */
export function createSyncDebugHook(controller: SyncController, extras: SyncDebugExtras = defaultSyncDebugExtras(controller)): SyncDebugHook {
  return {
    ...extras,
    status: () => controller.getStatus(),
    syncNow: (trigger = 'manual') => controller.syncNow(trigger),
    currentData: () => controller.currentData(),
    apply: (action) => controller.apply(action),
    deviceId: () => controller.getStatus().deviceId,
    createSavepoint: (name = null) => controller.createSavepoint({ name }),
    listRestorePoints: async () => plainList(await controller.listRestorePoints()),
    restorePoint: async (id) => {
      const list = await controller.listRestorePoints();
      const point = list?.points.find((p) => p.id === id);
      if (!point) return { ok: false, error: `restore point not found: ${id}`, code: 'NOT_FOUND' };
      return controller.restorePoint(point);
    },
    deleteSavepoint: (id) => controller.deleteSavepoint(id),
    resolveConflict: (choice) => controller.resolveConflict(choice),
  };
}

export interface DebugHookGate {
  platform: PlatformKind;
  /** 手機才會問：是不是測試版 */
  isTestBuild: () => Promise<boolean>;
  /** 電腦版才會問：新同步用哪一份雲端設定（test＝沙盒 --new-sync；user＝用戶在設定頁打開的）。不給＝不掛 */
  desktopConfigSource?: () => Promise<NewSyncConfigSource | null>;
}

/**
 * 要不要掛除錯掛鉤：沒有控制器一律不掛；電腦版只有雲端設定來源是 test（沙盒加 --new-sync）才掛，
 * 用戶自己打開的（user）、問不到或出錯都不掛；手機只有測試版掛；瀏覽器不掛。isTestBuild 出錯當成不是測試版
 */
export async function shouldInstallSyncDebugHook(controller: SyncController | null, gate: DebugHookGate): Promise<boolean> {
  if (!controller) return false;
  if (gate.platform === 'electron') {
    if (!gate.desktopConfigSource) return false;
    try {
      return (await gate.desktopConfigSource()) === 'test';
    } catch {
      return false;
    }
  }
  if (gate.platform !== 'capacitor') return false;
  try {
    return (await gate.isTestBuild()) === true;
  } catch {
    return false;
  }
}

/** 問主程序這次啟動的新同步用哪一份雲端設定（沒開、問不到時 null） */
async function desktopConfigSourceFromMain(): Promise<NewSyncConfigSource | null> {
  const api = typeof window !== 'undefined' ? window.electronAPI : undefined;
  if (!api || typeof api.newSyncSettingGet !== 'function') return null;
  const result = await api.newSyncSettingGet();
  return result?.active === true ? result.configSource : null;
}

type HookTarget = Record<string, unknown>;

/**
 * 符合條件時把掛鉤掛到 target（預設 window）上；回傳有沒有掛。
 * gate 不給時用真的環境判斷（detectPlatform、buildInfo.ts 的 isTestBuild；後者在手機上才載入）
 */
export async function installSyncDebugHook(
  controller: SyncController | null,
  gate?: DebugHookGate,
  target: HookTarget | undefined = typeof window !== 'undefined' ? (window as unknown as HookTarget) : undefined,
): Promise<boolean> {
  if (!target || !controller) return false;
  const resolved: DebugHookGate = gate ?? {
    platform: detectPlatform(),
    isTestBuild: () => import('./buildInfo.ts').then((m) => m.isTestBuild()),
    desktopConfigSource: desktopConfigSourceFromMain,
  };
  if (!(await shouldInstallSyncDebugHook(controller, resolved))) return false;
  target[SYNC_DEBUG_GLOBAL] = createSyncDebugHook(controller);
  return true;
}
