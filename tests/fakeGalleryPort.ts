// 測試用的本機圖庫（GalleryLocalPort）：圖片放在記憶體裡，上傳、下載真的經過本機假雲端（scripts/mock-webdav.ts），
// 路徑檢查和錯誤代號走電腦版主程序的 performSyncDav（tests/syncNodeTransport.ts）。
// 規則照電腦版主程序 electron/syncGalleryMain.ts：雲端檔名要和本機檔名對得上、上傳正式檔前先看雲端有沒有
// （只有內容雜湊名、雜湊對得上、而且雲端的比應有的小才准蓋）、下載絕不蓋掉本機的檔。
// 「加密」是假的（快）：前 16 個位元組是主密碼的 SHA-256 開頭，再 28 個 0，後面是原圖；大小一樣是原圖 + 44。
import crypto from 'crypto';
import { encryptedSize, parseContentHashName } from '../src/shared/galleryNames.ts';
import { parseGalleryDirName } from '../src/sync/cloudLayout.ts';
import type { GalleryEnvironment, GalleryErrorCode, GalleryFailure, GalleryLocalPort } from '../src/platform/galleryTypes.ts';
import { SyncTransportError } from '../src/platform/syncTransport.ts';
import { createNodeSyncTransport } from './syncNodeTransport.ts';

export const sha256hex = (data: Uint8Array): string => crypto.createHash('sha256').update(data).digest('hex');

const header = (password: string): Uint8Array => {
  const h = new Uint8Array(44);
  h.set(crypto.createHash('sha256').update(password).digest().subarray(0, 16), 0);
  return h;
};

/** 假的加密（見檔案開頭） */
export function fakeEncrypt(plain: Uint8Array, password: string): Uint8Array {
  const out = new Uint8Array(plain.length + 44);
  out.set(header(password), 0);
  out.set(plain, 44);
  return out;
}

export interface FakeGalleryPort extends GalleryLocalPort {
  files: Map<string, Uint8Array>;
  /** 每個動作（照順序）：'upload:<name>'、'download:<name>' 等 */
  calls: string[];
  /** 每次上傳、下載開始前等這個（測排隊順序用）；預設馬上過 */
  gate: (op: 'upload' | 'download', name: string) => Promise<void>;
  /** 手機的網路和空間；null＝不提供 environment（電腦） */
  env: GalleryEnvironment | null;
}

const failure = (code: GalleryErrorCode, message: string = code): GalleryFailure => ({ ok: false, code, message });
const failureOf = (e: unknown): GalleryFailure =>
  e instanceof SyncTransportError ? failure(e.code, e.message) : failure('UNKNOWN', e instanceof Error ? e.message : String(e));

/** 雲端路徑一定是 /LifeSync/gallery/ 底下一層，而且是給 name 的 */
function remoteFor(name: string, remotePath: string) {
  const m = /^\/LifeSync\/gallery\/([^/]+)$/.exec(remotePath);
  if (!m) return null;
  const entry = parseGalleryDirName(m[1]);
  if (entry.kind === 'ignored' || entry.name !== name) return null;
  return entry;
}

export function createFakeGalleryPort(options: { platform?: 'desktop' | 'phone'; files?: Record<string, Uint8Array>; env?: GalleryEnvironment | null } = {}): FakeGalleryPort {
  const port: FakeGalleryPort = {
    platform: options.platform ?? 'desktop',
    files: new Map(Object.entries(options.files ?? {})),
    calls: [],
    gate: async () => {},
    env: options.env ?? null,
    async list() {
      port.calls.push('list');
      return { ok: true, files: [...port.files].map(([name, data]) => ({ name, size: data.length })) };
    },
    async stat(name) {
      const data = port.files.get(name);
      return { ok: true, exists: data !== undefined, size: data?.length ?? null };
    },
    async hash(name) {
      const data = port.files.get(name);
      if (!data) return failure('NOT_FOUND_LOCAL');
      return { ok: true, sha256: sha256hex(data) };
    },
    async upload({ name, remotePath, access }) {
      port.calls.push(`upload:${name}`);
      await port.gate('upload', name);
      const entry = remoteFor(name, remotePath);
      if (!entry) return failure('UNSAFE_NAME');
      const plain = port.files.get(name);
      if (!plain) return failure('NOT_FOUND_LOCAL');
      const transport = createNodeSyncTransport(access.connection);
      try {
        if (entry.kind === 'final') {
          // 照主程序：正式檔先看雲端有沒有
          let size: number | null | undefined;
          try {
            size = (await transport.stat(remotePath)).item.size;
          } catch (e) {
            if (!(e instanceof SyncTransportError && e.code === 'NOT_FOUND')) throw e;
          }
          if (size !== undefined) {
            const hashName = parseContentHashName(name);
            const truncated = hashName !== null && sha256hex(plain).startsWith(hashName.hash16) && size !== null && size < encryptedSize(plain.length);
            if (!truncated) return failure('ALREADY_EXISTS');
          }
        }
        const data = fakeEncrypt(plain, access.masterPassword);
        await transport.put(remotePath, data);
        return { ok: true, encryptedBytes: data.length };
      } catch (e) {
        return failureOf(e);
      }
    },
    async download({ name, remotePath, access, maxBytes }) {
      port.calls.push(`download:${name}`);
      await port.gate('download', name);
      // 下載時存成資料要的名字（D6），雲端檔名可以只差大小寫
      const m = /^\/LifeSync\/gallery\/([^/]+)$/.exec(remotePath);
      const dirEntry = m ? parseGalleryDirName(m[1]) : null;
      if (!dirEntry || dirEntry.kind !== 'final') return failure('UNSAFE_NAME');
      if (port.files.has(name)) return failure('ALREADY_EXISTS_LOCAL');
      const transport = createNodeSyncTransport(access.connection);
      let data: Uint8Array;
      try {
        data = (await transport.get(remotePath, { maxBytes: maxBytes ?? 64 * 1024 * 1024 })).data;
      } catch (e) {
        return failureOf(e);
      }
      const expected = header(access.masterPassword);
      if (data.length < 44 || !expected.every((b, i) => data[i] === b)) return failure('DECRYPT_FAILED');
      if (port.files.has(name)) return failure('ALREADY_EXISTS_LOCAL');
      port.files.set(name, new Uint8Array(data.subarray(44)));
      return { ok: true, size: data.length - 44 };
    },
  };
  if (options.env !== undefined && options.env !== null) {
    port.environment = async () => {
      const env = port.env;
      return env ? { ok: true, ...env } : failure('UNKNOWN');
    };
  }
  return port;
}
