// 最小的 CDP 用戶端（Chrome DevTools Protocol，Chrome 的遠端除錯協定）：給 scripts/phone-e2e.ts 操作
// 電腦沙盒（Electron 的 --remote-debugging-port）和模擬器裡的 App 畫面（adb forward 到 WebView 的除錯通道）。
// 只用 Node 22 內建的 fetch 和 WebSocket，不另外裝套件。
//
// 安全：只連這台電腦（127.0.0.1）。目標清單（/json/list）回的 webSocketDebuggerUrl 一律改成 127.0.0.1:<連接埠>，
// 不會照著清單連到別台主機。

/** /json/list 的一項 */
export interface CdpTarget {
  id: string;
  type: string;
  title: string;
  url: string;
  webSocketDebuggerUrl?: string;
}

export class CdpError extends Error {
  readonly code: string;
  constructor(message: string, code: string) {
    super(message);
    this.name = 'CdpError';
    this.code = code;
  }
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function assertPort(port: number) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new CdpError(`bad CDP port: ${port}`, 'BAD_PORT');
}

/** 列出除錯目標（只問 127.0.0.1） */
export async function listTargets(port: number, fetchImpl: typeof fetch = fetch): Promise<CdpTarget[]> {
  assertPort(port);
  const res = await fetchImpl(`http://127.0.0.1:${port}/json/list`);
  if (!res.ok) throw new CdpError(`GET /json/list -> ${res.status}`, 'LIST_FAILED');
  const body: unknown = await res.json();
  if (!Array.isArray(body)) throw new CdpError('/json/list is not an array', 'LIST_FAILED');
  return body.filter((t): t is CdpTarget => t !== null && typeof t === 'object' && typeof (t as CdpTarget).id === 'string' && typeof (t as CdpTarget).type === 'string');
}

/**
 * 目標的 WebSocket 網址，主機一律換成 127.0.0.1:<port>（路徑照清單給的；沒給時用 /devtools/page/<id>）。
 * 清單上的路徑不是 /devtools/ 開頭時拒絕
 */
export function localWsUrl(target: Pick<CdpTarget, 'id' | 'webSocketDebuggerUrl'>, port: number): string {
  assertPort(port);
  let pathname = `/devtools/page/${encodeURIComponent(target.id)}`;
  if (target.webSocketDebuggerUrl) {
    let parsed: URL;
    try {
      parsed = new URL(target.webSocketDebuggerUrl);
    } catch {
      throw new CdpError('bad webSocketDebuggerUrl', 'BAD_TARGET');
    }
    if (!parsed.pathname.startsWith('/devtools/')) throw new CdpError('unexpected webSocketDebuggerUrl path', 'BAD_TARGET');
    pathname = parsed.pathname;
  }
  return `ws://127.0.0.1:${port}${pathname}`;
}

/** Runtime.evaluate 的回應 → 值；頁面裡丟錯時丟 CdpError（訊息只取例外的說明，不含整個物件） */
export function evaluationValue(response: unknown): unknown {
  const r = (response ?? {}) as {
    result?: { type?: string; value?: unknown; description?: string; subtype?: string };
    exceptionDetails?: { text?: string; exception?: { description?: string } };
  };
  if (r.exceptionDetails) {
    const why = r.exceptionDetails.exception?.description ?? r.exceptionDetails.text ?? 'exception';
    throw new CdpError(`page threw: ${why.split('\n')[0]}`, 'PAGE_EXCEPTION');
  }
  if (!r.result) throw new CdpError('no result from Runtime.evaluate', 'NO_RESULT');
  if (r.result.type === 'undefined') return undefined;
  return r.result.value;
}

export interface EvaluateOptions {
  /** 等頁面裡的 Promise 完成（預設 true） */
  awaitPromise?: boolean;
  /** 最多等幾毫秒（預設 60 秒） */
  timeoutMs?: number;
}

export interface CdpSession {
  /** 送一個 CDP 指令，等回應 */
  send<T = unknown>(method: string, params?: Record<string, unknown>, timeoutMs?: number): Promise<T>;
  /** 在頁面裡執行一段 JavaScript，回傳結果的值（要能轉成 JSON） */
  evaluate<T = unknown>(expression: string, options?: EvaluateOptions): Promise<T>;
  /** 收 CDP 事件；回傳取消的函式 */
  on(method: string, handler: (params: unknown) => void): () => void;
  /** 連線斷了（頁面關了、App 被關掉） */
  readonly closed: boolean;
  close(): Promise<void>;
}

/** 連上一個除錯目標（只接受 ws://127.0.0.1） */
export async function connectCdp(wsUrl: string, { timeoutMs = 10_000 }: { timeoutMs?: number } = {}): Promise<CdpSession> {
  const parsed = new URL(wsUrl);
  if (parsed.protocol !== 'ws:' || parsed.hostname !== '127.0.0.1') throw new CdpError(`only ws://127.0.0.1 is allowed: ${wsUrl}`, 'NOT_LOCAL');
  const ws = new WebSocket(wsUrl);
  let nextId = 1;
  let closed = false;
  const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  const handlers = new Map<string, Set<(params: unknown) => void>>();

  const failAll = (why: string) => {
    closed = true;
    for (const [, p] of pending) {
      clearTimeout(p.timer);
      p.reject(new CdpError(why, 'CLOSED'));
    }
    pending.clear();
  };

  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new CdpError(`CDP connect timed out: ${wsUrl}`, 'TIMEOUT'));
      try {
        ws.close();
      } catch {
        // 已經關了
      }
    }, timeoutMs);
    ws.addEventListener('open', () => {
      clearTimeout(timer);
      resolve();
    });
    ws.addEventListener('error', () => {
      clearTimeout(timer);
      reject(new CdpError(`CDP connect failed: ${wsUrl}`, 'CONNECT_FAILED'));
    });
  });

  ws.addEventListener('message', (event: MessageEvent) => {
    let msg: { id?: number; method?: string; params?: unknown; result?: unknown; error?: { message?: string; code?: number } };
    try {
      msg = JSON.parse(typeof event.data === 'string' ? event.data : String(event.data));
    } catch {
      return;
    }
    if (typeof msg.id === 'number') {
      const p = pending.get(msg.id);
      if (!p) return;
      pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.error) p.reject(new CdpError(`CDP error: ${msg.error.message ?? 'unknown'}`, 'PROTOCOL'));
      else p.resolve(msg.result);
    } else if (typeof msg.method === 'string') {
      for (const h of handlers.get(msg.method) ?? []) h(msg.params);
    }
  });
  ws.addEventListener('close', () => failAll('CDP connection closed'));
  ws.addEventListener('error', () => failAll('CDP connection error'));

  const send = <T>(method: string, params: Record<string, unknown> = {}, sendTimeoutMs = 60_000): Promise<T> => {
    if (closed) return Promise.reject(new CdpError('CDP connection closed', 'CLOSED'));
    const id = nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new CdpError(`CDP ${method} timed out after ${sendTimeoutMs} ms`, 'TIMEOUT'));
      }, sendTimeoutMs);
      pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
      ws.send(JSON.stringify({ id, method, params }));
    });
  };

  return {
    send,
    async evaluate<T>(expression: string, { awaitPromise = true, timeoutMs: evalTimeout = 60_000 }: EvaluateOptions = {}) {
      const res = await send('Runtime.evaluate', { expression, awaitPromise, returnByValue: true }, evalTimeout);
      return evaluationValue(res) as T;
    },
    on(method, handler) {
      let set = handlers.get(method);
      if (!set) handlers.set(method, (set = new Set()));
      set.add(handler);
      return () => set.delete(handler);
    },
    get closed() {
      return closed;
    },
    async close() {
      if (closed) return;
      await new Promise<void>((resolve) => {
        ws.addEventListener('close', () => resolve());
        try {
          ws.close();
        } catch {
          resolve();
        }
        setTimeout(resolve, 2_000);
      });
      failAll('CDP connection closed');
    },
  };
}

export interface AttachOptions {
  /** 最多等幾毫秒出現符合的頁面（預設 60 秒） */
  timeoutMs?: number;
  /** 挑哪一個目標（預設第一個 type === 'page'） */
  match?: (target: CdpTarget) => boolean;
  fetchImpl?: typeof fetch;
}

/** 等到 127.0.0.1:<port> 出現符合的頁面，連上它 */
export async function attachToPage(port: number, { timeoutMs = 60_000, match = (t) => t.type === 'page', fetchImpl = fetch }: AttachOptions = {}): Promise<{ session: CdpSession; target: CdpTarget }> {
  const deadline = Date.now() + timeoutMs;
  let lastError = 'no page target yet';
  for (;;) {
    try {
      const target = (await listTargets(port, fetchImpl)).find(match);
      if (target) return { session: await connectCdp(localWsUrl(target, port)), target };
    } catch (e) {
      lastError = e instanceof Error ? e.message : String(e);
    }
    if (Date.now() > deadline) throw new CdpError(`no CDP page on 127.0.0.1:${port} after ${timeoutMs} ms (${lastError})`, 'TIMEOUT');
    await sleep(500);
  }
}
