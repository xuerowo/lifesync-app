// 打包手機正式版（com.lifesync.app）的 APK：npm run android:release
// 1. 檢查簽名設定（預設 %USERPROFILE%\.lifesync-signing\keystore.properties，或環境變數 LIFESYNC_SIGNING_PROPERTIES）
// 2. npm run build:android（建置畫面、複製進 Android 專案）。帶 LIFESYNC_ANDROID_CHANNEL=prod：正式版的畫面
//    不含「鬧鐘紀錄與小測試」（第 6 階段計畫 S12，vite.config.ts）；建好後檢查 dist-android 裡真的沒有那個檔案
// 3. Gradle assembleProdRelease（經過 android-gradle.ts，用上面的簽名設定簽名）
// 4. apksigner verify --print-certs：簽名有效，而且憑證指紋和建立金鑰時記錄的 fingerprint.txt 一樣
// 5. 檢查 App 名稱代號與版本號，複製到 release\android\LifeSync-<版本>.apk，印出 APK 的 SHA-256
import { execFileSync, spawnSync } from 'child_process';
import { createHash } from 'crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { findJavaHome, findSdkDir } from './android-gradle.ts';
import {
  FINGERPRINT_FILE,
  PROD_APPLICATION_ID,
  SIGNING_PROPERTIES_ENV,
  SigningError,
  apksignerCertDigests,
  checkSigningSetup,
  findBuildToolsDir,
  formatFingerprint,
  parseBadging,
  readRecordedFingerprint,
  resolveSigningPropertiesPath,
  versionCodeFor,
} from './android-signing.ts';

/** Gradle 產生的正式版 release APK */
export function gradleReleaseApkPath(projectRoot: string): string {
  return path.join(projectRoot, 'android', 'app', 'build', 'outputs', 'apk', 'prod', 'release', 'app-prod-release.apk');
}

/** 正式版建置時設的環境變數（vite.config.ts 讀它決定畫面要不要包含「鬧鐘紀錄與小測試」） */
export const ANDROID_CHANNEL_ENV = 'LIFESYNC_ANDROID_CHANNEL';

/** 手機畫面建置的輸出資料夾（vite.config.ts 的 ANDROID_OUT_DIR，capacitor.config.ts 的 webDir） */
export function androidWebAssetsDir(projectRoot: string): string {
  return path.join(projectRoot, 'dist-android', 'assets');
}

/**
 * 建好的畫面裡「鬧鐘紀錄與小測試」的檔案（Vite 用元件檔名命名：AlarmTestPanel-<雜湊>.js）。
 * 正式版應該是空的；listFiles 測試時可以換成假的。
 */
export function alarmTestPanelFiles(assetsDir: string, listFiles: (dir: string) => string[] = (dir) => fs.readdirSync(dir)): string[] {
  return listFiles(assetsDir).filter((name) => /^AlarmTestPanel[-.]/.test(name));
}

/** 交給用戶的 APK：release\android\LifeSync-<版本>.apk */
export function releaseApkPath(projectRoot: string, version: string): string {
  return path.join(projectRoot, 'release', 'android', `LifeSync-${version}.apk`);
}

/**
 * 檢查 apksigner verify --print-certs 的結果：要成功，而且只有一個簽名者、憑證指紋等於記錄的那一把。
 * 不合格丟出 SigningError。
 */
export function checkApkSignature(status: number | null, output: string, expectedFingerprint: string): void {
  if (status !== 0) throw new SigningError(`APK 的簽名驗證沒有通過（apksigner）：\n${output.trim()}`);
  const digests = apksignerCertDigests(output);
  if (digests.length !== 1) throw new SigningError(`APK 應該剛好有一個簽名，實際找到 ${digests.length} 個：\n${output.trim()}`);
  if (digests[0] !== expectedFingerprint) {
    throw new SigningError(
      'APK 的簽名憑證和記錄的不一樣，用的不是建立時那一把金鑰：\n' +
        `  APK：${formatFingerprint(digests[0])}\n` +
        `  記錄：${formatFingerprint(expectedFingerprint)}\n` +
        '這個 APK 不能蓋過手機上已經裝的正式版。請確認 keystore.properties 指到正確的 lifesync-release.jks。',
    );
  }
}

/** 檢查 APK 是正式版（不是測試版），版本和 package.json 一致 */
export function checkApkBadging(output: string, version: string): void {
  const badging = parseBadging(output);
  const expectedCode = String(versionCodeFor(version));
  if (badging.name !== PROD_APPLICATION_ID || badging.versionCode !== expectedCode || badging.versionName !== version) {
    throw new SigningError(
      `APK 的內容不對：應該是 ${PROD_APPLICATION_ID}、版本 ${version}（代碼 ${expectedCode}），` +
        `實際是 ${badging.name ?? '?'}、版本 ${badging.versionName ?? '?'}（代碼 ${badging.versionCode ?? '?'}）。`,
    );
  }
}

function sha256File(file: string): string {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex').toUpperCase();
}

/** 執行一個步驟，畫面上看得到它的輸出；失敗就停 */
function runStep(title: string, command: string, args: string[], options: { cwd: string; env?: NodeJS.ProcessEnv; shell?: boolean }): void {
  console.log(`\n=== ${title} ===`);
  const result = spawnSync(command, args, { ...options, stdio: 'inherit' });
  if (result.status !== 0) throw new SigningError(`「${title}」失敗，已停止打包。`);
}

const main = () => {
  const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const isWindows = process.platform === 'win32';

  // 先做所有不花時間的檢查，免得建置了好幾分鐘才發現缺東西
  const propertiesPath = resolveSigningPropertiesPath(process.env);
  const signing = checkSigningSetup(propertiesPath, projectRoot);
  const fingerprintPath = path.join(path.dirname(signing.storeFile), FINGERPRINT_FILE);
  let expectedFingerprint: string | undefined;
  try {
    expectedFingerprint = readRecordedFingerprint(fs.readFileSync(fingerprintPath, 'utf8'));
  } catch {
    expectedFingerprint = undefined;
  }
  if (!expectedFingerprint) {
    throw new SigningError(`找不到記錄的憑證指紋：${fingerprintPath}\n請從備份把 fingerprint.txt 放回金鑰檔旁邊（它是建立金鑰時一起產生的）。`);
  }

  const version: unknown = JSON.parse(fs.readFileSync(path.join(projectRoot, 'package.json'), 'utf8')).version;
  if (typeof version !== 'string') throw new SigningError('package.json 沒有 version。');
  versionCodeFor(version);

  const sdkDir = findSdkDir(process.env);
  if (!sdkDir) throw new SigningError('找不到 Android SDK，請設定 ANDROID_HOME。');
  const buildTools = findBuildToolsDir(sdkDir);
  if (!buildTools) throw new SigningError(`Android SDK（${sdkDir}）裡找不到有 apksigner 的 build-tools，請用 Android Studio 的 SDK Manager 安裝 Android SDK Build-Tools。`);
  const aapt2 = path.join(buildTools, isWindows ? 'aapt2.exe' : 'aapt2');
  const javaHome = findJavaHome(process.env);
  const java = javaHome ? path.join(javaHome, 'bin', isWindows ? 'java.exe' : 'java') : 'java';

  console.log(`版本：${version}（代碼 ${versionCodeFor(version)}）`);
  console.log(`簽名設定：${propertiesPath}`);
  console.log(`應該用的憑證指紋：${formatFingerprint(expectedFingerprint)}`);

  // 舊的 APK 先刪掉，後面驗證的一定是這次做出來的
  const gradleApk = gradleReleaseApkPath(projectRoot);
  fs.rmSync(gradleApk, { force: true });

  runStep('建置畫面（npm run build:android）', 'npm run build:android', [], { cwd: projectRoot, shell: true, env: { ...process.env, [ANDROID_CHANNEL_ENV]: 'prod' } });
  const panelFiles = alarmTestPanelFiles(androidWebAssetsDir(projectRoot));
  if (panelFiles.length > 0) {
    throw new SigningError(`正式版的畫面裡不應該有「鬧鐘紀錄與小測試」，卻找到：${panelFiles.join('、')}\n已停止打包，請檢查 vite.config.ts 有沒有讀到 ${ANDROID_CHANNEL_ENV}=prod。`);
  }
  console.log('檢查過：畫面裡沒有「鬧鐘紀錄與小測試」（正式版不需要）');
  runStep('打包正式版（assembleProdRelease）', process.execPath, [path.join(projectRoot, 'scripts', 'android-gradle.ts'), 'assembleProdRelease'], {
    cwd: projectRoot,
    env: { ...process.env, [SIGNING_PROPERTIES_ENV]: propertiesPath },
  });
  if (!fs.existsSync(gradleApk)) throw new SigningError(`打包完成，但找不到 APK：${gradleApk}`);

  console.log('\n=== 檢查簽名（apksigner）===');
  const verify = spawnSync(java, ['-jar', path.join(buildTools, 'lib', 'apksigner.jar'), 'verify', '--print-certs', '-v', gradleApk], { encoding: 'utf8' });
  const verifyOutput = `${verify.stdout ?? ''}${verify.stderr ?? ''}`;
  checkApkSignature(verify.status, verifyOutput, expectedFingerprint);
  console.log(`簽名有效，憑證指紋相符：${formatFingerprint(expectedFingerprint)}`);

  const badging = execFileSync(aapt2, ['dump', 'badging', gradleApk], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  checkApkBadging(badging, version);
  console.log(`App：${PROD_APPLICATION_ID}，版本 ${version}`);

  const target = releaseApkPath(projectRoot, version);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  if (fs.existsSync(target)) console.log(`（取代原本的 ${target}）`);
  fs.copyFileSync(gradleApk, target);

  console.log('\n完成，正式版 APK：');
  console.log(`  ${target}`);
  console.log(`  SHA-256：${sha256File(target)}`);
};

// 只有直接執行時才跑（測試 import 這個檔案時不跑）
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (e) {
    if (!(e instanceof SigningError)) throw e;
    console.error(`\n${e.message}`);
    process.exit(1);
  }
}
