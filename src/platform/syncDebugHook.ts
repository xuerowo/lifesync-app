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

import { detectPlatform } from './detect.ts';
import type { PlatformKind } from './detect.ts';
import type { DesktopSyncStatus, SyncController, WholeRestoreBegin } from './desktopSync.ts';
import type { CreateSavepointResult, DeleteSavepointResult, RestorePointList, SyncOutcome } from '../sync/engine.ts';
import type { RestorePoint } from '../sync/savepoints.ts';
import type { LifeSyncData } from '../types/data.ts';
import type { NewSyncConfigSource } from '../shared/newSyncSetting.ts';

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
}

const plainPoint = (point: RestorePoint): DebugRestorePoint => {
  if (point.type !== 'legacy') return point;
  const { load: _load, ...rest } = point;
  return rest;
};

const plainList = (list: RestorePointList | null) => (list ? { points: list.points.map(plainPoint), cloudAvailable: list.cloudAvailable } : null);

/** 包一層控制器（只是轉接） */
export function createSyncDebugHook(controller: SyncController): SyncDebugHook {
  return {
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
