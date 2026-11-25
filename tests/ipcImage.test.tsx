// IpcImage（src/components/Shared/IpcImage.tsx）和 src/platform/galleryImages.ts：
// - 電腦新同步沒打開：和原本一模一樣（同樣的 HTML、每個 src 只呼叫一次 readImageBase64、讀不到「載入失敗」）
// - 電腦新同步打開：讀不到的圖庫圖片 → ensureLocal → 再讀一次
// - 手機：uriFor 查本機檔 → convertFileSrc；沒有時下載、各種原因的提示文字、行動數據時「點一下下載」
// 測試環境沒有瀏覽器，用 tests/fakeDom.ts 的假 DOM 讓 react-dom 真的掛上、更新。
import { StrictMode, act } from 'react';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import IpcImage from '../src/components/Shared/IpcImage.tsx';
import {
  downloadGalleryImage, setGalleryImageEnvForTests, setPhoneGallerySource,
} from '../src/platform/galleryImages.ts';
import type { PhoneGallerySource } from '../src/platform/galleryImages.ts';
import type { GalleryEnsureResult, GallerySync, GallerySyncStatus } from '../src/platform/galleryTypes.ts';
import {
  IMAGE_PLACEHOLDER_TEXT, imagePlaceholderText, imageProblemFromEnsure, imageProblemFromErrorCode,
} from '../src/domain/imagePlaceholderText.ts';
import { click, findElement, fire, installFakeDomGlobals, mountFake } from './fakeDom.ts';
import type { Mounted } from './fakeDom.ts';

// ── 今天（第 5 階段之前）的 HTML，一個字都不能變 ───────────────────────────────
const LOADING_HTML = (cls: string) =>
  `<div class="animate-pulse bg-sky-50 flex items-center justify-center ${cls}"><div class="w-4 h-4 border-2 border-sky-200 border-t-sky-500 rounded-full animate-spin"></div></div>`;
const FAILED_HTML = (cls: string) =>
  `<div class="bg-slate-100 flex items-center justify-center text-slate-400 text-[10px] font-bold ${cls}">載入失敗</div>`;

const CLS = 'w-full h-full object-cover';
const REF = 'gallery\\cat.png';

/** 可以從外面決定結果的 Promise */
function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

/** 讓排隊中的 Promise 和 React 更新都跑完 */
const flush = async () => {
  for (let i = 0; i < 8; i++) await act(async () => {});
};

const baseStatus = (): GallerySyncStatus => ({
  state: 'idle', pendingUploads: 0, missingLocal: 1, missingEverywhere: 0, unsafe: 0, tooLarge: 0, decryptFailed: 0,
  lastPassAt: null, lastError: null, downloadAll: null,
});

/** 假的圖庫同步：ensureLocal 的結果由測試決定；pass() 模擬「做完一輪」 */
function fakeSync(ensure: (name: string, mode: string) => Promise<GalleryEnsureResult> | GalleryEnsureResult) {
  const listeners = new Set<() => void>();
  let status = baseStatus();
  const ensureLocal = vi.fn(async (name: string, options?: { autoDownload?: 'always' | 'unmetered' }) =>
    ensure(name, options?.autoDownload ?? 'always'));
  const sync: GallerySync & { pass(missingLocal?: number): void; poke(): void; ensureLocal: typeof ensureLocal } = {
    getStatus: () => status,
    subscribe(l) {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    markChanged: vi.fn(),
    ensureLocal,
    downloadAll: vi.fn(async () => null),
    stopDownloadAll: vi.fn(),
    pass(missingLocal = status.missingLocal) {
      status = { ...status, lastPassAt: (status.lastPassAt ?? 0) + 1, missingLocal };
      act(() => listeners.forEach((l) => l()));
    },
    /** 通知有變化，但沒做完一輪、缺的張數也沒變 */
    poke() {
      act(() => listeners.forEach((l) => l()));
    },
  };
  return sync;
}

const fail = (reason: Extract<GalleryEnsureResult, { ok: false }>['reason']): GalleryEnsureResult =>
  ({ ok: false, reason, message: reason });

let mounted: Mounted[] = [];
const mount = (el: React.ReactNode) => {
  const m = mountFake(el);
  mounted.push(m);
  return m;
};

type Win = { electronAPI?: unknown };
const win = () => globalThis.window as unknown as Win;

beforeAll(() => installFakeDomGlobals(vi.stubGlobal));
afterAll(() => vi.unstubAllGlobals());
beforeEach(() => {
  delete win().electronAPI;
});
afterEach(() => {
  mounted.forEach((m) => m.unmount());
  mounted = [];
  delete win().electronAPI;
  setGalleryImageEnvForTests();
  vi.restoreAllMocks();
});

// ── 電腦：新同步沒打開 ─────────────────────────────────────────────────────────

describe('電腦版、新同步沒打開（和原本完全一樣）', () => {
  const offEnv = () => {
    const getSync = vi.fn(async () => null);
    setGalleryImageEnvForTests({ currentSync: () => null, getSync, platform: () => 'electron' });
    return getSync;
  };

  it('讀取中 → 圖片：同樣的 HTML，只呼叫一次 readImageBase64', async () => {
    offEnv();
    const d = deferred<string | null>();
    const api = { readImageBase64: vi.fn(() => d.promise) };
    win().electronAPI = api;
    const m = mount(<IpcImage src={REF} className={CLS} alt="貓" />);
    expect(m.html()).toBe(LOADING_HTML(CLS));
    await act(async () => d.resolve('data:image/png;base64,AAAA'));
    await flush();
    expect(m.html()).toBe(`<img class="${CLS}" alt="貓" src="data:image/png;base64,AAAA"/>`);
    expect(api.readImageBase64).toHaveBeenCalledTimes(1);
    expect(api.readImageBase64).toHaveBeenCalledWith(REF);
  });

  it('讀不到（null）→「載入失敗」，不下載、不再讀', async () => {
    const getSync = offEnv();
    const api = { readImageBase64: vi.fn(async () => null) };
    win().electronAPI = api;
    const m = mount(<IpcImage src={REF} className={CLS} />);
    await flush();
    expect(m.html()).toBe(FAILED_HTML(CLS));
    expect(api.readImageBase64).toHaveBeenCalledTimes(1);
    // 只問了一聲有沒有圖庫同步（沒有），畫面不變
    expect(getSync.mock.calls.length).toBeLessThanOrEqual(1);
    await flush();
    expect(m.html()).toBe(FAILED_HTML(CLS));
  });

  it('讀檔丟錯 →「載入失敗」，照原本記一筆錯誤', async () => {
    offEnv();
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    win().electronAPI = { readImageBase64: vi.fn(async () => { throw new Error('boom'); }) };
    const m = mount(<IpcImage src={REF} className={CLS} />);
    await flush();
    expect(m.html()).toBe(FAILED_HTML(CLS));
    expect(error).toHaveBeenCalledWith('[IpcImage] Error loading image:', expect.any(Error));
  });

  it('沒有 src →「載入失敗」，不讀檔', async () => {
    offEnv();
    const api = { readImageBase64: vi.fn(async () => 'x') };
    win().electronAPI = api;
    const m = mount(<IpcImage src={null} className="c" />);
    await flush();
    expect(m.html()).toBe(FAILED_HTML('c'));
    expect(api.readImageBase64).not.toHaveBeenCalled();
  });

  it('換 src：每個 src 各讀一次；重畫同一個 src 不再讀；絕對路徑照原本直接讀', async () => {
    offEnv();
    const api = { readImageBase64: vi.fn(async (p: string) => `data:${p}`) };
    win().electronAPI = api;
    const m = mount(<IpcImage src={REF} className={CLS} />);
    await flush();
    m.render(<IpcImage src={REF} className={CLS} />);
    m.render(<IpcImage src={'C:\\pics\\a.png'} className={CLS} />);
    await flush();
    expect(m.html()).toBe(`<img class="${CLS}" alt="" src="data:C:\\pics\\a.png"/>`);
    expect(api.readImageBase64.mock.calls.map((c) => c[0])).toEqual([REF, 'C:\\pics\\a.png']);
  });

  it('autoDownload 在新同步沒打開時沒有作用（HTML 不多任何屬性）', async () => {
    offEnv();
    win().electronAPI = { readImageBase64: vi.fn(async () => 'data:a') };
    const m = mount(<IpcImage src={REF} className={CLS} autoDownload="unmetered" />);
    await flush();
    expect(m.html()).toBe(`<img class="${CLS}" alt="" src="data:a"/>`);
  });
});

// ── 電腦：新同步打開 ───────────────────────────────────────────────────────────

describe('電腦版、新同步打開', () => {
  it('圖庫圖片讀不到 → 下載中 → ensureLocal → 再讀一次 → 圖片', async () => {
    const d = deferred<GalleryEnsureResult>();
    const sync = fakeSync(() => d.promise);
    setGalleryImageEnvForTests({ currentSync: () => sync, getSync: async () => sync, platform: () => 'electron' });
    let present = false;
    const api = { readImageBase64: vi.fn(async () => (present ? 'data:ok' : null)) };
    win().electronAPI = api;
    const m = mount(<StrictMode><IpcImage src={REF} className={CLS} /></StrictMode>);
    await flush();
    // 不閃「載入失敗」，直接顯示下載中
    expect(m.html()).toBe(LOADING_HTML(CLS));
    expect(sync.ensureLocal).toHaveBeenCalledTimes(1);
    expect(sync.ensureLocal).toHaveBeenCalledWith('cat.png', { autoDownload: 'always' });
    present = true;
    await act(async () => d.resolve({ ok: true, name: 'cat.png' }));
    await flush();
    expect(m.html()).toBe(`<img class="${CLS}" alt="" src="data:ok"/>`);
    // StrictMode 下第一次讀了兩次（原本就這樣），下載後只再讀一次
    expect(api.readImageBase64.mock.calls.length).toBeLessThanOrEqual(3);
    expect(sync.ensureLocal).toHaveBeenCalledTimes(1);
  });

  it('沒網路 → 「連上網路後會自動下載」；做完一輪再試 → 圖片', async () => {
    let result: GalleryEnsureResult = fail('offline');
    const sync = fakeSync(() => result);
    setGalleryImageEnvForTests({ currentSync: () => sync, getSync: async () => sync, platform: () => 'electron' });
    let present = false;
    win().electronAPI = { readImageBase64: vi.fn(async () => (present ? 'data:ok' : null)) };
    const m = mount(<IpcImage src={REF} className={CLS} />);
    await flush();
    expect(m.html()).toContain('連上網路後會自動下載');
    result = { ok: true, name: 'cat.png' };
    present = true;
    sync.pass();
    // 背景重試時不閃載入中
    expect(m.html()).toContain('連上網路後會自動下載');
    await flush();
    expect(m.html()).toBe(`<img class="${CLS}" alt="" src="data:ok"/>`);
    expect(sync.ensureLocal).toHaveBeenCalledTimes(2);
  });

  it('雲端上還沒有、解不開：各自的字；太大在電腦上是「載入失敗」', async () => {
    for (const [reason, text] of [
      ['notInCloud', '雲端上還沒有這張圖片（等另一台同步）'],
      ['decryptFailed', '解不開（主密碼不同或檔案壞了）'],
      ['tooLarge', '載入失敗'],
    ] as const) {
      const sync = fakeSync(() => fail(reason));
      setGalleryImageEnvForTests({ currentSync: () => sync, getSync: async () => sync, platform: () => 'electron' });
      win().electronAPI = { readImageBase64: vi.fn(async () => null) };
      const m = mount(<IpcImage src={REF} className={CLS} />);
      await flush();
      expect(m.html()).toContain(text);
      m.unmount();
      mounted = mounted.filter((x) => x !== m);
    }
  });

  it('下載說好了但還是讀不到 →「載入失敗」，不會一直重下載', async () => {
    const sync = fakeSync(() => ({ ok: true, name: 'cat.png' }));
    setGalleryImageEnvForTests({ currentSync: () => sync, getSync: async () => sync, platform: () => 'electron' });
    const api = { readImageBase64: vi.fn(async () => null) };
    win().electronAPI = api;
    const m = mount(<IpcImage src={REF} className={CLS} />);
    await flush();
    expect(m.html()).toBe(FAILED_HTML(CLS));
    expect(sync.ensureLocal).toHaveBeenCalledTimes(1);
    expect(api.readImageBase64).toHaveBeenCalledTimes(2);
  });

  it('圖庫同步還沒建好：先「載入失敗」，建好後照樣下載', async () => {
    const sync = fakeSync(() => ({ ok: true, name: 'cat.png' }));
    const built = deferred<GallerySync | null>();
    setGalleryImageEnvForTests({ currentSync: () => null, getSync: () => built.promise, platform: () => 'electron' });
    win().electronAPI = { readImageBase64: vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce('data:ok') };
    const m = mount(<IpcImage src={REF} className={CLS} />);
    await flush();
    expect(m.html()).toBe(FAILED_HTML(CLS));
    await act(async () => built.resolve(sync));
    await flush();
    expect(m.html()).toBe(`<img class="${CLS}" alt="" src="data:ok"/>`);
  });

  it('不是圖庫圖片（絕對路徑）讀不到：不下載，「載入失敗」', async () => {
    const sync = fakeSync(() => ({ ok: true, name: 'x' }));
    setGalleryImageEnvForTests({ currentSync: () => sync, getSync: async () => sync, platform: () => 'electron' });
    win().electronAPI = { readImageBase64: vi.fn(async () => null) };
    const m = mount(<IpcImage src={'C:\\pics\\a.png'} className={CLS} />);
    await flush();
    expect(m.html()).toBe(FAILED_HTML(CLS));
    expect(sync.ensureLocal).not.toHaveBeenCalled();
  });
});

// ── 手機 ───────────────────────────────────────────────────────────────────────

describe('手機版', () => {
  /** 假的本機圖庫：files 裡有的就存在 */
  const phone = (files: Set<string>, sync: GallerySync | null) => {
    const source: PhoneGallerySource = {
      uriFor: vi.fn(async (name: string) => ({
        exists: files.has(name), size: files.has(name) ? 10 : 0, uri: `file:///data/files/gallery/${name}`,
      })),
    };
    setGalleryImageEnvForTests({
      currentSync: () => sync,
      getSync: async () => sync,
      platform: () => 'capacitor',
      convertFileSrc: (uri) => uri.replace('file://', 'https://localhost/_capacitor_file_'),
    });
    setPhoneGallerySource(source);
    return source;
  };
  const urlOf = (name: string) => `https://localhost/_capacitor_file_/data/files/gallery/${name}`;

  it('本機有 → 直接讀檔的網址（沒有 ?v）；同一張圖兩個地方只查一次', async () => {
    const sync = fakeSync(() => ({ ok: true, name: 'cat.png' }));
    const source = phone(new Set(['cat.png']), sync);
    const m = mount(<><IpcImage src={REF} className={CLS} /><IpcImage src="gallery/cat.png" className="x" /></>);
    await flush();
    expect(m.html()).toBe(`<img class="${CLS}" alt="" src="${urlOf('cat.png')}"/><img class="x" alt="" src="${urlOf('cat.png')}"/>`);
    expect(source.uriFor).toHaveBeenCalledTimes(1);
    expect(sync.ensureLocal).not.toHaveBeenCalled();
  });

  it('本機沒有 → 下載中（載入中的樣子）→ 下載好 → 網址加 ?v=1', async () => {
    const files = new Set<string>();
    const d = deferred<GalleryEnsureResult>();
    const sync = fakeSync(() => d.promise);
    phone(files, sync);
    const m = mount(<IpcImage src={REF} className={CLS} />);
    await flush();
    expect(m.html()).toBe(LOADING_HTML(CLS));
    expect(sync.ensureLocal).toHaveBeenCalledWith('cat.png', { autoDownload: 'always' });
    files.add('cat.png');
    await act(async () => d.resolve({ ok: true, name: 'cat.png' }));
    await flush();
    expect(m.html()).toBe(`<img class="${CLS}" alt="" src="${urlOf('cat.png')}?v=1"/>`);
  });

  it('沒網路 →「連上網路後會自動下載」；做完一輪自動再試', async () => {
    const files = new Set<string>();
    let result: GalleryEnsureResult = fail('offline');
    const sync = fakeSync(() => result);
    phone(files, sync);
    const m = mount(<IpcImage src={REF} className={CLS} />);
    await flush();
    expect(m.html()).toBe(`<div class="bg-slate-100 flex items-center justify-center text-center p-1 leading-tight break-words text-slate-400 text-[10px] font-bold ${CLS}">連上網路後會自動下載</div>`);
    // 狀態變了但不是做完一輪：不重試
    sync.poke();
    await flush();
    expect(sync.ensureLocal).toHaveBeenCalledTimes(1);
    result = { ok: true, name: 'cat.png' };
    files.add('cat.png');
    sync.pass();
    await flush();
    // 背景下載好了：重查時本機就有，這個網址之前沒給 <img> 用過，不用加 ?v
    expect(m.html()).toBe(`<img class="${CLS}" alt="" src="${urlOf('cat.png')}"/>`);
    expect(sync.ensureLocal).toHaveBeenCalledTimes(1);
  });

  it('沒網路 → 網路恢復、做完一輪 → 重查本機還沒有 → 再請圖庫同步下載', async () => {
    const files = new Set<string>();
    let online = false;
    const sync = fakeSync((name) => {
      if (!online) return fail('offline');
      files.add(name);
      return { ok: true, name };
    });
    phone(files, sync);
    const m = mount(<IpcImage src={REF} className={CLS} />);
    await flush();
    expect(m.html()).toContain('連上網路後會自動下載');
    online = true;
    sync.pass();
    // 背景重試時不閃載入中
    expect(m.html()).toContain('連上網路後會自動下載');
    await flush();
    expect(sync.ensureLocal).toHaveBeenCalledTimes(2);
    expect(m.html()).toBe(`<img class="${CLS}" alt="" src="${urlOf('cat.png')}?v=1"/>`);
  });

  it('另一台還沒上傳、太大、解不開：D12 的字', async () => {
    for (const [reason, text] of [
      ['notInCloud', '雲端上還沒有這張圖片（等另一台同步）'],
      ['tooLarge', '這張圖片太大，手機開不了'],
      ['decryptFailed', '解不開（主密碼不同或檔案壞了）'],
      ['unsafe', '載入失敗'],
      ['error', '載入失敗'],
    ] as const) {
      const sync = fakeSync(() => fail(reason));
      phone(new Set(), sync);
      const m = mount(<IpcImage src={REF} className={CLS} />);
      await flush();
      expect(m.html()).toContain(`>${text}</div>`);
      m.unmount();
      mounted = mounted.filter((x) => x !== m);
    }
  });

  it('電腦上的絕對路徑 →「這張圖片只在電腦上」，不查檔、不下載', async () => {
    const sync = fakeSync(() => ({ ok: true, name: 'x' }));
    const source = phone(new Set(), sync);
    const m = mount(<><IpcImage src={'C:\\Users\\me\\Pictures\\a.png'} className={CLS} /><IpcImage src={'\\\\server\\share\\b.jpg'} className="x" /></>);
    await flush();
    expect(m.html()).toContain('這張圖片只在電腦上');
    expect(m.html().match(/這張圖片只在電腦上/g)).toHaveLength(2);
    expect(source.uriFor).not.toHaveBeenCalled();
    expect(sync.ensureLocal).not.toHaveBeenCalled();
  });

  // 字體放大（1.3 倍）時，48 px 的縮圖裡整句話擠成一行兩個字（第 3 階段計畫修訂 E9 ②）
  it("tinyPlaceholder 'always'（抽卡紀錄的縮圖）：只顯示圖示，整句話在 title 和 aria-label", async () => {
    phone(new Set(), fakeSync(() => ({ ok: true, name: 'x' })));
    const m = mount(<IpcImage src={'C:\\Users\\me\\Pictures\\a.png'} className={CLS} tinyPlaceholder="always" />);
    await flush();
    const html = m.html();
    expect(html).toMatch(/^<div role="img" title="這張圖片只在電腦上" aria-label="這張圖片只在電腦上" class="bg-slate-100 [^"]*"><svg [^>]*class="lucide lucide-monitor w-5 h-5 shrink-0"[^>]*aria-hidden="true">/);
    // 畫面上看得到的字只有圖示（沒有文字）
    expect(html.replace(/<[^>]*>/g, '')).toBe('');
  });

  it("tinyPlaceholder 'narrow'（卡池預覽）：窄畫面顯示圖示、寬畫面照舊整句；「點一下下載」照樣按得下去", async () => {
    const files = new Set<string>();
    const sync = fakeSync((name, mode) => {
      if (mode === 'unmetered') return fail('metered');
      files.add(name);
      return { ok: true, name };
    });
    phone(files, sync);
    const m = mount(<><IpcImage src={'C:\\a.png'} className="x" tinyPlaceholder="narrow" /><IpcImage src={REF} className="grid" autoDownload="unmetered" tinyPlaceholder="narrow" /></>);
    await flush();
    const html = m.html();
    expect(html).toContain('<div role="img" title="這張圖片只在電腦上" aria-label="這張圖片只在電腦上"');
    expect(html).toMatch(/lucide-monitor w-5 h-5 shrink-0 md:hidden/);
    expect(html).toContain('<span class="max-md:hidden">這張圖片只在電腦上</span>');
    expect(html).toContain('<button type="button" title="點一下下載" aria-label="點一下下載"');
    expect(html).toMatch(/lucide-download w-5 h-5 shrink-0 md:hidden/);
    expect(html).toContain('<span class="max-md:hidden">點一下下載</span>');
    click(findElement(m.container, (el) => el.localName === 'button')!);
    await flush();
    expect(sync.ensureLocal).toHaveBeenLastCalledWith('cat.png', { autoDownload: 'always' });
  });

  it('沒有 tinyPlaceholder：和原本一樣是整句話；「載入失敗」在小格子也照舊', async () => {
    phone(new Set(), null);
    const m = mount(<><IpcImage src={'C:\\a.png'} className="x" /><IpcImage src={REF} className={CLS} tinyPlaceholder="always" /></>);
    await flush();
    expect(m.html()).toBe(
      '<div class="bg-slate-100 flex items-center justify-center text-center p-1 leading-tight break-words text-slate-400 text-[10px] font-bold x">這張圖片只在電腦上</div>' +
        FAILED_HTML(CLS),
    );
  });

  it("autoDownload 'unmetered'：用行動數據時「點一下下載」，點了才下載", async () => {
    const files = new Set<string>();
    const sync = fakeSync((name, mode) => {
      if (mode === 'unmetered') return fail('metered');
      files.add(name);
      return { ok: true, name };
    });
    phone(files, sync);
    const m = mount(<IpcImage src={REF} className={CLS} autoDownload="unmetered" />);
    await flush();
    expect(m.html()).toContain('點一下下載');
    expect(sync.ensureLocal).toHaveBeenCalledWith('cat.png', { autoDownload: 'unmetered' });
    const button = findElement(m.container, (el) => el.localName === 'button');
    expect(button).not.toBeNull();
    click(button!);
    await flush();
    expect(sync.ensureLocal).toHaveBeenLastCalledWith('cat.png', { autoDownload: 'always' });
    expect(m.html()).toBe(`<img class="${CLS}" alt="" src="${urlOf('cat.png')}?v=1"/>`);
  });

  it("同一張圖一個地方 'unmetered'、另一個地方 'always'（例如放大圖）：一律下載", async () => {
    const files = new Set<string>();
    const sync = fakeSync((name, mode) => {
      if (mode === 'unmetered') return fail('metered');
      files.add(name);
      return { ok: true, name };
    });
    phone(files, sync);
    const m = mount(<IpcImage src={REF} className="grid" autoDownload="unmetered" />);
    await flush();
    expect(m.html()).toContain('點一下下載');
    m.render(<><IpcImage src={REF} className="grid" autoDownload="unmetered" /><IpcImage src={REF} className="big" /></>);
    await flush();
    expect(m.html()).toBe(`<img class="grid" alt="" src="${urlOf('cat.png')}?v=1"/><img class="big" alt="" src="${urlOf('cat.png')}?v=1"/>`);
  });

  it('downloadGalleryImage（給卡池的「下載這個卡池」用）：畫面上的格子跟著更新', async () => {
    const files = new Set<string>();
    const sync = fakeSync((name, mode) => {
      if (mode === 'unmetered') return fail('metered');
      files.add(name);
      return { ok: true, name };
    });
    phone(files, sync);
    const m = mount(<IpcImage src={REF} className={CLS} autoDownload="unmetered" />);
    await flush();
    await act(async () => downloadGalleryImage('cat.png'));
    await flush();
    expect(m.html()).toContain(`src="${urlOf('cat.png')}?v=1"`);
  });

  it('還沒接上本機圖庫（WP9 之前）→「載入失敗」；接上後自動重查', async () => {
    const sync = fakeSync(() => ({ ok: true, name: 'cat.png' }));
    setGalleryImageEnvForTests({
      currentSync: () => sync, getSync: async () => sync, platform: () => 'capacitor', convertFileSrc: (u) => u,
    });
    const m = mount(<IpcImage src={REF} className={CLS} />);
    await flush();
    expect(m.html()).toBe(FAILED_HTML(CLS));
    act(() => setPhoneGallerySource({ uriFor: async () => ({ exists: true, size: 1, uri: 'file:///g/cat.png' }) }));
    await flush();
    expect(m.html()).toBe(`<img class="${CLS}" alt="" src="file:///g/cat.png"/>`);
  });

  it('沒有圖庫同步（還沒加入雲端）而本機沒有 →「載入失敗」', async () => {
    phone(new Set(), null);
    const m = mount(<IpcImage src={REF} className={CLS} />);
    await flush();
    expect(m.html()).toBe(FAILED_HTML(CLS));
  });

  it('<img> 讀檔失敗（檔案壞了）→「載入失敗」', async () => {
    phone(new Set(['cat.png']), null);
    const m = mount(<IpcImage src={REF} className={CLS} />);
    await flush();
    const img = findElement(m.container, (el) => el.localName === 'img');
    fire(img!, 'onError');
    expect(m.html()).toBe(FAILED_HTML(CLS));
  });

  it('沒有 src、不是圖庫路徑 →「載入失敗」', async () => {
    const source = phone(new Set(), null);
    const m = mount(<><IpcImage src={null} className="a" /><IpcImage src={'other\\cat.png'} className="b" /></>);
    await flush();
    expect(m.html()).toBe(FAILED_HTML('a') + FAILED_HTML('b'));
    expect(source.uriFor).not.toHaveBeenCalled();
  });
});

describe('瀏覽器模式（開發用）', () => {
  it('照原本向開發伺服器要圖片', () => {
    setGalleryImageEnvForTests({ platform: () => 'browser' });
    const m = mount(<IpcImage src={REF} className={CLS} />);
    expect(m.html()).toBe(`<img class="${CLS}" alt="" src="/api/rewards/image?imagePath=${encodeURIComponent(REF)}"/>`);
  });
});

describe('提示文字（imagePlaceholderText）', () => {
  it('D12 的五句和「點一下下載」一字不差', () => {
    expect(IMAGE_PLACEHOLDER_TEXT).toEqual({
      desktopOnly: '這張圖片只在電腦上',
      offline: '連上網路後會自動下載',
      notInCloud: '雲端上還沒有這張圖片（等另一台同步）',
      tooLarge: '這張圖片太大，手機開不了',
      decryptFailed: '解不開（主密碼不同或檔案壞了）',
      tapToDownload: '點一下下載',
      failed: '載入失敗',
    });
  });

  it('ensureLocal 的原因、錯誤代號 → 字', () => {
    expect(imageProblemFromEnsure('metered')).toBe('tapToDownload');
    expect(imageProblemFromEnsure('disabled')).toBe('failed');
    expect(imageProblemFromErrorCode('NETWORK')).toBe('offline');
    expect(imageProblemFromErrorCode('TIMEOUT')).toBe('offline');
    expect(imageProblemFromErrorCode('NOT_FOUND')).toBe('notInCloud');
    expect(imageProblemFromErrorCode('TOO_LARGE')).toBe('tooLarge');
    expect(imageProblemFromErrorCode('DECRYPT_FAILED')).toBe('decryptFailed');
    expect(imageProblemFromErrorCode('AUTH_FAILED')).toBe('failed');
  });

  it('電腦上沒有「只在電腦上」「手機開不了」的說法', () => {
    expect(imagePlaceholderText('tooLarge', 'desktop')).toBe('載入失敗');
    expect(imagePlaceholderText('desktopOnly', 'desktop')).toBe('載入失敗');
    expect(imagePlaceholderText('offline', 'desktop')).toBe('連上網路後會自動下載');
  });
});
