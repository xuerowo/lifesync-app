// 記住的分頁（src/utils/savedTabs.ts 的 readSavedTab）：不認得的值一律從第一個開始
import { describe, expect, it } from 'vitest';
import { HALL_VIEWS, PLAN_VIEWS, REWARD_SUB_TABS, TASK_SUB_TABS } from '../src/platform/backStack.ts';
import { readSavedTab } from '../src/utils/savedTabs.ts';

const storageWith = (values: Record<string, string>) => ({ getItem: (key: string) => values[key] ?? null });

describe('readSavedTab', () => {
  it('記的是現在有的分頁就照用', () => {
    expect(readSavedTab('taskSubTab', TASK_SUB_TABS, storageWith({ taskSubTab: 'note' }))).toBe('note');
    expect(readSavedTab('planView', PLAN_VIEWS, storageWith({ planView: 'calendar' }))).toBe('calendar');
    expect(readSavedTab('hallView', HALL_VIEWS, storageWith({ hallView: 'history' }))).toBe('history');
  });

  it('改版前的小分頁（任務歷史、週曆、卡池設定、抽卡紀錄）已經不是小分頁 → 從第一個開始', () => {
    expect(readSavedTab('taskSubTab', TASK_SUB_TABS, storageWith({ taskSubTab: 'history' }))).toBe('list');
    expect(readSavedTab('taskSubTab', TASK_SUB_TABS, storageWith({ taskSubTab: 'calendar' }))).toBe('list');
    expect(readSavedTab('rewardSubTab', REWARD_SUB_TABS, storageWith({ rewardSubTab: 'config' }))).toBe('lottery');
    expect(readSavedTab('rewardSubTab', REWARD_SUB_TABS, storageWith({ rewardSubTab: 'history' }))).toBe('lottery');
  });

  it('沒有記錄、亂七八糟的值、localStorage 不能用 → 第一個', () => {
    expect(readSavedTab('planView', PLAN_VIEWS, storageWith({}))).toBe('list');
    expect(readSavedTab('hallView', HALL_VIEWS, storageWith({ hallView: 'toString' }))).toBe('draw');
    expect(readSavedTab('hallView', HALL_VIEWS, { getItem: () => { throw new Error('denied'); } })).toBe('draw');
    expect(readSavedTab('hallView', HALL_VIEWS, null)).toBe('draw');
  });
});
