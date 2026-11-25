import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { createClient } from 'webdav';
import type { FileStat } from 'webdav';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { MOCK_PASSWORD, MOCK_USERNAME, parseArgs, startMockWebDav } from '../scripts/mock-webdav.ts';
import type { MockRequestEntry, MockWebDavServer } from '../scripts/mock-webdav.ts';

const auth = 'Basic ' + Buffer.from(`${MOCK_USERNAME}:${MOCK_PASSWORD}`).toString('base64');

let tmpRoot: string;
let server: MockWebDavServer;

const req = (method: string, p: string, init: RequestInit & { headers?: Record<string, string> } = {}) =>
  fetch(new URL(p, server.url), { ...init, method, headers: { Authorization: auth, ...init.headers } });

beforeAll(async () => {
  tmpRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'lifesync-mock-webdav-faults-'));
  server = await startMockWebDav({ root: path.join(tmpRoot, 'a'), port: 0 });
  expect((await req('MKCOL', '/sync/')).status).toBe(201);
});
afterEach(() => server.faults.clear());
afterAll(async () => {
  await server?.close();
  await fs.promises.rm(tmpRoot, { recursive: true, force: true });
});

describe('故障注入', () => {
  it('cut：PUT 收到一段內容後切斷連線，原本的檔案不變、暫存檔清掉', async () => {
    expect((await req('PUT', '/sync/cut.lsync', { body: 'old' })).status).toBe(201);
    const fault = server.faults.add({ method: 'PUT', path: '/sync/cut.lsync', times: 1, action: { type: 'cut', afterBytes: 1024 } });

    await expect(req('PUT', '/sync/cut.lsync', { body: 'x'.repeat(256 * 1024) })).rejects.toThrow();
    expect(fault.fired).toBe(1);
    expect(fs.readFileSync(path.join(server.davDir, 'sync', 'cut.lsync'), 'utf8')).toBe('old');
    expect(fs.readdirSync(path.join(tmpRoot, 'a', 'staging'))).toEqual([]);

    // times: 1 用完就自動移除，下一次照常
    expect(server.faults.list()).toEqual([]);
    expect((await req('PUT', '/sync/cut.lsync', { body: 'new' })).status).toBe(204);
    expect(await (await req('GET', '/sync/cut.lsync')).text()).toBe('new');
  });

  it('cut：afterBytes 0 時一收到請求就切斷；新檔案不會出現', async () => {
    server.faults.add({ method: 'PUT', action: { type: 'cut', afterBytes: 0 } });
    await expect(req('PUT', '/sync/never.lsync', { body: 'abc' })).rejects.toThrow();
    expect(fs.existsSync(path.join(server.davDir, 'sync', 'never.lsync'))).toBe(false);
  });

  it('cut：PUT 遇到原本就會失敗的情況（上層資料夾不存在）照常回 409，不算生效', async () => {
    const fault = server.faults.add({ method: 'PUT', action: { type: 'cut', afterBytes: 0 } });
    expect((await req('PUT', '/missing/x', { body: 'abc' })).status).toBe(409);
    expect(fault.fired).toBe(0);
  });

  it('cut：GET 送出前面一段就切斷，用戶端讀不完', async () => {
    expect((await req('PUT', '/sync/big.bin', { body: 'y'.repeat(64 * 1024) })).status).toBe(201);
    const fault = server.faults.add({ method: 'GET', path: '/sync/big.bin', action: { type: 'cut', afterBytes: 100 } });
    const res = await req('GET', '/sync/big.bin');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-length')).toBe(String(64 * 1024));
    await expect(res.arrayBuffer()).rejects.toThrow();
    expect(fault.fired).toBe(1);
  });

  it('status：指定方法回 500，一次或一直', async () => {
    expect((await req('PUT', '/sync/m.tmp', { body: 'v' })).status).toBe(201);
    server.faults.add({ method: 'move', times: 1, action: { type: 'status', status: 500 } });
    const move = () => req('MOVE', '/sync/m.tmp', { headers: { Destination: '/sync/m.lsync' } });
    expect((await move()).status).toBe(500);
    // 失敗的那次什麼都沒做
    expect(fs.existsSync(path.join(server.davDir, 'sync', 'm.tmp'))).toBe(true);
    expect((await move()).status).toBe(201);

    const always = server.faults.add({ method: 'COPY', action: { type: 'status', status: 500 } });
    const copy = () => req('COPY', '/sync/m.lsync', { headers: { Destination: '/sync/c.lsync' } });
    expect((await copy()).status).toBe(500);
    expect((await copy()).status).toBe(500);
    expect(always.fired).toBe(2);
    // 其他方法不受影響
    expect((await req('GET', '/sync/m.lsync')).status).toBe(200);
    always.remove();
    expect((await copy()).status).toBe(201);
  });

  it('status：也可以用來模擬回 405 的不支援 COPY 雲端', async () => {
    server.faults.add({ method: 'COPY', action: { type: 'status', status: 405 } });
    expect((await req('COPY', '/sync/m.lsync', { headers: { Destination: '/sync/d.lsync' } })).status).toBe(405);
  });

  it('hide：PROPFIND 列資料夾時不列出，但直接讀得到', async () => {
    expect((await req('PUT', '/sync/hidden file.lsync', { body: 'h' })).status).toBe(201);
    expect((await req('PUT', '/sync/shown.lsync', { body: 's' })).status).toBe(201);
    const fault = server.faults.add({ path: '/sync/hidden%20file.lsync/', action: { type: 'hide' } });

    const xml = await (await req('PROPFIND', '/sync/', { headers: { Depth: '1' } })).text();
    expect(xml).toContain('/sync/shown.lsync');
    expect(xml).not.toContain('hidden');
    expect(fault.fired).toBe(1);
    expect((await req('GET', '/sync/hidden%20file.lsync')).status).toBe(200);

    // 電腦版用的 webdav 套件也看不到
    const client = createClient(server.url, { username: MOCK_USERNAME, password: MOCK_PASSWORD });
    const names = ((await client.getDirectoryContents('/sync')) as FileStat[]).map((i) => i.basename);
    expect(names).toContain('shown.lsync');
    expect(names).not.toContain('hidden file.lsync');

    fault.remove();
    expect(await (await req('PROPFIND', '/sync/', { headers: { Depth: '1' } })).text()).toContain('hidden%20file.lsync');
  });

  it('hide：可以用 RegExp 一次藏好幾個', async () => {
    expect((await req('PUT', '/sync/a.tmp', { body: '1' })).status).toBe(201);
    server.faults.add({ path: /\.tmp$/, action: { type: 'hide' } });
    const xml = await (await req('PROPFIND', '/sync/', { headers: { Depth: '1' } })).text();
    expect(xml).not.toContain('.tmp');
    expect(xml).toContain('/sync/shown.lsync');
  });

  it('delay：延遲後照常處理', async () => {
    server.faults.add({ method: 'GET', path: '/sync/shown.lsync', action: { type: 'delay', ms: 300 } });
    const started = Date.now();
    const res = await req('GET', '/sync/shown.lsync');
    expect(await res.text()).toBe('s');
    expect(Date.now() - started).toBeGreaterThanOrEqual(250);
    // 其他路徑不延遲
    const other = Date.now();
    await (await req('GET', '/sync/m.lsync')).text();
    expect(Date.now() - other).toBeLessThan(250);
  });

  it('delay 可以和 status 同時生效', async () => {
    server.faults.add({ action: { type: 'delay', ms: 200 } });
    server.faults.add({ method: 'DELETE', action: { type: 'status', status: 503 } });
    const started = Date.now();
    expect((await req('DELETE', '/sync/shown.lsync')).status).toBe(503);
    expect(Date.now() - started).toBeGreaterThanOrEqual(150);
    expect(fs.existsSync(path.join(server.davDir, 'sync', 'shown.lsync'))).toBe(true);
  });

  describe('redirect', () => {
    let external: http.Server;
    let externalUrl: string;
    let externalHits = 0;
    beforeAll(async () => {
      // 代表「外部主機」：只數有沒有人連過來
      external = http.createServer((_req, res) => {
        externalHits++;
        res.end('external');
      });
      await new Promise<void>((resolve) => external.listen(0, '127.0.0.1', resolve));
      const address = external.address();
      externalUrl = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}/stolen`;
    });
    afterAll(async () => {
      external.closeAllConnections();
      await new Promise<void>((resolve) => external.close(() => resolve()));
    });

    it('回 302 和 Location；不跟著轉的用戶端不會連到外部主機', async () => {
      server.faults.add({ path: '/sync/shown.lsync', action: { type: 'redirect', location: externalUrl } });
      const res = await req('GET', '/sync/shown.lsync', { redirect: 'manual' });
      expect(res.status).toBe(302);
      expect(res.headers.get('location')).toBe(externalUrl);
      expect(externalHits).toBe(0);

      // 對照組：會跟著轉的用戶端真的會連過去，證明這個故障有效
      const followed = await req('GET', '/sync/shown.lsync', { redirect: 'follow' });
      expect(await followed.text()).toBe('external');
      expect(externalHits).toBe(1);
    });

    it('可以指定其他 3xx 狀態碼，只影響指定的方法', async () => {
      server.faults.add({ method: 'PUT', path: '/sync/r.lsync', action: { type: 'redirect', location: externalUrl, status: 307 } });
      const res = await req('PUT', '/sync/r.lsync', { body: 'z', redirect: 'manual' });
      expect(res.status).toBe(307);
      expect(fs.existsSync(path.join(server.davDir, 'sync', 'r.lsync'))).toBe(false);
      expect((await req('GET', '/sync/r.lsync', { redirect: 'manual' })).status).toBe(404);
    });
  });

  it('一開始就生效的故障（faults 選項），帳號密碼錯誤時照常回 401', async () => {
    const other = await startMockWebDav({
      root: path.join(tmpRoot, 'b'),
      port: 0,
      faults: [{ action: { type: 'status', status: 500 } }],
    });
    try {
      expect((await fetch(new URL('/', other.url), { method: 'PROPFIND' })).status).toBe(401);
      expect((await fetch(new URL('/', other.url), { method: 'PROPFIND', headers: { Authorization: auth } })).status).toBe(500);
      expect(other.faults.list()).toHaveLength(1);
    } finally {
      await other.close();
    }
  });

  it('格式不對的故障在加入時就報錯', () => {
    expect(() => server.faults.add({ action: { type: 'hide' } })).toThrow(/path/);
    expect(() => server.faults.add({ path: '/../x', action: { type: 'hide' } })).toThrow();
    expect(() => server.faults.add({ action: { type: 'cut', afterBytes: -1 } })).toThrow();
    expect(() => server.faults.add({ action: { type: 'status', status: 42 } })).toThrow();
    expect(() => server.faults.add({ action: { type: 'redirect', location: '/relative' } })).toThrow();
    expect(() => server.faults.add({ times: 0, action: { type: 'delay', ms: 1 } })).toThrow();
    expect(server.faults.list()).toEqual([]);
  });
});

describe('故障注入的命令列參數', () => {
  it('每種參數轉成對應的故障，可以重複', () => {
    const { faults } = parseArgs([
      '--cut-put', '4096',
      '--fail', 'move:once',
      '--fail', 'COPY',
      '--hide', '/sync/a.lsync',
      '--latency', '250',
      '--redirect', '/sync/b.lsync=http://evil.example/x?y=1',
    ]);
    expect(faults).toEqual([
      { method: 'PUT', action: { type: 'cut', afterBytes: 4096 } },
      { method: 'MOVE', times: 1, action: { type: 'status', status: 500 } },
      { method: 'COPY', action: { type: 'status', status: 500 } },
      { path: '/sync/a.lsync', action: { type: 'hide' } },
      { action: { type: 'delay', ms: 250 } },
      { path: '/sync/b.lsync', action: { type: 'redirect', location: 'http://evil.example/x?y=1' } },
    ]);
  });

  it('寫錯時報錯', () => {
    for (const argv of [
      ['--cut-put'],
      ['--cut-put', '-5'],
      ['--cut-put', '1.5'],
      ['--fail', 'MOVE:twice'],
      ['--fail', '--hide'],
      ['--latency', 'soon'],
      ['--redirect', '/x'],
      ['--redirect', '/x=not a url'],
      ['--hide', '/../x'],
    ]) {
      expect(() => parseArgs(argv), argv.join(' ')).toThrow();
    }
  });

  it('--ignore-overwrite：預設關，加了才開', () => {
    expect(parseArgs([]).ignoreOverwrite).toBe(false);
    expect(parseArgs(['--ignore-overwrite']).ignoreOverwrite).toBe(true);
  });
});

describe('ignoreOverwrite 和 onRequest（第 5 階段圖庫測試用）', () => {
  it('ignoreOverwrite：MOVE 帶 Overwrite: F 照樣蓋掉；onRequest 記下方法、路徑、目的地、Overwrite、處理前存不存在', async () => {
    const entries: MockRequestEntry[] = [];
    const other = await startMockWebDav({ root: path.join(tmpRoot, 'ignore-overwrite'), port: 0, ignoreOverwrite: true, onRequest: (e) => entries.push(e) });
    try {
      const auth = { Authorization: 'Basic ' + Buffer.from(`${MOCK_USERNAME}:${MOCK_PASSWORD}`).toString('base64') };
      await fetch(`${other.url}a.txt`, { method: 'PUT', headers: auth, body: 'A' });
      await fetch(`${other.url}b.txt`, { method: 'PUT', headers: auth, body: 'B' });
      await fetch(`${other.url}b.txt`, { method: 'PUT', headers: auth, body: 'B2' });
      const moved = await fetch(`${other.url}a.txt`, { method: 'MOVE', headers: { ...auth, Destination: `${other.url}b%20x/../b.txt`, Overwrite: 'F' } });
      expect(moved.status).toBe(204);
      expect(fs.readFileSync(path.join(other.davDir, 'b.txt'), 'utf8')).toBe('A');
      await vi.waitFor(() => expect(entries).toHaveLength(4));
      expect(entries.map((e) => [e.method, e.path, e.targetExisted, e.status])).toEqual([
        ['PUT', '/a.txt', false, 201],
        ['PUT', '/b.txt', false, 201],
        ['PUT', '/b.txt', true, 204],
        ['MOVE', '/a.txt', true, 204],
      ]);
      expect(entries[3]).toMatchObject({ destination: '/b.txt', overwrite: 'F', destinationExisted: true });
    } finally {
      await other.close();
    }
  });
});
