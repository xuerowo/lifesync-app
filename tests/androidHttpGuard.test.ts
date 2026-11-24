// 連線對象防護（手機同步設計第 8 節）：Android App 的所有對外連線都只能經過
// android/app/src/main/java/com/lifesync/app/webdav/GuardedHttpClient.kt，那裡會擋掉測試版不准連的主機。
// 這個測試確認其他程式沒有自己建立 OkHttp 或其他連線，免得以後有人不小心繞過防護。
import fs from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';
import capacitorConfig from '../capacitor.config.ts';

const projectRoot = path.resolve(import.meta.dirname, '..');
const sourceRoot = path.join(projectRoot, 'android', 'app', 'src', 'main', 'java');
const WRAPPER = path.join(sourceRoot, 'com', 'lifesync', 'app', 'webdav', 'GuardedHttpClient.kt');

/** 只准出現在包裝層的寫法 */
const FORBIDDEN: { name: string; pattern: RegExp }[] = [
  { name: 'OkHttpClient', pattern: /\bOkHttpClient\b/ },
  { name: 'newCall(', pattern: /\bnewCall\s*\(/ },
  { name: 'URLConnection', pattern: /\b(Https?)?URLConnection\b/ },
  { name: 'openConnection(', pattern: /\.openConnection\s*\(/ },
  { name: 'openStream(', pattern: /\.openStream\s*\(/ },
  { name: 'Socket', pattern: /\b(SSL)?Socket\s*\(|\bSocketFactory\b/ },
  { name: 'WebSocket', pattern: /\bWebSocket\b/ },
];

const listSources = (dir: string): string[] =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return listSources(full);
    return /\.(kt|java)$/.test(entry.name) ? [full] : [];
  });

/** 去掉註解，避免說明文字裡提到 OkHttpClient 也被當成違規 */
const stripComments = (source: string) => source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');

describe('Android 的對外連線只在 GuardedHttpClient.kt', () => {
  const sources = listSources(sourceRoot);

  it('找得到包裝層和其他原始碼（避免什麼都沒掃到就通過）', () => {
    expect(sources).toContain(WRAPPER);
    expect(sources.length).toBeGreaterThan(3);
  });

  it('其他檔案沒有建立 OkHttp 或其他連線', () => {
    const violations = sources
      .filter((file) => file !== WRAPPER)
      .flatMap((file) => {
        const code = stripComments(fs.readFileSync(file, 'utf8'));
        return FORBIDDEN.filter(({ pattern }) => pattern.test(code)).map(({ name }) => `${path.relative(projectRoot, file)}: ${name}`);
      });
    expect(violations).toEqual([]);
  });

  it('包裝層只建立一個 OkHttpClient，不跟隨重新導向，並裝上防護', () => {
    const code = stripComments(fs.readFileSync(WRAPPER, 'utf8'));
    expect(code.match(/OkHttpClient\.Builder\(\)/g)).toHaveLength(1);
    expect(code).not.toMatch(/OkHttpClient\(\)/);
    expect(code).not.toMatch(/\.newBuilder\(\)/);
    expect(code).toContain('.followRedirects(false)');
    expect(code).toContain('.followSslRedirects(false)');
    expect(code).toContain('.addInterceptor(GuardInterceptor(allowUserHosts))');
    expect(code.match(/\bnewCall\s*\(/g)).toHaveLength(1);
    // 送出前先檢查
    expect(code).toMatch(/fun execute\(request: HttpRequest\): Response \{\s*checkAllowed\(request\.url, request\.destination\)/);
  });

  it('沒有打開 Capacitor 內建的 HTTP（它會把畫面的 fetch 改走原生連線，繞過防護）', () => {
    const plugins = (capacitorConfig.plugins ?? {}) as Record<string, { enabled?: boolean } | undefined>;
    expect(plugins.CapacitorHttp?.enabled).not.toBe(true);
  });
});
