import { describe, it, expect, vi } from 'vitest';
import {
  buildMessageBoxOptions,
  normalizeDialogMessage,
  confirmResultFromResponse,
  MAX_DIALOG_MESSAGE_LENGTH,
} from '../electron/nativeDialogs.ts';
import { toDialogText, confirmDestructive, createNativeDialogs, installNativeDialogs } from '../src/utils/nativeDialogs.ts';
import type { NativeDialogTarget } from '../src/utils/nativeDialogs.ts';

describe('主程序：組訊息框設定', () => {
  it('alert 只有「確定」', () => {
    expect(buildMessageBoxOptions('alert', '存好了')).toEqual({
      type: 'info',
      title: 'LifeSync',
      message: '存好了',
      buttons: ['確定'],
      defaultId: 0,
      noLink: true,
    });
  });

  it('confirm 有「確定」「取消」，Esc／關閉鈕等於取消', () => {
    expect(buildMessageBoxOptions('confirm', '確定刪除？')).toEqual({
      type: 'question',
      title: 'LifeSync',
      message: '確定刪除？',
      buttons: ['確定', '取消'],
      defaultId: 0,
      cancelId: 1,
      noLink: true,
    });
  });

  it('會改資料的確認（confirmDestructive）：按鈕一樣，但預設按鈕和 Esc 都是「取消」', () => {
    expect(buildMessageBoxOptions('confirmDestructive', '確定要換成雲端的資料？')).toEqual({
      type: 'warning',
      title: 'LifeSync',
      message: '確定要換成雲端的資料？',
      buttons: ['確定', '取消'],
      defaultId: 1,
      cancelId: 1,
      noLink: true,
    });
    // 一般的 confirm 不受影響：預設仍是「確定」
    expect(buildMessageBoxOptions('confirm', 'x')).toMatchObject({ defaultId: 0 });
  });

  it('訊息轉成字串並限制長度', () => {
    expect(normalizeDialogMessage(undefined)).toBe('');
    expect(normalizeDialogMessage(null)).toBe('');
    expect(normalizeDialogMessage(42)).toBe('42');
    const throwing = { toString() { throw new Error('壞掉'); } };
    expect(normalizeDialogMessage(throwing)).toBe('');
    const long = 'a'.repeat(MAX_DIALOG_MESSAGE_LENGTH + 10);
    const result = normalizeDialogMessage(long);
    expect(result).toHaveLength(MAX_DIALOG_MESSAGE_LENGTH + 2);
    expect(result.endsWith('……')).toBe(true);
    expect(normalizeDialogMessage('a'.repeat(MAX_DIALOG_MESSAGE_LENGTH))).toHaveLength(MAX_DIALOG_MESSAGE_LENGTH);
  });

  it('只有按「確定」（0）才算同意', () => {
    expect(confirmResultFromResponse(0)).toBe(true);
    expect(confirmResultFromResponse(1)).toBe(false);
    // @ts-expect-error 故意傳壞資料：沒有按鈕編號
    expect(confirmResultFromResponse(undefined)).toBe(false);
  });
});

describe('畫面端：alert／confirm 的替代品', () => {
  it('參數照瀏覽器規則轉成字串', () => {
    expect(toDialogText()).toBe('');
    expect(toDialogText(undefined)).toBe('');
    expect(toDialogText(null)).toBe('null');
    expect(toDialogText(0)).toBe('0');
    expect(toDialogText({})).toBe('[object Object]');
    expect(toDialogText('嗨')).toBe('嗨');
  });

  it('alert 轉交 alertSync、不回傳值；confirm 回傳布林值', () => {
    const api = { alertSync: vi.fn(() => 'ignored'), confirmSync: vi.fn(() => true) };
    const { alert, confirm } = createNativeDialogs(api);
    expect(alert()).toBeUndefined();
    expect(api.alertSync).toHaveBeenCalledWith('');
    expect(confirm(123)).toBe(true);
    expect(api.confirmSync).toHaveBeenCalledWith('123');
    // @ts-expect-error 故意回傳 undefined：主程序沒有回傳 true 時一律當作「取消」
    api.confirmSync.mockReturnValue(undefined);
    expect(confirm('x')).toBe(false);
  });

  it('有 electronAPI 才換掉，瀏覽器模式維持原本的對話框', () => {
    const originalAlert = () => {};
    const originalConfirm: (message?: unknown) => boolean = () => true;
    const browserWindow = { alert: originalAlert, confirm: originalConfirm };
    expect(installNativeDialogs(browserWindow)).toBe(false);
    expect(browserWindow.alert).toBe(originalAlert);
    expect(browserWindow.confirm).toBe(originalConfirm);

    const oldPreload = { alert: originalAlert, confirm: originalConfirm, electronAPI: { getData() {} } };
    // @ts-expect-error 故意傳舊版的 preload：electronAPI 沒有 alertSync／confirmSync
    expect(installNativeDialogs(oldPreload)).toBe(false);
    expect(oldPreload.confirm).toBe(originalConfirm);

    const electronWindow = {
      alert: originalAlert,
      confirm: originalConfirm,
      electronAPI: { alertSync: vi.fn(), confirmSync: vi.fn(() => false) },
    };
    expect(installNativeDialogs(electronWindow)).toBe(true);
    expect(electronWindow.confirm).not.toBe(originalConfirm);
    expect(electronWindow.confirm('刪除？')).toBe(false);
    expect(electronWindow.electronAPI.confirmSync).toHaveBeenCalledWith('刪除？');
  });

  it('confirmDestructive：電腦版走預設按「取消」的訊息框；一般的 confirm 照舊；沒有裝時（瀏覽器、手機）用一般的 confirm', () => {
    const api = { alertSync: vi.fn(), confirmSync: vi.fn(() => true), confirmDestructiveSync: vi.fn(() => true) };
    const target: NativeDialogTarget = { alert: () => {}, confirm: () => false, electronAPI: api };
    expect(installNativeDialogs(target)).toBe(true);
    expect(confirmDestructive('換成雲端的？', target)).toBe(true);
    expect(api.confirmDestructiveSync).toHaveBeenCalledWith('換成雲端的？');
    expect(api.confirmSync).not.toHaveBeenCalled();
    target.confirm('一般的');
    expect(api.confirmSync).toHaveBeenCalledWith('一般的');
    expect(api.confirmDestructiveSync).toHaveBeenCalledTimes(1);
    // 主程序沒有回 true：當成取消
    api.confirmDestructiveSync.mockReturnValue(undefined as unknown as boolean);
    expect(confirmDestructive('x', target)).toBe(false);

    // 舊的 preload 沒有 confirmDestructiveSync：退回一般的 confirmSync（照樣是主程序的訊息框）
    const oldApi = { alertSync: vi.fn(), confirmSync: vi.fn(() => true) };
    const oldTarget: NativeDialogTarget = { alert: () => {}, confirm: () => false, electronAPI: oldApi };
    installNativeDialogs(oldTarget);
    expect(confirmDestructive('y', oldTarget)).toBe(true);
    expect(oldApi.confirmSync).toHaveBeenCalledWith('y');

    // 瀏覽器模式、手機：沒有 confirmDestructive，用一般的 confirm
    const phoneConfirm = vi.fn(() => true);
    expect(confirmDestructive('z', { confirm: phoneConfirm })).toBe(true);
    expect(phoneConfirm).toHaveBeenCalledWith('z');
    expect(confirmDestructive('z', null)).toBe(false);
  });
});
