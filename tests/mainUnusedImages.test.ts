// 電腦版新同步沒打開（你裝的電腦版）時，electron/main.ts 對「清掉沒用到的圖片」的整條接線：
// 真的載入 main.ts（electron 換成 tests/fakeElectron.ts），連本機測試伺服器（scripts/mock-webdav.ts），資料放在暫存的沙盒資料夾。
// - 雲端設定、圖片引用從資料檔讀；資源回收筒在沙盒裡換成沙盒資料夾裡的一個資料夾（LIFESYNC_SANDBOX_TRASH_DIR）
// - 沒有設 LIFESYNC_SANDBOX_UNUSED_IMAGES_DIALOG 時跳 Windows 視窗（假的 dialog.showMessageBox），預設按鈕是「取消」
// - 清理進行中時，上傳圖庫、下載圖庫、加入圖片被擋下（共用鎖）
// （一個檔只能載入一次 main.ts，所以另外放一個檔。）
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { fakeElectron, invoke } from './fakeElectron.ts';
import { MOCK_PASSWORD, MOCK_USERNAME, startMockWebDav } from '../scripts/mock-webdav.ts';
import type { MockRequestEntry, MockWebDavServer } from '../scripts/mock-webdav.ts';
import { createDefaultData } from '../src/shared/defaultData.ts';
import { DATA_FILE_NAME } from '../src/shared/storageRules.ts';
import { UNUSED_IMAGES_IPC } from '../src/shared/unusedImages.ts';
import type { UnusedImagesPlanResult, UnusedImagesResult } from '../src/shared/unusedImages.ts';

vi.mock('electron', async () => (await import('./fakeElectron.ts')).fakeElectronModule);

let tmpRoot: string;
let dataDir: string;
let galleryDir: string;
let trashDir: string;
let server: MockWebDavServer;
const log: MockRequestEntry[] = [];
const savedEnv = { ...process.env };

const davFile = (p: string) => path.join(server.davDir, ...p.split('/').filter(Boolean));
const putCloud = (p: string, content: string) => {
  fs.mkdirSync(path.dirname(davFile(p)), { recursive: true });
  fs.writeFileSync(davFile(p), content);
};

beforeAll(async () => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lifesync-main-unused-'));
  dataDir = path.join(tmpRoot, 'data');
  galleryDir = path.join(dataDir, 'gallery');
  trashDir = path.join(dataDir, 'sandbox-trash');
  fs.mkdirSync(galleryDir, { recursive: true });
  server = await startMockWebDav({ root: path.join(tmpRoot, 'mock'), port: 0, onRequest: (e) => log.push(e) });

  // 資料檔：卡池用到 used.png，抽卡紀錄（待領取）用到 pending.png；雲端設定指向本機測試伺服器
  const data = createDefaultData();
  data.cloudConfig = { type: 'webdav', url: server.url, username: MOCK_USERNAME, password: MOCK_PASSWORD, masterPassword: 'm', enabled: true };
  (data.lotteryPrizes as Record<string, unknown[]>).N = [{ id: 'p1', type: 'image', content: 'gallery\\used.png' }];
  (data as unknown as { rewardHistory: unknown[] }).rewardHistory = [
    { id: 'h1', rarity: 'N', prize: { type: 'image', content: 'gallery\\pending.png' }, timestamp: '2026-11-01T00:00:00.000Z', claimed: false },
  ];
  fs.writeFileSync(path.join(dataDir, DATA_FILE_NAME), JSON.stringify(data));
  for (const name of ['used.png', 'pending.png', 'unused-a.png', 'unused-b.jpg']) fs.writeFileSync(path.join(galleryDir, name), `LOCAL-${name}`);
  putCloud('/gallery/used.png.e2ee', 'u'.repeat(60));
  putCloud('/gallery/unused-a.png.e2ee', 'a'.repeat(60));
  putCloud('/gallery/cloud-only.png.e2ee', 'c'.repeat(60));
  putCloud('/lifesync_backup_e2ee.dat', 'main backup');

  process.env.LIFESYNC_DATA_DIR = dataDir;
  process.env.LIFESYNC_SANDBOX_TRASH_DIR = trashDir;
  // 檔案是剛建的：沙盒裡把「剛加入」的保護時間縮成 0，才不用等 10 分鐘（安裝版沒有這個變數，一律 10 分鐘）
  process.env.LIFESYNC_SANDBOX_UNUSED_IMAGES_RECENT_MS = '0';
  delete process.env.LIFESYNC_SANDBOX_UNUSED_IMAGES_DIALOG;
  delete process.env.LIFESYNC_NEW_SYNC;
  delete process.env.VITE_DEV_SERVER_URL;
  delete process.env.LIFESYNC_DEBUG;
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  await import('../electron/main.ts');
});

afterAll(async () => {
  await server?.close();
  process.env = savedEnv;
  vi.restoreAllMocks();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

const plan = (refs: string[]) => invoke<UnusedImagesPlanResult>(UNUSED_IMAGES_IPC.plan, { refs }).then((r) => r.result);
const execute = (token: string | null, refs: string[]) => invoke<UnusedImagesResult>(UNUSED_IMAGES_IPC.execute, { token, refs }).then((r) => r.result);
const deletes = () => log.filter((e) => e.method === 'DELETE').map((e) => e.path);

describe('main.ts 的「清掉沒用到的圖片」', () => {
  it('兩個頻道有註冊；資料還沒讀過（get-data 之前）時不產生計畫，不連雲端', async () => {
    for (const channel of Object.values(UNUSED_IMAGES_IPC)) expect(fakeElectron.handlers.has(channel), channel).toBe(true);
    expect(await plan([])).toMatchObject({ ok: false, code: 'DATA_UNREADABLE' });
    expect(log).toEqual([]);
  });

  it('讀過資料後：從資料檔和畫面兩邊算「有在用」（含待領取的抽卡紀錄），只列沒用到的', async () => {
    expect((await invoke<{ status: string }>('get-data')).result.status).toBe('ok');
    const result = await plan(['gallery\\used.png']);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.plan.cloud).toBe('checked');
    expect(result.plan.items.map((i) => `${i.name}:${i.where}`)).toEqual(['cloud-only.png:cloud', 'unused-a.png:both', 'unused-b.jpg:local']);
    expect(deletes()).toEqual([]);
  });

  it('確認視窗按取消（預設）：什麼都不刪；視窗是 warning、預設和取消都是「取消」、寫清楚雲端救不回來', async () => {
    const result = await plan(['gallery\\used.png']);
    if (!result.ok || !result.plan.token) throw new Error('no token');
    fakeElectron.dialog.showMessageBox.mockClear();
    expect(await execute(result.plan.token, ['gallery\\used.png'])).toMatchObject({ ok: true, status: 'cancelled' });
    const options = (fakeElectron.dialog.showMessageBox.mock.calls as unknown as Array<[unknown, Record<string, unknown>] | [Record<string, unknown>]>).at(-1)!.at(-1) as {
      type: string;
      defaultId: number;
      cancelId: number;
      buttons: string[];
      message: string;
      detail: string;
    };
    expect(options).toMatchObject({ type: 'warning', defaultId: 0, cancelId: 0, buttons: ['取消', '刪除'] });
    expect(options.message).toContain('3 張');
    expect(options.detail).toContain('救不回來');
    expect(deletes()).toEqual([]);
    expect(fs.existsSync(path.join(galleryDir, 'unused-b.jpg'))).toBe(true);
    expect(fakeElectron.trashItem).not.toHaveBeenCalled();
  });

  it('按「刪除」：雲端只刪 /gallery/*.e2ee 的沒用到的圖，本機的進沙盒的資源回收筒，有用到的和 .dat 都沒動', async () => {
    const result = await plan(['gallery\\used.png']);
    if (!result.ok || !result.plan.token) throw new Error('no token');
    fakeElectron.dialog.showMessageBox.mockResolvedValueOnce({ response: 1 });
    log.length = 0;
    const done = await execute(result.plan.token, ['gallery\\used.png']);
    expect(done).toMatchObject({ ok: true, status: 'done', deletedLocal: 2, deletedCloud: 2, skipped: [], failed: [] });
    expect(deletes().sort()).toEqual(['/gallery/cloud-only.png.e2ee', '/gallery/unused-a.png.e2ee']);
    expect(fs.existsSync(davFile('/gallery/used.png.e2ee'))).toBe(true);
    expect(fs.existsSync(davFile('/lifesync_backup_e2ee.dat'))).toBe(true);
    for (const name of ['used.png', 'pending.png']) expect(fs.existsSync(path.join(galleryDir, name)), name).toBe(true);
    expect(fs.readdirSync(trashDir).sort()).toEqual(['unused-a.png', 'unused-b.jpg']);
    // 沙盒裡沒有碰真的資源回收筒
    expect(fakeElectron.trashItem).not.toHaveBeenCalled();
  });

  it('清理（確認視窗開著）進行中時：上傳圖庫、下載圖庫、加入圖片都被共用鎖擋下', async () => {
    putCloud('/gallery/another-unused.png.e2ee', 'x'.repeat(60));
    const result = await plan(['gallery\\used.png']);
    if (!result.ok || !result.plan.token) throw new Error('no token');
    let release: (value: { response: number }) => void = () => {};
    fakeElectron.dialog.showMessageBox.mockImplementationOnce(() => new Promise((resolve) => (release = resolve)) as never);
    const running = execute(result.plan.token, ['gallery\\used.png']);
    await vi.waitFor(() => expect(fakeElectron.dialog.showMessageBox.mock.calls.length).toBeGreaterThan(0));
    const config = { type: 'webdav', url: server.url, username: MOCK_USERNAME, password: MOCK_PASSWORD, masterPassword: 'm', enabled: true };
    expect((await invoke('cloud-sync-gallery', { config, masterPassword: 'm' })).result).toMatchObject({ success: false, error: expect.stringContaining('圖庫正在忙') });
    expect((await invoke('cloud-restore-gallery', { config, masterPassword: 'm' })).result).toMatchObject({ success: false, error: expect.stringContaining('圖庫正在忙') });
    expect((await invoke('sync-images', [path.join(tmpRoot, 'x.png')])).result).toMatchObject({ success: false, error: expect.stringContaining('圖庫正在忙') });
    const backupDir = path.join(tmpRoot, 'LifeSync_Backup_busy');
    fs.mkdirSync(path.join(backupDir, 'gallery'), { recursive: true });
    fs.writeFileSync(path.join(backupDir, 'lifesync-data.json'), JSON.stringify({ majorTasks: [] }));
    fs.writeFileSync(path.join(backupDir, 'gallery', 'from-backup.png'), 'B');
    expect((await invoke('import-full-backup', backupDir)).result).toMatchObject({ success: false, error: '圖庫正在忙（有別的圖庫動作進行中），請等它做完再試。' });
    expect(fs.existsSync(path.join(galleryDir, 'from-backup.png'))).toBe(false);
    expect(await plan([])).toMatchObject({ ok: false, code: 'BUSY' });
    release({ response: 0 });
    expect(await running).toMatchObject({ ok: true, status: 'cancelled' });
    // 鎖放開之後又可以了
    expect((await invoke('sync-images', [path.join(tmpRoot, 'x.png')])).result).toMatchObject({ success: true, count: 0 });
    expect((await invoke('import-full-backup', backupDir)).result).toMatchObject({ success: true });
    expect(fs.existsSync(path.join(galleryDir, 'from-backup.png'))).toBe(true);
  });
});
