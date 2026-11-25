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

/** @type {import('tailwindcss').Config} */
export default {
  content: [
    "./index.html",
    "./src/**/*.{js,ts,jsx,tsx}",
  ],
  theme: {
    extend: {},
  },
  plugins: [safeOverlayPadding],
}
