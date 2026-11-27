// 手機正式版「雲端設定」表單（src/components/Settings/PhoneCloudSettings.tsx）的檢查：純函式，不碰外掛和畫面。
//
// 送出的內容交給 phoneSync.ts 的 phoneCloud（testConnection、save）。密碼欄留空＝沿用已經存的：
// - 應用程式密碼：只在網址和使用者名稱都沒改時才能沿用（同 phoneCloud，免得把密碼送到新填的另一台伺服器）
// - 主密碼：存過就能沿用；要改的話兩欄都要填、而且一樣
// 存的密碼永遠不會回到畫面上（phoneCloud.getUserConfig 只說有沒有存）。

/** 表單上的五個欄位（打字中的原樣內容） */
export interface PhoneCloudFormValues {
  url: string;
  username: string;
  password: string;
  masterPassword: string;
  masterConfirm: string;
}

/** 已經存的設定（不含密碼）；沒存過、讀不出來時是 null */
export interface PhoneCloudStoredSummary {
  url: string;
  username: string;
  hasPassword: boolean;
  hasMasterPassword: boolean;
}

/** 交給 phoneCloud 的內容（和 phoneSync.ts 的 PhoneCloudInput 同樣的欄位）；password、masterPassword 不給＝沿用 */
export interface PhoneCloudFormInput {
  url: string;
  username: string;
  password?: string;
  masterPassword?: string;
}

export type PhoneCloudFormCheck = { ok: true; input: PhoneCloudFormInput } | { ok: false; error: string };

export const EMPTY_PHONE_CLOUD_FORM: PhoneCloudFormValues = { url: '', username: '', password: '', masterPassword: '', masterConfirm: '' };

/** 表單一開始的內容：網址和使用者名稱用存的，密碼欄一律空白 */
export const initialPhoneCloudForm = (stored: PhoneCloudStoredSummary | null): PhoneCloudFormValues =>
  stored ? { ...EMPTY_PHONE_CLOUD_FORM, url: stored.url, username: stored.username } : EMPTY_PHONE_CLOUD_FORM;

/** 網址和使用者名稱都和存的一樣（應用程式密碼可以沿用） */
export const isSameServer = (values: Pick<PhoneCloudFormValues, 'url' | 'username'>, stored: PhoneCloudStoredSummary | null): boolean =>
  stored !== null && stored.url === values.url.trim() && stored.username === values.username.trim();

/**
 * 檢查表單。purpose 'test'（測試連線）不看主密碼；'save'（儲存並同步）要有主密碼。
 * 網址和使用者名稱去掉前後空白（雲端設定外掛不收前後有空白的網址）；密碼照原樣，不去空白。
 */
export function checkPhoneCloudForm(
  values: PhoneCloudFormValues,
  stored: PhoneCloudStoredSummary | null,
  purpose: 'test' | 'save',
): PhoneCloudFormCheck {
  const url = values.url.trim();
  const username = values.username.trim();
  if (!url) return { ok: false, error: '請填 WebDAV 伺服器網址。' };
  if (!/^https?:\/\/\S+$/i.test(url)) return { ok: false, error: '網址要是 https:// 開頭（例如 https://app.koofr.net/dav/Koofr），中間不能有空白。' };
  if (!username) return { ok: false, error: '請填使用者名稱。' };

  const input: PhoneCloudFormInput = { url, username };
  if (values.password !== '') input.password = values.password;
  else if (!(stored?.hasPassword && isSameServer(values, stored))) {
    return {
      ok: false,
      error: stored?.hasPassword ? '網址或使用者名稱改了，請重新輸入應用程式密碼。' : '請填應用程式密碼。',
    };
  }

  if (purpose === 'save') {
    const { masterPassword, masterConfirm } = values;
    if (masterPassword !== '' || masterConfirm !== '') {
      if (masterPassword === '') return { ok: false, error: '請在「資料加密主密碼」欄也輸入主密碼。' };
      if (masterConfirm === '') return { ok: false, error: '請在「再輸入一次主密碼」欄再輸入一次。' };
      if (masterPassword !== masterConfirm) return { ok: false, error: '兩次輸入的主密碼不一樣，請再確認一次。' };
      input.masterPassword = masterPassword;
    } else if (!stored?.hasMasterPassword) {
      return { ok: false, error: '請輸入主密碼（要和你其他裝置用的一樣），並在下一欄再輸入一次。' };
    }
  }
  return { ok: true, input };
}
