// 手機用的共用樣式不能影響電腦版（第 3 階段計畫第 3 節）：
// - src/styles/phone.css 的字級下限只能在「不到 768px」裡面
// - 「沒有滑鼠」的規則只能在 no-hover 的條件裡面
// - src/index.css 的捲軸樣式只給有滑鼠的電腦
// - main.tsx 先載入 index.css 再載入 phone.css
import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';
import postcss from 'postcss';
import type { AtRule, Declaration, Rule } from 'postcss';

const ROOT = path.resolve(__dirname, '..');
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf-8');

const PHONE_WIDTH = 'not all and (min-width: 768px)';
const NO_HOVER = 'not all and (hover: hover) and (pointer: fine)';
const CAN_HOVER = '(hover: hover) and (pointer: fine)';

/** 規則外面包的所有 media query（由內往外） */
function mediaChain(node: postcss.Node): string[] {
  const chain: string[] = [];
  for (let p = node.parent; p; p = p.parent) {
    if (p.type === 'atrule' && (p as AtRule).name === 'media') chain.push((p as AtRule).params);
  }
  return chain;
}

describe('src/styles/phone.css', () => {
  const root = postcss.parse(read('src/styles/phone.css'));

  it('字級下限只在手機寬度生效，而且 keep-size 可以排除', () => {
    const floorRules: Rule[] = [];
    root.walkRules((rule) => {
      if (rule.selector.includes('.text-\\[')) floorRules.push(rule);
    });
    expect(floorRules.length).toBeGreaterThan(0);
    for (const rule of floorRules) {
      expect(mediaChain(rule)).toEqual([PHONE_WIDTH]);
      for (const sel of rule.selectors) expect(sel).toMatch(/:not\(\.keep-size\)$/);
    }
  });

  it('6～9px 放大到 11px、10px 放大到 12px', () => {
    const sizes = new Map<string, string>();
    root.walkRules((rule) => {
      if (!rule.selector.includes('.text-\\[')) return;
      rule.walkDecls('font-size', (d: Declaration) => {
        for (const sel of rule.selectors) sizes.set(sel.match(/text-\\\[(\d+)px\\\]/)![1], d.value);
      });
    });
    expect(Object.fromEntries(sizes)).toEqual({ '6': '11px', '7': '11px', '8': '11px', '9': '11px', '10': '12px' });
  });

  it('其他規則不是只在手機寬度，就是只在沒有滑鼠時；例外只有 safe-pt／safe-pb（電腦版是 0）', () => {
    root.walkRules((rule) => {
      const chain = mediaChain(rule);
      if (chain.length === 0) {
        expect(['.safe-pt', '.safe-pb']).toContain(rule.selector);
        rule.walkDecls((d: Declaration) => expect(d.value).toMatch(/env\(safe-area-inset-(top|bottom), 0px\)/));
      } else {
        expect([PHONE_WIDTH, NO_HOVER]).toContain(chain[0]);
      }
    });
  });
});

describe('src/index.css 的捲軸樣式', () => {
  const root = postcss.parse(read('src/index.css'));

  it('捲軸相關的規則都只給有滑鼠的電腦', () => {
    let checked = 0;
    root.walkDecls((d: Declaration) => {
      if (!/^scrollbar-/.test(d.prop)) return;
      expect(mediaChain(d)).toEqual([CAN_HOVER]);
      checked++;
    });
    root.walkRules((rule) => {
      if (!rule.selector.includes('::-webkit-scrollbar')) return;
      expect(mediaChain(rule)).toEqual([CAN_HOVER]);
      checked++;
    });
    expect(checked).toBeGreaterThanOrEqual(7);
  });

  it('主畫面的 overflow-y: auto 不受滑鼠條件影響（手機也要能捲動）', () => {
    const decls: Declaration[] = [];
    root.walkRules((rule) => {
      if (rule.selector === '.app-scroll') rule.walkDecls('overflow-y', (d) => { decls.push(d); });
    });
    expect(decls).toHaveLength(1);
    expect(decls[0].value).toBe('auto');
    expect(mediaChain(decls[0])).toEqual([]);
  });
});

describe('src/main.tsx', () => {
  it('phone.css 排在 index.css 後面載入', () => {
    const src = read('src/main.tsx');
    const indexAt = src.indexOf("import './index.css'");
    const phoneAt = src.indexOf("import './styles/phone.css'");
    expect(indexAt).toBeGreaterThanOrEqual(0);
    expect(phoneAt).toBeGreaterThan(indexAt);
  });
});
