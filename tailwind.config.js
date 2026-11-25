import plugin from 'tailwindcss/plugin';

/** @type {import('tailwindcss').Config} */
export default {
  content: [
    "./index.html",
    "./src/**/*.{js,ts,jsx,tsx}",
  ],
  // 手機觸控的「hover 只在有滑鼠時生效」最後才打開（第 3 階段計畫的 WP10），現在先不開
  // future: { hoverOnlyWhenSupported: true },
  theme: {
    extend: {},
  },
  plugins: [
    // 依「輸入方式」切換樣式（和寬度無關）：
    // can-hover: 有滑鼠（可以停在東西上、指得很準）；no-hover: 其他情況（手機、平板的手指點按）。
    // no-hover 的條件剛好是 can-hover 的相反，兩者一定只有一個成立。
    plugin(({ addVariant }) => {
      addVariant('can-hover', '@media (hover: hover) and (pointer: fine)');
      addVariant('no-hover', '@media not all and (hover: hover) and (pointer: fine)');
    }),
  ],
}
