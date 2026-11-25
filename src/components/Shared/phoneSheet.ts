// 對話框在手機上改成「從下面滑上來的面板」（第 3 階段計畫 D7）用的 class。
// 全部是 max-md:（寬度小於 768px 才生效），電腦版的對話框完全不變。
// 一定要寫成完整的字串常數：Tailwind 是直接掃描原始碼找 class 名稱，拼接出來的名稱它找不到。
//
// 用法：把常數加到對話框原本的 class 後面，例如
//   <div className={`fixed inset-0 … flex items-center justify-center p-4 ${SHEET_BACKDROP}`}>
//     <div className={`… max-w-lg rounded-[32px] ${SHEET_PANEL}`}>
//       <div className={`… p-8 ${SHEET_HEADER}`}>標題</div>
//       <div className={`… p-8 ${SHEET_BODY}`}>內容</div>

/** 最外層的半透明背景：面板貼齊畫面底部、左右不留空 */
export const SHEET_BACKDROP = 'max-md:items-end max-md:p-0';

/** 面板本身：滿版寬、只有上面兩個角是圓的、最高到狀態列下方一點、內容自己捲動 */
export const SHEET_PANEL =
  'max-md:max-w-none max-md:rounded-b-none max-md:rounded-t-[28px] max-md:max-h-[calc(100dvh-var(--safe-area-inset-top,env(safe-area-inset-top,0px))-0.75rem)] max-md:flex max-md:flex-col';

/** 面板的標題列：留白小一點 */
export const SHEET_HEADER = 'max-md:p-5';

/** 面板的內容：留白小一點、可以捲動、底部讓開手勢列 */
export const SHEET_BODY = 'max-md:p-5 max-md:overflow-y-auto max-md:pb-[max(1.25rem,env(safe-area-inset-bottom,0px))]';
