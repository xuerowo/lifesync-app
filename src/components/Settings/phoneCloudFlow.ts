// 手機「雲端設定」（PhoneCloudSettings.tsx）的動作：讀目前的設定、測試連線、儲存並同步。
// 不碰 React，phoneCloud 由呼叫的人傳進來（畫面用 phoneSync.ts 的 phoneCloud，測試給假的），所以可以直接測試。
// 這裡只 import phoneSync.ts 的型別（編譯後就不見了）：電腦版絕不能載入 phoneSync.ts（tests/desktopSync.test.ts）。

import type { PhoneCloud, PhoneCloudTestConfigResult } from '../../platform/phoneSync.ts';
import { checkPhoneCloudForm } from '../../domain/phoneCloudForm.ts';
import type { PhoneCloudFormValues, PhoneCloudStoredSummary } from '../../domain/phoneCloudForm.ts';
import { phoneCloudFailureText, phoneCloudSavedText, phoneConnectionOkText } from '../../domain/newSyncText.ts';
import type { SyncTextDevice } from '../../domain/newSyncText.ts';

/** 畫面上要顯示哪一種設定 */
export type PhoneCloudState =
  | { kind: 'loading' }
  /** 測試版：建置時內建的設定，只能看 */
  | { kind: 'test'; config: PhoneCloudTestConfigResult }
  /** 正式版：用戶填的設定；stored 是 null＝還沒填過或讀不出來（unreadable） */
  | { kind: 'user'; stored: PhoneCloudStoredSummary | null; unreadable: boolean }
  | { kind: 'error'; error: string };

export type PhoneCloudMessage = { tone: 'ok' | 'warning' | 'error'; text: string };

const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** 讀目前的設定（不丟錯） */
export async function loadPhoneCloudState(cloud: Pick<PhoneCloud, 'info' | 'getTestConfig' | 'getUserConfig'>): Promise<PhoneCloudState> {
  try {
    const info = await cloud.info();
    if (!info) return { kind: 'error', error: '讀不到這個 App 的雲端設定。請把 App 完全關掉再打開一次。' };
    if (info.mode === 'test') return { kind: 'test', config: await cloud.getTestConfig() };
    const res = await cloud.getUserConfig();
    switch (res.status) {
      case 'ok':
        return { kind: 'user', stored: res.config, unreadable: false };
      case 'missing':
        return { kind: 'user', stored: null, unreadable: false };
      case 'unreadable':
        return { kind: 'user', stored: null, unreadable: true };
      case 'notAvailable':
        return { kind: 'error', error: '這個版本不能自己填雲端設定。' };
      default:
        return { kind: 'error', error: `讀不到雲端設定：${res.error}` };
    }
  } catch (e) {
    return { kind: 'error', error: `讀不到雲端設定：${messageOf(e)}` };
  }
}

/**
 * 測試連線（什麼都不寫到雲端）。values 是 null 時測目前在用的設定（測試版）；
 * 有給時先檢查表單，用表單上的內容測（正式版，不用主密碼）
 */
export async function testPhoneCloud(
  cloud: Pick<PhoneCloud, 'testConnection'>,
  values: PhoneCloudFormValues | null,
  stored: PhoneCloudStoredSummary | null,
  device: SyncTextDevice,
): Promise<PhoneCloudMessage> {
  let input;
  if (values) {
    const check = checkPhoneCloudForm(values, stored, 'test');
    if (!check.ok) return { tone: 'error', text: check.error };
    input = check.input;
  }
  try {
    const res = await cloud.testConnection(input);
    return res.ok ? { tone: 'ok', text: phoneConnectionOkText(res.folderExists, device) } : { tone: 'error', text: phoneCloudFailureText(res, device) };
  } catch (e) {
    return { tone: 'error', text: phoneCloudFailureText({ code: 'UNKNOWN', error: messageOf(e) }, device) };
  }
}

/** 儲存並同步（正式版）：檢查表單 → 存進手機的安全儲存區 → 重新連線 → 同步一次。saved：設定有沒有存進去 */
export async function savePhoneCloud(
  cloud: Pick<PhoneCloud, 'save'>,
  values: PhoneCloudFormValues,
  stored: PhoneCloudStoredSummary | null,
): Promise<{ saved: boolean; message: PhoneCloudMessage }> {
  const check = checkPhoneCloudForm(values, stored, 'save');
  if (!check.ok) return { saved: false, message: { tone: 'error', text: check.error } };
  try {
    const res = await cloud.save(check.input);
    if (!res.ok) return { saved: false, message: { tone: 'error', text: phoneCloudFailureText(res, 'phoneUser') } };
    return { saved: true, message: phoneCloudSavedText(res.outcome, 'phoneUser') };
  } catch (e) {
    return { saved: false, message: { tone: 'error', text: phoneCloudFailureText({ code: 'UNKNOWN', error: messageOf(e) }, 'phoneUser') } };
  }
}
