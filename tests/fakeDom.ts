// 給 react-dom 用的極簡假 DOM（測試環境是 node，沒有瀏覽器的 document）。
// 只做 react-dom 掛上、更新、拿掉一般元素（div、img、button）和文字會用到的部分，
// 再加上把畫出來的東西轉成 HTML 字串（和 renderToStaticMarkup 同樣的寫法）、找元素、按按鈕。
// 不處理樣式、事件冒泡、焦點；按鈕是直接呼叫 React 記在元素上的 onClick。

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import type { ReactNode } from 'react';

const ELEMENT_NODE = 1;
const TEXT_NODE = 3;

/** 不用結尾標籤的元素 */
const VOID_TAGS = new Set(['img', 'br', 'hr', 'input', 'meta', 'link']);

const noop = () => {};

abstract class FakeNode {
  parentNode: FakeElement | null = null;
  abstract readonly nodeType: number;
  abstract readonly nodeName: string;
  readonly ownerDocument: FakeDocument;
  constructor(ownerDocument: FakeDocument) {
    this.ownerDocument = ownerDocument;
  }
  addEventListener = noop;
  removeEventListener = noop;
}

class FakeText extends FakeNode {
  readonly nodeType = TEXT_NODE;
  readonly nodeName = '#text';
  nodeValue: string;
  constructor(ownerDocument: FakeDocument, nodeValue: string) {
    super(ownerDocument);
    this.nodeValue = nodeValue;
  }
  get textContent(): string {
    return this.nodeValue;
  }
  set textContent(v: string) {
    this.nodeValue = v;
  }
}

export class FakeElement extends FakeNode {
  readonly nodeType = ELEMENT_NODE;
  readonly namespaceURI = 'http://www.w3.org/1999/xhtml';
  readonly childNodes: FakeNode[] = [];
  readonly attributes = new Map<string, string>();
  readonly style: Record<string, string> = {};
  onclick: unknown = null;
  readonly localName: string;
  constructor(ownerDocument: FakeDocument, localName: string) {
    super(ownerDocument);
    this.localName = localName;
  }
  get nodeName(): string {
    return this.localName.toUpperCase();
  }
  get tagName(): string {
    return this.nodeName;
  }
  get firstChild(): FakeNode | null {
    return this.childNodes[0] ?? null;
  }
  get lastChild(): FakeNode | null {
    return this.childNodes[this.childNodes.length - 1] ?? null;
  }
  get textContent(): string {
    return this.childNodes.map((c) => (c as FakeElement | FakeText).textContent).join('');
  }
  set textContent(v: string) {
    for (const c of this.childNodes) c.parentNode = null;
    this.childNodes.length = 0;
    if (v !== '' && v != null) this.appendChild(new FakeText(this.ownerDocument, String(v)));
  }
  private ownValue: string | undefined;
  /** input、select、option 的 value（沒設過時用 value 屬性） */
  get value(): string {
    return this.ownValue ?? this.attributes.get('value') ?? '';
  }
  set value(v: string) {
    this.ownValue = String(v);
  }
  /** select 底下的 option（react-dom 設定選哪一個時會用） */
  get options(): FakeElement[] {
    const found: FakeElement[] = [];
    const walk = (el: FakeElement) => {
      for (const c of el.childNodes) {
        if (!(c instanceof FakeElement)) continue;
        if (c.localName === 'option') found.push(c);
        walk(c);
      }
    };
    walk(this);
    return found;
  }
  setAttribute(name: string, value: string) {
    this.attributes.set(name, String(value));
  }
  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }
  hasAttribute(name: string): boolean {
    return this.attributes.has(name);
  }
  removeAttribute(name: string) {
    this.attributes.delete(name);
  }
  appendChild<T extends FakeNode>(child: T): T {
    this.detach(child);
    this.childNodes.push(child);
    child.parentNode = this;
    return child;
  }
  insertBefore<T extends FakeNode>(child: T, before: FakeNode | null): T {
    if (!before) return this.appendChild(child);
    this.detach(child);
    const i = this.childNodes.indexOf(before);
    this.childNodes.splice(i < 0 ? this.childNodes.length : i, 0, child);
    child.parentNode = this;
    return child;
  }
  removeChild<T extends FakeNode>(child: T): T {
    const i = this.childNodes.indexOf(child);
    if (i >= 0) this.childNodes.splice(i, 1);
    child.parentNode = null;
    return child;
  }
  private detach(child: FakeNode) {
    child.parentNode?.removeChild(child);
  }
}

class FakeDocument {
  readonly nodeType = 9;
  addEventListener = noop;
  removeEventListener = noop;
  createElement(tag: string): FakeElement {
    return new FakeElement(this, tag.toLowerCase());
  }
  /** SVG 圖示（lucide）用；名稱照原樣（SVG 的元素名稱分大小寫） */
  createElementNS(_namespace: string, tag: string): FakeElement {
    return new FakeElement(this, tag);
  }
  createTextNode(text: string): FakeText {
    return new FakeText(this, text);
  }
}

const escapeText = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const escapeAttr = (s: string) => escapeText(s).replace(/"/g, '&quot;');

/** 元素轉成 HTML 字串（屬性照設定的先後；img 等寫成 <img .../>，和 renderToStaticMarkup 一樣） */
export function toHtml(node: FakeNode): string {
  if (node instanceof FakeText) return escapeText(node.nodeValue);
  const el = node as FakeElement;
  const attrs = [...el.attributes].map(([k, v]) => ` ${k}="${escapeAttr(v)}"`).join('');
  if (VOID_TAGS.has(el.localName)) return `<${el.localName}${attrs}/>`;
  return `<${el.localName}${attrs}>${el.childNodes.map(toHtml).join('')}</${el.localName}>`;
}

/** 掛好的畫面 */
export interface Mounted {
  root: Root;
  container: FakeElement;
  /** 容器裡畫出來的 HTML */
  html(): string;
  /** 換畫面內容 */
  render(element: ReactNode): void;
  unmount(): void;
}

let installed = false;

/** react-dom 需要的全域設定（測試檔的 beforeAll 呼叫一次） */
export function installFakeDomGlobals(stub: (name: string, value: unknown) => void) {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  if (installed) return;
  installed = true;
  // react-dom 排更新的先後時會看 window.event；給一個空的 window 就好（沒有 document，焦點相關的部分會跳過）
  stub('window', { HTMLIFrameElement: class {} });
}

/** 用假 DOM 掛一個 React 畫面 */
export function mountFake(element: ReactNode): Mounted {
  const doc = new FakeDocument();
  const container = doc.createElement('div');
  const root = createRoot(container as unknown as Element);
  act(() => root.render(element));
  return {
    root,
    container,
    html: () => container.childNodes.map(toHtml).join(''),
    render: (next) => act(() => root.render(next)),
    unmount: () => act(() => root.unmount()),
  };
}

/** 找第一個符合的元素（深度優先） */
export function findElement(root: FakeElement, match: (el: FakeElement) => boolean): FakeElement | null {
  for (const child of root.childNodes) {
    if (!(child instanceof FakeElement)) continue;
    if (match(child)) return child;
    const found = findElement(child, match);
    if (found) return found;
  }
  return null;
}

/** React 記在元素上的 props（react-dom 用 __reactProps$<亂碼> 存） */
export function reactProps(el: FakeElement): Record<string, unknown> {
  const key = Object.keys(el).find((k) => k.startsWith('__reactProps$'));
  if (!key) throw new Error('這個元素不是 React 畫的');
  return (el as unknown as Record<string, Record<string, unknown>>)[key];
}

/** 按一下元素（直接呼叫它的 onClick，帶一個假的事件） */
export function click(el: FakeElement) {
  const onClick = reactProps(el).onClick as ((e: unknown) => void) | undefined;
  if (!onClick) throw new Error('這個元素沒有 onClick');
  const event = { stopPropagation: noop, preventDefault: noop, target: el, currentTarget: el };
  act(() => onClick(event));
}

/** 觸發元素的某個事件 prop（例如 img 的 onError） */
export function fire(el: FakeElement, prop: string) {
  const handler = reactProps(el)[prop] as ((e: unknown) => void) | undefined;
  if (!handler) throw new Error(`這個元素沒有 ${prop}`);
  act(() => handler({ target: el, currentTarget: el, stopPropagation: noop, preventDefault: noop }));
}
