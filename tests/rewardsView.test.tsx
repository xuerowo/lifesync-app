// 獎勵庫（src/components/Rewards/RewardsView.tsx）手機版第 5 階段 WP10：
// - 電腦版畫面不變：卡池設定、展開的卡池圖片、抽卡紀錄的 HTML 和加手機區塊之前一模一樣（快照是改之前產生的）
// - 手機（Android App）才有「從相簿加入圖片」，沒有「從資料夾加入圖片」；瀏覽器模式（開發用）照舊是資料夾
// - 從相簿加圖片 → 一個圖庫卡池；摘要；卡池名稱不准斜線
// - 展開的卡池用行動數據時「下載這個卡池的 N 張（約 X MB）」
// - 名稱欄（D20）：/、\、結尾的斜線都只顯示最後一段
// 內容都是編的測試資料。
import { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

const platform = vi.hoisted(() => ({ kind: 'electron' as 'electron' | 'capacitor' | 'browser' }));
vi.mock('../src/platform/detect.ts', () => ({ detectPlatform: () => platform.kind }));
// 圖庫同步一律當成沒有（不建立真的控制器）
vi.mock('../src/platform/gallerySyncInstance.ts', () => ({ currentGallerySync: () => null, getGallerySync: async () => null }));

import RewardsView from '../src/components/Rewards/RewardsView.tsx';
import { PhoneGalleryImportCard, PoolDownloadButton } from '../src/components/Rewards/PhoneGalleryImport.tsx';
import type { PhoneGalleryImportDeps, PoolDownloadDeps } from '../src/components/Rewards/PhoneGalleryImport.tsx';
import { AppDataContext } from '../src/contexts/useAppData.ts';
import type { AppDataContextValue, DataUpdater } from '../src/contexts/useAppData.ts';
import type { GallerySync, GallerySyncStatus } from '../src/platform/galleryTypes.ts';
import { createDefaultData } from '../src/shared/defaultData.ts';
import type { LifeSyncData } from '../src/types/data.ts';
import { click, findElement, fire, installFakeDomGlobals, mountFake, toHtml } from './fakeDom.ts';
import type { FakeElement, Mounted } from './fakeDom.ts';

/** 卡池、抽卡紀錄都有圖庫、單張圖片、文字的測試資料（路徑都是反斜線，名稱的寫法改前改後一樣） */
function sampleData(): LifeSyncData {
  const data = createDefaultData();
  data.rewardFolderPath = 'C:\\Users\\me\\Pictures\\cats';
  data.lotteryPrizes = {
    ...data.lotteryPrizes,
    R: [
      { id: 'pool-1', type: 'image-pool', content: ['gallery\\a.png', 'gallery\\b.png'], folderPath: 'C:\\Users\\me\\Pictures\\cats' },
      { id: 'img-1', type: 'image', content: 'gallery\\c.png' },
      { id: 'txt-1', type: 'text', content: '喝一杯咖啡' },
    ],
  };
  data.rewardHistory = [
    { id: 'h1', rarity: 'R', prize: { type: 'image', content: 'gallery\\a.png' }, timestamp: '2026-11-20T09:30:00.000Z', claimed: false },
    { id: 'h2', rarity: 'SR', prize: { type: 'text', content: '看一部電影' }, timestamp: '2026-11-21T09:30:00.000Z', claimed: true, claimedAt: '2026-11-22T09:30:00.000Z' },
  ];
  return data;
}

function contextValue(data: LifeSyncData, extra: Partial<AppDataContextValue> = {}): AppDataContextValue {
  return {
    data,
    updateData: () => {},
    getIndicatorStats: () => 0,
    consumeLotteryTickets: () => true,
    newSync: null,
    ...extra,
  } as unknown as AppDataContextValue;
}

const viewProps = (rewardSubTab: string) => ({
  rewardSubTab,
  setRewardSubTab: () => {},
  setEditingHistory: () => {},
  setRewardToShow: () => {},
  setRewardStage: () => {},
  isScanning: false,
  setIsScanning: () => {},
  blurImages: false,
  setBlurImages: () => {},
});

const renderTab = (tab: string, data: LifeSyncData = sampleData()) =>
  renderToStaticMarkup(
    <AppDataContext.Provider value={contextValue(data)}>
      <RewardsView {...viewProps(tab)} />
    </AppDataContext.Provider>,
  );

const mountTab = (tab: string, data: LifeSyncData = sampleData()) =>
  mountFake(
    <AppDataContext.Provider value={contextValue(data)}>
      <RewardsView {...viewProps(tab)} />
    </AppDataContext.Provider>,
  );

const electronApi = { readImageBase64: () => new Promise<string>(() => {}) };

/** 讓排隊中的 Promise 和 React 更新都跑完 */
const flush = async () => {
  for (let i = 0; i < 8; i++) await act(async () => {});
};

const byText = (root: FakeElement, tag: string, text: string) =>
  findElement(root, (el) => el.localName === tag && el.textContent.includes(text));

const classStartsWith = (prefix: string) => (el: FakeElement) => (el.attributes.get('class') ?? '').startsWith(prefix);

const countOf = (html: string, s: string) => html.split(s).length - 1;

describe('電腦版獎勵庫的畫面和原本一樣', () => {
  beforeAll(() => {
    platform.kind = 'electron';
    vi.stubGlobal('window', { electronAPI: electronApi, HTMLIFrameElement: class {} });
  });
  afterAll(() => {
    vi.unstubAllGlobals();
  });

  it('卡池設定（從資料夾加入圖片的區塊）', async () => {
    const html = renderTab('config');
    await expect(html).toMatchFileSnapshot('./__snapshots__/rewards-config-desktop.html');
    expect(html).toContain('從資料夾加入圖片');
    expect(html).not.toContain('從相簿');
  });

  it('抽卡紀錄（表格和手機寬度的卡片）', async () => {
    await expect(renderTab('history')).toMatchFileSnapshot('./__snapshots__/rewards-history-desktop.html');
  });

  it('展開的卡池圖片（沒有下載按鈕）', async () => {
    installFakeDomGlobals(() => {});
    const mounted = mountTab('config');
    const expand = findElement(mounted.container, (el) => el.localName === 'button' && el.attributes.get('aria-label') === '展開圖片');
    expect(expand).not.toBeNull();
    click(expand!);
    await act(async () => {});
    const grid = findElement(mounted.container, classStartsWith('mt-4 p-4 bg-gray-50/80'));
    expect(grid).not.toBeNull();
    await expect(toHtml(grid!)).toMatchFileSnapshot('./__snapshots__/rewards-pool-expanded-desktop.html');
    mounted.unmount();
  });

  it('名稱欄（D20）：/、\\、結尾的斜線都只顯示最後一段（四個地方）', () => {
    const data = sampleData();
    data.lotteryPrizes.R = [
      { id: 'pool-1', type: 'image-pool', content: ['gallery\\a.png'], folderPath: 'D:/Pictures/dogs/' },
      { id: 'img-1', type: 'image', content: 'gallery/c-slash.png' },
    ];
    data.lotteryPrizes.N = [{ id: 'pool-2', type: 'image-pool', content: ['gallery\\a.png'], folderPath: 'E:\\相簿\\貓咪\\' }];
    data.rewardHistory = [
      { id: 'h1', rarity: 'R', prize: { type: 'image', content: 'C:\\x\\mixed/y-history.png' }, timestamp: '2026-11-20T09:30:00.000Z', claimed: false },
      { id: 'h2', rarity: 'R', prize: { type: 'image', content: 'gallery\\z-trailing.png\\' }, timestamp: '2026-11-20T09:30:00.000Z', claimed: false },
    ];
    const config = renderTab('config', data);
    expect(config).toContain('>dogs</p>');
    expect(config).toContain('>貓咪</p>');
    expect(config).toContain('>c-slash.png</span>');
    expect(config).not.toContain('D:/Pictures');
    const history = renderTab('history', data);
    // 表格一次、手機寬度的卡片一次
    expect(countOf(history, '>y-history.png</p>')).toBe(2);
    expect(countOf(history, '>z-trailing.png</p>')).toBe(2);
    expect(history).not.toContain('mixed/');
  });
});

describe('瀏覽器模式（開發用）照舊是資料夾', () => {
  beforeAll(() => {
    platform.kind = 'browser';
    vi.stubGlobal('window', { HTMLIFrameElement: class {} });
  });
  afterAll(() => {
    vi.unstubAllGlobals();
    platform.kind = 'electron';
  });

  it('有「從資料夾加入圖片」、沒有「從相簿加入圖片」', () => {
    const html = renderTab('config');
    expect(html).toContain('從資料夾加入圖片');
    expect(html).not.toContain('從相簿');
  });
});

describe('手機的獎勵庫', () => {
  beforeAll(() => {
    platform.kind = 'capacitor';
    vi.stubGlobal('window', { HTMLIFrameElement: class {} });
    installFakeDomGlobals(() => {});
  });
  afterAll(() => {
    vi.unstubAllGlobals();
    platform.kind = 'electron';
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('卡池設定：「從相簿加入圖片」換掉「從資料夾加入圖片」，預設名稱是今天', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(2026, 10, 25, 9, 30));
    const html = renderTab('config');
    expect(html).toContain('從相簿加入圖片');
    expect(html).toContain('從相簿選圖片');
    expect(html).toContain('value="相簿 2026-11-25"');
    expect(html).not.toContain('從資料夾加入圖片');
    expect(html).not.toContain('id="targetRarity"');
    expect(html).not.toContain('資料夾路徑');
    // 其他部分（機率、卡池）照舊
    expect(html).toContain('機率分布');
    expect(html).toContain('>cats</p>');
  });

  it('展開的卡池：沒有圖庫同步時不顯示下載按鈕，圖片照常排出來', async () => {
    const mounted = mountTab('config');
    click(findElement(mounted.container, (el) => el.localName === 'button' && el.attributes.get('aria-label') === '展開圖片')!);
    await flush();
    const grid = findElement(mounted.container, classStartsWith('mt-4 p-4 bg-gray-50/80'))!;
    expect(grid).not.toBeNull();
    expect(grid.textContent).not.toContain('下載這個卡池');
    expect(countOf(toHtml(grid), 'aspect-square')).toBe(2);
    mounted.unmount();
  });

  it('抽卡紀錄的卡片（D20）：只顯示最後一段', async () => {
    const data = sampleData();
    data.rewardHistory = [
      { id: 'h1', rarity: 'R', prize: { type: 'image', content: 'gallery/phone-card.png' }, timestamp: '2026-11-20T09:30:00.000Z', claimed: false },
    ];
    const mounted = mountTab('history', data);
    await flush();
    expect(countOf(mounted.html(), '>phone-card.png</p>')).toBe(2);
    expect(mounted.html()).not.toContain('gallery/phone-card.png</p>');
    mounted.unmount();
  });
});

// ── 從相簿加圖片 ───────────────────────────────────────────────────────────────

describe('從相簿加圖片（PhoneGalleryImportCard）', () => {
  beforeAll(() => {
    platform.kind = 'capacitor';
    vi.stubGlobal('window', { HTMLIFrameElement: class {} });
    installFakeDomGlobals(() => {});
  });
  afterAll(() => {
    vi.unstubAllGlobals();
    platform.kind = 'electron';
  });

  type PickResult = Awaited<ReturnType<PhoneGalleryImportDeps['pick']>>;

  function setup(result: PickResult | (() => Promise<PickResult>)) {
    let data = sampleData();
    const updates: DataUpdater[] = [];
    const updateData = vi.fn((u: DataUpdater) => {
      updates.push(u);
      data = { ...data, ...(typeof u === 'function' ? u(data) : u) };
    });
    const deps: PhoneGalleryImportDeps = {
      pick: vi.fn(typeof result === 'function' ? result : async () => result),
      markChanged: vi.fn(),
      now: () => new Date(2026, 10, 25, 9, 30),
      newId: () => 'new-pool',
    };
    const mounted: Mounted = mountFake(
      <AppDataContext.Provider value={contextValue(data, { updateData })}>
        <PhoneGalleryImportCard deps={deps} />
      </AppDataContext.Provider>,
    );
    return { mounted, deps, updateData, current: () => data };
  }

  const button = (m: Mounted) => byText(m.container, 'button', '從相簿選圖片')!;
  const select = (m: Mounted) => findElement(m.container, (el) => el.localName === 'select')!;
  const nameInput = (m: Mounted) => findElement(m.container, (el) => el.localName === 'input')!;
  const setValue = (el: FakeElement, value: string) => {
    (el as unknown as { value: string }).value = value;
    fire(el, 'onChange');
  };

  it('選好的圖片變成一個圖庫卡池，加在選的稀有度，摘要列出沒加進來的原因', async () => {
    const { mounted, deps, updateData, current } = setup({
      ok: true,
      cancelled: false,
      items: [
        { ok: true, ref: 'gallery\\IMG_1-0123456789abcdef.jpg', sourceName: 'IMG_1.jpg' },
        { ok: false, code: 'TOO_LARGE', sourceName: 'huge.png' },
        { ok: true, ref: 'gallery\\IMG_2-fedcba9876543210.png', sourceName: 'IMG_2.png' },
        { ok: true, ref: 'gallery\\IMG_1-0123456789abcdef.jpg', sourceName: 'IMG_1.jpg' },
        { ok: false, code: 'READ_FAILED', sourceName: null },
      ],
    });
    setValue(select(mounted), 'SR');
    click(button(mounted));
    await flush();
    expect(deps.pick).toHaveBeenCalledTimes(1);
    expect(updateData).toHaveBeenCalledTimes(1);
    const data = current();
    expect(data.lotteryPrizes.SR.at(-1)).toEqual({
      id: 'new-pool',
      type: 'image-pool',
      content: ['gallery\\IMG_1-0123456789abcdef.jpg', 'gallery\\IMG_2-fedcba9876543210.png'],
      folderPath: '相簿 2026-11-25',
    });
    // 電腦版資料夾路徑的欄位不動
    expect(data.rewardFolderPath).toBe('C:\\Users\\me\\Pictures\\cats');
    expect(data.lotteryPrizes.R).toEqual(sampleData().lotteryPrizes.R);
    expect(deps.markChanged).toHaveBeenCalledTimes(1);
    const status = findElement(mounted.container, (el) => el.attributes.get('role') === 'status')!;
    expect(status.textContent).toContain('加了 2 張到 SR 級卡池「相簿 2026-11-25」；2 張沒加進來：');
    expect(status.textContent).toContain('太大了（一張最多 32 MB）：huge.png');
    expect(status.textContent).toContain('讀不到這張照片（可能被刪掉了，或雲端相簿還沒下載到手機）：1 張');
    mounted.unmount();
  });

  it('自己打的卡池名稱（前後空白去掉）', async () => {
    const { mounted, current } = setup({ ok: true, cancelled: false, items: [{ ok: true, ref: 'gallery\\a.png', sourceName: null }] });
    setValue(nameInput(mounted), '  旅行的照片 ');
    click(button(mounted));
    await flush();
    expect(current().lotteryPrizes.N.at(-1)).toMatchObject({ folderPath: '旅行的照片', content: ['gallery\\a.png'] });
    const status = findElement(mounted.container, (el) => el.attributes.get('role') === 'status')!;
    expect(status.textContent).toBe('加了 1 張到 N 級卡池「旅行的照片」。');
    // 加好之後名稱回到今天的預設
    expect((nameInput(mounted) as unknown as { value: string }).value).toBe('相簿 2026-11-25');
    mounted.unmount();
  });

  it('卡池名稱有斜線：打字時就提醒，按下去也不開挑選器', async () => {
    const { mounted, deps, updateData } = setup({ ok: true, cancelled: false, items: [] });
    setValue(nameInput(mounted), '旅行/日本');
    expect(mounted.container.textContent).toContain('卡池名稱不能有斜線（/ 或 \\），請拿掉後再選圖片');
    click(button(mounted));
    await flush();
    expect(deps.pick).not.toHaveBeenCalled();
    expect(updateData).not.toHaveBeenCalled();
    mounted.unmount();
  });

  it('卡池名稱是空的：按下去才說', async () => {
    const { mounted, deps } = setup({ ok: true, cancelled: false, items: [] });
    setValue(nameInput(mounted), '   ');
    expect(mounted.container.textContent).not.toContain('請輸入卡池名稱');
    click(button(mounted));
    await flush();
    expect(mounted.container.textContent).toContain('請輸入卡池名稱');
    expect(deps.pick).not.toHaveBeenCalled();
    mounted.unmount();
  });

  it('沒選就關掉：什麼都不做、不說什麼', async () => {
    const { mounted, updateData, deps } = setup({ ok: true, cancelled: true, items: [] });
    click(button(mounted));
    await flush();
    expect(updateData).not.toHaveBeenCalled();
    expect(deps.markChanged).not.toHaveBeenCalled();
    expect(findElement(mounted.container, (el) => el.attributes.get('role') === 'status')).toBeNull();
    mounted.unmount();
  });

  it('全部沒加進來：不建立空卡池', async () => {
    const { mounted, updateData, deps } = setup({
      ok: true,
      cancelled: false,
      items: [{ ok: false, code: 'UNSUPPORTED_TYPE', sourceName: 'clip.mp4' }],
    });
    click(button(mounted));
    await flush();
    expect(updateData).not.toHaveBeenCalled();
    expect(deps.markChanged).not.toHaveBeenCalled();
    const status = findElement(mounted.container, (el) => el.attributes.get('role') === 'status')!;
    expect(status.textContent).toContain('沒有加進任何圖片，卡池沒有建立：');
    expect(status.textContent).toContain('不是支援的圖片格式');
    mounted.unmount();
  });

  it('挑選器開不起來（已經開著）', async () => {
    const { mounted, updateData } = setup({ ok: false, code: 'BUSY', message: 'busy' });
    click(button(mounted));
    await flush();
    expect(updateData).not.toHaveBeenCalled();
    expect(mounted.container.textContent).toContain('選圖片的畫面已經開著，請先把它關掉。');
    mounted.unmount();
  });

  it('挑選器丟錯（載入失敗等）也不會當掉', async () => {
    const { mounted } = setup(async () => { throw new Error('boom'); });
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    click(button(mounted));
    await flush();
    expect(mounted.container.textContent).toContain('打不開選圖片的畫面，請再試一次。');
    spy.mockRestore();
    mounted.unmount();
  });

  it('選圖片時按鈕停用、寫「選圖片中」', async () => {
    let finish!: (r: PickResult) => void;
    const { mounted, deps } = setup(() => new Promise<PickResult>((res) => { finish = res; }));
    click(button(mounted));
    await flush();
    const busy = byText(mounted.container, 'button', '選圖片中……')!;
    expect(busy).not.toBeNull();
    click(busy);
    expect(deps.pick).toHaveBeenCalledTimes(1);
    await act(async () => finish({ ok: true, cancelled: true, items: [] }));
    await flush();
    expect(byText(mounted.container, 'button', '從相簿選圖片')).not.toBeNull();
    mounted.unmount();
  });
});

// ── 下載這個卡池缺的圖 ─────────────────────────────────────────────────────────

describe('下載這個卡池的 N 張（PoolDownloadButton）', () => {
  beforeAll(() => {
    vi.stubGlobal('window', { HTMLIFrameElement: class {} });
    installFakeDomGlobals(() => {});
  });
  afterAll(() => {
    vi.unstubAllGlobals();
  });

  const status = (): GallerySyncStatus => ({
    state: 'idle', pendingUploads: 0, missingLocal: 2, missingEverywhere: 0, unsafe: 0, tooLarge: 0, decryptFailed: 0,
    lastPassAt: null, lastError: null, downloadAll: null,
  });

  function fakeSync(downloads?: { name: string; cloudSize: number | null }[]) {
    const sync: GallerySync & { lastPlan?: () => unknown } = {
      getStatus: status,
      subscribe: () => () => {},
      markChanged: () => {},
      ensureLocal: async (name) => ({ ok: true, name }),
      downloadAll: async () => null,
      stopDownloadAll: () => {},
    };
    if (downloads) sync.lastPlan = () => ({ downloads });
    return sync;
  }

  const MB = 1024 * 1024;
  const CONTENT = ['gallery\\a.png', 'gallery\\b.png', 'gallery\\c.png', 'C:\\old\\d.png', 'gallery\\b.png'];

  function setup(over: Partial<PoolDownloadDeps> & { local?: Set<string> } = {}) {
    const local = over.local ?? new Set(['a.png']);
    const deps: PoolDownloadDeps = {
      getSync: async () => fakeSync([{ name: 'b.png', cloudSize: 3 * MB + 44 }, { name: 'c.png', cloudSize: 1.5 * MB + 44 }]),
      environment: async () => ({ connected: true, unmetered: false }),
      localNames: async () => new Set(local),
      download: vi.fn(async (name: string) => { local.add(name); }),
      ...over,
    };
    const mounted = mountFake(<PoolDownloadButton content={CONTENT} deps={deps} />);
    return { mounted, deps, local };
  }

  it('用行動數據、有缺的圖：寫張數和大約大小；按了逐張下載，下載完就不見', async () => {
    const { mounted, deps } = setup();
    await flush();
    expect(mounted.container.textContent).toContain('現在用行動數據，卡池的圖片不會自動下載。');
    const btn = byText(mounted.container, 'button', '下載這個卡池的 2 張（約 4.5 MB）')!;
    expect(btn).not.toBeNull();
    click(btn);
    await flush();
    expect(deps.download).toHaveBeenCalledTimes(2);
    expect(vi.mocked(deps.download).mock.calls.map((c) => c[0]).sort()).toEqual(['b.png', 'c.png']);
    expect(mounted.html()).toBe('');
    mounted.unmount();
  });

  it('下載中顯示進度；下載不了的留在按鈕上', async () => {
    const pending: (() => void)[] = [];
    const { mounted } = setup({
      // 下載「完成」了但檔案沒存進來（例如雲端上沒有）
      download: vi.fn(() => new Promise<void>((res) => { pending.push(res); })),
    });
    await flush();
    click(byText(mounted.container, 'button', '下載這個卡池的 2 張')!);
    await flush();
    expect(mounted.container.textContent).toContain('下載中……（0/2）');
    await act(async () => pending.shift()!());
    await flush();
    expect(mounted.container.textContent).toContain('下載中……（1/2）');
    await act(async () => pending.shift()!());
    await flush();
    // 兩張都沒真的存進來（假的 download 沒加到 local）：按鈕還在
    expect(byText(mounted.container, 'button', '下載這個卡池的 2 張')).not.toBeNull();
    mounted.unmount();
  });

  it('不知道大小時不寫 MB', async () => {
    const { mounted } = setup({ getSync: async () => fakeSync([{ name: 'b.png', cloudSize: 3 * MB }]) });
    await flush();
    const btn = findElement(mounted.container, (el) => el.localName === 'button')!;
    expect(btn.textContent).toBe('下載這個卡池的 2 張');
    mounted.unmount();
  });

  it('沒有 lastPlan 的圖庫同步也能用（不寫大小）', async () => {
    const { mounted } = setup({ getSync: async () => fakeSync() });
    await flush();
    expect(findElement(mounted.container, (el) => el.localName === 'button')!.textContent).toBe('下載這個卡池的 2 張');
    mounted.unmount();
  });

  it('讀不到網路狀態：當成用行動數據，照樣顯示', async () => {
    const { mounted } = setup({ environment: async () => null });
    await flush();
    expect(byText(mounted.container, 'button', '下載這個卡池的 2 張')).not.toBeNull();
    mounted.unmount();
  });

  it.each([
    ['Wi-Fi（會自動下載）', { environment: async () => ({ connected: true, unmetered: true }) }],
    ['沒網路', { environment: async () => ({ connected: false, unmetered: false }) }],
    ['沒有圖庫同步', { getSync: async () => null }],
    ['讀不到手機的圖庫', { localNames: async () => null }],
    ['全部都有了', { local: new Set(['a.png', 'b.png', 'c.png']) }],
  ] as [string, Partial<PoolDownloadDeps> & { local?: Set<string> }][])('%s：不顯示', async (_label, over) => {
    const { mounted } = setup(over);
    await flush();
    expect(mounted.html()).toBe('');
    mounted.unmount();
  });
});
