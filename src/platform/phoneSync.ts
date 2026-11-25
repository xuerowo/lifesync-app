// 手機版（Android App）的新同步控制器（第 2 階段計畫 D4、D5、WP7）。
//
// 只有 getDesktopSync()（src/platform/desktopSync.ts）在 detectPlatform() === 'capacitor' 時動態載入這個檔；
// 電腦版和瀏覽器永遠不會載入（tests/desktopSync.test.ts 有測）。
//
// 手機用的就是電腦版的控制器 createDesktopSync，差別只在接上的東西：
// - api：phoneSyncApi.ts（照電腦版主程序為控制器做的事，做在手機的檔案、身分檔、存檔點、雲端設定上）
// - createTransport：phoneSyncTransport.ts（經過 Android 的 WebDav 外掛）
// - allowConvert: false（手機只加入電腦已經放上雲端的那一份，雲端是空的時擋下 cloudEmpty、什麼都不寫，D5）
// - legacyRestore: false（不碰舊的整份雲端備份）
// - closeTarget: null（手機沒有 window.close() 要改道）
// - windowTarget：App 回到前景（Capacitor App 的 'resume'）時發 'focus' 的替身；documentTarget 照舊是 document
//   （回到前景時 'resume' 和 visibilitychange 都會來，控制器的 10 秒間隔只同步一次）
// - App 進背景（'pause'）接到控制器的「關窗前同步」：存好、同步（最多等 3.5 秒，之後在背景繼續跑完），App 不會被關掉
//
// createPhoneSync() 絕不丟錯：建不起來時回 null（手機照第 0 階段的方式讀檔、存檔），原因記在 getPhoneSyncStartupError()。
// 它同時（不管控制器建不建得起來）接上畫面顯示本機圖庫圖片的來源（phoneGalleryPort.ts 的 connectPhoneGallerySource）。
//
// 另外給設定頁（WP10，src/components/Settings/PhoneCloudSettings.tsx）用的 phoneCloud：看目前是測試版還是正式版、
// 讀測試版內建的設定和用戶填的設定（都不含密碼）、存設定後重新連線並同步、測試連線。

import { App } from '@capacitor/app';
import type { PluginListenerHandle } from '@capacitor/core';
import { getPhoneIdentityStore, getPhoneStorage } from './capacitorData.ts';
import { cloudConfigErrorCode, LifeSyncCloudConfig } from './cloudConfigPlugin.ts';
import type { CloudConfig, CloudConfigInfo, LifeSyncCloudConfigPlugin } from './cloudConfigPlugin.ts';
import { createDesktopSync, getDesktopSync } from './desktopSync.ts';
import type { DesktopSyncDeps, SyncController } from './desktopSync.ts';
import { LifeSyncFiles } from './filesPlugin.ts';
import type { PhoneIdentityStore } from './phoneIdentity.ts';
import { createPhoneSavepointStore } from './phoneSavepoints.ts';
import type { PhoneSavepointStore } from './phoneSavepoints.ts';
import type { PhoneStorage } from './phoneStorage.ts';
import { createPhoneSyncApi, readPhoneCloudConfig } from './phoneSyncApi.ts';
import type { PhoneCloudConfigSource } from './phoneSyncApi.ts';
import { createPhoneSyncTransport } from './phoneSyncTransport.ts';
import type { PhoneWebDav } from './phoneSyncTransport.ts';
import { SyncTransportError } from './syncTransport.ts';
import { WebDav } from './webdavPlugin.ts';
import type { SyncOutcome } from '../sync/engine.ts';

type EventTargetLike = NonNullable<DesktopSyncDeps['windowTarget']>;

/** 登記一個 App 事件；回傳取消登記的函式 */
export type AppEventSource = (listener: () => void) => () => void;

const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String((e as { message?: unknown } | null)?.message ?? e));

/**
 * 給控制器當 windowTarget 的替身：App 回到前景（onResume）時，對登記了 'focus' 的監聽者發一次。
 * 第一次有人登記 'focus' 時才接上 onResume，最後一個拿掉時取消。其他事件不理。
 */
export function createResumeTarget(onResume: AppEventSource): EventTargetLike {
  const listeners = new Set<() => void>();
  let unsubscribe: (() => void) | null = null;
  return {
    addEventListener(type, listener) {
      if (type !== 'focus') return;
      listeners.add(listener);
      unsubscribe ??= onResume(() => {
        for (const l of [...listeners]) l();
      });
    },
    removeEventListener(type, listener) {
      if (type !== 'focus') return;
      listeners.delete(listener);
      if (listeners.size === 0 && unsubscribe) {
        unsubscribe();
        unsubscribe = null;
      }
    },
  };
}

/** Capacitor App 的事件（'pause'：進背景；'resume'：回到前景），包成同步回傳取消函式的樣子 */
const capacitorAppEvent =
  (event: 'pause' | 'resume'): AppEventSource =>
  (listener) => {
    let removed = false;
    let handle: PluginListenerHandle | null = null;
    (event === 'pause' ? App.addListener('pause', listener) : App.addListener('resume', listener)).then(
      (h) => {
        if (removed) void h.remove();
        else handle = h;
      },
      (e: unknown) => console.error(`[phoneSync] 接不上 App 的 ${event} 事件:`, messageOf(e)),
    );
    return () => {
      removed = true;
      if (handle) void handle.remove();
    };
  };

export interface PhoneSyncControllerDeps
  extends Omit<DesktopSyncDeps, 'api' | 'createTransport' | 'allowConvert' | 'legacyRestore' | 'closeTarget' | 'windowTarget'> {
  storage: PhoneStorage;
  identity: PhoneIdentityStore;
  savepoints: PhoneSavepointStore;
  cloudConfig: PhoneCloudConfigSource;
  webdav: PhoneWebDav;
  /** App 進背景（'pause'） */
  onPause: AppEventSource;
  /** App 回到前景（'resume'） */
  onResume: AppEventSource;
}

/** 用給定的東西建手機版控制器（createPhoneSync 用真的外掛；測試給假的） */
export function createPhoneSyncController({
  storage,
  identity,
  savepoints,
  cloudConfig,
  webdav,
  onPause,
  onResume,
  ...rest
}: PhoneSyncControllerDeps): SyncController {
  return createDesktopSync({
    ...rest,
    api: createPhoneSyncApi({ storage, identity, savepoints, cloudConfig, onPause }),
    createTransport: (connection) => createPhoneSyncTransport(connection, webdav),
    allowConvert: false,
    legacyRestore: false,
    closeTarget: null,
    windowTarget: createResumeTarget(onResume),
    documentTarget: rest.documentTarget !== undefined ? rest.documentTarget : typeof document !== 'undefined' ? document : null,
  });
}

let startupError: string | null = null;

/** createPhoneSync() 建不起控制器時的原因（給設定頁顯示；建起來了或還沒試時是 null） */
export const getPhoneSyncStartupError = (): string | null => startupError;

/**
 * 手機版的新同步控制器（整個 App 一個；getDesktopSync() 只呼叫一次）。
 * 和畫面共用同一個手機存檔層（同一個佇列）、同一個身分檔。絕不丟錯：建不起來時回 null，原因見 getPhoneSyncStartupError()
 */
export async function createPhoneSync(): Promise<SyncController | null> {
  // 畫面顯示本機圖庫的圖（第 5 階段 D12）：和控制器建不建得起來無關，一開機就接上。
  // 動態載入，電腦版和瀏覽器不會載入 phoneGalleryPort.ts
  void import('./phoneGalleryPort.ts')
    .then((m) => m.connectPhoneGallerySource())
    .catch((e: unknown) => console.error('[phoneSync] 接不上手機圖庫的顯示:', messageOf(e)));
  try {
    const [storage, identity] = await Promise.all([getPhoneStorage(), getPhoneIdentityStore()]);
    const controller = createPhoneSyncController({
      storage,
      identity,
      savepoints: createPhoneSavepointStore({ files: LifeSyncFiles }),
      cloudConfig: LifeSyncCloudConfig,
      webdav: WebDav,
      onPause: capacitorAppEvent('pause'),
      onResume: capacitorAppEvent('resume'),
    });
    startupError = null;
    return controller;
  } catch (e) {
    startupError = `新同步沒有啟動：${messageOf(e)}`;
    console.error('[phoneSync]', startupError);
    return null;
  }
}

// ── 設定頁用的雲端設定（WP10）────────────────────────────────────────────────

/** 用戶填的雲端設定，不含密碼（只說有沒有存） */
export interface PhoneCloudUserConfig {
  url: string;
  username: string;
  hasPassword: boolean;
  hasMasterPassword: boolean;
}

export type PhoneCloudUserConfigResult =
  | { status: 'ok'; config: PhoneCloudUserConfig }
  /** 還沒填過 */
  | { status: 'missing' }
  /** 存的設定讀不出來（金鑰失效、檔案壞了）：請用戶重新輸入，存檔會蓋掉它 */
  | { status: 'unreadable' }
  /** 測試版：只用建置時內建的測試用設定，不能填自己的 */
  | { status: 'notAvailable' }
  | { status: 'error'; error: string };

/**
 * 設定頁表單送來的內容。password、masterPassword 不給（undefined）＝沿用已經存的：
 * 雲端密碼只在網址和帳號都沒改時才沿用（免得把密碼送到新填的另一台伺服器）；主密碼不會送到雲端，一律可以沿用。
 */
export interface PhoneCloudInput {
  url: string;
  username: string;
  password?: string;
  masterPassword?: string;
}

/** 失敗時的代號：外掛的 CloudConfigErrorCode、連線的 SyncTransportErrorCode，或下面這幾個 */
export type PhoneCloudFailure = {
  ok: false;
  /** PASSWORD_REQUIRED：網址或帳號改了，要重新輸入雲端密碼；MASTER_PASSWORD_REQUIRED：要輸入主密碼；NO_CLOUD_CONFIG：沒有可以測的設定 */
  code: string;
  error: string;
};

export type PhoneCloudSaveResult = { ok: true; outcome: SyncOutcome | null } | PhoneCloudFailure;

/** folderExists：雲端上已經有 /LifeSync/ 資料夾（false＝連得上，只是還沒有任何 LifeSync 的資料） */
export type PhoneCloudTestResult = { ok: true; folderExists: boolean } | PhoneCloudFailure;

/** 測試版內建的測試用雲端設定，只有網址和帳號（設定頁只顯示、不能改；密碼和主密碼不給） */
export type PhoneCloudTestConfigResult =
  | { status: 'ok'; url: string; username: string }
  /** 建置時沒帶到測試用設定：用 npm run android:apk 重新建置 */
  | { status: 'missing' }
  /** 正式版：沒有內建的測試用設定 */
  | { status: 'notAvailable' }
  | { status: 'error'; error: string };

export interface PhoneCloud {
  /** 測試版還是正式版、在不在模擬器上（讀不到時 null） */
  info(): Promise<CloudConfigInfo | null>;
  /** 測試版內建的設定（網址已依模擬器／真機改好），不含密碼 */
  getTestConfig(): Promise<PhoneCloudTestConfigResult>;
  /** 正式版用戶填的設定（不含密碼） */
  getUserConfig(): Promise<PhoneCloudUserConfigResult>;
  /** 存設定（正式版）→ 控制器丟掉舊的連線（reconfigure）→ 立即同步一次；outcome 是那次同步的結果 */
  save(input: PhoneCloudInput): Promise<PhoneCloudSaveResult>;
  /**
   * 測試連線：看雲端的 /LifeSync/ 資料夾（PROPFIND）。連得上、但還沒有這個資料夾（NOT_FOUND）也算成功。
   * 不給 input 時測目前在用的設定（測試版是內建的測試用設定）。什麼都不寫到雲端
   */
  testConnection(input?: PhoneCloudInput): Promise<PhoneCloudTestResult>;
  /** 清掉用戶填的設定（正式版），控制器之後讀不到設定就不同步 */
  clear(): Promise<{ ok: true } | PhoneCloudFailure>;
}

export interface PhoneCloudDeps {
  cloudConfig: LifeSyncCloudConfigPlugin;
  webdav: PhoneWebDav;
  /** 目前的同步控制器（預設 getDesktopSync()） */
  controller: () => Promise<SyncController | null>;
  /** 存設定後、同步前，最多等正在跑的同步幾毫秒（預設 20 秒） */
  idleWaitMs?: number;
}

const failure = (code: string, error: string): PhoneCloudFailure => ({ ok: false, code, error });

/** 等控制器沒有在同步（最多 ms 毫秒；時間到就不等了） */
function waitUntilIdle(c: SyncController, ms: number): Promise<void> {
  if (!c.getStatus().syncing) return Promise.resolve();
  return new Promise<void>((resolve) => {
    let unsubscribe: () => void = () => {};
    const done = () => {
      clearTimeout(timer);
      unsubscribe();
      resolve();
    };
    const timer = setTimeout(done, ms);
    unsubscribe = c.subscribe(() => {
      if (!c.getStatus().syncing) done();
    });
  });
}

export function createPhoneCloud({ cloudConfig, webdav, controller, idleWaitMs = 20_000 }: PhoneCloudDeps): PhoneCloud {
  /** 已經存的用戶設定（含密碼，只在這個檔裡用）；沒有或讀不出來時 null */
  const storedUserConfig = async (): Promise<CloudConfig | null> => {
    try {
      const res = await cloudConfig.getUserConfig();
      return res.status === 'ok' ? res.config : null;
    } catch {
      return null;
    }
  };

  /** 表單內容補上沿用的密碼；缺必要的密碼時回失敗 */
  const complete = async (input: PhoneCloudInput, needMaster: boolean): Promise<CloudConfig | PhoneCloudFailure> => {
    const needsStored = input.password === undefined || input.masterPassword === undefined;
    const stored = needsStored ? await storedUserConfig() : null;
    const sameServer = stored !== null && stored.url === input.url && stored.username === input.username;
    const password = input.password ?? (sameServer ? stored.password : undefined);
    if (password === undefined) {
      return failure('PASSWORD_REQUIRED', stored ? '網址或帳號改了，請重新輸入雲端的應用程式密碼。' : '請輸入雲端的應用程式密碼。');
    }
    const masterPassword = input.masterPassword ?? stored?.masterPassword ?? '';
    if (needMaster && !masterPassword) return failure('MASTER_PASSWORD_REQUIRED', '請輸入主密碼。');
    return { url: input.url, username: input.username, password, masterPassword };
  };

  const isFailure = (v: CloudConfig | PhoneCloudFailure): v is PhoneCloudFailure => 'ok' in v;

  const reconnect = async (): Promise<SyncController | null> => {
    const c = await controller().catch(() => null);
    c?.reconfigure();
    return c;
  };

  return {
    async info() {
      try {
        return await cloudConfig.getInfo();
      } catch {
        return null;
      }
    },
    async getTestConfig() {
      try {
        const { url, username } = await cloudConfig.getTestConfig();
        return { status: 'ok', url, username };
      } catch (e) {
        const code = cloudConfigErrorCode(e);
        if (code === 'NOT_CONFIGURED') return { status: 'missing' };
        if (code === 'NOT_AVAILABLE') return { status: 'notAvailable' };
        return { status: 'error', error: messageOf(e) };
      }
    },
    async getUserConfig() {
      let res;
      try {
        res = await cloudConfig.getUserConfig();
      } catch (e) {
        if (cloudConfigErrorCode(e) === 'NOT_AVAILABLE') return { status: 'notAvailable' };
        return { status: 'error', error: messageOf(e) };
      }
      if (res.status === 'ok') {
        const { url, username, password, masterPassword } = res.config;
        return { status: 'ok', config: { url, username, hasPassword: password !== '', hasMasterPassword: masterPassword !== '' } };
      }
      return { status: res.status };
    },
    async save(input) {
      const config = await complete(input, true);
      if (isFailure(config)) return config;
      try {
        await cloudConfig.setUserConfig(config);
      } catch (e) {
        return failure(cloudConfigErrorCode(e) ?? 'IO_ERROR', messageOf(e));
      }
      const c = await reconnect();
      let outcome: SyncOutcome | null = null;
      try {
        // 舊的連線還在同步時先等它跑完（最多 idleWaitMs），免得新舊兩個引擎同時同步（B2 雖然無害，但能少就少）
        if (c) await waitUntilIdle(c, idleWaitMs);
        outcome = c ? await c.syncNow('manual') : null;
      } catch {
        outcome = null;
      }
      return { ok: true, outcome };
    },
    async testConnection(input) {
      let connection: CloudConfig;
      if (input) {
        const completed = await complete(input, false);
        if (isFailure(completed)) return completed;
        connection = completed;
      } else {
        const current = await readPhoneCloudConfig(cloudConfig);
        if (!current.ok) return failure(current.code, current.error);
        connection = current.config;
      }
      try {
        const transport = createPhoneSyncTransport({ url: connection.url, username: connection.username, password: connection.password }, webdav);
        await transport.stat('/LifeSync/');
        return { ok: true, folderExists: true };
      } catch (e) {
        if (e instanceof SyncTransportError && e.code === 'NOT_FOUND') return { ok: true, folderExists: false };
        return failure(e instanceof SyncTransportError ? e.code : 'UNKNOWN', messageOf(e));
      }
    },
    async clear() {
      try {
        await cloudConfig.clearUserConfig();
      } catch (e) {
        return failure(cloudConfigErrorCode(e) ?? 'IO_ERROR', messageOf(e));
      }
      await reconnect();
      return { ok: true };
    },
  };
}

/** 設定頁用的雲端設定（真的外掛、App 共用的控制器） */
export const phoneCloud: PhoneCloud = createPhoneCloud({ cloudConfig: LifeSyncCloudConfig, webdav: WebDav, controller: getDesktopSync });
