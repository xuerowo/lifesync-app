// 手機版的設定頁（第 2 階段計畫 D11、WP10）：「雲端同步」區塊（NewSyncPanel 的 variant 'phone'）、
// 雲端設定（PhoneCloudSettings：測試版只能看、正式版的表單）、手機上隱藏或停用的區塊、手機的說法。
// 電腦版和沙盒的畫面不變由 tests/newSyncUi.test.tsx 的快照保證。內容都是編的測試資料（帳密是假的）。
import fs from 'fs';
import path from 'path';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { ComponentProps } from 'react';

// 這個檔裡的畫面都當成在 Android App 裡（detectPlatform() === 'capacitor'）
vi.mock('../src/platform/detect.ts', () => ({ detectPlatform: () => 'capacitor' }));

import SettingsView from '../src/components/Settings/SettingsView.tsx';
import NewSyncPanel from '../src/components/Settings/NewSyncPanel.tsx';
import { AppPasswordHelp, PhoneCloudSettingsView } from '../src/components/Settings/PhoneCloudSettings.tsx';
import {
  APP_PASSWORD_HELP_INTRO,
  APP_PASSWORD_HELP_SAME_AS_DESKTOP,
  APP_PASSWORD_HELP_SEPARATE,
  APP_PASSWORD_HELP_STEPS,
  APP_PASSWORD_HELP_TITLE,
  KOOFR_WEBSITE_LINK_TEXT,
  KOOFR_WEBSITE_URL,
} from '../src/domain/phoneCloudHelpText.ts';
import { loadPhoneCloudState, savePhoneCloud, testPhoneCloud } from '../src/components/Settings/phoneCloudFlow.ts';
import LoadErrorScreen from '../src/components/Shared/LoadErrorScreen.tsx';
import { AppDataContext } from '../src/contexts/useAppData.ts';
import type { AppDataContextValue } from '../src/contexts/useAppData.ts';
import { describeFileLocation, describeRestoreSuccess, isAppPrivatePath } from '../src/domain/loadError.ts';
import {
  CLOUD_EMPTY_TEXT,
  PHONE_CONFLICT_TEXT,
  PHONE_JOINED_TEXT,
  PHONE_SECRETS_NOTE,
  PHONE_TEST_BADGE,
  PHONE_UNCONVERTED_HINT,
  PHONE_USER_CLOUD_EMPTY_TEXT,
  describeBlockReason,
  describeNotice,
  describeSyncMode,
  describeSyncOutcome,
  phoneCloudFailureText,
  phoneCloudSavedText,
  phoneConnectionOkText,
  restoredText,
  withWholeRestoreSyncNote,
} from '../src/domain/newSyncText.ts';
import type { SyncTextDevice } from '../src/domain/newSyncText.ts';
import { confirmJsonImportMessage, snapshotSavedNote } from '../src/domain/overwriteGuard.ts';
import { EMPTY_PHONE_CLOUD_FORM, checkPhoneCloudForm, initialPhoneCloudForm } from '../src/domain/phoneCloudForm.ts';
import type { PhoneCloudFormValues, PhoneCloudStoredSummary } from '../src/domain/phoneCloudForm.ts';
import type { DesktopSync, DesktopSyncStatus } from '../src/platform/desktopSync.ts';
import type { PhoneCloud } from '../src/platform/phoneSync.ts';
import { createDefaultData } from '../src/shared/defaultData.ts';
import type { SyncOutcome } from '../src/sync/engine.ts';

const status = (patch: Partial<DesktopSyncStatus> = {}): DesktopSyncStatus => ({
  mode: 'active',
  unavailableReason: null,
  syncing: false,
  lastOutcome: null,
  lastOutcomeAt: null,
  lastSuccessAt: null,
  notices: [],
  conflict: false,
  configError: null,
  deviceId: 'aaaaaaaaaaaa',
  loadWarning: null,
  joinBackupPath: null,
  ...patch,
});

const fakeSync = {} as DesktopSync;
const at = new Date(2026, 10, 25, 9, 30).getTime();
const outcome = (o: Record<string, unknown>) => ({ notices: [], stats: {}, ...o }) as unknown as SyncOutcome;

const renderSettings = (extra: Partial<AppDataContextValue> = {}) =>
  renderToStaticMarkup(
    <AppDataContext.Provider
      value={
        {
          data: createDefaultData(),
          setData: () => {},
          updateData: () => {},
          isSyncing: false,
          setIsSyncing: () => {},
          setSyncProgress: () => {},
          markSecretReentered: () => {},
          newSync: null,
          newSyncStatus: null,
          ...extra,
        } as unknown as AppDataContextValue
      }
    >
      <SettingsView />
    </AppDataContext.Provider>,
  );

const phonePanel = (s: DesktopSyncStatus, props: Partial<ComponentProps<typeof NewSyncPanel>> = {}) =>
  renderToStaticMarkup(<NewSyncPanel sync={fakeSync} status={s} variant="phone" {...props} />);

/** 畫面上看得到的文字（拿掉標籤） */
const textOf = (html: string) => html.replace(/<[^>]*>/g, ' ');

describe('手機的設定頁', () => {
  const html = renderSettings({ newSync: fakeSync, newSyncStatus: status() });

  it('最上面是「雲端同步」，沒有沙盒的說法', () => {
    expect(html).toContain('雲端同步');
    expect(html).toContain('立即同步');
    expect(html).toContain('建立存檔點');
    expect(html).toContain('雲端設定');
    expect(html).not.toContain('新同步（測試中）');
    expect(html).not.toContain('沙盒');
  });

  it('舊的「雲端加密備份」整個不顯示（測試連線、上傳到雲端、從雲端還原、教學）', () => {
    expect(html).not.toContain('雲端加密備份');
    expect(html).not.toContain('上傳到雲端');
    expect(html).not.toContain('從雲端還原');
    expect(html).not.toContain('設定教學');
  });

  it('完整備份是 zip 檔：匯出、還原可以用，沒有「手機版還不能用」；沒有舊的上傳圖庫／下載圖庫', () => {
    for (const label of ['匯出完整備份', '還原完整備份']) {
      const button = html.slice(html.lastIndexOf('<button', html.indexOf(label)), html.indexOf(label));
      expect(button, label).not.toContain('disabled=""');
    }
    expect(html).toContain('所有資料和圖庫圖片存成一個 zip 檔（沒有加密）');
    expect(html).not.toContain('手機版還不能用');
    expect(html).not.toContain('上傳圖庫');
    expect(html).not.toContain('下載圖庫');
    expect(html).not.toContain('備份資料夾');
    // 「還原以前的資料夾備份」只有電腦版有
    expect(html).not.toContain('還原以前的資料夾備份');
  });

  it('雲端圖庫卡片：圖庫同步還沒建好時說還沒開始', () => {
    expect(html).toContain('雲端圖庫');
    expect(html).toContain('圖庫同步還沒開始');
  });

  it('只匯入資料檔（JSON）照樣可以用', () => {
    expect(html).toContain('進階：只匯入資料檔（.json，不含圖片）');
    expect(html).toMatch(/<input type="file" accept=".json,application\/json" class="hidden"\/>/);
  });

  it('區塊順序：雲端同步 → 本機完整備份 → 雲端圖庫', () => {
    expect(html.indexOf('雲端同步')).toBeLessThan(html.indexOf('本機完整備份'));
    expect(html.indexOf('本機完整備份')).toBeLessThan(html.indexOf('雲端圖庫'));
  });

  it('同步控制器還沒建好或建不起來時，「雲端同步」先顯示準備中（之後顯示原因）', () => {
    const fallback = renderSettings();
    expect(fallback).toContain('雲端同步');
    expect(fallback).toContain('正在準備雲端同步……');
    expect(fallback).not.toContain('雲端加密備份');
  });
});

describe('手機的「雲端同步」面板（NewSyncPanel variant phone）', () => {
  it('測試版有標籤，正式版沒有', () => {
    expect(phonePanel(status(), { testBuild: true })).toContain(PHONE_TEST_BADGE);
    expect(phonePanel(status(), { testBuild: false })).not.toContain(PHONE_TEST_BADGE);
    expect(phonePanel(status(), { testBuild: false })).toContain('雲端同步');
  });

  it('另一組資料：只有「用雲端的」，沒有「用這台的」', () => {
    const html = phonePanel(status({ conflict: true }));
    expect(html).toContain('用雲端的');
    expect(html).not.toContain('用這台的');
    expect(html).toContain(PHONE_CONFLICT_TEXT);
    expect(describeBlockReason('differentDataSet', undefined, 'phoneUser')).toContain('按「用雲端的」');
  });

  it('還沒加入雲端的資料：說會加入、這台的資料會換掉（不是「第一次同步時會自動開始」）', () => {
    const html = phonePanel(status({ mode: 'unconverted' }));
    expect(html).toContain('還沒加入雲端上的資料');
    expect(html).toContain(PHONE_UNCONVERTED_HINT);
    expect(html).not.toContain('自動開始');
    expect(describeSyncMode('unconverted', null)).toBe('還沒開始（第一次同步時會自動開始）');
  });

  it('雲端設定讀不到：直接說原因，不說「測試用的雲端設定」', () => {
    const html = phonePanel(status({ configError: '還沒設定雲端。請在下面填好雲端網址、帳號、應用程式密碼和主密碼。' }));
    expect(html).toContain('沒辦法同步：還沒設定雲端。');
    expect(html).not.toContain('讀不到測試用的雲端設定');
  });

  it('雲端設定放在存檔點上面', () => {
    const html = phonePanel(status(), { cloudSettings: <p>雲端設定的位置</p> });
    expect(html.indexOf('雲端設定的位置')).toBeGreaterThan(html.indexOf('立即同步'));
    expect(html.indexOf('雲端設定的位置')).toBeLessThan(html.indexOf('建立存檔點'));
    // 沙盒不顯示（就算給了）
    expect(renderToStaticMarkup(<NewSyncPanel sync={fakeSync} status={status()} cloudSettings={<p>雲端設定的位置</p>} />)).not.toContain('雲端設定的位置');
  });

  it('加入雲端的資料之後：說備份在手機上，不給路徑、也不叫人去匯入檔案', () => {
    const joined = outcome({ status: 'synced', started: 'join', changed: true });
    const html = phonePanel(status({ lastOutcome: joined, lastOutcomeAt: at, joinBackupPath: 'backups/snapshot-20261125-093000-before-sync-join.json' }));
    expect(textOf(html)).toContain('已經加入雲端上的資料');
    expect(html).not.toContain('backups/snapshot');
    expect(html).not.toContain('匯入');
    expect(describeSyncOutcome(joined, { joinBackupPath: 'backups/x.json', device: 'phoneTest' }).text).toBe(PHONE_JOINED_TEXT);
  });

  it('雲端是空的：測試版說先用電腦上測試用的電腦版同步，正式版說先在電腦版「雲端」卡片打開「自動同步」', () => {
    const empty = outcome({ status: 'blocked', reason: 'cloudEmpty' });
    expect(describeSyncOutcome(empty, { device: 'phoneTest' }).text).toBe(CLOUD_EMPTY_TEXT);
    expect(describeSyncOutcome(empty, { device: 'phoneUser' }).text).toBe(PHONE_USER_CLOUD_EMPTY_TEXT);
    expect(CLOUD_EMPTY_TEXT).toContain('測試用的電腦版');
    expect(PHONE_USER_CLOUD_EMPTY_TEXT).toContain('「雲端」卡片打開「自動同步」');
    for (const text of [CLOUD_EMPTY_TEXT, PHONE_USER_CLOUD_EMPTY_TEXT]) expect(text).not.toContain('沙盒');
  });

  it('連不上：說修改有存起來（不分手機電腦）；測試版補一句模擬雲端在電腦上', () => {
    const offline = outcome({ status: 'offline', step: 'list', code: 'NETWORK', message: 'x' });
    expect(describeSyncOutcome(offline, { device: 'phoneUser' }).text).toContain('這台的修改都有存起來');
    expect(describeSyncOutcome(offline, { device: 'phoneUser' }).text).not.toContain('模擬雲端');
    expect(describeSyncOutcome(offline, { device: 'phoneTest' }).text).toContain('電腦上的模擬雲端');
    expect(describeSyncOutcome(offline).text).toContain('這台的修改都有存起來');
  });

  it('主密碼解不開：測試版說要重新建置，正式版說到雲端設定重新輸入', () => {
    expect(describeBlockReason('wrongPassword', undefined, 'phoneTest')).toContain('npm run android:apk');
    expect(describeBlockReason('wrongPassword', undefined, 'phoneUser')).toContain('「雲端設定」重新輸入主密碼');
    expect(describeBlockReason('commitFailed', undefined, 'phoneUser')).toContain('沒能存進這台');
  });

  it('時間差太多：說這台的時間（手機、電腦一樣）', () => {
    expect(describeNotice({ kind: 'clockSkew', offsetMs: 10 * 60_000 })).toContain('請檢查這台的時間設定');
  });

  it('讀回後：手機不給快照路徑，只說另外備份了一份', () => {
    expect(restoredText('backups/snapshot-1.json', 'phoneUser')).not.toContain('backups/');
    expect(restoredText('backups/snapshot-1.json', 'phoneUser')).toContain('另外備份了一份');
    expect(restoredText(null, 'phoneUser')).not.toContain('備份了一份');
  });

  it('整份還原的補充說明：手機不說「新同步已經打開」', () => {
    expect(withWholeRestoreSyncNote('原本的文字', 'phoneUser')).not.toContain('新同步已經打開');
    expect(withWholeRestoreSyncNote('原本的文字', 'phoneUser')).toContain('另一台裝置同步時也會跟著回到');
  });

  it('手機面板的各種狀態都沒有沙盒、電腦路徑的說法', () => {
    const panels = [
      status({ mode: 'unconverted' }),
      status({ mode: 'loading', configError: '這個測試版建置時沒有帶到測試用的雲端設定。' }),
      status({ lastOutcome: outcome({ status: 'offline', step: 'list', code: 'NETWORK', message: 'x' }), lastOutcomeAt: at, notices: [{ kind: 'clockSkew', offsetMs: 600_000 }] }),
      status({ lastOutcome: outcome({ status: 'synced', started: 'join', changed: true }), lastOutcomeAt: at, joinBackupPath: 'backups/x.json' }),
      status({ lastOutcome: outcome({ status: 'blocked', reason: 'differentDataSet' }), lastOutcomeAt: at, conflict: true }),
    ];
    for (const testBuild of [true, false]) {
      for (const s of panels) {
        const html = phonePanel(s, { testBuild });
        expect(html).not.toContain('沙盒');
        expect(html).not.toContain('新同步（測試中）');
        expect(html).not.toContain('backups 資料夾');
        expect(html).not.toContain('這台電腦');
      }
    }
  });
});

describe('手機的匯入 JSON', () => {
  it('有同步控制器：確認文字說會先另外備份，並建議先建立存檔點', () => {
    const text = confirmJsonImportMessage('a.json', { canSnapshot: true, device: 'phone' });
    expect(text).toContain('覆蓋前會先自動把目前的資料另外備份一份');
    expect(text).toContain('建立存檔點');
    expect(text).not.toContain('backups');
    expect(text).not.toContain('電腦');
  });

  it('成功後不給快照路徑', () => {
    expect(snapshotSavedNote({ ok: true, skipped: false, path: 'backups/snapshot-1.json' }, { device: 'phone' })).toBe('\n\n原本的資料已經另外備份了一份。');
    expect(snapshotSavedNote({ ok: true, skipped: true, path: null }, { device: 'phone' })).toBe('');
    expect(snapshotSavedNote({ ok: true, skipped: false, path: 'D:/b/x.json' })).toContain('D:/b/x.json');
  });
});

describe('手機的讀檔失敗畫面：資料檔在哪裡', () => {
  it('相對路徑是 App 自己的資料夾；完整路徑照原樣', () => {
    expect(isAppPrivatePath('lifesync-data.json')).toBe(true);
    expect(isAppPrivatePath('backups/lifesync-data-2026-11-25.json')).toBe(true);
    for (const p of ['C:\\d\\lifesync-data.json', 'D:/x/lifesync-data.json', '\\\\server\\share\\a.json', '/home/x/a.json', '', null]) {
      expect(isAppPrivatePath(p), String(p)).toBe(false);
    }
    expect(describeFileLocation('C:\\d\\lifesync-data.json')).toBe('C:\\d\\lifesync-data.json');
    expect(describeFileLocation('lifesync-data.json')).toContain('這個 App 自己的資料夾裡的 lifesync-data.json');
  });

  it('錯誤畫面寫出資料檔在 App 自己的資料夾裡', () => {
    const html = renderToStaticMarkup(
      <LoadErrorScreen
        loadError={{ code: 'PARSE_ERROR', error: 'Unexpected end of JSON input', dataFile: 'lifesync-data.json' }}
        canRestore
        onRetry={() => {}}
        onRestore={() => {}}
      />,
    );
    expect(textOf(html)).toContain('資料檔位置：');
    expect(html).toContain('這個 App 自己的資料夾裡的 lifesync-data.json');
    expect(html).toContain('載入最近一次自動備份');
  });

  it('從備份載入成功：壞檔保留在 App 自己的資料夾裡', () => {
    const lines = describeRestoreSuccess({ restoredFrom: 'backups/lifesync-data-2026-11-24.json', restoredFromTime: null, preservedAs: 'lifesync-data.corrupt-20261125-093000.json' });
    expect(lines[1]).toContain('已改名為 lifesync-data.corrupt-20261125-093000.json，保留在這個 App 自己的資料夾裡');
  });
});

// ── 雲端設定 ────────────────────────────────────────────────────────────────

const stored: PhoneCloudStoredSummary = { url: 'http://10.0.2.2:8765/', username: 'lifesync-test', hasPassword: true, hasMasterPassword: true };
const form = (patch: Partial<PhoneCloudFormValues>): PhoneCloudFormValues => ({ ...EMPTY_PHONE_CLOUD_FORM, ...patch });

describe('雲端設定表單的檢查（checkPhoneCloudForm）', () => {
  const full = form({ url: ' https://app.koofr.net/dav/Koofr ', username: ' me@example.com ', password: 'app-pass', masterPassword: 'm1', masterConfirm: 'm1' });

  it('全部填好：網址、帳號去掉前後空白，密碼照原樣', () => {
    expect(checkPhoneCloudForm(full, null, 'save')).toEqual({
      ok: true,
      input: { url: 'https://app.koofr.net/dav/Koofr', username: 'me@example.com', password: 'app-pass', masterPassword: 'm1' },
    });
    expect(checkPhoneCloudForm({ ...full, password: ' sp ' }, null, 'test')).toMatchObject({ ok: true, input: { password: ' sp ' } });
  });

  it('網址、帳號一定要填，網址要 http(s) 開頭', () => {
    expect(checkPhoneCloudForm({ ...full, url: '  ' }, null, 'save')).toEqual({ ok: false, error: '請填 WebDAV 伺服器網址。' });
    expect(checkPhoneCloudForm({ ...full, url: 'app.koofr.net/dav/Koofr' }, null, 'save')).toMatchObject({ ok: false });
    expect(checkPhoneCloudForm({ ...full, url: 'https://a b' }, null, 'save')).toMatchObject({ ok: false });
    expect(checkPhoneCloudForm({ ...full, username: '' }, null, 'save')).toEqual({ ok: false, error: '請填使用者名稱。' });
  });

  it('應用程式密碼：存過、網址帳號沒改才能留空；改了要重新輸入', () => {
    const same = form({ url: stored.url, username: stored.username });
    expect(checkPhoneCloudForm(same, stored, 'save')).toEqual({ ok: true, input: { url: stored.url, username: stored.username } });
    expect(checkPhoneCloudForm({ ...same, username: 'other' }, stored, 'test')).toEqual({ ok: false, error: '網址或使用者名稱改了，請重新輸入應用程式密碼。' });
    expect(checkPhoneCloudForm(same, null, 'test')).toEqual({ ok: false, error: '請填應用程式密碼。' });
  });

  it('主密碼：要改時兩欄都要填而且一樣；沒存過時一定要填；測試連線不看主密碼', () => {
    const base = form({ url: stored.url, username: stored.username, password: 'p' });
    expect(checkPhoneCloudForm({ ...base, masterPassword: 'a', masterConfirm: 'b' }, stored, 'save')).toEqual({ ok: false, error: '兩次輸入的主密碼不一樣，請再確認一次。' });
    expect(checkPhoneCloudForm({ ...base, masterPassword: 'a' }, stored, 'save')).toMatchObject({ ok: false, error: expect.stringContaining('再輸入一次主密碼') });
    expect(checkPhoneCloudForm({ ...base, masterConfirm: 'a' }, stored, 'save')).toMatchObject({ ok: false, error: expect.stringContaining('資料加密主密碼') });
    expect(checkPhoneCloudForm(base, null, 'save')).toMatchObject({ ok: false, error: expect.stringContaining('要和你其他裝置用的一樣') });
    expect(checkPhoneCloudForm(base, null, 'test')).toEqual({ ok: true, input: { url: stored.url, username: stored.username, password: 'p' } });
    expect(checkPhoneCloudForm({ ...base, masterPassword: 'a', masterConfirm: 'a' }, stored, 'save')).toMatchObject({ ok: true, input: { masterPassword: 'a' } });
  });

  it('表單一開始：網址和帳號用存的，密碼欄一律空白', () => {
    expect(initialPhoneCloudForm(stored)).toEqual(form({ url: stored.url, username: stored.username }));
    expect(initialPhoneCloudForm(null)).toEqual(EMPTY_PHONE_CLOUD_FORM);
  });
});

/** 假的 phoneCloud：記下呼叫，回傳給定的結果 */
function fakeCloud(overrides: Partial<PhoneCloud> = {}): PhoneCloud & { calls: unknown[][] } {
  const calls: unknown[][] = [];
  const record =
    <A extends unknown[], R>(name: string, fn: (...args: A) => Promise<R>) =>
    (...args: A) => {
      calls.push([name, ...args]);
      return fn(...args);
    };
  return {
    calls,
    info: record('info', async () => ({ mode: 'user' as const, allowUserHosts: false, testConfigPresent: false, isEmulator: true })),
    getTestConfig: record('getTestConfig', async () => ({ status: 'notAvailable' as const })),
    getUserConfig: record('getUserConfig', async () => ({ status: 'missing' as const })),
    save: record('save', async () => ({ ok: true as const, outcome: null })),
    testConnection: record('testConnection', async () => ({ ok: true as const, folderExists: false })),
    clear: record('clear', async () => ({ ok: true as const })),
    ...overrides,
  };
}

describe('雲端設定的動作（phoneCloudFlow）', () => {
  it('測試版：顯示內建的網址和帳號', async () => {
    const cloud = fakeCloud({
      info: async () => ({ mode: 'test', allowUserHosts: false, testConfigPresent: true, isEmulator: true }),
      getTestConfig: async () => ({ status: 'ok', url: 'http://10.0.2.2:8765/', username: 'lifesync-test' }),
    });
    expect(await loadPhoneCloudState(cloud)).toEqual({ kind: 'test', config: { status: 'ok', url: 'http://10.0.2.2:8765/', username: 'lifesync-test' } });
  });

  it('正式版：還沒填、讀不出來、已經存好', async () => {
    expect(await loadPhoneCloudState(fakeCloud())).toEqual({ kind: 'user', stored: null, unreadable: false });
    expect(await loadPhoneCloudState(fakeCloud({ getUserConfig: async () => ({ status: 'unreadable' }) }))).toEqual({ kind: 'user', stored: null, unreadable: true });
    expect(await loadPhoneCloudState(fakeCloud({ getUserConfig: async () => ({ status: 'ok', config: stored }) }))).toEqual({ kind: 'user', stored, unreadable: false });
    expect(await loadPhoneCloudState(fakeCloud({ info: async () => null }))).toMatchObject({ kind: 'error' });
    expect(await loadPhoneCloudState(fakeCloud({ info: async () => Promise.reject(new Error('boom')) }))).toMatchObject({ kind: 'error', error: expect.stringContaining('boom') });
  });

  it('測試連線：表單有錯時不連；測試版測目前在用的；正式版用表單上的內容（不送主密碼）', async () => {
    const cloud = fakeCloud();
    expect(await testPhoneCloud(cloud, form({}), null, 'phoneUser')).toEqual({ tone: 'error', text: '請填 WebDAV 伺服器網址。' });
    expect(cloud.calls).toEqual([]);

    expect(await testPhoneCloud(cloud, null, null, 'phoneTest')).toEqual({ tone: 'ok', text: phoneConnectionOkText(false, 'phoneTest') });
    expect(cloud.calls).toEqual([['testConnection', undefined]]);

    await testPhoneCloud(cloud, form({ url: 'http://10.0.2.2:8765/', username: 'u', password: 'p', masterPassword: 'm', masterConfirm: 'm' }), null, 'phoneUser');
    expect(cloud.calls.at(-1)).toEqual(['testConnection', { url: 'http://10.0.2.2:8765/', username: 'u', password: 'p' }]);

    const failing = fakeCloud({ testConnection: async () => ({ ok: false, code: 'AUTH_FAILED', error: 'HTTP 401' }) });
    const failed = await testPhoneCloud(failing, null, null, 'phoneTest');
    expect(failed.tone).toBe('error');
    expect(failed.text).toContain('使用者名稱或應用程式密碼不對');
    expect(failed.text).toContain('技術細節：AUTH_FAILED：HTTP 401');
  });

  it('儲存並同步：存好之後說同步的結果；沒存成時不說已儲存', async () => {
    const synced = outcome({ status: 'synced', started: 'join', changed: true });
    const cloud = fakeCloud({ save: async () => ({ ok: true, outcome: synced }) });
    const values = form({ url: 'http://10.0.2.2:8765/', username: 'lifesync-test', password: 'p', masterPassword: 'm', masterConfirm: 'm' });
    const ok = await savePhoneCloud(cloud, values, null);
    expect(ok.saved).toBe(true);
    expect(ok.message.text).toBe(`已經儲存雲端設定。${PHONE_JOINED_TEXT}`);

    const notSaved = await savePhoneCloud(fakeCloud({ save: async () => ({ ok: false, code: 'KEYSTORE_ERROR', error: 'x' }) }), values, null);
    expect(notSaved.saved).toBe(false);
    expect(notSaved.message.text).toContain('安全儲存區出了問題');

    const invalid = await savePhoneCloud(cloud, { ...values, masterConfirm: 'n' }, null);
    expect(invalid).toEqual({ saved: false, message: { tone: 'error', text: '兩次輸入的主密碼不一樣，請再確認一次。' } });

    expect(phoneCloudSavedText(null, 'phoneUser').tone).toBe('warning');
  });

  it('失敗的說明：白話訊息原樣，其他加技術細節；測試版連不上時補一句模擬雲端', () => {
    expect(phoneCloudFailureText({ code: 'PASSWORD_REQUIRED', error: '請輸入雲端的應用程式密碼。' }, 'phoneUser')).toBe('請輸入雲端的應用程式密碼。');
    expect(phoneCloudFailureText({ code: 'NETWORK', error: 'refused' }, 'phoneTest')).toContain('電腦上的模擬雲端');
    expect(phoneCloudFailureText({ code: 'NETWORK', error: 'refused' }, 'phoneUser')).not.toContain('模擬雲端');
    expect(phoneCloudFailureText({ code: 'WHATEVER', error: 'odd' }, 'phoneUser')).toContain('技術細節：WHATEVER：odd');
    expect(phoneConnectionOkText(true, 'phoneUser')).toContain('已經有 LifeSync 的資料夾');
    expect(phoneConnectionOkText(false, 'phoneUser')).toContain('電腦版打開「自動同步」');
  });
});

describe('雲端設定的畫面（PhoneCloudSettingsView）', () => {
  const view = (props: Partial<ComponentProps<typeof PhoneCloudSettingsView>>) =>
    renderToStaticMarkup(
      <PhoneCloudSettingsView
        state={{ kind: 'loading' }}
        values={EMPTY_PHONE_CLOUD_FORM}
        onChange={() => {}}
        showSecrets={false}
        onShowSecrets={() => {}}
        busy={null}
        message={null}
        onTest={() => {}}
        onSave={() => {}}
        {...props}
      />,
    );

  it('測試版：只顯示網址和帳號，不能改，密碼不顯示', () => {
    const html = view({ state: { kind: 'test', config: { status: 'ok', url: 'http://10.0.2.2:8765/', username: 'lifesync-test' } } });
    expect(html).toContain('http://10.0.2.2:8765/');
    expect(html).toContain('lifesync-test');
    expect(html).toContain('已內建（測試用，不顯示）');
    expect(html).toContain('測試連線');
    expect(html).not.toContain('<input');
    expect(html).not.toContain('儲存並同步');
  });

  it('測試版建置時沒帶到設定：說要重新建置，不能測試連線', () => {
    const html = view({ state: { kind: 'test', config: { status: 'missing' } } });
    expect(html).toContain('npm run android:apk');
    expect(html).toMatch(/<button type="button"[^>]*disabled=""[^>]*>測試連線/);
  });

  it('正式版：五個欄位、存在哪裡和主密碼的重要性、測試連線、儲存並同步', () => {
    const html = view({ state: { kind: 'user', stored: null, unreadable: false } });
    for (const label of ['WebDAV 伺服器網址', '使用者名稱', '應用程式密碼', '資料加密主密碼', '再輸入一次主密碼', '測試連線', '儲存並同步', '顯示我輸入的密碼']) {
      expect(html, label).toContain(label);
    }
    expect(html).toContain(PHONE_SECRETS_NOTE);
    expect(html.match(/type="password"/g)).toHaveLength(3);
  });

  it('正式版已經存好：密碼欄是空的，只提示「已經存好了」，存的密碼不會出現在畫面上', () => {
    const html = view({ state: { kind: 'user', stored, unreadable: false }, values: initialPhoneCloudForm(stored) });
    expect(html).toContain('value="http://10.0.2.2:8765/"');
    expect(html).toContain('value="lifesync-test"');
    expect(html.match(/placeholder="已經存好了，不改的話留空"/g)).toHaveLength(2);
    const secrets = html.match(/<input[^>]*type="password"[^>]*>/g) ?? [];
    expect(secrets).toHaveLength(3);
    for (const input of secrets) expect(input).toContain('value=""');
    // http 網址會提醒沒加密
    expect(html).toContain('http:// 開頭');
  });

  it('正式版存的設定讀不出來：請重新輸入', () => {
    expect(view({ state: { kind: 'user', stored: null, unreadable: true } })).toContain('請重新輸入一次雲端設定');
  });

  it('打勾「顯示我輸入的密碼」時三個密碼欄看得到內容', () => {
    const html = view({ state: { kind: 'user', stored: null, unreadable: false }, showSecrets: true });
    expect(html).not.toContain('type="password"');
  });

  it('進行中時按鈕停用並顯示進度', () => {
    const html = view({ state: { kind: 'user', stored: null, unreadable: false }, busy: 'save' });
    expect(html).toContain('儲存並同步中……');
    expect(html.match(/<button[^>]*disabled=""/g)).toHaveLength(2);
  });

  it('正式版：「怎麼建立應用程式密碼？」平常收起來，放在應用程式密碼欄下面；測試版沒有', () => {
    const html = view({ state: { kind: 'user', stored: null, unreadable: false } });
    expect(html).toContain(APP_PASSWORD_HELP_TITLE);
    expect(html).toMatch(/<button type="button" aria-expanded="false" aria-controls="phone-app-password-help"/);
    expect(html).not.toContain(APP_PASSWORD_HELP_STEPS[0]);
    expect(html).not.toContain(KOOFR_WEBSITE_URL);
    const at = html.indexOf(APP_PASSWORD_HELP_TITLE);
    expect(at).toBeGreaterThan(html.indexOf('id="phone-cloud-password"'));
    expect(at).toBeLessThan(html.indexOf('資料加密主密碼'));
    expect(view({ state: { kind: 'test', config: { status: 'ok', url: 'http://10.0.2.2:8765/', username: 'lifesync-test' } } })).not.toContain(APP_PASSWORD_HELP_TITLE);
  });

  it('展開後：步驟（Koofr 的選單名稱）、另外一組「LifeSync 手機」、網址和主密碼和電腦一樣、只有一個外部連結', () => {
    const html = renderToStaticMarkup(<AppPasswordHelp defaultOpen />);
    expect(html).toContain('aria-expanded="true"');
    for (const text of [APP_PASSWORD_HELP_INTRO, ...APP_PASSWORD_HELP_STEPS, APP_PASSWORD_HELP_SEPARATE, APP_PASSWORD_HELP_SAME_AS_DESKTOP]) {
      expect(html, text).toContain(text);
    }
    const steps = APP_PASSWORD_HELP_STEPS.join('');
    for (const menu of ['Preferences', 'Password', 'App passwords', 'Generate new password', 'Generate', 'LifeSync 手機']) expect(steps, menu).toContain(menu);
    expect(APP_PASSWORD_HELP_SEPARATE).toContain('LifeSync 手機');
    expect(APP_PASSWORD_HELP_SAME_AS_DESKTOP).toMatch(/網址和主密碼/);
    const links = html.match(/<a [^>]*>/g) ?? [];
    expect(links).toHaveLength(1);
    expect(links[0]).toContain('href="https://koofr.eu"');
    expect(links[0]).toContain('target="_blank"');
    expect(html).toContain(KOOFR_WEBSITE_LINK_TEXT);
  });

  it('手機上好按、看得清楚：按鈕和連結至少 44 px 高，字至少 12 px', () => {
    const html = renderToStaticMarkup(<AppPasswordHelp defaultOpen />);
    expect(html.match(/<button[^>]*>/)?.[0]).toContain('min-h-[44px]');
    expect(html.match(/<a [^>]*>/)?.[0]).toContain('min-h-[44px]');
    // 沒有比 12 px（text-xs）小的字
    expect(html).not.toMatch(/text-\[(?:[0-9]|1[01])px\]/);
  });
});

describe('phoneCloud.getTestConfig：只給網址和帳號', async () => {
  const { createPhoneCloud } = await import('../src/platform/phoneSync.ts');
  const plugin = (getTestConfig: () => Promise<unknown>) =>
    createPhoneCloud({
      cloudConfig: { getTestConfig } as never,
      webdav: {} as never,
      controller: async () => null,
    });
  const coded = (code: string) => Object.assign(new Error(code), { code });

  it('測試版：網址和帳號，沒有密碼', async () => {
    const result = await plugin(async () => ({ url: 'http://10.0.2.2:8765/', username: 'lifesync-test', password: 'secret-1', masterPassword: 'test-secret' })).getTestConfig();
    expect(result).toEqual({ status: 'ok', url: 'http://10.0.2.2:8765/', username: 'lifesync-test' });
    expect(JSON.stringify(result)).not.toContain('secret');
  });

  it('沒帶到設定、正式版、其他錯誤', async () => {
    expect(await plugin(() => Promise.reject(coded('NOT_CONFIGURED'))).getTestConfig()).toEqual({ status: 'missing' });
    expect(await plugin(() => Promise.reject(coded('NOT_AVAILABLE'))).getTestConfig()).toEqual({ status: 'notAvailable' });
    expect(await plugin(() => Promise.reject(new Error('boom'))).getTestConfig()).toEqual({ status: 'error', error: 'boom' });
  });
});

describe('電腦版不會載入 phoneSync.ts', () => {
  it('src/components 裡只用「import type」或動態 import() 拿 phoneSync.ts', () => {
    const dir = path.resolve(__dirname, '../src/components');
    const files = fs.readdirSync(dir, { recursive: true, encoding: 'utf8' }).filter((f) => /\.(ts|tsx)$/.test(f));
    const offenders: string[] = [];
    for (const f of files) {
      const src = fs.readFileSync(path.join(dir, f), 'utf8');
      for (const m of src.matchAll(/^\s*import\s+(?!type\b)[^;]*?from\s+['"][^'"]*platform\/phoneSync\.ts['"]/gms)) offenders.push(`${f}: ${m[0].trim()}`);
    }
    expect(offenders).toEqual([]);
  });
});

/** 每種說法都要讓 TypeScript 檢查到（多一種裝置時這裡會提醒） */
const allDevices: SyncTextDevice[] = ['sandbox', 'phoneTest', 'phoneUser'];
describe('各種說法都有', () => {
  it.each(allDevices)('%s：每個擋下原因都有說明', (device) => {
    for (const reason of ['localUnavailable', 'differentDataSet', 'wrongPassword', 'cloudUnreadable', 'formatTooNew', 'busy', 'commitFailed', 'cloudBusy', 'cloudEmpty'] as const) {
      expect(describeBlockReason(reason, undefined, device).length).toBeGreaterThan(5);
    }
  });
});
