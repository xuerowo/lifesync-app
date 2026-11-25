// 「滑鼠停上去才看得到」的說明（title）在手機上看不到，用這個包起來（第 3 階段計畫 D6）：
// - 有滑鼠（電腦）：原封不動回傳裡面的元素，不多包任何一層，畫面和現在完全一樣
// - 手指點按：點一下在旁邊跳出說明泡泡；點別的地方、捲動畫面或過大約 4 秒自動收起
// 只用在「純說明」的地方。按了會做事的按鈕不要用（點按鈕一定要直接做事，不能變成先顯示說明）。
import { cloneElement, useEffect, useRef, useState } from 'react';
import type { MouseEvent as ReactMouseEvent, ReactElement } from 'react';
import { createPortal } from 'react-dom';
import { useCanHover } from '../../hooks/useMediaQuery.ts';

/** 泡泡自動收起的時間 */
const AUTO_CLOSE_MS = 4000;
/** 泡泡離畫面左右邊緣至少留這麼多 */
const EDGE_PX = 8;
/** 泡泡最寬多少 */
const MAX_WIDTH_PX = 260;

type ClickableProps = { onClick?: (e: ReactMouseEvent<HTMLElement>) => void };

interface TouchHintProps {
  /** 說明文字 */
  text: string;
  /** 只能有一個元素（泡泡從它旁邊跳出來） */
  children: ReactElement<ClickableProps>;
}

interface Anchor {
  /** 被點的元素（點它自己時交給它的 onClick 切換，不當作「點別的地方」） */
  el: HTMLElement;
  left: number;
  right: number;
  top: number;
  bottom: number;
}

/** 泡泡的位置：預設在元素下方、左右置中；下方放不下時改到上方 */
function bubbleStyle(anchor: Anchor) {
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const width = Math.min(MAX_WIDTH_PX, vw - EDGE_PX * 2);
  const center = (anchor.left + anchor.right) / 2;
  const left = Math.min(Math.max(center - width / 2, EDGE_PX), vw - width - EDGE_PX);
  const below = anchor.bottom + 8;
  return below + 80 < vh
    ? { left, width, top: below }
    : { left, width, bottom: vh - anchor.top + 8 };
}

const TouchHint = ({ text, children }: TouchHintProps) => {
  const canHover = useCanHover();
  const [anchor, setAnchor] = useState<Anchor | null>(null);
  const bubbleRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!anchor) return;
    const close = () => setAnchor(null);
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      // 點泡泡本身不收；點原本的元素交給它自己的 onClick 切換
      if (target && (bubbleRef.current?.contains(target) || anchor.el.contains(target))) return;
      close();
    };
    const timer = setTimeout(close, AUTO_CLOSE_MS);
    document.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('scroll', close, true);
    window.addEventListener('resize', close);
    return () => {
      clearTimeout(timer);
      document.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('scroll', close, true);
      window.removeEventListener('resize', close);
    };
  }, [anchor]);

  if (canHover) return children;

  const onClick = (e: ReactMouseEvent<HTMLElement>) => {
    children.props.onClick?.(e);
    const el = e.currentTarget;
    const r = el.getBoundingClientRect();
    setAnchor((prev) => (prev ? null : { el, left: r.left, right: r.right, top: r.top, bottom: r.bottom }));
  };

  return (
    <>
      {cloneElement(children, { onClick })}
      {anchor &&
        createPortal(
          <div
            ref={bubbleRef}
            role="tooltip"
            className="fixed z-[2000] px-3 py-2 rounded-xl bg-sky-950/90 text-white text-xs font-bold leading-relaxed shadow-xl whitespace-pre-wrap break-words"
            style={bubbleStyle(anchor)}
          >
            {text}
          </div>,
          document.body,
        )}
    </>
  );
};

export default TouchHint;
