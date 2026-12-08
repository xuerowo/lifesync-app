// 自動截圖與手機版面檢查（階段 3 的驗證工具，第 3 階段計畫第 7 節）。
// 透過 Chromium 的遠端除錯（CDP，用 Node 內建的 WebSocket）操作一個已經開著的畫面：
// 電腦版沙盒（npm run sandbox -- --built --debug-port 9301 --copy <假資料>），
// 或模擬器／手機上的 WebView（先用 adb forward 把它的除錯連接埠接到本機）。
//
// 用法（在專案資料夾執行）：
//   node scripts/ui-shots.ts --port 9301 --desktop --widths 768,1024,1280 --out <資料夾>
//       電腦版：每個畫面、每個寬度各一張「整頁」截圖（高度＝主畫面捲動區的內容高度），給 ui-diff.cjs 比對（用 --tolerance 2，原因見 stableShot）
//   node scripts/ui-shots.ts --port 9301 --phone --checks --out <資料夾>
//       手機版：每個畫面照「一個螢幕高」分段截圖（往下捲一段截一張），--checks 另外檢查版面、寫出 checks.json
//       連到電腦版沙盒時自動開啟觸控模擬（沒有滑鼠、手指點按），連到 Android WebView 時用真的畫面
// 其他參數：
//   --scenes a,b,c        只跑這些畫面（名稱見 --list）
//   --list                列出所有畫面後結束
//   --width 412 --height 915 --dpr 2.625
//                         手機版的模擬螢幕（只用在電腦版沙盒；預設 412×915、2.625 倍）
//   --strict              --checks 有任何一項沒通過時，結束代碼是 1
//
// 為了讓同一份程式截兩次的結果完全一樣：
// - 畫面的時鐘停在假資料的「現在」（ui-fixture.ts 的 FIXTURE_NOW），Math.random 改成固定的亂數序列
// - 關掉所有 CSS 動畫、轉場和輸入游標；截圖前把還在跑的動畫直接跳到結尾
// - 電腦版用螢幕本身的縮放比例截（強制 1 倍時同一個畫面會截出不同的圖，見 stableShot）
// - 忽略真的滑鼠鍵盤（避免游標剛好停在視窗上造成 hover 效果），頁面一律當作有焦點
// - 每個畫面都先清空 localStorage、重新載入；截圖前把焦點移開，連截好幾張取出現最多次的那張（見 stableShot）
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { fixtureNowMs } from './ui-fixture.ts';

// ---------------------------------------------------------------------------
// 畫面清單
// ---------------------------------------------------------------------------

interface ClickAction {
  /** 要點的元素（CSS 選擇器） */
  click: string;
  /** 只點文字包含這段的 */
  text?: string;
  /** 有好幾個時，點「離這段文字最近」的那個（例如某個任務那一列的編輯鈕） */
  near?: string;
  /** 符合條件的第幾個（從 0 開始，預設 0） */
  nth?: number;
}

export interface Scene {
  name: string;
  /** localStorage 的 activeTab／taskSubTab／planView／rewardSubTab／hallView，以及其他要先放進去的值 */
  storage: Record<string, string>;
  /** 載入後依序要點的按鈕 */
  actions?: ClickAction[];
  /** 點完之後畫面上一定要出現的文字（用來確認真的打開了） */
  expectText?: string;
}

const tab = (activeTab: string, extra: Record<string, string> = {}) => ({ activeTab, ...extra });

export const SCENES: Scene[] = [
  { name: 'indicators', storage: tab('indicators') },
  { name: 'tasks-list', storage: tab('tasks', { taskSubTab: 'list', planView: 'list' }) },
  { name: 'tasks-pomodoro', storage: tab('tasks', { taskSubTab: 'pomodoro' }) },
  {
    name: 'tasks-pomodoro-running',
    storage: tab('tasks', { taskSubTab: 'pomodoro', pomodoroSelectedTaskIds: JSON.stringify(['sample-task-reading']) }),
    actions: [{ click: 'button', text: '開始專注' }],
    expectText: '專注中',
  },
  { name: 'tasks-history', storage: tab('tasks', { taskSubTab: 'list', planView: 'history' }) },
  { name: 'tasks-calendar', storage: tab('tasks', { taskSubTab: 'list', planView: 'calendar' }) },
  { name: 'tasks-note', storage: tab('tasks', { taskSubTab: 'note' }) },
  { name: 'tasks-rules', storage: tab('tasks', { taskSubTab: 'rules' }) },
  { name: 'rewards-lottery', storage: tab('rewards', { rewardSubTab: 'lottery', hallView: 'draw' }) },
  { name: 'rewards-config', storage: tab('rewards', { rewardSubTab: 'lottery', hallView: 'config' }) },
  { name: 'rewards-pending', storage: tab('rewards', { rewardSubTab: 'pending' }) },
  { name: 'rewards-history', storage: tab('rewards', { rewardSubTab: 'lottery', hallView: 'history' }) },
  { name: 'rewards-achievements', storage: tab('rewards', { rewardSubTab: 'achievements' }) },
  { name: 'settings', storage: tab('settings') },
  { name: 'settings-help', storage: tab('settings'), actions: [{ click: 'button', text: '設定教學' }], expectText: '關閉教學' },
  {
    name: 'dialog-task-major',
    storage: tab('tasks', { taskSubTab: 'list' }),
    actions: [{ click: 'button', text: '編輯', near: '養成運動習慣' }],
  },
  {
    name: 'dialog-task-weekly',
    storage: tab('tasks', { taskSubTab: 'list' }),
    actions: [{ click: '[aria-label="編輯任務"]', near: '慢跑 30 分鐘' }],
  },
  { name: 'dialog-note', storage: tab('tasks', { taskSubTab: 'note' }), actions: [{ click: '[aria-label="編輯筆記"]' }] },
  { name: 'dialog-priority', storage: tab('tasks', { taskSubTab: 'list' }), actions: [{ click: 'button', text: '管理優先順序' }] },
  { name: 'dialog-reward-history', storage: tab('rewards', { rewardSubTab: 'lottery', hallView: 'history' }), actions: [{ click: '[aria-label="編輯"]' }] },
  { name: 'dialog-task-history', storage: tab('tasks', { taskSubTab: 'list', planView: 'history' }), actions: [{ click: '[aria-label="編輯紀錄"]' }] },
  {
    name: 'dialog-pomodoro-summary',
    storage: tab('tasks', { taskSubTab: 'pomodoro' }),
    // 第 4 筆：3 輪、有心流、有任務（見 ui-fixture.ts 的專注紀錄）
    actions: [{ click: '[aria-label="查看詳情"]', nth: 3 }],
    expectText: '這次專注的紀錄',
  },
];

// ---------------------------------------------------------------------------
// 參數
// ---------------------------------------------------------------------------

interface Options {
  port: number;
  mode: 'desktop' | 'phone';
  widths: number[];
  phoneWidth: number;
  phoneHeight: number;
  dpr: number;
  checks: boolean;
  strict: boolean;
  out: string;
  scenes: Scene[];
}

const USAGE = `用法：
  node scripts/ui-shots.ts --port <連接埠> --desktop [--widths 768,1024,1280] --out <資料夾> [--scenes a,b]
  node scripts/ui-shots.ts --port <連接埠> --phone [--checks] [--strict] [--width 412 --height 915 --dpr 2.625] --out <資料夾> [--scenes a,b]
  node scripts/ui-shots.ts --list`;

function parseArgs(argv: string[]): Options | null {
  const o: Partial<Options> & { scenes?: Scene[] } = { widths: [768, 1024, 1280], phoneWidth: 412, phoneHeight: 915, dpr: 2.625, checks: false, strict: false };
  const num = (v: string | undefined, name: string) => {
    const n = Number(v);
    if (!v || !Number.isFinite(n) || n <= 0) throw new Error(`${name} 後面要接正數`);
    return n;
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--list') {
      for (const s of SCENES) console.log(s.name);
      return null;
    } else if (a === '--port') o.port = num(argv[++i], '--port');
    else if (a === '--desktop') o.mode = 'desktop';
    else if (a === '--phone') o.mode = 'phone';
    else if (a === '--widths') o.widths = (argv[++i] ?? '').split(',').map((w) => num(w, '--widths'));
    else if (a === '--width') o.phoneWidth = num(argv[++i], '--width');
    else if (a === '--height') o.phoneHeight = num(argv[++i], '--height');
    else if (a === '--dpr') o.dpr = num(argv[++i], '--dpr');
    else if (a === '--checks') o.checks = true;
    else if (a === '--strict') o.strict = true;
    else if (a === '--out') o.out = path.resolve(argv[++i] ?? '');
    else if (a === '--scenes') {
      const names = (argv[++i] ?? '').split(',').filter(Boolean);
      const unknown = names.filter((n) => !SCENES.some((s) => s.name === n));
      if (unknown.length) throw new Error(`沒有這些畫面：${unknown.join('、')}（--list 看全部）`);
      o.scenes = SCENES.filter((s) => names.includes(s.name));
    } else throw new Error(`看不懂的參數：${a}`);
  }
  if (!o.port) throw new Error('要用 --port 指定除錯連接埠');
  if (!o.mode) throw new Error('要指定 --desktop 或 --phone');
  if (!o.out) throw new Error('要用 --out 指定截圖放哪裡');
  if (o.checks && o.mode !== 'phone') throw new Error('--checks 只用在 --phone');
  return { ...(o as Options), scenes: o.scenes ?? SCENES };
}

// ---------------------------------------------------------------------------
// CDP 連線
// ---------------------------------------------------------------------------

interface CdpTarget { type: string; url: string; webSocketDebuggerUrl?: string }

export class Cdp {
  private ws: WebSocket;
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; method: string }>();
  private listeners = new Map<string, Array<(params: unknown) => void>>();

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(String(ev.data)) as { id?: number; method?: string; params?: unknown; result?: unknown; error?: { message: string } };
      if (msg.id !== undefined) {
        const p = this.pending.get(msg.id);
        if (!p) return;
        this.pending.delete(msg.id);
        if (msg.error) p.reject(new Error(`${p.method}：${msg.error.message}`));
        else p.resolve(msg.result);
      } else if (msg.method) {
        for (const fn of this.listeners.get(msg.method) ?? []) fn(msg.params);
      }
    });
    ws.addEventListener('close', () => {
      for (const p of this.pending.values()) p.reject(new Error('除錯連線中斷了（程式被關掉了？）'));
      this.pending.clear();
    });
  }

  static async connect(port: number): Promise<{ cdp: Cdp; browser: string }> {
    const base = `http://127.0.0.1:${port}`;
    let targets: CdpTarget[];
    let version: Record<string, string>;
    try {
      targets = (await (await fetch(`${base}/json/list`)).json()) as CdpTarget[];
      version = (await (await fetch(`${base}/json/version`)).json()) as Record<string, string>;
    } catch {
      throw new Error(`連不上 127.0.0.1:${port}。沙盒要用 npm run sandbox -- --built --debug-port ${port} 開；手機要先 adb forward`);
    }
    const page = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl && !t.url.startsWith('devtools://'));
    if (!page?.webSocketDebuggerUrl) throw new Error(`127.0.0.1:${port} 上找不到畫面`);
    const ws = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener('open', () => resolve(), { once: true });
      ws.addEventListener('error', () => reject(new Error('除錯連線失敗')), { once: true });
    });
    const browser = version['Android-Package'] ? `Android WebView（${version['Android-Package']}）` : (version.Browser ?? '');
    return { cdp: new Cdp(ws), browser };
  }

  send<T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, method });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  once(method: string, timeoutMs: number): Promise<void> {
    return new Promise<void>((resolve) => {
      const list = this.listeners.get(method) ?? [];
      const timer = setTimeout(done, timeoutMs);
      function done() {
        clearTimeout(timer);
        const i = list.indexOf(done);
        if (i >= 0) list.splice(i, 1);
        resolve();
      }
      list.push(done);
      this.listeners.set(method, list);
    });
  }

  /** 在頁面裡執行一段程式，回傳結果（Promise 會等它完成） */
  async eval<T = unknown>(expression: string): Promise<T> {
    const r = await this.send<{ result: { value?: T }; exceptionDetails?: { text: string; exception?: { description?: string } } }>('Runtime.evaluate', {
      expression, awaitPromise: true, returnByValue: true,
    });
    if (r.exceptionDetails) throw new Error(`頁面裡的程式出錯：${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`);
    return r.result.value as T;
  }

  close() {
    this.ws.close();
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// 每次載入頁面前先執行的程式：固定時鐘與亂數、關掉動畫
// ---------------------------------------------------------------------------

function initScript(nowMs: number): string {
  return `(() => {
    const FIXED = ${nowMs};
    const RealDate = Date;
    class FixedDate extends RealDate {
      constructor(...args) { if (args.length === 0) super(FIXED); else super(...args); }
      static now() { return FIXED; }
    }
    FixedDate.parse = RealDate.parse;
    FixedDate.UTC = RealDate.UTC;
    globalThis.Date = FixedDate;
    let seed = 123456789;
    Math.random = () => {
      seed = (seed + 0x6D2B79F5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const addStyle = () => {
      const s = document.createElement('style');
      s.id = '__ls3-freeze';
      s.textContent = '*,*::before,*::after{animation:none!important;transition:none!important;caret-color:transparent!important}';
      (document.head || document.documentElement).appendChild(s);
    };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', addStyle); else addStyle();
  })();`;
}

/** 頁面裡用的小工具（每次載入後放進 window.__ls3） */
const PAGE_HELPERS = `(() => {
  if (window.__ls3) return;
  const textOf = (el) => (el.textContent || '').replace(/\\s+/g, ' ').trim();
  window.__ls3 = {
    ready() {
      return !!document.querySelector('main') && !document.querySelector('div.animate-pulse.bg-sky-50 > div.animate-spin');
    },
    click(a) {
      let list = [...document.querySelectorAll(a.click)];
      if (a.text) list = list.filter((el) => textOf(el).includes(a.text));
      if (a.near) {
        const scored = [];
        for (const el of list) {
          let p = el;
          while (p && !textOf(p).includes(a.near)) p = p.parentElement;
          if (p) scored.push([textOf(p).length, el]);
        }
        scored.sort((x, y) => x[0] - y[0]);
        list = scored.map((x) => x[1]);
      }
      const el = list[a.nth || 0];
      if (!el) return false;
      el.scrollIntoView({ block: 'center' });
      el.click();
      return true;
    },
    finishAnimations() {
      for (const an of document.getAnimations()) { try { an.finish(); } catch { /* 無限循環的動畫跳不到結尾，不管它 */ } }
    },
    scrollHeight() {
      const s = document.querySelector('.app-scroll');
      // 主畫面有左右捲軸時（內容太寬），捲軸本身也佔高度，要加進去才不會又出現上下捲軸
      const hBar = s ? s.offsetHeight - s.clientHeight : 0;
      return Math.ceil(Math.max(s ? s.scrollHeight + hBar : 0, document.documentElement.scrollHeight));
    },
    /** 畫面中央往外找第一個可以上下捲動的元素（對話框開著時是對話框自己的捲動區） */
    scroller() {
      let el = document.elementFromPoint(innerWidth / 2, innerHeight / 2);
      while (el && el !== document.documentElement) {
        const cs = getComputedStyle(el);
        if ((cs.overflowY === 'auto' || cs.overflowY === 'scroll') && el.scrollHeight > el.clientHeight + 1) return el;
        el = el.parentElement;
      }
      return document.querySelector('.app-scroll');
    },
  };
})()`;

// ---------------------------------------------------------------------------
// 手機版面檢查（第 3 階段計畫 7.2）：在頁面裡跑，回傳結果
// ---------------------------------------------------------------------------

const CHECKS = `(() => {
  const W = innerWidth;
  const MAX_ITEMS = 25;
  const desc = (el) => {
    const cls = typeof el.className === 'string' ? el.className.trim().replace(/\\s+/g, '.') : '';
    const text = (el.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 30);
    return el.tagName.toLowerCase() + (cls ? '.' + cls.slice(0, 90) : '') + (text ? ' 「' + text + '」' : '');
  };
  const displayed = (el) => {
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return false;
    const cs = getComputedStyle(el);
    return cs.visibility !== 'hidden' && cs.display !== 'none';
  };
  const opacityOf = (el) => {
    let o = 1;
    for (let p = el; p && p.nodeType === 1; p = p.parentElement) o *= Number(getComputedStyle(p).opacity);
    return o;
  };
  // 被父層裁切或可以左右捲動的元素，超出畫面是正常的
  const clippedX = (el) => {
    for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
      const ox = getComputedStyle(p).overflowX;
      if (ox !== 'visible') return true;
    }
    return false;
  };
  const srOnly = (el) => {
    const r = el.getBoundingClientRect();
    return r.width <= 1 && r.height <= 1;
  };
  const result = { width: W, failures: {}, counts: {} };
  const add = (key, item) => {
    result.counts[key] = (result.counts[key] || 0) + 1;
    const list = (result.failures[key] = result.failures[key] || []);
    if (list.length < MAX_ITEMS) list.push(item);
  };

  // 1. 主畫面不能左右捲動
  const scroll = document.querySelector('.app-scroll');
  if (scroll && scroll.scrollWidth > scroll.clientWidth) add('pageScrollX', 'scrollWidth ' + scroll.scrollWidth + ' > clientWidth ' + scroll.clientWidth);

  // 2. 不能有東西超出畫面左右（在會裁切／可以左右捲動的容器裡的不算；只報最外層那個）
  const offenders = new Set();
  for (const el of document.body.querySelectorAll('*')) {
    if (!displayed(el)) continue;
    const r = el.getBoundingClientRect();
    if (r.right <= W + 1 && r.left >= -1) continue;
    if (clippedX(el)) continue;
    if (el.parentElement && offenders.has(el.parentElement)) { offenders.add(el); continue; }
    offenders.add(el);
    add('offscreen', desc(el) + ' 左 ' + Math.round(r.left) + ' 右 ' + Math.round(r.right));
  }

  // 3. 文字：不能一行只擠得下一個字；畫面上的字不能小於 11px（.keep-size 例外）
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  let minFont = Infinity;
  let textNodes = 0;
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    const text = n.nodeValue.trim();
    const el = n.parentElement;
    if (!text || !el || el.closest('script,style,svg,option')) continue;
    if (!displayed(el) || srOnly(el) || opacityOf(el) < 0.1) continue;
    const range = document.createRange();
    range.selectNodeContents(n);
    const rects = [...range.getClientRects()].filter((r) => r.width > 0 && r.height > 0);
    if (!rects.length) continue;
    textNodes++;
    const fs = parseFloat(getComputedStyle(el).fontSize);
    if (fs < minFont) minFont = fs;
    if (fs < 11 && !el.closest('.keep-size')) add('smallText', fs + 'px ' + desc(el));
    const lines = new Set(rects.map((r) => Math.round(r.top))).size;
    const widest = Math.max(...rects.map((r) => r.width));
    if (text.length >= 3 && lines > 2 && widest < 2 * fs) add('narrowText', lines + ' 行、寬 ' + Math.round(widest) + 'px ' + desc(el));
  }
  result.textNodes = textNodes;
  result.minFontPx = minFont === Infinity ? null : minFont;

  // 4. 看得到位置的按鈕、連結、輸入框不能是透明的（< 0.1）或點不到（pointer-events: none）；
  //    收在 data-open="false" 工具列裡、旁邊有「⋯」（更多操作）按鈕的例外
  const reachableMore = (box) => {
    for (let p = box, i = 0; p && i < 4; p = p.parentElement, i++) {
      const more = p.querySelector('[aria-label="更多操作"]');
      if (more && displayed(more) && opacityOf(more) >= 0.1) return true;
    }
    return false;
  };
  for (const el of document.body.querySelectorAll('button, a[href], input:not([type="hidden"]), select, textarea, [role="button"]')) {
    if (!displayed(el) || srOnly(el)) continue;
    if (el.matches('input[type="file"]')) continue;
    const o = opacityOf(el);
    const pe = getComputedStyle(el).pointerEvents;
    if (o >= 0.1 && pe !== 'none') continue;
    const box = el.closest('[data-open="false"]');
    if (box && reachableMore(box)) continue;
    add('unreachable', (pe === 'none' ? 'pointer-events:none ' : '') + '透明度 ' + o.toFixed(2) + ' ' + desc(el));
  }

  // 5. 捲軸：主畫面不能佔掉寬度（手機上捲軸應該是浮在內容上、不佔位置）
  if (scroll) {
    const cs = getComputedStyle(scroll);
    const gutter = scroll.offsetWidth - scroll.clientWidth - parseFloat(cs.borderLeftWidth) - parseFloat(cs.borderRightWidth);
    result.scrollbar = { gutterPx: gutter, scrollbarGutter: cs.scrollbarGutter, scrollbarWidth: cs.scrollbarWidth };
    if (gutter > 0) add('scrollbar', '主畫面左右被捲軸佔掉 ' + gutter + 'px（scrollbar-gutter: ' + cs.scrollbarGutter + '；scrollbar-width: ' + cs.scrollbarWidth + '）');
  }

  result.media = {
    canHover: matchMedia('(hover: hover) and (pointer: fine)').matches,
    phoneWidth: matchMedia('not all and (min-width: 768px)').matches,
  };
  result.ok = Object.keys(result.counts).length === 0;
  return result;
})()`;

// ---------------------------------------------------------------------------
// 操作
// ---------------------------------------------------------------------------

/** 換到某個畫面：清空 localStorage、放入這個畫面要的值、重新載入、點按鈕、等畫面穩定 */
export async function openScene(cdp: Cdp, scene: Scene): Promise<string[]> {
  const warnings: string[] = [];
  const storage = JSON.stringify(scene.storage);
  // 重新載入的途中程式還可能寫 localStorage（pagehide），所以在 pagehide 的最後再設一次
  await cdp.eval(`(() => {
    const apply = () => { localStorage.clear(); const s = ${storage}; for (const k in s) localStorage.setItem(k, s[k]); };
    apply();
    addEventListener('pagehide', apply);
  })()`);
  const loaded = cdp.once('Page.loadEventFired', 20_000);
  await cdp.send('Page.reload', { ignoreCache: true });
  await loaded;
  await cdp.eval(PAGE_HELPERS);
  if (!(await waitFor(cdp, 'window.__ls3.ready()', 20_000))) warnings.push('等了 20 秒畫面還沒載入完成');
  await cdp.eval('document.fonts.ready.then(() => true)');
  for (const action of scene.actions ?? []) {
    await sleep(300);
    const ok = await cdp.eval<boolean>(`window.__ls3.click(${JSON.stringify(action)})`);
    if (!ok) warnings.push(`找不到要點的按鈕：${JSON.stringify(action)}`);
  }
  if (scene.expectText) {
    const found = await waitFor(cdp, `document.body.innerText.includes(${JSON.stringify(scene.expectText)})`, 5_000);
    if (!found) warnings.push(`畫面上沒有出現「${scene.expectText}」`);
  }
  await waitFor(cdp, 'window.__ls3.ready()', 10_000);
  // 回到頂端（點按鈕時可能為了看到按鈕捲動過）
  await cdp.eval(`(() => { const s = document.querySelector('.app-scroll'); if (s) s.scrollTop = 0; })()`);
  return warnings;
}

async function waitFor(cdp: Cdp, expression: string, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await cdp.eval<boolean>(`!!(${expression})`)) return true;
    await sleep(100);
  }
  return false;
}

/** 等畫面靜下來：移開焦點、把還在跑的動畫跳到結尾、再等一秒（截圖和 --checks 之前都要先做） */
async function settle(cdp: Cdp) {
  await cdp.eval('(document.activeElement && document.activeElement !== document.body && document.activeElement.blur(), true)');
  await cdp.eval('window.__ls3.finishAnimations()');
  await sleep(1000);
}

/** 先截這麼多張，取出現最多次的那張 */
const FIRST_SHOTS = 5;
/** 最多截幾張 */
const MAX_SHOTS = 15;

/**
 * 截一張「穩定」的圖：等畫面靜下來，連截好幾張，取出現最多次的那一張。
 *
 * 為什麼要這麼麻煩（2026-11-25 在這台電腦、Electron 39 實測）：
 * - 電腦版截圖用螢幕本身的縮放比例（deviceScaleFactor: 0，這台是 150%，所以 1280 寬的截圖是 1920 像素）。
 *   強制改成 1 倍時，畫面明明不動，連續截圖還是會在兩三種版本之間跳（半透明模糊卡片、陰影的邊緣差幾百個像素），
 *   兩次執行選到的版本也不一樣；用原本的比例就每張都一樣。所以截圖的像素大小和螢幕縮放有關，
 *   改之前、改之後要在同一台電腦、同樣的縮放設定下截。
 * - 有輸入框拿到焦點時，閃爍的游標（就算設成透明）會讓畫面一直局部重畫，所以先把焦點移開
 *   （對話框自動放進輸入框的焦點框因此不會出現在截圖裡）。
 * - fromSurface: false 每張都一樣，但只畫得出實際視窗大小的範圍（整頁截圖下半截是空白），不能用。
 * - 保險起見仍然連截好幾張取多數，萬一還有沒停下來的東西也看得出來。
 * - 同一次載入裡每張都一樣，但「重新載入／重跑一次」後，有大片陰影或毛玻璃的畫面（對話框、設定頁等）
 *   顏色會差 1～2（滿分 255），是 GPU 畫圖本身的誤差，這裡消不掉；所以比對時用 ui-diff.cjs --tolerance 2。
 * 先截 FIRST_SHOTS 張，最多的那張超過一半就用它；不然繼續截到 MAX_SHOTS 張，最多的那張還是不到一半就標記成不穩定。
 */
async function stableShot(cdp: Cdp): Promise<{ png: Buffer; stable: boolean }> {
  await settle(cdp);
  const seen = new Map<string, number>();
  let total = 0;
  const best = () => [...seen.entries()].sort((x, y) => y[1] - x[1])[0];
  while (total < MAX_SHOTS) {
    await cdp.eval('new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))');
    const { data } = await cdp.send<{ data: string }>('Page.captureScreenshot', { format: 'png', fromSurface: true, captureBeyondViewport: false });
    seen.set(data, (seen.get(data) ?? 0) + 1);
    total++;
    if (total >= FIRST_SHOTS && best()[1] * 2 > total) break;
    await sleep(200);
  }
  const [data, count] = best();
  return { png: Buffer.from(data, 'base64'), stable: count * 2 > total };
}

/** 回傳「每次載入前先執行的程式」的編號，結束時拿掉 */
export async function setupPage(cdp: Cdp): Promise<string> {
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  const { identifier } = await cdp.send<{ identifier: string }>('Page.addScriptToEvaluateOnNewDocument', { source: initScript(fixtureNowMs()) });
  await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true });
  // 把滑鼠移到左上角（背景、沒有 hover 效果），再忽略真的滑鼠鍵盤
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 1, y: 1 });
  await cdp.send('Input.setIgnoreInputEvents', { ignore: true });
  return identifier;
}

export async function resetPage(cdp: Cdp) {
  await cdp.send('Input.setIgnoreInputEvents', { ignore: false }).catch(() => {});
  await cdp.send('Emulation.clearDeviceMetricsOverride').catch(() => {});
  await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: false }).catch(() => {});
  await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: false }).catch(() => {});
}

async function runDesktop(cdp: Cdp, o: Options): Promise<number> {
  let problems = 0;
  for (const width of o.widths) {
    for (const scene of o.scenes) {
      await cdp.send('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 0, mobile: false });
      const warnings = await openScene(cdp, scene);
      // 視窗高度設成內容高度（整頁截圖，不會出現捲軸）。內容高度可能跟著視窗高度變、或晚一點才長高，
      // 所以截完再確認一次：主畫面還能捲動就重新量、重新截
      let height = 900;
      const fits = () => cdp.eval<boolean>(`(() => { const s = document.querySelector('.app-scroll'); return !s || s.scrollHeight <= s.clientHeight; })()`);
      let shot: { png: Buffer; stable: boolean } | null = null;
      for (let attempt = 0; attempt < 4; attempt++) {
        for (let i = 0; i < 5; i++) {
          const h = Math.max(900, await cdp.eval<number>('window.__ls3.scrollHeight()'));
          if (h === height && (await fits())) break;
          height = h;
          await cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 0, mobile: false });
          await sleep(200);
        }
        shot = await stableShot(cdp);
        if (await fits()) break;
        shot = null;
      }
      if (!shot) {
        warnings.push('內容高度一直在變，整頁截圖還是有捲軸');
        shot = await stableShot(cdp);
      }
      const { png, stable } = shot;
      if (!stable) warnings.push(`畫面一直在變，截了 ${MAX_SHOTS} 張，沒有哪一張超過一半`);
      const file = path.join(o.out, `${scene.name}@${width}.png`);
      fs.writeFileSync(file, png);
      problems += warnings.length;
      console.log(`${warnings.length ? '!' : '✓'} ${scene.name} @${width}（${width}×${height}）${warnings.map((w) => `\n    ${w}`).join('')}`);
    }
  }
  return problems;
}

interface CheckResult {
  ok: boolean;
  counts: Record<string, number>;
  failures: Record<string, string[]>;
  scrollbar?: { gutterPx: number; scrollbarGutter: string; scrollbarWidth: string };
  media: { canHover: boolean; phoneWidth: boolean };
  minFontPx: number | null;
  textNodes: number;
  width: number;
}

async function runPhone(cdp: Cdp, o: Options, emulate: boolean): Promise<number> {
  if (emulate) {
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: o.phoneWidth, height: o.phoneHeight, deviceScaleFactor: o.dpr, mobile: true });
    await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
  }
  const report: Record<string, CheckResult & { warnings: string[] }> = {};
  let problems = 0;
  for (const scene of o.scenes) {
    const warnings = await openScene(cdp, scene);
    let check: CheckResult | null = null;
    if (o.checks) {
      // 先等淡入之類的效果跑完，不然透明度量到一半（例如 0.07）會被誤判成「點不到」
      await settle(cdp);
      check = await cdp.eval<CheckResult>(CHECKS);
      report[scene.name] = { ...check, warnings };
      if (!check.ok) problems++;
    }
    // 分段截圖：每次往下捲大約九成螢幕高
    await cdp.eval(`(window.__ls3el = window.__ls3.scroller(), window.__ls3el && (window.__ls3el.scrollTop = 0), true)`);
    const shots: string[] = [];
    for (let i = 0; i < 15; i++) {
      const { png } = await stableShot(cdp);
      const file = path.join(o.out, `${scene.name}-${String(i + 1).padStart(2, '0')}.png`);
      fs.writeFileSync(file, png);
      shots.push(path.basename(file));
      const moved = await cdp.eval<boolean>(`(() => {
        const el = window.__ls3el;
        if (!el) return false;
        const before = el.scrollTop;
        el.scrollTop = before + Math.round(el.clientHeight * 0.9);
        return el.scrollTop > before;
      })()`);
      if (!moved) break;
    }
    problems += warnings.length;
    const summary = check
      ? check.ok ? '檢查全部通過' : `沒通過：${Object.entries(check.counts).map(([k, v]) => `${k} ${v}`).join('、')}`
      : '';
    console.log(`${warnings.length || (check && !check.ok) ? '!' : '✓'} ${scene.name}（${shots.length} 張）${summary ? ' ' + summary : ''}${warnings.map((w) => `\n    ${w}`).join('')}`);
  }
  if (o.checks) {
    const file = path.join(o.out, 'checks.json');
    fs.writeFileSync(file, JSON.stringify(report, null, 2), 'utf-8');
    const first = Object.values(report)[0];
    if (first) {
      console.log(`\n滑鼠模式（can-hover）：${first.media.canHover ? '是（觸控模擬沒有生效！）' : '否（當作觸控）'}；手機寬度：${first.media.phoneWidth ? '是' : '否'}；寬 ${first.width}px`);
      if (first.scrollbar) console.log(`主畫面捲軸：佔 ${first.scrollbar.gutterPx}px（scrollbar-gutter: ${first.scrollbar.scrollbarGutter}；scrollbar-width: ${first.scrollbar.scrollbarWidth}）`);
    }
    console.log(`檢查結果寫在：${file}`);
  }
  return problems;
}

async function main() {
  let o: Options | null;
  try {
    o = parseArgs(process.argv.slice(2));
  } catch (e) {
    console.error(USAGE);
    console.error(`[ui-shots] ${(e as Error).message}`);
    process.exit(1);
  }
  if (!o) return;
  fs.mkdirSync(o.out, { recursive: true });
  const { cdp, browser } = await Cdp.connect(o.port);
  const isAndroid = browser.startsWith('Android');
  console.log(`[ui-shots] 連上 127.0.0.1:${o.port}（${browser}）；模式：${o.mode === 'desktop' ? `電腦版 ${o.widths.join('、')}` : `手機版${isAndroid ? '' : `（觸控模擬 ${o.phoneWidth}×${o.phoneHeight}）`}`}；截圖放在 ${o.out}`);
  let problems = 0;
  let scriptId: string | null = null;
  try {
    scriptId = await setupPage(cdp);
    problems = o.mode === 'desktop' ? await runDesktop(cdp, o) : await runPhone(cdp, o, !isAndroid);
  } finally {
    await resetPage(cdp);
    // 回到正常的樣子：拿掉時鐘、動畫的設定再重新載入（不重新載入的話，固定時鐘會留在畫面上）
    if (scriptId) await cdp.send('Page.removeScriptToEvaluateOnNewDocument', { identifier: scriptId }).catch(() => {});
    await cdp.send('Page.reload').catch(() => {});
    cdp.close();
  }
  console.log(problems ? `\n[ui-shots] 完成，有 ${problems} 個畫面需要看一下（見上面的「!」）` : '\n[ui-shots] 完成');
  if (problems && (o.mode === 'desktop' || o.strict)) process.exitCode = 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e: unknown) => {
    console.error(`[ui-shots] ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  });
}
