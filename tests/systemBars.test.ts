// 系統列圖示顏色的登記（src/platform/systemBars.ts）
import { describe, expect, it, vi } from 'vitest';
import { createSystemBarStyleStack } from '../src/platform/systemBars.ts';

describe('createSystemBarStyleStack', () => {
  it('沒有登記時是淺色；打開深色畫面換深色、關掉換回來', () => {
    const apply = vi.fn();
    const stack = createSystemBarStyleStack(apply);
    expect(stack.current()).toBe('light');
    const token = stack.push('dark');
    expect(apply).toHaveBeenLastCalledWith('dark');
    stack.remove(token);
    expect(apply).toHaveBeenLastCalledWith('light');
    expect(apply).toHaveBeenCalledTimes(2);
  });

  it('疊在一起時以最後打開、還開著的為準，樣式沒變就不重複呼叫', () => {
    const apply = vi.fn();
    const stack = createSystemBarStyleStack(apply);
    const draw = stack.push('dark');
    const lightbox = stack.push('dark');
    expect(apply).toHaveBeenCalledTimes(1);
    // 先關下面那個（抽卡），上面的大圖還開著：仍是深色
    stack.remove(draw);
    expect(stack.current()).toBe('dark');
    expect(apply).toHaveBeenCalledTimes(1);
    const light = stack.push('light');
    expect(apply).toHaveBeenLastCalledWith('light');
    stack.remove(light);
    expect(apply).toHaveBeenLastCalledWith('dark');
    stack.remove(lightbox);
    expect(apply).toHaveBeenLastCalledWith('light');
    expect(apply).toHaveBeenCalledTimes(4);
  });

  it('重複取消同一個代號不會出錯', () => {
    const apply = vi.fn();
    const stack = createSystemBarStyleStack(apply);
    const token = stack.push('dark');
    stack.remove(token);
    stack.remove(token);
    expect(apply).toHaveBeenCalledTimes(2);
    expect(stack.current()).toBe('light');
  });
});
