// 「清掉沒用到的圖片…」小區塊（src/components/Settings/UnusedImagesBlock.tsx）和它的文字（src/domain/unusedImagesText.ts）。
// 主程序是假的；內容都是編的測試資料。
// - 按了才列出計畫；沒有沒用到的圖時顯示「沒有沒用到的圖片。」
// - 顯示幾張、多大、兩邊各幾張、縮圖只放前 24 張（只在雲端的顯示檔名）、完整檔名清單預設收起
// - 畫面這邊不再確認：按「刪除這些圖片」就交給主程序（Windows 視窗），權杖和畫面目前的引用一起送
// - 結果：清好了、只清一部分、視窗按了取消、錯誤；isSyncing（disabled）時按鈕停用
import { act } from 'react';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import UnusedImagesBlock from '../src/components/Settings/UnusedImagesBlock.tsx';
import {
  UNUSED_CANCELLED_TEXT,
  UNUSED_CLOUD_NOT_CONFIGURED_TEXT,
  UNUSED_NOTHING_TEXT,
  unusedErrorText,
  unusedImagesDialogText,
  unusedImagesSizeText,
  unusedResultHeadline,
  unusedSkipReasonText,
  unusedSummaryText,
  unusedWhereLines,
} from '../src/domain/unusedImagesText.ts';
import { UNUSED_IMAGES_SKIP_REASONS, UNUSED_IMAGES_THUMB_LIMIT } from '../src/shared/unusedImages.ts';
import type { UnusedImageItem, UnusedImagesExecuteRequest, UnusedImagesPlan, UnusedImagesPlanRequest, UnusedImagesPlanResult, UnusedImagesResult } from '../src/shared/unusedImages.ts';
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
const findButton = (root: FakeElement, label: string) => findElement(root, (el) => el.localName === 'button' && el.textContent.trim() === label);
const button = (root: FakeElement, label: string) => {
  const found = findButton(root, label);
  if (!found) throw new Error(`找不到按鈕「${label}」`);
  return found;
};

const MB = 1024 * 1024;

const items = (n: number, where: UnusedImageItem['where'] = 'local', size = 1000): UnusedImageItem[] =>
  Array.from({ length: n }, (_, i) => ({ name: `img-${String(i).padStart(3, '0')}.png`, where, size }));

const readyPlan = (patch: Partial<UnusedImagesPlan> = {}): UnusedImagesPlan => ({
  token: 'tok-1',
  cloud: 'checked',
  items: [
    { name: 'a-both.png', where: 'both', size: 2 * MB },
    { name: 'b-local.png', where: 'local', size: 1 * MB },
    { name: 'c-cloud.png', where: 'cloud', size: 1 * MB },
  ],
  totalBytes: 4 * MB,
  bothCount: 1,
  localOnlyCount: 1,
  cloudOnlyCount: 1,
  recentKeptCount: 0,
  cloudSkippedCount: 0,
  ...patch,
});

interface FakeApi {
  calls: string[];
  planRequests: UnusedImagesPlanRequest[];
  executeRequests: UnusedImagesExecuteRequest[];
  plan: UnusedImagesPlanResult;
  execute: UnusedImagesResult;
  api: {
    unusedImagesPlan: (request: UnusedImagesPlanRequest) => Promise<UnusedImagesPlanResult>;
    unusedImagesExecute: (request: UnusedImagesExecuteRequest) => Promise<UnusedImagesResult>;
  };
}

function fakeApi(): FakeApi {
  const f: FakeApi = {
    calls: [],
    planRequests: [],
    executeRequests: [],
    plan: { ok: true, plan: readyPlan() },
    execute: { ok: true, status: 'done', deleted: [], deletedLocal: 0, deletedCloud: 0, skipped: [], failed: [] },
    api: {
      unusedImagesPlan: async (request) => {
        f.calls.push('plan');
        f.planRequests.push(request);
        return f.plan;
      },
      unusedImagesExecute: async (request) => {
        f.calls.push(`execute:${request.token}`);
        f.executeRequests.push(request);
        return f.execute;
      },
    },
  };
  return f;
}

const REFS = ['gallery\\used.png'];
const mountBlock = (f: FakeApi, props: { disabled?: boolean } = {}) =>
  mountFake(<UnusedImagesBlock api={f.api} getRefs={() => REFS} renderThumb={(name) => <img alt={name} src={`thumb:${name}`} />} {...props} />);

describe('UnusedImagesBlock', () => {
  it('一開始只有「清掉沒用到的圖片…」，按了才問主程序，送去畫面目前的引用', async () => {
    const f = fakeApi();
    const m = mountBlock(f);
    expect(findButton(m.container, '清掉沒用到的圖片…')).not.toBeNull();
    expect(f.calls).toEqual([]);
    await press(button(m.container, '清掉沒用到的圖片…'));
    expect(f.calls).toEqual(['plan']);
    expect(f.planRequests).toEqual([{ refs: REFS }]);
    expect(findButton(m.container, '重新檢查')).not.toBeNull();
  });

  it('顯示幾張、多大、兩邊各幾張；縮圖：本機有的放圖、只在雲端的放檔名；完整檔名清單預設收起', async () => {
    const f = fakeApi();
    const m = mountBlock(f);
    await press(button(m.container, '清掉沒用到的圖片…'));
    const html = m.html();
    expect(html).toContain('有 3 張圖片沒有被任何卡池或抽卡紀錄用到，大約 4.0 MB。');
    expect(html).toContain('這台電腦和雲端都有：1 張');
    expect(html).toContain('只在這台電腦：1 張');
    expect(html).toContain('只在雲端：1 張');
    expect(html).toContain('thumb:a-both.png');
    expect(html).toContain('thumb:b-local.png');
    expect(html).not.toContain('thumb:c-cloud.png');
    expect(html).toContain('c-cloud.png'); // 只在雲端：顯示檔名
    expect(html).toContain('預覽：');
    expect(html).not.toContain('完整檔名清單（');
    await press(button(m.container, '看完整檔名清單'));
    expect(m.html()).toContain('完整檔名清單（3 張）：');
    await press(button(m.container, '收起檔名清單'));
    expect(m.html()).not.toContain('完整檔名清單（');
  });

  it('縮圖只放前 24 張；完整清單有全部', async () => {
    const f = fakeApi();
    f.plan = { ok: true, plan: readyPlan({ items: items(30), totalBytes: 30000, bothCount: 0, localOnlyCount: 30, cloudOnlyCount: 0 }) };
    const m = mountBlock(f);
    await press(button(m.container, '清掉沒用到的圖片…'));
    expect(m.html().match(/thumb:img-/g)).toHaveLength(UNUSED_IMAGES_THUMB_LIMIT);
    expect(m.html()).toContain('預覽（前 24 張）：');
    await press(button(m.container, '看完整檔名清單'));
    expect(m.html()).toContain('img-029.png');
    expect(m.html()).toContain('完整檔名清單（30 張）：');
  });

  it('沒有沒用到的圖：顯示「沒有沒用到的圖片。」，沒有刪除按鈕', async () => {
    const f = fakeApi();
    f.plan = { ok: true, plan: readyPlan({ token: null, items: [], totalBytes: 0, bothCount: 0, localOnlyCount: 0, cloudOnlyCount: 0 }) };
    const m = mountBlock(f);
    await press(button(m.container, '清掉沒用到的圖片…'));
    expect(m.html()).toContain(UNUSED_NOTHING_TEXT);
    expect(findButton(m.container, '刪除這些圖片')).toBeNull();
    expect(findButton(m.container, '取消')).not.toBeNull();
  });

  it('雲端沒有設定：寫明只清這台電腦，只列這台電腦的張數', async () => {
    const f = fakeApi();
    f.plan = {
      ok: true,
      plan: readyPlan({ cloud: 'notConfigured', items: items(2), totalBytes: 2000, bothCount: 0, localOnlyCount: 2, cloudOnlyCount: 0 }),
    };
    const m = mountBlock(f);
    await press(button(m.container, '清掉沒用到的圖片…'));
    expect(m.html()).toContain(UNUSED_CLOUD_NOT_CONFIGURED_TEXT);
    expect(m.html()).toContain('這台電腦有：2 張');
    expect(m.html()).not.toContain('只在雲端');
  });

  it('雲端上有檔名特殊、沒檢查的圖片：多一行說明；0 個或沒查雲端時不顯示', async () => {
    const f = fakeApi();
    f.plan = { ok: true, plan: readyPlan({ cloudSkippedCount: 2 }) };
    const m = mountBlock(f);
    await press(button(m.container, '清掉沒用到的圖片…'));
    expect(m.html()).toContain('雲端上有 2 個檔名特殊的圖片沒有檢查，不會刪。');
    f.plan = { ok: true, plan: readyPlan({ cloudSkippedCount: 0 }) };
    await press(button(m.container, '重新檢查'));
    expect(m.html()).not.toContain('檔名特殊');
    f.plan = { ok: true, plan: readyPlan({ cloudSkippedCount: 3, cloud: 'notConfigured' }) };
    await press(button(m.container, '重新檢查'));
    expect(m.html()).not.toContain('檔名特殊');
  });

  it('雲端刪除失敗、但這台電腦的那張已經先進資源回收筒：結果裡講清楚', async () => {
    const f = fakeApi();
    f.execute = {
      ok: true,
      status: 'partial',
      deleted: [],
      deletedLocal: 1,
      deletedCloud: 0,
      skipped: [],
      failed: [{ name: 'a-both.png', code: 'SERVER_ERROR', error: 'HTTP 500', localTrashed: true }],
    };
    const m = mountBlock(f);
    await press(button(m.container, '清掉沒用到的圖片…'));
    await press(button(m.container, '刪除這些圖片'));
    expect(m.html()).toContain('a-both.png：雲端刪除失敗（SERVER_ERROR：HTTP 500）。這台電腦的這張已經先放進資源回收筒了，雲端的那份還在');
  });

  it('有剛加入的圖：說明先不列入', async () => {
    const f = fakeApi();
    f.plan = { ok: true, plan: readyPlan({ recentKeptCount: 3 }) };
    const m = mountBlock(f);
    await press(button(m.container, '清掉沒用到的圖片…'));
    expect(m.html()).toContain('另有 3 張是剛剛才加進來的（10 分鐘內），先不列入。');
  });

  it('按「刪除這些圖片」：畫面不再確認，直接交給主程序（權杖和目前的引用），顯示結果；權杖用過了要重新檢查', async () => {
    const f = fakeApi();
    f.execute = {
      ok: true,
      status: 'done',
      deleted: ['a-both.png', 'b-local.png', 'c-cloud.png'],
      deletedLocal: 2,
      deletedCloud: 2,
      skipped: [],
      failed: [],
    };
    const m = mountBlock(f);
    await press(button(m.container, '清掉沒用到的圖片…'));
    await press(button(m.container, '刪除這些圖片'));
    expect(f.calls).toEqual(['plan', 'execute:tok-1']);
    expect(f.executeRequests).toEqual([{ token: 'tok-1', refs: REFS }]);
    const html = m.html();
    expect(html).toContain('清好了：刪掉了 3 張沒用到的圖片：這台電腦 2 張（放進資源回收筒，想救回來可以到資源回收筒還原）、雲端 2 張。');
    expect(findButton(m.container, '刪除這些圖片')).toBeNull();
    expect(findButton(m.container, '重新檢查')).not.toBeNull();
  });

  it('只清一部分：列出每一張不刪的原因和失敗的', async () => {
    const f = fakeApi();
    f.execute = {
      ok: true,
      status: 'partial',
      deleted: ['a-both.png'],
      deletedLocal: 1,
      deletedCloud: 1,
      skipped: [
        { name: 'b-local.png', reason: UNUSED_IMAGES_SKIP_REASONS.nowInUse },
        { name: 'd.png', reason: UNUSED_IMAGES_SKIP_REASONS.trashFailed, detail: 'x' },
      ],
      failed: [{ name: 'c-cloud.png', code: 'SERVER_ERROR', error: 'HTTP 500' }],
    };
    const m = mountBlock(f);
    await press(button(m.container, '清掉沒用到的圖片…'));
    await press(button(m.container, '刪除這些圖片'));
    const html = m.html();
    expect(html).toContain('只清了一部分：刪掉了 1 張');
    expect(html).toContain('雲端刪除失敗，所以停在那裡');
    expect(html).toContain('b-local.png：檢查之後變成有在用了，這次不刪');
    expect(html).toContain('d.png：這台電腦的這張沒辦法放進資源回收筒');
    expect(html).toContain('c-cloud.png：雲端刪除失敗（SERVER_ERROR：HTTP 500）');
  });

  it('主程序的視窗按了取消：說什麼都沒刪', async () => {
    const f = fakeApi();
    f.execute = { ok: true, status: 'cancelled', deleted: [], deletedLocal: 0, deletedCloud: 0, skipped: [], failed: [] };
    const m = mountBlock(f);
    await press(button(m.container, '清掉沒用到的圖片…'));
    await press(button(m.container, '刪除這些圖片'));
    expect(m.html()).toContain(UNUSED_CANCELLED_TEXT);
  });

  it('計畫失敗（資料讀不出來、連不上雲端…）：用白話說明這次沒有刪任何圖片，附技術細節', async () => {
    const f = fakeApi();
    f.plan = { ok: false, code: 'DATA_NEW', error: 'Refused to plan (DATA_NEW)' };
    const m = mountBlock(f);
    await press(button(m.container, '清掉沒用到的圖片…'));
    const html = m.html();
    expect(html).toContain('這次沒有刪任何圖片。這台電腦的資料還是空的');
    expect(html).toContain('技術細節：DATA_NEW');
    expect(findButton(m.container, '刪除這些圖片')).toBeNull();
  });

  it('主程序丟錯（IPC 失敗）也用白話顯示', async () => {
    const f = fakeApi();
    f.api.unusedImagesPlan = async () => {
      throw new Error('boom');
    };
    const m = mountBlock(f);
    await press(button(m.container, '清掉沒用到的圖片…'));
    expect(m.html()).toContain('這次沒有刪任何圖片。');
    expect(m.html()).toContain('IPC_ERROR：boom');
  });

  it('「取消」把計畫收起來；上傳圖庫等進行中（disabled）或沒有主程序時，按鈕不能按', async () => {
    const f = fakeApi();
    const m = mountBlock(f);
    await press(button(m.container, '清掉沒用到的圖片…'));
    await press(button(m.container, '取消'));
    expect(m.html()).not.toContain('有 3 張圖片');
    expect(findButton(m.container, '清掉沒用到的圖片…')).not.toBeNull();

    const busy = mountBlock(f, { disabled: true });
    expect(reactProps(button(busy.container, '清掉沒用到的圖片…')).disabled).toBe(true);
    const none = mountFake(<UnusedImagesBlock api={undefined} getRefs={() => []} />);
    expect(reactProps(button(none.container, '清掉沒用到的圖片…')).disabled).toBe(true);
  });
});

describe('unusedImagesText', () => {
  it('大小的寫法', () => {
    expect(unusedImagesSizeText(0)).toBe('0 MB');
    expect(unusedImagesSizeText(10)).toBe('不到 0.1 MB');
    expect(unusedImagesSizeText(3 * MB)).toBe('3.0 MB');
    expect(unusedSummaryText({ items: items(2), totalBytes: 10 })).toBe('有 2 張圖片沒有被任何卡池或抽卡紀錄用到，不到 0.1 MB。');
  });

  it('兩邊各幾張', () => {
    expect(unusedWhereLines(readyPlan())).toEqual(['這台電腦和雲端都有：1 張', '只在這台電腦：1 張', '只在雲端：1 張']);
    expect(unusedWhereLines(readyPlan({ cloud: 'notConfigured', localOnlyCount: 4 }))).toEqual(['這台電腦有：4 張']);
  });

  it('結果的第一行', () => {
    expect(unusedResultHeadline('done', { deleted: 1, local: 1, cloud: 0 }, false)).toBe('清好了：刪掉了 1 張沒用到的圖片：這台電腦 1 張（放進資源回收筒，想救回來可以到資源回收筒還原）。');
    expect(unusedResultHeadline('done', { deleted: 2, local: 0, cloud: 2 }, false)).toBe('清好了：刪掉了 2 張沒用到的圖片：雲端 2 張。');
    expect(unusedResultHeadline('partial', { deleted: 0, local: 0, cloud: 0 }, true)).toContain('雲端刪除失敗，所以停在那裡');
  });

  it('每種不刪的原因都有白話；沒見過的原因也不會空白', () => {
    for (const reason of Object.values(UNUSED_IMAGES_SKIP_REASONS)) expect(unusedSkipReasonText(reason)).not.toContain('這次不刪（');
    expect(unusedSkipReasonText('weird')).toBe('這次不刪（weird）');
  });

  it('錯誤：每個代號都有一句話；沒見過的代號用通用說明', () => {
    for (const code of ['DATA_UNREADABLE', 'DATA_LOAD_ERROR', 'DATA_NEW', 'NO_REFERENCES', 'BUSY', 'TOKEN_INVALID', 'TOKEN_EXPIRED', 'NETWORK', 'AUTH_FAILED', 'NEW_SYNC_ENABLED']) {
      expect(unusedErrorText(code, 'x')).not.toContain('請確認網路和雲端設定');
    }
    expect(unusedErrorText('WEIRD', 'x')).toContain('請確認網路和雲端設定');
    expect(unusedErrorText('CLOUD_CONFIG_INVALID', 'x')).toContain('雲端設定沒有填完整，或這台電腦解不開存好的雲端密碼。請到上面的雲端設定確認、按一次「測試連線」，再來清。');
    expect(unusedErrorText('BUSY', 'x')).toContain('圖庫正在忙（有別的圖庫動作進行中），請等它做完再試。');
  });

  it('確認視窗全文', () => {
    expect(unusedImagesDialogText({ count: 5, totalBytes: 3 * MB, bothCount: 2, localOnlyCount: 1, cloudOnlyCount: 2, cloudChecked: true })).toEqual({
      title: 'LifeSync：清掉沒用到的圖片',
      message: '要刪掉 5 張沒用到的圖片（大約 3.0 MB）嗎？',
      detail:
        '・這台電腦的 3 張：放進資源回收筒，救得回來。\n' +
        '・雲端的 4 張：刪了就沒有了，救不回來。\n\n' +
        '以前按「上傳到雲端」存在雲端的整份備份，可能還用到這些圖片；之後如果用那些備份還原，這些圖片會變成缺圖。',
      buttons: ['取消', '刪除'],
    });
  });
});
