// 建立手機正式版的簽名金鑰（第 6 階段計畫 S9）：
//   npm run android:keystore                  → 放在 %USERPROFILE%\.lifesync-signing\
//   npm run android:keystore -- --dir <資料夾>  → 放在指定的資料夾（測試用；也可以用環境變數 LIFESYNC_SIGNING_DIR）
// 產生三個檔：lifesync-release.jks（金鑰）、keystore.properties（隨機密碼，打包時用）、fingerprint.txt（憑證指紋，打包後比對用）。
// 這把金鑰就是正式版 App 的身分：之後的每次更新都要用它簽名，手機才肯直接蓋過去安裝。
// 已經有檔案時一律不覆蓋；資料夾不可以在專案裡。
import { execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { cleanEnvPath, envValue, findJavaHome } from './android-gradle.ts';
import {
  FINGERPRINT_FILE,
  KEY_ALIAS,
  KEYSTORE_FILE,
  PROPERTIES_FILE,
  SIGNING_DIR_ENV,
  SigningError,
  certFingerprintFromPem,
  defaultSigningDir,
  fingerprintFileContent,
  formatFingerprint,
  isInsideDir,
  propertiesContent,
  randomPassword,
} from './android-signing.ts';

/** 傳給 keytool 的密碼放在這個環境變數裡（不放在命令列上，別的程式看不到） */
const PASSWORD_ENV = 'LIFESYNC_KEYTOOL_PASSWORD';

/** 命令列的 --dir <資料夾> 或 --dir=<資料夾>；沒給回傳 undefined */
export function parseDirArg(args: string[]): string | undefined {
  let dir: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--dir') {
      dir = args[++i];
      if (!dir) throw new SigningError('--dir 後面要接資料夾的位置。');
    } else if (arg.startsWith('--dir=')) {
      dir = arg.slice('--dir='.length);
      if (!dir) throw new SigningError('--dir= 後面要接資料夾的位置。');
    } else {
      throw new SigningError(`看不懂的參數：${arg}（只接受 --dir <資料夾>）`);
    }
  }
  return dir;
}

/** 金鑰要放的資料夾：--dir，其次 LIFESYNC_SIGNING_DIR，都沒有就用 %USERPROFILE%\.lifesync-signing */
export function resolveKeystoreDir(args: string[], env: NodeJS.ProcessEnv): string {
  const fromArg = parseDirArg(args);
  const fromEnv = cleanEnvPath(envValue(env, SIGNING_DIR_ENV));
  return path.resolve(fromArg ?? fromEnv ?? defaultSigningDir(env));
}

/** 建立前的檢查：不在專案裡、三個檔都還不存在 */
export function checkKeystoreDir(dir: string, projectRoot: string, exists: (p: string) => boolean = fs.existsSync): void {
  if (isInsideDir(dir, projectRoot)) {
    throw new SigningError(`簽名金鑰不可以放在專案資料夾裡（${dir}），容易被一起提交到 GitHub。請換一個專案以外的資料夾。`);
  }
  const existing = [KEYSTORE_FILE, PROPERTIES_FILE, FINGERPRINT_FILE].filter((f) => exists(path.join(dir, f)));
  if (existing.length > 0) {
    throw new SigningError(
      `${dir} 裡已經有 ${existing.join('、')}，不會覆蓋。\n` +
        '已經建立過的金鑰請繼續用同一把（換金鑰的話，手機上的正式版就沒辦法直接更新）。真的要重建，請先自己把舊檔案移走並確定有備份。',
    );
  }
}

/** keytool 的完整路徑：和 android-gradle.ts 用同一個 Java（JAVA_HOME，沒有就用 Android Studio 內附的 JBR） */
export function keytoolPath(env: NodeJS.ProcessEnv, exists: (p: string) => boolean = fs.existsSync): string {
  const javaHome = findJavaHome(env, exists);
  const exe = path.join(javaHome ?? '', 'bin', process.platform === 'win32' ? 'keytool.exe' : 'keytool');
  if (!javaHome || !exists(exe)) {
    throw new SigningError('找不到 keytool（Java 內附的金鑰工具）。請安裝 Android Studio，或把 JAVA_HOME 設成 Java 21 的資料夾。');
  }
  return exe;
}

/** 建立金鑰用的 keytool 參數（RSA 4096、別名 lifesync、有效 36500 天；憑證上只寫 CN=LifeSync，不放個人資料） */
export function genkeyArgs(keystorePath: string): string[] {
  return [
    '-J-Duser.language=en',
    '-genkeypair',
    '-keystore', keystorePath,
    '-storetype', 'PKCS12',
    '-alias', KEY_ALIAS,
    '-keyalg', 'RSA',
    '-keysize', '4096',
    '-sigalg', 'SHA256withRSA',
    '-validity', '36500',
    '-dname', 'CN=LifeSync',
    '-storepass:env', PASSWORD_ENV,
    '-keypass:env', PASSWORD_ENV,
    '-noprompt',
  ];
}

const main = () => {
  const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const dir = resolveKeystoreDir(process.argv.slice(2), process.env);
  checkKeystoreDir(dir, projectRoot);
  const keytool = keytoolPath(process.env);

  const keystorePath = path.join(dir, KEYSTORE_FILE);
  const propertiesPath = path.join(dir, PROPERTIES_FILE);
  const fingerprintPath = path.join(dir, FINGERPRINT_FILE);
  // PKCS12 格式的金鑰檔只有一組密碼：金鑰本身的密碼一定和金鑰檔的相同，所以兩欄寫同一個
  const password = randomPassword(32);
  const keytoolEnv = { ...process.env, [PASSWORD_ENV]: password };

  fs.mkdirSync(dir, { recursive: true });
  const created: string[] = [];
  try {
    console.log('正在建立簽名金鑰（RSA 4096，要幾秒鐘）…');
    execFileSync(keytool, genkeyArgs(keystorePath), { env: keytoolEnv, stdio: ['ignore', 'pipe', 'pipe'] });
    created.push(keystorePath);
    const pem = execFileSync(
      keytool,
      ['-J-Duser.language=en', '-exportcert', '-rfc', '-keystore', keystorePath, '-storetype', 'PKCS12', '-alias', KEY_ALIAS, '-storepass:env', PASSWORD_ENV],
      { env: keytoolEnv, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8' },
    );
    const fingerprint = certFingerprintFromPem(pem);
    // wx：檔案已存在就失敗（前面檢查過，這裡是保險）
    fs.writeFileSync(propertiesPath, propertiesContent({ storeFile: KEYSTORE_FILE, storePassword: password, keyAlias: KEY_ALIAS, keyPassword: password }), { flag: 'wx' });
    created.push(propertiesPath);
    fs.writeFileSync(fingerprintPath, fingerprintFileContent(fingerprint, new Date()), { flag: 'wx' });
    created.push(fingerprintPath);

    console.log('');
    console.log('已建立手機正式版的簽名金鑰：');
    console.log(`  ${keystorePath}`);
    console.log(`  ${propertiesPath}（密碼）`);
    console.log(`  ${fingerprintPath}（憑證指紋）`);
    console.log('');
    console.log(`憑證的 SHA-256 指紋：${formatFingerprint(fingerprint)}`);
    console.log('');
    console.log(`【重要】請現在就把整個 ${dir} 資料夾備份到這台電腦以外的安全地方（例如隨身碟或你自己的雲端硬碟）。`);
    console.log('裡面的 lifesync-release.jks 和 keystore.properties 兩個檔缺一不可（fingerprint.txt 是打包時比對用的紀錄，也一起備份）：');
    console.log('- 這把金鑰是手機正式版的身分。之後每次更新，新版都要用同一把金鑰簽名，手機才肯直接蓋過去安裝。');
    console.log('- 弄丟了（例如電腦壞掉、重灌）就再也做不出能蓋過去安裝的更新，只能先解除安裝舊的 App 再裝新的，');
    console.log('  而解除安裝會把手機上這個 App 的資料一起刪掉。');
    console.log('- keystore.properties 裡有密碼：不要傳給別人，不要放進專案資料夾，也不要上傳到 GitHub。');
    console.log('- 換了新電腦時，把這些檔放回 %USERPROFILE%\\.lifesync-signing\\ 就能繼續打包更新。');
  } catch (e) {
    // 做到一半失敗：只刪掉這次建立的檔案，免得留下沒有密碼的金鑰
    for (const file of created.reverse()) fs.rmSync(file, { force: true });
    if (e instanceof SigningError) throw e;
    const detail = e && typeof e === 'object' && 'stderr' in e ? String((e as { stderr: unknown }).stderr ?? '').trim() : '';
    throw new SigningError(`建立簽名金鑰失敗${detail ? `：${detail}` : `：${e instanceof Error ? e.message : String(e)}`}`);
  }
};

// 只有直接執行時才跑（測試 import 這個檔案時不跑）
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (e) {
    if (!(e instanceof SigningError)) throw e;
    console.error(e.message);
    process.exit(1);
  }
}
