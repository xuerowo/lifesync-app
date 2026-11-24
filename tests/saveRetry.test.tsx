import { describe, it, expect } from 'vitest';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  saveRetryDelay, saveResultError, toSaveFailure, describeSaveError, SAVE_RETRY_DELAYS_MS,
} from '../src/domain/saveRetry.ts';
import SaveErrorBanner from '../src/components/Shared/SaveErrorBanner.tsx';

// 下面的 `!`：這些情況一定有錯誤（或提示文字），是 null 時測試本來就該失敗

describe('saveRetryDelay', () => {
  it('依序 2、5、10、30、60 秒，之後固定 60 秒', () => {
    expect([1, 2, 3, 4, 5, 6, 50].map(saveRetryDelay)).toEqual([2000, 5000, 10000, 30000, 60000, 60000, 60000]);
  });

  it('奇怪的次數當成第 1 次', () => {
    expect(saveRetryDelay(0)).toBe(SAVE_RETRY_DELAYS_MS[0]);
    expect(saveRetryDelay(-3)).toBe(SAVE_RETRY_DELAYS_MS[0]);
    expect(saveRetryDelay(NaN)).toBe(SAVE_RETRY_DELAYS_MS[0]);
  });
});

describe('saveResultError', () => {
  it('成功或舊版回傳值（沒有 success 欄位）都不算錯', () => {
    expect(saveResultError({ success: true })).toBeNull();
    expect(saveResultError({ success: true, superseded: true })).toBeNull();
    expect(saveResultError(undefined)).toBeNull();
  });

  it('失敗時保留錯誤碼與訊息', () => {
    const err = saveResultError({ success: false, code: 'EPERM', error: 'operation not permitted' });
    expect(err).toBeInstanceOf(Error);
    expect(err!.code).toBe('EPERM');
    expect(err!.message).toBe('operation not permitted');
  });

  it('沒有錯誤碼時用 SAVE_FAILED', () => {
    expect(saveResultError({ success: false })!.code).toBe('SAVE_FAILED');
  });
});

describe('toSaveFailure', () => {
  const now = new Date('2026-11-20T01:00:00Z');

  it('一般失敗：記下次數與下一次重試的等待時間', () => {
    const f = toSaveFailure(Object.assign(new Error('busy'), { code: 'EBUSY' }), 3, now);
    expect(f).toEqual({ code: 'EBUSY', error: 'busy', blocked: false, failures: 3, retryInMs: 10000, at: now.toISOString() });
  });

  it('SAVE_BLOCKED（讀檔失敗而被擋下）：不排自動重試', () => {
    const f = toSaveFailure(Object.assign(new Error('blocked'), { code: 'SAVE_BLOCKED' }), 1, now);
    expect(f.blocked).toBe(true);
    expect(f.retryInMs).toBeNull();
  });

  it('丟出的不是 Error 也能處理', () => {
    const f = toSaveFailure('boom', 1, now);
    expect(f.code).toBe('SAVE_FAILED');
    expect(f.error).toBe('boom');
  });

  it('錯誤代碼不是文字時當成未知的錯誤，不會出錯', () => {
    for (const code of [500, { nested: true }, true, '']) {
      const f = toSaveFailure({ code, message: 'x' }, 1, now);
      expect(f.code).toBe('SAVE_FAILED');
      expect(f.blocked).toBe(false);
      expect(describeSaveError(f)!.lines[0]).toBe('存檔時發生錯誤。');
    }
  });

  it('錯誤訊息不是文字時轉成文字；沒有 toString 的物件也不會出錯', () => {
    expect(toSaveFailure({ code: 'EBUSY', message: 42 }, 1, now).error).toBe('42');
    const bare = Object.assign(Object.create(null), { code: 'EBUSY' });
    expect(toSaveFailure(bare, 1, now)).toMatchObject({ code: 'EBUSY', error: '存檔失敗' });
    expect(toSaveFailure(null, 1, now)).toMatchObject({ code: 'SAVE_FAILED', error: '存檔失敗' });
  });
});

describe('describeSaveError', () => {
  it('沒有錯誤時不顯示', () => {
    expect(describeSaveError(null)).toBeNull();
  });

  it('一般失敗：說「沒存到」、白話原因、會自動重試、可以手動重試', () => {
    const text = describeSaveError(toSaveFailure(Object.assign(new Error('x'), { code: 'EPERM' }), 2));
    expect(text!.title).toContain('還沒有存到');
    expect(text!.lines.join('')).toContain('鎖住');
    expect(text!.lines.join('')).toContain('約 5 秒後');
    expect(text!.canRetry).toBe(true);
  });

  it('瀏覽器模式連不到伺服器、伺服器回錯誤', () => {
    expect(describeSaveError(toSaveFailure({ code: 'SERVER_UNREACHABLE', message: 'Failed to fetch' }, 1))!.lines[0]).toContain('連不到');
    expect(describeSaveError(toSaveFailure({ code: 'HTTP_500', message: 'x' }, 1))!.lines[0]).toContain('回報錯誤');
    expect(describeSaveError(toSaveFailure({ code: 'ENOSPC', message: 'x' }, 1))!.lines[0]).toContain('空間不足');
  });

  it('SAVE_BLOCKED：說明暫停存檔，沒有重試按鈕', () => {
    const text = describeSaveError(toSaveFailure({ code: 'SAVE_BLOCKED', message: 'x' }, 1));
    expect(text!.title).toContain('暫停');
    expect(text!.canRetry).toBe(false);
  });
});

describe('describeSaveError（手機的說法）', () => {
  it('手機上不說「硬碟」「關閉程式」', () => {
    const normal = describeSaveError(toSaveFailure({ code: 'WRITE_FAILED', message: 'x' }, 1), 'phone')!;
    const blocked = describeSaveError(toSaveFailure({ code: 'SAVE_BLOCKED', message: 'x' }, 1), 'phone')!;
    for (const text of [normal, blocked]) {
      const all = [text.title, ...text.lines].join('');
      expect(all).not.toContain('硬碟');
      expect(all).not.toContain('關閉程式');
    }
    expect(normal.title).toBe('最近的修改還沒有存到手機裡');
    expect(blocked.lines.join('')).toContain('手機儲存空間');
    expect(blocked.lines.join('')).toContain('把 App 關掉再打開');
    expect(describeSaveError(toSaveFailure({ code: 'ENOSPC', message: 'x' }, 1), 'phone')!.lines[0]).toContain('手機儲存空間不足');
  });

  it('沒指定時照舊用電腦的說法', () => {
    expect(describeSaveError(toSaveFailure({ code: 'EBUSY', message: 'x' }, 1))!.title).toBe('最近的修改還沒有存到硬碟');
  });
});

describe('FORMAT_TOO_NEW（資料檔是比較新版本的程式存的）', () => {
  it('當成被擋下：不自動重試，沒有重試按鈕', () => {
    const f = toSaveFailure({ code: 'FORMAT_TOO_NEW', message: 'x' }, 1);
    expect(f.blocked).toBe(true);
    expect(f.retryInMs).toBeNull();
    expect(describeSaveError(f)!.canRetry).toBe(false);
    expect(describeSaveError(f, 'phone')!.canRetry).toBe(false);
  });

  it('電腦的說法：請更新程式；不說「讀不到資料檔」', () => {
    const text = describeSaveError(toSaveFailure({ code: 'FORMAT_TOO_NEW', message: 'x' }, 1))!;
    const all = [text.title, ...text.lines].join('');
    expect(text.title).toContain('暫停');
    expect(all).toContain('比較新版本');
    expect(all).toContain('更新到最新版');
    expect(all).not.toContain('沒有成功讀到');
  });

  it('手機的說法：請更新 App；不說「硬碟」「關閉程式」', () => {
    const text = describeSaveError(toSaveFailure({ code: 'FORMAT_TOO_NEW', message: 'x' }, 1), 'phone')!;
    const all = [text.title, ...text.lines].join('');
    expect(all).toContain('LifeSync App 更新到最新版');
    expect(all).not.toContain('硬碟');
    expect(all).not.toContain('關閉程式');
  });

  it('紅色提示沒有「立即重試」', () => {
    const html = renderToStaticMarkup(
      <SaveErrorBanner saveError={toSaveFailure({ code: 'FORMAT_TOO_NEW', message: 'x' }, 1)} onRetry={() => {}} device="computer" />,
    );
    expect(html).toContain('FORMAT_TOO_NEW');
    expect(html).not.toContain('立即重試');
  });
});

describe('SaveErrorBanner', () => {
  it('沒有錯誤時什麼都不顯示', () => {
    expect(renderToStaticMarkup(<SaveErrorBanner saveError={null} onRetry={() => {}} />)).toBe('');
  });

  it('失敗時顯示紅色提示、錯誤代碼與「立即重試」', () => {
    const html = renderToStaticMarkup(
      <SaveErrorBanner saveError={toSaveFailure({ code: 'EBUSY', message: 'resource busy' }, 1)} onRetry={() => {}} />,
    );
    expect(html).toContain('最近的修改還沒有存到硬碟');
    expect(html).toContain('EBUSY');
    expect(html).toContain('立即重試');
    expect(html).toContain('role="alert"');
  });

  it('device="phone" 時用手機的說法', () => {
    const html = renderToStaticMarkup(
      <SaveErrorBanner saveError={toSaveFailure({ code: 'WRITE_FAILED', message: 'x' }, 1)} onRetry={() => {}} device="phone" />,
    );
    expect(html).toContain('最近的修改還沒有存到手機裡');
    expect(html).not.toContain('硬碟');
  });

  it('重試中按鈕停用', () => {
    const html = renderToStaticMarkup(
      <SaveErrorBanner saveError={toSaveFailure({ code: 'EBUSY', message: 'x' }, 1)} isRetrying onRetry={() => {}} />,
    );
    expect(html).toContain('重試中…');
    expect(html).toContain('disabled=""');
  });

  it('SAVE_BLOCKED 沒有重試按鈕', () => {
    const html = renderToStaticMarkup(
      <SaveErrorBanner saveError={toSaveFailure({ code: 'SAVE_BLOCKED', message: 'x' }, 1)} onRetry={() => {}} />,
    );
    expect(html).toContain('存檔已暫停');
    expect(html).not.toContain('立即重試');
  });
});
