// 新同步打開時（只在沙盒加 --new-sync），畫面自己呼叫 window.close() 也要先做關窗前同步（A59）。
//
// Electron 裡畫面的 window.close() 不會發視窗的 close 事件，所以主程序的關窗前同步（electron/newSyncMain.ts 的 setupCloseSync）
// 攔不到。這裡把 window.close 換成「請主程序關」（sync-request-close）：主程序用 win.close() 關，
// 就和按標題列的 X 一樣，先藏視窗、同步（最多約 3.5 秒）、Windows 登出關機時不等、畫面卡住也會強制關。
// 主程序沒接手（回 false、沒有處理程序）時，照原本的 window.close() 關，絕不讓視窗關不掉。
//
// 只有 src/platform/desktopSync.ts 的控制器會呼叫（只換一次）；新同步沒開時控制器不存在，window.close 完全不動。

/** 有 close() 的對象（瀏覽器的 window；測試給假的） */
export interface ClosableTarget {
  close: () => void;
}

/** 把 target.close 換成先請主程序關（requestClose 回 true＝主程序接手）；回傳換回原本 close 的函式 */
export function routeWindowCloseThroughMain(target: ClosableTarget, requestClose: () => Promise<unknown>): () => void {
  const original = target.close;
  const closeDirectly = () => {
    original.call(target);
  };
  target.close = () => {
    let request: Promise<unknown>;
    try {
      request = requestClose();
    } catch {
      closeDirectly();
      return;
    }
    void Promise.resolve(request).then(
      (accepted) => {
        if (accepted !== true) closeDirectly();
      },
      () => closeDirectly(),
    );
  };
  return () => {
    target.close = original;
  };
}
