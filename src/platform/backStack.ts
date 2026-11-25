// Android 返回鍵（含手勢返回）要做什麼的登記表。純邏輯，不碰 Capacitor，電腦版也能放心載入。
//
// 每按一次返回，照這個順序只做一件事：
// 1. 有開著的視窗（編輯框、抽卡畫面、放大圖片…）：關掉最上面那一個（最後打開的先關）。
//    關法和按 X／取消一樣，例如筆記有沒存的修改時照樣先問。沒有安全關法的視窗（例如還沒翻開的卡包）
//    登記的是「什麼都不做」，返回鍵就被吃掉，不會跳到後面的步驟。
// 2. 沒有視窗：在「規劃」或「獎勵庫」而且不在第一個小分頁 → 回到第一個小分頁（計畫清單／抽卡大廳）。
// 3. 不在「維度」分頁 → 回到「維度」。
// 4. 都沒有 → 交給呼叫端把 App 縮到背景（見 backButton.ts）。
//
// 視窗用 useBackHandler（src/hooks/useBackHandler.ts）登記；分頁的部分由 App.tsx 用 useBackNavigation 登記。
// 電腦版也會登記（只是記在記憶體裡），但只有 Android 的返回鍵會來讀，所以電腦版的行為完全不變。

/** 關掉一個視窗（或什麼都不做＝吃掉這次返回） */
export type BackHandler = () => void;
/** 分頁導覽：有換分頁就回傳 true；已經在最前面、沒得退回時回傳 false */
export type NavigationHandler = () => boolean;

export interface BackStack {
  /** 登記一個開著的視窗，放在最上面；回傳這次登記的號碼（取消登記時用） */
  push(handler: BackHandler): number;
  /**
   * 用號碼取消登記。只拿掉這一次登記，不管它在不在最上面；已經拿掉的號碼再拿一次不會出事。
   * 用號碼而不是「拿掉最上面那個」：React 開發模式（StrictMode）會把 effect 先跑、先清、再跑一次，
   * 視窗也可能不照打開的相反順序關，只認號碼才不會拿錯別人的。
   */
  remove(token: number): boolean;
  /** 設定分頁導覽（同時只有一個）；回傳取消用的函式，只會取消自己設的那一個 */
  setNavigation(handler: NavigationHandler): () => void;
  /** 按一次返回：回傳 true＝App 自己處理掉了；false＝已經沒得退，該離開（縮到背景） */
  handleBack(): boolean;
  /** 目前登記了幾個視窗（測試、除錯用） */
  size(): number;
}

export function createBackStack(): BackStack {
  let entries: { token: number; handler: BackHandler }[] = [];
  let nextToken = 1;
  let navigation: { handler: NavigationHandler } | null = null;

  return {
    push(handler) {
      const token = nextToken++;
      entries.push({ token, handler });
      return token;
    },
    remove(token) {
      const before = entries.length;
      entries = entries.filter((e) => e.token !== token);
      return entries.length !== before;
    },
    setNavigation(handler) {
      // 包一層物件當作這次設定的身分：同一個函式設兩次也分得出是哪一次
      const slot = { handler };
      navigation = slot;
      return () => {
        if (navigation === slot) navigation = null;
      };
    },
    handleBack() {
      const top = entries[entries.length - 1];
      if (top) {
        top.handler();
        return true;
      }
      return navigation ? navigation.handler() : false;
    },
    size() {
      return entries.length;
    },
  };
}

/** 整個 App 共用的一份（useBackHandler、useBackNavigation、backButton.ts 都用它） */
export const backStack: BackStack = createBackStack();

// 各分頁的「第一個」：App.tsx 打開時沒有記錄就用這些，返回鍵也是退回這些
export const DEFAULT_TAB = 'indicators';
export const DEFAULT_TASK_SUB_TAB = 'list';
export const DEFAULT_REWARD_SUB_TAB = 'lottery';

export interface BackNavState {
  activeTab: string;
  taskSubTab: string;
  rewardSubTab: string;
}

/** 沒有開著的視窗時，按返回要換到哪裡 */
export type BackNavStep =
  | { kind: 'taskSubTab' | 'rewardSubTab' | 'tab'; to: string }
  | { kind: 'leave' };

/**
 * 算出返回鍵的分頁導覽（上面第 2～4 步）。只看目前所在的大分頁的小分頁：
 * 例如在「維度」時，「規劃」裡記著的小分頁是什麼都不管，直接離開。
 */
export function backNavStep({ activeTab, taskSubTab, rewardSubTab }: BackNavState): BackNavStep {
  if (activeTab === 'tasks' && taskSubTab !== DEFAULT_TASK_SUB_TAB) return { kind: 'taskSubTab', to: DEFAULT_TASK_SUB_TAB };
  if (activeTab === 'rewards' && rewardSubTab !== DEFAULT_REWARD_SUB_TAB) return { kind: 'rewardSubTab', to: DEFAULT_REWARD_SUB_TAB };
  if (activeTab !== DEFAULT_TAB) return { kind: 'tab', to: DEFAULT_TAB };
  return { kind: 'leave' };
}
