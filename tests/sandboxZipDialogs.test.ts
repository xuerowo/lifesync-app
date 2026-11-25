// electron/sandboxZipDialogs.ts：沙盒自動測試才換掉 zip 的對話框，而且只在沙盒裡的指定資料夾讀寫
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { SANDBOX_ZIP_DIALOG_ENV, ZIP_DIALOG_ANSWER_FILE, sandboxZipDialogDir, sandboxZipDialogs } from '../electron/sandboxZipDialogs.ts';

let sandbox: string;
let dir: string;
beforeEach(() => {
  sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'lifesync-sandbox-zipdialog-'));
  dir = path.join(sandbox, 'zip-dialog');
  fs.mkdirSync(dir);
});
afterEach(() => {
  fs.rmSync(sandbox, { recursive: true, force: true });
});

const answer = (value: unknown) => fs.writeFileSync(path.join(dir, ZIP_DIALOG_ANSWER_FILE), typeof value === 'string' ? value : JSON.stringify(value));

describe('sandboxZipDialogDir：什麼時候換掉對話框', () => {
  it('沙盒、測試設定、資料夾在沙盒裡而且存在：換', () => {
    expect(sandboxZipDialogDir({ [SANDBOX_ZIP_DIALOG_ENV]: dir }, sandbox, true)).toBe(path.resolve(dir));
  });

  it('不是沙盒、不是測試設定（用戶自己打開的新同步）、沒設、相對路徑、在沙盒外、不存在、就是沙盒本身：一律不換', () => {
    const env = { [SANDBOX_ZIP_DIALOG_ENV]: dir };
    expect(sandboxZipDialogDir(env, null, true)).toBeNull();
    expect(sandboxZipDialogDir(env, sandbox, false)).toBeNull();
    expect(sandboxZipDialogDir({}, sandbox, true)).toBeNull();
    expect(sandboxZipDialogDir({ [SANDBOX_ZIP_DIALOG_ENV]: 'zip-dialog' }, sandbox, true)).toBeNull();
    expect(sandboxZipDialogDir({ [SANDBOX_ZIP_DIALOG_ENV]: os.tmpdir() }, sandbox, true)).toBeNull();
    expect(sandboxZipDialogDir({ [SANDBOX_ZIP_DIALOG_ENV]: path.join(sandbox, 'nope') }, sandbox, true)).toBeNull();
    expect(sandboxZipDialogDir({ [SANDBOX_ZIP_DIALOG_ENV]: sandbox }, sandbox, true)).toBeNull();
    expect(sandboxZipDialogDir({ [SANDBOX_ZIP_DIALOG_ENV]: path.join(sandbox, '..', 'x') }, sandbox, true)).toBeNull();
  });
});

describe('sandboxZipDialogs：照答案檔回答，一個答案只用一次', () => {
  it('存檔：save true 用建議的檔名、save 給檔名就用它；用完答案檔就不見', async () => {
    const d = sandboxZipDialogs(dir);
    answer({ save: true });
    expect(await d.chooseSavePath('LifeSync_Backup_20261125_093000.zip')).toBe(path.join(dir, 'LifeSync_Backup_20261125_093000.zip'));
    expect(fs.existsSync(path.join(dir, ZIP_DIALOG_ANSWER_FILE))).toBe(false);
    // 沒有答案 = 取消
    expect(await d.chooseSavePath('a.zip')).toBeNull();
    answer({ save: '別的名字.zip' });
    expect(await d.chooseSavePath('a.zip')).toBe(path.join(dir, '別的名字.zip'));
  });

  it('開檔：open 給檔名', async () => {
    const d = sandboxZipDialogs(dir);
    answer({ open: 'phone.zip' });
    expect(await d.chooseOpenPath()).toBe(path.join(dir, 'phone.zip'));
    expect(await d.chooseOpenPath()).toBeNull();
  });

  it('取消、看不懂、給錯種類、給路徑或怪檔名：一律當成取消', async () => {
    const d = sandboxZipDialogs(dir);
    for (const bad of [{ cancel: true }, 'not json', '[1]', { open: 'a.zip' }, { save: '../a.zip' }, { save: 'C:\\x\\a.zip' }, { save: 'a:b.zip' }, { save: '..' }, { save: 42 }]) {
      answer(bad);
      expect(await d.chooseSavePath('a.zip'), JSON.stringify(bad)).toBeNull();
    }
    for (const bad of [{ cancel: true }, { save: true }, { open: '../x.zip' }, { open: 'sub/x.zip' }, { open: '' }]) {
      answer(bad);
      expect(await d.chooseOpenPath(), JSON.stringify(bad)).toBeNull();
    }
    // 建議的檔名不合格時（照理主程序已經擋過）也取消
    answer({ save: true });
    expect(await d.chooseSavePath('..\\evil.zip')).toBeNull();
  });
});
