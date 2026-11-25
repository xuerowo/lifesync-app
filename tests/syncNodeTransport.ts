// 測試用：在 Node 裡連本機假雲端（scripts/mock-webdav.ts）的 SyncTransport。
// 每個動作都走電腦版主程序真正用的 electron/syncDavHandlers.ts 的 performSyncDav（沙盒模式：只准連本機），
// 再經過畫面那一側的 createElectronSyncTransport，所以路徑檢查（只准 /LifeSync/ 底下）、錯誤代號都和電腦版相同。
// 另外會數每種動作做了幾次（測「沒變的檔不重新下載」用），也可以切成「沒網路」。
import { performSyncDav } from '../electron/syncDavHandlers.ts';
import { createElectronSyncTransport } from '../src/platform/electronSyncTransport.ts';
import { SyncTransportError } from '../src/platform/syncTransport.ts';
import type { SyncTransport } from '../src/platform/syncTransport.ts';
import { isLegacyGalleryOp, LEGACY_GALLERY_DAV_OP, LEGACY_GALLERY_DIR } from '../src/shared/syncDav.ts';
import type { SyncDavConnection, SyncDavOp, SyncDavRequest, SyncDavResponse } from '../src/shared/syncDav.ts';

export interface NodeSyncTransport extends SyncTransport {
  /** 每種動作做了幾次（含失敗的） */
  readonly counts: Record<SyncDavOp, number>;
  /** 每個請求：動作和路徑 */
  readonly log: { op: SyncDavOp; path: string; ok: boolean; code?: string }[];
  resetCounts(): void;
  /** true：每個動作都丟 NETWORK（模擬沒網路），請求不送出 */
  offline: boolean;
}

const zeroCounts = (): Record<SyncDavOp, number> => ({ list: 0, stat: 0, mkcol: 0, get: 0, put: 0, copy: 0, move: 0, delete: 0 });

export function createNodeSyncTransport(connection: SyncDavConnection): NodeSyncTransport {
  const counts = zeroCounts();
  const log: NodeSyncTransport['log'] = [];
  const state = { offline: false };
  const invoker = {
    async syncDav(request: SyncDavRequest): Promise<SyncDavResponse> {
      // 舊圖庫的動作照實際送出的 WebDAV 動作記，路徑記 /gallery/…（「只碰 /LifeSync/」的檢查才抓得到）
      const op = isLegacyGalleryOp(request.op) ? LEGACY_GALLERY_DAV_OP[request.op] : request.op;
      const path = 'path' in request ? request.path : request.op === 'legacyGalleryList' ? LEGACY_GALLERY_DIR : LEGACY_GALLERY_DIR + request.name;
      counts[op] += 1;
      if (state.offline) {
        log.push({ op, path, ok: false, code: 'NETWORK' });
        return { ok: false, error: { code: 'NETWORK', message: 'offline (test)', status: null, serverDate: null, serverTime: null } };
      }
      const response = await performSyncDav(request, { enabled: true, mode: 'loopback-only', timeoutMs: 20_000 });
      log.push({ op, path, ok: response.ok, ...(response.ok ? {} : { code: response.error.code }) });
      return response;
    },
  };
  const inner = createElectronSyncTransport(connection, invoker);
  return {
    ...inner,
    counts,
    log,
    resetCounts() {
      Object.assign(counts, zeroCounts());
      log.length = 0;
    },
    get offline() {
      return state.offline;
    },
    set offline(value: boolean) {
      state.offline = value;
    },
  };
}

export { SyncTransportError };
