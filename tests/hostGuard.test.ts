// src/shared/hostGuard.ts 是 Android ConnectionGuard.kt 的移植。這裡直接讀 Kotlin 測試檔
// （android/app/src/test/java/com/lifesync/app/webdav/ConnectionGuardTest.kt）裡的表格，確認兩邊判斷相同；
// 以後 Kotlin 那邊加了案例，這裡會自動一起測。
import fs from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';
import {
  checkConnection,
  connectHostOf,
  HostNotAllowedError,
  isAllowedTestHost,
  isLoopbackHost,
  parseIpv4,
  writtenHostOf,
} from '../src/shared/hostGuard.ts';

const KOTLIN_TEST = path.resolve(
  import.meta.dirname,
  '..',
  'android',
  'app',
  'src',
  'test',
  'java',
  'com',
  'lifesync',
  'app',
  'webdav',
  'ConnectionGuardTest.kt',
);
const kotlin = fs.readFileSync(KOTLIN_TEST, 'utf8');

/** Kotlin 字串字面值裡的跳脫（表格只用到 \\ 和 \"） */
const unescapeKotlin = (s: string) => s.replace(/\\(.)/g, (_, c: string) => (c === 'n' ? '\n' : c));
const STRING_LITERAL = /"((?:[^"\\]|\\.)*)"/g;
const literalsIn = (code: string) => [...code.matchAll(STRING_LITERAL)].map((m) => unescapeKotlin(m[1]));

/** 某個測試函式本體 */
function functionBody(name: string): string {
  const start = kotlin.indexOf(`fun ${name}(`);
  if (start < 0) throw new Error(`ConnectionGuardTest.kt 裡找不到 ${name}`);
  const next = kotlin.indexOf('@Test', start);
  return kotlin.slice(start, next < 0 ? undefined : next);
}

/** 函式裡接著 .forEach 的 listOf( ... ) 的字串（跳過整行註解；網址裡的 // 不是註解） */
function tableOf(name: string): string[] {
  const body = functionBody(name)
    .split('\n')
    .filter((line) => !line.trim().startsWith('//'))
    .join('\n');
  const match = /listOf\(((?:(?!listOf\()[\s\S])*?)\)\s*\.forEach/.exec(body);
  if (!match) throw new Error(`${name} 裡找不到 listOf(...).forEach`);
  return literalsIn(match[1]);
}

/** Kotlin 的 allowedInTestBuild：測試版（只准測試主機）准不准連 */
const allowedInTestBuild = (url: string) => {
  try {
    checkConnection(url, isAllowedTestHost);
    return true;
  } catch (e) {
    if (!(e instanceof HostNotAllowedError)) throw e;
    return false;
  }
};
/** 電腦版沙盒（只准本機）准不准連 */
const allowedInSandbox = (url: string) => {
  try {
    checkConnection(url, isLoopbackHost);
    return true;
  } catch (e) {
    if (!(e instanceof HostNotAllowedError)) throw e;
    return false;
  }
};

const TABLES: { name: string; allowed: boolean }[] = [
  { name: 'allowsLocalTestHosts', allowed: true },
  { name: 'rejectsPublicHosts', allowed: false },
  { name: 'rejectsUserinfoAndAuthorityTricks', allowed: false },
  { name: 'rejectsLookalikeHostnames', allowed: false },
  { name: 'rejectsNonCanonicalIpv4Forms', allowed: false },
  { name: 'rejectsIpv6', allowed: false },
];

describe('和 Android ConnectionGuardTest.kt 的表格相同', () => {
  for (const { name, allowed } of TABLES) {
    const urls = tableOf(name);

    it(`${name}（${urls.length} 個網址）`, () => {
      expect(urls.length).toBeGreaterThan(3);
      for (const url of urls) expect([url, allowedInTestBuild(url)]).toEqual([url, allowed]);
    });

    it(`${name}：電腦版沙盒只准其中的本機`, () => {
      for (const url of urls) {
        const host = connectHostOf(url);
        const expected = allowed && (host === 'localhost' || host === '127.0.0.1');
        expect([url, allowedInSandbox(url)]).toEqual([url, expected]);
      }
    });
  }

  it('帳號密碼、反斜線、# 這類寫法：真正會連的主機是 evil.com（和 OkHttp 相同）', () => {
    for (const url of tableOf('rejectsUserinfoAndAuthorityTricks')) expect([url, connectHostOf(url)]).toEqual([url, 'evil.com']);
  });

  it('ipv4ParserIsStrict：parseIpv4 一樣嚴格', () => {
    const body = functionBody('ipv4ParserIsStrict');
    expect(body).toContain('assertEquals(listOf(10, 0, 2, 2), ConnectionGuard.parseIpv4("10.0.2.2")');
    expect(parseIpv4('10.0.2.2')).toEqual([10, 0, 2, 2]);
    const rejected = tableOf('ipv4ParserIsStrict');
    expect(rejected.length).toBeGreaterThan(5);
    for (const host of rejected) expect([host, parseIpv4(host)]).toEqual([host, null]);
  });

  // checkDestination(src 或 "網址", "目的地", true/false) 的每一行
  const destinationCases = (name: string) => {
    const body = functionBody(name);
    const src = /val src = "((?:[^"\\]|\\.)*)"/.exec(body)?.[1];
    if (!src) throw new Error(`${name} 裡找不到 val src`);
    return [...body.matchAll(/assert(True|False)\(checkDestination\(src, "((?:[^"\\]|\\.)*)", (true|false)\)\)/g)].map((m) => ({
      src: unescapeKotlin(src),
      destination: unescapeKotlin(m[2]),
      allowUserHosts: m[3] === 'true',
      expected: m[1] === 'True',
    }));
  };

  for (const name of ['destinationMustBeOnTheSameAllowedServer', 'userCloudBuildAllowsAnyHostButStillChecksDestination']) {
    it(`${name}：目的地一定要在同一個伺服器`, () => {
      const cases = destinationCases(name);
      expect(cases.length).toBeGreaterThan(2);
      for (const c of cases) {
        let ok = true;
        try {
          checkConnection(c.src, c.allowUserHosts ? null : isAllowedTestHost, c.destination);
        } catch (e) {
          if (!(e instanceof HostNotAllowedError)) throw e;
          ok = false;
        }
        expect([c, ok]).toEqual([c, c.expected]);
      }
    });
  }

  it('testBuildRejectsEvenIfDestinationLooksLocal', () => {
    expect(() => checkConnection('https://example.com/a', isAllowedTestHost, 'https://example.com/b')).toThrow(HostNotAllowedError);
  });
});

describe('和 Android 不同的地方（電腦版只會更嚴）', () => {
  it('IPv4 對應的 IPv6：OkHttp 轉成 IPv4 後准連，這裡一律不准', () => {
    expect(functionBody('judgesTheHostOkHttpWillActuallyConnectTo')).toContain('assertTrue(allowedInTestBuild("http://[::ffff:a00:202]/"))');
    expect(allowedInTestBuild('http://[::ffff:a00:202]/')).toBe(false);
    expect(allowedInTestBuild('http://[::ffff:10.0.2.2]/')).toBe(false);
    expect(allowedInSandbox('http://[::ffff:127.0.0.1]/')).toBe(false);
  });

  it('全形字、百分比編碼的主機：解析後雖然是 10.0.2.2，寫法不是標準的就不准', () => {
    for (const url of ['http://１０.０.２.２/', 'http://%31%30.0.2.2/', 'http://１２７.０.０.１/']) {
      expect([url, allowedInTestBuild(url), allowedInSandbox(url)]).toEqual([url, false, false]);
    }
    expect(allowedInTestBuild('http://ｅｘａｍｐｌｅ.com/')).toBe(false);
  });
});

describe('電腦版沙盒的規則', () => {
  it('只准 localhost 和 127.0.0.1（不含私人網段、其他 127.*、IPv6 的 ::1）', () => {
    for (const url of ['http://127.0.0.1:8765/', 'http://localhost:8765/x', 'http://LOCALHOST/', ' http://127.0.0.1/ ']) {
      expect([url, allowedInSandbox(url)]).toEqual([url, true]);
    }
    for (const url of [
      'http://10.0.2.2:8765/',
      'http://192.168.1.2/',
      'http://172.16.0.1/',
      'http://127.0.0.2/',
      'http://[::1]/',
      'https://app.koofr.net/dav/Koofr',
      'http://127.0.0.1.nip.io/',
      'ftp://127.0.0.1/',
      'file:///C:/x',
      'not a url',
      '',
    ]) {
      expect([url, allowedInSandbox(url)]).toEqual([url, false]);
    }
  });

  it('非標準寫法的 127.0.0.1（Node 真的會連到本機）也不接受，免得寫法和實際連線對不上', () => {
    for (const url of ['http://2130706433/', 'http://0x7f.0.0.1/', 'http://0177.0.0.1/', 'http://127.1/', 'http://127.0.0.1./']) {
      expect(connectHostOf(url)).toBe('127.0.0.1');
      expect([url, allowedInSandbox(url)]).toEqual([url, false]);
    }
  });

  it('不限主機時（正式版）不檢查寫法，只檢查目的地在同一個伺服器', () => {
    expect(() => checkConnection('https://app.koofr.net/dav/Koofr', null)).not.toThrow();
    expect(() => checkConnection('https://app.koofr.net/dav/Koofr/a', null, 'https://app.koofr.net/dav/Koofr/b')).not.toThrow();
    expect(() => checkConnection('https://app.koofr.net/a', null, 'https://evil.example/b')).toThrow(HostNotAllowedError);
    expect(() => checkConnection('https://app.koofr.net:443/a', null, 'https://app.koofr.net/b')).not.toThrow();
  });

  it('錯誤帶 HOST_NOT_ALLOWED 代號（和 Android 外掛相同）', () => {
    try {
      checkConnection('https://example.com/', isLoopbackHost);
      expect.unreachable();
    } catch (e) {
      expect((e as HostNotAllowedError).code).toBe('HOST_NOT_ALLOWED');
    }
  });

  it('writtenHostOf 只取寫的主機', () => {
    expect(writtenHostOf('http://user:pw@LocalHost:80/x')).toBe('localhost');
    expect(writtenHostOf('http://[::1]:8080/')).toBe('[::1]');
    expect(writtenHostOf('http://evil.com\\@127.0.0.1/')).toBe('evil.com');
    expect(writtenHostOf('http:/127.0.0.1/')).toBeNull();
    expect(writtenHostOf('127.0.0.1')).toBeNull();
  });
});
