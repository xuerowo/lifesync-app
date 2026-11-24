// 手機上 App 退到背景時，把還在等的存檔馬上存完。
//
// 為什麼：資料在修改後 500 毫秒才存（AppDataContext），電腦版關窗時有 saveDataSync 同步補存；
// 手機沒有「關窗」，App 退到背景（回主畫面、切到別的 App、關螢幕）之後隨時可能被滑掉或被系統關掉，
// 剛改完就離開的話，那 500 毫秒內的修改會不見。所以手機一退到背景就立刻存，不等計時器。
// 電腦版和瀏覽器模式不裝（行為不變）。
// 手機有新同步控制器時（src/platform/phoneSync.ts），進背景的存檔改由控制器做（它接了同一個 'pause'，
// 先存好再同步），AppDataContext 這時傳進來的 flush 什麼都不做，免得兩邊搶著存同一份。

import { App } from '@capacitor/app';
import { detectPlatform } from './detect.ts';
import type { PlatformKind } from './detect.ts';

/** 排在稍後執行、但可以提早執行或取消的一件事（存檔的延遲計時器） */
export interface PendingRun {
  /** 排定 delayMs 後執行 run；之前排的還沒執行的話換成這一個 */
  schedule(run: () => void, delayMs: number): void;
  /** 取消還沒執行的那一件 */
  cancel(): void;
  /** 還沒執行的話現在就執行；回傳有沒有執行 */
  flush(): boolean;
}

export interface Timers {
  setTimeout: (fn: () => void, ms: number) => unknown;
  clearTimeout: (id: unknown) => void;
}

const defaultTimers: Timers = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: id => clearTimeout(id as ReturnType<typeof setTimeout>),
};

export function createPendingRun(timers: Timers = defaultTimers): PendingRun {
  let pending: { id: unknown; run: () => void } | null = null;
  const cancel = () => {
    if (!pending) return;
    timers.clearTimeout(pending.id);
    pending = null;
  };
  return {
    schedule(run, delayMs) {
      cancel();
      const entry = {
        run,
        id: timers.setTimeout(() => {
          if (pending === entry) pending = null;
          run();
        }, delayMs),
      };
      pending = entry;
    },
    cancel,
    flush() {
      if (!pending) return false;
      const { run } = pending;
      cancel();
      run();
      return true;
    },
  };
}

/** 測試時換成假的 */
export interface BackgroundSources {
  platform: PlatformKind;
  /** @capacitor/app 的 addListener('pause', …)；回傳取消登記的函式（可以是 Promise） */
  onAppPause: (listener: () => void) => Promise<{ remove: () => unknown }> | { remove: () => unknown };
  doc: Pick<Document, 'addEventListener' | 'removeEventListener' | 'visibilityState'> | undefined;
}

const defaultSources = (): BackgroundSources => ({
  platform: detectPlatform(),
  onAppPause: listener => App.addListener('pause', listener),
  doc: typeof document !== 'undefined' ? document : undefined,
});

/**
 * 手機（Capacitor）上，App 退到背景時呼叫 flush：@capacitor/app 的 pause 事件，以及畫面變成看不見（visibilitychange → hidden）。
 * 兩個都可能發生，flush 要能重複呼叫（沒有等著存的就什麼都不做）。電腦版、瀏覽器模式什麼都不裝。
 * 回傳取消登記的函式。
 */
export function installFlushOnBackground(flush: () => void, sources: BackgroundSources = defaultSources()): () => void {
  if (sources.platform !== 'capacitor') return () => {};
  const { doc } = sources;
  const onVisibility = () => {
    if (doc?.visibilityState === 'hidden') flush();
  };
  doc?.addEventListener('visibilitychange', onVisibility);
  let removed = false;
  let handle: { remove: () => unknown } | null = null;
  void Promise.resolve(sources.onAppPause(flush)).then(h => {
    if (removed) void h.remove();
    else handle = h;
  });
  return () => {
    removed = true;
    doc?.removeEventListener('visibilitychange', onVisibility);
    if (handle) void handle.remove();
  };
}
