// 專注計時鬧鐘的模擬器自動測試（第 4 階段計畫 §6 的 E1–E19，WP8）。
//
// 用法（在專案資料夾執行；同一時間只跑一份；只准模擬器）：
//   npm run phone:pomodoro-e2e
//   npm run phone:pomodoro-e2e -- --skip-build          不重新建置 APK，用 android/app/build/outputs/apk/dev/debug/app-dev-debug.apk
//   npm run phone:pomodoro-e2e -- --only E1,E7          只跑這幾個情境
//   npm run phone:pomodoro-e2e -- --serial emulator-5556   指定模擬器（有好幾台時）
//   npm run phone:pomodoro-e2e -- --avd <名稱>          沒有開著的模擬器時要開哪一台（預設 Medium_Phone_API_36.0）
//   npm run phone:pomodoro-e2e -- --out <資料夾>        證據（截圖、dumpsys、report.md）放哪裡；一定要在系統暫存資料夾裡
//
// 做的事：
// 1. 建置測試版 APK（npm run android:apk；cap sync 改寫的兩個 Gradle 檔建置完原樣改回去）、安裝、清掉測試版 App 的資料
// 2. 經過 CDP（WebView 的遠端除錯）操作畫面、讀測試版才有的 window.__lifesyncPomodoroDebug；經過 adb 關螢幕、拉通知列、
//    強制停止、重開機、改權限，並用 dumpsys 看鬧鐘、前景服務、通知、聲音、鎖定畫面
// 3. 每個情境印出 PASS／FAIL／MANUAL（要人看截圖確認）和證據；最後寫 report.md、report.json
//
// 安全規則：
// - 只碰測試版 App（com.lifesync.app.test）；只用 emulator-* 裝置（這支程式會重開機、強制停止、清資料、改權限，絕不用在實體手機）
// - 改過的模擬器設定（鎖定畫面、音量、全螢幕通知權限、通知權限、省電、打瞌睡、螢幕逾時）結束時一律改回原本的值
// - 不開假雲端、不碰 data\、%APPDATA%\lifesync-app\；不執行 npm run dev／server／dev:all
// - 連接埠轉送只移除自己加的

import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { attachToPage } from './cdp.ts';
import type { CdpSession } from './cdp.ts';
import {
  APK_REL,
  Adb,
  Cleanup,
  DEFAULT_AVD,
  TEST_APP_ID,
  TestApp,
  assertSafeWorkDir,
  findOrStartEmulator,
  freePort,
  isEmulatorSerial,
  runBuild,
  stamp,
} from './phone-e2e.ts';
import { defaultAdbPath } from './sync-compare.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '..');

export const PKG = TEST_APP_ID;
export const MAIN_ACTIVITY_SHORT = 'com.lifesync.app.MainActivity';
export const RINGING_ACTIVITY = 'com.lifesync.app.alarm.AlarmRingingActivity';
export const RINGING_SERVICE = 'com.lifesync.app.alarm.RingingService';
export const FIRE_TAG = '*walarm*:com.lifesync.app.alarm.FIRE';
/** 計時中的常駐通知、響鈴服務的通知 */
export const ONGOING_NOTIFICATION_ID = 7100;
export const RING_NOTIFICATION_ID = 7102;
export const RING_CHANNEL = 'pomodoro_ring_v2';
/** systemExempted 前景服務類型 */
export const FGS_SYSTEM_EXEMPTED = 0x400;
const HOOK = 'window.__lifesyncPomodoroDebug';
const PLUGIN = 'window.Capacitor.Plugins.PomodoroAlarm';

export const POMODORO_SCENARIO_IDS = [
  'E1', 'E2', 'E3', 'E4', 'E5', 'E6', 'E7', 'E8', 'E9', 'E10',
  'E11', 'E12', 'E13', 'E14', 'E15', 'E16', 'E17', 'E18', 'E19',
] as const;
export type PomodoroScenarioId = (typeof POMODORO_SCENARIO_IDS)[number];

export const POMODORO_TITLES: Record<PomodoroScenarioId, string> = {
  E1: 'App 開著時間到：準時、跳出通知、只有一個聲音、畫面停在「先關掉鈴聲」',
  E2: '關螢幕（有鎖定畫面）：螢幕亮起來、鎖定畫面上出現「停止鈴聲」畫面；按了就停，App 之後顯示「鈴聲已關掉」',
  E3: '響的時候拉下通知列：照樣響',
  E4: '強制打瞌睡模式 2 分鐘：照樣準時',
  E5: '滑掉正在響的通知：鈴聲停（或重貼通知）',
  E6: '響的時候按「先關掉鈴聲」「開始休息」「繼續心流」「結束」：聲音停、下一個鬧鐘對',
  E7: '剩 40 秒時暫停、等 2 分鐘、按 ▶：暫停中不響、通知寫「已暫停・剩 0:40」、▶ 之後 40 秒響',
  E8: '從最近使用滑掉、再 am kill：照樣響；打開後在等下一步、沒有暫停',
  E9: '剩 3 分鐘時強制停止、1 分鐘後打開：暫停在強制停止那時（±1 秒）、說明寫「被強制停止」、鬧鐘不在了',
  E10: 'svc power reboot（有關機廣播）、再 adb reboot（沒有）：各自暫停在關機時、最後確定還在跑的時候',
  E11: '心流：保護鬧鐘不是「鬧鐘時鐘」、狀態列沒有鬧鐘圖示；強制停止 → 暫停',
  E12: '假裝沒有準時鬧鐘：開始前警告；App 開著時照時間補響；紀錄 exact:false',
  E13: '不給全螢幕通知權限：設定裡有說明和按鈕；時間到只有通知和聲音',
  E14: '收回通知權限：開始前警告；照樣有聲音；在 App 裡關得掉',
  E15: '鬧鐘音量 0：開始前警告',
  E16: '「專注計時時間到」頻道調低：開始前警告，按鈕打開那個頻道的設定',
  E17: '專注中 adb install -r（更新 App）',
  E18: '當成小米手機的鬧鐘設定：每個按鈕都打開東西，回答記下來、測試面板看得到',
  E19: '返回鍵：設定面板關掉；全螢幕「停止鈴聲」畫面關掉但鈴聲照響',
};

// ── 參數 ─────────────────────────────────────────────────────────────────────

export class PomodoroE2eArgsError extends Error {}

export interface PomodoroE2eOptions {
  serial: string | null;
  skipBuild: boolean;
  avd: string;
  only: Set<PomodoroScenarioId> | null;
  outDir: string | null;
  help: boolean;
}

const AVD_PATTERN = /^[A-Za-z0-9._-]{1,100}$/;

export function parsePomodoroE2eArgs(argv: string[]): PomodoroE2eOptions {
  const options: PomodoroE2eOptions = { serial: null, skipBuild: false, avd: DEFAULT_AVD, only: null, outDir: null, help: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const value = () => {
      const v = argv[++i];
      if (v === undefined || v.startsWith('--')) throw new PomodoroE2eArgsError(`${arg} 後面要接值`);
      return v;
    };
    if (arg === '--serial') {
      const v = value();
      if (!isEmulatorSerial(v)) throw new PomodoroE2eArgsError(`只准用模擬器（emulator-數字）：${v}。這支程式會重開機、強制停止、清資料，不能用在實體手機`);
      options.serial = v;
    } else if (arg === '--allow-physical') {
      throw new PomodoroE2eArgsError('這支程式不支援實體手機（會重開機、強制停止、清資料、改權限）');
    } else if (arg === '--skip-build') options.skipBuild = true;
    else if (arg === '--avd') {
      const v = value();
      if (!AVD_PATTERN.test(v)) throw new PomodoroE2eArgsError(`模擬器名稱不合格：${v}`);
      options.avd = v;
    } else if (arg === '--only') {
      const ids = value()
        .split(',')
        .map((s) => s.trim().toUpperCase())
        .filter(Boolean);
      const bad = ids.filter((id) => !(POMODORO_SCENARIO_IDS as readonly string[]).includes(id));
      if (bad.length || ids.length === 0) throw new PomodoroE2eArgsError(`--only 只能填 E1～E19（用逗號分開）：${bad.join(', ') || '(空的)'}`);
      options.only = new Set(ids as PomodoroScenarioId[]);
    } else if (arg === '--out') options.outDir = value();
    else if (arg === '--help' || arg === '-h') options.help = true;
    else throw new PomodoroE2eArgsError(`看不懂的參數：${arg}`);
  }
  return options;
}

export function pomodoroScenariosToRun(only: Set<PomodoroScenarioId> | null): PomodoroScenarioId[] {
  return POMODORO_SCENARIO_IDS.filter((id) => !only || only.has(id));
}

// ── dumpsys／uiautomator 的解析（純函式，tests/pomodoroE2e.test.ts 有測）─────────

export interface PendingAlarm {
  /** RTC_WAKEUP、ELAPSED… */
  type: string;
  pkg: string;
  /** 原本要求的時間（RTC 是 1970 年起的毫秒） */
  origWhenMs: number;
  tag: string | null;
  /** 有 Alarm clock: 子區塊（setAlarmClock 排的，狀態列有鬧鐘圖示） */
  alarmClock: boolean;
  /** window=0 是準時；其他是時間窗（原始字串） */
  window: string | null;
}

/** `dumpsys alarm` 的「pending alarms」區塊裡屬於 pkg 的鬧鐘 */
export function parsePendingAlarms(dump: string, pkg: string): PendingAlarm[] {
  const lines = dump.split(/\r?\n/);
  const start = lines.findIndex((l) => /^\s+\d+ pending alarms:/.test(l));
  if (start < 0) return [];
  const out: PendingAlarm[] = [];
  let cur: PendingAlarm | null = null;
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i];
    if (line.trim() === '') continue;
    const indent = line.length - line.trimStart().length;
    if (indent <= 2) break;
    const head = /^\s{4}(\S+) #\d+: Alarm\{\S+ type \d+ origWhen (-?\d+) whenElapsed -?\d+ (\S+)\}/.exec(line);
    if (head) {
      cur = head[3] === pkg ? { type: head[1], pkg: head[3], origWhenMs: Number(head[2]), tag: null, alarmClock: false, window: null } : null;
      if (cur) out.push(cur);
      continue;
    }
    if (!cur) continue;
    const tag = /^\s+tag=(\S+)/.exec(line);
    if (tag) cur.tag = tag[1];
    const win = /\bwindow=(\S+)/.exec(line);
    if (win && /^\s+type=/.test(line)) cur.window = win[1];
    if (/^\s+Alarm clock:/.test(line)) cur.alarmClock = true;
  }
  return out;
}

export interface NotificationInfo {
  id: number;
  importance: number;
  channel: string | null;
  title: string | null;
  text: string | null;
  flags: string | null;
}

/** `dumpsys notification --noredact` 的「Notification List」裡屬於 pkg 的通知 */
export function parseNotifications(dump: string, pkg: string): NotificationInfo[] {
  const lines = dump.split(/\r?\n/);
  const out: NotificationInfo[] = [];
  let cur: NotificationInfo | null = null;
  let inList = false;
  for (const line of lines) {
    if (/^\s+Notification List:/.test(line)) {
      inList = true;
      continue;
    }
    if (!inList) continue;
    const indent = line.length - line.trimStart().length;
    if (line.trim() !== '' && indent <= 2) break;
    const head = /^\s{4}NotificationRecord\(\S+ pkg=(\S+) user=\S+ id=(-?\d+) tag=\S+ importance=(-?\d+) .*?Notification\(channel=(\S+)/.exec(line);
    if (head) {
      cur = head[1] === pkg ? { id: Number(head[2]), importance: Number(head[3]), channel: head[4], title: null, text: null, flags: null } : null;
      if (cur) out.push(cur);
      continue;
    }
    if (!cur) continue;
    const title = /^\s+android\.title=String \((.*)\)$/.exec(line);
    if (title) cur.title = title[1];
    const text = /^\s+android\.text=String \((.*)\)$/.exec(line);
    if (text) cur.text = text[1];
    const flags = /^\s{6}flags=(\S+)/.exec(line);
    if (flags) cur.flags = flags[1];
  }
  return out;
}

export interface ServiceInfo {
  /** 完整類別名稱 */
  name: string;
  foreground: boolean;
  /** foregroundServiceType（types=0x…）；不是前景服務時 null */
  types: number | null;
  foregroundId: number | null;
}

/** `dumpsys activity services <pkg>` 的服務清單 */
export function parseServices(dump: string): ServiceInfo[] {
  const out: ServiceInfo[] = [];
  let cur: ServiceInfo | null = null;
  for (const line of dump.split(/\r?\n/)) {
    const head = /^\s*\* ServiceRecord\{\S+ \S+ ([^/\s]+)\/(\S+?)(?:\s|\})/.exec(line);
    if (head) {
      const cls = head[2].startsWith('.') ? head[1] + head[2] : head[2];
      cur = { name: cls, foreground: false, types: null, foregroundId: null };
      out.push(cur);
      continue;
    }
    if (!cur) continue;
    const fg = /isForeground=(true|false) foregroundId=(-?\d+)\s+types=0x([0-9a-fA-F]+)/.exec(line);
    if (fg) {
      cur.foreground = fg[1] === 'true';
      cur.foregroundId = Number(fg[2]);
      cur.types = parseInt(fg[3], 16);
    }
  }
  return out;
}

export interface AudioPlayer {
  type: string;
  state: string;
  usage: string | null;
}

/** `dumpsys audio` 的 players 清單裡這個 uid 的播放器 */
export function parseAudioPlayers(dump: string, uid: number): AudioPlayer[] {
  const out: AudioPlayer[] = [];
  for (const line of dump.split(/\r?\n/)) {
    const m = /AudioPlaybackConfiguration piid:\d+ .*?type:(\S+) u\/pid:(\d+)\/\d+ state:(\S+) attr:AudioAttributes: usage=(\S+)/.exec(line);
    if (m && Number(m[2]) === uid) out.push({ type: m[1], state: m[3], usage: m[4] });
  }
  return out;
}

/** `dumpsys activity activities` 的 mKeyguardShowing；看不到時 null */
export function parseKeyguardShowing(dump: string): boolean | null {
  const m = /mKeyguardShowing=(true|false)/.exec(dump);
  return m ? m[1] === 'true' : null;
}

/** `dumpsys activity activities` 的 topResumedActivity（套件/類別，類別寫完整） */
export function parseTopActivity(dump: string): string | null {
  const m = /topResumedActivity=ActivityRecord\{\S+ \S+ ([^/\s]+)\/(\S+)/.exec(dump) ?? /ResumedActivity: ActivityRecord\{\S+ \S+ ([^/\s]+)\/(\S+)/.exec(dump);
  if (!m) return null;
  const cls = m[2].startsWith('.') ? m[1] + m[2] : m[2];
  return `${m[1]}/${cls}`;
}

/** `dumpsys power` 的 mWakefulness（Awake、Asleep、Dozing…） */
export function parseWakefulness(dump: string): string | null {
  const m = /mWakefulness=(\w+)/.exec(dump);
  return m ? m[1] : null;
}

export interface UiNode {
  text: string;
  resourceId: string;
  contentDesc: string;
  className: string;
  pkg: string;
  bounds: [number, number, number, number];
  clickable: boolean;
  checked: boolean;
}

const decodeXml = (s: string) =>
  s
    .replace(/&#(\d+);/g, (_, n: string) => String.fromCodePoint(Number(n)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');

/** `uiautomator dump` 的 XML → 節點清單 */
export function parseUiNodes(xml: string): UiNode[] {
  const out: UiNode[] = [];
  for (const m of xml.matchAll(/<node\b([^>]*?)\/?>/g)) {
    const attrs: Record<string, string> = {};
    for (const a of m[1].matchAll(/([\w-]+)="([^"]*)"/g)) attrs[a[1]] = decodeXml(a[2]);
    const b = /\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]/.exec(attrs.bounds ?? '');
    if (!b) continue;
    out.push({
      text: attrs.text ?? '',
      resourceId: attrs['resource-id'] ?? '',
      contentDesc: attrs['content-desc'] ?? '',
      className: attrs.class ?? '',
      pkg: attrs.package ?? '',
      bounds: [Number(b[1]), Number(b[2]), Number(b[3]), Number(b[4])],
      clickable: attrs.clickable === 'true',
      checked: attrs.checked === 'true',
    });
  }
  return out;
}

export const centerOf = (n: Pick<UiNode, 'bounds'>): [number, number] => [
  Math.round((n.bounds[0] + n.bounds[2]) / 2),
  Math.round((n.bounds[1] + n.bounds[3]) / 2),
];

// ── 結果 ────────────────────────────────────────────────────────────────────

export type ScenarioStatus = 'PASS' | 'FAIL' | 'MANUAL' | 'SKIP';

export interface PomodoroScenarioResult {
  id: PomodoroScenarioId;
  title: string;
  status: ScenarioStatus;
  evidence: string[];
  /** FAIL 的原因、MANUAL 要人看什麼 */
  note?: string;
  ms: number;
}

/** report.md：一個情境一列的表格，後面是每個情境的證據 */
export function formatPomodoroReport(results: PomodoroScenarioResult[], header: string[] = []): string {
  const esc = (s: string) => s.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
  const lines = ['# 專注計時鬧鐘模擬器測試（E1–E19）', '', ...header, '', '| # | 結果 | 說明 |', '|---|---|---|'];
  for (const r of results) lines.push(`| ${r.id} | ${r.status} | ${esc(r.note ?? r.evidence[r.evidence.length - 1] ?? '')} |`);
  const count = (s: ScenarioStatus) => results.filter((r) => r.status === s).length;
  lines.push('', `PASS ${count('PASS')}、FAIL ${count('FAIL')}、MANUAL ${count('MANUAL')}、SKIP ${count('SKIP')}`, '');
  for (const r of results) {
    lines.push(`## ${r.id} ${r.title}`, '', `結果：**${r.status}**（${(r.ms / 1000).toFixed(1)} 秒）${r.note ? `：${r.note}` : ''}`, '');
    for (const e of r.evidence) lines.push(`- ${e}`);
    lines.push('');
  }
  return lines.join('\n');
}

// ── 小工具 ──────────────────────────────────────────────────────────────────

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const J = (v: unknown) => JSON.stringify(v);
const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));

class CheckFailed extends Error {}
/** 做完了，但要人看截圖／錄影確認 */
class NeedsHuman extends Error {}

function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new CheckFailed(message);
}

async function waitFor<T>(what: string, fn: () => Promise<T | null | undefined | false>, { timeoutMs = 30_000, intervalMs = 500 } = {}): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastError = '';
  for (;;) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (e) {
      lastError = messageOf(e);
    }
    if (Date.now() > deadline) throw new CheckFailed(`等不到：${what}（${timeoutMs} ms${lastError ? `；最後的錯誤：${lastError}` : ''}）`);
    await sleep(intervalMs);
  }
}

const mmss = (sec: number) => `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`;

// ── 模擬器（adb）────────────────────────────────────────────────────────────

class Phone {
  readonly adb: Adb;
  readonly app: TestApp;
  readonly outDir: string;
  readonly log: (l: string) => void;
  private uidCache: number | null = null;
  constructor(adb: Adb, app: TestApp, outDir: string, log: (l: string) => void) {
    this.adb = adb;
    this.app = app;
    this.outDir = outDir;
    this.log = log;
  }

  sh(command: string, timeoutMs = 60_000) {
    return this.adb.shell(command, { allowFail: true, timeoutMs });
  }

  /** 模擬器的時間（毫秒） */
  async nowMs(): Promise<number> {
    const n = Number((await this.sh('date +%s%3N')).trim());
    check(Number.isFinite(n) && n > 0, '讀不到模擬器的時間');
    return n;
  }

  async uid(): Promise<number> {
    if (this.uidCache != null) return this.uidCache;
    const m = /uid:(\d+)/.exec(await this.sh(`cmd package list packages -U ${PKG}`));
    check(m, '讀不到測試版 App 的 uid');
    this.uidCache = Number(m[1]);
    return this.uidCache;
  }

  async alarms() {
    return parsePendingAlarms(await this.sh('dumpsys alarm'), PKG);
  }

  async fireAlarms() {
    return (await this.alarms()).filter((a) => a.tag === FIRE_TAG);
  }

  async notifications() {
    return parseNotifications(await this.sh('dumpsys notification --noredact'), PKG);
  }

  async notification(id: number) {
    return (await this.notifications()).find((n) => n.id === id) ?? null;
  }

  async ringService(): Promise<ServiceInfo | null> {
    return parseServices(await this.sh(`dumpsys activity services ${PKG}`)).find((s) => s.name === RINGING_SERVICE) ?? null;
  }

  /** 響鈴服務是前景服務 */
  async ringing(): Promise<boolean> {
    return (await this.ringService())?.foreground === true;
  }

  async players() {
    return parseAudioPlayers(await this.sh('dumpsys audio'), await this.uid());
  }

  async startedPlayers() {
    return (await this.players()).filter((p) => p.state === 'started');
  }

  async activities() {
    return this.sh('dumpsys activity activities');
  }

  async topActivity() {
    return parseTopActivity(await this.activities());
  }

  async keyguardShowing() {
    return parseKeyguardShowing(await this.activities());
  }

  /** 現在接收按鍵的視窗（dumpsys window 的 mCurrentFocus），找不到時是空字串 */
  async focusedWindow() {
    const m = /mCurrentFocus=Window\{\S+ \S+ ([^}\s]+)\}/.exec(await this.sh('dumpsys window'));
    return m?.[1] ?? '';
  }

  async wakefulness() {
    return parseWakefulness(await this.sh('dumpsys power'));
  }

  async key(name: string) {
    if (!/^KEYCODE_[A-Z0-9_]+$/.test(name)) throw new Error(`bad key ${name}`);
    await this.sh(`input keyevent ${name}`);
  }

  async tap(x: number, y: number) {
    await this.sh(`input tap ${Math.round(x)} ${Math.round(y)}`);
  }

  async swipe(x1: number, y1: number, x2: number, y2: number, ms = 300) {
    await this.sh(`input swipe ${[x1, y1, x2, y2, ms].map(Math.round).join(' ')}`);
  }

  /** 截圖存到證據資料夾，回傳檔名 */
  async screencap(name: string): Promise<string> {
    const file = path.join(this.outDir, `${name}.png`);
    try {
      const res = await this.adb.run(['exec-out', 'screencap', '-p'], { timeoutMs: 30_000 });
      fs.writeFileSync(file, res.stdout);
    } catch (e) {
      this.log(`[pomo] 截圖失敗 ${name}：${messageOf(e)}`);
    }
    return path.basename(file);
  }

  /** 文字證據存檔，回傳檔名 */
  saveText(name: string, text: string): string {
    const file = path.join(this.outDir, `${name}.txt`);
    fs.writeFileSync(file, text);
    return path.basename(file);
  }

  async ui(): Promise<UiNode[]> {
    for (let i = 0; i < 3; i++) {
      const out = await this.sh('uiautomator dump /sdcard/lifesync-pomo-ui.xml', 30_000);
      if (/dumped to/i.test(out)) {
        const xml = (await this.adb.run(['exec-out', 'cat', '/sdcard/lifesync-pomo-ui.xml'])).stdout.toString('utf-8');
        await this.sh('rm -f /sdcard/lifesync-pomo-ui.xml');
        return parseUiNodes(xml);
      }
      await sleep(1_000);
    }
    throw new CheckFailed('uiautomator dump 失敗');
  }

  /** 點畫面上第一個符合的節點；回傳點到的節點 */
  async tapNode(what: string, match: (n: UiNode) => boolean): Promise<UiNode> {
    const node = (await this.ui()).find(match);
    check(node, `畫面上找不到：${what}`);
    const [x, y] = centerOf(node);
    await this.tap(x, y);
    return node;
  }

  /** 叫醒、解鎖（沒有密碼的鎖定畫面）、收起通知列 */
  async wakeAndUnlock() {
    await this.key('KEYCODE_WAKEUP');
    await this.sh('wm dismiss-keyguard');
    await this.sh('cmd statusbar collapse');
    await sleep(600);
  }

  async isStopped(): Promise<boolean> {
    return /stopped=true/.test(await this.sh(`dumpsys package ${PKG} | grep -m1 'stopped='`));
  }

  /** 等模擬器重開機完成（boot_completed、桌面出來） */
  async waitBoot() {
    await sleep(5_000);
    await waitFor('模擬器重新連上 adb', async () => (await this.adb.run(['get-state'], { allowFail: true, timeoutMs: 10_000 })).stdout.toString().trim() === 'device', { timeoutMs: 240_000, intervalMs: 2_000 });
    await waitFor('模擬器開完機', async () => (await this.sh('getprop sys.boot_completed', 10_000)).trim() === '1', { timeoutMs: 240_000, intervalMs: 2_000 });
    await waitFor('系統服務都起來（package manager）', async () => (await this.sh(`pm path ${PKG}`, 10_000)).includes('package:'), { timeoutMs: 120_000, intervalMs: 2_000 });
    await sleep(8_000);
  }
}

// ── App 畫面（CDP）──────────────────────────────────────────────────────────

interface StoredRunLite {
  runId: string;
  kind: string;
  triggerAtMs: number;
  stateKey?: string;
  exact?: boolean;
}

interface PlanLite {
  kind: string;
  triggerAtMs?: number;
  remainingSec?: number | null;
  runKind?: string;
  ongoing?: { title: string; text: string; chronometer?: string; baseMs?: number };
  [k: string]: unknown;
}

interface TimelineEvent {
  type: string;
  time: string;
  reason?: string;
}

interface Snapshot {
  status: string | null;
  isPaused: boolean;
  alarmMuted: boolean;
  showSummary: boolean;
  timeline: TimelineEvent[];
  plan: PlanLite | null;
  stored: StoredRunLite | null;
  stopNotice: { cause?: string; atMs?: number; confirmed?: boolean } | null;
  now: number;
}

interface RunLite {
  runId: string;
  kind?: string;
  mode?: string;
  exact?: boolean;
  triggerAtMs: number;
  scheduledAtMs: number;
  firedAtMs?: number;
  ringNowAtMs?: number;
  ringNowMode?: string;
  ringingMode?: string;
  ringingFgsType?: string;
  notificationShown?: boolean;
  ringStoppedAtMs?: number;
  ringStoppedBy?: string;
  cancelledAtMs?: number;
  cancelledBy?: string;
  lostFate?: string;
  lostStoppedAtMs?: number;
  lostStoppedAtSource?: string;
  lostCause?: string;
  lostConfirmedByExitReason?: boolean;
  guardFiredCount?: number;
}

interface NativeLite {
  nowMs: number;
  active: RunLite | null;
  ringing: boolean;
  ringingMode?: string;
  ringingRunId?: string;
  countdownShowing: boolean;
  nextAlarmClockIsOurs: boolean;
  lastSeenMs?: number;
  shutdown?: { atMs: number };
  runs: RunLite[];
  launches: { atMs: number; fate?: string; stoppedAtMs?: number; stoppedAtSource?: string; lastSeenMs?: number; lostCause?: string; exit?: { reason: number; timestamp: number } }[];
}

interface StatusLite {
  canScheduleExactAlarms: boolean;
  canUseFullScreenIntent: boolean;
  notificationsEnabled: boolean;
  notificationPermission: string;
  ringChannelImportance?: number;
  ringChannelEnabled: boolean;
  alarmVolume?: number;
  alarmVolumeMax?: number;
  debugForceInexact: boolean;
  manufacturer: string;
}

const SETUP_DONE_RECORD = () =>
  JSON.stringify({ v: 1, doneAt: Date.now(), dismissedIssueHash: null, xiaomiAnswers: { autostart: null, battery: null, otherPermissions: null, opened: {} } });

/** 找看得到的按鈕（文字包含 text，或 exact 時去掉空白後完全相同） */
const findButtonJs = (text: string, exact = false) =>
  `[...document.querySelectorAll('button')].find((e) => e.getClientRects().length > 0 && !e.disabled && (${exact ? `e.textContent.trim() === ${J(text)}` : `e.textContent.includes(${J(text)})`}))`;

class AppPage {
  readonly phone: Phone;
  readonly port: number;
  session: CdpSession | null = null;
  constructor(phone: Phone, port: number) {
    this.phone = phone;
    this.port = port;
  }

  /** 接上 App 的 WebView（App 沒在跑就先打開） */
  async attach() {
    if (this.session && !this.session.closed) await this.session.close().catch(() => {});
    this.session = null;
    if ((await this.phone.app.pid()) === null) await this.phone.app.launch();
    const pid = await waitFor('App 的程序', () => this.phone.app.pid(), { timeoutMs: 30_000 });
    const socket = `webview_devtools_remote_${pid}`;
    await waitFor('WebView 的除錯通道', async () => (await this.phone.sh('cat /proc/net/unix')).includes(socket), { timeoutMs: 30_000 });
    await this.phone.adb.run(['forward', `tcp:${this.port}`, `localabstract:${socket}`]);
    const { session } = await attachToPage(this.port, { timeoutMs: 30_000, match: (t) => t.type === 'page' && /^https?:\/\/localhost/.test(t.url) });
    this.session = session;
    await waitFor('除錯工具 window.__lifesyncPomodoroDebug', () => this.eval<boolean>(`typeof ${HOOK} === 'object' && ${HOOK} !== null`), { timeoutMs: 30_000 });
  }

  /** CDP 斷了（App 被關掉）就重新接上 */
  async ensure() {
    if (!this.session || this.session.closed || (await this.phone.app.pid()) === null) await this.attach();
  }

  eval<T>(expression: string, timeoutMs = 30_000): Promise<T> {
    if (!this.session) throw new CheckFailed('還沒接上 App');
    return this.session.evaluate<T>(expression, { timeoutMs });
  }

  snapshot() {
    return this.eval<Snapshot>(`(() => {
      const d = ${HOOK}; const ls = localStorage;
      const parse = (k) => { try { return JSON.parse(ls.getItem(k)); } catch { return null; } };
      return { status: ls.getItem('pomodoroStatus'), isPaused: ls.getItem('pomodoroIsPaused') === 'true', alarmMuted: ls.getItem('pomodoroAlarmMuted') === 'true',
        showSummary: ls.getItem('pomodoroShowSummary') === 'true', timeline: parse('pomodoroTimeline') || [], plan: d ? d.plan() : null, stored: d ? d.stored() : null,
        stopNotice: parse('pomodoroStopNotice'), now: Date.now() };
    })()`);
  }

  native() {
    return this.eval<NativeLite>(`${HOOK}.native().then((s) => ({ ...s, active: s.active ?? null }))`);
  }

  async runOf(runId: string): Promise<RunLite | null> {
    return (await this.native()).runs.find((r) => r.runId === runId) ?? null;
  }

  status() {
    return this.eval<StatusLite>(`${PLUGIN}.getStatus()`);
  }

  hasText(text: string) {
    return this.eval<boolean>(`document.body.innerText.includes(${J(text)})`);
  }

  async click(text: string, { exact = false } = {}) {
    const ok = await this.eval<boolean>(`(() => { const b = ${findButtonJs(text, exact)}; if (!b) return false; b.click(); return true; })()`);
    check(ok, `畫面上找不到按鈕「${text}」`);
  }

  async clickAria(label: string) {
    const ok = await this.eval<boolean>(`(() => { const b = [...document.querySelectorAll('button')].find((e) => e.getAttribute('aria-label') === ${J(label)} && e.getClientRects().length > 0); if (!b) return false; b.click(); return true; })()`);
    check(ok, `畫面上找不到按鈕（${label}）`);
  }

  /** 只點鬧鐘設定面板裡的按鈕（底下待機畫面也有同名的「開始專注」） */
  async clickInSheet(text: string) {
    const ok = await this.eval<boolean>(`(() => { const sheet = document.querySelector('[aria-labelledby="alarm-setup-title"]'); const b = sheet && [...sheet.querySelectorAll('button')].find((e) => e.textContent.trim() === ${J(text)} && !e.disabled); if (!b) return false; b.click(); return true; })()`);
    check(ok, `面板裡找不到按鈕「${text}」`);
  }

  hasButton(text: string) {
    return this.eval<boolean>(`!!(${findButtonJs(text)})`);
  }

  /** 鬧鐘設定面板的標題（沒打開是 null） */
  sheetTitle() {
    return this.eval<string | null>(`document.getElementById('alarm-setup-title')?.textContent ?? null`);
  }

  sheetText() {
    return this.eval<string>(`document.querySelector('[aria-labelledby="alarm-setup-title"]')?.innerText ?? ''`);
  }

  /**
   * 回到全新的待機：停掉手機上的鈴聲、取消鬧鐘、收掉通知、清紀錄；清掉番茄鐘的 localStorage、
   * 設好分頁（規劃 → 專注計時）和鬧鐘設定紀錄，重新載入
   */
  async resetToIdle({ setup = 'done', xiaomi = null }: { setup?: 'done' | 'none'; xiaomi?: 'on' | 'off' | null } = {}) {
    await this.ensure();
    await this.eval(`(async () => {
      const p = ${PLUGIN};
      try { await p.stopRinging(); } catch {}
      try { await p.cancel({}); } catch {}
      try { await p.setOngoing({ spec: null }); } catch {}
      try { await p.setDebug({ forceInexact: false }); } catch {}
      try { await p.clearHistory(); } catch {}
    })()`);
    await this.eval(`(() => {
      const keep = (k) => k === 'pomodoroSettings';
      const orig = Storage.prototype.setItem;
      // 重新載入之前不讓畫面再寫回番茄鐘的狀態
      Storage.prototype.setItem = function (k, v) { if ((String(k).startsWith('pomodoro') && !keep(k)) || k === 'lastPomodoroTick') return; return orig.call(this, k, v); };
      for (const k of Object.keys(localStorage)) if ((k.startsWith('pomodoro') && !keep(k)) || k === 'lastPomodoroTick') localStorage.removeItem(k);
      orig.call(localStorage, 'activeTab', 'tasks');
      orig.call(localStorage, 'taskSubTab', 'pomodoro');
      ${setup === 'done' ? `orig.call(localStorage, 'lifesyncAlarmSetup', ${J(SETUP_DONE_RECORD())});` : `localStorage.removeItem('lifesyncAlarmSetup');`}
      ${xiaomi ? `orig.call(localStorage, 'lifesyncAlarmSetupXiaomi', ${J(xiaomi)});` : `localStorage.removeItem('lifesyncAlarmSetupXiaomi');`}
      setTimeout(() => location.reload(), 50);
      return true;
    })()`);
    await sleep(1_500);
    await waitFor('重新載入後的除錯工具', () => this.eval<boolean>(`typeof ${HOOK} === 'object' && ${HOOK} !== null && document.readyState === 'complete'`), { timeoutMs: 30_000 });
    const snap = await this.snapshot();
    check(snap.status === 'idle' || snap.status === null, `重設後不是待機：${snap.status}`);
    await sleep(1_000);
  }

  /** 選第一個任務（有任務時「開始專注」才按得到） */
  async selectFirstTask() {
    await this.eval(`(() => {
      const h = [...document.querySelectorAll('h3')].find((e) => e.textContent.includes('選擇這次要做的任務'));
      const label = h && h.parentElement.querySelector('label');
      if (label && !label.querySelector('input').checked) label.click();
      return true;
    })()`);
    await sleep(300);
  }

  /** 從待機按「開始專注」（不處理跳出來的面板） */
  async pressStart() {
    await this.selectFirstTask();
    await this.click('開始專注', { exact: true });
  }

  /** 縮短目前的倒數，等手機排好對應的鬧鐘；回傳排的鬧鐘 */
  async shortenAndWait(seconds: number): Promise<StoredRunLite> {
    const len = await this.eval<number | null>(`${HOOK}.shorten(${seconds})`);
    check(len != null, 'shorten 回傳 null（不在倒數）');
    return waitFor('手機排好縮短後的鬧鐘', async () => {
      const s = await this.snapshot();
      if (s.plan?.kind !== 'countdown' || !s.stored || s.stored.triggerAtMs !== s.plan.triggerAtMs) return null;
      const n = await this.native();
      return n.active?.runId === s.stored.runId ? s.stored : null;
    }, { timeoutMs: 15_000 });
  }

  /** 從待機開始專注，seconds 秒後時間到（設定紀錄做好了、沒有問題時不會跳出面板） */
  async startFocus(seconds: number | null): Promise<StoredRunLite | null> {
    await this.pressStart();
    await waitFor('開始專注', async () => {
      const t = await this.sheetTitle();
      if (t) throw new CheckFailed(`按「開始專注」跳出了面板：${t}`);
      return (await this.snapshot()).status === 'focus';
    }, { timeoutMs: 10_000 });
    if (seconds == null) return null;
    return this.shortenAndWait(seconds);
  }
}

// ── 情境 ────────────────────────────────────────────────────────────────────

interface Ctx {
  phone: Phone;
  page: AppPage;
  cleanup: Cleanup;
  apk: string;
  log: (l: string) => void;
  baseline: Baseline;
}

interface Baseline {
  lockDisabled: boolean;
  alarmVolume: number | null;
  screenOffTimeout: string;
}

type ScenarioFn = (ctx: Ctx, ev: string[]) => Promise<void>;

/** 改了模擬器的設定：fn 做完（成功或失敗）一定改回去；中途 Ctrl+C 也會由 Cleanup 改回 */
async function withRestore(ctx: Ctx, label: string, restore: () => Promise<void>, fn: () => Promise<void>) {
  const remove = ctx.cleanup.add(label, restore);
  try {
    await fn();
  } finally {
    remove();
    try {
      await restore();
    } catch (e) {
      ctx.log(`[pomo] 改回失敗：${label}（${messageOf(e)}）`);
    }
  }
}

/** 等響鈴服務變成前景服務；回傳模擬器時間 */
async function waitRinging(ctx: Ctx, triggerAtMs: number, extraMs = 20_000): Promise<number> {
  const wait = Math.max(0, triggerAtMs - (await ctx.phone.nowMs()));
  await waitFor('響鈴服務開始響', () => ctx.phone.ringing(), { timeoutMs: wait + extraMs, intervalMs: 300 });
  return ctx.phone.nowMs();
}

/** 等 App 記下這一筆觸發了（firedAtMs）；回傳那一筆 */
async function firedRun(ctx: Ctx, runId: string): Promise<RunLite> {
  return waitFor('手機記下觸發時間', async () => {
    const r = await ctx.page.runOf(runId);
    return r && (r.firedAtMs != null || r.ringNowAtMs != null) ? r : null;
  }, { timeoutMs: 15_000 });
}

/** 響鈴服務停了 */
async function waitSilent(ctx: Ctx, what: string, timeoutMs = 8_000) {
  await waitFor(what, async () => !(await ctx.phone.ringing()), { timeoutMs, intervalMs: 300 });
}

/** 時間到的檢查：準時、前景服務類型、通知、只有一個鬧鐘聲音 */
async function checkRingingBasics(ctx: Ctx, ev: string[], runId: string, triggerAtMs: number, { expectNotification = true } = {}) {
  const run = await firedRun(ctx, runId);
  const late = (run.firedAtMs ?? 0) - triggerAtMs;
  ev.push(`排定 ${new Date(triggerAtMs).toISOString()}，實際觸發晚 ${late} ms（ringingMode=${run.ringingMode}，fgs=${run.ringingFgsType}）`);
  check(run.firedAtMs != null && late >= -50 && late <= 1000, `觸發時間差 ${late} ms，超過 1 秒`);
  const svc = await ctx.phone.ringService();
  ev.push(`RingingService：isForeground=${svc?.foreground} types=0x${(svc?.types ?? 0).toString(16).padStart(8, '0')} foregroundId=${svc?.foregroundId}`);
  check(svc?.foreground && svc.types === FGS_SYSTEM_EXEMPTED, '響鈴服務不是 systemExempted 前景服務');
  const noti = await ctx.phone.notification(RING_NOTIFICATION_ID);
  if (expectNotification) {
    ev.push(`通知 ${RING_NOTIFICATION_ID}：channel=${noti?.channel} importance=${noti?.importance} 標題「${noti?.title}」內文「${noti?.text}」`);
    check(noti && noti.channel === RING_CHANNEL && noti.importance === 4, `響鈴通知不對：${J(noti)}`);
  }
  const players = await ctx.phone.startedPlayers();
  ev.push(`正在放的聲音：${players.map((p) => `${p.type}(${p.usage})`).join('、') || '沒有'}`);
  check(players.length === 1 && players[0].usage === 'USAGE_ALARM', '應該剛好一個鬧鐘音量的播放器');
  return run;
}

async function silenceInApp(ctx: Ctx, ev: string[], runId: string) {
  // 網頁的倒數每秒才檢查一次，手機準時響的那一刻畫面可能還停在 00:01：等按鈕出現
  await waitFor('畫面出現「先關掉鈴聲」', () => ctx.page.hasButton('先關掉鈴聲'), { timeoutMs: 5_000, intervalMs: 250 });
  await ctx.page.click('先關掉鈴聲');
  await waitSilent(ctx, '按「先關掉鈴聲」後鈴聲停');
  const run = await ctx.page.runOf(runId);
  const snap = await waitFor('畫面變成「鈴聲已關掉」', async () => {
    const s = await ctx.page.snapshot();
    return s.plan?.kind === 'awaitingMuted' && (await ctx.page.hasText('鈴聲已關掉')) ? s : null;
  }, { timeoutMs: 5_000 });
  ev.push(`按「先關掉鈴聲」：鈴聲停（ringStoppedBy=${run?.ringStoppedBy}），計畫 ${snap.plan?.kind}，畫面「鈴聲已關掉」`);
}

const lastAppClosedPause = (timeline: TimelineEvent[]) => {
  const e = [...timeline].reverse().find((x) => x.type === 'pause_start' && x.reason === 'app_closed');
  return e ? Date.parse(e.time) : null;
};

/** 打開 App（從桌面）並接上，等打開時的判斷做完 */
async function reopen(ctx: Ctx) {
  await ctx.phone.wakeAndUnlock();
  await ctx.phone.app.launch();
  await ctx.page.attach();
  await sleep(2_500);
}

const scenarios: Record<PomodoroScenarioId, ScenarioFn> = {
  async E1(ctx, ev) {
    const { page, phone } = ctx;
    await page.resetToIdle();
    const run = await page.startFocus(20);
    check(run, '沒有排鬧鐘');
    const alarms = await phone.fireAlarms();
    ev.push(`dumpsys alarm：${alarms.map((a) => `${a.type} origWhen=${a.origWhenMs} alarmClock=${a.alarmClock} window=${a.window}`).join('；')}`);
    check(alarms.length === 1 && alarms[0].alarmClock && alarms[0].origWhenMs === run.triggerAtMs, '鬧鐘不是排在倒數結束的鬧鐘時鐘');
    await waitRinging(ctx, run.triggerAtMs);
    await sleep(800);
    ev.push(`截圖（跳出通知）：${await phone.screencap('E1-heads-up')}`);
    await checkRingingBasics(ctx, ev, run.runId, run.triggerAtMs);
    // 網頁的 4 秒響鈴不應該出現
    await sleep(5_000);
    const again = await phone.startedPlayers();
    ev.push(`5 秒後正在放的聲音：${again.map((p) => `${p.type}(${p.usage})`).join('、')}`);
    check(again.length === 1, '5 秒後聲音數量不是 1（網頁的響鈴也在響？）');
    const snap = await page.snapshot();
    check(snap.plan?.kind === 'awaiting' && (await page.hasButton('先關掉鈴聲')), `畫面不是「時間到、等下一步」：${snap.plan?.kind}`);
    ev.push('畫面：時間到、有「先關掉鈴聲」');
    await silenceInApp(ctx, ev, run.runId);
    const r = await page.runOf(run.runId);
    check(r?.ringStoppedBy === 'app', `ringStoppedBy 應該是 app：${r?.ringStoppedBy}`);
  },

  async E2(ctx, ev) {
    const { page, phone } = ctx;
    await withRestore(ctx, '鎖定畫面改回原本', async () => {
      await phone.sh(`locksettings set-disabled ${ctx.baseline.lockDisabled}`);
    }, async () => {
      await phone.sh('locksettings set-disabled false');
      await page.resetToIdle();
      const run = await page.startFocus(25);
      check(run, '沒有排鬧鐘');
      await phone.key('KEYCODE_SLEEP');
      await sleep(2_500);
      ev.push(`關螢幕後：wakefulness=${await phone.wakefulness()}、mKeyguardShowing=${await phone.keyguardShowing()}`);
      await waitRinging(ctx, run.triggerAtMs);
      const top = await waitFor('全螢幕「停止鈴聲」畫面', async () => ((await phone.topActivity()) === `${PKG}/${RINGING_ACTIVITY}` ? true : null), { timeoutMs: 10_000 });
      await sleep(1_000);
      const wake = await phone.wakefulness();
      const keyguard = await phone.keyguardShowing();
      ev.push(`時間到：最上層 ${PKG}/${RINGING_ACTIVITY}（${top}）、wakefulness=${wake}、mKeyguardShowing=${keyguard}`);
      ev.push(`截圖（鎖定畫面上的停止鈴聲畫面）：${await phone.screencap('E2-fullscreen-over-lock')}`);
      check(wake === 'Awake', '螢幕沒有亮');
      check(keyguard === true, '鎖定畫面不在（測試前提不成立）');
      const btn = await phone.tapNode('「停止鈴聲」按鈕', (n) => n.resourceId.endsWith('alarm_ringing_stop'));
      ev.push(`點「${btn.text}」（${btn.resourceId}）`);
      await waitSilent(ctx, '按「停止鈴聲」後鈴聲停');
      const r = await page.runOf(run.runId);
      ev.push(`鈴聲停：ringStoppedBy=${r?.ringStoppedBy}`);
      check(r?.ringStoppedBy === 'fullscreen_button', `ringStoppedBy 應該是 fullscreen_button：${r?.ringStoppedBy}`);
      await phone.wakeAndUnlock();
      await phone.app.launch();
      await page.ensure();
      await waitFor('App 顯示「鈴聲已關掉」', async () => (await page.hasText('鈴聲已關掉')) && (await page.snapshot()).alarmMuted, { timeoutMs: 8_000 });
      ev.push(`解鎖打開 App：顯示「鈴聲已關掉」；截圖 ${await phone.screencap('E2-app-muted')}`);
    });
  },

  async E3(ctx, ev) {
    const { page, phone } = ctx;
    await page.resetToIdle();
    const run = await page.startFocus(15);
    check(run, '沒有排鬧鐘');
    await waitRinging(ctx, run.triggerAtMs);
    await phone.sh('cmd statusbar expand-notifications');
    await sleep(6_000);
    const svc = await phone.ringService();
    const players = await phone.startedPlayers();
    ev.push(`拉下通知列 6 秒後：RingingService isForeground=${svc?.foreground}，正在放 ${players.map((p) => p.usage).join('、') || '沒有'}`);
    ev.push(`截圖（通知列）：${await phone.screencap('E3-shade')}`);
    check(svc?.foreground && players.some((p) => p.usage === 'USAGE_ALARM'), '拉下通知列後鈴聲停了');
    await phone.sh('cmd statusbar collapse');
    await sleep(500);
    await silenceInApp(ctx, ev, run.runId);
  },

  async E4(ctx, ev) {
    const { page, phone } = ctx;
    await withRestore(ctx, '打瞌睡模式、電池改回原本', async () => {
      await phone.sh('dumpsys deviceidle unforce');
      await phone.sh('dumpsys battery reset');
    }, async () => {
      // 已經排了鬧鐘時鐘、而且快到了，系統不肯進打瞌睡（Unable to go deep idle; stopped at INACTIVE）：
      // 所以先關螢幕、進打瞌睡，再經過 CDP 開始專注（App 在背景，網頁照樣能按）
      await page.resetToIdle();
      await phone.key('KEYCODE_HOME');
      await phone.key('KEYCODE_SLEEP');
      await phone.sh('dumpsys battery unplug');
      // 系統還沒發現螢幕關了時 force-idle 會停在 INACTIVE：等 mScreenOn=false，失敗就再試
      await waitFor('系統發現螢幕關了', async () => /mScreenOn=false/.test(await phone.sh('dumpsys deviceidle')), { timeoutMs: 15_000 });
      let out = '';
      let state = '';
      for (let i = 0; i < 3 && !/IDLE/.test(state); i++) {
        out = (await phone.sh('dumpsys deviceidle force-idle')).trim();
        state = (await phone.sh('dumpsys deviceidle get deep')).trim();
        if (!/IDLE/.test(state)) await sleep(2_000);
      }
      ev.push(`dumpsys deviceidle force-idle：「${out}」；deep=${state}`);
      check(/IDLE/.test(state), '沒有進入打瞌睡模式');
      const run = await page.startFocus(120);
      check(run, '沒有排鬧鐘');
      const alarms = await phone.fireAlarms();
      const after = (await phone.sh('dumpsys deviceidle get deep')).trim();
      ev.push(`打瞌睡中開始專注 2 分鐘：deep=${after}，鬧鐘 alarmClock=${alarms[0]?.alarmClock}`);
      if (!/IDLE/.test(after)) {
        // Android 的規則：鬧鐘時鐘（setAlarmClock）快到時不進、也會退出深度打瞌睡，所以打瞌睡擋不住它；再試一次留下系統的回答
        const again = (await phone.sh('dumpsys deviceidle force-idle')).trim();
        ev.push(`排了鬧鐘時鐘後系統就退出深度打瞌睡；再 force-idle：「${again}」→ deep=${(await phone.sh('dumpsys deviceidle get deep')).trim()}（Android 不讓打瞌睡延後快到的鬧鐘時鐘）`);
      }
      await waitRinging(ctx, run.triggerAtMs, 30_000);
      ev.push(`響的時候 deep=${(await phone.sh('dumpsys deviceidle get deep')).trim()}`);
      const r = await firedRun(ctx, run.runId);
      const late = (r.firedAtMs ?? 0) - run.triggerAtMs;
      ev.push(`打瞌睡中 2 分鐘：觸發晚 ${late} ms`);
      check(late <= 1000, `晚了 ${late} ms`);
      await phone.sh('dumpsys deviceidle unforce');
      await phone.sh('dumpsys battery reset');
      await reopen(ctx);
      await silenceInApp(ctx, ev, run.runId);
    });
  },

  async E5(ctx, ev) {
    const { page, phone } = ctx;
    await page.resetToIdle();
    const run = await page.startFocus(15);
    check(run, '沒有排鬧鐘');
    await waitRinging(ctx, run.triggerAtMs);
    await phone.sh('cmd statusbar expand-notifications');
    await sleep(1_500);
    const nodes = await phone.ui();
    const title = nodes.find((n) => n.text === '專注時間到' && n.pkg === 'com.android.systemui');
    check(title, '通知列裡找不到「專注時間到」');
    const [, y] = centerOf(title);
    await phone.swipe(150, y, 1050, y, 250);
    await sleep(2_500);
    const ringingAfter = await phone.ringing();
    const noti = await phone.notification(RING_NOTIFICATION_ID);
    const r = await page.runOf(run.runId);
    ev.push(`滑掉通知後：響鈴服務 ${ringingAfter ? '還在響' : '停了'}，通知 ${noti ? '還在（重貼了）' : '不見了'}，ringStoppedBy=${r?.ringStoppedBy}`);
    ev.push(`截圖：${await phone.screencap('E5-after-swipe')}`);
    await phone.sh('cmd statusbar collapse');
    check(!ringingAfter && r?.ringStoppedBy === 'notification_swipe', '滑掉通知鈴聲沒有停（也沒有記成 notification_swipe）');
    const muted = await waitFor('App 當成按了「先關掉鈴聲」', async () => ((await page.snapshot()).alarmMuted ? true : null), { timeoutMs: 5_000 });
    ev.push(`App：alarmMuted=${muted}（等待中滑掉＝關鈴聲）`);
  },

  async E6(ctx, ev) {
    const { page, phone } = ctx;
    const ringAgain = async () => {
      await page.resetToIdle();
      const run = await page.startFocus(12);
      check(run, '沒有排鬧鐘');
      await waitRinging(ctx, run.triggerAtMs);
      await sleep(1_000);
      return run;
    };
    // 1. 先關掉鈴聲
    {
      const run = await ringAgain();
      await silenceInApp(ctx, ev, run.runId);
      const n = await page.native();
      const alarms = await phone.fireAlarms();
      const ongoing = await phone.notification(ONGOING_NOTIFICATION_ID);
      ev.push(`先關掉鈴聲 → 排著的：${n.active?.kind ?? '沒有'}；dumpsys 的鬧鐘 ${alarms.length} 個；常駐通知「${ongoing?.text}」`);
      check(!n.active && alarms.length === 0, '先關掉鈴聲後不該還有鬧鐘');
      check(ongoing?.text?.startsWith('時間到，回到 LifeSync 按'), '常駐通知不是「時間到，回到 LifeSync 按…」');
    }
    // 2. 開始休息
    {
      const run = await ringAgain();
      await page.click('開始休息');
      const t = await phone.nowMs();
      await waitSilent(ctx, '按「開始休息」後鈴聲停');
      const n = await waitFor('排好休息的鬧鐘', async () => {
        const x = await page.native();
        return x.active?.kind === 'pomodoro:break' ? x : null;
      }, { timeoutMs: 8_000 });
      const settings = await page.eval<{ break: number }>(`JSON.parse(localStorage.getItem('pomodoroSettings') || '{"break":5}')`);
      const expected = t + settings.break * 60_000;
      const alarms = await phone.fireAlarms();
      const r = await page.runOf(run.runId);
      ev.push(`開始休息 → 鈴聲停（${r?.ringStoppedBy}）；排 ${n.active?.kind}，響鈴時間比「現在＋${settings.break} 分鐘」差 ${(n.active?.triggerAtMs ?? 0) - expected} ms；dumpsys：${alarms.map((a) => `alarmClock=${a.alarmClock} origWhen=${a.origWhenMs}`).join('；')}`);
      check(Math.abs((n.active?.triggerAtMs ?? 0) - expected) < 3_000, '休息的鬧鐘時間不對');
      check(alarms.length === 1 && alarms[0].alarmClock && alarms[0].origWhenMs === n.active?.triggerAtMs, 'dumpsys 的鬧鐘和排的不一樣');
    }
    // 3. 繼續心流
    {
      const run = await ringAgain();
      await page.click('繼續心流');
      await waitSilent(ctx, '按「繼續心流」後鈴聲停');
      const n = await waitFor('排好心流的保護鬧鐘', async () => {
        const x = await page.native();
        return x.active?.kind === 'pomodoro:flowGuard' ? x : null;
      }, { timeoutMs: 8_000 });
      const alarms = await phone.fireAlarms();
      const r = await page.runOf(run.runId);
      ev.push(`繼續心流 → 鈴聲停（${r?.ringStoppedBy}）；排 ${n.active?.kind} mode=${n.active?.mode}；dumpsys：${alarms.map((a) => `alarmClock=${a.alarmClock} window=${a.window}`).join('；')}`);
      check(n.active?.mode === 'guard' && alarms.length === 1 && !alarms[0].alarmClock, '心流應該只有不響的保護鬧鐘');
    }
    // 4. 結束
    {
      const run = await ringAgain();
      await page.clickAria('結束並結算');
      await waitSilent(ctx, '按「結束」後鈴聲停');
      await sleep(2_000);
      const n = await page.native();
      const alarms = await phone.fireAlarms();
      const ongoing = await phone.notification(ONGOING_NOTIFICATION_ID);
      const r = await page.runOf(run.runId);
      ev.push(`結束 → 鈴聲停（${r?.ringStoppedBy}）；排著的：${n.active?.kind ?? '沒有'}；dumpsys 的鬧鐘 ${alarms.length} 個；常駐通知 ${ongoing ? '還在' : '沒有'}`);
      check(!n.active && alarms.length === 0 && !ongoing, '結束後不該還有鬧鐘或常駐通知');
    }
  },

  async E7(ctx, ev) {
    const { page, phone } = ctx;
    await page.resetToIdle();
    const run = await page.startFocus(44);
    check(run, '沒有排鬧鐘');
    await sleep(3_000);
    await page.clickAria('暫停');
    const paused = await waitFor('暫停的計畫', async () => {
      const s = await page.snapshot();
      return s.plan?.kind === 'paused' ? s : null;
    }, { timeoutMs: 5_000 });
    const remaining = paused.plan?.remainingSec ?? -1;
    await sleep(1_500);
    const alarms = await phone.fireAlarms();
    const ongoing = await phone.notification(ONGOING_NOTIFICATION_ID);
    ev.push(`暫停：剩 ${remaining} 秒；dumpsys 的鬧鐘 ${alarms.length} 個；常駐通知「${ongoing?.text}」`);
    check(alarms.length === 0, '暫停中還有鬧鐘');
    // 計畫寫「已暫停・剩 0:40」；實作用和 App 大數字一樣的 00:40，兩種都算對
    const want = [`已暫停・剩 ${mmss(remaining)}`, `已暫停・剩 ${mmss(remaining).padStart(5, '0')}`];
    check(ongoing?.text != null && want.includes(ongoing.text), `常駐通知應該是「${want.join('」或「')}」`);
    ev.push(`截圖（通知列）：${await (async () => {
      await phone.sh('cmd statusbar expand-notifications');
      await sleep(1_200);
      const f = await phone.screencap('E7-paused-notification');
      await phone.sh('cmd statusbar collapse');
      return f;
    })()}`);
    // 等 2 分鐘：一直沒響
    const until = Date.now() + 120_000;
    let rang = false;
    while (Date.now() < until) {
      if (await phone.ringing()) rang = true;
      await sleep(3_000);
    }
    const r0 = await page.runOf(run.runId);
    ev.push(`暫停 2 分鐘：${rang ? '響了！' : '沒有響'}；原本那一筆 firedAtMs=${r0?.firedAtMs ?? '沒有'}、cancelledBy=${r0?.cancelledBy}`);
    check(!rang && r0?.firedAtMs == null, '暫停中響了');
    await page.clickAria('繼續');
    const resumedAt = await phone.nowMs();
    const next = await waitFor('▶ 之後排好的鬧鐘', async () => {
      const s = await page.snapshot();
      const n = await page.native();
      return s.plan?.kind === 'countdown' && n.active && s.stored?.runId === n.active.runId ? s.stored : null;
    }, { timeoutMs: 8_000 });
    ev.push(`▶：新的響鈴時間在 ▶ 之後 ${((next.triggerAtMs - resumedAt) / 1000).toFixed(1)} 秒（剩 ${remaining} 秒）`);
    check(Math.abs(next.triggerAtMs - resumedAt - remaining * 1000) < 2_000, '▶ 之後的響鈴時間不是剩下的秒數');
    await waitRinging(ctx, next.triggerAtMs);
    const fired = await firedRun(ctx, next.runId);
    ev.push(`響了：比排定晚 ${(fired.firedAtMs ?? 0) - next.triggerAtMs} ms，比 ▶ 晚 ${(((fired.firedAtMs ?? 0) - resumedAt) / 1000).toFixed(1)} 秒`);
    check((fired.firedAtMs ?? 0) - next.triggerAtMs <= 1000, '▶ 之後的鬧鐘晚了');
    await silenceInApp(ctx, ev, next.runId);
  },

  async E8(ctx, ev) {
    const { page, phone } = ctx;
    await page.resetToIdle();
    const run = await page.startFocus(40);
    check(run, '沒有排鬧鐘');
    await phone.key('KEYCODE_HOME');
    await sleep(1_000);
    await phone.key('KEYCODE_APP_SWITCH');
    await sleep(2_000);
    ev.push(`截圖（最近使用）：${await phone.screencap('E8-recents')}`);
    await phone.swipe(540, 1300, 540, 150, 250);
    await sleep(2_000);
    const recents = await phone.sh('dumpsys activity recents');
    const inRecents = recents.includes(`A=${PKG}`) || recents.includes(`realActivity=${PKG}`) || recents.includes(`{${PKG}/`);
    const pidAfterSwipe = await phone.app.pid();
    await phone.key('KEYCODE_HOME');
    await phone.sh(`am kill ${PKG}`);
    await sleep(1_500);
    const pidAfterKill = await phone.app.pid();
    ev.push(`從最近使用滑掉：${inRecents ? '還在最近使用（沒滑掉？）' : '不在最近使用了'}，程序 ${pidAfterSwipe ?? '已經沒了'}；am kill 後程序 ${pidAfterKill ?? '沒了'}`);
    check(!inRecents, '沒有從最近使用滑掉');
    check(pidAfterKill === null, 'am kill 之後程序還在');
    const alarms = await phone.fireAlarms();
    ev.push(`鬧鐘還在：${alarms.length} 個（alarmClock=${alarms[0]?.alarmClock}）`);
    check(alarms.length === 1, '滑掉、am kill 後鬧鐘不見了');
    await waitRinging(ctx, run.triggerAtMs);
    ev.push(`時間到響了（App 沒在跑也響）；截圖 ${await phone.screencap('E8-ringing-after-kill')}`);
    await reopen(ctx);
    const snap = await page.snapshot();
    const r = await page.runOf(run.runId);
    const n = await page.native();
    ev.push(`打開 App：計畫 ${snap.plan?.kind}、暫停=${snap.isPaused}、時間軸有沒有自動暫停：${lastAppClosedPause(snap.timeline) ? '有' : '沒有'}；觸發晚 ${(r?.firedAtMs ?? 0) - run.triggerAtMs} ms；還在響=${n.ringing}`);
    check(snap.plan?.kind === 'awaiting' && !snap.isPaused && lastAppClosedPause(snap.timeline) == null, '打開後應該是時間到、沒有暫停');
    check(r?.firedAtMs != null && r.firedAtMs - run.triggerAtMs <= 1000, '沒有準時響');
    await silenceInApp(ctx, ev, run.runId);
  },

  async E9(ctx, ev) {
    const { page, phone } = ctx;
    await page.resetToIdle();
    const run = await page.startFocus(180);
    check(run, '沒有排鬧鐘');
    await sleep(3_000);
    const before = await phone.nowMs();
    await phone.app.forceStop();
    const after = await phone.nowMs();
    const stopped = await phone.isStopped();
    const alarms = await phone.fireAlarms();
    ev.push(`強制停止（模擬器時間 ${before}～${after}）：stopped=${stopped}，dumpsys 的鬧鐘 ${alarms.length} 個`);
    check(stopped && alarms.length === 0, '強制停止後應該沒有鬧鐘');
    await sleep(60_000);
    check(!(await phone.ringing()), '強制停止後響了');
    await reopen(ctx);
    const snap = await page.snapshot();
    const at = lastAppClosedPause(snap.timeline);
    const n = await page.native();
    const r = n.runs.find((x) => x.runId === run.runId);
    ev.push(`1 分鐘後打開：暫停=${snap.isPaused}，自動暫停在 ${at}（和強制停止差 ${at != null ? at - before : '?'} ms），lostFate=${r?.lostFate}、lostCause=${r?.lostCause}、來源=${r?.lostStoppedAtSource}、停止原因紀錄=${J(snap.stopNotice)}`);
    check(snap.isPaused && at != null && at >= before - 1000 && at <= after + 1000, '沒有暫停在強制停止的時間（±1 秒）');
    const banner = await page.hasText('被強制停止');
    ev.push(`說明：${banner ? '有「被強制停止」' : '沒有「被強制停止」'}；計畫 ${snap.plan?.kind}（剩 ${snap.plan?.remainingSec} 秒）；排著的 ${n.active?.kind ?? '沒有'}`);
    ev.push(`截圖：${await phone.screencap('E9-force-stop-banner')}`);
    check(banner, '沒有「被強制停止」的說明');
    check(!n.active && (await phone.fireAlarms()).length === 0, '暫停後不該排鬧鐘');
  },

  async E10(ctx, ev) {
    const { page, phone } = ctx;
    // A. svc power reboot（正常關機，有關機廣播）
    await page.resetToIdle();
    const run = await page.startFocus(240);
    check(run, '沒有排鬧鐘');
    await sleep(3_000);
    const t1 = await phone.nowMs();
    await phone.sh('svc power reboot', 15_000).catch(() => '');
    await phone.waitBoot();
    await reopen(ctx);
    const a = await page.snapshot();
    const na = await page.native();
    const atA = lastAppClosedPause(a.timeline);
    const ra = na.runs.find((x) => x.runId === run.runId);
    ev.push(`svc power reboot（${t1}）後打開：暫停=${a.isPaused}，自動暫停在 ${atA}（比下指令晚 ${atA != null ? atA - t1 : '?'} ms），關機廣播 ${na.shutdown?.atMs}，lostFate=${ra?.lostFate}、來源=${ra?.lostStoppedAtSource}，原因=${a.stopNotice?.cause}`);
    ev.push(`截圖：${await phone.screencap('E10a-after-svc-reboot')}`);
    check(a.isPaused && atA != null && atA >= t1 - 1000 && atA <= t1 + 15_000, '沒有暫停在關機的時間');
    check(a.stopNotice?.cause === 'reboot' && (await page.hasText('手機重新開機')), '原因不是重新開機');
    check(ra?.lostStoppedAtSource === 'SHUTDOWN_BROADCAST', `停止時間的來源應該是關機廣播：${ra?.lostStoppedAtSource}`);
    // B. ▶ 再 adb reboot（沒有關機廣播 → 最後確定還在跑的時間）
    await page.clickAria('繼續');
    const resumed = await waitFor('▶ 之後排好的鬧鐘', async () => {
      const s = await page.snapshot();
      const n = await page.native();
      return s.plan?.kind === 'countdown' && n.active && s.stored?.runId === n.active.runId ? s.stored : null;
    }, { timeoutMs: 8_000 });
    await sleep(5_000);
    const t2 = await phone.nowMs();
    await phone.adb.run(['reboot'], { allowFail: true, timeoutMs: 30_000 }).catch(() => undefined);
    await phone.waitBoot();
    await reopen(ctx);
    const b = await page.snapshot();
    const nb = await page.native();
    const atB = lastAppClosedPause(b.timeline);
    const rb = nb.runs.find((x) => x.runId === resumed.runId);
    ev.push(`adb reboot（${t2}）後打開：暫停=${b.isPaused}，自動暫停在 ${atB}（比下指令早 ${atB != null ? t2 - atB : '?'} ms），lostFate=${rb?.lostFate}、來源=${rb?.lostStoppedAtSource}，原因=${b.stopNotice?.cause}`);
    ev.push(`截圖：${await phone.screencap('E10b-after-adb-reboot')}`);
    check(b.isPaused && atB != null && atB <= t2 + 2_000 && atB > t1, '沒有暫停在重開機前最後確定還在跑的時間');
    check(b.stopNotice?.cause === 'reboot', '原因不是重新開機');
  },

  async E11(ctx, ev) {
    const { page, phone } = ctx;
    await page.resetToIdle();
    await page.startFocus(null);
    await page.clickAria('進入心流：時間到也不停，繼續計時');
    const n = await waitFor('排好心流的保護鬧鐘', async () => {
      const x = await page.native();
      return x.active?.kind === 'pomodoro:flowGuard' ? x : null;
    }, { timeoutMs: 8_000 });
    await sleep(1_000);
    const alarms = await phone.fireAlarms();
    const ongoing = await phone.notification(ONGOING_NOTIFICATION_ID);
    const nextClock = (await phone.sh('dumpsys alarm | grep -A3 "nextAlarmClockForUser\\|Next alarm clock"')).trim();
    ev.push(`心流：排 ${n.active?.kind} mode=${n.active?.mode} exact=${n.active?.exact}，觸發 ${new Date(n.active?.triggerAtMs ?? 0).toISOString()}；nextAlarmClockIsOurs=${n.nextAlarmClockIsOurs}`);
    ev.push(`dumpsys alarm：${alarms.map((a) => `${a.type} alarmClock=${a.alarmClock} window=${a.window}`).join('；')}；系統的下一個鬧鐘時鐘：${nextClock.replace(/\s+/g, ' ').slice(0, 200) || '（沒有）'}`);
    ev.push(`常駐通知「${ongoing?.title}」「${ongoing?.text}」`);
    ev.push(`截圖（狀態列，應該沒有鬧鐘圖示）：${await phone.screencap('E11-flow-statusbar')}`);
    check(alarms.length === 1 && alarms[0].type === 'RTC_WAKEUP' && !alarms[0].alarmClock, '保護鬧鐘不該是鬧鐘時鐘');
    check(!n.nextAlarmClockIsOurs, '系統的下一個鬧鐘時鐘是我們的（狀態列會有圖示）');
    await phone.app.forceStop();
    const stopAt = await phone.nowMs();
    ev.push(`強制停止：dumpsys 的鬧鐘 ${(await phone.fireAlarms()).length} 個`);
    await sleep(5_000);
    await reopen(ctx);
    const snap = await page.snapshot();
    const at = lastAppClosedPause(snap.timeline);
    ev.push(`打開：暫停=${snap.isPaused}，自動暫停在 ${at}（和強制停止差 ${at != null ? at - stopAt : '?'} ms），說明有「被強制停止」=${await page.hasText('被強制停止')}`);
    check(snap.isPaused && at != null && Math.abs(at - stopAt) <= 1500, '心流中強制停止後沒有暫停在當時');
  },

  async E12(ctx, ev) {
    const { page, phone } = ctx;
    await withRestore(ctx, '關掉假裝不準時', async () => {
      await page.ensure();
      await page.eval(`${HOOK}.forceInexact(false)`);
    }, async () => {
      await page.resetToIdle();
      const set = await page.eval<{ debugForceInexact: boolean }>(`${HOOK}.forceInexact(true)`);
      const st = await page.status();
      ev.push(`forceInexact(true) → ${J(set)}；getStatus canScheduleExactAlarms=${st.canScheduleExactAlarms}`);
      check(!st.canScheduleExactAlarms, '假裝不準時沒有生效');
      await page.pressStart();
      const title = await waitFor('開始前的檢查面板', () => page.sheetTitle(), { timeoutMs: 8_000 });
      const text = await page.sheetText();
      ev.push(`開始前跳出「${title}」，有「時間到可能不會準時響」=${text.includes('時間到可能不會準時響')}；截圖 ${await phone.screencap('E12-preflight-inexact')}`);
      check(text.includes('時間到可能不會準時響'), '開始前沒有警告不準時');
      await page.click('先這樣，照樣開始');
      await waitFor('開始專注', async () => (await page.snapshot()).status === 'focus', { timeoutMs: 8_000 });
      const run = await page.shortenAndWait(20);
      const n = await page.native();
      const alarms = await phone.fireAlarms();
      ev.push(`排的鬧鐘：stored.exact=${run.exact}、native exact=${n.active?.exact}；dumpsys：${alarms.map((a) => `alarmClock=${a.alarmClock} window=${a.window}`).join('；')}`);
      check(run.exact === false && n.active?.exact === false, '紀錄應該是 exact:false');
      check(alarms.length === 1 && !alarms[0].alarmClock, '不準時時不該用鬧鐘時鐘');
      await waitRinging(ctx, run.triggerAtMs, 15_000);
      const r = await firedRun(ctx, run.runId);
      const delay = (r.ringNowAtMs ?? r.firedAtMs ?? 0) - run.triggerAtMs;
      ev.push(`時間到：${r.ringNowAtMs != null ? `App 補響（ringNow，${r.ringNowMode}）` : '鬧鐘自己響'}，比倒數結束晚 ${delay} ms（設計是 3 秒後補響）；exact=${r.exact}`);
      check(r.ringNowAtMs != null && delay <= 4_500, 'App 開著時沒有在 3 秒左右補響');
      await silenceInApp(ctx, ev, run.runId);
    });
  },

  async E13(ctx, ev) {
    const { page, phone } = ctx;
    await withRestore(ctx, '全螢幕通知權限改回原本', async () => {
      await phone.sh(`appops set ${PKG} USE_FULL_SCREEN_INTENT default`);
    }, async () => {
      await phone.sh(`appops set ${PKG} USE_FULL_SCREEN_INTENT deny`);
      await page.resetToIdle({ setup: 'none' });
      const st = await page.status();
      ev.push(`appops USE_FULL_SCREEN_INTENT deny → canUseFullScreenIntent=${st.canUseFullScreenIntent}`);
      check(st.canUseFullScreenIntent === false, '權限沒有變成不允許');
      await page.pressStart();
      await waitFor('鬧鐘設定面板', () => page.sheetTitle(), { timeoutMs: 8_000 });
      const hasStep = await page.eval<boolean>(`!!document.getElementById('alarm-step-fullScreen')`);
      const stepText = await page.eval<string>(`document.getElementById('alarm-step-fullScreen')?.closest('section')?.innerText ?? ''`);
      ev.push(`設定面板有「螢幕關著時會亮起來」那一步=${hasStep}：${stepText.replace(/\s+/g, ' ').slice(0, 160)}`);
      check(hasStep, '設定面板沒有全螢幕那一步');
      await page.eval(`document.getElementById('alarm-step-fullScreen').closest('section').querySelector('button').click()`);
      const opened = await waitFor('打開系統設定', async () => {
        const top = await phone.topActivity();
        return top && !top.startsWith(PKG) ? top : null;
      }, { timeoutMs: 8_000 });
      ev.push(`按鈕打開：${opened}；截圖 ${await phone.screencap('E13-fsi-settings')}`);
      await phone.key('KEYCODE_BACK');
      await waitFor('回到 App', async () => (await phone.topActivity())?.startsWith(PKG), { timeoutMs: 8_000 });
      await page.click('設定好了，開始專注');
      await waitFor('開始專注', async () => (await page.snapshot()).status === 'focus', { timeoutMs: 8_000 });
      const run = await page.shortenAndWait(20);
      await phone.key('KEYCODE_SLEEP');
      await sleep(1_500);
      await waitRinging(ctx, run.triggerAtMs);
      await sleep(2_000);
      const top = await phone.topActivity();
      const wake = await phone.wakefulness();
      const noti = await phone.notification(RING_NOTIFICATION_ID);
      const players = await phone.startedPlayers();
      ev.push(`時間到（螢幕關著）：wakefulness=${wake}、最上層 ${top}、通知 importance=${noti?.importance}、聲音 ${players.map((p) => p.usage).join('、')}`);
      check(top !== `${PKG}/${RINGING_ACTIVITY}`, '沒有全螢幕權限卻打開了全螢幕畫面');
      check(noti && players.some((p) => p.usage === 'USAGE_ALARM'), '應該有通知和聲音');
      await phone.wakeAndUnlock();
      await sleep(500);
      ev.push(`叫醒後截圖：${await phone.screencap('E13-woken')}`);
      await phone.app.launch();
      await page.ensure();
      await silenceInApp(ctx, ev, run.runId);
      if (wake !== 'Asleep' && wake !== 'Dozing') throw new NeedsHuman(`螢幕在時間到時是 ${wake}（不是關著），要看截圖確認沒有跳出全螢幕畫面`);
    });
  },

  async E14(ctx, ev) {
    const { page, phone } = ctx;
    await withRestore(ctx, '通知權限改回允許', async () => {
      await phone.sh(`pm grant ${PKG} android.permission.POST_NOTIFICATIONS`);
      await phone.sh(`pm clear-permission-flags ${PKG} android.permission.POST_NOTIFICATIONS user-set user-fixed`);
    }, async () => {
      await page.ensure();
      await phone.sh(`pm revoke ${PKG} android.permission.POST_NOTIFICATIONS`);
      await sleep(1_500);
      await reopen(ctx);
      await page.resetToIdle();
      const st = await page.status();
      ev.push(`pm revoke POST_NOTIFICATIONS → notificationsEnabled=${st.notificationsEnabled}、notificationPermission=${st.notificationPermission}`);
      check(st.notificationsEnabled === false, '通知沒有被關掉');
      await page.pressStart();
      const title = await waitFor('開始前的檢查面板', () => page.sheetTitle(), { timeoutMs: 8_000 });
      const text = await page.sheetText();
      const fix = text.includes('允許通知') ? '允許通知' : text.includes('打開通知設定') ? '打開通知設定' : null;
      ev.push(`開始前跳出「${title}」：有「LifeSync 的通知沒有打開」=${text.includes('LifeSync 的通知沒有打開')}，修正按鈕「${fix}」；截圖 ${await phone.screencap('E14-preflight-notifications')}`);
      check(text.includes('的通知沒有打開') && fix, '開始前沒有警告通知');
      await page.click('先這樣，照樣開始');
      await waitFor('開始專注', async () => (await page.snapshot()).status === 'focus', { timeoutMs: 8_000 });
      const run = await page.shortenAndWait(15);
      await waitRinging(ctx, run.triggerAtMs);
      await sleep(1_500);
      const r = await firedRun(ctx, run.runId);
      const players = await phone.startedPlayers();
      const noti = await phone.notification(RING_NOTIFICATION_ID);
      ev.push(`時間到：聲音 ${players.map((p) => p.usage).join('、') || '沒有'}；通知 ${noti ? '有' : '沒有'}（notificationShown=${r.notificationShown}）；晚 ${(r.firedAtMs ?? 0) - run.triggerAtMs} ms`);
      check(players.some((p) => p.usage === 'USAGE_ALARM'), '沒有通知權限時應該照樣有聲音');
      await silenceInApp(ctx, ev, run.runId);
    });
  },

  async E15(ctx, ev) {
    const { page, phone } = ctx;
    const original = ctx.baseline.alarmVolume ?? 6;
    await withRestore(ctx, '鬧鐘音量改回原本', async () => {
      await phone.sh(`cmd media_session volume --stream 4 --set ${original}`);
    }, async () => {
      const out = await phone.sh('cmd media_session volume --stream 4 --set 0');
      const now = /volume is (\d+) in range \[(\d+)\.\.(\d+)\]/.exec(await phone.sh('cmd media_session volume --stream 4 --get'));
      const changed = now != null && Number(now[1]) !== original;
      await page.resetToIdle();
      const st = await page.status();
      ev.push(`設成 0：「${out.trim().split(/\r?\n/).pop()}」；實際 ${now?.[1]}（範圍 ${now?.[2]}..${now?.[3]}）；getStatus alarmVolume=${st.alarmVolume}/${st.alarmVolumeMax}`);
      if (st.alarmVolume === 0) {
        await page.pressStart();
        await waitFor('開始前的檢查面板', () => page.sheetTitle(), { timeoutMs: 8_000 });
        const text = await page.sheetText();
        ev.push(`開始前：有「鬧鐘音量是 0」=${text.includes('鬧鐘音量是 0')}；截圖 ${await phone.screencap('E15-preflight-volume')}`);
        check(text.includes('鬧鐘音量是 0'), '音量 0 時開始前沒有警告');
        return;
      }
      // 模擬器的鬧鐘音量最低只到 1：改成最低的 1，確認不會被當成 0（不跳警告），0 的警告由 tests/alarmSetup.test.ts 測
      await phone.sh('cmd media_session volume --stream 4 --set 1');
      const low = await page.status();
      if (!changed && low.alarmVolume !== 1) {
        ev.push(`用 adb 改不了鬧鐘音量（設 0、設 1 都還是 ${low.alarmVolume}）；音量 0 的警告由 tests/alarmSetup.test.ts（issuesFromStatus alarmVolume: 0 → alarmVolumeZero）測`);
        throw new NeedsHuman('模擬器上用 adb 改不了鬧鐘音量（最低只到 1，這次連 1 也設不進去），音量 0 的警告要在小米 14 上看：把鬧鐘音量拉到 0，按「開始專注」應該跳出「鬧鐘音量是 0」');
      }
      ev.push(`改成最低的 1：getStatus alarmVolume=${low.alarmVolume}/${low.alarmVolumeMax}`);
      check(low.alarmVolume === 1, '音量沒有變成 1');
      await page.startFocus(null);
      ev.push(`音量 ${low.alarmVolume} 時直接開始、沒有跳出面板（正確：不是 0）。音量 0 的警告由 tests/alarmSetup.test.ts（issuesFromStatus alarmVolume: 0 → alarmVolumeZero）測`);
      throw new NeedsHuman('模擬器的鬧鐘音量最低只到 1（invalid volume index 0），音量 0 的警告要在小米 14 上看：把鬧鐘音量拉到 0，按「開始專注」應該跳出「鬧鐘音量是 0」');
    });
  },

  async E16(ctx, ev) {
    const { page, phone } = ctx;
    const toggle = async (why: string) => {
      const node = await phone.tapNode('「Pop on screen」開關', (n) => /^pop on screen$/i.test(n.text));
      ev.push(`${why}：點「${node.text}」`);
      await sleep(1_000);
    };
    const backToApp = async () => {
      await phone.app.launch();
      await waitFor('回到 App', async () => (await phone.topActivity())?.startsWith(PKG), { timeoutMs: 8_000 });
      await page.ensure();
    };
    const importance = async () => (await page.status()).ringChannelImportance;
    await withRestore(ctx, '「專注計時時間到」頻道改回高重要性', async () => {
      await page.ensure();
      if ((await importance()) === 4) return;
      await page.eval(`${PLUGIN}.openSettings({ page: 'ringChannel' })`);
      await sleep(2_000);
      await toggle('改回原本');
      await backToApp();
      if ((await importance()) !== 4) ctx.log('[pomo] 頻道沒改回 4，要自己到設定改回「Pop on screen」');
    }, async () => {
      await page.resetToIdle();
      const opened = await page.eval<{ opened: string }>(`${PLUGIN}.openSettings({ page: 'ringChannel' })`);
      await sleep(2_000);
      ev.push(`openSettings ringChannel → ${opened.opened}，最上層 ${await phone.topActivity()}`);
      await toggle('調低');
      await backToApp();
      const low = await importance();
      ev.push(`調低後 ringChannelImportance=${low}`);
      check(low != null && low < 4, '頻道沒有調低');
      await page.pressStart();
      const title = await waitFor('開始前的檢查面板', () => page.sheetTitle(), { timeoutMs: 8_000 });
      const text = await page.sheetText();
      ev.push(`開始前跳出「${title}」：有「時間到的通知不會跳出來」=${text.includes('時間到的通知不會跳出來')}；截圖 ${await phone.screencap('E16-preflight-channel')}`);
      check(text.includes('時間到的通知不會跳出來'), '頻道調低時開始前沒有警告');
      await page.click('打開這項通知的設定');
      const top = await waitFor('打開頻道設定', async () => {
        const t = await phone.topActivity();
        return t && !t.startsWith(PKG) ? t : null;
      }, { timeoutMs: 8_000 });
      // 頁面標題剛打開時可能還在動畫，抓不到就再抓一次（也看 content-desc）
      const channelShown = await waitFor('頻道設定頁的標題「專注計時時間到」', async () =>
        (await phone.ui()).some((n) => n.text.includes('專注計時時間到') || n.contentDesc.includes('專注計時時間到')), { timeoutMs: 15_000, intervalMs: 1_500 }).catch(() => false);
      ev.push(`按鈕打開 ${top}，畫面上有「專注計時時間到」=${channelShown}；截圖 ${await phone.screencap('E16-channel-page')}`);
      check(channelShown, '打開的不是「專注計時時間到」那一頁');
      await toggle('改回');
      await backToApp();
      await page.click('重新檢查');
      await sleep(1_500);
      const fixed = await page.sheetText();
      ev.push(`改回後重新檢查：「都設好了，可以開始了。」=${fixed.includes('都設好了')}，ringChannelImportance=${await importance()}`);
      check(fixed.includes('都設好了'), '改回後重新檢查還有警告');
      await page.clickInSheet('開始專注');
      await waitFor('開始專注', async () => (await page.snapshot()).status === 'focus', { timeoutMs: 8_000 });
      ev.push('按面板上的「開始專注」→ 開始了');
    });
  },

  async E17(ctx, ev) {
    const { page, phone } = ctx;
    await page.resetToIdle();
    const run = await page.startFocus(240);
    check(run, '沒有排鬧鐘');
    await sleep(3_000);
    const t = await phone.nowMs();
    await phone.adb.run(['install', '-r', ctx.apk], { timeoutMs: 180_000 });
    await sleep(2_000);
    const alarms = await phone.fireAlarms();
    const ongoing = await phone.notification(ONGOING_NOTIFICATION_ID);
    ev.push(`adb install -r（${t}）後：鬧鐘 ${alarms.length} 個（origWhen=${alarms[0]?.origWhenMs}，原本 ${run.triggerAtMs}），常駐通知 ${ongoing ? '還在' : '被清掉'}`);
    await reopen(ctx);
    const snap = await page.snapshot();
    const n = await page.native();
    const r = n.runs.find((x) => x.runId === run.runId);
    const at = lastAppClosedPause(snap.timeline);
    await sleep(1_500);
    const ongoingAfter = await phone.notification(ONGOING_NOTIFICATION_ID);
    ev.push(`打開 App：計畫 ${snap.plan?.kind}、暫停=${snap.isPaused}、自動暫停在 ${at ?? '沒有'}、原因=${snap.stopNotice?.cause ?? '沒有'}；lostFate=${r?.lostFate ?? '沒有'}；排著的 ${n.active?.runId === run.runId ? '還是同一個' : n.active?.runId ?? '沒有'}；常駐通知 ${ongoingAfter ? `補回來了「${ongoingAfter.text}」` : '沒有'}`);
    if (alarms.length === 1) {
      // D4：API 36 上更新後鬧鐘還在 → 照樣計時；常駐通知被清掉的話開 App 時補回
      check(snap.plan?.kind === 'countdown' && !snap.isPaused && at == null, '鬧鐘還在，應該照樣計時（D4）');
      check(ongoingAfter, '打開 App 後常駐通知沒有補回來');
      ev.push('照 D4：這個系統更新 App 不會清掉鬧鐘，所以照樣計時（不是暫停）');
    } else {
      check(snap.isPaused && at != null && Math.abs(at - t) < 5_000 && snap.stopNotice?.cause === 'update', '鬧鐘被清掉，應該暫停在更新時、原因 update');
    }
  },

  async E18(ctx, ev) {
    const { page, phone } = ctx;
    await page.resetToIdle({ setup: 'none', xiaomi: 'on' });
    await page.pressStart();
    await waitFor('鬧鐘設定面板', () => page.sheetTitle(), { timeoutMs: 8_000 });
    const steps = await page.eval<{ id: string; title: string; button: string | null }[]>(`[...document.querySelectorAll('section[aria-labelledby^="alarm-step-"]')].map((s) => ({
      id: s.getAttribute('aria-labelledby').slice('alarm-step-'.length), title: s.querySelector('h4').textContent,
      button: [...s.querySelectorAll('button')].find((b) => b.className.includes('bg-sky-500') && !['有', '沒有'].includes(b.textContent.trim()))?.textContent.trim() ?? null }))`);
    ev.push(`設定步驟：${steps.map((s) => `${s.id}（${s.button ?? '沒有按鈕'}）`).join('、')}`);
    for (const id of ['xiaomiAutostart', 'battery', 'xiaomiRecents', 'xiaomiOtherPermissions']) check(steps.some((s) => s.id === id), `沒有小米的步驟 ${id}`);
    const answers: Record<string, '有' | '沒有'> = { xiaomiAutostart: '有', battery: '沒有', xiaomiRecents: '有', xiaomiOtherPermissions: '有' };
    const sectionJs = (id: string) => `document.getElementById('alarm-step-${id}').closest('section')`;
    for (const step of steps) {
      if (step.button && !step.button.includes('試一次鈴聲')) {
        await page.eval(`[...${sectionJs(step.id)}.querySelectorAll('button')].find((b) => b.textContent.trim() === ${J(step.button)}).click()`);
        await sleep(2_500);
        const top = await phone.topActivity();
        const leftApp = !!top && !top.startsWith(PKG);
        const shot = await phone.screencap(`E18-${step.id}`);
        if (leftApp) {
          for (let i = 0; i < 3 && !(await phone.topActivity())?.startsWith(PKG); i++) {
            await phone.key('KEYCODE_BACK');
            await sleep(1_200);
          }
          if (!(await phone.topActivity())?.startsWith(PKG)) await phone.app.launch();
          await sleep(1_000);
        }
        const feedback = await page.eval<string>(`[...${sectionJs(step.id)}.querySelectorAll('p')].map((p) => p.textContent).filter((t) => /打開了|已經|會響|權限|沒有成功/.test(t)).join(' / ')`);
        ev.push(`「${step.title}」按「${step.button}」→ ${leftApp ? `打開 ${top}` : '留在 App（例如權限已經給了）'}；回饋「${feedback}」；截圖 ${shot}`);
        check(leftApp || step.id === 'notifications', `「${step.button}」沒有打開任何東西`);
      }
      const answer = answers[step.id];
      if (answer) {
        await page.eval(`[...${sectionJs(step.id)}.querySelectorAll('button')].find((b) => b.textContent.trim() === ${J(answer)}).click()`);
        await sleep(300);
        const section = await page.eval<string>(`${sectionJs(step.id)}.innerText`);
        ev.push(`「${step.title}」回答「${answer}」${answer === '沒有' ? `，顯示自己找的說明=${section.includes('沒關係，可以照下面自己找')}` : ''}`);
        if (answer === '沒有') check(section.includes('沒關係，可以照下面自己找'), '回答「沒有」沒有顯示自己找的說明');
      }
    }
    const testRing = steps.find((s) => s.button?.includes('試一次鈴聲'));
    if (testRing) {
      await page.eval(`[...${sectionJs(testRing.id)}.querySelectorAll('button')].find((b) => b.textContent.includes('試一次鈴聲')).click()`);
      const t = await phone.nowMs();
      await waitFor('試響', () => phone.ringing(), { timeoutMs: 20_000, intervalMs: 300 });
      const late = (await phone.nowMs()) - t;
      ev.push(`「試一次鈴聲（10 秒後響）」：按下後 ${(late / 1000).toFixed(1)} 秒響了`);
      await page.eval(`${PLUGIN}.stopRinging()`);
      await waitSilent(ctx, '試響停掉');
    }
    ev.push(`設定面板截圖：${await phone.screencap('E18-sheet')}`);
    await page.click('設定好了，開始專注');
    await waitFor('開始專注', async () => (await page.snapshot()).status === 'focus', { timeoutMs: 8_000 });
    const record = await page.eval<{ doneAt: number | null; xiaomiAnswers: Record<string, unknown> }>(`JSON.parse(localStorage.getItem('lifesyncAlarmSetup'))`);
    ev.push(`lifesyncAlarmSetup：doneAt=${record.doneAt != null ? '有' : '沒有'}，xiaomiAnswers=${J(record.xiaomiAnswers)}`);
    check(record.doneAt != null, '沒有記下做完設定');
    check(record.xiaomiAnswers.autostart === 'yes' && record.xiaomiAnswers.battery === 'no' && record.xiaomiAnswers.otherPermissions === 'yes', '小米的回答沒有記對');
    // 設定頁最下面的「鬧鐘紀錄與小測試」
    await page.eval(`document.querySelectorAll('nav button')[3].click()`);
    // 面板預設收起來：按標題旁的「打開」
    await waitFor('設定頁的「鬧鐘紀錄與小測試」', () => page.eval<boolean>(`(() => {
      const h = [...document.querySelectorAll('h2')].find((e) => e.textContent.includes('鬧鐘紀錄與小測試'));
      const b = h && [...h.parentElement.querySelectorAll('button')].find((e) => e.textContent.trim() === '打開');
      if (!b) return false; b.click(); return true; })()`), { timeoutMs: 10_000 });
    await waitFor('測試面板載入', () => page.hasText('小米手機的三項設定'), { timeoutMs: 10_000 });
    const lines = ['「自動啟動」：有看到這個開關', '「省電策略」：沒有看到這個開關', '「鎖定畫面顯示、後台彈出介面」：有看到這個開關'];
    const shown = await page.eval<boolean[]>(`${J(lines)}.map((l) => document.body.innerText.includes(l))`);
    await page.eval(`(() => { const el = [...document.querySelectorAll('h4')].find((h) => h.textContent.includes('小米手機的三項設定')); (el || document.body).scrollIntoView(); window.scrollBy(0, -100); return true; })()`);
    await sleep(800);
    const panelLines = await page.eval<string>(`document.body.innerText.split('\\n').filter((l) => l.startsWith('「') && l.includes('：')).join(' / ')`);
    ev.push(`測試面板：${panelLines}；截圖 ${await phone.screencap('E18-test-panel')}`);
    check(shown.every(Boolean), '測試面板沒有顯示小米的回答');
  },

  async E19(ctx, ev) {
    const { page, phone } = ctx;
    // 1. 設定面板 + 返回鍵
    await page.resetToIdle({ setup: 'none' });
    await page.pressStart();
    await waitFor('鬧鐘設定面板', () => page.sheetTitle(), { timeoutMs: 8_000 });
    await phone.key('KEYCODE_BACK');
    await sleep(1_200);
    const sheetAfter = await page.sheetTitle();
    const snap = await page.snapshot();
    ev.push(`設定面板按返回鍵：面板 ${sheetAfter ? '還在' : '關掉了'}，番茄鐘 ${snap.status}（不該開始）`);
    check(!sheetAfter && snap.status === 'idle', '返回鍵沒有只關掉面板');
    // 2. 全螢幕畫面 + 返回鍵
    await withRestore(ctx, '鎖定畫面改回原本', async () => {
      await phone.sh(`locksettings set-disabled ${ctx.baseline.lockDisabled}`);
    }, async () => {
      await phone.sh('locksettings set-disabled false');
      await page.resetToIdle();
      const run = await page.startFocus(20);
      check(run, '沒有排鬧鐘');
      await phone.key('KEYCODE_SLEEP');
      await waitRinging(ctx, run.triggerAtMs);
      await waitFor('全螢幕「停止鈴聲」畫面', async () => (await phone.topActivity()) === `${PKG}/${RINGING_ACTIVITY}`, { timeoutMs: 10_000 });
      // 畫面剛亮起來時，按鍵可能還送到鎖定畫面；等「停止鈴聲」畫面真的接收按鍵（使用者看得到它）再按返回鍵
      const focusOk = await waitFor('「停止鈴聲」畫面接收按鍵', async () => (await phone.focusedWindow()) === `${PKG}/${RINGING_ACTIVITY}`, { timeoutMs: 10_000, intervalMs: 500 }).then(() => true, () => false);
      ev.push(`按返回鍵前接收按鍵的視窗：${(await phone.focusedWindow()) || '（沒有）'}${focusOk ? '' : '（等了 10 秒還不是「停止鈴聲」畫面）'}`);
      await sleep(500);
      await phone.key('KEYCODE_BACK');
      await sleep(3_000);
      const top = await phone.topActivity();
      const still = await phone.ringing();
      const players = await phone.startedPlayers();
      ev.push(`全螢幕畫面按返回鍵 3 秒後：最上層 ${top}、響鈴服務 ${still ? '還在響' : '停了'}、聲音 ${players.map((p) => p.usage).join('、') || '沒有'}；截圖 ${await phone.screencap('E19-after-back')}`);
      check(top !== `${PKG}/${RINGING_ACTIVITY}`, '全螢幕畫面沒有關掉');
      check(still && players.some((p) => p.usage === 'USAGE_ALARM'), '按返回鍵鈴聲就停了');
      await phone.wakeAndUnlock();
      await phone.app.launch();
      await page.ensure();
      await silenceInApp(ctx, ev, run.runId);
    });
  },
};

// ── 主程式 ──────────────────────────────────────────────────────────────────

const HELP = '用法：npm run phone:pomodoro-e2e -- [--skip-build] [--only E1,E7] [--serial emulator-<埠>] [--avd <模擬器名稱>] [--out <暫存資料夾裡的資料夾>]';

async function readBaseline(phone: Phone): Promise<Baseline> {
  const vol = /volume is (\d+)/.exec(await phone.sh('cmd media_session volume --stream 4 --get'));
  return {
    lockDisabled: (await phone.sh('locksettings get-disabled')).trim() === 'true',
    alarmVolume: vol ? Number(vol[1]) : null,
    screenOffTimeout: (await phone.sh('settings get system screen_off_timeout')).trim(),
  };
}

function printTable(results: PomodoroScenarioResult[]) {
  console.log('\n情境結果：');
  for (const r of results) {
    console.log(`${r.status.padEnd(6)} ${r.id.padEnd(3)} ${r.title}（${(r.ms / 1000).toFixed(1)} 秒）`);
    for (const e of r.evidence) console.log(`        - ${e}`);
    if (r.note) console.log(`        ! ${r.note}`);
  }
}

async function main() {
  let options: PomodoroE2eOptions;
  try {
    options = parsePomodoroE2eArgs(process.argv.slice(2));
  } catch (e) {
    console.error(HELP);
    console.error(messageOf(e));
    process.exit(2);
  }
  if (options.help) {
    console.log(HELP);
    return;
  }
  const outDir = options.outDir
    ? assertSafeWorkDir(path.resolve(options.outDir))
    : assertSafeWorkDir(fs.mkdtempSync(path.join(os.tmpdir(), `lifesync-pomodoro-e2e-${stamp()}-`)));
  fs.mkdirSync(outDir, { recursive: true });
  const logFile = path.join(outDir, 'e2e.log');
  const log = (line: string) => {
    fs.appendFileSync(logFile, `${new Date().toISOString()} ${line}\n`);
    console.log(line);
  };
  const cleanup = new Cleanup();
  let interrupted = false;
  const onSignal = () => {
    if (interrupted) return;
    interrupted = true;
    log('[pomo] 中斷，收尾中…');
    void cleanup.runAll(log).finally(() => process.exit(130));
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);

  const results: PomodoroScenarioResult[] = [];
  const header: string[] = [];
  let exitCode = 1;
  try {
    log(`[pomo] 證據資料夾：${outDir}`);
    const adbExe = defaultAdbPath();
    const hostAdb = new Adb(adbExe, null);
    const device = await findOrStartEmulator(hostAdb, { serial: options.serial, allowPhysical: false, avd: options.avd }, cleanup, log);
    check(!device.physical && isEmulatorSerial(device.serial), `不是模擬器：${device.serial}`);
    log(`[pomo] 裝置：${device.serial}`);
    const adb = new Adb(adbExe, device.serial);
    const app = new TestApp(adb, device);
    const phone = new Phone(adb, app, outDir, log);
    const sdk = (await phone.sh('getprop ro.build.version.sdk')).trim();
    header.push(`- 裝置：${device.serial}（API ${sdk}，${(await phone.sh('getprop ro.product.model')).trim()}）`, `- 時間：${new Date().toISOString()}`);

    if (!options.skipBuild) await runBuild(outDir, log);
    const apk = path.join(PROJECT_ROOT, APK_REL);
    check(fs.existsSync(apk), `沒有 APK：${apk}（先不加 --skip-build 跑一次）`);
    header.push(`- APK：${apk}（${fs.statSync(apk).mtime.toISOString()}）`);

    const baseline = await readBaseline(phone);
    log(`[pomo] 模擬器原本的設定：${J(baseline)}`);
    cleanup.add('改回模擬器的設定', async () => {
      await phone.sh(`locksettings set-disabled ${baseline.lockDisabled}`);
      if (baseline.alarmVolume != null) await phone.sh(`cmd media_session volume --stream 4 --set ${baseline.alarmVolume}`);
      await phone.sh('dumpsys deviceidle unforce');
      await phone.sh('dumpsys battery reset');
      await phone.sh(`appops set ${PKG} USE_FULL_SCREEN_INTENT default`);
      await phone.sh(`pm grant ${PKG} android.permission.POST_NOTIFICATIONS`);
      if (/^\d+$/.test(baseline.screenOffTimeout)) await phone.sh(`settings put system screen_off_timeout ${baseline.screenOffTimeout}`);
      await phone.sh('cmd statusbar collapse');
    });
    // 測試中螢幕不要自己關掉（要關時用電源鍵）
    await phone.sh('settings put system screen_off_timeout 1800000');

    log('[pomo] 安裝 APK、清掉測試版 App 的資料…');
    await adb.run(['install', '-r', apk], { timeoutMs: 180_000 });
    await app.clear();
    await phone.sh(`pm grant ${PKG} android.permission.POST_NOTIFICATIONS`);
    const port = await freePort();
    cleanup.add('移除 adb forward', async () => void (await adb.run(['forward', '--remove', `tcp:${port}`], { allowFail: true })));
    cleanup.add('關掉手機上的測試版 App', () => app.forceStop());
    await phone.wakeAndUnlock();
    await app.launch();
    const page = new AppPage(phone, port);
    await page.attach();
    cleanup.add('關掉 CDP 連線', async () => void (await page.session?.close().catch(() => {})));
    const ctx: Ctx = { phone, page, cleanup, apk, log, baseline };

    for (const id of pomodoroScenariosToRun(options.only)) {
      if (interrupted) break;
      const ev: string[] = [];
      const t0 = Date.now();
      log(`\n[pomo] ── ${id} ${POMODORO_TITLES[id]}`);
      let status: ScenarioStatus = 'PASS';
      let note: string | undefined;
      try {
        await phone.wakeAndUnlock();
        if ((await phone.topActivity())?.startsWith(PKG) !== true) await app.launch();
        await page.ensure();
        await scenarios[id](ctx, ev);
      } catch (e) {
        status = e instanceof NeedsHuman ? 'MANUAL' : 'FAIL';
        note = messageOf(e);
        log(`[pomo] ${id} ${status}：${note}`);
        if (status === 'FAIL') ev.push(`失敗時截圖：${await phone.screencap(`${id}-failure`)}`);
      }
      results.push({ id, title: POMODORO_TITLES[id], status, evidence: ev, note, ms: Date.now() - t0 });
      for (const e of ev) log(`[pomo]   ${e}`);
      // 下一個情境前：收起通知列、叫醒、回到 App（失敗的情境留下的狀態不要影響下一個）
      try {
        await phone.wakeAndUnlock();
        await page.ensure();
        await page.eval(`(async () => { try { await ${PLUGIN}.stopRinging(); } catch {} })()`);
      } catch (re) {
        log(`[pomo] 恢復失敗（後面的情境可能跟著失敗）：${messageOf(re)}`);
      }
    }
    exitCode = results.some((r) => r.status === 'FAIL') ? 1 : 0;
  } catch (e) {
    log(`[pomo] 中止：${messageOf(e)}`);
  } finally {
    const failed = await cleanup.runAll(log);
    if (failed.length) log(`[pomo] 有收尾沒做完：${failed.join('、')}`);
    fs.writeFileSync(path.join(outDir, 'report.json'), JSON.stringify(results, null, 2));
    fs.writeFileSync(path.join(outDir, 'report.md'), formatPomodoroReport(results, header));
    printTable(results);
    console.log(`\n證據資料夾：${outDir}`);
  }
  process.exit(exitCode);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void main();
}
