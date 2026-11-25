import plugin from 'tailwindcss/plugin';

/**
 * 全螢幕彈窗（fixed inset-0）的留白：safe-p-4 ＝ 四邊各 1rem，再加上手機系統列佔掉的位置
 * （src/index.css 的 --app-safe-*；電腦版都是 0，和 p-4 完全一樣）。
 * 彈窗的背景照樣鋪滿整個螢幕（連系統列底下），裡面的內容不會被狀態列、手勢列擋住。
 * 數值和 p-* 相同（safe-p-6、sm:safe-p-6…），tests/overlaySafeArea.test.ts 檢查每個全螢幕彈窗都有用。
 */
const safeOverlayPadding = plugin(({ matchUtilities, theme }) => {
  matchUtilities(
    {
      'safe-p': (value) => ({
        paddingTop: `calc(${value} + var(--app-safe-top))`,
        paddingRight: `calc(${value} + var(--app-safe-right))`,
        paddingBottom: `calc(${value} + var(--app-safe-bottom))`,
        paddingLeft: `calc(${value} + var(--app-safe-left))`,
      }),
    },
    { values: theme('padding') },
  );
});

// 依「輸入方式」切換樣式（和寬度無關）：
// can-hover: 有滑鼠（可以停在東西上、指得很準）；no-hover: 其他情況（手機、平板的手指點按）。
// no-hover 的條件剛好是 can-hover 的相反，兩者一定只有一個成立。
const inputModeVariants = plugin(({ addVariant }) => {
  addVariant('can-hover', '@media (hover: hover) and (pointer: fine)');
  addVariant('no-hover', '@media not all and (hover: hover) and (pointer: fine)');
});

/** @type {import('tailwindcss').Config} */
export default {
  content: [
    "./index.html",
    "./src/**/*.{js,ts,jsx,tsx}",
  ],
  // hover:、group-hover: 只在有滑鼠時生效（包進 can-hover 同一個 media query，第 3 階段計畫 D1、WP10）。
  // 手指點過的按鈕不會一直留著「滑鼠移上去」的樣子；靠滑鼠移上去才出現的按鈕，觸控時一律另外用 no-hover: 顯示。
  future: { hoverOnlyWhenSupported: true },
  theme: {
    extend: {},
  },
  plugins: [safeOverlayPadding, inputModeVariants],
}
