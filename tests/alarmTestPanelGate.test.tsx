// 「鬧鐘紀錄與小測試」只在手機測試版（第 6 階段計畫 S12）：
// - 正式版的畫面（建置時 LIFESYNC_ALARM_TEST_PANEL 是 'false'）：就算 App 回報自己是測試版，設定頁也不顯示，
//   而且從頭到尾不會載入 AlarmTestPanel 那個檔案
// - 測試版的畫面（'true'）：和原本一樣，按「打開」才載入、顯示
// - 原始碼檢查：只有 SettingsView 一個地方會載入它，而且一定包在 ALARM_TEST_PANEL_IN_BUILD 的判斷裡
//   （條件是建置時就固定的值，打包工具才能把整段丟掉）
// - vite.config.ts 怎麼決定這個值、npm run android:release 有沒有帶正式版的設定、有沒有在打包前檢查
// 測試環境沒有瀏覽器，用 tests/fakeDom.ts 的假 DOM 讓 react-dom 真的掛上（effect 會跑、按鈕按得下去）。
import fs from 'fs';
import path from 'path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FakeElement, Mounted } from './fakeDom.ts';
import { includesAlarmTestPanel } from '../vite.config.ts';
import { ANDROID_CHANNEL_ENV, alarmTestPanelFiles } from '../scripts/android-release.ts';
import type { LifeSyncData } from '../src/types/data.ts';

const panelModule = vi.hoisted(() => ({ loads: 0 }));

// 當成在 Android App 裡，而且 App 回報自己是測試版（com.lifesync.app.test，buildInfo.ts 的 isTestBuild 會說 true）
vi.mock('../src/platform/detect.ts', () => ({ detectPlatform: () => 'capacitor' }));
// （不換掉 buildInfo.ts 本身：它的 ALARM_TEST_PANEL_IN_BUILD 要每次照 vi.stubEnv 的值重新算；換掉的模組不會跟著 resetModules 重算）
vi.mock('@capacitor/app', () => ({
  App: { getInfo: async () => ({ id: 'com.lifesync.app.test' }), addListener: async () => ({ remove: async () => {} }) },
}));
// 鬧鐘測試畫面換成假的：記下有沒有被載入。換掉的模組 resetModules 後也只載入一次，
// 所以「正式版」那個測試要排在「測試版」前面（否則就算有載入也算不到）
vi.mock('../src/components/AlarmTest/AlarmTestPanel.tsx', () => {
  panelModule.loads++;
  return { default: () => <p>假的鬧鐘測試畫面</p> };
});
// 設定頁其他會連外掛、跑計時的區塊不是這裡要測的，換成空的
vi.mock('../src/components/Settings/NewSyncPanel.tsx', () => ({ default: () => null }));
vi.mock('../src/components/Settings/GalleryCard.tsx', () => ({ default: () => null }));
vi.mock('../src/components/Settings/BackupZipActions.tsx', () => ({ default: () => null }));
vi.mock('../src/components/Settings/PhoneAlarmCard.tsx', () => ({ default: () => null }));
// 同步控制器沒建好時的區塊：印出設定頁拿到的 testBuild，確認「App 是測試版」真的傳到了（不然下面的測試等於沒測）
vi.mock('../src/components/Settings/PhoneCloudSettings.tsx', () => ({
  default: () => null,
  PhoneSyncFallback: ({ testBuild }: { testBuild: boolean }) => <p>{testBuild ? 'App 是測試版' : 'App 是正式版'}</p>,
}));

const PANEL_HEADING = '鬧鐘紀錄與小測試';
const ROOT = path.resolve(__dirname, '..');
const read = (...parts: string[]) => fs.readFileSync(path.join(ROOT, ...parts), 'utf8');

let mounted: Mounted | null = null;

interface MountedSettings extends Mounted {
  /** 讓排隊中的 Promise、React.lazy 和畫面更新都跑完 */
  flush(): Promise<void>;
  click(el: FakeElement): void;
  findButton(label: string): FakeElement | null;
}

/**
 * 依建置時的值（'true'／'false'）重新載入設定頁並掛上。
 * 值是在載入 buildInfo.ts 時決定的，所以每次都 resetModules 重新載入；
 * react、react-dom（fakeDom.ts 用的）也一起重新載入，才是同一份 React。
 */
async function mountSettings(flag: 'true' | 'false'): Promise<MountedSettings> {
  vi.stubEnv('LIFESYNC_ALARM_TEST_PANEL', flag);
  vi.resetModules();
  const { act } = await import('react');
  const fakeDom = await import('./fakeDom.ts');
  fakeDom.installFakeDomGlobals((name, value) => vi.stubGlobal(name, value));
  const { default: SettingsView } = await import('../src/components/Settings/SettingsView.tsx');
  const { AppDataContext } = await import('../src/contexts/useAppData.ts');
  const { createDefaultData } = await import('../src/shared/defaultData.ts');
  const data: LifeSyncData = createDefaultData();
  const value = {
    data,
    setData: () => {},
    updateData: () => {},
    isSyncing: false,
    setIsSyncing: () => {},
    setSyncProgress: () => {},
    markSecretReentered: () => {},
    newSync: null,
    newSyncStatus: null,
  } as unknown as import('../src/contexts/useAppData.ts').AppDataContextValue;
  const m = fakeDom.mountFake(
    <AppDataContext.Provider value={value}>
      <SettingsView />
    </AppDataContext.Provider>,
  );
  mounted = m;
  const flush = async () => {
    for (let i = 0; i < 8; i++) await act(async () => {});
  };
  await flush();
  return {
    ...m,
    flush,
    click: fakeDom.click,
    findButton: (label) =>
      fakeDom.findElement(m.container, (el) => el.localName === 'button' && fakeDom.toHtml(el).replace(/<[^>]*>/g, '').trim() === label),
  };
}

beforeEach(() => {
  panelModule.loads = 0;
});
afterEach(() => {
  mounted?.unmount();
  mounted = null;
  vi.unstubAllEnvs();
});
afterAll(() => {
  vi.unstubAllGlobals();
});

describe('設定頁：正式版的畫面沒有「鬧鐘紀錄與小測試」', () => {
  it('正式版（建置時是 false）：App 是測試版也不顯示，從來沒有載入那個畫面', async () => {
    const m = await mountSettings('false');
    expect(m.html()).toContain('本機完整備份'); // 確認設定頁真的畫出來了
    expect(m.html()).toContain('App 是測試版'); // App 回報是測試版：只靠建置時的值擋下
    expect(m.html()).not.toContain(PANEL_HEADING);
    expect(m.html()).not.toContain('假的鬧鐘測試畫面');
    expect(panelModule.loads).toBe(0);
  });

  it('測試版（建置時是 true）：照原本顯示，按「打開」才載入', async () => {
    const m = await mountSettings('true');
    expect(m.html()).toContain('App 是測試版');
    expect(m.html()).toContain(PANEL_HEADING);
    expect(panelModule.loads).toBe(0);
    const open = m.findButton('打開');
    expect(open).not.toBeNull();
    m.click(open!);
    await m.flush();
    expect(m.html()).toContain('假的鬧鐘測試畫面');
    expect(panelModule.loads).toBe(1);
  });

  it('沒有設定（電腦版、測試環境）＝不包含', async () => {
    vi.resetModules();
    const { ALARM_TEST_PANEL_IN_BUILD } = await vi.importActual<typeof import('../src/platform/buildInfo.ts')>('../src/platform/buildInfo.ts');
    expect(ALARM_TEST_PANEL_IN_BUILD).toBe(false);
  });
});

describe('原始碼：只有一個地方會載入 AlarmTestPanel，而且包在建置時固定的判斷裡', () => {
  const SRC = path.join(ROOT, 'src');
  const files = fs
    .readdirSync(SRC, { recursive: true, encoding: 'utf8' })
    .filter((f) => /\.(ts|tsx)$/.test(f))
    .map((f) => ({ name: f.replace(/\\/g, '/'), source: fs.readFileSync(path.join(SRC, f), 'utf8') }));

  it('沒有任何檔案直接 import 它（直接 import 的話，正式版也會被打包進去）', () => {
    expect(files.length).toBeGreaterThan(50);
    const staticImports = files.filter((f) => /^\s*import[^;]*from\s+['"][^'"]*AlarmTest\/AlarmTestPanel(\.tsx)?['"]/m.test(f.source));
    expect(staticImports.map((f) => f.name)).toEqual([]);
  });

  it('動態載入只有 SettingsView 一處，而且是 ALARM_TEST_PANEL_IN_BUILD ? lazy(...) : null', () => {
    const dynamic = files.filter((f) => /import\(\s*['"][^'"]*AlarmTestPanel(\.tsx)?['"]\s*\)/.test(f.source));
    expect(dynamic.map((f) => f.name)).toEqual(['components/Settings/SettingsView.tsx']);
    const source = dynamic[0].source;
    expect(source.match(/AlarmTestPanel\.tsx/g)).toHaveLength(1);
    expect(source).toMatch(/const AlarmTestPanel = ALARM_TEST_PANEL_IN_BUILD \? lazy\(\(\) => import\('\.\.\/AlarmTest\/AlarmTestPanel\.tsx'\)\) : null;/);
    // 畫的地方也要先看 AlarmTestPanel（正式版是 null 時整塊不畫）
    expect(source).toContain('{AlarmTestPanel && testBuild && (');
  });

  it('建置時的值：buildInfo 讀的名稱和 vite.config.ts 換掉的名稱一樣', () => {
    expect(read('src', 'platform', 'buildInfo.ts')).toContain("export const ALARM_TEST_PANEL_IN_BUILD: boolean = import.meta.env.LIFESYNC_ALARM_TEST_PANEL === 'true';");
    expect(read('vite.config.ts')).toContain("'import.meta.env.LIFESYNC_ALARM_TEST_PANEL': JSON.stringify(String(includesAlarmTestPanel(mode, process.env)))");
  });
});

describe('vite.config.ts：只有手機測試版的建置包含它', () => {
  it('手機（--mode android）：沒設定或 dev 是測試版（包含），prod 是正式版（不包含）', () => {
    expect(includesAlarmTestPanel('android', {})).toBe(true);
    expect(includesAlarmTestPanel('android', { LIFESYNC_ANDROID_CHANNEL: '' })).toBe(true);
    expect(includesAlarmTestPanel('android', { LIFESYNC_ANDROID_CHANNEL: 'dev' })).toBe(true);
    expect(includesAlarmTestPanel('android', { LIFESYNC_ANDROID_CHANNEL: 'prod' })).toBe(false);
  });

  it('電腦版、瀏覽器模式：一律不包含', () => {
    for (const mode of ['production', 'development']) {
      expect(includesAlarmTestPanel(mode, {})).toBe(false);
      expect(includesAlarmTestPanel(mode, { LIFESYNC_ANDROID_CHANNEL: 'dev' })).toBe(false);
    }
  });

  it('打錯字（例如 production）直接停下，不會默默做成測試版', () => {
    expect(() => includesAlarmTestPanel('android', { LIFESYNC_ANDROID_CHANNEL: 'production' })).toThrow(/只能是 dev 或 prod/);
  });
});

describe('npm run android:release：用正式版的設定建置畫面，打包前檢查', () => {
  const src = read('scripts', 'android-release.ts');

  it('建置畫面時帶 LIFESYNC_ANDROID_CHANNEL=prod；檢查在建置之後、assembleProdRelease 之前', () => {
    expect(ANDROID_CHANNEL_ENV).toBe('LIFESYNC_ANDROID_CHANNEL');
    const build = src.indexOf("'npm run build:android'");
    const env = src.indexOf("[ANDROID_CHANNEL_ENV]: 'prod'");
    const check = src.indexOf('alarmTestPanelFiles(androidWebAssetsDir(projectRoot))');
    const assemble = src.indexOf("'assembleProdRelease'");
    expect([build, env, check, assemble].every((p) => p > 0)).toBe(true);
    expect(build).toBeLessThan(env);
    expect(env).toBeLessThan(check);
    expect(check).toBeLessThan(assemble);
  });

  it('找得出建置結果裡的 AlarmTestPanel 檔案', () => {
    const list = (files: string[]) => () => files;
    expect(alarmTestPanelFiles('/x', list(['index-abc.js', 'AlarmTestPanel-BMrnEDdT.js', 'alarmSetupPort-1.js']))).toEqual(['AlarmTestPanel-BMrnEDdT.js']);
    expect(alarmTestPanelFiles('/x', list(['index-abc.js', 'alarmSetupPort-1.js', 'index-B51wpHfh.css']))).toEqual([]);
  });

  it('npm run android:apk（測試版）照舊：沒有設定 LIFESYNC_ANDROID_CHANNEL', () => {
    const scripts = JSON.parse(read('package.json')).scripts as Record<string, string>;
    expect(scripts['android:apk']).toBe('npm run build:android && node scripts/android-gradle.ts assembleDevDebug');
    expect(scripts['build:android']).not.toContain('LIFESYNC_ANDROID_CHANNEL');
  });
});
