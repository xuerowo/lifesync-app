// 執行 Android 專案（android/）的 Gradle 指令，例如：
//   node scripts/android-gradle.ts assembleDevDebug   → 建置測試版的 debug APK
// 會先處理兩件這台電腦常見的環境問題，不改系統的環境變數，只影響這一次執行：
// - ANDROID_HOME／ANDROID_SDK_ROOT 的值前後多了引號（"C:\...\Sdk"）時去掉；
//   android/local.properties（不進版控）還沒有時，用找到的 SDK 位置建立。
// - 沒有設 JAVA_HOME 時，改用 Android Studio 內附的 Java（JBR）；PATH 上的新版 Java 不一定被 Gradle 支援。
// 另外，建置測試版時把測試用雲端設定的位置交給 Gradle（見 withTestCloudConfig）；
// 打包正式版 release 時，檢查並交出專案以外的簽名設定（見 android-signing.ts 的 withReleaseSigning）。
import { spawnSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { SYNC_TEST_CONFIG_ENV } from '../electron/newSyncMain.ts';
import { SIGNING_PROPERTIES_ENV, SigningError, withReleaseSigning } from './android-signing.ts';
import { ensureSyncTestConfig } from './dev-sandbox.ts';

/** 環境變數裡的路徑：去掉前後空白與成對的引號；空的回傳 undefined */
export function cleanEnvPath(value: string | undefined): string | undefined {
  if (!value) return undefined;
  let v = value.trim();
  while (v.length >= 2 && ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'")))) {
    v = v.slice(1, -1).trim();
  }
  return v || undefined;
}

/** local.properties 的內容（反斜線、冒號照 Java properties 的規則跳脫，和 Android Studio 寫的一樣） */
export function localPropertiesContent(sdkDir: string): string {
  return `sdk.dir=${sdkDir.replace(/\\/g, '\\\\').replace(/:/g, '\\:')}\n`;
}

/** 讀環境變數，不分大小寫（Windows 上同一個變數在不同的 shell 裡大小寫可能不同，例如 ProgramFiles／PROGRAMFILES） */
export function envValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const key = Object.keys(env).find((k) => k.toLowerCase() === name.toLowerCase());
  return key === undefined ? undefined : env[key];
}

/** 依序找第一個存在的 Android SDK 資料夾 */
export function findSdkDir(env: NodeJS.ProcessEnv, exists: (p: string) => boolean = fs.existsSync): string | undefined {
  const localAppData = envValue(env, 'LOCALAPPDATA');
  const home = envValue(env, 'HOME');
  const candidates = [
    cleanEnvPath(envValue(env, 'ANDROID_HOME')),
    cleanEnvPath(envValue(env, 'ANDROID_SDK_ROOT')),
    localAppData ? path.join(localAppData, 'Android', 'Sdk') : undefined,
    home ? path.join(home, 'Library', 'Android', 'sdk') : undefined,
    home ? path.join(home, 'Android', 'Sdk') : undefined,
  ];
  return candidates.find((p): p is string => !!p && exists(p));
}

/** 沒設 JAVA_HOME 時要用的 Java：Android Studio 內附的 JBR */
export function findJavaHome(env: NodeJS.ProcessEnv, exists: (p: string) => boolean = fs.existsSync): string | undefined {
  const explicit = cleanEnvPath(envValue(env, 'JAVA_HOME'));
  if (explicit) return explicit;
  const programFiles = envValue(env, 'ProgramFiles');
  const candidates = [
    programFiles ? path.join(programFiles, 'Android', 'Android Studio', 'jbr') : undefined,
    '/Applications/Android Studio.app/Contents/jbr/Contents/Home',
    '/opt/android-studio/jbr',
  ];
  return candidates.find((p): p is string => !!p && exists(p));
}

/**
 * 這次的 Gradle 指令會不會建置測試版（dev）：有工作名稱含 `Dev`（assembleDevDebug、testDevDebugUnitTest…），
 * 或沒指定版本、會連測試版一起做的工作（assembleDebug、build、test…）。只做正式版（名稱含 Prod、不含 Dev）的不算。
 * 以 - 開頭的是 Gradle 的選項，不是工作。
 */
export function buildsDevFlavor(args: string[]): boolean {
  const tasks = args.filter((a) => !a.startsWith('-'));
  return tasks.some((t) => t.includes('Dev') || !t.includes('Prod'));
}

/**
 * Gradle 子程序的環境變數加上測試用雲端設定（第 2 階段計畫 D6）：
 * 會建置測試版時，用 ensureSyncTestConfig 拿到（沒有就建立）系統暫存資料夾的 lifesync-sync-test\config.json，
 * 把路徑放進 LIFESYNC_SYNC_TEST_CONFIG，android/app/build.gradle 讀它、檢查後只放進測試版的 BuildConfig。
 * 只做正式版時一律拿掉這個變數（即使外面的 shell 有設），正式版的建置完全碰不到測試設定。
 * 拿不到設定時印警告、照樣建置（測試版的 App 會說建置時沒帶到設定）。
 */
export function withTestCloudConfig(
  env: NodeJS.ProcessEnv,
  args: string[],
  ensureConfig: () => string = ensureSyncTestConfig,
  warn: (message: string) => void = console.warn,
): NodeJS.ProcessEnv {
  const next: NodeJS.ProcessEnv = { ...env };
  for (const key of Object.keys(next)) {
    if (key.toLowerCase() === SYNC_TEST_CONFIG_ENV.toLowerCase()) delete next[key];
  }
  if (!buildsDevFlavor(args)) return next;
  try {
    next[SYNC_TEST_CONFIG_ENV] = ensureConfig();
  } catch (e) {
    warn(`無法準備測試用雲端設定，測試版會沒有內建的雲端設定：${e instanceof Error ? e.message : String(e)}`);
  }
  return next;
}

const main = () => {
  const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const androidDir = path.join(projectRoot, 'android');
  const args = process.argv.slice(2);
  let env: NodeJS.ProcessEnv = withTestCloudConfig(process.env, args);
  if (env[SYNC_TEST_CONFIG_ENV]) console.log(`測試版的測試用雲端設定：${env[SYNC_TEST_CONFIG_ENV]}`);
  try {
    env = withReleaseSigning(env, args, projectRoot);
  } catch (e) {
    if (!(e instanceof SigningError)) throw e;
    console.error(e.message);
    process.exit(1);
  }
  if (env[SIGNING_PROPERTIES_ENV]) console.log(`正式版的簽名設定：${env[SIGNING_PROPERTIES_ENV]}`);

  const sdkDir = findSdkDir(env);
  if (sdkDir) {
    // 換掉原本（可能帶引號）的值；大小寫不同的同名變數也一起拿掉，免得 Gradle 讀到舊的
    for (const key of Object.keys(env)) {
      if (['android_home', 'android_sdk_root'].includes(key.toLowerCase())) delete env[key];
    }
    env.ANDROID_HOME = sdkDir;
    const localProperties = path.join(androidDir, 'local.properties');
    if (!fs.existsSync(localProperties)) {
      fs.writeFileSync(localProperties, localPropertiesContent(sdkDir));
      console.log(`已建立 android/local.properties（SDK：${sdkDir}）`);
    }
  } else {
    console.warn('找不到 Android SDK，請設定 ANDROID_HOME，或在 android/local.properties 寫上 sdk.dir');
  }

  const javaHome = findJavaHome(env);
  if (javaHome) {
    for (const key of Object.keys(env)) {
      if (key.toLowerCase() === 'java_home') delete env[key];
    }
    env.JAVA_HOME = javaHome;
    console.log(`使用 Java：${javaHome}`);
  }

  const isWindows = process.platform === 'win32';
  // 用完整路徑：有些 Windows 設定（NoDefaultCurrentDirectoryInExePath）不會在目前資料夾找指令
  const gradlew = path.join(androidDir, isWindows ? 'gradlew.bat' : 'gradlew');
  // Windows 的 .bat 要經過 shell 才能執行，所以路徑加上引號；參數只有 Gradle 的工作名稱與選項，不含空白
  const result = spawnSync(isWindows ? `"${gradlew}"` : gradlew, args, { cwd: androidDir, env, stdio: 'inherit', shell: isWindows });
  process.exit(result.status ?? 1);
};

// 只有直接執行時才跑（測試 import 這個檔案時不跑）
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
