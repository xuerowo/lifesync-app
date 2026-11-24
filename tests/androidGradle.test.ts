import fs from 'fs';
import path from 'path';
import { describe, expect, it, vi } from 'vitest';
import {
  buildsDevFlavor,
  cleanEnvPath,
  envValue,
  findJavaHome,
  findSdkDir,
  localPropertiesContent,
  withTestCloudConfig,
} from '../scripts/android-gradle.ts';

describe('cleanEnvPath', () => {
  it('去掉前後空白與成對的引號', () => {
    expect(cleanEnvPath('"C:\\Users\\me\\Android\\Sdk"')).toBe('C:\\Users\\me\\Android\\Sdk');
    expect(cleanEnvPath("  '/opt/sdk'  ")).toBe('/opt/sdk');
    expect(cleanEnvPath('/opt/sdk')).toBe('/opt/sdk');
  });
  it('空的或只有引號時是 undefined', () => {
    expect(cleanEnvPath(undefined)).toBeUndefined();
    expect(cleanEnvPath('')).toBeUndefined();
    expect(cleanEnvPath('""')).toBeUndefined();
  });
});

describe('localPropertiesContent', () => {
  it('照 Java properties 的規則跳脫反斜線與冒號', () => {
    expect(localPropertiesContent('C:\\Users\\me\\Sdk')).toBe('sdk.dir=C\\:\\\\Users\\\\me\\\\Sdk\n');
    expect(localPropertiesContent('/opt/sdk')).toBe('sdk.dir=/opt/sdk\n');
  });
});

describe('findSdkDir / findJavaHome', () => {
  it('ANDROID_HOME 帶引號也能用', () => {
    expect(findSdkDir({ ANDROID_HOME: '"/sdk"' }, (p) => p === '/sdk')).toBe('/sdk');
  });
  it('ANDROID_HOME 指到不存在的地方時，改找預設位置', () => {
    const fallback = path.join('/local', 'Android', 'Sdk');
    expect(findSdkDir({ ANDROID_HOME: '/nope', LOCALAPPDATA: '/local' }, (p) => p === fallback)).toBe(fallback);
  });
  it('有 JAVA_HOME 就用它，沒有才找 Android Studio 的 JBR', () => {
    expect(findJavaHome({ JAVA_HOME: '"/jdk21"' }, () => false)).toBe('/jdk21');
    const jbr = path.join('/pf', 'Android', 'Android Studio', 'jbr');
    expect(findJavaHome({ ProgramFiles: '/pf' }, (p) => p === jbr)).toBe(jbr);
    expect(findJavaHome({}, () => false)).toBeUndefined();
  });
});

describe('envValue', () => {
  it('不分大小寫', () => {
    expect(envValue({ PROGRAMFILES: '/pf' }, 'ProgramFiles')).toBe('/pf');
    expect(envValue({}, 'ProgramFiles')).toBeUndefined();
  });
  it('findJavaHome 也認得大寫的 PROGRAMFILES', () => {
    const jbr = path.join('/pf', 'Android', 'Android Studio', 'jbr');
    expect(findJavaHome({ PROGRAMFILES: '/pf' }, (p) => p === jbr)).toBe(jbr);
  });
});

describe('測試用雲端設定只交給測試版的建置（第 2 階段計畫 D6）', () => {
  it('分得出哪些 Gradle 指令會建置測試版', () => {
    expect(buildsDevFlavor(['assembleDevDebug'])).toBe(true);
    expect(buildsDevFlavor(['testDevDebugUnitTest'])).toBe(true);
    expect(buildsDevFlavor([':app:installDevDebug', '--stacktrace'])).toBe(true);
    expect(buildsDevFlavor(['assembleProdRelease', 'assembleDevDebug'])).toBe(true);
    // 沒指定版本的工作會連測試版一起做
    expect(buildsDevFlavor(['assembleDebug'])).toBe(true);
    expect(buildsDevFlavor(['assembleProdRelease'])).toBe(false);
    expect(buildsDevFlavor(['assembleProdDebug', 'bundleProdRelease', '--info'])).toBe(false);
    expect(buildsDevFlavor([])).toBe(false);
    expect(buildsDevFlavor(['--version'])).toBe(false);
  });

  it('建置測試版時把設定檔的位置交給 Gradle', () => {
    const ensure = vi.fn(() => '/tmp/lifesync-sync-test/config.json');
    const base = { PATH: '/bin' };
    const env = withTestCloudConfig(base, ['assembleDevDebug'], ensure);
    expect(env.LIFESYNC_SYNC_TEST_CONFIG).toBe('/tmp/lifesync-sync-test/config.json');
    expect(env.PATH).toBe('/bin');
    expect(ensure).toHaveBeenCalledTimes(1);
    expect(base).toEqual({ PATH: '/bin' });
  });

  it('只做正式版時不準備設定，外面殘留的變數也拿掉', () => {
    const ensure = vi.fn(() => '/x');
    const env = withTestCloudConfig({ LIFESYNC_SYNC_TEST_CONFIG: '/old', lifesync_sync_test_config: '/old2', PATH: '/bin' }, ['assembleProdRelease'], ensure);
    expect(ensure).not.toHaveBeenCalled();
    expect(Object.keys(env).filter((k) => k.toLowerCase() === 'lifesync_sync_test_config')).toEqual([]);
    expect(env.PATH).toBe('/bin');
  });

  it('外面設的別的路徑會換成共用的那一份；準備失敗時警告、照樣建置', () => {
    expect(withTestCloudConfig({ LIFESYNC_SYNC_TEST_CONFIG: '/elsewhere' }, ['assembleDevDebug'], () => '/shared').LIFESYNC_SYNC_TEST_CONFIG).toBe('/shared');
    const warn = vi.fn();
    const env = withTestCloudConfig({ LIFESYNC_SYNC_TEST_CONFIG: '/old' }, ['assembleDevDebug'], () => {
      throw new Error('disk full');
    }, warn);
    expect(env.LIFESYNC_SYNC_TEST_CONFIG).toBeUndefined();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('disk full'));
  });
});

describe('android/app/build.gradle 只把 TEST_CLOUD_* 放進測試版', () => {
  const projectRoot = path.resolve(import.meta.dirname, '..');
  // 只去掉整行的註解（程式裡的字串有 http://，不能把行尾 // 之後都當註解）
  const gradle = fs.readFileSync(path.join(projectRoot, 'android', 'app', 'build.gradle'), 'utf8').replace(/^\s*\/\/.*$/gm, '');
  const count = (pattern: RegExp) => gradle.match(new RegExp(pattern.source, 'g'))?.length ?? 0;

  it('測試版用讀到的設定，其他版本一律用空的', () => {
    expect(count(/def cloud = variant\.flavorName == 'dev' \? devTestCloud : EMPTY_TEST_CLOUD/)).toBe(1);
    // devTestCloud 只有定義和上面那一行
    expect(count(/\bdevTestCloud\b/)).toBe(2);
    expect(gradle).toContain("def devTestCloud = readTestCloudConfig()");
    expect(gradle).toContain("def EMPTY_TEST_CLOUD = [url: '', username: '', password: '', masterPassword: '']");
  });

  it('四個欄位各出現一次，而且都取自 cloud', () => {
    const fields = { TEST_CLOUD_URL: 'url', TEST_CLOUD_USERNAME: 'username', TEST_CLOUD_PASSWORD: 'password', TEST_CLOUD_MASTER_PASSWORD: 'masterPassword' };
    expect(count(/TEST_CLOUD_[A-Z_]+/)).toBe(Object.keys(fields).length);
    for (const [name, key] of Object.entries(fields)) {
      expect(gradle).toMatch(new RegExp(`\\b${name}\\s*:\\s*cloud\\.${key}\\b`));
    }
    // 沒有在 productFlavors 之類的地方另外設定
    expect(gradle).not.toMatch(/buildConfigField\s/);
  });

  it('讀 LIFESYNC_SYNC_TEST_CONFIG，嚴格檢查主機、主密碼、字元', () => {
    expect(gradle).toContain("System.getenv('LIFESYNC_SYNC_TEST_CONFIG')");
    expect(gradle).toContain("uri.host in ['127.0.0.1', 'localhost']");
    expect(gradle).toContain('uri.userInfo != null');
    expect(gradle).toContain('==~ /test-[0-9a-f]{24}/');
    expect(gradle).toContain('==~ /[\\x20-\\x7E]+/');
  });

  it('Android 程式只在 CloudConfigPlugin.kt 讀 BuildConfig.TEST_CLOUD_*', () => {
    const javaRoot = path.join(projectRoot, 'android', 'app', 'src', 'main', 'java');
    const list = (dir: string): string[] =>
      fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? list(path.join(dir, e.name)) : [path.join(dir, e.name)]));
    const code = (file: string) => fs.readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    const users = list(javaRoot).filter((file) => /BuildConfig\.TEST_CLOUD_/.test(code(file)));
    expect(users.map((f) => path.basename(f))).toEqual(['CloudConfigPlugin.kt']);
  });
});