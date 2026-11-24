// 手機退到背景時把還在等的存檔馬上存完（src/platform/flushOnBackground.ts）
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPendingRun, installFlushOnBackground } from '../src/platform/flushOnBackground.ts';
import type { BackgroundSources } from '../src/platform/flushOnBackground.ts';

describe('createPendingRun', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('時間到才執行；連續排只執行最後一個', () => {
    const pending = createPendingRun();
    const first = vi.fn();
    const second = vi.fn();
    pending.schedule(first, 500);
    vi.advanceTimersByTime(300);
    pending.schedule(second, 500);
    vi.advanceTimersByTime(499);
    expect(second).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledTimes(1);
  });

  it('flush 現在就執行，之後計時器不會再執行一次', () => {
    const pending = createPendingRun();
    const run = vi.fn();
    pending.schedule(run, 500);
    expect(pending.flush()).toBe(true);
    expect(run).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1000);
    expect(run).toHaveBeenCalledTimes(1);
    // 沒有等著的就什麼都不做
    expect(pending.flush()).toBe(false);
  });

  it('已經執行過、或取消了，flush 不會再執行', () => {
    const pending = createPendingRun();
    const run = vi.fn();
    pending.schedule(run, 500);
    vi.advanceTimersByTime(500);
    expect(pending.flush()).toBe(false);
    pending.schedule(run, 500);
    pending.cancel();
    expect(pending.flush()).toBe(false);
    vi.advanceTimersByTime(1000);
    expect(run).toHaveBeenCalledTimes(1);
  });
});

describe('installFlushOnBackground', () => {
  const fakeSources = (platform: BackgroundSources['platform']) => {
    const listeners = new Map<string, () => void>();
    let pauseListener: (() => void) | null = null;
    const remove = vi.fn();
    const doc = {
      visibilityState: 'visible' as DocumentVisibilityState,
      addEventListener: vi.fn((type: string, fn: () => void) => listeners.set(type, fn)),
      removeEventListener: vi.fn((type: string) => listeners.delete(type)),
    };
    const sources: BackgroundSources = {
      platform,
      onAppPause: (listener) => {
        pauseListener = listener;
        return Promise.resolve({ remove });
      },
      doc: doc as unknown as BackgroundSources['doc'],
    };
    return {
      sources, doc, remove,
      pause: () => pauseListener?.(),
      hasPauseListener: () => pauseListener != null,
      visibility: (state: DocumentVisibilityState) => {
        doc.visibilityState = state;
        listeners.get('visibilitychange')?.();
      },
    };
  };

  it('手機：App 退到背景（pause）、畫面變成看不見時都會存', async () => {
    const fake = fakeSources('capacitor');
    const flush = vi.fn();
    const uninstall = installFlushOnBackground(flush, fake.sources);
    fake.pause();
    expect(flush).toHaveBeenCalledTimes(1);
    fake.visibility('visible');
    expect(flush).toHaveBeenCalledTimes(1);
    fake.visibility('hidden');
    expect(flush).toHaveBeenCalledTimes(2);

    await Promise.resolve();
    uninstall();
    expect(fake.remove).toHaveBeenCalled();
    expect(fake.doc.removeEventListener).toHaveBeenCalledWith('visibilitychange', expect.any(Function));
  });

  it('還沒登記完就取消，也會把 pause 的登記拿掉', async () => {
    const fake = fakeSources('capacitor');
    const uninstall = installFlushOnBackground(vi.fn(), fake.sources);
    uninstall();
    await Promise.resolve();
    await Promise.resolve();
    expect(fake.remove).toHaveBeenCalled();
  });

  it('電腦版、瀏覽器模式什麼都不裝（行為不變）', () => {
    for (const platform of ['electron', 'browser'] as const) {
      const fake = fakeSources(platform);
      const flush = vi.fn();
      installFlushOnBackground(flush, fake.sources);
      expect(fake.hasPauseListener()).toBe(false);
      expect(fake.doc.addEventListener).not.toHaveBeenCalled();
      fake.visibility('hidden');
      expect(flush).not.toHaveBeenCalled();
    }
  });
});
