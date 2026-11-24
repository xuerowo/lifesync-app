import { describe, it, expect } from 'vitest';
import {
  ABSURD_FUTURE_MS,
  MAX_HLC_COUNTER,
  ZERO_HLC,
  compareHlc,
  createClock,
  formatHlc,
  hlcDevice,
  hlcMs,
  isAbsurdlyFuture,
  isHlc,
  maxHlc,
  parseHlc,
  type Hlc,
  type HlcParts,
} from '../src/sync/hlc.ts';
import { createRng } from './syncRandom.ts';

const T0 = Date.UTC(2026, 10, 24, 12, 0, 0);

/** 可以手動調的時鐘 */
function manualTime(start = T0) {
  let t = start;
  return { now: () => t, set: (v: number) => (t = v), add: (d: number) => (t += d) };
}

/** 照（毫秒, 計數器, 裝置代號）比 */
const tupleCompare = (a: HlcParts, b: HlcParts) =>
  a.ms !== b.ms ? a.ms - b.ms : a.counter !== b.counter ? a.counter - b.counter : a.deviceId < b.deviceId ? -1 : a.deviceId > b.deviceId ? 1 : 0;

describe('HLC 字串格式', () => {
  it('組成與拆開互為反函式', () => {
    const parts = { ms: T0, counter: 37, deviceId: 'a1b2c3d4e5f6' };
    const h = formatHlc(parts);
    expect(h).toMatch(/^[0-9a-z]{9}-[0-9a-z]{4}-a1b2c3d4e5f6$/);
    expect(parseHlc(h)).toEqual(parts);
    expect(hlcDevice(h)).toBe('a1b2c3d4e5f6');
    expect(hlcMs(h)).toBe(T0);
    expect(isHlc(h)).toBe(true);
  });

  it('格式不對的值認得出來', () => {
    for (const bad of ['', 'abc', '00000000-0000-a', '000000000-000-a', '000000000-0000-A', '000000000_0000-a', 1, null]) {
      expect(isHlc(bad)).toBe(false);
      expect(parseHlc(bad)).toBeNull();
    }
    expect(() => hlcDevice('nope')).toThrow(TypeError);
    expect(() => formatHlc({ ms: -1, counter: 0, deviceId: 'a' })).toThrow(RangeError);
    expect(() => formatHlc({ ms: 0, counter: MAX_HLC_COUNTER + 1, deviceId: 'a' })).toThrow(RangeError);
    expect(() => formatHlc({ ms: 0, counter: 0, deviceId: 'A-B' })).toThrow(RangeError);
  });

  it('ZERO_HLC 比任何真正的值都小', () => {
    expect(isHlc(ZERO_HLC)).toBe(true);
    expect(compareHlc(ZERO_HLC, formatHlc({ ms: 0, counter: 0, deviceId: '0' }))).toBeLessThan(0);
    expect(compareHlc(ZERO_HLC, createClock({ deviceId: 'a', now: () => 0 }).tick())).toBeLessThan(0);
  });

  it('隨機測試：字串排序 == compareHlc 的順序 == （毫秒, 計數器, 裝置）的順序；全序', () => {
    const rng = createRng(42);
    const devices = ['a', 'b', 'ab', 'a1b2c3d4e5f6', '0', 'zz', 'a0'];
    const items: { h: Hlc; p: HlcParts }[] = [];
    for (let i = 0; i < 2000; i++) {
      const p = {
        ms: rng.pick([0, 1, 35, 36, T0, T0 + rng.int(5), 36 ** 9 - 1]),
        counter: rng.pick([0, 1, 35, 36, rng.int(MAX_HLC_COUNTER + 1), MAX_HLC_COUNTER]),
        deviceId: rng.pick(devices),
      };
      items.push({ h: formatHlc(p), p });
    }
    const byString = items.map((x) => x.h).sort();
    const byCompare = [...items].sort((a, b) => compareHlc(a.h, b.h)).map((x) => x.h);
    const byTuple = [...items].sort((a, b) => tupleCompare(a.p, b.p)).map((x) => x.h);
    expect(byCompare).toEqual(byString);
    expect(byTuple).toEqual(byString);
    for (let i = 0; i < 500; i++) {
      const a = rng.pick(items);
      const b = rng.pick(items);
      expect(Math.sign(compareHlc(a.h, b.h)) + Math.sign(compareHlc(b.h, a.h))).toBe(0);
      expect(compareHlc(a.h, b.h) === 0).toBe(a.h === b.h);
      expect(maxHlc(a.h, b.h)).toBe(compareHlc(a.h, b.h) >= 0 ? a.h : b.h);
    }
  });
});

describe('createClock（HLC 時鐘）', () => {
  it('時間往前時用實際時間，計數器歸零', () => {
    const time = manualTime();
    const clock = createClock({ deviceId: 'dev1', now: time.now });
    expect(parseHlc(clock.tick())).toEqual({ ms: T0, counter: 0, deviceId: 'dev1' });
    time.add(5);
    expect(parseHlc(clock.tick())).toEqual({ ms: T0 + 5, counter: 0, deviceId: 'dev1' });
  });

  it('同一毫秒內連續發出，計數器遞增', () => {
    const clock = createClock({ deviceId: 'dev1', now: () => T0 });
    const a = clock.tick();
    const b = clock.tick();
    expect(compareHlc(a, b)).toBeLessThan(0);
    expect(parseHlc(b)?.counter).toBe(1);
  });

  it('電腦時間往回調，發出的值仍然越來越大', () => {
    const time = manualTime();
    const clock = createClock({ deviceId: 'dev1', now: time.now });
    const first = clock.tick();
    time.set(T0 - 3_600_000);
    const second = clock.tick();
    expect(compareHlc(first, second)).toBeLessThan(0);
    expect(hlcMs(second)).toBe(T0);
  });

  it('隨機測試：時間任意跳動（含往回、NaN）時，tick 嚴格遞增', () => {
    const rng = createRng(1);
    const time = manualTime();
    const clock = createClock({ deviceId: 'dev1', now: time.now });
    let prev = ZERO_HLC;
    for (let i = 0; i < 5000; i++) {
      const r = rng.int(10);
      if (r < 4) time.add(rng.int(1000));
      else if (r < 6) time.add(-rng.int(10_000_000));
      else if (r === 6) time.set(NaN);
      else if (r === 7) time.set(T0);
      const next = clock.tick();
      expect(compareHlc(prev, next)).toBeLessThan(0);
      expect(clock.current()).toBe(next);
      prev = next;
    }
  });

  it('observe：一律採用看過的最大值，回傳值比對方和自己之前的都大，之後的 tick 也更大', () => {
    const time = manualTime();
    const clock = createClock({ deviceId: 'aaa', now: time.now });
    const own = clock.tick();
    // 對方超前 1 小時
    const remote = formatHlc({ ms: T0 + 3_600_000, counter: 7, deviceId: 'bbb' });
    const seen = clock.observe(remote);
    expect(parseHlc(seen)).toEqual({ ms: T0 + 3_600_000, counter: 8, deviceId: 'aaa' });
    expect(compareHlc(own, seen)).toBeLessThan(0);
    const after = clock.tick();
    expect(compareHlc(seen, after)).toBeLessThan(0);
    expect(compareHlc(remote, after)).toBeLessThan(0);
  });

  it('observe 各種情況（標準 HLC 規則）', () => {
    const time = manualTime();
    const clock = createClock({ deviceId: 'aaa', now: time.now });
    clock.tick(); // (T0, 0)
    clock.tick(); // (T0, 1)
    // 對方同一毫秒、計數器比較大：max(1, 5) + 1
    expect(parseHlc(clock.observe(formatHlc({ ms: T0, counter: 5, deviceId: 'b' })))).toMatchObject({ ms: T0, counter: 6 });
    // 對方比較舊：自己的計數器加 1
    expect(parseHlc(clock.observe(formatHlc({ ms: T0 - 10, counter: 99, deviceId: 'b' })))).toMatchObject({ ms: T0, counter: 7 });
    // 實際時間比兩邊都新：用實際時間、計數器歸零
    time.add(100);
    expect(parseHlc(clock.observe(formatHlc({ ms: T0 + 50, counter: 3, deviceId: 'b' })))).toMatchObject({ ms: T0 + 100, counter: 0 });
    // 格式不對丟錯，時鐘不變
    const before = clock.current();
    expect(() => clock.observe('garbage')).toThrow(TypeError);
    expect(clock.current()).toBe(before);
  });

  it('沒有「太超前就不採用」：超前 10 年也採用（A3；要不要合併由呼叫端用 isAbsurdlyFuture 決定）', () => {
    const clock = createClock({ deviceId: 'aaa', now: () => T0 });
    const far = formatHlc({ ms: T0 + 10 * ABSURD_FUTURE_MS, counter: 0, deviceId: 'b' });
    clock.observe(far);
    expect(compareHlc(far, clock.tick())).toBeLessThan(0);
  });

  it('隨機測試：多台裝置互相交換，每台發出的值嚴格遞增，且收到之後發出的值比收到的大', () => {
    const rng = createRng(99);
    const devices = ['d0', 'd1', 'd2'].map((id) => {
      let t = T0 + rng.int(100_000) - 50_000;
      return { id, time: { now: () => t, add: (d: number) => (t += d) }, last: ZERO_HLC as Hlc };
    });
    const clocks = devices.map((d) => createClock({ deviceId: d.id, now: d.time.now }));
    const all = new Set<Hlc>();
    for (let i = 0; i < 5000; i++) {
      const k = rng.int(3);
      devices[k].time.add(rng.int(200) - 60);
      let value: Hlc;
      if (rng.chance(0.4)) {
        const from = rng.int(3);
        const remote = devices[from].last;
        value = clocks[k].observe(remote);
        expect(compareHlc(remote, value)).toBeLessThan(0);
      } else {
        value = clocks[k].tick();
      }
      expect(compareHlc(devices[k].last, value)).toBeLessThan(0);
      expect(hlcDevice(value)).toBe(devices[k].id);
      expect(all.has(value)).toBe(false);
      all.add(value);
      devices[k].last = value;
    }
  });

  it('從存下來的時鐘接著走（last），不會發出比它小的值', () => {
    const saved = formatHlc({ ms: T0 + 5000, counter: 3, deviceId: 'old' });
    const clock = createClock({ deviceId: 'new', now: () => T0, last: saved });
    expect(parseHlc(clock.current())).toEqual({ ms: T0 + 5000, counter: 3, deviceId: 'new' });
    expect(compareHlc(saved.replace('-old', '-new'), clock.tick())).toBeLessThan(0);
    expect(() => createClock({ deviceId: 'x', last: 'bad' })).toThrow(TypeError);
  });

  it('計數器用完時毫秒加 1、計數器歸零，仍然遞增', () => {
    const last = formatHlc({ ms: T0, counter: MAX_HLC_COUNTER, deviceId: 'a' });
    const clock = createClock({ deviceId: 'a', now: () => T0, last });
    const next = clock.tick();
    expect(parseHlc(next)).toEqual({ ms: T0 + 1, counter: 0, deviceId: 'a' });
    expect(compareHlc(last, next)).toBeLessThan(0);
    const remote = formatHlc({ ms: T0 + 1, counter: MAX_HLC_COUNTER, deviceId: 'b' });
    expect(parseHlc(clock.observe(remote))).toMatchObject({ ms: T0 + 2, counter: 0 });
  });

  it('裝置代號不合規則時丟錯', () => {
    expect(() => createClock({ deviceId: '' })).toThrow(RangeError);
    expect(() => createClock({ deviceId: 'ABC' })).toThrow(RangeError);
  });
});

describe('isAbsurdlyFuture（時鐘超前一年以上的檔案要擋下來）', () => {
  it('超過一年才算；剛好一年不算；過去的不算；格式不對算', () => {
    const at = (ms: number) => formatHlc({ ms, counter: 0, deviceId: 'b' });
    expect(isAbsurdlyFuture(at(T0 + ABSURD_FUTURE_MS + 1), T0)).toBe(true);
    expect(isAbsurdlyFuture(at(T0 + ABSURD_FUTURE_MS), T0)).toBe(false);
    expect(isAbsurdlyFuture(at(T0 + 25 * 3_600_000), T0)).toBe(false);
    expect(isAbsurdlyFuture(at(0), T0)).toBe(false);
    expect(isAbsurdlyFuture('garbage', T0)).toBe(true);
    expect(isAbsurdlyFuture(at(T0 + 1000), T0, 500)).toBe(true);
  });
});
