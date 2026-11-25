// 手機設定頁「雲端同步」裡的「雲端設定」（第 2 階段計畫 D11）：
// - 測試版：只顯示建置時內建的測試用設定（電腦上的模擬雲端），不能改；可以測試連線
// - 正式版：填 WebDAV 網址、使用者名稱、應用程式密碼、主密碼（兩次）→「測試連線」「儲存並同步」。
//   存過的密碼永遠不會顯示回來（欄位留空＝沿用，規則見 src/domain/phoneCloudForm.ts）
// 另外有 PhoneSyncFallback：手機的同步控制器還沒建好或建不起來時，代替整個「雲端同步」區塊。
//
// phoneSync.ts 只用動態載入（只有手機會走到這裡；電腦版絕不能載入它，tests/desktopSync.test.ts）。
import { useEffect, useState } from 'react';
import { AlertTriangle, ChevronDown, CloudCog, ExternalLink, HelpCircle, KeyRound } from 'lucide-react';
import { INSECURE_URL_WARNING, isInsecureWebdavUrl } from '../../domain/masterPassword.ts';
import {
  APP_PASSWORD_HELP_INTRO,
  APP_PASSWORD_HELP_SAME_AS_DESKTOP,
  APP_PASSWORD_HELP_SEPARATE,
  APP_PASSWORD_HELP_STEPS,
  APP_PASSWORD_HELP_TITLE,
  KOOFR_WEBSITE_LINK_TEXT,
  KOOFR_WEBSITE_URL,
} from '../../domain/phoneCloudHelpText.ts';
import {
  PHONE_CLOUD_SETTINGS_HEADING,
  PHONE_MASTER_HINT,
  PHONE_PANEL_TITLE,
  PHONE_PASSWORD_HINT,
  PHONE_SAVED_SECRET_PLACEHOLDER,
  PHONE_SECRETS_NOTE,
  PHONE_SYNC_STARTING_TEXT,
  PHONE_TEST_BADGE,
  PHONE_TEST_CLOUD_INTRO,
  PHONE_TEST_CLOUD_SECRETS,
  PHONE_TEST_CONFIG_MISSING_TEXT,
  PHONE_URL_HINT,
  PHONE_USER_CONFIG_UNREADABLE_TEXT,
  phoneSyncStartupErrorText,
} from '../../domain/newSyncText.ts';
import type { SyncTextDevice } from '../../domain/newSyncText.ts';
import { initialPhoneCloudForm } from '../../domain/phoneCloudForm.ts';
import type { PhoneCloudFormValues } from '../../domain/phoneCloudForm.ts';
import { getDesktopSync } from '../../platform/desktopSync.ts';
import type { PhoneCloud } from '../../platform/phoneSync.ts';
import { loadPhoneCloudState, savePhoneCloud, testPhoneCloud } from './phoneCloudFlow.ts';
import type { PhoneCloudMessage, PhoneCloudState } from './phoneCloudFlow.ts';

const TONE_CLASS: Record<PhoneCloudMessage['tone'], string> = {
  ok: 'bg-emerald-50 border-emerald-200 text-emerald-800',
  warning: 'bg-amber-50 border-amber-200 text-amber-800',
  error: 'bg-rose-50 border-rose-200 text-rose-700',
};

const buttonClass =
  'px-4 py-2 rounded-2xl bg-white border-2 border-sky-300 text-sky-700 text-xs md:text-sm font-black hover:bg-sky-50 transition-colors disabled:opacity-40 disabled:cursor-not-allowed';
const primaryButtonClass =
  'px-4 py-2 rounded-2xl bg-sky-500 border-2 border-sky-500 text-white text-xs md:text-sm font-black hover:bg-sky-600 transition-colors disabled:opacity-40 disabled:cursor-not-allowed';
const inputClass =
  'w-full px-4 py-3 rounded-2xl bg-white border-2 border-sky-100 focus:border-sky-400 outline-none text-sm font-medium text-sky-900';
// 按鈕列：手機上（768 以下）排成一個一個整排寬，「測試連線」不會被擠成好幾行
const buttonRowClass = 'flex flex-wrap gap-3 max-md:flex-col';
const labelClass ='block text-xs md:text-sm font-bold text-sky-700 mb-1';
const hintClass = 'mt-1 text-[11px] md:text-xs font-bold text-sky-600 leading-relaxed';

// 手機鍵盤不要自動大寫、自動修正（網址、帳號、密碼都會被改壞）
const plainInputProps = { autoCapitalize: 'none', autoCorrect: 'off', spellCheck: false, autoComplete: 'off' } as const;

export interface PhoneCloudSettingsViewProps {
  state: PhoneCloudState;
  values: PhoneCloudFormValues;
  onChange: (patch: Partial<PhoneCloudFormValues>) => void;
  showSecrets: boolean;
  onShowSecrets: (show: boolean) => void;
  busy: 'test' | 'save' | null;
  message: PhoneCloudMessage | null;
  onTest: () => void;
  onSave: () => void;
}

/**
 * 「怎麼建立應用程式密碼？」：點了才展開的說明（S13）。按鈕和連結都至少 44 px 高，手機上的字至少 12 px。
 * 展開與否只是畫面狀態，不存。
 */
export const AppPasswordHelp = ({ defaultOpen = false }: { defaultOpen?: boolean }) => {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <div className="mt-2 rounded-2xl border border-sky-100 bg-sky-50/60">
      <button
        type="button"
        aria-expanded={open}
        aria-controls="phone-app-password-help"
        onClick={() => setOpen((v) => !v)}
        className="w-full min-h-[44px] px-3 py-2 flex items-center gap-2 text-left text-xs md:text-sm font-black text-sky-700"
      >
        <HelpCircle className="w-4 h-4 shrink-0 text-sky-500" />
        <span className="flex-1">{APP_PASSWORD_HELP_TITLE}</span>
        <ChevronDown className={`w-4 h-4 shrink-0 transition-transform ${open ? 'rotate-180' : ''}`} />
      </button>
      {open && (
        <div id="phone-app-password-help" className="px-3 pb-3 space-y-2 text-xs md:text-sm font-bold text-sky-800 leading-relaxed">
          <p>{APP_PASSWORD_HELP_INTRO}</p>
          <ol className="list-decimal pl-5 space-y-1">
            {APP_PASSWORD_HELP_STEPS.map((step) => (
              <li key={step}>{step}</li>
            ))}
          </ol>
          <p>{APP_PASSWORD_HELP_SEPARATE}</p>
          <p>{APP_PASSWORD_HELP_SAME_AS_DESKTOP}</p>
          <a
            href={KOOFR_WEBSITE_URL}
            target="_blank"
            className="min-h-[44px] px-4 inline-flex items-center gap-2 rounded-2xl bg-white border-2 border-sky-300 text-sky-700 font-black hover:bg-sky-50 transition-colors"
          >
            {KOOFR_WEBSITE_LINK_TEXT} <ExternalLink className="w-4 h-4 shrink-0" />
          </a>
        </div>
      )}
    </div>
  );
};

const MessageBox = ({ message }: { message: PhoneCloudMessage | null }) =>
  message ? (
    <p role="status" className={`p-3 rounded-2xl border text-xs md:text-sm font-bold whitespace-pre-line break-all ${TONE_CLASS[message.tone]}`}>
      {message.text}
    </p>
  ) : null;

/** 只負責顯示（狀態、表單內容由 PhoneCloudSettings 管；測試直接畫這個） */
export const PhoneCloudSettingsView = ({
  state,
  values,
  onChange,
  showSecrets,
  onShowSecrets,
  busy,
  message,
  onTest,
  onSave,
}: PhoneCloudSettingsViewProps) => {
  const heading = (
    <h3 className="text-base md:text-lg font-black text-sky-900 flex items-center gap-2">
      <KeyRound className="w-5 h-5 text-violet-500" /> {PHONE_CLOUD_SETTINGS_HEADING}
    </h3>
  );
  const box = 'p-4 md:p-5 rounded-2xl bg-white/70 border border-sky-100 space-y-3';

  if (state.kind === 'loading') {
    return (
      <div className={box}>
        {heading}
        <p className="text-xs md:text-sm font-bold text-sky-600">正在讀取雲端設定……</p>
      </div>
    );
  }
  if (state.kind === 'error') {
    return (
      <div className={box}>
        {heading}
        <p className="text-xs md:text-sm font-bold text-rose-600 whitespace-pre-line break-all">{state.error}</p>
      </div>
    );
  }

  if (state.kind === 'test') {
    const { config } = state;
    return (
      <div className={box}>
        {heading}
        <p className="text-[11px] md:text-xs font-bold text-sky-700 leading-relaxed">{PHONE_TEST_CLOUD_INTRO}</p>
        {config.status === 'ok' ? (
          <dl className="text-xs md:text-sm font-bold text-sky-900 space-y-1.5">
            <div>
              <dt className="text-sky-600">WebDAV 伺服器網址</dt>
              <dd className="break-all">{config.url}</dd>
            </div>
            <div>
              <dt className="text-sky-600">使用者名稱</dt>
              <dd className="break-all">{config.username}</dd>
            </div>
            <div>
              <dt className="text-sky-600">應用程式密碼和主密碼</dt>
              <dd>{PHONE_TEST_CLOUD_SECRETS}</dd>
            </div>
          </dl>
        ) : (
          <p className="text-xs md:text-sm font-bold text-rose-600 break-all">
            {config.status === 'missing'
              ? PHONE_TEST_CONFIG_MISSING_TEXT
              : config.status === 'error'
                ? `讀不到測試用的雲端設定：${config.error}`
                : '這個版本沒有內建測試用的雲端設定。'}
          </p>
        )}
        <div className={buttonRowClass}>
          <button type="button" onClick={onTest} disabled={busy !== null || config.status !== 'ok'} className={buttonClass}>
            {busy === 'test' ? '測試中……' : '測試連線'}
          </button>
        </div>
        <MessageBox message={message} />
      </div>
    );
  }

  const { stored, unreadable } = state;
  const secretType = showSecrets ? 'text' : 'password';
  return (
    <div className={box}>
      {heading}
      <p className="text-[11px] md:text-xs font-bold text-sky-700 leading-relaxed">{PHONE_SECRETS_NOTE}</p>
      {unreadable && (
        <p role="alert" className="flex items-start gap-2 p-3 rounded-2xl bg-amber-50 border border-amber-200 text-xs md:text-sm font-bold text-amber-800">
          <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" /> {PHONE_USER_CONFIG_UNREADABLE_TEXT}
        </p>
      )}
      <form
        className="space-y-3"
        onSubmit={(e) => {
          e.preventDefault();
          onSave();
        }}
      >
        <div>
          <label htmlFor="phone-cloud-url" className={labelClass}>
            WebDAV 伺服器網址
          </label>
          <input
            id="phone-cloud-url"
            type="url"
            inputMode="url"
            value={values.url}
            onChange={(e) => onChange({ url: e.target.value })}
            placeholder="https://app.koofr.net/dav/Koofr"
            className={inputClass}
            {...plainInputProps}
          />
          <p className={hintClass}>{PHONE_URL_HINT}</p>
          {isInsecureWebdavUrl(values.url) && (
            <p role="alert" className="mt-2 flex items-start gap-2 p-3 rounded-2xl bg-amber-50 border border-amber-200 text-[11px] md:text-xs font-bold text-amber-800 leading-relaxed">
              <AlertTriangle className="w-4 h-4 shrink-0 text-amber-500 mt-0.5" />
              {INSECURE_URL_WARNING}
            </p>
          )}
        </div>
        <div>
          <label htmlFor="phone-cloud-username" className={labelClass}>
            使用者名稱
          </label>
          <input
            id="phone-cloud-username"
            type="text"
            value={values.username}
            onChange={(e) => onChange({ username: e.target.value })}
            placeholder="example@email.com"
            className={inputClass}
            {...plainInputProps}
          />
        </div>
        <div>
          <label htmlFor="phone-cloud-password" className={labelClass}>
            應用程式密碼
          </label>
          <input
            id="phone-cloud-password"
            type={secretType}
            value={values.password}
            onChange={(e) => onChange({ password: e.target.value })}
            placeholder={stored?.hasPassword ? PHONE_SAVED_SECRET_PLACEHOLDER : '應用程式專用密碼'}
            className={inputClass}
            {...plainInputProps}
          />
          <p className={hintClass}>{PHONE_PASSWORD_HINT}</p>
          <AppPasswordHelp />
        </div>
        <div>
          <label htmlFor="phone-cloud-master" className={labelClass}>
            資料加密主密碼
          </label>
          <input
            id="phone-cloud-master"
            type={secretType}
            value={values.masterPassword}
            onChange={(e) => onChange({ masterPassword: e.target.value })}
            placeholder={stored?.hasMasterPassword ? PHONE_SAVED_SECRET_PLACEHOLDER : '忘記這組密碼，雲端上的資料就打不開'}
            className={inputClass}
            {...plainInputProps}
          />
          <p className={hintClass}>{PHONE_MASTER_HINT}</p>
        </div>
        <div>
          <label htmlFor="phone-cloud-master-confirm" className={labelClass}>
            再輸入一次主密碼
          </label>
          <input
            id="phone-cloud-master-confirm"
            type={secretType}
            value={values.masterConfirm}
            onChange={(e) => onChange({ masterConfirm: e.target.value })}
            placeholder={stored?.hasMasterPassword ? '要改主密碼時才需要填' : '兩次要一樣'}
            className={inputClass}
            {...plainInputProps}
          />
        </div>
        <label className="flex items-center gap-2 text-xs md:text-sm font-bold text-sky-700">
          <input type="checkbox" checked={showSecrets} onChange={(e) => onShowSecrets(e.target.checked)} className="w-4 h-4" />
          顯示我輸入的密碼
        </label>
        <div className={buttonRowClass}>
          <button type="button" onClick={onTest} disabled={busy !== null} className={buttonClass}>
            {busy === 'test' ? '測試中……' : '測試連線'}
          </button>
          <button type="submit" disabled={busy !== null} className={primaryButtonClass}>
            {busy === 'save' ? '儲存並同步中……' : '儲存並同步'}
          </button>
        </div>
      </form>
      <MessageBox message={message} />
    </div>
  );
};

type PhoneCloudModule = { phoneCloud: PhoneCloud };

/** 動態載入 phoneSync.ts（只在手機上） */
const loadPhoneCloud = (): Promise<PhoneCloud> => import('../../platform/phoneSync.ts').then((m: PhoneCloudModule) => m.phoneCloud);

interface PhoneCloudSettingsProps {
  /** 手機測試版（只影響說法；顯示哪一種設定看雲端設定外掛回報的是測試版還是正式版） */
  testBuild: boolean;
}

const PhoneCloudSettings = ({ testBuild }: PhoneCloudSettingsProps) => {
  const [state, setState] = useState<PhoneCloudState>({ kind: 'loading' });
  const [values, setValues] = useState<PhoneCloudFormValues>(() => initialPhoneCloudForm(null));
  const [showSecrets, setShowSecrets] = useState(false);
  const [busy, setBusy] = useState<'test' | 'save' | null>(null);
  const [message, setMessage] = useState<PhoneCloudMessage | null>(null);
  const device: SyncTextDevice = testBuild ? 'phoneTest' : 'phoneUser';

  const reload = async (): Promise<void> => {
    const next = await loadPhoneCloudState(await loadPhoneCloud());
    setState(next);
    if (next.kind === 'user') setValues(initialPhoneCloudForm(next.stored));
  };

  useEffect(() => {
    let alive = true;
    loadPhoneCloud()
      .then(loadPhoneCloudState)
      .then(
        (next) => {
          if (!alive) return;
          setState(next);
          if (next.kind === 'user') setValues(initialPhoneCloudForm(next.stored));
        },
        (e: unknown) => {
          if (alive) setState({ kind: 'error', error: `讀不到雲端設定：${e instanceof Error ? e.message : String(e)}` });
        },
      );
    return () => {
      alive = false;
    };
  }, []);

  const stored = state.kind === 'user' ? state.stored : null;

  const run = async (kind: 'test' | 'save', fn: (cloud: PhoneCloud) => Promise<void>) => {
    if (busy) return;
    setBusy(kind);
    setMessage(null);
    try {
      await fn(await loadPhoneCloud());
    } catch (e) {
      setMessage({ tone: 'error', text: `發生錯誤：${e instanceof Error ? e.message : String(e)}` });
    } finally {
      setBusy(null);
    }
  };

  const handleTest = () =>
    run('test', async (cloud) => {
      setMessage(await testPhoneCloud(cloud, state.kind === 'user' ? values : null, stored, device));
    });

  const handleSave = () =>
    run('save', async (cloud) => {
      const result = await savePhoneCloud(cloud, values, stored);
      // 存好了：重新讀一次（欄位換成存好的網址、帳號，密碼欄清空）
      if (result.saved) await reload();
      setMessage(result.message);
    });

  return (
    <PhoneCloudSettingsView
      state={state}
      values={values}
      onChange={(patch) => setValues((v) => ({ ...v, ...patch }))}
      showSecrets={showSecrets}
      onShowSecrets={setShowSecrets}
      busy={busy}
      message={message}
      onTest={handleTest}
      onSave={handleSave}
    />
  );
};

export default PhoneCloudSettings;

/**
 * 手機的同步控制器還沒建好（剛打開 App）或建不起來時，代替整個「雲端同步」區塊。
 * 建不起來的原因在 phoneSync.ts 的 getPhoneSyncStartupError()
 */
export const PhoneSyncFallback = ({ testBuild }: { testBuild: boolean }) => {
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    // 等控制器建好（getDesktopSync 整個 App 只建一次，這裡拿到的是同一個結果）：建起來了，設定頁會換成真正的面板；
    // 建不起來（null）才顯示原因
    void getDesktopSync()
      .then(async (sync) => {
        if (sync) return null;
        const m: { getPhoneSyncStartupError: () => string | null } = await import('../../platform/phoneSync.ts');
        return m.getPhoneSyncStartupError() ?? '新同步沒有啟動（原因不明）';
      })
      .catch((e: unknown) => (e instanceof Error ? e.message : String(e)))
      .then((reason) => {
        if (alive) setError(reason);
      });
    return () => {
      alive = false;
    };
  }, []);
  return (
    <div className="bg-white/40 backdrop-blur-xl rounded-3xl md:rounded-[48px] p-6 md:p-12 border-2 border-dashed border-violet-300 shadow-xl text-sky-950 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-xl md:text-2xl font-black text-sky-900 flex items-center gap-3">
          <CloudCog className="w-6 h-6 md:w-8 md:h-8 text-violet-500" /> {PHONE_PANEL_TITLE}
        </h2>
        {testBuild && <span className="px-3 py-1 rounded-full bg-violet-100 text-violet-700 text-[10px] md:text-xs font-black">{PHONE_TEST_BADGE}</span>}
      </div>
      <p className={`text-xs md:text-sm font-bold whitespace-pre-line break-all ${error ? 'text-rose-600' : 'text-sky-700'}`}>
        {error ? phoneSyncStartupErrorText(error) : PHONE_SYNC_STARTING_TEXT}
      </p>
    </div>
  );
};
