// 測試用：一台「裝置」＝本機身分檔、資料檔、SyncSession、畫面資料，加上同步引擎（src/sync/engine.ts）。
// 照第 9 部分要做的方式扮演 SyncEngineHost：每次改資料都經過 session.derive、存檔前先加存檔序號（A4）、
// 同步結果只在畫面資料還是 basis 時裝進去（A1、A46）。存檔是立刻、同步完成的（沒有 0.5 秒延遲）。
// 內容都是編的測試資料。
import { createSyncEngine } from '../src/sync/engine.ts';
import type { AdoptRequest, EngineIdentity, LocalState, SyncEngine, SyncEngineHost, SyncEngineOptions } from '../src/sync/engine.ts';
import type { ApplySyncResult } from '../src/sync/applySync.ts';
import { syncContentOf, withLocalOnly } from '../src/sync/index.ts';
import { newDeviceId } from '../src/sync/model.ts';
import type { DeviceId, SyncMetaLocal } from '../src/sync/model.ts';
import { createMemorySavepointStore } from '../src/sync/savepoints.ts';
import type { SavepointLocalStore } from '../src/sync/savepoints.ts';
import type { SyncTransport } from '../src/platform/syncTransport.ts';
import { SyncSession, rotateMeta } from '../src/sync/session.ts';
import type { SyncDeviceIdentity } from '../src/shared/syncIdentity.ts';
import type { LifeSyncData } from '../src/types/data.ts';
import { createNodeSyncTransport } from './syncNodeTransport.ts';
import type { NodeSyncTransport } from './syncNodeTransport.ts';
import { MOCK_PASSWORD, MOCK_USERNAME } from '../scripts/mock-webdav.ts';

/** 測試用主密碼（假的） */
export const TEST_MASTER_PASSWORD = 'test-master-password';

export interface MemoryIdentity extends EngineIdentity {
  value: SyncDeviceIdentity;
  get(): SyncDeviceIdentity;
  bumpSaveNumber(): number;
}

/** 記憶體裡的本機身分檔（同 electron/syncIdentity.ts 的行為） */
export function memoryIdentity(deviceId: DeviceId = newDeviceId()): MemoryIdentity {
  const self: MemoryIdentity = {
    value: { v: 1, deviceId, newSyncEnabled: true, saveNumber: 0, lastCommittedClock: null, lastUploadedHash: null },
    get: () => ({ ...self.value }),
    update(patch: Partial<SyncDeviceIdentity>) {
      self.value = { ...self.value, ...patch };
      return self.value;
    },
    rotate(requested?: DeviceId) {
      const previousDeviceId = self.value.deviceId;
      if (requested !== undefined && requested === previousDeviceId) throw new RangeError('same device id');
      let id = requested ?? newDeviceId();
      while (id === previousDeviceId) id = newDeviceId();
      self.value = { ...self.value, deviceId: id, lastUploadedHash: null };
      return { identity: { ...self.value }, previousDeviceId };
    },
    bumpSaveNumber() {
      self.value = { ...self.value, saveNumber: self.value.saveNumber + 1 };
      return self.value.saveNumber;
    },
  };
  return self;
}

export interface DeviceOptions {
  serverUrl: string;
  /** 一開始的資料（沒有 _sync：還沒轉換） */
  data?: LifeSyncData | Record<string, unknown>;
  /** 從資料檔內容開始（含 _sync），身分檔另外給 */
  fromFile?: { payload: Record<string, unknown>; identity: SyncDeviceIdentity };
  password?: string;
  /** 引擎的時間 */
  now?: () => number;
  /** session 的 HLC 時間 */
  sessionNow?: () => number;
  engine?: Partial<Pick<SyncEngineOptions, 'support' | 'legacyRestorePoints' | 'allowConvert'>>;
  /** adopt 時怎麼回（預設 adopted） */
  adoptAnswer?: () => 'adopted' | 'stale' | 'declined';
  deviceId?: DeviceId;
  /** 引擎改用這個連雲端（例如手機版的 SyncTransport）；transport 欄位照樣是電腦版的，只是引擎不用它 */
  engineTransport?: SyncTransport;
  /** 引擎改用這個本機存檔點存放（例如手機版的）；store 欄位照樣是記憶體版的，只是引擎不用它 */
  savepoints?: SavepointLocalStore;
}

export class TestDevice {
  readonly identity: MemoryIdentity;
  readonly transport: NodeSyncTransport;
  readonly store = createMemorySavepointStore();
  readonly engine: SyncEngine;
  data: Record<string, unknown>;
  session: SyncSession | null = null;
  /** 資料檔目前的內容 */
  disk: Record<string, unknown> | null = null;
  password: string;
  adopts: AdoptRequest[] = [];
  /** 拍過的快照（join 前） */
  snapshots: Record<string, unknown>[] = [];
  adoptAnswer: () => 'adopted' | 'stale' | 'declined';
  /** install 前要做的事（模擬用戶剛好在同步途中改資料） */
  beforeInstall: (() => void) | null = null;
  private readonly sessionNow?: () => number;

  constructor(options: DeviceOptions) {
    this.password = options.password ?? TEST_MASTER_PASSWORD;
    this.sessionNow = options.sessionNow;
    this.adoptAnswer = options.adoptAnswer ?? (() => 'adopted');
    this.transport = createNodeSyncTransport({ url: options.serverUrl, username: MOCK_USERNAME, password: MOCK_PASSWORD });
    if (options.fromFile) {
      this.identity = memoryIdentity(options.fromFile.identity.deviceId);
      this.identity.value = { ...options.fromFile.identity };
      const idn = this.identity.get();
      const loaded = SyncSession.fromLoaded(options.fromFile.payload, { deviceId: idn.deviceId, saveNo: idn.saveNumber }, { now: this.sessionNow });
      if (loaded.status !== 'active') throw new Error(`fromLoaded: ${loaded.status}`);
      if (loaded.rotation) throw new Error('unexpected rotation at load');
      this.session = loaded.session;
      this.data = loaded.data as unknown as Record<string, unknown>;
      this.disk = options.fromFile.payload;
    } else {
      this.identity = memoryIdentity(options.deviceId);
      this.data = (options.data ?? {}) as Record<string, unknown>;
    }
    this.engine = createSyncEngine({
      transport: options.engineTransport ?? this.transport,
      identity: this.identity,
      host: this.host(),
      password: () => this.password,
      now: options.now,
      savepoints: options.savepoints ?? this.store,
      duplicateOptions: { offsetMinutes: -480 },
      ...options.engine,
    });
  }

  get deviceId(): DeviceId {
    return this.session?.deviceId ?? this.identity.value.deviceId;
  }

  /** 畫面上的資料（不含只屬於這台的欄位） */
  content(): Record<string, unknown> {
    return syncContentOf(this.data);
  }

  /** 改資料並立刻存檔 */
  edit(fn: (data: LifeSyncData) => LifeSyncData): void {
    const next = fn(this.data as unknown as LifeSyncData) as unknown as Record<string, unknown>;
    this.data = this.session ? this.session.derive(this.data, next) : next;
    this.save();
  }

  /** 存檔：身分檔先加存檔序號（A4），再寫資料檔，成功就 commit */
  save(): void {
    if (!this.session) {
      this.disk = this.data;
      return;
    }
    const saveNo = this.identity.bumpSaveNumber();
    const prepared = this.session.prepareSave(this.data, saveNo);
    this.disk = prepared.payload;
    this.session.commit(prepared.seq);
    this.identity.update({ lastCommittedClock: prepared.payload._sync.clock });
  }

  /** 開一個新的 session：SyncSession.start 後存一次檔 */
  private startSession(content: Record<string, unknown>, meta: SyncMetaLocal): void {
    const started = SyncSession.start(content, meta, { now: this.sessionNow });
    this.session = started.session;
    this.data = started.data as unknown as Record<string, unknown>;
    this.save();
  }

  private host(): SyncEngineHost {
    return {
      flushSave: async () => {},
      getLocal: (): LocalState =>
        this.session ? { kind: 'active', session: this.session, data: this.data } : { kind: 'unconverted', data: this.data },
      adopt: async (request) => {
        this.adopts.push(request);
        const answer = this.adoptAnswer();
        if (answer !== 'adopted') return answer;
        if (request.basis !== this.data) return 'stale';
        if (request.kind === 'join') this.snapshots.push(this.data);
        if (request.beforeStart) await request.beforeStart();
        this.startSession(request.content, request.meta);
        return 'adopted';
      },
      install: (basis: object, result: ApplySyncResult) => {
        this.beforeInstall?.();
        if (!this.session || this.data !== basis) return false;
        this.data = this.session.install(withLocalOnly(result.content, basis as Record<string, unknown>), result.meta);
        this.save();
        return true;
      },
      rotateSession: (newDeviceId: DeviceId) => {
        if (!this.session) throw new Error('no session');
        this.startSession(this.data, rotateMeta(this.session.head, newDeviceId));
      },
      waitForCommit: async () => this.session?.committedState.meta ?? null,
    };
  }

  /** 把資料檔和身分檔整個複製到另一台（模擬複製了整個使用者資料夾） */
  cloneTo(serverUrl: string, options: Partial<DeviceOptions> = {}): TestDevice {
    if (!this.disk) throw new Error('nothing saved yet');
    return new TestDevice({
      ...options,
      serverUrl,
      password: this.password,
      fromFile: { payload: structuredClone(this.disk), identity: { ...this.identity.value } },
    });
  }
}
