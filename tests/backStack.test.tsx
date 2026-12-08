// Android 返回鍵登記表（src/platform/backStack.ts）與 useBackHandler（src/hooks/useBackHandler.ts）。
// 規則：先關最上面的視窗（最後打開的先關）→ 規劃／獎勵庫的小分頁回第一個 → 大分頁回「維度」→ 離開。
//
// 測試環境沒有瀏覽器的 DOM（vitest 用 node），hook 的部分用一個假的容器交給 react-dom 真的掛上、拿掉，
// 元件本身不畫任何東西（回傳 null），所以不需要真的 DOM 元素；StrictMode 的「先跑、先清、再跑」也是真的跑。
import { StrictMode, act, useEffect, useState } from 'react';
import type { Dispatch, ReactNode, SetStateAction } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { backNavStep, backStack, createBackStack } from '../src/platform/backStack.ts';
import type { BackNavState } from '../src/platform/backStack.ts';
import { useBackHandler, useBackNavigation } from '../src/hooks/useBackHandler.ts';

describe('createBackStack', () => {
  it('最後登記的先處理（LIFO），處理完不會自己拿掉（要等視窗真的關了才取消登記）', () => {
    const stack = createBackStack();
    const calls: string[] = [];
    stack.push(() => calls.push('a'));
    const b = stack.push(() => calls.push('b'));
    expect(stack.handleBack()).toBe(true);
    expect(stack.handleBack()).toBe(true);
    expect(calls).toEqual(['b', 'b']);
    stack.remove(b);
    expect(stack.handleBack()).toBe(true);
    expect(calls).toEqual(['b', 'b', 'a']);
  });

  it('用號碼取消：只拿掉自己那一筆，不管在不在最上面；同一個號碼拿兩次無害', () => {
    const stack = createBackStack();
    const calls: string[] = [];
    const a = stack.push(() => calls.push('a'));
    stack.push(() => calls.push('b'));
    expect(stack.remove(a)).toBe(true);
    expect(stack.remove(a)).toBe(false);
    expect(stack.size()).toBe(1);
    stack.handleBack();
    expect(calls).toEqual(['b']);
  });

  it('同一個函式登記兩次也是兩筆，各自取消', () => {
    const stack = createBackStack();
    const fn = vi.fn();
    const t1 = stack.push(fn);
    const t2 = stack.push(fn);
    expect(t1).not.toBe(t2);
    stack.remove(t2);
    expect(stack.size()).toBe(1);
    stack.remove(t1);
    expect(stack.size()).toBe(0);
  });

  it('沒有視窗時交給分頁導覽；導覽說沒得退（false）或沒有導覽時回傳 false（該離開）', () => {
    const stack = createBackStack();
    expect(stack.handleBack()).toBe(false);
    let canGoBack = true;
    stack.setNavigation(() => canGoBack);
    expect(stack.handleBack()).toBe(true);
    canGoBack = false;
    expect(stack.handleBack()).toBe(false);
  });

  it('有視窗時不碰分頁導覽', () => {
    const stack = createBackStack();
    const nav = vi.fn(() => true);
    stack.setNavigation(nav);
    stack.push(() => {});
    stack.handleBack();
    expect(nav).not.toHaveBeenCalled();
  });

  it('分頁導覽的取消只取消自己設的那一次（StrictMode 先清再設時，舊的取消不會清掉新的）', () => {
    const stack = createBackStack();
    const nav = () => true;
    const clearFirst = stack.setNavigation(nav);
    stack.setNavigation(nav);
    clearFirst();
    expect(stack.handleBack()).toBe(true);
  });
});

describe('backNavStep', () => {
  /** 各層都在第一個；每個測試只改要測的那幾層 */
  const at = (s: Partial<BackNavState>): BackNavState => ({
    activeTab: 'indicators', taskSubTab: 'list', planView: 'list', rewardSubTab: 'lottery', hallView: 'draw', ...s,
  });

  it('計畫清單的檢視不是「清單」→ 回清單', () => {
    expect(backNavStep(at({ activeTab: 'tasks', planView: 'calendar' }))).toEqual({ kind: 'planView', to: 'list' });
    expect(backNavStep(at({ activeTab: 'tasks', planView: 'history' }))).toEqual({ kind: 'planView', to: 'list' });
  });

  it('抽卡大廳的檢視不是「抽卡」→ 回抽卡', () => {
    expect(backNavStep(at({ activeTab: 'rewards', hallView: 'config' }))).toEqual({ kind: 'hallView', to: 'draw' });
  });

  it('規劃的小分頁不是計畫清單 → 回計畫清單（記著的檢視不管）', () => {
    expect(backNavStep(at({ activeTab: 'tasks', taskSubTab: 'pomodoro', planView: 'calendar', hallView: 'history' }))).toEqual({ kind: 'taskSubTab', to: 'list' });
  });

  it('獎勵庫的小分頁不是抽卡大廳 → 回抽卡大廳（記著的檢視不管）', () => {
    expect(backNavStep(at({ activeTab: 'rewards', rewardSubTab: 'pending', hallView: 'config', planView: 'history' }))).toEqual({ kind: 'rewardSubTab', to: 'lottery' });
  });

  it('小分頁和檢視已經是第一個 → 回「維度」', () => {
    expect(backNavStep(at({ activeTab: 'tasks', rewardSubTab: 'pending', hallView: 'config' }))).toEqual({ kind: 'tab', to: 'indicators' });
    expect(backNavStep(at({ activeTab: 'rewards', taskSubTab: 'note', planView: 'history' }))).toEqual({ kind: 'tab', to: 'indicators' });
    expect(backNavStep(at({ activeTab: 'settings', taskSubTab: 'note', rewardSubTab: 'pending' }))).toEqual({ kind: 'tab', to: 'indicators' });
  });

  it('在「維度」→ 離開；別的大分頁記著的小分頁、檢視不管', () => {
    expect(backNavStep(at({ taskSubTab: 'pomodoro', planView: 'calendar', rewardSubTab: 'pending', hallView: 'config' }))).toEqual({ kind: 'leave' });
  });
});

// ---- hook：真的用 react-dom 掛上、拿掉 ----

/** react-dom 掛載需要的最少東西：元件都回傳 null，不會建立任何元素 */
const fakeContainer = () => {
  const listeners = { addEventListener() {}, removeEventListener() {} };
  return { nodeType: 1, nodeName: 'DIV', tagName: 'DIV', textContent: '', ownerDocument: listeners, ...listeners } as unknown as Element;
};

let roots: Root[] = [];

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  // react-dom 排更新的先後時會看 window.event；給一個空的 window 就好（模組載入時已判斷過沒有 DOM）
  vi.stubGlobal('window', { HTMLIFrameElement: class {} });
});

afterAll(() => {
  vi.unstubAllGlobals();
});

afterEach(() => {
  act(() => roots.forEach((r) => r.unmount()));
  roots = [];
  expect(backStack.size()).toBe(0);
});

const mount = (element: ReactNode, strict = true) => {
  const root = createRoot(fakeContainer());
  roots.push(root);
  act(() => root.render(strict ? <StrictMode>{element}</StrictMode> : element));
  return root;
};

const press = () => {
  let handled = false;
  act(() => {
    handled = backStack.handleBack();
  });
  return handled;
};

/** 一個「視窗」：open 為 true 時登記，返回時記一筆並關掉（closable 為 false 時吃掉返回） */
const Overlay = ({ name, log, open = true, closable = true, onClosed }: {
  name: string; log: string[]; open?: boolean; closable?: boolean; onClosed?: () => void;
}) => {
  useBackHandler(open, closable ? () => { log.push(name); onClosed?.(); } : null);
  return null;
};

describe('useBackHandler', () => {
  it('StrictMode 掛上時 effect 跑兩次，登記表裡仍只有一筆', () => {
    const log: string[] = [];
    mount(<Overlay name="a" log={log} />);
    expect(backStack.size()).toBe(1);
  });

  it('元件拿掉時自動取消登記', () => {
    const log: string[] = [];
    const root = mount(<Overlay name="a" log={log} />);
    act(() => root.render(<StrictMode>{null}</StrictMode>));
    expect(backStack.size()).toBe(0);
    expect(press()).toBe(false);
    expect(log).toEqual([]);
  });

  it('open 從 false 變 true 才登記，變回 false 就取消', () => {
    const log: string[] = [];
    const root = mount(<Overlay name="a" log={log} open={false} />);
    expect(backStack.size()).toBe(0);
    act(() => root.render(<StrictMode><Overlay name="a" log={log} open /></StrictMode>));
    expect(backStack.size()).toBe(1);
    act(() => root.render(<StrictMode><Overlay name="a" log={log} open={false} /></StrictMode>));
    expect(backStack.size()).toBe(0);
  });

  it('兩個視窗：先關後打開的那個，關掉後再按才關先打開的', () => {
    let setOpen: Dispatch<SetStateAction<{ a: boolean; b: boolean }>> = () => {};
    const expose = (set: typeof setOpen) => { setOpen = set; };
    const log: string[] = [];
    const Host = () => {
      const [open, set] = useState({ a: true, b: false });
      useEffect(() => expose(set), []);
      return (
        <>
          {/* b 寫在前面：誰在上面看打開的先後，不看寫的位置 */}
          {open.b && <Overlay name="b" log={log} onClosed={() => set((o) => ({ ...o, b: false }))} />}
          {open.a && <Overlay name="a" log={log} onClosed={() => set((o) => ({ ...o, a: false }))} />}
        </>
      );
    };
    mount(<Host />);
    act(() => setOpen((o) => ({ ...o, b: true })));
    expect(backStack.size()).toBe(2);
    expect(press()).toBe(true);
    expect(log).toEqual(['b']);
    expect(press()).toBe(true);
    expect(log).toEqual(['b', 'a']);
    expect(backStack.size()).toBe(0);
  });

  it('沒有安全關法（onBack 是 null）：返回被吃掉，不往下退', () => {
    const nav = vi.fn(() => true);
    const Host = () => {
      useBackNavigation(nav);
      return <Overlay name="pack" log={[]} closable={false} />;
    };
    mount(<Host />);
    expect(press()).toBe(true);
    expect(press()).toBe(true);
    expect(nav).not.toHaveBeenCalled();
    expect(backStack.size()).toBe(1);
  });

  it('關法換了（例如卡包翻開後）會用最新的，位置不變', () => {
    const log: string[] = [];
    const root = mount(<Overlay name="revealed" log={log} closable={false} />);
    expect(press()).toBe(true);
    expect(log).toEqual([]);
    act(() => root.render(<StrictMode><Overlay name="revealed" log={log} /></StrictMode>));
    expect(backStack.size()).toBe(1);
    press();
    expect(log).toEqual(['revealed']);
  });

  it('關法自己決定不關（例如筆記有沒存的修改、按了取消）：視窗留著、仍在登記表裡', () => {
    const log: string[] = [];
    mount(<Overlay name="note" log={log} />);
    expect(press()).toBe(true);
    expect(log).toEqual(['note']);
    expect(backStack.size()).toBe(1);
  });
});

describe('useBackNavigation（App 的分頁退回）', () => {
  /** 和 App.tsx 一樣的寫法：用 backNavStep 算，換分頁 */
  const Tabs = ({ initial, onState }: {
    initial: BackNavState;
    onState: (s: BackNavState) => void;
  }) => {
    const [s, setS] = useState(initial);
    onState(s);
    useBackNavigation(() => {
      const step = backNavStep(s);
      if (step.kind === 'planView') setS({ ...s, planView: step.to });
      else if (step.kind === 'hallView') setS({ ...s, hallView: step.to });
      else if (step.kind === 'taskSubTab') setS({ ...s, taskSubTab: step.to });
      else if (step.kind === 'rewardSubTab') setS({ ...s, rewardSubTab: step.to });
      else if (step.kind === 'tab') setS({ ...s, activeTab: step.to });
      return step.kind !== 'leave';
    });
    return null;
  };

  it('規劃／專注計時 → 計畫清單 → 維度 → 離開（每次都讀到最新的分頁）', () => {
    let state: BackNavState = { activeTab: '', taskSubTab: '', planView: '', rewardSubTab: '', hallView: '' };
    mount(<Tabs initial={{ activeTab: 'tasks', taskSubTab: 'pomodoro', planView: 'list', rewardSubTab: 'pending', hallView: 'draw' }} onState={(s) => { state = s; }} />);
    expect(press()).toBe(true);
    expect(state).toEqual({ activeTab: 'tasks', taskSubTab: 'list', planView: 'list', rewardSubTab: 'pending', hallView: 'draw' });
    expect(press()).toBe(true);
    expect(state.activeTab).toBe('indicators');
    expect(press()).toBe(false);
    expect(state.activeTab).toBe('indicators');
  });

  it('獎勵庫／待領取 → 抽卡大廳 → 維度', () => {
    let state: BackNavState = { activeTab: '', taskSubTab: '', planView: '', rewardSubTab: '', hallView: '' };
    mount(<Tabs initial={{ activeTab: 'rewards', taskSubTab: 'list', planView: 'list', rewardSubTab: 'pending', hallView: 'draw' }} onState={(s) => { state = s; }} />);
    press();
    expect(state.rewardSubTab).toBe('lottery');
    expect(state.activeTab).toBe('rewards');
    press();
    expect(state.activeTab).toBe('indicators');
  });

  it('規劃／專注計時 → 計畫清單的週曆 → 清單 → 維度（檢視記著，回到計畫清單時先停在週曆）', () => {
    let state: BackNavState = { activeTab: '', taskSubTab: '', planView: '', rewardSubTab: '', hallView: '' };
    mount(<Tabs initial={{ activeTab: 'tasks', taskSubTab: 'pomodoro', planView: 'calendar', rewardSubTab: 'lottery', hallView: 'draw' }} onState={(s) => { state = s; }} />);
    press();
    expect([state.taskSubTab, state.planView]).toEqual(['list', 'calendar']);
    press();
    expect([state.taskSubTab, state.planView]).toEqual(['list', 'list']);
    press();
    expect(state.activeTab).toBe('indicators');
  });

  it('獎勵庫／抽卡大廳的卡池設定 → 抽卡 → 維度', () => {
    let state: BackNavState = { activeTab: '', taskSubTab: '', planView: '', rewardSubTab: '', hallView: '' };
    mount(<Tabs initial={{ activeTab: 'rewards', taskSubTab: 'list', planView: 'list', rewardSubTab: 'lottery', hallView: 'config' }} onState={(s) => { state = s; }} />);
    press();
    expect([state.activeTab, state.hallView]).toEqual(['rewards', 'draw']);
    press();
    expect(state.activeTab).toBe('indicators');
  });

  it('有視窗開著時先關視窗，分頁不動', () => {
    let state: BackNavState = { activeTab: '', taskSubTab: '', planView: '', rewardSubTab: '', hallView: '' };
    const log: string[] = [];
    const Host = () => {
      const [open, setOpen] = useState(true);
      return (
        <>
          <Tabs initial={{ activeTab: 'tasks', taskSubTab: 'note', planView: 'list', rewardSubTab: 'lottery', hallView: 'draw' }} onState={(s) => { state = s; }} />
          {open && <Overlay name="editor" log={log} onClosed={() => setOpen(false)} />}
        </>
      );
    };
    mount(<Host />);
    press();
    expect(log).toEqual(['editor']);
    expect(state.taskSubTab).toBe('note');
    press();
    expect(state.taskSubTab).toBe('list');
  });

  it('App 拿掉後導覽也取消，返回鍵就直接離開', () => {
    const root = mount(<Tabs initial={{ activeTab: 'settings', taskSubTab: 'list', planView: 'list', rewardSubTab: 'lottery', hallView: 'draw' }} onState={() => {}} />);
    act(() => root.unmount());
    roots = roots.filter((r) => r !== root);
    expect(backStack.handleBack()).toBe(false);
  });
});
