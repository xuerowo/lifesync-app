// 畫面記住的分頁（App.tsx 開啟時照 localStorage 回到上次的分頁）。

/** 記住目前分頁、檢視的 localStorage 鍵（App.tsx 開啟時照它回到上次的位置） */
export const SAVED_TAB_KEYS = ['activeTab', 'taskSubTab', 'planView', 'rewardSubTab', 'hallView'] as const;

export type SavedTabKey = (typeof SAVED_TAB_KEYS)[number];

/**
 * 讀記住的分頁：沒有記錄、讀不到、或記的不是 allowed 裡的值（例如改版拿掉的分頁），都用 allowed 的第一個。
 * 不檢查的話，記著一個已經不存在的分頁，打開後那一區會整片空白。
 */
export function readSavedTab<T extends string>(
  key: SavedTabKey,
  allowed: readonly [T, ...T[]],
  storage: Pick<Storage, 'getItem'> | null | undefined = globalThis.localStorage,
): T {
  let saved: string | null = null;
  try {
    saved = storage?.getItem(key) ?? null;
  } catch {
    // 讀不了 localStorage 時從預設開始
  }
  return allowed.find((id) => id === saved) ?? allowed[0];
}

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
