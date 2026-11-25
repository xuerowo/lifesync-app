// 「⋯」更多操作按鈕（第 3 階段計畫 D5）。
// 電腦版把滑鼠移到卡片上才出現的工具列（編輯、刪除…），手機上沒有「移上去」這回事，
// 所以手指點按時改成顯示這顆按鈕，點了才打開工具列。有滑鼠時這顆按鈕不顯示（hidden），電腦版畫面不變。
//
// 用法（列表裡同時只開一個：父元件記一個 openId；useOutsideTap 在 src/hooks/useOutsideTap.ts，
// 點外面或按 Android 返回鍵都會收起，所以每個「⋯」都要用它，tests/moreMenuBack.test.tsx 檢查）：
//   const toolbarRef = useRef<HTMLDivElement>(null);
//   useOutsideTap(toolbarRef, openId === item.id, () => setOpenId(null));
//   <div ref={toolbarRef}>
//     <MoreActionsButton open={openId === item.id} onToggle={() => setOpenId(openId === item.id ? null : item.id)} />
//     <div data-open={openId === item.id}
//          className="opacity-0 pointer-events-none group-hover:opacity-100 group-hover:pointer-events-auto
//                     no-hover:data-[open=true]:opacity-100 no-hover:data-[open=true]:pointer-events-auto">…</div>
//   </div>
// 「⋯」是一般的 <button>，點它不會觸發卡片的「點空白處就把游標放進輸入框」（utils/cardFocus.ts 會略過按鈕）。
import { MoreHorizontal } from 'lucide-react';

interface MoreActionsButtonProps {
  /** 工具列現在是不是打開的 */
  open: boolean;
  /** 點了按鈕：打開或收起 */
  onToggle: () => void;
  /** 額外的 class（例如位置） */
  className?: string;
}

const MoreActionsButton = ({ open, onToggle, className = '' }: MoreActionsButtonProps) => (
  <button
    type="button"
    aria-label="更多操作"
    aria-expanded={open}
    onClick={(e) => {
      // 不讓卡片自己的點擊動作（例如展開、選取）也跟著觸發
      e.stopPropagation();
      onToggle();
    }}
    className={`hidden no-hover:inline-flex items-center justify-center w-9 h-9 shrink-0 rounded-xl transition-colors ${open ? 'bg-sky-100 text-sky-700' : 'text-sky-400 active:bg-sky-50'} ${className}`}
  >
    <MoreHorizontal className="w-5 h-5" />
  </button>
);

export default MoreActionsButton;
