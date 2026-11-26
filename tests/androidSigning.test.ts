import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  FINGERPRINT_FILE,
  KEYSTORE_FILE,
  PROPERTIES_FILE,
  SigningError,
  apksignerCertDigests,
  certFingerprintFromPem,
  checkSigningSetup,
  findBuildToolsDir,
  fingerprintFileContent,
  formatFingerprint,
  isInsideDir,
  needsReleaseSigning,
  normalizeFingerprint,
  parseBadging,
  parseProperties,
  propertiesContent,
  randomPassword,
  readRecordedFingerprint,
  resolveSigningPropertiesPath,
  signingPropertiesFrom,
  versionCodeFor,
  withReleaseSigning,
} from '../scripts/android-signing.ts';
import { checkKeystoreDir, genkeyArgs, keytoolPath, parseDirArg, resolveKeystoreDir } from '../scripts/android-keystore.ts';
import { checkApkBadging, checkApkSignature, gradleReleaseApkPath, releaseApkPath } from '../scripts/android-release.ts';

const projectRoot = path.resolve(import.meta.dirname, '..');
const read = (...parts: string[]) => fs.readFileSync(path.join(projectRoot, ...parts), 'utf8');

const tempDirs: string[] = [];
function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lifesync-signing-test-'));
  tempDirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/** 在 dir 裡放一組假的簽名檔（金鑰檔的內容不重要，這裡只檢查位置） */
function fakeSigning(dir: string, storeFile = KEYSTORE_FILE): string {
  fs.writeFileSync(path.join(dir, KEYSTORE_FILE), 'not a real keystore');
  const props = path.join(dir, PROPERTIES_FILE);
  fs.writeFileSync(props, propertiesContent({ storeFile, storePassword: 'a'.repeat(32), keyAlias: 'lifesync', keyPassword: 'a'.repeat(32) }));
  return props;
}

describe('版本號（S10）：versionCode = 主×10000 ＋ 次×100 ＋ 修訂', () => {
  it('算法', () => {
    expect(versionCodeFor('1.0.0')).toBe(10000);
    expect(versionCodeFor('2.0.0')).toBe(20000);
    expect(versionCodeFor('2.3.4')).toBe(20304);
    expect(versionCodeFor('2.99.99')).toBe(29999);
    expect(versionCodeFor('10.1.0')).toBe(100100);
  });
  it('新版本的代碼一定比較大', () => {
    const order = ['1.0.0', '1.0.1', '1.0.99', '1.1.0', '1.99.99', '2.0.0'];
    const codes = order.map(versionCodeFor);
    expect([...codes].sort((a, b) => a - b)).toEqual(codes);
    expect(new Set(codes).size).toBe(codes.length);
  });
  it('格式不對或超過 99 時拒絕（不然會撞號）', () => {
    for (const bad of ['1.0', '1.0.0-beta', 'v1.0.0', '', '1.100.0', '1.0.100']) {
      expect(() => versionCodeFor(bad)).toThrow(SigningError);
    }
  });
  it('目前 package.json 的版本算得出代碼', () => {
    const version = JSON.parse(read('package.json')).version;
    // 要比以前寫死的 versionCode 1 大，才能裝在早期的測試版上面
    expect(versionCodeFor(version)).toBeGreaterThan(1);
  });
});

describe('keystore.properties 的讀寫', () => {
  it('寫出去再讀回來一樣；storeFile 以設定檔所在的資料夾為準', () => {
    const text = propertiesContent({ storeFile: KEYSTORE_FILE, storePassword: 'Pw1', keyAlias: 'lifesync', keyPassword: 'Pw2' });
    const props = signingPropertiesFrom(text, path.join('/keys', PROPERTIES_FILE));
    expect(props).toEqual({ storeFile: path.resolve('/keys', KEYSTORE_FILE), storePassword: 'Pw1', keyAlias: 'lifesync', keyPassword: 'Pw2' });
  });
  it('Java properties 的寫法：註解、: 與空白分隔、跳脫、接續行', () => {
    const text = '\uFEFF# 註解\n! 也是註解\n  a = 1\nb:2\nc 3\nd=x\\\n   y\ne=C\\:\\\\keys\\\\k.jks\nf=\\u0041\n';
    expect(parseProperties(text)).toEqual({ a: '1', b: '2', c: '3', d: 'xy', e: 'C:\\keys\\k.jks', f: 'A' });
  });
  it('少欄位時說少了哪些', () => {
    expect(() => signingPropertiesFrom('storeFile=a.jks\nkeyAlias=lifesync\n', '/k/keystore.properties')).toThrow(/storePassword、keyPassword/);
  });
});

describe('簽名檔不可以在專案資料夾裡', () => {
  it('isInsideDir', () => {
    const root = tempDir();
    expect(isInsideDir(root, root)).toBe(true);
    expect(isInsideDir(path.join(root, 'a', 'b.jks'), root)).toBe(true);
    expect(isInsideDir(path.join(root, '..', 'elsewhere'), root)).toBe(false);
    expect(isInsideDir(`${root}-sibling`, root)).toBe(false);
    if (process.platform === 'win32') expect(isInsideDir(path.join(root.toUpperCase(), 'x'), root.toLowerCase())).toBe(true);
  });
  it('透過 junction 指進專案裡的也算', () => {
    const outside = tempDir();
    const project = tempDir();
    const link = path.join(outside, 'link');
    fs.symlinkSync(project, link, 'junction');
    expect(isInsideDir(path.join(link, 'keystore.properties'), project)).toBe(true);
  });
  it('設定檔在專案裡：拒絕', () => {
    const project = tempDir();
    const props = fakeSigning(project);
    expect(() => checkSigningSetup(props, project)).toThrow(/在專案資料夾裡/);
  });
  it('設定檔在外面、但 storeFile 指進專案裡：拒絕', () => {
    const project = tempDir();
    const outside = tempDir();
    fs.writeFileSync(path.join(project, KEYSTORE_FILE), 'x');
    const props = fakeSigning(outside, path.join(project, KEYSTORE_FILE));
    expect(() => checkSigningSetup(props, project)).toThrow(/簽名金鑰檔 .* 在專案資料夾裡/);
  });
  it('都在外面：通過；找不到設定檔或金鑰檔時說怎麼處理', () => {
    const project = tempDir();
    const outside = tempDir();
    const props = fakeSigning(outside);
    expect(checkSigningSetup(props, project).storeFile).toBe(path.join(outside, KEYSTORE_FILE));
    fs.rmSync(path.join(outside, KEYSTORE_FILE));
    expect(() => checkSigningSetup(props, project)).toThrow(/找不到簽名金鑰檔/);
    expect(() => checkSigningSetup(path.join(outside, 'nope.properties'), project)).toThrow(/npm run android:keystore/);
  });
});

describe('android-gradle.ts 只在打包正式版 release 時交出簽名設定', () => {
  it('分得出哪些工作要簽名', () => {
    for (const t of ['assembleProdRelease', ':app:assembleProdRelease', 'bundleProdRelease', 'installProdRelease', 'assembleRelease', 'assemble', 'build', 'bundle']) {
      expect(needsReleaseSigning([t]), t).toBe(true);
    }
    for (const t of ['assembleDevDebug', 'testDevDebugUnitTest', 'assembleProdDebug', 'testProdReleaseUnitTest', 'compileProdReleaseKotlin', 'clean', 'assembleDevRelease', '--stacktrace']) {
      expect(needsReleaseSigning([t]), t).toBe(false);
    }
    expect(needsReleaseSigning([])).toBe(false);
  });
  it('預設位置是 %USERPROFILE%\\.lifesync-signing\\keystore.properties；環境變數可以換', () => {
    expect(resolveSigningPropertiesPath({ USERPROFILE: '/home/me' })).toBe(path.join('/home/me', '.lifesync-signing', 'keystore.properties'));
    expect(resolveSigningPropertiesPath({ USERPROFILE: '/home/me', LIFESYNC_SIGNING_PROPERTIES: '"/k/p.properties"' })).toBe(path.resolve('/k/p.properties'));
    expect(() => resolveSigningPropertiesPath({})).toThrow(SigningError);
  });
  it('要簽名時檢查後放進環境變數', () => {
    const check = vi.fn();
    const env = withReleaseSigning({ USERPROFILE: '/home/me', PATH: '/bin' }, ['assembleProdRelease'], '/project', check);
    const expected = path.join('/home/me', '.lifesync-signing', 'keystore.properties');
    expect(check).toHaveBeenCalledWith(expected, '/project');
    expect(env.LIFESYNC_SIGNING_PROPERTIES).toBe(expected);
    expect(env.PATH).toBe('/bin');
  });
  it('不需要簽名時不檢查，外面殘留的變數也拿掉（測試版碰不到密碼）', () => {
    const check = vi.fn();
    const env = withReleaseSigning({ LIFESYNC_SIGNING_PROPERTIES: '/k', lifesync_signing_properties: '/k2' }, ['assembleDevDebug'], '/project', check);
    expect(check).not.toHaveBeenCalled();
    expect(Object.keys(env).filter((k) => k.toLowerCase() === 'lifesync_signing_properties')).toEqual([]);
  });
  it('檢查不過時丟出錯誤（不會照樣去建置）', () => {
    const project = tempDir();
    const props = fakeSigning(project);
    expect(() => withReleaseSigning({ LIFESYNC_SIGNING_PROPERTIES: props }, ['assembleProdRelease'], project)).toThrow(/在專案資料夾裡/);
  });
  it('main 有接上 withReleaseSigning，失敗就結束、不呼叫 Gradle', () => {
    const src = read('scripts', 'android-gradle.ts');
    expect(src).toMatch(/env = withReleaseSigning\(env, args, projectRoot\)/);
    const signingAt = src.indexOf('withReleaseSigning(env');
    expect(signingAt).toBeGreaterThan(0);
    expect(src.indexOf('process.exit(1)', signingAt)).toBeLessThan(src.indexOf('spawnSync(', signingAt));
  });
});

describe('android/app/build.gradle 的版本與簽名', () => {
  const gradle = read('android', 'app', 'build.gradle').replace(/^\s*\/\/.*$/gm, '');

  it('版本號從 package.json 讀，算法和 versionCodeFor 一樣', () => {
    expect(gradle).toContain("rootProject.file('../package.json')");
    expect(gradle).toContain('major * 10000 + minor * 100 + patch');
    expect(gradle).toContain('versionCode appVersion.code');
    expect(gradle).toContain('versionName appVersion.name');
    expect(gradle).not.toMatch(/versionCode\s+\d/);
    expect(gradle).not.toMatch(/versionName\s+"/);
    expect(gradle).toContain('if (minor > 99 || patch > 99)');
  });

  it('只有 LIFESYNC_SIGNING_PROPERTIES 有設時才建立 release 簽名設定', () => {
    expect(gradle).toContain("def SIGNING_PROPERTIES_ENV = 'LIFESYNC_SIGNING_PROPERTIES'");
    expect(gradle).toContain('System.getenv(SIGNING_PROPERTIES_ENV)');
    expect(gradle).toMatch(/signingConfigs \{\s*if \(releaseSigning\) \{\s*release \{/);
    // 只在 prod 用，而且只有拿到設定時
    expect(gradle.match(/signingConfig signingConfigs\.release/g)).toHaveLength(1);
    const prod = gradle.slice(gradle.indexOf('prod {'), gradle.indexOf('buildTypes {'));
    expect(prod).toContain('if (releaseSigning) signingConfig signingConfigs.release');
    const dev = gradle.slice(gradle.indexOf('dev {'), gradle.indexOf('prod {'));
    expect(dev).not.toContain('signingConfig');
    // buildTypes 不指定簽名（debug 保持 Android 內建的 debug 金鑰）
    const buildTypes = gradle.slice(gradle.indexOf('buildTypes {'));
    expect(buildTypes.slice(0, buildTypes.indexOf('\n    }\n'))).not.toContain('signingConfig');
  });

  it('沒有簽名設定卻要打包正式版 release 時失敗（不做沒簽名的 APK）', () => {
    expect(gradle).toContain('gradle.taskGraph.whenReady');
    expect(gradle).toContain("it.name ==~ /(package|sign)ProdRelease(Bundle|UniversalApk)?/");
    expect(gradle).toMatch(/if \(packagesProdRelease && releaseSigning == null\) \{\s*throw new GradleException\(/);
    expect(gradle).toContain('無法打包手機正式版');
  });

  it('不壓縮、不混淆（S14）', () => {
    expect(gradle).toMatch(/release \{[^}]*minifyEnabled false/);
    expect(gradle).not.toMatch(/minifyEnabled true/);
  });
});

describe('android-keystore.ts', () => {
  it('資料夾：--dir，其次 LIFESYNC_SIGNING_DIR，最後預設', () => {
    expect(resolveKeystoreDir(['--dir', '/a'], { LIFESYNC_SIGNING_DIR: '/b', USERPROFILE: '/home' })).toBe(path.resolve('/a'));
    expect(resolveKeystoreDir(['--dir=/a'], {})).toBe(path.resolve('/a'));
    expect(resolveKeystoreDir([], { LIFESYNC_SIGNING_DIR: '/b', USERPROFILE: '/home' })).toBe(path.resolve('/b'));
    expect(resolveKeystoreDir([], { USERPROFILE: '/home' })).toBe(path.resolve('/home', '.lifesync-signing'));
    expect(() => parseDirArg(['--dir'])).toThrow(SigningError);
    expect(() => parseDirArg(['--force'])).toThrow(/看不懂的參數/);
  });
  it('不覆蓋已經有的檔案、不放在專案裡', () => {
    const project = tempDir();
    const outside = tempDir();
    expect(() => checkKeystoreDir(path.join(project, 'keys'), project)).toThrow(/專案資料夾/);
    expect(() => checkKeystoreDir(outside, project)).not.toThrow();
    for (const file of [KEYSTORE_FILE, PROPERTIES_FILE, FINGERPRINT_FILE]) {
      const dir = tempDir();
      fs.writeFileSync(path.join(dir, file), '');
      expect(() => checkKeystoreDir(dir, project), file).toThrow(/不會覆蓋/);
    }
  });
  it('keytool 參數：RSA 4096、別名 lifesync、36500 天、不含個人資料、密碼不放命令列', () => {
    const args = genkeyArgs('/k/lifesync-release.jks');
    const value = (flag: string) => args[args.indexOf(flag) + 1];
    expect(value('-keyalg')).toBe('RSA');
    expect(value('-keysize')).toBe('4096');
    expect(value('-alias')).toBe('lifesync');
    expect(value('-validity')).toBe('36500');
    expect(value('-dname')).toBe('CN=LifeSync');
    expect(value('-storepass:env')).toMatch(/^[A-Z_]+$/);
    expect(value('-keypass:env')).toBe(value('-storepass:env'));
    expect(args).not.toContain('-storepass');
  });
  it('keytool 用 android-gradle.ts 找到的同一個 Java', () => {
    const exe = process.platform === 'win32' ? 'keytool.exe' : 'keytool';
    expect(keytoolPath({ JAVA_HOME: '/jdk' }, (p) => p === path.join('/jdk', 'bin', exe))).toBe(path.join('/jdk', 'bin', exe));
    expect(() => keytoolPath({}, () => false)).toThrow(/找不到 keytool/);
  });
  it('隨機密碼：32 個英數字，每次不同', () => {
    const a = randomPassword(32);
    expect(a).toMatch(/^[A-Za-z0-9]{32}$/);
    expect(randomPassword(32)).not.toBe(a);
    // 丟掉 248 以上的位元組，不讓前面幾個字元比較常出現
    let calls = 0;
    const biased = (n: number) => {
      calls++;
      return Buffer.alloc(n, calls === 1 ? 250 : 0);
    };
    expect(randomPassword(4, biased)).toBe('AAAA');
    expect(calls).toBe(2);
  });
});

describe('憑證指紋', () => {
  it('PEM 憑證的 SHA-256 = DER 位元組的 SHA-256', () => {
    const der = crypto.randomBytes(300);
    const pem = `-----BEGIN CERTIFICATE-----\n${der.toString('base64').replace(/.{64}/g, '$&\n')}\n-----END CERTIFICATE-----\n`;
    expect(certFingerprintFromPem(pem)).toBe(crypto.createHash('sha256').update(der).digest('hex').toUpperCase());
    expect(() => certFingerprintFromPem('nothing')).toThrow(SigningError);
  });
  it('fingerprint.txt 寫出去讀得回來；格式不同也認得', () => {
    const hex = 'AB'.repeat(32);
    expect(readRecordedFingerprint(fingerprintFileContent(hex, new Date('2026-11-25T00:00:00Z')))).toBe(hex);
    expect(formatFingerprint(hex)).toBe(Array(32).fill('AB').join(':'));
    expect(normalizeFingerprint('ab:'.repeat(31) + 'ab')).toBe(hex);
    expect(normalizeFingerprint('ABCD')).toBeUndefined();
    expect(readRecordedFingerprint('沒有指紋')).toBeUndefined();
  });
});

describe('android-release.ts 的檢查', () => {
  const fp = 'C0FFEE'.repeat(10) + 'C0FE';
  const okOutput = `Verifies\nVerified using v1 scheme (JAR signing): false\nVerified using v2 scheme (APK Signature Scheme v2): true\nNumber of signers: 1\nSigner #1 certificate DN: CN=LifeSync\nSigner #1 certificate SHA-256 digest: ${fp.toLowerCase()}\nSigner #1 certificate SHA-1 digest: ${'1'.repeat(40)}\n`;

  it('讀 apksigner 的輸出', () => {
    expect(apksignerCertDigests(okOutput)).toEqual([fp]);
  });
  it('簽名有效、只有一個、指紋相符才通過', () => {
    expect(() => checkApkSignature(0, okOutput, fp)).not.toThrow();
    expect(() => checkApkSignature(1, okOutput, fp)).toThrow(/驗證沒有通過/);
    expect(() => checkApkSignature(0, okOutput, 'AB'.repeat(32))).toThrow(/不是建立時那一把金鑰/);
    expect(() => checkApkSignature(0, 'Verifies\n', fp)).toThrow(/實際找到 0 個/);
    const two = `${okOutput}Signer #2 certificate SHA-256 digest: ${fp}\n`;
    expect(() => checkApkSignature(0, two, fp)).toThrow(/實際找到 2 個/);
  });
  it('APK 必須是正式版、版本和 package.json 一致', () => {
    const badging = (name: string, code: string, ver: string) => `package: name='${name}' versionCode='${code}' versionName='${ver}' platformBuildVersionName='16'\nsdkVersion:'24'\n`;
    expect(parseBadging(badging('com.lifesync.app', '20000', '2.0.0'))).toEqual({ name: 'com.lifesync.app', versionCode: '20000', versionName: '2.0.0' });
    expect(() => checkApkBadging(badging('com.lifesync.app', '20000', '2.0.0'), '2.0.0')).not.toThrow();
    expect(() => checkApkBadging(badging('com.lifesync.app.test', '20000', '2.0.0-test'), '2.0.0')).toThrow(/APK 的內容不對/);
    expect(() => checkApkBadging(badging('com.lifesync.app', '10000', '1.0.0'), '2.0.0')).toThrow(/APK 的內容不對/);
  });
  it('檔案位置', () => {
    expect(gradleReleaseApkPath('/p')).toBe(path.join('/p', 'android', 'app', 'build', 'outputs', 'apk', 'prod', 'release', 'app-prod-release.apk'));
    expect(releaseApkPath('/p', '2.0.0')).toBe(path.join('/p', 'release', 'android', 'LifeSync-2.0.0.apk'));
  });
  it('用最新、有 apksigner 的 build-tools', () => {
    const root = path.join('/sdk', 'build-tools');
    const has = new Set([path.join(root, '9.0.0', 'lib', 'apksigner.jar'), path.join(root, '35.0.0', 'lib', 'apksigner.jar')]);
    expect(findBuildToolsDir('/sdk', () => ['9.0.0', '35.0.0', '36.0.0-rc1'], (p) => has.has(p))).toBe(path.join(root, '35.0.0'));
    expect(findBuildToolsDir('/sdk', () => { throw new Error('ENOENT'); })).toBeUndefined();
  });
  it('流程：build:android → assembleProdRelease（帶簽名設定）→ apksigner 驗證 → 複製 → 印 SHA-256', () => {
    const src = read('scripts', 'android-release.ts');
    const steps = ["'npm run build:android'", "'assembleProdRelease'", "'verify', '--print-certs'", 'checkApkSignature(verify.status', 'checkApkBadging(badging', 'fs.copyFileSync(gradleApk, target)', 'sha256File(target)'];
    const positions = steps.map((s) => src.indexOf(s));
    expect(positions.every((p) => p > 0), JSON.stringify(positions)).toBe(true);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
    expect(src).toContain('[SIGNING_PROPERTIES_ENV]: propertiesPath');
  });
});

describe('npm 指令與 .gitignore', () => {
  it('package.json 有 android:keystore、android:release', () => {
    const scripts = JSON.parse(read('package.json')).scripts;
    expect(scripts['android:keystore']).toBe('node scripts/android-keystore.ts');
    expect(scripts['android:release']).toBe('node scripts/android-release.ts');
    expect(scripts['android:apk']).toBe('npm run build:android && node scripts/android-gradle.ts assembleDevDebug');
  });
  it('金鑰檔和密碼檔不會被提交', () => {
    const lines = read('.gitignore').split(/\r?\n/).map((l) => l.trim());
    for (const pattern of ['*.jks', '*.keystore', 'keystore.properties']) expect(lines).toContain(pattern);
  });
});
