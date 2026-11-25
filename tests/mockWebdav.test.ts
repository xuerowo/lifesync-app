import fs from 'fs';
import os from 'os';
import path from 'path';
import { createClient } from 'webdav';
import type { FileStat } from 'webdav';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  assertInsideTempDir,
  MOCK_PASSWORD,
  MOCK_USERNAME,
  parseArgs,
  segmentsToHref,
  startMockWebDav,
  urlPathToSegments,
} from '../scripts/mock-webdav.ts';
import type { MockWebDavServer } from '../scripts/mock-webdav.ts';

const auth = 'Basic ' + Buffer.from(`${MOCK_USERNAME}:${MOCK_PASSWORD}`).toString('base64');

describe('路徑處理', () => {
  it('解碼每一段，結尾斜線不影響', () => {
    expect(urlPathToSegments('/')).toEqual([]);
    expect(urlPathToSegments('/a/%E5%9C%96%E5%BA%AB/')).toEqual(['a', '圖庫']);
    expect(urlPathToSegments('/a b/c.lsync')).toEqual(['a b', 'c.lsync']);
  });
  it('拒絕跳出根目錄、Windows 不能用的字元、編碼錯誤', () => {
    for (const p of ['/../x', '/a/%2E%2E/x', '/a/%2F/x', '/a%5Cb', '/C%3A', '/a%00', '/%E0%A4%A', '/x.', '/x ']) {
      expect(urlPathToSegments(p), p).toBeNull();
    }
  });
  it('編碼回網址，資料夾結尾加斜線', () => {
    expect(segmentsToHref(['a', '圖庫'], true)).toBe('/a/%E5%9C%96%E5%BA%AB/');
    expect(segmentsToHref([], true)).toBe('/');
    expect(segmentsToHref(['a b.txt'], false)).toBe('/a%20b.txt');
  });
  it('測試資料夾必須在系統暫存資料夾裡面', () => {
    const tmp = path.resolve('/tmp-base');
    expect(assertInsideTempDir(path.join(tmp, 'x'), tmp)).toBe(path.join(tmp, 'x'));
    expect(assertInsideTempDir(path.join(tmp, '..x'), tmp)).toBe(path.join(tmp, '..x'));
    expect(() => assertInsideTempDir(tmp, tmp)).toThrow();
    expect(() => assertInsideTempDir(path.join(tmp, '..', 'data'), tmp)).toThrow();
    expect(() => assertInsideTempDir(path.resolve('/elsewhere'), tmp)).toThrow();
  });
  it('命令列參數', () => {
    expect(parseArgs([])).toEqual({ port: 8765, root: null, allowCopyMove: true, ignoreOverwrite: false, faults: [] });
    expect(parseArgs(['--port', '0', '--no-copy-move'])).toEqual({ port: 0, root: null, allowCopyMove: false, ignoreOverwrite: false, faults: [] });
    expect(() => parseArgs(['--host', '0.0.0.0'])).toThrow();
  });
});

describe('本機測試 WebDAV 伺服器', () => {
  let tmpRoot: string;
  let server: MockWebDavServer;
  let noCopyServer: MockWebDavServer;

  const req = (method: string, p: string, init: { headers?: Record<string, string>; body?: string } = {}, base = () => server.url) =>
    fetch(new URL(p, base()), { method, headers: { Authorization: auth, ...init.headers }, body: init.body });

  beforeAll(async () => {
    tmpRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'lifesync-mock-webdav-test-'));
    server = await startMockWebDav({ root: path.join(tmpRoot, 'a'), port: 0 });
    noCopyServer = await startMockWebDav({ root: path.join(tmpRoot, 'b'), port: 0, allowCopyMove: false });
  });
  afterAll(async () => {
    await server?.close();
    await noCopyServer?.close();
    await fs.promises.rm(tmpRoot, { recursive: true, force: true });
  });

  it('只聽 127.0.0.1', () => {
    expect(server.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/$/);
  });

  it('沒帶或帶錯密碼回 401，並附 Date 標頭', async () => {
    const none = await fetch(new URL('/', server.url), { method: 'PROPFIND' });
    expect(none.status).toBe(401);
    expect(none.headers.get('www-authenticate')).toMatch(/^Basic/);
    const wrong = await fetch(new URL('/', server.url), {
      method: 'PROPFIND',
      headers: { Authorization: 'Basic ' + Buffer.from(`${MOCK_USERNAME}:wrong`).toString('base64') },
    });
    expect(wrong.status).toBe(401);
    expect(Date.parse(wrong.headers.get('date') ?? '')).not.toBeNaN();
  });

  it('MKCOL、PUT、GET、PROPFIND、COPY、MOVE、DELETE 的狀態碼', async () => {
    expect((await req('MKCOL', '/sync/')).status).toBe(201);
    expect((await req('MKCOL', '/sync/')).status).toBe(405);
    expect((await req('MKCOL', '/missing/child/')).status).toBe(409);
    expect((await req('PUT', '/missing/x.txt', { body: 'x' })).status).toBe(409);

    expect((await req('PUT', '/sync/dev.lsync.tmp', { body: 'v1' })).status).toBe(201);
    expect((await req('MOVE', '/sync/dev.lsync.tmp', { headers: { Destination: '/sync/dev.lsync', Overwrite: 'F' } })).status).toBe(201);
    expect((await req('GET', '/sync/dev.lsync.tmp')).status).toBe(404);
    const got = await req('GET', '/sync/dev.lsync');
    expect(got.status).toBe(200);
    expect(await got.text()).toBe('v1');
    expect(got.headers.get('etag')).toBeTruthy();

    // 取代：先上傳 tmp，再 MOVE 蓋掉正式檔
    expect((await req('PUT', '/sync/dev.lsync.tmp', { body: 'v2' })).status).toBe(201);
    expect((await req('MOVE', '/sync/dev.lsync.tmp', { headers: { Destination: `${server.url}sync/dev.lsync`, Overwrite: 'F' } })).status).toBe(412);
    expect((await req('MOVE', '/sync/dev.lsync.tmp', { headers: { Destination: `${server.url}sync/dev.lsync`, Overwrite: 'T' } })).status).toBe(204);
    expect(await (await req('GET', '/sync/dev.lsync')).text()).toBe('v2');

    // 伺服器端複製到 versions/
    expect((await req('COPY', '/sync/dev.lsync', { headers: { Destination: '/sync/versions/a.lsync' } })).status).toBe(409);
    expect((await req('MKCOL', '/sync/versions')).status).toBe(201);
    expect((await req('COPY', '/sync/dev.lsync', { headers: { Destination: '/sync/versions/a.lsync', Overwrite: 'F' } })).status).toBe(201);
    expect((await req('COPY', '/sync/dev.lsync', { headers: { Destination: '/sync/versions/a.lsync', Overwrite: 'F' } })).status).toBe(412);
    expect((await req('COPY', '/sync/dev.lsync', { headers: { Destination: 'http://other.example:1/sync/b.lsync' } })).status).toBe(502);
    expect((await req('COPY', '/sync/', { headers: { Destination: '/sync/versions/inner/' } })).status).toBe(409);
    expect((await req('COPY', '/nope', { headers: { Destination: '/nope2' } })).status).toBe(404);

    const list = await req('PROPFIND', '/sync/', { headers: { Depth: '1' } });
    expect(list.status).toBe(207);
    const xml = await list.text();
    expect(xml).toContain('<d:href>/sync/</d:href>');
    expect(xml).toContain('<d:href>/sync/dev.lsync</d:href>');
    expect(xml).toContain('<d:href>/sync/versions/</d:href>');
    expect(xml).toContain('<d:getcontentlength>2</d:getcontentlength>');
    expect(xml).not.toContain('versions/a.lsync');

    const self = await (await req('PROPFIND', '/sync/', { headers: { Depth: '0' } })).text();
    expect(self).not.toContain('dev.lsync');
    expect((await req('PROPFIND', '/sync/', { headers: { Depth: 'infinity' } })).status).toBe(403);
    expect((await req('PROPFIND', '/none/', { headers: { Depth: '1' } })).status).toBe(404);

    expect((await req('DELETE', '/sync/versions/')).status).toBe(204);
    expect((await req('DELETE', '/sync/versions/')).status).toBe(404);
    expect((await req('LOCK', '/sync/dev.lsync')).status).toBe(501);
  });

  it('PUT 取代既有檔案回 204；中文檔名可以存取', async () => {
    expect((await req('PUT', '/%E5%9C%96.txt', { body: 'a' })).status).toBe(201);
    expect((await req('PUT', '/%E5%9C%96.txt', { body: 'b' })).status).toBe(204);
    expect(fs.readFileSync(path.join(server.davDir, '圖.txt'), 'utf8')).toBe('b');
  });

  it('--no-copy-move：COPY、MOVE 回 501，其他照常', async () => {
    const base = () => noCopyServer.url;
    expect((await req('PUT', '/x', { body: '1' }, base)).status).toBe(201);
    expect((await req('COPY', '/x', { headers: { Destination: '/y' } }, base)).status).toBe(501);
    expect((await req('MOVE', '/x', { headers: { Destination: '/y' } }, base)).status).toBe(501);
    expect((await req('GET', '/x', {}, base)).status).toBe(200);
  });

  it('電腦版用的 webdav 套件也能正常操作（回應格式相容）', async () => {
    const client = createClient(server.url, { username: MOCK_USERNAME, password: MOCK_PASSWORD });
    await client.createDirectory('/compat');
    await client.putFileContents('/compat/a.bin', Buffer.from([1, 2, 3]));
    await client.copyFile('/compat/a.bin', '/compat/b.bin');
    await client.moveFile('/compat/b.bin', '/compat/c.bin');
    const list = (await client.getDirectoryContents('/compat')) as FileStat[];
    expect(list.map((i) => [i.basename, i.type, i.size]).sort()).toEqual([
      ['a.bin', 'file', 3],
      ['c.bin', 'file', 3],
    ]);
    expect(Buffer.from((await client.getFileContents('/compat/c.bin')) as Buffer)).toEqual(Buffer.from([1, 2, 3]));
    await client.deleteFile('/compat');
    expect(await client.exists('/compat')).toBe(false);
  });
});
