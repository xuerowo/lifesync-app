// 畫面怎麼拿到圖庫圖片（手機版第 5 階段，第 5 階段計畫的 D8、D10、D12）。
//
// - 手機：圖片檔在 App 自己的資料夾（filesDir/gallery/），用 LifeSyncGallery 外掛的 uriFor 查到檔案位置，
//   再用 Capacitor.convertFileSrc 換成 WebView 認得的網址，<img> 直接讀檔（圖片內容不經過 JavaScript）。
//   本機沒有時請圖庫同步下載（ensureLocal），下載完網址加上 ?v=<n>，避免 WebView 拿之前「找不到」的舊結果。
//   查過的結果記在這裡（每張圖一筆，同一張圖在好幾個地方顯示也只查一次）。
// - 電腦（新同步打開時）：IpcImage 照原本用 readImageBase64 讀；讀不到的圖庫圖片請圖庫同步下載後再讀一次。
//   這個檔只提供共用的 ensureGalleryImage（同一張圖同時只問一次）和 watchGalleryPasses（每做完一輪再試）。
// - 電腦新同步沒打開：圖庫同步是 null，IpcImage 完全照原本的方式，這個檔的手機部分不會用到。
//
// 手機的外掛（src/platform/galleryStorePlugin.ts）由另一個工作包做；這裡只認 PhoneGallerySource 介面，
// 手機開機時 phoneSync.ts 的 createPhoneSync 用 setPhoneGallerySource 接上真的外掛（phoneGalleryPort.ts 的 connectPhoneGallerySource）。沒接上之前，手機上的圖庫圖片一律顯示「載入失敗」。

import { useEffect, useMemo, useSyncExternalStore } from 'react';
import { Capacitor } from '@capacitor/core';
import { detectPlatform } from './detect.ts';
import type { PlatformKind } from './detect.ts';
import { currentGallerySync, getGallerySync } from './gallerySyncInstance.ts';
import type { GalleryEnsureResult, GallerySync } from './galleryTypes.ts';
import { galleryNameOf, isAbsoluteImagePath, isSafeGalleryName } from '../shared/galleryNames.ts';
import {
  imagePlaceholderText, imageProblemFromEnsure, isRetryableImageProblem,
} from '../domain/imagePlaceholderText.ts';
import type { ImageProblem } from '../domain/imagePlaceholderText.ts';
import type { DrawnPrize } from '../types/data.ts';

// ── 手機的本機圖庫（開機時接上 LifeSyncGallery 外掛）──────────────────────────────

/** 手機本機圖庫查一張圖（LifeSyncGallery.uriFor 的形狀） */
export interface PhoneGallerySource {
  /**
   * 圖庫裡的 name 在哪裡。
   * exists：有沒有這個檔；size：位元組數（沒有時 0）；uri：檔案位置（file://…，給 Capacitor.convertFileSrc 換成網址）
   */
  uriFor(name: string): Promise<{ exists: boolean; size: number; uri: string }>;
}

let phoneSource: PhoneGallerySource | null = null;

/**
 * 接上（或拿掉）手機的本機圖庫。接上之後，已經顯示在畫面上的圖片全部重新查一次。
 * 手機 App 啟動時由 phoneGalleryPort.ts 的 connectPhoneGallerySource 呼叫（包住 LifeSyncGallery.uriFor）
 */
export function setPhoneGallerySource(source: PhoneGallerySource | null): void {
  phoneSource = source;
  for (const entry of [...entries.values()]) {
    if (entry.listeners.size === 0 && entry.demands.size === 0) {
      entries.delete(entry.name);
      continue;
    }
    void runEntry(entry, entryMode(entry), true);
  }
}

// ── 可以換掉的外部依賴（測試用）────────────────────────────────────────────────

/** 這個檔用到的外部功能 */
export interface GalleryImageEnv {
  /** 已經建好的圖庫同步（不會觸發建立） */
  currentSync: () => GallerySync | null;
  /** 圖庫同步（第一次呼叫時建立；新同步沒開時 null） */
  getSync: () => Promise<GallerySync | null>;
  /** 手機檔案位置 → WebView 的網址 */
  convertFileSrc: (uri: string) => string;
  platform: () => PlatformKind;
}

const defaultEnv: GalleryImageEnv = {
  currentSync: currentGallerySync,
  getSync: getGallerySync,
  convertFileSrc: (uri) => Capacitor.convertFileSrc(uri),
  platform: () => detectPlatform(),
};

let env: GalleryImageEnv = defaultEnv;

/** 現在用的外部功能（IpcImage 也從這裡拿，測試換掉時一起換） */
export const galleryImageEnv = (): GalleryImageEnv => env;

/** 測試用：換掉部分外部功能（不傳就還原），同時清掉所有記住的結果和手機圖庫 */
export function setGalleryImageEnvForTests(over?: Partial<GalleryImageEnv>): void {
  env = over ? { ...defaultEnv, ...over } : defaultEnv;
  entries.clear();
  inflight.clear();
  phoneSource = null;
  watchedSync?.unsubscribe();
  watchedSync = null;
}

// ── 共用：同一張圖同時只問圖庫同步一次 ─────────────────────────────────────────

/** 自動下載的規則：'always' 一律下載；'unmetered' 只在不計流量的網路（Wi-Fi）才自動下載 */
export type AutoDownload = 'always' | 'unmetered';

const inflight = new Map<string, Promise<GalleryEnsureResult>>();

/**
 * 請圖庫同步確保本機有這張圖（同一張圖、同一種規則還在問的時候，回傳同一個結果，不重複問）。
 * 不會丟錯：圖庫同步丟錯時回傳 reason 'error'。
 */
export function ensureGalleryImage(sync: GallerySync, name: string, autoDownload: AutoDownload): Promise<GalleryEnsureResult> {
  const key = `${autoDownload}\u0000${name}`;
  const pending = inflight.get(key);
  if (pending) return pending;
  const p = (async (): Promise<GalleryEnsureResult> => {
    try {
      return await sync.ensureLocal(name, { autoDownload });
    } catch (e) {
      console.error('[galleryImages] 下載圖片失敗:', e);
      return { ok: false, reason: 'error', message: e instanceof Error ? e.message : String(e) };
    }
  })().finally(() => inflight.delete(key));
  inflight.set(key, p);
  return p;
}

/**
 * 圖庫同步每做完一輪（lastPassAt 變了），或本機缺的張數變少（背景下載了幾張）時呼叫 onPass。
 * 用來重試「連上網路後會自動下載」「雲端上還沒有」這類過一陣子可能自己好的圖片。回傳取消訂閱的函式。
 */
export function watchGalleryPasses(sync: GallerySync, onPass: () => void): () => void {
  const keyOf = () => {
    const s = sync.getStatus();
    return `${s.lastPassAt ?? ''}|${s.missingLocal}`;
  };
  let last = keyOf();
  return sync.subscribe(() => {
    const now = keyOf();
    if (now === last) return;
    last = now;
    onPass();
  });
}

// ── 手機：每張圖記一筆 ─────────────────────────────────────────────────────────

/** 手機上一張圖庫圖片現在要怎麼顯示 */
export type GalleryImageView =
  /** 查詢或下載中 */
  | { kind: 'loading' }
  /** 可以顯示了；url 給 <img src> */
  | { kind: 'ready'; url: string }
  /** 顯示不出來：text 是圖片位置上的字；download 有的話是「點一下下載」 */
  | { kind: 'problem'; problem: ImageProblem; text: string; download?: () => void };

interface Entry {
  name: string;
  view: GalleryImageView;
  /** 正在查或下載 */
  busy: boolean;
  /** 查完之後要再用 'always' 查一次（查的途中有人要一律下載） */
  upgrade: boolean;
  /** 這次 App 開著時下載過幾次（網址的 ?v=） */
  version: number;
  /** 正在顯示這張圖的地方要的自動下載規則 */
  demands: Set<{ mode: AutoDownload }>;
  listeners: Set<() => void>;
}

const entries = new Map<string, Entry>();
/** 最多記幾張（沒有在畫面上的才會被丟掉） */
const MAX_ENTRIES = 300;

const LOADING: GalleryImageView = { kind: 'loading' };
const problemView = (problem: ImageProblem, download?: () => void): GalleryImageView =>
  ({ kind: 'problem', problem, text: imagePlaceholderText(problem, 'phone'), ...(download ? { download } : {}) });
const STATIC_FAILED = problemView('failed');
const STATIC_DESKTOP_ONLY = problemView('desktopOnly');

function getEntry(name: string): Entry {
  let entry = entries.get(name);
  if (entry) return entry;
  entry = { name, view: LOADING, busy: false, upgrade: false, version: 0, demands: new Set(), listeners: new Set() };
  entries.set(name, entry);
  if (entries.size > MAX_ENTRIES) {
    // Map 照加入的先後排，先丟最早加入、現在沒在畫面上的
    for (const old of entries.values()) {
      if (entries.size <= MAX_ENTRIES) break;
      if (old !== entry && !old.busy && old.listeners.size === 0 && old.demands.size === 0) entries.delete(old.name);
    }
  }
  return entry;
}

function setView(entry: Entry, view: GalleryImageView) {
  entry.view = view;
  for (const l of [...entry.listeners]) l();
}

const entryMode = (entry: Entry): AutoDownload =>
  [...entry.demands].some((d) => d.mode === 'always') ? 'always' : 'unmetered';

const withVersion = (url: string, version: number) =>
  version > 0 ? `${url}${url.includes('?') ? '&' : '?'}v=${version}` : url;

/**
 * 查一張圖：本機有 → ready；沒有 → 請圖庫同步下載。
 * visible：查的時候先顯示「載入中」（第一次查、用戶點了下載）；背景重試時不閃，維持原本的字。
 */
async function runEntry(entry: Entry, mode: AutoDownload, visible: boolean): Promise<void> {
  if (entry.busy) {
    if (mode === 'always') entry.upgrade = true;
    return;
  }
  entry.busy = true;
  entry.upgrade = false;
  if (visible && entry.view.kind !== 'loading') setView(entry, LOADING);
  try {
    setView(entry, await lookUp(entry, mode, visible));
  } catch (e) {
    console.error('[galleryImages] 查圖片失敗:', e);
    setView(entry, STATIC_FAILED);
  } finally {
    entry.busy = false;
  }
  if (entry.upgrade && entry.view.kind !== 'ready') {
    entry.upgrade = false;
    await runEntry(entry, 'always', true);
  }
}

async function lookUp(entry: Entry, mode: AutoDownload, visible: boolean): Promise<GalleryImageView> {
  const source = phoneSource;
  if (!source) return STATIC_FAILED;
  const found = await source.uriFor(entry.name);
  if (found.exists) return { kind: 'ready', url: withVersion(env.convertFileSrc(found.uri), entry.version) };

  const sync = env.currentSync() ?? (await env.getSync());
  if (!sync) return STATIC_FAILED;
  watchSync(sync);
  // 要下載了：第一次查時本來就在「載入中」；背景重試時維持原本的字，下載完才換
  if (visible && entry.view.kind !== 'loading') setView(entry, LOADING);
  const result = await ensureGalleryImage(sync, entry.name, mode);
  if (!result.ok) {
    const problem = imageProblemFromEnsure(result.reason);
    return problemView(problem, problem === 'tapToDownload' ? () => void downloadGalleryImage(entry.name) : undefined);
  }
  entry.version += 1;
  const after = await source.uriFor(entry.name);
  if (!after.exists) return STATIC_FAILED;
  return { kind: 'ready', url: withVersion(env.convertFileSrc(after.uri), entry.version) };
}

/** 訂閱中的圖庫同步（每做完一輪，重試畫面上顯示不出來的圖） */
let watchedSync: { sync: GallerySync; unsubscribe: () => void } | null = null;

function watchSync(sync: GallerySync) {
  if (watchedSync?.sync === sync) return;
  watchedSync?.unsubscribe();
  watchedSync = { sync, unsubscribe: watchGalleryPasses(sync, retryVisibleProblems) };
}

function retryVisibleProblems() {
  for (const entry of entries.values()) {
    if (entry.busy || entry.listeners.size === 0) continue;
    if (entry.view.kind !== 'problem' || !isRetryableImageProblem(entry.view.problem)) continue;
    void runEntry(entry, entryMode(entry), false);
  }
}

/**
 * 一律下載這張圖（用戶點了「點一下下載」，或 WP10 的「下載這個卡池的 N 張」逐張呼叫）。
 * 畫面上顯示這張圖的地方會跟著變成載入中、再顯示圖片。
 */
export async function downloadGalleryImage(name: string): Promise<void> {
  if (!isSafeGalleryName(name)) return;
  await runEntry(getEntry(name), 'always', true);
}

/** 沒有圖庫圖片時給 useSyncExternalStore 的假訂閱 */
const noSubscribe = () => () => {};

/**
 * 手機上顯示一張圖庫圖片（IpcImage 的手機分支用）。
 * @param ref 資料裡的路徑（'gallery\<檔名>'）；絕對路徑（C:\…）→「這張圖片只在電腦上」；其他形狀 →「載入失敗」
 * @param options.autoDownload 'always'（預設）本機沒有就下載；'unmetered' 用行動數據時不自動下載，顯示「點一下下載」
 */
export function useGalleryImage(
  ref: string | null | undefined,
  options: { autoDownload?: AutoDownload } = {},
): GalleryImageView {
  const mode = options.autoDownload ?? 'always';
  const rawName = galleryNameOf(ref);
  const name = rawName !== null && isSafeGalleryName(rawName) ? rawName : null;
  const entry = name !== null ? getEntry(name) : null;

  const subscribe = useMemo(
    () =>
      entry
        ? (listener: () => void) => {
            entry.listeners.add(listener);
            return () => {
              entry.listeners.delete(listener);
            };
          }
        : noSubscribe,
    [entry],
  );
  const view = useSyncExternalStore(subscribe, () => (entry ? entry.view : STATIC_FAILED));

  useEffect(() => {
    if (!entry) return;
    // 畫面還沒掛上的時候被丟掉了（記太多張）：放回去，其他地方要同一張圖時才會共用這一筆
    if (!entries.has(entry.name)) entries.set(entry.name, entry);
    const demand = { mode };
    entry.demands.add(demand);
    // 第一次查（或之前查到要點一下才下載、現在這裡要一律下載）
    if (entry.view.kind === 'loading' || (mode === 'always' && entry.view.kind === 'problem' && entry.view.problem === 'tapToDownload')) {
      void runEntry(entry, mode, true);
    }
    return () => {
      entry.demands.delete(demand);
    };
  }, [entry, mode]);

  if (!entry) return isAbsoluteImagePath(ref) ? STATIC_DESKTOP_ONLY : STATIC_FAILED;
  return view;
}

// ── 抽卡後先下載抽中的圖（D8）───────────────────────────────────────────────────

/**
 * 抽卡之後，先請圖庫同步下載抽中的圖片獎品（開卡動畫播完時就有圖可以顯示）。
 * 圖庫同步是 null（電腦新同步沒打開、還沒建好）時什麼都不做；不等結果、不丟錯。
 */
export function prefetchDrawnImages(results: ReadonlyArray<{ prize: DrawnPrize } | null | undefined>): void {
  const sync = env.currentSync();
  if (!sync) return;
  const names = new Set<string>();
  for (const r of results) {
    if (r?.prize?.type !== 'image') continue;
    const name = galleryNameOf(r.prize.content);
    if (name !== null && isSafeGalleryName(name)) names.add(name);
  }
  for (const name of names) {
    void ensureGalleryImage(sync, name, 'always').then((result) => {
      // 手機上這張圖已經在畫面上、而且還沒顯示出來：下載好了就重新查
      const entry = entries.get(name);
      if (result.ok && entry && !entry.busy && entry.view.kind !== 'ready') {
        entry.version += 1;
        void runEntry(entry, entryMode(entry), false);
      }
    });
  }
}
