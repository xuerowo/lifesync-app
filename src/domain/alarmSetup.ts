// 手機版專注計時的「鬧鐘設定」：開始前的檢查、第一次使用的設定步驟和它們的文字、記住用戶答過什麼。
// 純函式，不碰外掛和畫面（tests/alarmSetup.test.ts）。畫面在 Pomodoro/AlarmSetupSheet.tsx（階段 4 WP6）。
// 依據第 4 階段計畫的 P11（設定步驟）、P12（開始前檢查）、P13（不準時的鬧鐘）、P15（省電提示）。
//
// 這裡的文字給只會基本手機操作的人看：短、具體、不出現英文和術語，
// 一律說「通知」「鬧鐘」「跳出來」「鎖定畫面」，不說頻道、前景服務之類的詞。

// ---- 外掛 getStatus() 的內容 ----

/**
 * 外掛 getStatus() 回傳的狀態（欄位同 src/platform/pomodoroAlarmPlugin.ts 的 PomodoroAlarmStatus，
 * 加上階段 4 新增的欄位）。這裡自己定義，不 import 外掛，模組才能保持純粹。
 * 新欄位都是選填：舊版的手機程式沒有它們，沒有就當「不知道」，不可以因此發出警告。
 */
export interface AlarmSetupStatus {
  sdkInt: number;
  manufacturer: string;
  model?: string;
  /** App ID：測試版是 com.lifesync.app.test */
  appId?: string;
  notificationPermission: 'granted' | 'denied' | 'prompt' | 'prompt-with-rationale';
  /** 整個 App 的通知有沒有開（沒有權限也是 false） */
  notificationsEnabled: boolean;
  /** 能不能排準時鬧鐘 */
  canScheduleExactAlarms: boolean;
  /** 已經不受「電池最佳化」限制（小米設成「無限制」不一定會讓它變 true） */
  ignoringBatteryOptimizations: boolean;
  // 舊的欄位，這裡不用（階段 0 的鈴聲頻道，階段 4 之後只是備用）
  alarmChannelEnabled?: boolean;
  alarmChannelImportance?: number;
  countdownChannelEnabled?: boolean;
  // ---- 階段 4 新增 ----
  /** 能不能在螢幕關著時把畫面點亮、直接顯示鬧鐘畫面（Android 14 起要另外允許） */
  canUseFullScreenIntent?: boolean;
  /** 「專注計時時間到」通知（pomodoro_ring_v2）的重要性：4 = 高（會跳出來），0 = 關掉 */
  ringChannelImportance?: number;
  /** 同一項通知在鎖定畫面的顯示方式：-1 = 完全不顯示，0 = 隱藏內容，1 = 全部顯示，-1000 = 沒有特別設定 */
  ringChannelLockscreenVisibility?: number;
  ringChannelEnabled?: boolean;
  /** 鬧鐘音量（0 到 alarmVolumeMax） */
  alarmVolume?: number;
  alarmVolumeMax?: number;
  /** 測試版：假裝不能排準時鬧鐘 */
  debugForceInexact?: boolean;
}

/** Android 的數值（NotificationManager.IMPORTANCE_HIGH、Notification.VISIBILITY_SECRET） */
export const IMPORTANCE_HIGH = 4;
export const VISIBILITY_SECRET = -1;

/** openSettings 能開的頁面（名稱同 plan §3.2 的 AlarmSettingsPage） */
export type AlarmSetupPage =
  | 'notifications'
  | 'ringChannel'
  | 'fullScreenIntent'
  | 'exactAlarm'
  | 'batteryOptimization'
  | 'appDetails'
  | 'xiaomiAutostart'
  | 'xiaomiBattery'
  | 'xiaomiOtherPermissions';

/** 按鈕要做的事 */
export type AlarmSetupAction =
  /** 跳出系統的「允許通知」詢問 */
  | { kind: 'requestNotificationPermission' }
  | { kind: 'openSettings'; page: AlarmSetupPage }
  /** 排一個 delayMs 毫秒後響的試響鈴聲 */
  | { kind: 'testRing'; delayMs: number };

export interface AlarmSetupButton {
  label: string;
  action: AlarmSetupAction;
}

// ---- 小米 ----

const XIAOMI_PATTERN = /xiaomi|redmi|poco/i;

/**
 * 是不是小米（含紅米、POCO）的手機。override 是測試版的手動切換：
 * true／false 直接用它，沒給（undefined／null）才看手機廠牌。
 */
export const isXiaomi = (
  manufacturer: string | null | undefined,
  brand?: string | null,
  override?: boolean | null,
): boolean => {
  if (typeof override === 'boolean') return override;
  return XIAOMI_PATTERN.test(manufacturer ?? '') || XIAOMI_PATTERN.test(brand ?? '');
};

/** 手機上看到的 App 名稱：測試版叫「LifeSync 測試版」 */
export const appNameOf = (appId: string | null | undefined): string =>
  typeof appId === 'string' && appId.endsWith('.test') ? 'LifeSync 測試版' : 'LifeSync';

// ---- P13：不能排準時鬧鐘 ----

export const INEXACT_ALARM_TEXT = '這支手機沒有讓 LifeSync 用準時鬧鐘，時間到可能會晚很久才響（例如 25 分鐘的專注，可能晚將近 20 分鐘）。App 開著時會照時間響。';

/** 系統的「準時鬧鐘」開關頁只有 Android 12（API 31、32）有；13 以上 App 自己就有這個權限，沒有頁面可開 */
export const exactAlarmPageAvailable = (sdkInt: number): boolean => sdkInt >= 31 && sdkInt <= 32;

// ---- P12：開始前的檢查 ----

export type AlarmIssueSeverity = 'warn' | 'info';

export type AlarmIssueId =
  | 'notificationsOff'
  | 'ringChannelOff'
  | 'ringChannelNotHigh'
  | 'ringChannelLockscreenHidden'
  | 'exactAlarmNotAllowed'
  | 'alarmVolumeZero'
  | 'fullScreenNotAllowed';

export interface AlarmIssue {
  id: AlarmIssueId;
  /** warn：會讓鈴聲出問題，開始前要問；info：只是提醒，不擋開始 */
  severity: AlarmIssueSeverity;
  title: string;
  text: string;
  /** 修正的按鈕；沒有可以直接打開的頁面時是 null（文字裡會說怎麼自己調） */
  fix: AlarmSetupButton | null;
  /** 設定步驟裡處理這件事的那一步 */
  stepId: AlarmSetupStepId;
}

/** 通知的修正方式：還沒問過（或被拒絕過一次）就跳出系統詢問，否則打開 App 的通知設定 */
export const notificationFix = (status: Pick<AlarmSetupStatus, 'notificationPermission'>): AlarmSetupButton =>
  status.notificationPermission === 'prompt' || status.notificationPermission === 'prompt-with-rationale'
    ? { label: '允許通知', action: { kind: 'requestNotificationPermission' } }
    : { label: '打開通知設定', action: { kind: 'openSettings', page: 'notifications' } };

const RING_CHANNEL_FIX: AlarmSetupButton = {
  label: '打開這項通知的設定',
  action: { kind: 'openSettings', page: 'ringChannel' },
};

const FULL_SCREEN_FIX: AlarmSetupButton = {
  label: '打開設定',
  action: { kind: 'openSettings', page: 'fullScreenIntent' },
};

const exactAlarmFix = (sdkInt: number): AlarmSetupButton | null =>
  exactAlarmPageAvailable(sdkInt) ? { label: '打開準時鬧鐘的設定', action: { kind: 'openSettings', page: 'exactAlarm' } } : null;

export const VOLUME_HOW_TO = '按一下手機側邊的音量鍵，點音量條旁邊的「⋯」（或設定圖示）打開其他音量，把「鬧鐘」那一條往上拉。也可以到「設定」裡「聲音」或「音效」那一項調。';

/** 鈴聲那項通知被整個關掉（這時只報這一項，不再另外說「不會跳出來」） */
const ringChannelOff = (s: AlarmSetupStatus): boolean => s.ringChannelEnabled === false || s.ringChannelImportance === 0;

const ringChannelNotHigh = (s: AlarmSetupStatus): boolean =>
  typeof s.ringChannelImportance === 'number' && s.ringChannelImportance > 0 && s.ringChannelImportance < IMPORTANCE_HIGH;

const ringChannelLockscreenHidden = (s: AlarmSetupStatus): boolean => s.ringChannelLockscreenVisibility === VISIBILITY_SECRET;

/** 手機程式有沒有回報這項通知的資料（舊版沒有） */
const ringChannelKnown = (s: AlarmSetupStatus): boolean =>
  s.ringChannelImportance !== undefined || s.ringChannelEnabled !== undefined || s.ringChannelLockscreenVisibility !== undefined;

const alarmVolumeZero = (s: AlarmSetupStatus): boolean =>
  s.alarmVolume === 0 && s.alarmVolumeMax !== 0;

/**
 * 從手機狀態找出會讓鈴聲出問題的地方。warn 在前、info 在後，順序固定。
 * 欄位沒有（舊版手機程式）就當沒問題，不發警告。
 */
export const issuesFromStatus = (status: AlarmSetupStatus): AlarmIssue[] => {
  const issues: AlarmIssue[] = [];
  if (status.notificationsEnabled === false) {
    issues.push({
      id: 'notificationsOff',
      severity: 'warn',
      title: 'LifeSync 的通知沒有打開',
      text: '時間到時看不到通知，也沒有「停止鈴聲」的按鈕，要回到 LifeSync 裡才能關掉鈴聲。',
      fix: notificationFix(status),
      stepId: 'notifications',
    });
  }
  if (ringChannelOff(status)) {
    issues.push({
      id: 'ringChannelOff',
      severity: 'warn',
      title: '「專注計時時間到」的通知被關掉了',
      text: '時間到時鈴聲還是會響，但不會出現通知，螢幕關著時也不會亮起來。',
      fix: RING_CHANNEL_FIX,
      stepId: 'ringChannel',
    });
  } else if (ringChannelNotHigh(status)) {
    issues.push({
      id: 'ringChannelNotHigh',
      severity: 'warn',
      title: '時間到的通知不會跳出來',
      text: '時間到時鈴聲還是會響，但通知只會安靜地待在通知列裡，螢幕關著時也不會亮起來。',
      fix: RING_CHANNEL_FIX,
      stepId: 'ringChannel',
    });
  }
  if (!ringChannelOff(status) && ringChannelLockscreenHidden(status)) {
    issues.push({
      id: 'ringChannelLockscreenHidden',
      severity: 'warn',
      title: '鎖定畫面上看不到時間到的通知',
      text: '螢幕鎖著時，要先解鎖才按得到「停止鈴聲」。',
      fix: RING_CHANNEL_FIX,
      stepId: 'ringChannel',
    });
  }
  if (status.canScheduleExactAlarms === false) {
    issues.push({
      id: 'exactAlarmNotAllowed',
      severity: 'warn',
      title: '時間到可能不會準時響',
      text: INEXACT_ALARM_TEXT,
      fix: exactAlarmFix(status.sdkInt),
      stepId: 'exactAlarm',
    });
  }
  if (alarmVolumeZero(status)) {
    issues.push({
      id: 'alarmVolumeZero',
      severity: 'warn',
      title: '鬧鐘音量是 0',
      text: `時間到不會有聲音。${VOLUME_HOW_TO}`,
      fix: null,
      stepId: 'alarmVolume',
    });
  }
  if (status.canUseFullScreenIntent === false) {
    issues.push({
      id: 'fullScreenNotAllowed',
      severity: 'info',
      title: '螢幕關著時不會亮起來',
      text: '時間到時會響，也會有通知，但螢幕不會自己亮起來顯示「停止鈴聲」的大按鈕。',
      fix: FULL_SCREEN_FIX,
      stepId: 'fullScreen',
    });
  }
  return issues;
};

/**
 * 一組問題的代號：只看 warn，代號排序後用逗號接起來（沒有 warn 是空字串）。
 * 用戶按「先這樣，照樣開始」時存下來，下次同樣的問題就不再問。
 */
export const issueHash = (issues: readonly AlarmIssue[]): string =>
  [...new Set(issues.filter(i => i.severity === 'warn').map(i => i.id))].sort().join(',');

export type PreflightDecision = 'start' | 'showSheet';

/**
 * 開始專注前要不要先跳出檢查：沒有 warn → 直接開始；
 * 現在的 warn 全都是用戶上次說「照樣開始」時就有的 → 直接開始（少了幾項也算）；
 * 有新的 warn → 跳出精簡的檢查畫面。只有 info 不擋。
 */
export const preflightDecision = (issues: readonly AlarmIssue[], dismissedHash: string | null | undefined): PreflightDecision => {
  const current = issueHash(issues);
  if (current === '') return 'start';
  const dismissed = new Set((dismissedHash ?? '').split(',').filter(Boolean));
  return current.split(',').every(id => dismissed.has(id)) ? 'start' : 'showSheet';
};

export type BeforeStartDecision = 'fullSetup' | PreflightDecision;

/** 從閒置按「開始專注」時：第一次（還沒做完設定）先帶完整設定，之後才看開始前的檢查 */
export const beforeStartDecision = (record: AlarmSetupRecord, issues: readonly AlarmIssue[]): BeforeStartDecision =>
  record.doneAt == null ? 'fullSetup' : preflightDecision(issues, record.dismissedIssueHash);

// ---- 開始前檢查畫面的文字 ----

export const PREFLIGHT_TEXTS = {
  title: '開始前，有幾件事可能讓鈴聲出問題',
  intro: '可以先按按鈕修好，回到這裡再開始；也可以先不管，照樣開始。',
  startAnyway: '先這樣，照樣開始',
  /** 修好之後（重新檢查沒有 warn 了） */
  allFixed: '都設好了，可以開始了。',
  start: '開始專注',
  /** 只有 info 時，在問題下面的說明 */
  infoNote: '這一項不影響鈴聲，可以之後再設。',
} as const;

// ---- P11：第一次使用的設定步驟 ----

export type AlarmSetupStepId =
  | 'notifications'
  | 'ringChannel'
  | 'exactAlarm'
  | 'fullScreen'
  | 'alarmVolume'
  | 'battery'
  | 'xiaomiAutostart'
  | 'xiaomiRecents'
  | 'xiaomiOtherPermissions'
  | 'testRing';

/** 步驟的固定順序（顯示時跳過不需要的） */
export const ALARM_SETUP_STEP_ORDER: readonly AlarmSetupStepId[] = [
  'notifications',
  'ringChannel',
  'exactAlarm',
  'fullScreen',
  'alarmVolume',
  'xiaomiAutostart',
  'battery',
  'xiaomiRecents',
  'xiaomiOtherPermissions',
  'testRing',
];

export type XiaomiAnswer = 'yes' | 'no';
/** 記錄答案的小米步驟 */
export type XiaomiAnswerKey = 'autostart' | 'battery' | 'otherPermissions';

export interface AlarmSetupContext {
  status: AlarmSetupStatus;
  /** isXiaomi(...) 的結果（測試版可以手動切換） */
  xiaomi: boolean;
}

export interface AlarmSetupStep {
  id: AlarmSetupStepId;
  /** 畫面上的第幾步（從 1 開始，只算顯示出來的） */
  number: number;
  title: string;
  /** 白話說明，一段一行 */
  explanation: string[];
  /** 主要的按鈕；沒有頁面可以開的步驟（例如鎖定在最近使用）是 null */
  button: AlarmSetupButton | null;
  /** 可以不做的步驟 */
  optional: boolean;
  /** 看起來設好了沒：true 設好、false 還沒、null 看不出來（不顯示狀態） */
  looksDone: boolean | null;
  /** 狀態的文字（looksDone 是 null 時也是 null） */
  statusText: string | null;
  /** 小米步驟回來後問的問題（有／沒有）；不問是 null */
  question: string | null;
  /** 答案記在 lifesyncAlarmSetup.xiaomiAnswers 的哪一欄；不記是 null */
  answerKey: XiaomiAnswerKey | null;
  /** 答「沒有」時顯示的自己找的方法（一步一行；不問問題的步驟是空的） */
  fallback: string[];
}

export const ANSWER_LABELS: Readonly<Record<XiaomiAnswer, string>> = { yes: '有', no: '沒有' };

export const SETUP_TEXTS = {
  title: '設定專注計時的鬧鐘',
  intro: '照下面幾步做，時間到時鈴聲才會準時響、你也看得到。每一步按按鈕打開設定，設好後回到這裡。',
  done: '設定好了',
  later: '之後再說',
  /** 設定頁的按鈕：再做一次設定 */
  again: '重新帶我設定',
  looksDone: '看起來已經設好',
  notYet: '還沒設好',
  /** 小米步驟答「有」之後 */
  answeredYes: '好，這一步完成了。',
  /** 小米步驟答「沒有」時，在自己找的方法上面 */
  fallbackIntro: '沒關係，可以照下面自己找：',
  /** 試響已經排好、等它響的時候 */
  testRingWaiting: '10 秒後會響。可以先按電源鍵關螢幕，等它響。',
  /** 試響的通知標題、內文 */
  testRingTitle: '試一次鈴聲',
  testRingText: '這是試響，按「停止鈴聲」就會停。',
} as const;

export const TEST_RING_DELAY_MS = 10_000;

/** 從手機桌面打開 App 資訊頁的方法（小米的幾個「沒有」都從這裡開始） */
const OPEN_APP_INFO = (app: string) =>
  `回到手機桌面，長按「${app}」的圖示，點「應用程式資訊」（或圓圈裡有 i 的小圖示）。`;

const OPEN_APP_INFO_FROM_SETTINGS = (app: string) =>
  `如果長按圖示沒有這個選項：打開「設定」→「應用程式」→「管理應用程式」，在清單裡點「${app}」。`;

interface StepDefinition {
  shown: (ctx: AlarmSetupContext) => boolean;
  build: (ctx: AlarmSetupContext, app: string) => Omit<AlarmSetupStep, 'id' | 'number' | 'statusText'>;
}

const STEP_DEFINITIONS: Readonly<Record<AlarmSetupStepId, StepDefinition>> = {
  notifications: {
    shown: () => true,
    build: ({ status }, app) => ({
      title: `讓 ${app} 可以發通知`,
      explanation: [
        '時間到時，LifeSync 用通知告訴你，通知上也有「停止鈴聲」的按鈕。',
        notificationFix(status).action.kind === 'requestNotificationPermission'
          ? '按下面的按鈕，在跳出來的視窗按「允許」。'
          : '按下面的按鈕，在打開的頁面把「允許通知」（或「顯示通知」）的開關打開。',
      ],
      button: notificationFix(status),
      optional: false,
      looksDone: status.notificationsEnabled === true,
      question: null,
      answerKey: null,
      fallback: [],
    }),
  },
  ringChannel: {
    // 舊版手機程式沒有這項通知的資料，也開不了它的設定頁
    shown: ({ status }) => ringChannelKnown(status),
    build: ({ status }) => {
      const known = ringChannelKnown(status);
      return {
        title: '時間到的通知要會跳出來、鎖定畫面也看得到',
        explanation: [
          '按下面的按鈕，會打開「專注計時時間到」這項通知的設定。',
          '確認三件事：通知的開關是打開的；「懸浮通知」（或「跳出通知」）是打開的；「鎖定畫面」那一項選「顯示」。',
          '聲音不用在這裡設，LifeSync 會自己響。',
        ],
        button: { label: '打開這項通知的設定', action: { kind: 'openSettings', page: 'ringChannel' } },
        optional: false,
        looksDone: known ? !ringChannelOff(status) && !ringChannelNotHigh(status) && !ringChannelLockscreenHidden(status) : null,
        question: null,
        answerKey: null,
        fallback: [],
      };
    },
  },
  exactAlarm: {
    shown: ({ status }) => status.canScheduleExactAlarms === false,
    build: ({ status }) => {
      const fix = exactAlarmFix(status.sdkInt);
      return {
        title: '讓鬧鐘準時響',
        explanation: [
          INEXACT_ALARM_TEXT,
          fix
            ? '按下面的按鈕，在打開的頁面把「鬧鐘和提醒」（或名稱類似）的開關打開。'
            : '這支手機沒有可以直接打開的設定頁。照樣可以用，只是時間到時可能晚一點響。',
        ],
        button: fix,
        optional: false,
        looksDone: status.canScheduleExactAlarms === true,
        question: null,
        answerKey: null,
        fallback: [],
      };
    },
  },
  fullScreen: {
    shown: ({ status }) => status.canUseFullScreenIntent === false,
    build: ({ status }) => ({
      title: '螢幕關著時會亮起來',
      explanation: [
        '時間到時，讓 LifeSync 把螢幕點亮，直接顯示「停止鈴聲」的大按鈕。沒有打開的話，只會有鈴聲和一則通知。',
        '按下面的按鈕，在打開的頁面把「允許全螢幕通知」（或名稱類似）的開關打開。',
      ],
      button: FULL_SCREEN_FIX,
      optional: false,
      looksDone: typeof status.canUseFullScreenIntent === 'boolean' ? status.canUseFullScreenIntent : null,
      question: null,
      answerKey: null,
      fallback: [],
    }),
  },
  alarmVolume: {
    shown: ({ status }) => alarmVolumeZero(status),
    build: ({ status }) => ({
      title: '把鬧鐘音量調大',
      explanation: ['手機的鬧鐘音量現在是 0，時間到不會有聲音。', VOLUME_HOW_TO],
      button: null,
      optional: false,
      looksDone: typeof status.alarmVolume === 'number' ? !alarmVolumeZero(status) : null,
      question: null,
      answerKey: null,
      fallback: [],
    }),
  },
  xiaomiAutostart: {
    shown: ({ xiaomi }) => xiaomi,
    build: (_ctx, app) => ({
      title: '打開「自動啟動」',
      explanation: [
        `小米手機會把在背景的 App 關掉。打開「自動啟動」，${app} 被關掉後，時間到時還能自己起來響鈴。`,
        `按下面的按鈕，在打開的頁面找到「${app}」，把它的開關打開，再回到這裡。`,
      ],
      button: { label: '打開自動啟動的設定', action: { kind: 'openSettings', page: 'xiaomiAutostart' } },
      optional: false,
      looksDone: null,
      question: '有看到這個開關嗎？',
      answerKey: 'autostart',
      fallback: [
        OPEN_APP_INFO(app),
        '在打開的頁面找到「自動啟動」，把開關打開。',
        OPEN_APP_INFO_FROM_SETTINGS(app),
      ],
    }),
  },
  battery: {
    // 小米一定顯示；其他手機只在還受省電限制時顯示
    shown: ({ status, xiaomi }) => xiaomi || status.ignoringBatteryOptimizations === false,
    build: ({ status, xiaomi }, app) => xiaomi
      ? {
        title: '省電策略設成「無限制」',
        explanation: [
          '小米手機為了省電，會限制在背景的 App。設成「無限制」，時間到的鈴聲才不會被擋下來。',
          '按下面的按鈕，在打開的頁面點「無限制」，再回到這裡。',
        ],
        button: { label: '打開省電策略的設定', action: { kind: 'openSettings', page: 'xiaomiBattery' } },
        optional: false,
        // 設成「無限制」不一定會讓系統回報「不受電池最佳化限制」，所以 false 不能說「還沒設好」（P15）
        looksDone: status.ignoringBatteryOptimizations === true ? true : null,
        question: '有看到「無限制」這個選項嗎？',
        answerKey: 'battery',
        fallback: [
          OPEN_APP_INFO(app),
          '在打開的頁面找到「省電策略」（有的手機叫「電池」或「耗電保護」），點進去選「無限制」。',
          OPEN_APP_INFO_FROM_SETTINGS(app),
        ],
      }
      : {
        title: `讓 ${app} 不受省電限制`,
        explanation: [
          '有些手機為了省電，會延後在背景的 App 的鬧鐘。',
          '按下面的按鈕，在跳出來的視窗按「允許」；如果打開的是一張清單，找到 LifeSync，選「不要最佳化」（或「允許」）。',
        ],
        button: { label: '打開省電的設定', action: { kind: 'openSettings', page: 'batteryOptimization' } },
        optional: false,
        looksDone: status.ignoringBatteryOptimizations === true,
        question: null,
        answerKey: null,
        fallback: [],
      },
  },
  xiaomiRecents: {
    shown: ({ xiaomi }) => xiaomi,
    build: (_ctx, app) => ({
      title: `在「最近使用的 App」裡鎖定 ${app}`,
      explanation: [
        `鎖定之後，在最近使用的 App 按「清除全部」，也不會把 ${app} 關掉。`,
        '從螢幕最下面往上滑、停一下（或按畫面下方的方塊按鈕），打開「最近使用的 App」。',
        `長按「${app}」的卡片，點出現的鎖頭圖示。卡片上出現小鎖頭，就是鎖好了。`,
        '這一步沒有設定頁可以直接打開，請照上面自己做。',
      ],
      button: null,
      optional: false,
      looksDone: null,
      question: '卡片上有出現小鎖頭嗎？',
      answerKey: null,
      fallback: [
        '有的版本長按卡片後會跳出一排小圖示，鎖頭是其中一個。',
        '有的版本是按住卡片往下拉一下，放開後就鎖住了。',
        '都找不到也沒關係，可以先跳過這一步，其他設定照樣有幫助。',
      ],
    }),
  },
  xiaomiOtherPermissions: {
    shown: ({ xiaomi }) => xiaomi,
    build: (_ctx, app) => ({
      title: '（可以不做）讓鬧鐘畫面直接跳出來',
      explanation: [
        '小米手機另外有「鎖定畫面顯示」和「後台彈出介面」兩個開關。打開後，螢幕鎖著或正在用別的 App 時，「停止鈴聲」的畫面比較能直接跳出來。',
        '按下面的按鈕，在打開的頁面找到這兩項，都選「允許」，再回到這裡。',
      ],
      button: { label: '打開其他權限的設定', action: { kind: 'openSettings', page: 'xiaomiOtherPermissions' } },
      optional: true,
      looksDone: null,
      question: '有看到這兩個開關嗎？',
      answerKey: 'otherPermissions',
      fallback: [
        OPEN_APP_INFO(app),
        '往下找到「其他權限」，點進去。',
        '把「鎖定畫面顯示」和「後台彈出介面」都選「允許」（名稱可能是「在鎖定畫面上顯示」「在背景執行時顯示彈出視窗」之類的）。',
        OPEN_APP_INFO_FROM_SETTINGS(app),
      ],
    }),
  },
  testRing: {
    shown: () => true,
    build: () => ({
      title: '試一次鈴聲',
      explanation: [
        '按下面的按鈕，10 秒後會響。',
        '可以先按電源鍵把螢幕關掉，確認時間到時螢幕會亮、聽得到鈴聲，再按「停止鈴聲」。',
      ],
      button: { label: '試一次鈴聲（10 秒後響）', action: { kind: 'testRing', delayMs: TEST_RING_DELAY_MS } },
      optional: true,
      looksDone: null,
      question: null,
      answerKey: null,
      fallback: [],
    }),
  },
};

/** 這一步在現在的狀態下要不要顯示 */
export const isStepShown = (id: AlarmSetupStepId, ctx: AlarmSetupContext): boolean => STEP_DEFINITIONS[id].shown(ctx);

/**
 * 設定畫面的步驟。沒給 keepIds：照現在的狀態挑出要顯示的步驟。
 * 給了 keepIds（畫面打開時那份清單的 id）：照樣顯示這些步驟、只更新「看起來設好了沒」，
 * 免得用戶從設定頁回來、狀態變了，步驟就從畫面上消失。
 */
export const alarmSetupSteps = (ctx: AlarmSetupContext, keepIds?: readonly AlarmSetupStepId[]): AlarmSetupStep[] => {
  const app = appNameOf(ctx.status.appId);
  const ids = ALARM_SETUP_STEP_ORDER.filter(id => (keepIds ? keepIds.includes(id) : STEP_DEFINITIONS[id].shown(ctx)));
  return ids.map((id, index) => {
    const built = STEP_DEFINITIONS[id].build(ctx, app);
    const statusText = built.looksDone === true ? SETUP_TEXTS.looksDone : built.looksDone === false ? SETUP_TEXTS.notYet : null;
    return { id, number: index + 1, ...built, statusText };
  });
};

// ---- openSettings 實際打開了哪一頁 ----

const OPENED_PAGE_NAMES: Readonly<Record<string, string>> = {
  notifications: 'LifeSync 的通知設定',
  ringChannel: '「專注計時時間到」這項通知的設定',
  alarmChannel: '鈴聲通知的設定',
  fullScreenIntent: '「全螢幕通知」的設定',
  exactAlarm: '「鬧鐘和提醒」的設定',
  batteryOptimizationRequest: '系統詢問的視窗',
  batteryOptimization: '「電池最佳化」的清單',
  appDetails: 'LifeSync 的「應用程式資訊」頁',
  xiaomiAutostart: '小米的「自動啟動」頁',
  xiaomiBattery: '小米的「省電策略」頁',
  xiaomiOtherPermissions: '小米的「其他權限」頁',
  xiaomiAppDetails: '小米設定裡 LifeSync 的「應用程式資訊」頁',
};

/**
 * 按鈕打開設定頁後的說明。opened 是 openSettings 回傳的 opened；
 * 和這一步想開的頁面不一樣時（例如小米的頁面打不開、改開了 App 資訊頁），說清楚改開了哪一頁。
 */
export const openedPageText = (opened: string, wanted?: AlarmSetupPage): string => {
  const name = OPENED_PAGE_NAMES[opened];
  if (!name) return '已經打開設定頁。';
  // 中文接英文開頭的名稱時中間空一格
  const page = /^[A-Za-z]/.test(name) ? ` ${name}` : name;
  if (wanted === undefined || wanted === opened) return `已經打開${page}。`;
  if (opened === 'notifications' && wanted === 'ringChannel') {
    return '沒能直接打開這項通知，改打開了 LifeSync 的通知設定：請在裡面找「專注計時時間到」，點進去照上面設。';
  }
  return `沒能直接打開那一頁，改打開了${page}。`;
};

// ---- 存在手機上的紀錄 lifesyncAlarmSetup ----

export const ALARM_SETUP_STORAGE_KEY = 'lifesyncAlarmSetup';

export interface XiaomiAnswers {
  autostart: XiaomiAnswer | null;
  battery: XiaomiAnswer | null;
  otherPermissions: XiaomiAnswer | null;
  /** 每一步按鈕最後一次實際打開的頁面（openSettings 回傳的 opened），給測試面板看 */
  opened: Partial<Record<XiaomiAnswerKey, string>>;
}

export interface AlarmSetupRecord {
  v: 1;
  /** 做完完整設定的時間（毫秒）；還沒做完是 null */
  doneAt: number | null;
  /** 用戶按「先這樣，照樣開始」時的 issueHash；沒按過是 null */
  dismissedIssueHash: string | null;
  xiaomiAnswers: XiaomiAnswers;
}

export const defaultAlarmSetupRecord = (): AlarmSetupRecord => ({
  v: 1,
  doneAt: null,
  dismissedIssueHash: null,
  xiaomiAnswers: { autostart: null, battery: null, otherPermissions: null, opened: {} },
});

const ANSWER_KEYS: readonly XiaomiAnswerKey[] = ['autostart', 'battery', 'otherPermissions'];

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const asAnswer = (value: unknown): XiaomiAnswer | null => (value === 'yes' || value === 'no' ? value : null);

/**
 * 讀紀錄。沒有、不是 JSON、版本不對 → 預設值；個別欄位壞掉只把那一欄換回預設，其他照用。
 * 永遠不會丟出錯誤。
 */
export const parseAlarmSetupRecord = (raw: string | null | undefined): AlarmSetupRecord => {
  const record = defaultAlarmSetupRecord();
  if (typeof raw !== 'string' || raw === '') return record;
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return record;
  }
  if (!isRecord(data) || data.v !== 1) return record;
  if (typeof data.doneAt === 'number' && Number.isFinite(data.doneAt)) record.doneAt = data.doneAt;
  if (typeof data.dismissedIssueHash === 'string') record.dismissedIssueHash = data.dismissedIssueHash;
  if (isRecord(data.xiaomiAnswers)) {
    const answers = data.xiaomiAnswers;
    for (const key of ANSWER_KEYS) record.xiaomiAnswers[key] = asAnswer(answers[key]);
    if (isRecord(answers.opened)) {
      for (const key of ANSWER_KEYS) {
        const opened = answers.opened[key];
        if (typeof opened === 'string' && opened !== '') record.xiaomiAnswers.opened[key] = opened;
      }
    }
  }
  return record;
};

export const serializeAlarmSetupRecord = (record: AlarmSetupRecord): string => JSON.stringify({
  v: 1,
  doneAt: record.doneAt,
  dismissedIssueHash: record.dismissedIssueHash,
  xiaomiAnswers: {
    autostart: record.xiaomiAnswers.autostart,
    battery: record.xiaomiAnswers.battery,
    otherPermissions: record.xiaomiAnswers.otherPermissions,
    opened: { ...record.xiaomiAnswers.opened },
  },
});

/** 和 localStorage 一樣的介面（只用到這兩個方法） */
export type AlarmSetupStorage = Pick<Storage, 'getItem' | 'setItem'>;

/** 從 storage 讀；讀不到（包括 storage 本身出錯）就是預設值 */
export const loadAlarmSetupRecord = (storage: AlarmSetupStorage): AlarmSetupRecord => {
  try {
    return parseAlarmSetupRecord(storage.getItem(ALARM_SETUP_STORAGE_KEY));
  } catch {
    return defaultAlarmSetupRecord();
  }
};

/** 存進 storage；存不進去（例如空間滿了）回傳 false，不丟錯誤 */
export const saveAlarmSetupRecord = (storage: AlarmSetupStorage, record: AlarmSetupRecord): boolean => {
  try {
    storage.setItem(ALARM_SETUP_STORAGE_KEY, serializeAlarmSetupRecord(record));
    return true;
  } catch {
    return false;
  }
};

// 改紀錄的小工具：都回傳新的物件，不改原本的

/** 做完（或按「設定好了」）完整設定 */
export const markSetupDone = (record: AlarmSetupRecord, nowMs: number): AlarmSetupRecord => ({ ...record, doneAt: nowMs });

/** 用戶按了「先這樣，照樣開始」 */
export const dismissIssues = (record: AlarmSetupRecord, issues: readonly AlarmIssue[]): AlarmSetupRecord => ({
  ...record,
  dismissedIssueHash: issueHash(issues),
});

/** 記下小米某一步的答案（有／沒有） */
export const withXiaomiAnswer = (record: AlarmSetupRecord, key: XiaomiAnswerKey, answer: XiaomiAnswer): AlarmSetupRecord => ({
  ...record,
  xiaomiAnswers: { ...record.xiaomiAnswers, [key]: answer, opened: { ...record.xiaomiAnswers.opened } },
});

/** 記下小米某一步的按鈕實際打開了哪一頁 */
export const withXiaomiOpened = (record: AlarmSetupRecord, key: XiaomiAnswerKey, opened: string): AlarmSetupRecord => ({
  ...record,
  xiaomiAnswers: { ...record.xiaomiAnswers, opened: { ...record.xiaomiAnswers.opened, [key]: opened } },
});
