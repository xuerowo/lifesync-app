// 電腦版沙盒的連線對象防護（electron/guardedWebdav.ts）：真的連本機測試伺服器（scripts/mock-webdav.ts），
// 用它的 redirect 故障叫用戶端轉去「外部主機」，確認外部主機連一次連線都沒收到。
// 「外部主機」是聽 127.0.0.2 的小伺服器：沙盒規則只准 127.0.0.1 和 localhost，所以它算外部；
// 但它還是在這台電腦上，就算防護失效也不會連到網路上的任何地方。
//
// 另外確認 createClient 只出現在 guardedWebdav.ts（同 tests/androidHttpGuard.test.ts 的做法）。
import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createGuardedClient } from '../electron/guardedWebdav.ts';
import { MOCK_PASSWORD, MOCK_USERNAME, startMockWebDav } from '../scripts/mock-webdav.ts';
import type { MockWebDavServer } from '../scripts/mock-webdav.ts';

const projectRoot = path.resolve(import.meta.dirname, '..');
const creds = { username: MOCK_USERNAME, password: MOCK_PASSWORD };

/** 只數有沒有人連過來；收到 HTTP 請求就回一個固定內容（給「對照組」用） */
interface External {
  url: (scheme?: 'http' | 'https') => string;
  connections: () => number;
  close: () => Promise<void>;
}
async function startExternal(): Promise<External> {
  let connections = 0;
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    connections++;
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    socket.once('data', () => socket.end('HTTP/1.1 200 OK\r\nContent-Length: 8\r\nConnection: close\r\n\r\nexternal'));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.2', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  return {
    url: (scheme = 'http') => `${scheme}://127.0.0.2:${port}/stolen`,
    connections: () => connections,
    close: () =>
      new Promise<void>((resolve) => {
        for (const s of sockets) s.destroy();
        server.close(() => resolve());
      }),
  };
}

let tmpRoot: string;
let server: MockWebDavServer;
let external: External;
const requests: string[] = [];

beforeAll(async () => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lifesync-guarded-webdav-'));
  server = await startMockWebDav({ root: tmpRoot, port: 0, log: (line) => requests.push(line) });
  external = await startExternal();
  fs.mkdirSync(path.join(server.davDir, 'sync'), { recursive: true });
  fs.writeFileSync(path.join(server.davDir, 'sync', 'real.lsync'), 'real content');
});
afterAll(async () => {
  await server?.close();
  await external?.close();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});
afterEach(() => {
  server.faults.clear();
  requests.length = 0;
});

describe('沙盒（loopback-only）', () => {
  it('本機測試伺服器照常可以用', async () => {
    const client = createGuardedClient(server.url, creds, 'loopback-only');
    expect(Buffer.from((await client.getFileContents('/sync/real.lsync')) as Buffer).toString()).toBe('real content');
    await client.putFileContents('/sync/new.lsync', Buffer.from('x'));
    expect(fs.readFileSync(path.join(server.davDir, 'sync', 'new.lsync'), 'utf8')).toBe('x');
  });

  it('轉到本機的另一個路徑（還是 127.0.0.1）：照常跟過去', async () => {
    server.faults.add({ path: '/sync/moved.lsync', action: { type: 'redirect', location: `${server.url}sync/real.lsync` } });
    const client = createGuardedClient(server.url, creds, 'loopback-only');
    expect(Buffer.from((await client.getFileContents('/sync/moved.lsync')) as Buffer).toString()).toBe('real content');
  });

  for (const status of [301, 302, 303, 307, 308] as const) {
    it(`GET 回 ${status} 轉到外部主機：被擋下（HOST_NOT_ALLOWED），外部主機沒收到任何連線`, async () => {
      server.faults.add({ path: '/sync/real.lsync', action: { type: 'redirect', location: external.url(), status } });
      const before = external.connections();
      const client = createGuardedClient(server.url, creds, 'loopback-only');
      await expect(client.getFileContents('/sync/real.lsync')).rejects.toMatchObject({ code: 'HOST_NOT_ALLOWED' });
      expect(external.connections()).toBe(before);
      expect(requests.some((line) => line.includes(`-> ${status}`))).toBe(true);
    });
  }

  it('PUT、PROPFIND、MOVE 轉到外部主機也一樣（每一站都檢查，不只 GET）', async () => {
    server.faults.add({ path: /^\/sync(\/|$)/, action: { type: 'redirect', location: external.url(), status: 307 } });
    const client = createGuardedClient(server.url, creds, 'loopback-only');
    await expect(client.putFileContents('/sync/up.lsync', Buffer.from('secret'))).rejects.toMatchObject({ code: 'HOST_NOT_ALLOWED' });
    await expect(client.getDirectoryContents('/sync/')).rejects.toMatchObject({ code: 'HOST_NOT_ALLOWED' });
    await expect(client.moveFile('/sync/real.lsync', '/sync/other.lsync')).rejects.toMatchObject({ code: 'HOST_NOT_ALLOWED' });
    expect(external.connections()).toBe(0);
  });

  it('http 轉 https 的外部主機：https 的 agent 也擋下', async () => {
    server.faults.add({ path: '/sync/real.lsync', action: { type: 'redirect', location: external.url('https') } });
    const client = createGuardedClient(server.url, creds, 'loopback-only');
    await expect(client.getFileContents('/sync/real.lsync')).rejects.toMatchObject({ code: 'HOST_NOT_ALLOWED' });
    expect(external.connections()).toBe(0);
  });

  it('轉兩次（先轉到本機的另一個路徑，再轉到外部）：第二站也擋下', async () => {
    server.faults.add({ path: '/sync/hop1', action: { type: 'redirect', location: `${server.url}sync/hop2` } });
    server.faults.add({ path: '/sync/hop2', action: { type: 'redirect', location: external.url() } });
    const client = createGuardedClient(server.url, creds, 'loopback-only');
    await expect(client.getFileContents('/sync/hop1')).rejects.toMatchObject({ code: 'HOST_NOT_ALLOWED' });
    expect(requests.filter((line) => line.includes('-> 302'))).toHaveLength(2);
    expect(external.connections()).toBe(0);
  });

  it('轉到 localhost 以外的名稱、私人網段、非標準寫法的位址：都擋下（不查 DNS、不連線）', async () => {
    const client = createGuardedClient(server.url, creds, 'loopback-only');
    for (const location of ['http://10.0.2.2:9/x', 'http://192.168.1.1:9/x', 'http://[::1]:9/x', 'http://127.0.0.3:9/x']) {
      server.faults.clear();
      server.faults.add({ path: '/sync/real.lsync', action: { type: 'redirect', location } });
      await expect(client.getFileContents('/sync/real.lsync'), location).rejects.toMatchObject({ code: 'HOST_NOT_ALLOWED' });
    }
  });
});

describe('對照組：安裝版（passthrough）不檢查', () => {
  it('同樣的重新導向真的會連到外部主機，證明上面的故障有效、外部主機收得到連線', async () => {
    server.faults.add({ path: '/sync/real.lsync', action: { type: 'redirect', location: external.url() } });
    const before = external.connections();
    const client = createGuardedClient(server.url, creds, 'passthrough');
    expect(Buffer.from((await client.getFileContents('/sync/real.lsync')) as Buffer).toString()).toBe('external');
    expect(external.connections()).toBe(before + 1);
  });
});

describe('防護依賴的套件行為（升級套件時要重新確認）', () => {
  const read = (p: string) => fs.readFileSync(path.join(projectRoot, 'node_modules', p), 'utf8');

  it('webdav 有 agent 時給 node-fetch 一個依網址挑 agent 的函式；node-fetch 每一站都呼叫它、轉址時帶到下一站', () => {
    expect(JSON.parse(read('webdav/package.json')).version).toBe('5.9.0');
    expect(JSON.parse(read('node-fetch/package.json')).version).toBe('3.3.2');
    const webdavRequest = read('webdav/dist/node/request.js');
    expect(webdavRequest).toMatch(/opts\.agent = \(parsedURL\) => \{[\s\S]*requestOptions\.httpAgent[\s\S]*requestOptions\.httpsAgent/);
    expect(read('node-fetch/src/request.js')).toMatch(/if \(typeof agent === 'function'\) \{\s*agent = agent\(parsedURL\);/);
    expect(read('node-fetch/src/index.js')).toMatch(/agent: request\.agent,[\s\S]*resolve\(fetch\(new Request\(locationURL, requestOptions\)\)\)/);
  });
});

describe('createClient 只在 electron/guardedWebdav.ts', () => {
  const WRAPPER = path.join(projectRoot, 'electron', 'guardedWebdav.ts');
  const listSources = (dir: string): string[] =>
    fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) return listSources(full);
      return /\.(ts|tsx|js|mjs|cjs)$/.test(entry.name) ? [full] : [];
    });
  const stripComments = (source: string) => source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
  const sources = [
    ...listSources(path.join(projectRoot, 'electron')),
    ...listSources(path.join(projectRoot, 'src')),
    ...listSources(path.join(projectRoot, 'scripts')),
    path.join(projectRoot, 'server.ts'),
  ];

  it('找得到包裝層和其他原始碼（避免什麼都沒掃到就通過）', () => {
    expect(sources).toContain(WRAPPER);
    expect(sources).toContain(path.join(projectRoot, 'electron', 'cloudManager.ts'));
    expect(sources.length).toBeGreaterThan(20);
  });

  it('其他檔案沒有 createClient，也沒有用 webdav 的 getPatcher（它能把所有連線換掉）', () => {
    const violations = sources
      .filter((file) => file !== WRAPPER)
      .flatMap((file) => {
        const code = stripComments(fs.readFileSync(file, 'utf8'));
        return [
          /\bcreateClient\b/.test(code) ? 'createClient' : null,
          /\bgetPatcher\b/.test(code) ? 'getPatcher' : null,
        ]
          .filter(Boolean)
          .map((name) => `${path.relative(projectRoot, file)}: ${name}`);
      });
    expect(violations).toEqual([]);
  });

  it('只有包裝層和 syncDavHandlers.ts（只用 parseXML 解析回應）從 webdav 拿非型別的東西', () => {
    const allowed = new Map([
      [WRAPPER, /^import \{ createClient \} from 'webdav';$/],
      [path.join(projectRoot, 'electron', 'syncDavHandlers.ts'), /^import \{ parseXML \} from 'webdav';$/],
    ]);
    for (const file of sources) {
      const lines = stripComments(fs.readFileSync(file, 'utf8'))
        .split('\n')
        .filter((line) => /from ['"]webdav(\/[^'"]*)?['"]|require\(['"]webdav/.test(line) && !/^import type /.test(line.trim()));
      const pattern = allowed.get(file);
      if (pattern) {
        expect(lines.map((l) => l.trim())).toHaveLength(1);
        expect(lines[0].trim()).toMatch(pattern);
      } else {
        expect([path.relative(projectRoot, file), lines]).toEqual([path.relative(projectRoot, file), []]);
      }
    }
  });

  it('包裝層的安裝版路徑只有 createClient(url, { username, password })', () => {
    const code = stripComments(fs.readFileSync(WRAPPER, 'utf8'));
    expect(code.match(/\bcreateClient\(/g)).toHaveLength(2);
    expect(code).toMatch(/if \(mode === 'passthrough'\) \{\s*return createClient\(url, \{ username, password \}\);\s*\}/);
  });
});
