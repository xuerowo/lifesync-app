// 畫面截圖比對用的假資料（階段 3 的驗證工具，第 3 階段計畫第 7 節）。
//
// 用法（在專案資料夾執行）：
//   node scripts/ui-fixture.ts                 寫到系統暫存資料夾的 ls3\fixture\
//   node scripts/ui-fixture.ts --out <資料夾>   寫到指定的資料夾（不能是專案的 data\ 或安裝版的資料夾）
// 最後一行（stdout）印出資料檔路徑，直接接給沙盒：
//   npm run sandbox -- --built --debug-port 9301 --copy <資料檔路徑>
//
// 內容全部是編出來的：以 src/platform/sampleData.ts 的範例資料為底，再加上「容易把版面撐壞」的內容：
// 很長的標題、每個維度 3 個目標、超過一頁的任務／專注／抽卡紀錄、很長的筆記、有圖片也有文字的卡池。
// 「現在」固定是 FIXTURE_NOW（ui-shots.ts 也把畫面的時鐘停在這個時間），所以哪一天跑出來的畫面都一樣。
// 圖片是程式畫的色塊（PNG），放在輸出資料夾的 images\，資料裡用絕對路徑指向它們。
import fs from 'fs';
import os from 'os';
import path from 'path';
import zlib from 'zlib';
import { register } from 'module';
import { fileURLToPath, pathToFileURL } from 'url';
import type {
  Achievement, LifeSyncData, Note, PomodoroEvent, PomodoroRecord, PomodoroSessionTask,
  RewardHistoryRecord, Rarity, Rule, RuleViolation, SubTask, TaskHistoryRecord, TaskType, IndicatorId,
} from '../src/types/data.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '..');
const DATA_FILE_NAME = 'lifesync-data.json';

/** 假資料的「現在」：2026-11-18（星期三）本地時間 10:30。ui-shots.ts 也把畫面的時鐘停在這裡 */
export const FIXTURE_NOW = { year: 2026, month: 11, day: 18, hour: 10, minute: 30 };
export function fixtureNowMs(): number {
  const { year, month, day, hour, minute } = FIXTURE_NOW;
  return new Date(year, month - 1, day, hour, minute, 0, 0).getTime();
}

/** 預設的輸出資料夾：系統暫存資料夾的 ls3\fixture */
export const DEFAULT_FIXTURE_DIR = path.join(os.tmpdir(), 'ls3', 'fixture');

// ---------------------------------------------------------------------------
// 讀入 sampleData.ts：它間接用到 src/constants/index.tsx（有 JSX），Node 不會直接執行 .tsx，
// 所以先掛一個只處理 .tsx 的載入器，用專案裡已經有的 typescript 把 JSX 轉成一般 JS。
// ---------------------------------------------------------------------------

const TSX_HOOKS = `
import fs from 'fs';
import { fileURLToPath } from 'url';
let ts;
export async function initialize(data) { ts = (await import(data.tsUrl)).default; }
export async function load(url, context, nextLoad) {
  if (!url.startsWith('file:') || !url.endsWith('.tsx')) return nextLoad(url, context);
  const file = fileURLToPath(url);
  const out = ts.transpileModule(fs.readFileSync(file, 'utf-8'), {
    fileName: file,
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  });
  return { format: 'module', source: out.outputText, shortCircuit: true };
}
`;

let hooksInstalled = false;
async function loadSampleData(): Promise<(now: Date) => LifeSyncData> {
  if (!hooksInstalled) {
    const tsUrl = pathToFileURL(path.join(PROJECT_ROOT, 'node_modules', 'typescript', 'lib', 'typescript.js')).href;
    register(`data:text/javascript,${encodeURIComponent(TSX_HOOKS)}`, { parentURL: import.meta.url, data: { tsUrl } });
    hooksInstalled = true;
  }
  // 用變數當路徑：型別檢查（tsconfig.node.json 沒開 JSX）不會跟著檢查到 .tsx 檔
  const sampleUrl = pathToFileURL(path.join(PROJECT_ROOT, 'src', 'platform', 'sampleData.ts')).href;
  const mod = (await import(sampleUrl)) as { createSampleData: (now: Date) => LifeSyncData };
  return mod.createSampleData;
}

// ---------------------------------------------------------------------------
// PNG（不用任何套件：zlib 壓縮 + 自己算 CRC）
// ---------------------------------------------------------------------------

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (const byte of buf) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

/** 畫一張色塊圖：兩種顏色的斜向漸層，加上一個圓和幾條橫紋，每張依 seed 不同 */
export function makePng(width: number, height: number, seed: number): Buffer {
  const hue = (seed * 67) % 360;
  const toRgb = (h: number, s: number, l: number): [number, number, number] => {
    const a = s * Math.min(l, 1 - l);
    const f = (n: number) => {
      const k = (n + h / 30) % 12;
      return Math.round(255 * (l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1))));
    };
    return [f(0), f(8), f(4)];
  };
  const c1 = toRgb(hue, 0.7, 0.55);
  const c2 = toRgb((hue + 140) % 360, 0.6, 0.35);
  const raw = Buffer.alloc((width * 3 + 1) * height);
  const cx = width * (0.3 + (seed % 3) * 0.2);
  const cy = height * 0.4;
  const r = Math.min(width, height) * 0.22;
  for (let y = 0; y < height; y++) {
    const row = y * (width * 3 + 1);
    raw[row] = 0; // 這一列不做濾波
    for (let x = 0; x < width; x++) {
      const t = (x / width + y / height) / 2;
      let rgb: [number, number, number] = [
        Math.round(c1[0] * (1 - t) + c2[0] * t),
        Math.round(c1[1] * (1 - t) + c2[1] * t),
        Math.round(c1[2] * (1 - t) + c2[2] * t),
      ];
      if ((x - cx) ** 2 + (y - cy) ** 2 < r * r) rgb = [250, 245, 230];
      else if (Math.floor(y / 24) % 7 === 0) rgb = [rgb[0] * 0.8, rgb[1] * 0.8, rgb[2] * 0.8].map(Math.round) as [number, number, number];
      raw[row + 1 + x * 3] = rgb[0];
      raw[row + 2 + x * 3] = rgb[1];
      raw[row + 3 + x * 3] = rgb[2];
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // 每個顏色 8 位元
  ihdr[9] = 2; // RGB
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

// ---------------------------------------------------------------------------
// 假資料
// ---------------------------------------------------------------------------

const DAY_MS = 24 * 60 * 60 * 1000;
const MINUTE_MS = 60 * 1000;
const ODDS: Record<Rarity, number> = { N: 50, R: 25, SR: 15, SSR: 8, UR: 2 };

const LONG_PLAN_TITLE = '把家裡每個房間的收納系統重新規劃一遍，順便把用不到的東西整理出來捐出去或回收';
const LONG_TASK_TITLE = '整理衣櫃：先把所有衣服拿出來分成「常穿、偶爾穿、不穿」三堆，再決定要留下哪些';
const LONG_WORD_TASK = '整理 Downloads 資料夾裡的 photo_backup_2026_spring_trip_final_v3_really_final.zip';

const LONG_NOTE = [
  '這週試著把早上的時間留給最重要的事，結果比想像中順利。',
  '',
  '一、起床後先不看手機，先喝一杯水、伸展五分鐘，再坐下來把今天最重要的一件事寫在紙上。這樣做了四天，有三天真的在中午前完成了那件事。',
  '二、下午容易分心，改成每 25 分鐘休息一次，休息時站起來走一走，不滑手機。效果普通，但至少比較不會一直拖延。',
  '三、晚上的閱讀時間常常被其他事情擠掉。下週想試試看把閱讀改到通勤的時候，用手機看電子書。',
  '',
  '要記得的事：',
  '- 週六早上去市場買菜，順便買新的收納盒（量好尺寸：寬 30 公分、深 40 公分、高 25 公分）。',
  '- 週日下午整理書桌和抽屜，把不用的文具集中放一盒。',
  '- 月底前把這個月的支出記錄整理好，看看哪些可以省下來。',
  '',
  '一段很長、沒有換行的文字，用來測試會不會超出框框：今天天氣很好所以決定出門走走結果走到一半下起雨來只好在便利商店躲雨順便買了一杯熱咖啡坐在窗邊看雨看了半小時才回家。',
].join('\n');

/** 建立整份假資料（每次呼叫都是全新物件） */
export async function buildFixtureData(imagePaths: string[], now = new Date(fixtureNowMs())): Promise<LifeSyncData> {
  const createSampleData = await loadSampleData();
  const data = createSampleData(now);

  const at = (daysAgo: number, hour = 9, minute = 0): Date => {
    const d = new Date(now.getTime() - daysAgo * DAY_MS);
    d.setHours(hour, minute, 0, 0);
    return d;
  };
  const utc = (daysAgo: number, hour?: number, minute?: number) => at(daysAgo, hour, minute).toISOString();
  const pad = (n: number) => String(n).padStart(2, '0');
  const dateOnly = (daysFromNow: number) => {
    const d = new Date(now.getTime() + daysFromNow * DAY_MS);
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  };

  // 每個維度 3 個目標（上限），其中一個標題很長
  data.goals.growth.push(
    { id: 'fx-goal-growth-2', title: '學會用試算表整理每個月的開銷', order: 2 },
    { id: 'fx-goal-growth-3', title: '每天花三十分鐘練習英文聽力和口說，一年後可以不看字幕看完一部電影', order: 3 },
  );
  data.goals.health.push(
    { id: 'fx-goal-health-2', title: '每天睡滿七小時', order: 2 },
    { id: 'fx-goal-health-3', title: '少喝含糖飲料', order: 3 },
  );
  data.goals.happiness.push(
    { id: 'fx-goal-happiness-2', title: '每個月和朋友聚一次', order: 2 },
    { id: 'fx-goal-happiness-3', title: '整理出一個舒服的角落', order: 3 },
  );

  // 一個標題很長、任務很多的計畫
  data.majorTasks.push({
    id: 'fx-plan-long', indicatorId: 'happiness', goalId: 'fx-goal-happiness-3', title: LONG_PLAN_TITLE,
    startDate: dateOnly(-3), endDate: dateOnly(40), completed: false, createdAt: utc(3), sortOrder: 3,
  });
  data.majorTasks.push({
    id: 'fx-plan-english', indicatorId: 'growth', goalId: 'fx-goal-growth-3', title: '英文聽力練習',
    startDate: dateOnly(-30), endDate: dateOnly(60), completed: false, createdAt: utc(30), sortOrder: 4,
  });
  const extraSubs: SubTask[] = [
    { id: 'fx-task-closet', majorTaskId: 'fx-plan-long', indicatorId: 'happiness', goalId: 'fx-goal-happiness-3', title: LONG_TASK_TITLE, type: 'precise', startDateTime: `${dateOnly(1)}T14:00`, endDateTime: `${dateOnly(1)}T17:30`, noTime: false, completed: false, isPriority: true, priorityOrder: 2, rewardTickets: 3, createdAt: utc(3), sortOrder: 0 },
    { id: 'fx-task-downloads', majorTaskId: 'fx-plan-long', indicatorId: 'happiness', goalId: 'fx-goal-happiness-3', title: LONG_WORD_TASK, type: 'precise', noTime: true, completed: false, isPriority: false, priorityOrder: 0, rewardTickets: 1, createdAt: utc(3), sortOrder: 1 },
    { id: 'fx-task-dishes', majorTaskId: 'fx-plan-long', indicatorId: 'happiness', goalId: 'fx-goal-happiness-3', title: '晚餐後馬上洗碗', type: 'daily', startTime: '19:30', endTime: '20:00', noTime: false, completed: false, isPriority: false, priorityOrder: 0, rewardTickets: 1, createdAt: utc(3), completionCount: 3, lastCompletedAt: null, sortOrder: 2 },
    { id: 'fx-task-trash', majorTaskId: 'fx-plan-long', indicatorId: 'happiness', goalId: 'fx-goal-happiness-3', title: '倒垃圾和資源回收', type: 'weekly', days: [2, 4, 6], startTime: '20:00', endTime: '20:30', noTime: false, completed: false, isPriority: false, priorityOrder: 0, rewardTickets: 1, createdAt: utc(3), completionCount: 2, lastCompletedAt: null, sortOrder: 3 },
    { id: 'fx-task-podcast', majorTaskId: 'fx-plan-english', indicatorId: 'growth', goalId: 'fx-goal-growth-3', title: '聽一集英文 Podcast', type: 'daily', noTime: true, completed: false, isPriority: false, priorityOrder: 0, rewardTickets: 1, createdAt: utc(30), completionCount: 12, lastCompletedAt: null, sortOrder: 0 },
    { id: 'fx-task-shadow', majorTaskId: 'fx-plan-english', indicatorId: 'growth', goalId: 'fx-goal-growth-3', title: '跟讀 10 分鐘', type: 'infinite', noTime: true, completed: false, isPriority: false, priorityOrder: 0, rewardTickets: 2, createdAt: utc(30), completionCount: 7, lastCompletedAt: null, sortOrder: 1 },
  ];
  data.subTasks.push(...extraSubs);
  data.archivedSubTasks.push(
    { id: 'fx-task-boxes', majorTaskId: 'fx-plan-long', indicatorId: 'happiness', goalId: 'fx-goal-happiness-3', title: '量收納盒的尺寸', type: 'precise', noTime: true, completed: true, completedAt: utc(2, 11, 0), isPriority: false, priorityOrder: 0, rewardTickets: 1, createdAt: utc(3) },
    { id: 'fx-task-old-habit', majorTaskId: 'fx-plan-english', indicatorId: 'growth', goalId: 'fx-goal-growth-3', title: '每天背 20 個單字', type: 'daily', noTime: true, completed: true, completedAt: utc(9, 22, 0), stoppedAt: utc(9, 22, 0), isPriority: false, priorityOrder: 0, rewardTickets: 1, createdAt: utc(30), completionCount: 15 },
  );
  data.archivedTasks.push(
    { id: 'fx-plan-done', indicatorId: 'health', goalId: 'sample-goal-health', title: '完成一次五公里路跑', startDate: dateOnly(-60), endDate: dateOnly(-20), completed: true, completedAt: utc(21, 9, 0), createdAt: utc(60) },
  );
  data.archivedGoals.push(
    { id: 'fx-goal-done-2', indicatorId: 'growth', title: '讀完一本程式入門書', order: 4, completedAt: utc(40, 21, 0) },
  );

  // 任務紀錄：共 30 筆（3 頁）
  const historyPool: Array<[string, string, IndicatorId, TaskType]> = [
    ['讀 20 頁書', '讀完《時間管理入門》', 'growth', 'daily'],
    ['伸展 10 分鐘', '養成運動習慣', 'health', 'infinite'],
    ['慢跑 30 分鐘', '養成運動習慣', 'health', 'weekly'],
    ['晚餐後馬上洗碗', LONG_PLAN_TITLE, 'happiness', 'daily'],
    ['聽一集英文 Podcast', '英文聽力練習', 'growth', 'daily'],
    ['跟讀 10 分鐘', '英文聽力練習', 'growth', 'infinite'],
    [LONG_TASK_TITLE, LONG_PLAN_TITLE, 'happiness', 'precise'],
  ];
  const extraHistory: TaskHistoryRecord[] = [];
  for (let i = 0; i < 24; i++) {
    const [title, plan, indicatorId, type] = historyPool[i % historyPool.length];
    extraHistory.push({
      id: `fx-record-${i + 1}`, title, majorTaskTitle: plan, indicatorId, type,
      completedAt: utc(7 + Math.floor(i / 2), 8 + (i % 12), (i * 7) % 60), rewardTickets: 1 + (i % 3),
    });
  }
  data.taskHistory.push(...extraHistory);

  // 抽卡紀錄：共 26 筆（3 頁），其中幾筆待領取（含圖片、很長的文字）
  const imagePrize = (i: number) => ({ type: 'image' as const, content: imagePaths[i % imagePaths.length] });
  const rewardTexts: Array<[Rarity, string]> = [
    ['N', '喝一杯手搖飲'], ['N', '滑手機 15 分鐘'], ['R', '看一集喜歡的影集'], ['R', '吃一份甜點'],
    ['SR', '玩一小時遊戲'], ['N', '喝一杯手搖飲'], ['SSR', '去看一場電影'], ['R', '吃一份甜點'],
    ['N', '滑手機 15 分鐘'], ['UR', '買一個想要很久的東西'], ['N', '喝一杯手搖飲'], ['R', '看一集喜歡的影集'],
  ];
  const extraRewards: RewardHistoryRecord[] = [
    { id: 'fx-draw-pending-1', rarity: 'SR', prize: imagePrize(0), timestamp: utc(0, 9, 10), claimed: false, odds: ODDS },
    { id: 'fx-draw-pending-2', rarity: 'N', prize: { type: 'text', content: '週末睡到自然醒，起床後去巷口那家早餐店點一份最豪華的套餐，再慢慢散步回家' }, timestamp: utc(0, 9, 5), claimed: false, odds: ODDS },
    { id: 'fx-draw-pending-3', rarity: 'N', prize: { type: 'text', content: '喝一杯手搖飲' }, timestamp: utc(0, 9, 0), claimed: false, odds: ODDS },
    { id: 'fx-draw-pending-4', rarity: 'SSR', prize: imagePrize(1), timestamp: utc(2, 20, 0), claimed: false, odds: ODDS },
  ];
  for (let i = 0; i < 20; i++) {
    const [rarity, content] = rewardTexts[i % rewardTexts.length];
    const prize = i % 5 === 4 ? imagePrize(i) : { type: 'text' as const, content };
    extraRewards.push({
      id: `fx-draw-${i + 1}`, rarity, prize, timestamp: utc(4 + i, 21, (i * 11) % 60), claimed: true,
      claimedAt: utc(4 + i, 22, 0), odds: ODDS, ...(i === 7 ? { taskTitle: '補登：上個月忘了記的', oddsAssumed: true } : {}),
    });
  }
  data.rewardHistory = [...extraRewards.slice(0, 4), ...data.rewardHistory, ...extraRewards.slice(4)];

  // 卡池：每個稀有度都有幾個；SR 有一個圖庫（多張圖），SSR 有一張舊式的單張圖片，N 有很長的文字
  data.lotteryPrizes.N.push(
    { id: 'fx-prize-n3', type: 'text', content: '週末睡到自然醒，起床後去巷口那家早餐店點一份最豪華的套餐，再慢慢散步回家' },
    { id: 'fx-prize-n4', type: 'text', content: '聽一張喜歡的專輯' },
    { id: 'fx-prize-n5', type: 'text', content: '買一包零食' },
    { id: 'fx-prize-n6', type: 'text', content: '泡一壺好茶' },
  );
  data.lotteryPrizes.R.push({ id: 'fx-prize-r3', type: 'text', content: '叫一次外送' });
  data.lotteryPrizes.SR.push({
    id: 'fx-prize-sr-pool', type: 'image-pool', content: imagePaths.slice(0, 4), folderPath: path.dirname(imagePaths[0]),
  });
  data.lotteryPrizes.SSR.push({ id: 'fx-prize-ssr-image', type: 'image', content: imagePaths[4 % imagePaths.length] });

  // 成就：有可以領的、已經領的
  const extraAchievements: Achievement[] = [
    { id: 'fx-achievement-1', type: 'growth', title: '小小讀書人', condition: 3, rewardText: '買一本想看很久的書', claimed: false, claimedAt: null, createdAt: utc(30) },
    { id: 'fx-achievement-2', type: 'happiness', title: '生活達人', condition: 2, rewardText: '去吃一頓好吃的', claimed: true, claimedAt: utc(5, 12, 0), createdAt: utc(30) },
    { id: 'fx-achievement-3', type: 'total', title: '持之以恆，一步一步往前走', condition: 100, rewardText: '安排一趟兩天一夜的小旅行，去一個從來沒去過的地方', claimed: false, claimedAt: null, createdAt: utc(30) },
  ];
  data.achievements.push(...extraAchievements);

  // 筆記：一篇很長的，加上幾篇短的
  const extraNotes: Note[] = [
    { id: 'fx-note-long', title: '這週的生活回顧：早上的時間、下午的專注、晚上的閱讀', content: LONG_NOTE, createdAt: utc(1, 22, 0), updatedAt: utc(0, 8, 30) },
    { id: 'fx-note-short', title: '購物清單', content: '牛奶、雞蛋、吐司、香蕉', createdAt: utc(2, 18, 0), updatedAt: utc(2, 18, 0) },
    { id: 'fx-note-untitled', title: '', content: '突然想到：可以把每週的運動排在固定的時間，比較不會忘記。', createdAt: utc(5, 7, 0), updatedAt: utc(5, 7, 0) },
  ];
  data.notes.unshift(...extraNotes);

  const extraRules: Rule[] = [
    { id: 'fx-rule-3', content: '想買東西先放進購物車三天，三天後還想要再買。', createdAt: utc(10), penaltyTickets: 2 },
    { id: 'fx-rule-4', content: '遇到讓自己生氣的訊息，先不要回，等十分鐘、喝口水、想清楚自己真正想說的是什麼，再決定要不要回、怎麼回比較好。', createdAt: utc(9) },
    { id: 'fx-rule-5', content: '每天睡前花一分鐘想想今天做得好的一件事。', createdAt: utc(8), penaltyTickets: 0 },
  ];
  data.rules.push(...extraRules);

  // 違反紀錄：新的在前；有扣 2 張、扣 0 張，還有一筆的準則已經刪掉
  const extraViolations: RuleViolation[] = [
    { id: 'fx-violation-3', ruleId: 'fx-rule-3', ruleContent: extraRules[0].content, violatedAt: utc(1, 21, 15), penaltyTickets: 2 },
    { id: 'fx-violation-2', ruleId: 'fx-rule-5', ruleContent: extraRules[2].content, violatedAt: utc(3, 23, 40), penaltyTickets: 0 },
    { id: 'fx-violation-1', ruleId: 'fx-rule-deleted', ruleContent: '每天至少走路三十分鐘。', violatedAt: utc(6, 20, 0), penaltyTickets: 1 },
  ];
  data.ruleViolations.unshift(...extraViolations);

  // 專注紀錄：共 13 筆（2 頁），有完成任務、心流、暫停
  const sessionTask = (sub: SubTask, done: boolean): PomodoroSessionTask => ({ ...sub, isCompleted: done, sessionCount: done ? 1 : 0 });
  const reading = data.subTasks.find((t) => t.id === 'sample-task-reading')!;
  const podcast = data.subTasks.find((t) => t.id === 'fx-task-podcast')!;
  const closet = data.subTasks.find((t) => t.id === 'fx-task-closet')!;
  const extraPomodoro: PomodoroRecord[] = [];
  for (let i = 0; i < 12; i++) {
    const start = at(2 + i, 13 + (i % 5), (i * 13) % 60);
    const t = (min: number) => new Date(start.getTime() + min * MINUTE_MS).toISOString();
    const cycles = 1 + (i % 3);
    const timeline: PomodoroEvent[] = [];
    let m = 0;
    for (let c = 0; c < cycles; c++) {
      timeline.push({ type: 'focus_start', time: t(m) });
      if (c === 0 && i % 2 === 0) {
        timeline.push({ type: 'task_complete', time: t(m + 12), taskId: reading.id, taskTitle: reading.title, rewardTickets: 1 });
      }
      if (c === 1 && i % 4 === 1) {
        timeline.push({ type: 'pause_start', time: t(m + 8) }, { type: 'pause_end', time: t(m + 11) });
        m += 3;
      }
      m += 25;
      timeline.push({ type: 'await_start', time: t(m), next: 'break' });
      if (i % 3 === 2 && c === cycles - 1) {
        timeline.push({ type: 'flow_start', time: t(m + 1) });
        m += 15;
      }
      timeline.push({ type: 'break_start', time: t(m + 1) });
      m += 6;
    }
    timeline.push({ type: 'end', time: t(m) });
    const flow = i % 3 === 2 ? 15 * 60 : 0;
    extraPomodoro.push({
      id: `fx-pomodoro-${i + 1}`, startTime: t(0), endTime: t(m), totalDuration: m * 60,
      focusDuration: cycles * 25 * 60, flowDuration: flow, breakDuration: cycles * 5 * 60, completedCycles: cycles, timeline,
      tasks: i % 2 === 0 ? [sessionTask(reading, true), sessionTask(i % 4 === 0 ? closet : podcast, false)] : [],
    });
  }
  data.pomodoroHistory.push(...extraPomodoro);

  data.lotteryTickets = 37;
  return data;
}

/** 輸出資料夾不能是專案的 data\ 或安裝版的資料夾（含裡面） */
export function isForbiddenOutDir(dir: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const resolved = path.resolve(dir).toLowerCase();
  const forbidden = [path.join(PROJECT_ROOT, 'data')];
  if (env.APPDATA) forbidden.push(path.join(env.APPDATA, 'lifesync-app'));
  return forbidden.some((f) => {
    const root = path.resolve(f).toLowerCase();
    return resolved === root || resolved.startsWith(root + path.sep);
  });
}

/** 寫出假資料和圖片，回傳資料檔路徑 */
export async function writeFixture(outDir: string): Promise<string> {
  if (isForbiddenOutDir(outDir)) throw new Error(`不能寫到真實資料的資料夾：${outDir}`);
  const imagesDir = path.join(outDir, 'images');
  fs.mkdirSync(imagesDir, { recursive: true });
  const imagePaths: string[] = [];
  for (let i = 0; i < 6; i++) {
    const file = path.join(imagesDir, `fixture-${i + 1}.png`);
    fs.writeFileSync(file, makePng(i % 2 === 0 ? 360 : 480, i % 2 === 0 ? 480 : 320, i + 1));
    imagePaths.push(file);
  }
  const data = await buildFixtureData(imagePaths);
  const dataFile = path.join(outDir, DATA_FILE_NAME);
  fs.writeFileSync(dataFile, JSON.stringify(data, null, 2), 'utf-8');
  return dataFile;
}

async function main() {
  const argv = process.argv.slice(2);
  let outDir = DEFAULT_FIXTURE_DIR;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--out' && argv[i + 1] && !argv[i + 1].startsWith('--')) outDir = path.resolve(argv[++i]);
    else {
      console.error('用法：node scripts/ui-fixture.ts [--out <資料夾>]');
      process.exit(1);
    }
  }
  const dataFile = await writeFixture(outDir);
  console.error(`[ui-fixture] 假資料（「現在」固定是 ${new Date(fixtureNowMs()).toLocaleString()}）已寫好`);
  console.log(dataFile);
}

// 直接執行時才寫檔；被 ui-shots.ts import 時只提供常數和函式
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e: unknown) => {
    console.error(`[ui-fixture] ${e instanceof Error ? e.stack : String(e)}`);
    process.exit(1);
  });
}
