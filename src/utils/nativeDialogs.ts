// 在 Electron 裡把 window.alert／window.confirm 換成由主程序顯示的 Windows 標準訊息框。
//
// 原因：Electron 在 Windows 上，畫面原生的 alert／confirm 關掉之後，頁面常會失去鍵盤焦點，
// 點輸入框不會出現游標、打不了字，要切到別的視窗再切回來才恢復。
// 主程序那邊（electron/main.ts 的 dialog-alert-sync／dialog-confirm-sync）會指定父視窗顯示，
// 關掉後再把焦點還給頁面。呼叫端照舊寫 alert(...)／confirm(...)，不用改。
// 瀏覽器模式（沒有 electronAPI）維持瀏覽器原本的對話框。
//
// 另外有 confirmDestructive(...)（第 6 階段）：會改資料、不能輕易復原的確認（啟用時換成雲端的資料、關閉自動同步、
// 清掉沒用到的圖片…），訊息框的預設按鈕（按 Enter）是「取消」。一般的 confirm 預設是「確定」，行為不變。
// 電腦版裝在 window.confirmDestructive（自動測試可以像 window.confirm 一樣換掉它）；沒有時（瀏覽器模式、手機）用一般的 confirm。

import type { ElectronAPI } from '../types/electronApi.ts';

/** 換掉 alert／confirm 需要的 api（confirmDestructiveSync 是之後加的：舊的 preload 沒有時，改用 confirmSync） */
type DialogApi = Pick<ElectronAPI, 'alertSync' | 'confirmSync'> & Partial<Pick<ElectronAPI, 'confirmDestructiveSync'>>;

/** 照瀏覽器的規則把參數轉成字串：沒給或 undefined 是空字串，其他（含 null）用 String() 轉 */
export function toDialogText(message?: unknown): string {
  return message === undefined ? '' : String(message);
}

/** 用 preload 提供的 api 做出 alert／confirm 的替代品（純函式，方便測試） */
export function createNativeDialogs(api: DialogApi): {
  alert(message?: unknown): void;
  confirm(message?: unknown): boolean;
  confirmDestructive(message?: unknown): boolean;
} {
  return {
    alert(message) {
      api.alertSync(toDialogText(message));
    },
    confirm(message) {
      return api.confirmSync(toDialogText(message)) === true;
    },
    confirmDestructive(message) {
      const text = toDialogText(message);
      return (typeof api.confirmDestructiveSync === 'function' ? api.confirmDestructiveSync(text) : api.confirmSync(text)) === true;
    },
  };
}

/**
 * 換掉 alert／confirm 用得到的部分（window 符合）。
 * alert、confirm 寫成方法的形式：window 的版本參數是 string，方法的參數檢查比較寬鬆，window 才傳得進來
 */
export interface NativeDialogTarget {
  electronAPI?: Partial<DialogApi>;
  alert(message?: unknown): void;
  confirm(message?: unknown): boolean;
  confirmDestructive?: (message?: unknown) => boolean;
}

/** 有 Electron 的 api 時換掉 target（通常是 window）的 alert／confirm，並裝上 confirmDestructive；回傳有沒有換 */
export function installNativeDialogs(target: NativeDialogTarget | null | undefined): boolean {
  const api = target?.electronAPI;
  if (!target || !api || typeof api.confirmSync !== 'function' || typeof api.alertSync !== 'function') return false;
  // 上一行已經確認兩個函式都有
  const { alert, confirm, confirmDestructive } = createNativeDialogs(api as DialogApi);
  target.alert = alert;
  target.confirm = confirm;
  target.confirmDestructive = confirmDestructive;
  return true;
}

/** confirmDestructive 要用到的部分（window 符合） */
export type DestructiveConfirmTarget = Pick<NativeDialogTarget, 'confirm' | 'confirmDestructive'>;

/**
 * 會改資料、不能輕易復原的確認：電腦版的訊息框預設按鈕是「取消」（按 Enter 不會改到資料）。
 * 只有按「確定」才回 true。沒有裝 confirmDestructive 時（瀏覽器模式、手機）用一般的 confirm
 */
export function confirmDestructive(message: string, target: DestructiveConfirmTarget | null | undefined = typeof window === 'undefined' ? null : window): boolean {
  if (!target) return false;
  if (typeof target.confirmDestructive === 'function') return target.confirmDestructive(message) === true;
  return target.confirm(message) === true;
}
