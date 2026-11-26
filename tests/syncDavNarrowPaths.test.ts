// 新同步的 sync-dav 碰不到雲端根目錄和 /gallery/（迴歸測試）：路徑檢查不能放寬，伺服器一個請求都不該收到。
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { performSyncDav } from '../electron/syncDavHandlers.ts';
import { MOCK_PASSWORD, MOCK_USERNAME, startMockWebDav } from '../scripts/mock-webdav.ts';
import type { MockRequestEntry, MockWebDavServer } from '../scripts/mock-webdav.ts';

const BACKUP = '/lifesync_backup_e2ee.dat';
const OLD_V1 = '/lifesync_backup_e2ee.prev-20261101-000000Z.dat';

let tmpRoot: string;
let server: MockWebDavServer;
const log: MockRequestEntry[] = [];

const davFile = (rel: string) => path.join(server.davDir, ...rel.split('/').filter(Boolean));
const write = (rel: string, content: string) => {
  const file = davFile(rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
};
const exists = (rel: string) => fs.existsSync(davFile(rel));

beforeAll(async () => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lifesync-sync-dav-narrow-'));
  server = await startMockWebDav({ root: tmpRoot, port: 0, onRequest: (e) => log.push(e) });
});
afterAll(async () => {
  await server?.close();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});
beforeEach(() => {
  fs.rmSync(server.davDir, { recursive: true, force: true });
  fs.mkdirSync(server.davDir, { recursive: true });
  server.faults.clear();
  write(BACKUP, 'main old backup');
  write(OLD_V1, 'old version 1');
  write('/gallery/cat.jpg.e2ee', 'cat');
  log.length = 0;
});

describe('sync-dav 照樣碰不到根目錄和 /gallery/（迴歸測試）', () => {
  const enabled = { enabled: true, mode: 'loopback-only' as const };
  const connection = () => ({ url: server.url, username: MOCK_USERNAME, password: MOCK_PASSWORD });
  it.each([
    ['list', '/'],
    ['list', '/gallery/'],
    ['stat', '/lifesync_backup_e2ee.dat'],
    ['get', '/lifesync_backup_e2ee.dat'],
    ['delete', '/'],
    ['delete', '/gallery/'],
    ['delete', '/gallery'],
    ['delete', '/gallery/cat.jpg.e2ee'],
    ['delete', '/lifesync_backup_e2ee.dat'],
    ['delete', OLD_V1],
    ['delete', '/LifeSync/../lifesync_backup_e2ee.dat'],
    ['delete', '/LifeSync/'],
  ])('%s %s → PATH_NOT_ALLOWED，伺服器一個請求都沒收到', async (op, p) => {
    const result = await performSyncDav({ connection: connection(), op, path: p }, enabled);
    expect(result).toMatchObject({ ok: false, error: { code: 'PATH_NOT_ALLOWED' } });
    expect(log).toEqual([]);
    expect(exists('/gallery/cat.jpg.e2ee')).toBe(true);
    expect(exists(BACKUP)).toBe(true);
  });
});
