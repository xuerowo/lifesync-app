// 外部連結（第 2 階段計畫 D10）：畫面上每個 href="http…" 的連結都要有 target="_blank"。
// 有 target="_blank" 時，手機上會用系統的瀏覽器（Chrome）打開，電腦版交給系統的預設瀏覽器；
// 沒有的話，手機會在 App 自己的畫面裡換成那個網站，回不來。
import fs from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';

const COMPONENTS = path.resolve(__dirname, '../src/components');

const files = fs
  .readdirSync(COMPONENTS, { recursive: true, encoding: 'utf8' })
  .filter((f) => /\.(tsx|jsx)$/.test(f))
  .map((f) => ({ name: f.replace(/\\/g, '/'), source: fs.readFileSync(path.join(COMPONENTS, f), 'utf8') }));

/** 一個 JSX 開始標籤（從「<」到對應的「>」，略過 {…} 和引號裡的「>」，例如 onClick={() => …}） */
function openingTagAt(source: string, start: number): string {
  let depth = 0;
  let quote: string | null = null;
  for (let i = start; i < source.length; i++) {
    const c = source[i];
    if (quote) {
      if (c === quote) quote = null;
    } else if (c === '"' || c === "'" || c === '`') quote = c;
    else if (c === '{') depth++;
    else if (c === '}') depth--;
    else if (c === '>' && depth === 0) return source.slice(start, i + 1);
  }
  return source.slice(start);
}

/** 檔案裡每個 href="http…" 所在的開始標籤 */
function externalLinkTags(source: string): string[] {
  const tags: string[] = [];
  for (const m of source.matchAll(/href=["']https?:/g)) {
    const start = source.lastIndexOf('<', m.index);
    tags.push(openingTagAt(source, start));
  }
  return tags;
}

describe('外部連結都在新的視窗打開（target="_blank"）', () => {
  it('src/components 裡至少有一個外部連結（確認真的有掃到）', () => {
    expect(files.length).toBeGreaterThan(10);
    expect(files.flatMap((f) => externalLinkTags(f.source)).length).toBeGreaterThan(0);
  });

  it.each(files.filter((f) => externalLinkTags(f.source).length > 0).map((f) => [f.name, f.source] as const))('%s', (_name, source) => {
    for (const tag of externalLinkTags(source)) {
      expect(tag).toMatch(/^<a\s/);
      expect(tag, tag).toMatch(/\starget=["']_blank["']/);
    }
  });

  it('找得出沒有 target="_blank" 的連結（檢查方法本身）', () => {
    const bad = '<a href="https://example.com" onClick={() => go(1 > 0)} className="x">x</a>';
    const good = '<a href="https://example.com" onClick={() => go(1 > 0)} target="_blank">x</a>';
    expect(externalLinkTags(bad)[0]).not.toMatch(/\starget=["']_blank["']/);
    expect(externalLinkTags(good)[0]).toMatch(/\starget=["']_blank["']/);
  });
});
