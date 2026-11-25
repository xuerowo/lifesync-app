// 手機的畫面畫到狀態列、手勢列底下（第 2 階段計畫 D9），固定位置（fixed）的東西不受最外層留白影響，要自己讓開：
// - 全螢幕彈窗（fixed inset-0）用 safe-p-*（tailwind.config.js）：背景鋪滿，內容讓開系統列。
//   純裝飾、點不到的圖層（pointer-events-none）不用。
// - 貼著上緣、下緣的提示（fixed 加 top-*／bottom-*）要加上 --app-safe-top／--app-safe-bottom。
// 這裡掃過 src 裡所有字串（className、樣式常數），以後新增的彈窗、提示忘了加會失敗。
import fs from 'fs';
import path from 'path';
import postcss from 'postcss';
import tailwindcss from 'tailwindcss';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import tailwindConfig from '../tailwind.config.js';

const projectRoot = path.resolve(import.meta.dirname, '..');
const srcRoot = path.join(projectRoot, 'src');

const listSources = (dir: string): string[] =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return listSources(full);
    return /\.(ts|tsx)$/.test(entry.name) ? [full] : [];
  });

interface ClassString {
  where: string;
  tokens: string[];
  text: string;
}

/** 檔案裡所有字串字面值（模板字串的 ${…} 當成空白），用 TypeScript 解析，不會被註解或引號騙到 */
function classStrings(file: string): ClassString[] {
  const source = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
  const found: ClassString[] = [];
  const add = (node: ts.Node, text: string) => {
    const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
    found.push({ where: `${path.relative(projectRoot, file)}:${line + 1}`, tokens: text.split(/\s+/).filter(Boolean), text });
  };
  const visit = (node: ts.Node) => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) add(node, node.text);
    else if (ts.isTemplateExpression(node)) add(node, [node.head.text, ...node.templateSpans.map((s) => s.literal.text)].join(' '));
    else if (ts.isJsxText(node)) return;
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

/** 不看 md:、max-md: 這類前綴的基本 class 名稱 */
const base = (token: string) => token.slice(token.lastIndexOf(':') + 1);
const has = (s: ClassString, name: string) => s.tokens.some((t) => base(t) === name);

const all = listSources(srcRoot).flatMap(classStrings);
const fixed = all.filter((s) => has(s, 'fixed'));

describe('全螢幕彈窗讓開手機的系統列', () => {
  it('找得到要檢查的東西（掃描本身沒壞）', () => {
    expect(fixed.filter((s) => has(s, 'inset-0')).length).toBeGreaterThanOrEqual(10);
  });

  it('每個 fixed inset-0 的彈窗都用 safe-p-*（純裝飾、pointer-events-none 的除外）', () => {
    const missing = fixed
      .filter((s) => has(s, 'inset-0') && !has(s, 'pointer-events-none'))
      .filter((s) => !s.tokens.some((t) => base(t).startsWith('safe-p-')))
      .map((s) => `${s.where}: ${s.text.slice(0, 80)}`);
    expect(missing).toEqual([]);
  });

  it('固定在上緣、下緣的提示加上系統列的位置', () => {
    const edge = (side: 'top' | 'bottom') =>
      fixed
        .filter((s) => !has(s, 'inset-0') && s.tokens.some((t) => base(t).startsWith(`${side}-`)))
        .filter((s) => !s.text.includes(`--app-safe-${side}`))
        .map((s) => `${s.where}: ${s.text.slice(0, 80)}`);
    expect(edge('top')).toEqual([]);
    expect(edge('bottom')).toEqual([]);
  });
});

describe('safe-p-* 與 --app-safe-*', () => {
  it('safe-p-* 是 p-* 再加上系統列的位置，前綴（sm:）照樣可用', async () => {
    const result = await postcss([
      tailwindcss({ ...tailwindConfig, content: [{ raw: '<div class="safe-p-4 sm:safe-p-6"></div>' }], corePlugins: { preflight: false } }),
    ]).process('@tailwind utilities;', { from: undefined });
    const css = result.css.replace(/\s+/g, ' ');
    expect(css).toContain('.safe-p-4 { padding-top: calc(1rem + var(--app-safe-top)); padding-right: calc(1rem + var(--app-safe-right)); padding-bottom: calc(1rem + var(--app-safe-bottom)); padding-left: calc(1rem + var(--app-safe-left)) }');
    expect(css).toMatch(/@media \(min-width: 640px\) \{ \.sm\\:safe-p-6 \{ padding-top: calc\(1\.5rem \+ var\(--app-safe-top\)\);/);
  });

  it('--app-safe-* 定義在 :root（掛到 body 底下的彈窗也讀得到），預設是 0', () => {
    const css = fs.readFileSync(path.join(srcRoot, 'index.css'), 'utf8');
    const rootBlock = /(^|\n)\s*:root\s*\{([^}]*)\}/.exec(css)?.[2] ?? '';
    for (const side of ['top', 'right', 'bottom', 'left']) {
      expect(rootBlock).toContain(`--app-safe-${side}: var(--safe-area-inset-${side}, env(safe-area-inset-${side}, 0px));`);
    }
  });
});
