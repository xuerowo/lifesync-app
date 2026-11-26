// 假的 electron 模組：讓 electron/main.ts 能直接在 Vitest 裡載入（tests/mainOffInert.test.ts、tests/mainOnWiring.test.ts）。
// 用法：在測試檔裡 vi.mock('electron', async () => (await import('./fakeElectron.ts')).fakeElectronModule)，
// 設好環境變數後再 await import('../electron/main.ts')。
// app.whenReady() 永遠不會完成：不建立視窗，只測 main.ts 在最上層註冊的 IPC 處理程序。
import { vi } from 'vitest';

type Handler = (event: unknown, ...args: unknown[]) => unknown;

export const fakeElectron = {
  /** ipcMain.handle 註冊的處理程序 */
  handlers: new Map<string, Handler>(),
  /** ipcMain.on 註冊的處理程序 */
  listeners: new Map<string, Handler>(),
  paths: new Map<string, string>(),
  /** app.relaunch()、app.quit() 依序被呼叫的紀錄 */
  appCalls: [] as string[],
  /** shell.trashItem 被呼叫時的紀錄（預設只記下路徑，不動檔案） */
  trashItem: vi.fn(async (_filePath: string): Promise<void> => {}),
  dialog: {
    showSaveDialog: vi.fn(async (..._args: unknown[]): Promise<{ canceled: boolean; filePath?: string }> => ({ canceled: true })),
    showOpenDialog: vi.fn(async (..._args: unknown[]): Promise<{ canceled: boolean; filePaths: string[] }> => ({ canceled: true, filePaths: [] })),
    showMessageBox: vi.fn(async () => ({ response: 0 })),
  },
};

/** 呼叫 main.ts 註冊的 ipcMain.handle；送出的事件（進度）記在 sent */
export async function invoke<T = unknown>(channel: string, ...args: unknown[]): Promise<{ result: T; sent: Array<[string, unknown]> }> {
  const handler = fakeElectron.handlers.get(channel);
  if (!handler) throw new Error(`main.ts 沒有註冊 ${channel}`);
  const sent: Array<[string, unknown]> = [];
  const event = { sender: { send: (ch: string, payload: unknown) => sent.push([ch, payload]), isDestroyed: () => false } };
  const result = (await handler(event, ...args)) as T;
  return { result, sent };
}

const app = {
  isPackaged: false,
  setPath: (name: string, value: string) => fakeElectron.paths.set(name, value),
  getPath: (name: string) => {
    const value = fakeElectron.paths.get(name);
    if (!value) throw new Error(`fake app.getPath: ${name} 沒有設定`);
    return value;
  },
  getAppPath: () => process.cwd(),
  getVersion: () => '0.0.0-test',
  whenReady: () => new Promise<never>(() => {}),
  on: () => app,
  relaunch: () => {
    fakeElectron.appCalls.push('relaunch');
  },
  quit: () => {
    fakeElectron.appCalls.push('quit');
  },
  requestSingleInstanceLock: () => true,
};

class FakeWindow {
  static getAllWindows = () => [];
  static fromWebContents = () => null;
}

export const fakeElectronModule = {
  app,
  BrowserWindow: FakeWindow,
  BaseWindow: FakeWindow,
  ipcMain: {
    handle: (channel: string, handler: Handler) => {
      if (fakeElectron.handlers.has(channel)) throw new Error(`重複註冊 ${channel}`);
      fakeElectron.handlers.set(channel, handler);
    },
    on: (channel: string, handler: Handler) => {
      fakeElectron.listeners.set(channel, handler);
    },
  },
  Menu: { buildFromTemplate: () => ({}), setApplicationMenu: () => {} },
  safeStorage: {
    isEncryptionAvailable: () => false,
    encryptString: (s: string) => Buffer.from(s),
    decryptString: (b: Buffer) => b.toString(),
  },
  dialog: fakeElectron.dialog,
  session: { defaultSession: { setPermissionRequestHandler: () => {} } },
  shell: { openExternal: async () => {}, trashItem: fakeElectron.trashItem },
};
