import { describe, it, expect } from 'vitest';
import { SyncSession, SyncSessionError, decideRotation, rotateMeta } from '../src/sync/session.ts';
import type { SyncIdentity } from '../src/sync/session.ts';
import { bootstrapFromCloud, convertLegacy } from '../src/sync/convert.ts';
import { stampChanges } from '../src/sync/diff.ts';
import { createClock } from '../src/sync/hlc.ts';
import { withLocalOnly } from '../src/sync/index.ts';
import { toSharedMeta } from '../src/sync/metaIo.ts';
import { stringifyDataFile } from '../src/sync/size.ts';
import { counterTotal } from '../src/sync/model.ts';
import type { CloudDoc, SyncMetaLocal } from '../src/sync/model.ts';
import { normalizeData } from '../src/shared/defaultData.ts';
import { SYNC_FORMAT_VERSION } from '../src/sync/format.ts';
import type { LifeSyncData } from '../src/types/data.ts';
import { DATA_SET, DEV_A, DEV_B, DEV_C, clockFor, fakeNow, smallData } from './syncFixtures.ts';

/** 轉換好、存過一次的資料檔（JSON 解析後的樣子），和對應的本機身分 */
function convertedFile(data: LifeSyncData = smallData()) {
  const conv = convertLegacy(data, DEV_A, clockFor(DEV_A), { dataSetId: DATA_SET });
  const { session, data: d } = SyncSession.start(conv.content, conv.meta, { now: fakeNow() });
  const { payload } = session.prepareSave(d, 1);
  const file = JSON.parse(stringifyDataFile(payload)) as Record<string, unknown> & { _sync: SyncMetaLocal };
  const identity: SyncIdentity = { deviceId: DEV_A, saveNo: 1 };
  return { file, identity };
}

function load(file: unknown, identity: SyncIdentity | null, ids: string[] = [DEV_B, DEV_C]) {
  const queue = [...ids];
  const r = SyncSession.fromLoaded(file, identity, { now: fakeNow(Date.UTC(2026, 10, 5)), newDeviceId: () => queue.shift() as string });
  if (r.status !== 'active') throw new Error(`預期 active，結果是 ${r.status}`);
  return r;
}

describe('SyncSession.fromLoaded：開檔', () => {
  it('沒有 _sync：還沒轉換，不建立 session', () => {
    const r = SyncSession.fromLoaded({ lotteryTickets: 3 }, null);
    expect(r.status).toBe('unconverted');
    expect(r.session).toBeNull();
    expect(r.data.lotteryTickets).toBe(3);
  });

  it('格式比這版新、或 _sync 認不得：照常讀資料，不建立 session', () => {
    const { file, identity } = convertedFile();
    const tooNew = SyncSession.fromLoaded({ ...file, _sync: { ...file._sync, formatVersion: 99 } }, identity);
    expect(tooNew.status).toBe('formatTooNew');
    expect('_sync' in tooNew.data).toBe(false);
    const broken = SyncSession.fromLoaded({ ...file, _sync: { ...file._sync, stamps: 3 } }, identity);
    expect(broken.status).toBe('invalidMeta');
    if (broken.status === 'invalidMeta') expect(broken.error.code).toBe('SYNC_META_INVALID');
  });

  it('同步資訊是舊格式（1）：開檔時升到這版的格式、要馬上存一次，寫出去的是新格式；其他不變', () => {
    const { file, identity } = convertedFile();
    expect(SYNC_FORMAT_VERSION).toBeGreaterThan(1);
    const r = load({ ...file, _sync: { ...file._sync, formatVersion: 1 } }, identity);
    expect(r.rotation).toBeNull();
    expect(r.loadChanged).toBe(true);
    expect(r.session.head.formatVersion).toBe(SYNC_FORMAT_VERSION);
    expect(r.session.head.stamps).toEqual(file._sync.stamps);
    const { payload, changed } = r.session.prepareSave(r.data, 2);
    expect(changed).toBe(false);
    expect((payload._sync as SyncMetaLocal).formatVersion).toBe(SYNC_FORMAT_VERSION);
  });

  it('start、install 拿到舊格式的同步資訊（例如從還沒更新的裝置的雲端檔開始）也升上來', () => {
    const { file, identity } = convertedFile();
    const { session, data } = load(file, identity);
    const installed = session.install(data, { ...session.head, formatVersion: 1 });
    expect(session.head.formatVersion).toBe(SYNC_FORMAT_VERSION);
    expect((session.prepareSave(installed, 2).payload._sync as SyncMetaLocal).formatVersion).toBe(SYNC_FORMAT_VERSION);
    const begun = SyncSession.start(data, { ...session.head, formatVersion: 1 });
    expect(begun.session.head.formatVersion).toBe(SYNC_FORMAT_VERSION);
    expect(begun.loadChanged).toBe(true);
  });

  it('身分對得上：不換代號；資料不含 _sync；沒有要補蓋的戳記', () => {
    const { file, identity } = convertedFile();
    const r = load(file, identity);
    expect(r.rotation).toBeNull();
    expect(r.loadChanged).toBe(false);
    expect('_sync' in r.data).toBe(false);
    expect(r.session.deviceId).toBe(DEV_A);
    expect(r.session.committedState.seq).toBe(0);
    expect(r.session.committedState.meta.saveNo).toBe(1);
  });

  it('舊版程式改過資料（_sync 原封不動）：開檔時補蓋戳記，刪掉的補上刪除記號', () => {
    const { file, identity } = convertedFile();
    const subTasks = file.subTasks as { id: string; title?: string }[];
    const [first, second] = subTasks;
    const edited = {
      ...file,
      subTasks: subTasks.filter((t) => t !== second).map((t) => (t === first ? { ...t, title: '舊版改的' } : t)),
      lotteryTickets: (file.lotteryTickets as number) + 4,
    };
    const r = load(edited, identity);
    expect(r.loadChanged).toBe(true);
    const head = r.session.head;
    expect(head.stamps[`task:${first.id}`].title).toBe(head.clock);
    expect(head.deleted[`task:${second.id}`]).toEqual({ [DEV_A]: head.clock });
    expect(counterTotal(head.counters['@settings.lotteryTickets'])).toBe(edited.lotteryTickets);
    // 還沒寫進檔案：committed 還是檔案裡的那份
    expect(r.session.committedState.meta.stamps).toEqual(file._sync.stamps);
  });

  it('換裝置代號（A4）：沒有身分檔、代號不同、序號不同、呼叫端要求', () => {
    const { file, identity } = convertedFile();
    const cases: [SyncIdentity | null, string][] = [
      [null, 'noIdentity'],
      [{ deviceId: DEV_C, saveNo: 1 }, 'deviceMismatch'],
      [{ deviceId: DEV_A, saveNo: 2 }, 'saveNoMismatch'],
      [{ deviceId: DEV_A, saveNo: 0 }, 'saveNoMismatch'],
      [{ ...identity, forceRotate: true }, 'forced'],
    ];
    for (const [id, reason] of cases) {
      const r = load(file, id);
      expect(r.rotation).toEqual({ reason, oldDeviceId: DEV_A, newDeviceId: DEV_B });
      expect(r.session.deviceId).toBe(DEV_B);
      expect(r.session.head.retired).toEqual([DEV_A]);
      expect(r.loadChanged).toBe(true);
    }
  });

  it('換代號後：改的是新代號的格子，舊的格子不動；新的戳記比檔案裡的時鐘大', () => {
    const { file } = convertedFile();
    const r = load(file, null);
    const next = r.session.derive(r.data, { ...r.data, lotteryTickets: r.data.lotteryTickets - 1 });
    const saved = r.session.prepareSave(next, 1);
    const cells = saved.payload._sync.counters['@settings.lotteryTickets'].c;
    expect(Object.keys(cells)).toEqual([DEV_B]);
    expect(cells[DEV_B][0]).toBe(-1);
    expect(saved.payload._sync.deviceId).toBe(DEV_B);
    expect(saved.payload._sync.clock > file._sync.clock).toBe(true);
  });

  it('新產生的代號剛好是用過的就再產生一個', () => {
    const { file } = convertedFile();
    const r = load(file, null, [DEV_A, DEV_C]);
    expect(r.rotation?.newDeviceId).toBe(DEV_C);
  });

  it('時鐘從資料檔的 clock 和身分檔的 lastCommittedClock 比較大的接著走（載入舊備份後，新的修改不會輸給自己以前的修改；隨機收斂測試找到的）', () => {
    const { file, identity } = convertedFile();
    // 這台後來跟上一台時鐘超前 200 天的裝置，存過、上傳過；之後資料檔退回到這份舊備份
    const later = createClock({ deviceId: DEV_A, now: fakeNow(Date.UTC(2027, 5, 1)), last: file._sync.clock }).tick();
    const withFloor = load(file, { ...identity, forceRotate: true, lastCommittedClock: later });
    const edited = withFloor.session.derive(withFloor.data, { ...withFloor.data, lotteryTickets: 1 });
    expect(withFloor.session.prepareSave(edited, 2).payload._sync.clock > later).toBe(true);
    // 沒有（或格式不對）時照舊從資料檔的 clock 接著走
    for (const lastCommittedClock of [null, 'not-a-clock']) {
      const r = load(file, { ...identity, forceRotate: true, lastCommittedClock });
      const next = r.session.derive(r.data, { ...r.data, lotteryTickets: 1 });
      const clock = r.session.prepareSave(next, 2).payload._sync.clock;
      expect(clock > file._sync.clock && clock < later).toBe(true);
    }
  });
});

describe('SyncSession：存檔', () => {
  it('payload 是資料加 _sync（含 base 和這次的存檔序號）；寫成檔案再讀回來，身分對得上就沒有變動', () => {
    const { file, identity } = convertedFile();
    const r = load(file, identity);
    const next = r.session.derive(r.data, { ...r.data, rules: [...r.data.rules, { id: 'r-new', content: '新準則' }] });
    const saved = r.session.prepareSave(next, 2);
    expect(saved.changed).toBe(true);
    expect(saved.summary.created).toEqual(['rules:r-new']);
    expect(saved.payload._sync.saveNo).toBe(2);
    expect(saved.payload._sync.base.rules).toBe(next.rules);
    expect(saved.payload.cloudConfig).toBe(next.cloudConfig);
    expect(r.session.commit(saved.seq)).toBe(true);
    const again = load(JSON.parse(stringifyDataFile(saved.payload)), { deviceId: DEV_A, saveNo: 2 });
    expect(again.rotation).toBeNull();
    expect(again.loadChanged).toBe(false);
    expect(again.data).toEqual(normalizeData(next));
  });

  it('A1：不是從 session 的資料改出來的、比已經存過的舊的，都不能存', () => {
    const { file, identity } = convertedFile();
    const { session, data } = load(file, identity);
    const code = (fn: () => unknown) => {
      try {
        fn();
      } catch (err) {
        expect(err).toBeInstanceOf(SyncSessionError);
        return (err as SyncSessionError).code;
      }
      return null;
    };
    expect(code(() => session.prepareSave({ ...data }, 2))).toBe('DATA_NOT_TRACKED');
    const d1 = session.derive(data, { ...data, lotteryTickets: 1 });
    const d2 = session.derive(d1, { ...d1, lotteryTickets: 2 });
    session.prepareSave(d2, 2);
    // 存檔 effect 抓到的舊 data（d1）比已經存的 d2 舊：拿來存會把 2 改回 1
    expect(code(() => session.prepareSave(d1, 3))).toBe('DATA_OLDER_THAN_BASE');
    expect(code(() => session.prepareSave(data, 3))).toBe('DATA_OLDER_THAN_BASE');
    // 同一份再存一次可以（沒有變動）
    expect(session.prepareSave(d2, 3).changed).toBe(false);
    expect(session.isCurrent(d2)).toBe(true);
    expect(session.isCurrent(d1)).toBe(false);
  });

  it('StrictMode 下同一個 prev 改出兩份：兩份都算後代', () => {
    const { file, identity } = convertedFile();
    const { session, data } = load(file, identity);
    const x = session.derive(data, { ...data, lotteryTickets: 5 });
    const y = session.derive(data, { ...data, lotteryTickets: 5 });
    expect(session.prepareSave(y, 2).changed).toBe(true);
    expect(session.isCurrent(x)).toBe(false);
  });

  it('install（同步結果裝進畫面）之後，上一代的資料都不能再存', () => {
    const { file, identity } = convertedFile();
    const { session, data } = load(file, identity);
    const d1 = session.derive(data, { ...data, lotteryTickets: 9 });
    const merged = { ...data, notes: [] };
    const installed = session.install(merged, { ...session.head, clock: session.head.clock });
    expect(() => session.prepareSave(d1, 2)).toThrow(SyncSessionError);
    const d2 = session.derive(installed, { ...installed, lotteryTickets: 9 });
    const saved = session.prepareSave(d2, 2);
    // base 已經是合併結果：筆記清空不算這台刪的（合併時另外處理），只有券數算這台改的
    expect(saved.summary.deleted).toEqual([]);
    expect(saved.summary.counters).toEqual(['@settings.lotteryTickets']);
  });

  it('commit：只接受比目前 committed 新的寫入；被取代、失敗的寫入不動 committed，下一次寫入照樣包含它的變動', () => {
    const { file, identity } = convertedFile();
    const { session, data } = load(file, identity);
    const d1 = session.derive(data, { ...data, lotteryTickets: 100 });
    const s1 = session.prepareSave(d1, 2);
    const d2 = session.derive(d1, { ...d1, rules: [] });
    const s2 = session.prepareSave(d2, 3);
    // s1 寫入失敗（沒有 commit）；s2 成功
    expect(session.commit(s2.seq)).toBe(true);
    expect(session.committedState.meta.saveNo).toBe(3);
    expect(counterTotal(session.committedState.meta.counters['@settings.lotteryTickets'])).toBe(100);
    // s1 後來才回報成功（已經被 s2 取代）：不處理
    expect(session.commit(s1.seq)).toBe(false);
    expect(session.committedState.seq).toBe(s2.seq);
    expect(session.commit(999)).toBe(false);
  });
});

describe('SyncSession.sync：同步的計算＋install（A1、A32）', () => {
  /** 另一台：從這台的資料開始，改了一些東西 */
  function remoteFrom(file: Record<string, unknown> & { _sync: SyncMetaLocal }) {
    const { _sync, ...content } = file;
    const { base: _b, ...shared } = _sync;
    const boot = bootstrapFromCloud([{ ...content, _sync: shared }], DEV_C, { now: fakeNow(Date.UTC(2026, 10, 3)) });
    const clock = createClock({ deviceId: DEV_C, now: fakeNow(Date.UTC(2026, 10, 3)), last: boot.meta.clock });
    const edited = { ...boot.content, lotteryTickets: (boot.content.lotteryTickets || 0) + 4, rules: [] };
    const meta = stampChanges(stampChanges(boot.meta, boot.content, clock).meta, edited, clock).meta;
    return { ...meta.base, _sync: toSharedMeta(meta) } as CloudDoc;
  }

  it('結果裝進畫面後存檔：不用再蓋戳記，寫進檔案的同步資訊就是同步的結果；再同步一次什麼都不變', () => {
    const { file, identity } = convertedFile();
    const { session, data } = load(file, identity);
    const remote = remoteFrom(file);
    const d1 = session.derive(data, { ...data, cloudConfig: { ...data.cloudConfig, url: 'https://example.test' } });
    const headBefore = session.head;
    const r = session.sync(d1, [remote]);
    expect(r.changed).toBe(true);
    // 只算，不改 session 的狀態
    expect(session.head).toBe(headBefore);
    expect(r.content.rules).toEqual([]);
    const installed = session.install(withLocalOnly(r.content, d1) as unknown as LifeSyncData, r.meta);
    expect((installed.cloudConfig as { url: string }).url).toBe('https://example.test');
    expect(installed.lotteryTickets).toBe((data.lotteryTickets || 0) + 4);
    const saved = session.prepareSave(installed, 2);
    expect(saved.changed).toBe(false);
    expect(toSharedMeta(saved.payload._sync)).toEqual({ ...toSharedMeta(r.meta), saveNo: 2 });
    expect(session.sync(installed, [remote]).changed).toBe(false);
  });

  it('要同步的資料不是這一代的最新資料：和 prepareSave 一樣拒絕', () => {
    const { file, identity } = convertedFile();
    const { session, data } = load(file, identity);
    const d1 = session.derive(data, { ...data, lotteryTickets: 1 });
    session.prepareSave(d1, 2);
    expect(() => session.sync(data, [])).toThrow(SyncSessionError);
    expect(() => session.sync({ ...d1 }, [])).toThrow(SyncSessionError);
  });
});

describe('decideRotation、rotateMeta', () => {
  it('decideRotation 的順序：沒有身分檔 → 要求 → 代號 → 序號', () => {
    const meta = { deviceId: DEV_A, saveNo: 3 };
    expect(decideRotation(meta, null)).toBe('noIdentity');
    expect(decideRotation(meta, { deviceId: DEV_B, saveNo: 1, forceRotate: true })).toBe('forced');
    expect(decideRotation(meta, { deviceId: DEV_B, saveNo: 3 })).toBe('deviceMismatch');
    expect(decideRotation(meta, { deviceId: DEV_A, saveNo: 4 })).toBe('saveNoMismatch');
    expect(decideRotation(meta, { deviceId: DEV_A, saveNo: 3 })).toBeNull();
  });

  it('rotateMeta 記下被換掉的代號；用過的代號不能再用', () => {
    const { file } = convertedFile();
    const m1 = rotateMeta(file._sync, DEV_B);
    expect(m1.retired).toEqual([DEV_A]);
    const m2 = rotateMeta(m1, DEV_C);
    expect(m2.retired).toEqual([DEV_A, DEV_B]);
    expect(() => rotateMeta(m2, DEV_A)).toThrow(RangeError);
    expect(() => rotateMeta(m2, 'bad')).toThrow(RangeError);
  });
});
