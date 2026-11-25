// 手機版（寬度小於 768px）的底部分頁列（第 3 階段計畫 D2、WP7）。
// 電腦版用上方標題區的分頁列，這裡 md:hidden，畫面完全不變。
// - 固定在畫面最下面：60px 高的按鈕列，再往下讓開手勢列（--app-safe-bottom）
// - 螢幕鍵盤開著時整個藏起來，不會浮在鍵盤上面擋住輸入框
// - 不用 backdrop-blur（手機上很耗效能），改用不透明的白底（半透明時後面的字會透出來，和分頁名稱疊在一起）
// 換分頁用的是 App.tsx 同一個 activeTab，所以返回鍵（src/platform/backStack.ts）照樣知道目前在哪一頁。
import type { LucideIcon } from 'lucide-react';
import { useSoftKeyboardOpen } from '../../utils/softKeyboard.ts';

export interface BottomTab {
  id: string;
  name: string;
  Icon: LucideIcon;
  /** 紅色小圓圈裡的數字（例如待領取的獎勵）；0 或沒有就不顯示 */
  badge?: number;
}

interface BottomTabBarProps {
  tabs: BottomTab[];
  activeTab: string;
  onSelect: (id: string) => void;
}

const BottomTabBar = ({ tabs, activeTab, onSelect }: BottomTabBarProps) => {
  const keyboardOpen = useSoftKeyboardOpen();
  return (
    <nav
      aria-label="分頁"
      className={`md:hidden fixed bottom-0 inset-x-0 z-[150] bg-white border-t border-sky-100 shadow-[0_-6px_24px_rgba(14,165,233,0.08)] pb-[var(--app-safe-bottom)] pl-[var(--app-safe-left)] pr-[var(--app-safe-right)] ${keyboardOpen ? 'hidden' : ''}`}
    >
      <div className="flex h-[60px]">
        {tabs.map(({ id, name, Icon, badge = 0 }) => {
          const active = id === activeTab;
          return (
            <button
              key={id}
              type="button"
              onClick={() => onSelect(id)}
              aria-current={active ? 'page' : undefined}
              className={`flex-1 min-w-0 flex flex-col items-center justify-center gap-1 transition-colors ${active ? 'text-sky-600' : 'text-slate-500'}`}
            >
              <span className={`relative flex items-center justify-center w-14 h-8 rounded-full transition-colors ${active ? 'bg-sky-100' : ''}`}>
                <Icon className="w-[22px] h-[22px]" strokeWidth={active ? 2.4 : 2} />
                {badge > 0 && (
                  <span className="absolute top-0 left-[calc(50%+6px)] flex items-center justify-center min-w-[18px] h-[18px] px-1 bg-rose-500 text-white text-[11px] leading-none font-black rounded-full border-2 border-white">
                    {badge > 99 ? '99+' : badge}
                  </span>
                )}
              </span>
              <span className="text-[11px] leading-none font-black whitespace-nowrap">{name}</span>
            </button>
          );
        })}
      </div>
    </nav>
  );
};

export default BottomTabBar;
