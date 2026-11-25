// 手機正式版的簽名與版本號：android-gradle.ts、android-keystore.ts、android-release.ts 共用的規則（第 6 階段計畫 S9、S10）。
// 簽名用的金鑰檔（lifesync-release.jks）和裡面寫著密碼的 keystore.properties 一律放在專案資料夾以外，
// 預設是 %USERPROFILE%\.lifesync-signing\，可用環境變數 LIFESYNC_SIGNING_PROPERTIES 指到別的 keystore.properties。
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { cleanEnvPath, envValue } from './android-gradle.ts';

/** 指到 keystore.properties 的環境變數；android/app/build.gradle 也讀這個名字 */
export const SIGNING_PROPERTIES_ENV = 'LIFESYNC_SIGNING_PROPERTIES';
/** android-keystore.ts 建立金鑰的資料夾（測試用；平常不設，用預設位置） */
export const SIGNING_DIR_ENV = 'LIFESYNC_SIGNING_DIR';
export const SIGNING_DIR_NAME = '.lifesync-signing';
export const KEYSTORE_FILE = 'lifesync-release.jks';
export const PROPERTIES_FILE = 'keystore.properties';
export const FINGERPRINT_FILE = 'fingerprint.txt';
export const KEY_ALIAS = 'lifesync';
/** 正式版的 applicationId（測試版是加上 .test 的另一個 App） */
export const PROD_APPLICATION_ID = 'com.lifesync.app';

/** 會告訴用戶怎麼處理的錯誤：腳本只印訊息、不印程式的錯誤細節 */
export class SigningError extends Error {}

/** 預設的簽名資料夾：%USERPROFILE%\.lifesync-signing（沒有 USERPROFILE 時用 HOME） */
export function defaultSigningDir(env: NodeJS.ProcessEnv): string {
  const home = cleanEnvPath(envValue(env, 'USERPROFILE')) ?? cleanEnvPath(envValue(env, 'HOME'));
  if (!home) throw new SigningError('找不到使用者資料夾（USERPROFILE），不知道簽名金鑰該放哪裡。');
  return path.join(home, SIGNING_DIR_NAME);
}

/** 這次要用的 keystore.properties：LIFESYNC_SIGNING_PROPERTIES，沒設就用預設資料夾裡的 */
export function resolveSigningPropertiesPath(env: NodeJS.ProcessEnv): string {
  const explicit = cleanEnvPath(envValue(env, SIGNING_PROPERTIES_ENV));
  return explicit ? path.resolve(explicit) : path.join(defaultSigningDir(env), PROPERTIES_FILE);
}

/** 把路徑換成真正的位置（跟著捷徑、junction 走）；還不存在的部分接在最近一個存在的上層資料夾後面 */
export function realPath(p: string): string {
  const abs = path.resolve(p);
  const rest: string[] = [];
  let current = abs;
  for (;;) {
    try {
      return path.join(fs.realpathSync.native(current), ...rest);
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return abs;
      rest.unshift(path.basename(current));
      current = parent;
    }
  }
}

/** child 是不是 parent 本身或在它裡面（Windows 不分大小寫；捷徑、junction 會先換成真正的位置） */
export function isInsideDir(child: string, parent: string): boolean {
  const rel = path.relative(realPath(parent), realPath(child));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * 讀 Java properties 格式（Gradle 用 java.util.Properties 讀同一個檔）：
 * # 或 ! 開頭是註解；key 和值之間用 =、: 或空白分開；支援 \ 跳脫與行尾 \ 接續下一行。
 */
export function parseProperties(text: string): Record<string, string> {
  const result: Record<string, string> = {};
  const lines = (text.charCodeAt(0) === 0xfeff ? text.slice(1) : text).split(/\r\n|\r|\n/);
  const endsWithContinuation = (line: string) => (line.match(/\\+$/)?.[0].length ?? 0) % 2 === 1;
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i].replace(/^[ \t\f]+/, '');
    if (line === '' || line.startsWith('#') || line.startsWith('!')) continue;
    while (endsWithContinuation(line) && i + 1 < lines.length) {
      line = line.slice(0, -1) + lines[++i].replace(/^[ \t\f]+/, '');
    }
    if (endsWithContinuation(line)) line = line.slice(0, -1);
    // 找 key 的結尾：第一個沒被跳脫的 =、: 或空白
    let keyEnd = 0;
    while (keyEnd < line.length && !/[=: \t\f]/.test(line[keyEnd])) keyEnd += line[keyEnd] === '\\' ? 2 : 1;
    keyEnd = Math.min(keyEnd, line.length);
    let valueStart = keyEnd;
    while (valueStart < line.length && /[ \t\f]/.test(line[valueStart])) valueStart++;
    if (valueStart < line.length && /[=:]/.test(line[valueStart])) valueStart++;
    while (valueStart < line.length && /[ \t\f]/.test(line[valueStart])) valueStart++;
    result[unescapeProperty(line.slice(0, keyEnd))] = unescapeProperty(line.slice(valueStart));
  }
  return result;
}

function unescapeProperty(s: string): string {
  return s.replace(/\\(u[0-9a-fA-F]{4}|.)/g, (_, c: string) => {
    if (c.length === 5) return String.fromCharCode(parseInt(c.slice(1), 16));
    return ({ t: '\t', n: '\n', r: '\r', f: '\f' } as Record<string, string>)[c] ?? c;
  });
}

/** properties 的值：跳脫反斜線、開頭空白、和換行（產生的密碼只有英數字，這裡是保險） */
function escapePropertyValue(value: string): string {
  return value
    .replace(/\\/g, '\\\\')
    .replace(/\n/g, '\\n')
    .replace(/\r/g, '\\r')
    .replace(/^ /, '\\ ');
}

export interface SigningProperties {
  /** 金鑰檔的完整路徑（keystore.properties 裡的相對路徑以它所在的資料夾為準） */
  storeFile: string;
  storePassword: string;
  keyAlias: string;
  keyPassword: string;
}

const REQUIRED_KEYS = ['storeFile', 'storePassword', 'keyAlias', 'keyPassword'] as const;

/** 檢查 keystore.properties 的內容，回傳四個欄位（storeFile 換成完整路徑） */
export function signingPropertiesFrom(text: string, propertiesPath: string): SigningProperties {
  const raw = parseProperties(text);
  const missing = REQUIRED_KEYS.filter((k) => !raw[k]);
  if (missing.length > 0) throw new SigningError(`簽名設定檔 ${propertiesPath} 少了這些欄位：${missing.join('、')}`);
  return {
    storeFile: path.resolve(path.dirname(path.resolve(propertiesPath)), raw.storeFile),
    storePassword: raw.storePassword,
    keyAlias: raw.keyAlias,
    keyPassword: raw.keyPassword,
  };
}

/** keystore.properties 的內容（storeFile 寫相對路徑：兩個檔一起搬到別的資料夾也能用） */
export function propertiesContent(p: { storeFile: string; storePassword: string; keyAlias: string; keyPassword: string }): string {
  return [
    '# LifeSync 手機正式版的簽名設定（npm run android:keystore 產生）。',
    '# 裡面有密碼：不要給別人看，不要放進專案資料夾，要和 lifesync-release.jks 一起備份到這台電腦以外的地方。',
    `storeFile=${escapePropertyValue(p.storeFile.replace(/\\/g, '/'))}`,
    `storePassword=${escapePropertyValue(p.storePassword)}`,
    `keyAlias=${escapePropertyValue(p.keyAlias)}`,
    `keyPassword=${escapePropertyValue(p.keyPassword)}`,
    '',
  ].join('\n');
}

const IN_PROJECT_HINT = '簽名金鑰和密碼不可以放在專案資料夾裡（容易被一起提交到 GitHub）。請放在專案以外的地方，例如預設的 %USERPROFILE%\\.lifesync-signing\\。';

/**
 * 打包正式版前的檢查：設定檔和金鑰檔都要存在、都不在專案資料夾裡。
 * 不合格就丟出 SigningError（訊息直接給用戶看）。
 */
export function checkSigningSetup(propertiesPath: string, projectRoot: string, readFile: (p: string) => string = (p) => fs.readFileSync(p, 'utf8')): SigningProperties {
  if (isInsideDir(propertiesPath, projectRoot)) throw new SigningError(`簽名設定檔 ${propertiesPath} 在專案資料夾裡。${IN_PROJECT_HINT}`);
  let text: string;
  try {
    text = readFile(propertiesPath);
  } catch {
    throw new SigningError(
      `找不到正式版的簽名設定檔：${propertiesPath}\n` +
        '第一次打包正式版前，要先執行 npm run android:keystore 建立簽名金鑰；' +
        `已經有金鑰（例如從備份拿回來）的話，把備份的檔案放回 ${path.dirname(propertiesPath)}，或用環境變數 ${SIGNING_PROPERTIES_ENV} 指到 keystore.properties。`,
    );
  }
  const props = signingPropertiesFrom(text, propertiesPath);
  if (isInsideDir(props.storeFile, projectRoot)) throw new SigningError(`簽名金鑰檔 ${props.storeFile} 在專案資料夾裡。${IN_PROJECT_HINT}`);
  if (!fs.existsSync(props.storeFile)) throw new SigningError(`找不到簽名金鑰檔：${props.storeFile}（${propertiesPath} 裡的 storeFile 指到這裡）`);
  return props;
}

/** Gradle 工作名稱去掉 :app: 之類的專案路徑 */
function taskName(arg: string): string {
  return arg.split(':').pop() ?? arg;
}

/**
 * 這次的 Gradle 指令會不會打包出正式版的 release（就要簽名）：
 * assembleProdRelease、bundleProdRelease、installProdRelease…，
 * 沒指定版本的 assembleRelease、bundleRelease，以及會把所有版本都打包的 assemble、build、bundle。
 * 只編譯或跑測試的（testProdReleaseUnitTest、compileProdRelease…）不需要。
 */
export function needsReleaseSigning(args: string[]): boolean {
  return args
    .filter((a) => !a.startsWith('-'))
    .map(taskName)
    .some((t) => /^(assemble|bundle|install|package|sign)(Prod)?Release/.test(t) || ['assemble', 'build', 'bundle'].includes(t));
}

/**
 * Gradle 子程序的環境變數加上正式版的簽名設定：
 * 會打包正式版 release 時，找到 keystore.properties、檢查位置後，把完整路徑放進 LIFESYNC_SIGNING_PROPERTIES；
 * 其他時候一律拿掉這個變數（即使外面的 shell 有設），測試版和平常的建置碰不到簽名的密碼。
 */
export function withReleaseSigning(
  env: NodeJS.ProcessEnv,
  args: string[],
  projectRoot: string,
  check: (propertiesPath: string, projectRoot: string) => unknown = checkSigningSetup,
): NodeJS.ProcessEnv {
  const next: NodeJS.ProcessEnv = { ...env };
  for (const key of Object.keys(next)) {
    if (key.toLowerCase() === SIGNING_PROPERTIES_ENV.toLowerCase()) delete next[key];
  }
  if (!needsReleaseSigning(args)) return next;
  const propertiesPath = resolveSigningPropertiesPath(env);
  check(propertiesPath, projectRoot);
  next[SIGNING_PROPERTIES_ENV] = propertiesPath;
  return next;
}

/** 隨機密碼：只用英數字（放進 properties 檔、命令列都不必跳脫），每個字元機率相同 */
export function randomPassword(length = 32, randomBytes: (n: number) => Buffer = crypto.randomBytes): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  const limit = 256 - (256 % alphabet.length); // 248：大於等於它的位元組丟掉，避免某些字元比較常出現
  let out = '';
  while (out.length < length) {
    for (const b of randomBytes(length * 2)) {
      if (b < limit && out.length < length) out += alphabet[b % alphabet.length];
    }
  }
  return out;
}

/** 指紋統一成 64 個大寫十六進位字（去掉冒號、空白）；不是 SHA-256 的長度就回傳 undefined */
export function normalizeFingerprint(value: string): string | undefined {
  const hex = value.replace(/[\s:]/g, '').toUpperCase();
  return /^[0-9A-F]{64}$/.test(hex) ? hex : undefined;
}

/** 顯示用的指紋：AB:CD:EF:… */
export function formatFingerprint(hex: string): string {
  return (hex.toUpperCase().match(/.{2}/g) ?? []).join(':');
}

/** PEM 格式憑證（keytool -exportcert -rfc 的輸出）的 SHA-256 指紋 */
export function certFingerprintFromPem(pem: string): string {
  const match = pem.match(/-----BEGIN CERTIFICATE-----([\s\S]+?)-----END CERTIFICATE-----/);
  if (!match) throw new SigningError('keytool 沒有輸出憑證，算不出指紋。');
  const der = Buffer.from(match[1].replace(/\s+/g, ''), 'base64');
  return crypto.createHash('sha256').update(der).digest('hex').toUpperCase();
}

/** fingerprint.txt 的內容 */
export function fingerprintFileContent(hex: string, createdAt: Date): string {
  return [
    `LifeSync 手機正式版的簽名憑證指紋（${createdAt.toISOString().slice(0, 10)} 建立）。`,
    'npm run android:release 打包後會比對 APK 的簽名是不是這一把。',
    `SHA-256: ${formatFingerprint(hex)}`,
    '',
  ].join('\n');
}

/** 從 fingerprint.txt 讀出記錄的指紋 */
export function readRecordedFingerprint(text: string): string | undefined {
  const line = text.split(/\r?\n/).find((l) => /^\s*SHA-256\s*:/i.test(l));
  return line ? normalizeFingerprint(line.replace(/^\s*SHA-256\s*:/i, '')) : undefined;
}

/** apksigner verify --print-certs 輸出的每個簽名者的憑證 SHA-256（大寫） */
export function apksignerCertDigests(output: string): string[] {
  return [...output.matchAll(/^Signer #\d+ certificate SHA-256 digest:\s*([0-9a-fA-F]{64})\s*$/gm)].map((m) => m[1].toUpperCase());
}

/** aapt2 dump badging 第一行的 package 名稱與版本 */
export function parseBadging(output: string): { name?: string; versionCode?: string; versionName?: string } {
  const line = output.split(/\r?\n/).find((l) => l.startsWith('package:')) ?? '';
  const field = (key: string) => line.match(new RegExp(`\\b${key}='([^']*)'`))?.[1];
  return { name: field('name'), versionCode: field('versionCode'), versionName: field('versionName') };
}

/**
 * Android 的 versionCode：主版號×10000 ＋ 次版號×100 ＋ 修訂號（1.0.0 → 10000，2.0.0 → 20000）。
 * android/app/build.gradle 用同樣的算法從 package.json 算；次版號、修訂號最多 99，超過會和下一個版本撞號。
 */
export function versionCodeFor(version: string): number {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
  if (!match) throw new SigningError(`package.json 的 version 必須是「數字.數字.數字」（例如 2.0.0），現在是：${version}`);
  const [major, minor, patch] = match.slice(1).map(Number);
  if (minor > 99 || patch > 99) throw new SigningError(`版本號的第二、三個數字最多 99（現在是 ${version}），不然手機版的版本代碼會和別的版本撞號。`);
  return major * 10000 + minor * 100 + patch;
}

/** 依版本號排序（36.0.0 比 9.0.0 新） */
function compareVersionsDesc(a: string, b: string): number {
  const pa = a.split(/[.-]/).map((x) => parseInt(x, 10) || 0);
  const pb = b.split(/[.-]/).map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pb[i] ?? 0) - (pa[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

/** Android SDK 裡最新、而且有 apksigner 的 build-tools 資料夾 */
export function findBuildToolsDir(
  sdkDir: string,
  readdir: (p: string) => string[] = (p) => fs.readdirSync(p),
  exists: (p: string) => boolean = fs.existsSync,
): string | undefined {
  const root = path.join(sdkDir, 'build-tools');
  let versions: string[];
  try {
    versions = readdir(root);
  } catch {
    return undefined;
  }
  return versions
    .sort(compareVersionsDesc)
    .map((v) => path.join(root, v))
    .find((dir) => exists(path.join(dir, 'lib', 'apksigner.jar')));
}
