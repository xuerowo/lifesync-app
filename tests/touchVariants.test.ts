// tailwind.config.js 的 can-hover:、no-hover: 和內建的 max-md: 產生的 media query 要剛好是設計的那樣
// （第 3 階段計畫 D1）：用真的設定跑一次 Tailwind，看產生出來的 CSS。
import { describe, it, expect } from 'vitest';
import postcss from 'postcss';
import type { AtRule, Rule } from 'postcss';
import tailwindcss from 'tailwindcss';
import config from '../tailwind.config.js';

/** 用專案的設定、只掃描這段 HTML，產生 utilities */
async function generate(html: string) {
  const result = await postcss([tailwindcss({ ...config, content: [{ raw: html, extension: 'html' }] })]).process('@tailwind utilities;', { from: undefined });
  return postcss.parse(result.css);
}

/** 找某個 class 的規則，回傳它外面包的 media query（沒有包就是 null） */
function mediaOf(root: postcss.Root, className: string): string | null | undefined {
  const selector = '.' + className.replace(/([:[\]/=.])/g, '\\$1');
  let found: string | null | undefined;
  root.walkRules((rule: Rule) => {
    // group-hover: 這類的選擇器是「.group:hover .group-hover\:x」，class 在最後面
    if (!rule.selectors.some((s) => s === selector || s.startsWith(selector + ':') || s.startsWith(selector + '[') || s.endsWith(' ' + selector))) return;
    const parent = rule.parent;
    found = parent && parent.type === 'atrule' && (parent as AtRule).name === 'media' ? (parent as AtRule).params : null;
  });
  return found;
}

describe('觸控與寬度的 Tailwind 變體', () => {
  it('can-hover: 只在有滑鼠時生效', async () => {
    const root = await generate('<div class="can-hover:opacity-0"></div>');
    expect(mediaOf(root, 'can-hover:opacity-0')).toBe('(hover: hover) and (pointer: fine)');
  });

  it('no-hover: 剛好是 can-hover: 的相反', async () => {
    const root = await generate('<div class="no-hover:opacity-100"></div>');
    expect(mediaOf(root, 'no-hover:opacity-100')).toBe('not all and (hover: hover) and (pointer: fine)');
  });

  it('max-md: 是「不到 768px」，768px 以上一定不生效', async () => {
    const root = await generate('<div class="max-md:p-0"></div>');
    expect(mediaOf(root, 'max-md:p-0')).toBe('not all and (min-width: 768px)');
  });

  it('no-hover:inline-flex 排在 hidden 後面，手機上蓋得過 hidden', async () => {
    const root = await generate('<button class="hidden no-hover:inline-flex"></button>');
    const order: string[] = [];
    root.walkRules((rule: Rule) => {
      if (rule.selector === '.hidden') order.push('hidden');
      if (rule.selector.includes('no-hover')) order.push('no-hover');
    });
    expect(order).toEqual(['hidden', 'no-hover']);
  });

  it('hoverOnlyWhenSupported 已打開：hover:、group-hover: 只在有滑鼠時生效（和 can-hover: 同一個條件）', async () => {
    const root = await generate('<div class="hover:bg-sky-50 group-hover:opacity-100 group-hover/row:opacity-100"></div>');
    expect(mediaOf(root, 'hover:bg-sky-50')).toBe('(hover: hover) and (pointer: fine)');
    expect(mediaOf(root, 'group-hover:opacity-100')).toBe('(hover: hover) and (pointer: fine)');
    expect(mediaOf(root, 'group-hover/row:opacity-100')).toBe('(hover: hover) and (pointer: fine)');
  });

  it('變體可以和 data-[open=true]: 疊在一起用（「⋯」打開的工具列）', async () => {
    const root = await generate('<div class="no-hover:data-[open=true]:opacity-100"></div>');
    let media: string | null = null;
    let selector = '';
    root.walkRules((rule: Rule) => {
      if (!rule.selector.includes('data-')) return;
      selector = rule.selector;
      media = rule.parent?.type === 'atrule' ? (rule.parent as AtRule).params : null;
    });
    expect(selector).toContain('[data-open="true"]');
    expect(media).toBe('not all and (hover: hover) and (pointer: fine)');
  });
});
