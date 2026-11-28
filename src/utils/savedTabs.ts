// 畫面記住的分頁（App.tsx 開啟時照 localStorage 回到上次的分頁）。

/** 記住目前分頁的 localStorage 鍵（App.tsx 開啟時照它回到上次的分頁） */
export const SAVED_TAB_KEYS = ['activeTab', 'taskSubTab', 'rewardSubTab'] as const;

/**
 * 重新載入前先忘掉記住的分頁：出錯的常常是某一個分頁的畫面，重新載入後若又回到同一頁，
 * 就會一直卡在錯誤頁、連「設定」都進不去（沒辦法還原備份）。忘掉後會從預設的分頁開始。
 */
export function forgetSavedTabs(storage: Pick<Storage, 'removeItem'> | null | undefined = globalThis.localStorage) {
  for (const key of SAVED_TAB_KEYS) {
    try {
      storage?.removeItem(key);
    } catch {
      // 讀寫不了 localStorage 時照樣重新載入
    }
  }
}
