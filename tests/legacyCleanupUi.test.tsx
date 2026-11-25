// 第 6 階段 WP8：「清掉舊版雲端檔案…」卡片（src/components/Settings/LegacyCleanupCard.tsx）和它的文字
// （src/domain/legacyCleanupText.ts）。主程序是假的；內容都是編的測試資料。
// - 按了才列出計畫；還不能清時顯示原因（tooSoon 附最早可以清的時間），不給刪除按鈕
// - 可以清時顯示幾個、多大、每一種各幾個，和留著的檔的原因；刪除要先過畫面的確認（按取消就不呼叫主程序）
// - 結果：清好了、只清一部分（失敗時說明主備份還在）、主程序視窗按了取消、錯誤
import { act } from 'react';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import LegacyCleanupCard from '../src/components/Settings/LegacyCleanupCard.tsx';
import {
  CLEANUP_CANCELLED_TEXT,
  CLEANUP_GALLERY_SKIPPED_NOTE,
  CLEANUP_NOTHING_TEXT,
  CLEANUP_NOT_AVAILABLE_TEXT,
  cleanupBlockerText,
  cleanupDialogText,
  cleanupErrorText,
  cleanupKindLines,
  cleanupResultHeadline,
  cleanupSizeText,
  cleanupSummaryText,
  cleanupTimeText,
  confirmCleanupMessage,
} from '../src/domain/legacyCleanupText.ts';
import { LEGACY_CLEANUP_WAIT_MS, summarizeCleanupItems } from '../src/shared/legacyCleanup.ts';
import type { CleanupPlan, CleanupPlanResult, CleanupResult } from '../src/shared/legacyCleanup.ts';
import { findElement, installFakeDomGlobals, mountFake, reactProps } from './fakeDom.ts';
import type { FakeElement } from './fakeDom.ts';

beforeAll(() => installFakeDomGlobals(vi.stubGlobal));
afterAll(() => vi.unstubAllGlobals());

const settle = async () => {
  for (let i = 0; i < 10; i++) await act(async () => {});
};
const press = async (el: FakeElement) => {
  await act(async () => {
    (reactProps(el).onClick as (e: unknown) => void)({ stopPropagation: () => {}, preventDefault: () => {}, target: el, currentTarget: el });
  });
  await settle();
};
const findButton = (root: FakeElement, label: string) =>
  findElement(root, (el) => el.localName === 'button' && el.textContent.trim() === label);
const button = (root: FakeElement, label: string) => {
  const found = findButton(root, label);
  if (!found) throw new Error(`找不到按鈕「${label}」`);
  return found;
};

const MB = 1024 * 1024;
const ENABLED_AT = Date.UTC(2026, 10, 1, 4, 0);

const readyPlan = (patch: Partial<CleanupPlan> = {}): CleanupPlan => ({
  token: 'tok-1',
  blockers: [],
  items: [
    { path: '/gallery/a.png.e2ee', kind: 'gallery', size: 2 * MB },
    { path: '/gallery/b.png.e2ee', kind: 'gallery', size: 1 * MB },
    { path: '/lifesync_backup_e2ee.prev-20261101-010101Z.dat', kind: 'oldVersion', size: MB / 2 },
    { path: '/lifesync_backup_e2ee.dat', kind: 'mainBackup', size: MB / 2 },
  ],
  kept: [{ path: '/gallery/c.png.e2ee', reason: 'notInNewGallery' }],
  totalBytes: 4 * MB,
  enabledAt: ENABLED_AT,
  earliestAt: ENABLED_AT + LEGACY_CLEANUP_WAIT_MS,
  galleryCopySkipped: false,
  ...patch,
});

interface FakeApi {
  calls: string[];
  plan: CleanupPlanResult;
  execute: CleanupResult;
  api: { legacyCleanupPlan: () => Promise<CleanupPlanResult>; legacyCleanupExecute: (token: string) => Promise<CleanupResult> };
}

function fakeApi(): FakeApi {
  const f: FakeApi = {
    calls: [],
    plan: { ok: true, plan: readyPlan() },
    execute: { ok: true, status: 'done', deleted: [], skipped: [], failed: [] },
    api: {
      legacyCleanupPlan: async () => {
        f.calls.push('plan');
        return f.plan;
      },
      legacyCleanupExecute: async (token) => {
        f.calls.push(`execute:${token}`);
        return f.execute;
      },
    },
  };
  return f;
}

const mountCard = (f: FakeApi, answer = true, asked: string[] = []) =>
  mountFake(
    <LegacyCleanupCard
      api={f.api}
      confirmAction={(m) => {
        asked.push(m);
        return answer;
      }}
    />,
  );

describe('LegacyCleanupCard', () => {
  it('一開始只有說明和「清掉舊版雲端檔案…」，按了才問主程序', async () => {
    const f = fakeApi();
    const m = mountCard(f);
    expect(m.html()).toContain('清掉舊版雲端檔案');
    expect(f.calls).toEqual([]);
    expect(findButton(m.container, '刪除這些檔案…')).toBeNull();
    await press(button(m.container, '清掉舊版雲端檔案…'));
    expect(f.calls).toEqual(['plan']);
    expect(findButton(m.container, '重新檢查')).not.toBeNull();
  });

  it('可以清：顯示幾個、多大、每一種各幾個、留著的檔和原因；確認後用計畫的權杖刪，顯示結果', async () => {
    const f = fakeApi();
    f.execute = { ok: true, status: 'done', deleted: readyPlan().items.map((i) => i.path), skipped: [], failed: [] };
    const asked: string[] = [];
    const m = mountCard(f, true, asked);
    await press(button(m.container, '清掉舊版雲端檔案…'));
    const html = m.html();
    expect(html).toContain('會刪掉雲端上 4 個舊版檔案，共 4.0 MB');
    expect(html).toContain('舊圖庫的圖片（gallery 資料夾裡、已經複製到新同步圖庫的）：2 個');
    expect(html).toContain('舊的整份備份的舊版本：1 個');
    expect(html).toContain('lifesync_backup_e2ee.dat，以前「上傳到雲端」的那一份）：1 個');
    expect(html).toContain('會留著、不刪的 1 個');
    expect(html).toContain('/gallery/c.png.e2ee：新同步的圖庫裡沒有這張圖');
    expect(html).toContain('gallery 資料夾本身不會刪');
    expect(html).not.toContain('現在還不能清');
    expect(html).not.toContain(CLEANUP_GALLERY_SKIPPED_NOTE);

    await press(button(m.container, '刪除這些檔案…'));
    expect(asked).toHaveLength(1);
    expect(asked[0]).toContain('4 個舊版檔案（共 4.0 MB）');
    expect(asked[0]).toContain('不能復原');
    expect(f.calls).toEqual(['plan', 'execute:tok-1']);
    expect(m.html()).toContain('清好了：刪掉了 4 個舊版檔案。');
    // 權杖用過了：沒有刪除按鈕，要重新檢查
    expect(findButton(m.container, '刪除這些檔案…')).toBeNull();
    expect(findButton(m.container, '重新檢查')).not.toBeNull();
  });

  it('畫面的確認按取消：不呼叫主程序，計畫還在', async () => {
    const f = fakeApi();
    const m = mountCard(f, false);
    await press(button(m.container, '清掉舊版雲端檔案…'));
    await press(button(m.container, '刪除這些檔案…'));
    expect(f.calls).toEqual(['plan']);
    expect(findButton(m.container, '刪除這些檔案…')).not.toBeNull();
  });

  it('沒給 confirmAction 時，畫面的確認走預設按「取消」的那種（window.confirmDestructive），不是一般的 confirm', async () => {
    const f = fakeApi();
    const win = window as unknown as { confirm?: unknown; confirmDestructive?: unknown };
    const destructive = vi.fn(() => false);
    const plain = vi.fn(() => true);
    win.confirmDestructive = destructive;
    win.confirm = plain;
    try {
      const m = mountFake(<LegacyCleanupCard api={f.api} />);
      await press(button(m.container, '清掉舊版雲端檔案…'));
      await press(button(m.container, '刪除這些檔案…'));
      expect(destructive).toHaveBeenCalledTimes(1);
      expect(String((destructive.mock.calls[0] as unknown[])[0])).toContain('不能復原');
      expect(plain).not.toHaveBeenCalled();
      expect(f.calls).toEqual(['plan']);
      m.unmount();
    } finally {
      delete win.confirmDestructive;
      delete win.confirm;
    }
  });

  it('還不能清：列出每個原因（tooSoon 附最早可以清的時間），不給刪除按鈕', async () => {
    const f = fakeApi();
    const plan = readyPlan({ token: null, blockers: ['tooSoon', 'noSavepoint', 'galleryCopyIncomplete', 'deviceFileMissing'] });
    f.plan = { ok: true, plan };
    const m = mountCard(f);
    await press(button(m.container, '清掉舊版雲端檔案…'));
    const html = m.html();
    expect(html).toContain('現在還不能清');
    expect(html).toContain(cleanupTimeText(plan.earliestAt));
    expect(html).toContain('啟用新同步還不到 7 天');
    expect(html).toContain('還沒有存檔點');
    expect(html).toContain('舊圖庫還沒全部複製到新同步的圖庫');
    expect(html).toContain('找不到這台電腦的同步資料');
    expect(html).toContain('條件都符合之後，會刪掉雲端上 4 個舊版檔案');
    expect(findButton(m.container, '刪除這些檔案…')).toBeNull();
  });

  it('啟用時選了不複製舊圖庫：說明 gallery 裡的圖片為什麼留著，舊版本和主備份照樣可以刪', async () => {
    const f = fakeApi();
    f.plan = {
      ok: true,
      plan: readyPlan({
        galleryCopySkipped: true,
        items: readyPlan().items.filter((i) => i.kind !== 'gallery'),
        kept: [
          { path: '/gallery/a.png.e2ee', reason: 'sizeMismatch' },
          { path: '/gallery/c.png.e2ee', reason: 'notInNewGallery' },
        ],
        totalBytes: MB,
      }),
    };
    const m = mountCard(f);
    await press(button(m.container, '清掉舊版雲端檔案…'));
    const html = m.html();
    expect(html).toContain(CLEANUP_GALLERY_SKIPPED_NOTE);
    expect(CLEANUP_GALLERY_SKIPPED_NOTE).toContain('不複製舊圖庫');
    expect(CLEANUP_GALLERY_SKIPPED_NOTE).toContain('舊的整份備份和它的舊版本');
    expect(html).toContain('會刪掉雲端上 2 個舊版檔案，共 1.0 MB');
    expect(html).not.toContain('舊圖庫的圖片（gallery 資料夾裡');
    expect(html).toContain('會留著、不刪的 2 個');
    expect(html).not.toContain('現在還不能清');
    expect(findButton(m.container, '刪除這些檔案…')).not.toBeNull();
  });

  it('沒有要刪的檔：說沒有了，不給刪除按鈕', async () => {
    const f = fakeApi();
    f.plan = { ok: true, plan: readyPlan({ items: [], kept: [], totalBytes: 0 }) };
    const m = mountCard(f);
    await press(button(m.container, '清掉舊版雲端檔案…'));
    expect(m.html()).toContain(CLEANUP_NOTHING_TEXT);
    expect(findButton(m.container, '刪除這些檔案…')).toBeNull();
  });

  it('留著的檔超過 20 個：只列前 20 個，其他寫還有幾個', async () => {
    const f = fakeApi();
    const kept = Array.from({ length: 23 }, (_, i) => ({ path: `/gallery/k${String(i).padStart(2, '0')}.png.e2ee`, reason: 'sizeMismatch' as const }));
    f.plan = { ok: true, plan: readyPlan({ kept }) };
    const m = mountCard(f);
    await press(button(m.container, '清掉舊版雲端檔案…'));
    expect(m.html()).toContain('會留著、不刪的 23 個');
    expect(m.html()).toContain('/gallery/k19.png.e2ee');
    expect(m.html()).not.toContain('/gallery/k20.png.e2ee');
    expect(m.html()).toContain('……還有 3 個');
  });

  it('只清一部分：說明原因；有失敗時說主備份還留著；這次不刪的列原因', async () => {
    const f = fakeApi();
    f.execute = {
      ok: true,
      status: 'partial',
      deleted: ['/gallery/a.png.e2ee'],
      skipped: [{ path: '/gallery/b.png.e2ee', reason: 'newCopyMissing' }],
      failed: [{ path: '/lifesync_backup_e2ee.prev-20261101-010101Z.dat', code: 'SERVER_ERROR', error: 'HTTP 500' }],
    };
    const m = mountCard(f);
    await press(button(m.container, '清掉舊版雲端檔案…'));
    await press(button(m.container, '刪除這些檔案…'));
    const html = m.html();
    expect(html).toContain('只清了一部分：刪掉了 1 個');
    expect(html).toContain('還留在雲端上');
    expect(html).toContain('/lifesync_backup_e2ee.prev-20261101-010101Z.dat：刪除失敗（SERVER_ERROR：HTTP 500）');
    expect(html).toContain('/gallery/b.png.e2ee：新同步的圖庫裡找不到複製過去的那份，不刪');
  });

  it('主程序的最後確認按了取消：說什麼都沒刪', async () => {
    const f = fakeApi();
    f.execute = { ok: true, status: 'cancelled', deleted: [], skipped: [], failed: [] };
    const m = mountCard(f);
    await press(button(m.container, '清掉舊版雲端檔案…'));
    await press(button(m.container, '刪除這些檔案…'));
    expect(m.html()).toContain(CLEANUP_CANCELLED_TEXT);
  });

  it('列計畫失敗、刪除失敗、IPC 丟錯：顯示白話原因和技術細節', async () => {
    const f = fakeApi();
    f.plan = { ok: false, code: 'AUTH_FAILED', error: 'HTTP 401' };
    const m = mountCard(f);
    await press(button(m.container, '清掉舊版雲端檔案…'));
    expect(m.html()).toContain('雲端不讓這個帳號登入');
    expect(m.html()).toContain('AUTH_FAILED：HTTP 401');

    f.plan = { ok: true, plan: readyPlan() };
    f.execute = { ok: false, code: 'TOKEN_EXPIRED', error: 'expired' };
    await press(button(m.container, '重新檢查'));
    await press(button(m.container, '刪除這些檔案…'));
    expect(m.html()).toContain('已經過期（超過 10 分鐘）');

    const broken = mountFake(<LegacyCleanupCard api={{ legacyCleanupPlan: async () => { throw new Error('no handler'); }, legacyCleanupExecute: async () => f.execute }} />);
    await press(button(broken.container, '清掉舊版雲端檔案…'));
    expect(broken.html()).toContain('IPC_ERROR：no handler');
  });

  it('沒有主程序的功能：說明為什麼不能用，按鈕不能按', () => {
    const m = mountFake(<LegacyCleanupCard api={undefined} />);
    expect(m.html()).toContain(CLEANUP_NOT_AVAILABLE_TEXT);
    expect(reactProps(button(m.container, '清掉舊版雲端檔案…')).disabled).toBe(true);
  });
});

describe('legacyCleanupText', () => {
  const summary = summarizeCleanupItems(readyPlan().items);

  it('summarizeCleanupItems：個數、總大小、每一種各幾個', () => {
    expect(summary).toEqual({ count: 4, totalBytes: 4 * MB, byKind: { gallery: 2, oldVersion: 1, mainBackup: 1 } });
    expect(cleanupKindLines(summarizeCleanupItems([{ kind: 'gallery', size: 1 }]))).toHaveLength(1);
  });

  it('大小的寫法', () => {
    expect(cleanupSizeText(0)).toBe('0 MB');
    expect(cleanupSizeText(1000)).toBe('不到 0.1 MB');
    expect(cleanupSizeText(1.25 * MB)).toBe('1.3 MB');
    expect(cleanupSummaryText(summarizeCleanupItems([{ kind: 'gallery', size: 10 }]), false)).toBe('會刪掉雲端上 1 個舊版檔案，共不到 0.1 MB：');
  });

  it('tooSoon 沒有啟用時間時不寫日期', () => {
    expect(cleanupBlockerText('tooSoon', null)).toContain('找不到這台啟用新同步的時間');
    expect(cleanupBlockerText('somethingNew', null)).toContain('somethingNew');
  });

  it('畫面的確認、主程序的視窗：說不能復原、LifeSync 找不回來；不提雲端的垃圾桶', () => {
    const confirmText = confirmCleanupMessage(summary);
    const dialog = cleanupDialogText(summary);
    for (const text of [confirmText, `${dialog.message}\n${dialog.detail}`]) {
      expect(text).toContain('4 個舊版檔案');
      expect(text).toContain('4.0 MB');
      expect(text).toContain('不能復原');
      expect(text).toContain('LifeSync 也沒辦法把它們找回來');
      expect(text).not.toContain('垃圾桶');
      expect(text).not.toContain('Koofr');
    }
    expect(dialog.detail).toContain('舊圖庫的圖片（gallery 資料夾裡、已經複製到新同步圖庫的）：2 個');
    expect(dialog.buttons).toEqual(['取消', '刪除']);
  });

  it('結果和錯誤的文字', () => {
    expect(cleanupResultHeadline('done', 3, false)).toBe('清好了：刪掉了 3 個舊版檔案。');
    expect(cleanupResultHeadline('partial', 1, false)).not.toContain('還留在雲端上');
    expect(cleanupResultHeadline('partial', 1, true)).toContain('還留在雲端上');
    expect(cleanupErrorText('WHATEVER', 'x')).toContain('請確認網路和雲端設定');
    expect(cleanupErrorText('CLOUD_CONFIG_MISSING', 'x')).toContain('還沒填完整');
  });
});
