import { describe, it, expect } from 'vitest';
import fc from 'fast-check';
import { localDateFromUtcIso, localDateOf, parseLocalDate } from '../src/domain/dates.ts';

// 日期換算的屬性測試。修過的 bug：週曆用 UTC 日期（台灣早上 8 點前完成的算到前一天）。
// 注意：Windows 上設 TZ 環境變數沒有作用，這裡只在這台電腦的時區（台灣，沒有日光節約時間）跑過，日光節約時間的邊界測不到。

const instantArb = fc.date({ min: new Date(Date.UTC(1990, 0, 1)), max: new Date(Date.UTC(2100, 0, 1)), noInvalidDate: true });
/** 世界上用過的時區差（分鐘，正負號同 getTimezoneOffset） */
const offsetArb = fc.integer({ min: -14 * 60, max: 12 * 60 });

describe('四種時間格式之間的換算', () => {
  it('本機時區：完成時間的本地日期就是這台電腦看到的那一天', () => {
    fc.assert(
      fc.property(instantArb, (d) => {
        expect(localDateFromUtcIso(d.toISOString())).toBe(localDateOf(d));
      }),
      { numRuns: 1000 },
    );
  });

  it('本地日期換成當天午夜再換回來不變；午夜不晚於那一天的任何時刻', () => {
    fc.assert(
      fc.property(instantArb, (d) => {
        const day = localDateOf(d) as string;
        const midnight = parseLocalDate(day) as Date;
        expect(localDateOf(midnight)).toBe(day);
        expect(midnight.getTime()).toBeLessThanOrEqual(d.getTime());
      }),
      { numRuns: 1000 },
    );
  });

  it('時區差越往東，本地日期不會比較早', () => {
    fc.assert(
      fc.property(instantArb, offsetArb, offsetArb, (d, a, b) => {
        const [west, east] = a >= b ? [a, b] : [b, a];
        const iso = d.toISOString();
        expect((localDateFromUtcIso(iso, west) as string) <= (localDateFromUtcIso(iso, east) as string)).toBe(true);
      }),
    );
  });
});
