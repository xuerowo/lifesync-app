// 手機版底部分頁列（src/components/Shared/BottomTabBar.tsx，第 3 階段計畫 D2、WP7）：
// - 四個分頁都有圖示和文字，目前這一頁標 aria-current="page"，點下去回報分頁代號（App.tsx 拿去設同一個 activeTab，返回鍵照樣認得）
// - 紅色數字超過 99 顯示「99+」，0 不顯示
// - 只在手機寬度出現（md:hidden），電腦版完全看不到
// - App.tsx 手機用的特殊 class 真的產生得出 CSS（Tailwind 對寫錯的 class 不會報錯，只會什麼都不產生）
import fs from 'fs';
import path from 'path';
import postcss from 'postcss';
import tailwindcss from 'tailwindcss';
import { Layers, Settings2, Trophy } from 'lucide-react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import BottomTabBar from '../src/components/Shared/BottomTabBar.tsx';
import tailwindConfig from '../tailwind.config.js';

const tabs = [
  { id: 'indicators', name: '維度', Icon: Layers },
  { id: 'rewards', name: '獎勵庫', Icon: Trophy, badge: 3 },
  { id: 'settings', name: '設定', Icon: Settings2, badge: 0 },
];

describe('BottomTabBar', () => {
  it('每個分頁一個按鈕，目前這一頁標 aria-current', () => {
    const html = renderToStaticMarkup(<BottomTabBar tabs={tabs} activeTab="rewards" onSelect={() => {}} />);
    expect(html.match(/<button/g)).toHaveLength(3);
    expect(html.match(/aria-current="page"/g)).toHaveLength(1);
    expect(html).toMatch(/aria-current="page"[^>]*>.*?獎勵庫/);
    for (const t of tabs) expect(html).toContain(t.name);
  });

  it('只在手機寬度出現，固定在最下面並讓開手勢列', () => {
    const html = renderToStaticMarkup(<BottomTabBar tabs={tabs} activeTab="indicators" onSelect={() => {}} />);
    const cls = html.match(/<nav[^>]*class="([^"]*)"/)?.[1] ?? '';
    expect(cls.split(/\s+/)).toEqual(expect.arrayContaining(['md:hidden', 'fixed', 'bottom-0', 'inset-x-0', 'pb-[var(--app-safe-bottom)]']));
    expect(cls).not.toContain('backdrop-blur');
  });

  it('紅色數字：0 不顯示、超過 99 顯示 99+', () => {
    const html = renderToStaticMarkup(<BottomTabBar tabs={tabs} activeTab="indicators" onSelect={() => {}} />);
    expect(html.match(/bg-rose-500/g)).toHaveLength(1);
    expect(html).toContain('>3<');
    const many = renderToStaticMarkup(<BottomTabBar tabs={[{ ...tabs[1], badge: 120 }]} activeTab="x" onSelect={() => {}} />);
    expect(many).toContain('99+');
  });
});

describe('App.tsx 手機版的 class 產生得出 CSS', () => {
  it('卡包在矮螢幕縮小、計時膠囊在分頁列上方、規劃小分頁四欄一排', async () => {
    const root = path.resolve(import.meta.dirname, '..');
    const app = fs.readFileSync(path.join(root, 'src/App.tsx'), 'utf8');
    const wanted = [
      'max-md:[@media(min-height:580px)_and_(max-height:719px)]:[scale:0.85]',
      'max-md:[@media(max-height:579px)]:[scale:0.72]',
      'bottom-[calc(60px+0.75rem+var(--app-safe-bottom))]',
      'max-md:grid-cols-4',
      'max-md:contents',
      'max-md:to-sky-50',
    ];
    for (const c of wanted) expect(app).toContain(c);
    const { css } = await postcss([tailwindcss({ ...tailwindConfig, content: [{ raw: wanted.join(' '), extension: 'html' }] })]).process(
      '@tailwind utilities;',
      { from: undefined },
    );
    const flat = css.replace(/\s+/g, ' ');
    // 兩個「螢幕矮」的條件都包在「不到 768px」裡面，電腦版不受影響
    const phoneBlock = flat.slice(flat.indexOf('@media not all and (min-width: 768px)'));
    expect(phoneBlock).toMatch(/@media\s*\(min-height:580px\) and \(max-height:719px\) \{ [^}]*\{ scale: 0\.85/);
    expect(phoneBlock).toMatch(/@media\s*\(max-height:579px\) \{ [^}]*\{ scale: 0\.72/);
    expect(flat).toContain('bottom: calc(60px + 0.75rem + var(--app-safe-bottom))');
    expect(flat).toMatch(/grid-template-columns: repeat\(4, minmax\(0, 1fr\)\)/);
    expect(flat).toContain('display: contents');
  });
});
