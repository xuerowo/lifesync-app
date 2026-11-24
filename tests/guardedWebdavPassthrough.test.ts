// 安裝版（沒有設 LIFESYNC_DATA_DIR）一定要和改版前完全相同：createClient(url, { username, password })，
// 不加 agent 或其他選項（第 1 階段計畫修訂 A10）。webdav 換成假的，只記錄怎麼被呼叫，不連任何地方。
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { IpcMainInvokeEvent } from 'electron';

const calls: unknown[][] = [];
vi.mock('webdav', () => ({
  createClient: (...args: unknown[]) => {
    calls.push(args);
    return {
      getDirectoryContents: async () => [],
    };
  },
}));

const { createGuardedClient, guardModeFromEnv, LoopbackOnlyHttpAgent, LoopbackOnlyHttpsAgent } = await import('../electron/guardedWebdav.ts');
const { setupCloudHandlers } = await import('../electron/cloudManager.ts');

beforeEach(() => {
  calls.length = 0;
});

describe('guardModeFromEnv', () => {
  it('沒有 LIFESYNC_DATA_DIR（安裝版）照舊；有的話（沙盒、測試）只准本機', () => {
    expect(guardModeFromEnv({})).toBe('passthrough');
    expect(guardModeFromEnv({ LIFESYNC_DATA_DIR: '' })).toBe('passthrough');
    expect(guardModeFromEnv({ LIFESYNC_NEW_SYNC: '1' })).toBe('passthrough');
    expect(guardModeFromEnv({ LIFESYNC_DATA_DIR: 'C:\\Temp\\sandbox' })).toBe('loopback-only');
  });
});

describe('安裝版：完全照舊', () => {
  it('createClient 只收到網址和 { username, password } 兩個參數，沒有其他選項', () => {
    createGuardedClient('https://app.koofr.net/dav/Koofr', { username: 'me@example.com', password: 'app-password' }, 'passthrough');
    expect(calls).toHaveLength(1);
    expect(calls[0]).toHaveLength(2);
    expect(calls[0][0]).toBe('https://app.koofr.net/dav/Koofr');
    expect(calls[0][1]).toStrictEqual({ username: 'me@example.com', password: 'app-password' });
    expect(Object.keys(calls[0][1] as object)).toEqual(['username', 'password']);
  });

  it('任何主機都照連（不檢查），網址原樣傳過去', () => {
    createGuardedClient('  https://webdav.example/x ', { username: 'u', password: 'p' }, 'passthrough');
    expect(calls[0][0]).toBe('  https://webdav.example/x ');
  });

  it('雲端設定頁的「測試連線」：cloudManager 經過 guardedWebdav，呼叫方式和以前相同', async () => {
    const original = process.env.LIFESYNC_DATA_DIR;
    delete process.env.LIFESYNC_DATA_DIR;
    try {
      const handlers = new Map<string, (event: IpcMainInvokeEvent, payload: unknown) => Promise<unknown>>();
      setupCloudHandlers({ handle: (channel: string, fn: never) => handlers.set(channel, fn) } as never, { GALLERY_DIR: 'unused' });
      const config = { type: 'webdav', url: 'https://app.koofr.net/dav/Koofr', username: 'me', password: 'pw', masterPassword: 'm' };
      expect(await handlers.get('cloud-test-connection')!({} as IpcMainInvokeEvent, config)).toEqual({ success: true });
      expect(calls).toEqual([['https://app.koofr.net/dav/Koofr', { username: 'me', password: 'pw' }]]);
      expect(Object.keys(calls[0][1] as object)).toEqual(['username', 'password']);
    } finally {
      if (original === undefined) delete process.env.LIFESYNC_DATA_DIR;
      else process.env.LIFESYNC_DATA_DIR = original;
    }
  });
});

describe('沙盒：只准本機', () => {
  it('一開始的網址不是本機就丟 HOST_NOT_ALLOWED，createClient 根本沒被呼叫', () => {
    expect(() => createGuardedClient('https://app.koofr.net/dav/Koofr', { username: 'u', password: 'p' }, 'loopback-only')).toThrow(
      expect.objectContaining({ code: 'HOST_NOT_ALLOWED' }),
    );
    expect(calls).toHaveLength(0);
  });

  it('本機：加上兩種會檢查的 agent（http 轉 https 的重新導向也檢查得到）', () => {
    createGuardedClient('http://127.0.0.1:8765/', { username: 'u', password: 'p' }, 'loopback-only');
    expect(calls).toHaveLength(1);
    const options = calls[0][1] as Record<string, unknown>;
    expect(Object.keys(options).sort()).toEqual(['httpAgent', 'httpsAgent', 'password', 'username']);
    expect(options.httpAgent).toBeInstanceOf(LoopbackOnlyHttpAgent);
    expect(options.httpsAgent).toBeInstanceOf(LoopbackOnlyHttpsAgent);
  });

  it('沙盒裡的「測試連線」連 Koofr：回白話的錯誤，沒有連線', async () => {
    const original = process.env.LIFESYNC_DATA_DIR;
    process.env.LIFESYNC_DATA_DIR = 'C:\\Temp\\sandbox-for-test';
    try {
      const handlers = new Map<string, (event: IpcMainInvokeEvent, payload: unknown) => Promise<{ success: boolean; error?: string }>>();
      setupCloudHandlers({ handle: (channel: string, fn: never) => handlers.set(channel, fn) } as never, { GALLERY_DIR: 'unused' });
      const config = { type: 'webdav', url: 'https://app.koofr.net/dav/Koofr', username: 'me', password: 'pw', masterPassword: 'm' };
      const result = await handlers.get('cloud-test-connection')!({} as IpcMainInvokeEvent, config);
      expect(result.success).toBe(false);
      expect(result.error).toContain('沙盒');
      expect(calls).toHaveLength(0);
    } finally {
      if (original === undefined) delete process.env.LIFESYNC_DATA_DIR;
      else process.env.LIFESYNC_DATA_DIR = original;
    }
  });
});
