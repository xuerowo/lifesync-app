// 用詞規範（docs/wording.md）裡能用程式擋的規則：src/ 的程式碼（不含註解）不能有單個「…」，刪節號要用「……」。
import fs from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';

/** 刻意用單個「…」的地方：檔案 → 那一行要包含的文字 */
const ALLOWED: Record<string, string[]> = {
  // 按了會打開視窗的按鈕（用詞規範的例外）
  'src/domain/unusedImagesText.ts': ["UNUSED_OPEN_BUTTON = '清掉沒用到的圖片…'"],
  // 焦點診斷紀錄裡截斷太長的文字（不是畫面上的句子）
  'src/utils/focusDiagnostics.ts': ['text.slice(0, max)}…'],
};

const sourceFiles = (dir: string): string[] =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return sourceFiles(p);
    return /\.tsx?$/.test(e.name) ? [p] : [];
  });

describe('用詞規範：刪節號', () => {
  it('src/ 沒有單個「…」（註解除外）', () => {
    const found: string[] = [];
    for (const file of sourceFiles('src')) {
      const rel = file.split(path.sep).join('/');
      fs.readFileSync(file, 'utf8').split(/\r?\n/).forEach((line, i) => {
        const t = line.trim();
        if (t.startsWith('//') || t.startsWith('*') || t.startsWith('/*')) return;
        if (!/(^|[^…])…([^…]|$)/.test(line)) return;
        if ((ALLOWED[rel] ?? []).some((ok) => line.includes(ok))) return;
        found.push(`${rel}:${i + 1}: ${t}`);
      });
    }
    expect(found).toEqual([]);
  });
});
