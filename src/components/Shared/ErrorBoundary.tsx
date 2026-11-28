import { Component } from 'react';
import type { ErrorInfo, ReactNode } from 'react';
import { AlertTriangle, RotateCcw } from 'lucide-react';
import { forgetSavedTabs } from '../../utils/savedTabs.ts';

/** 錯誤訊息摘要最多顯示幾個字 */
const MAX_MESSAGE_LENGTH = 300;

/** 把任何值轉成文字；沒有 toString 的物件（例如 Object.create(null)）轉換時會出錯，這時當成沒有文字 */
const toText = (value: unknown): string => {
  try {
    return String(value).trim();
  } catch {
    return '';
  }
};

const summarize = (error: unknown): string => {
  // 丟出來的可以是任何值；不是物件時讀 message 得到 undefined（和原本的 error?.message 一樣），所以這個 as 是安全的
  const described = toText((error as { message?: unknown } | null | undefined)?.message || error || '');
  // 丟出 null、0、false 這類值時沒有訊息可看：顯示「未知的錯誤」，能寫出來的值附在後面方便查
  const thrown = toText(error);
  const text = described || (thrown ? `未知的錯誤（丟出的值是 ${thrown}）` : '未知的錯誤');
  return text.length > MAX_MESSAGE_LENGTH ? `${text.slice(0, MAX_MESSAGE_LENGTH)}……` : text;
};

/**
 * 錯誤保護：畫面出錯時改顯示錯誤說明，而不是整個視窗變白。
 *
 * - 最外層（main.tsx）：整頁錯誤頁，按「重新載入」前先忘掉記住的分頁（見 forgetSavedTabs）。
 *   放在 AppDataProvider「裡面」，所以畫面出錯時，存檔機制（含關窗、重新整理前的存檔）仍照常運作。
 * - 分頁內容（App.tsx，有 onLeave）：只把出錯的那一塊換成說明，分頁列（電腦版在上方、手機版在底部）照常能用，
 *   可以切到別的分頁（例如到「設定」還原備份）。出錯後 resetKey 變了（換了分頁）就清掉錯誤、重新顯示。
 *   不用 React 的 key 來重設：那樣平常每次換小分頁，整個分頁都會重新建立（展開的卡片、動畫會跟著重來）。
 */
interface ErrorBoundaryProps {
  children?: ReactNode;
  /** 有給時只在原地顯示說明，按鈕改成「回到第一個分頁」（呼叫這個函式），不重新載入整個程式 */
  onLeave?: () => void;
  /** 已經在第一個分頁時不顯示「回到第一個分頁」（按了也不會有變化） */
  hideLeave?: boolean;
  /** 出錯後這個值變了（例如換了分頁）就清掉錯誤，重新顯示內容 */
  resetKey?: string;
}

interface ErrorBoundaryState {
  /** 有沒有出錯。另外記，因為丟出來的值本身可能是 null、0 這類「假值」，不能拿它判斷 */
  hasError: boolean;
  /** 畫面丟出來的錯誤（可以是任何值）；沒有錯誤時是 null */
  error: unknown;
}

export default class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  constructor(props: ErrorBoundaryProps) {
    super(props);
    this.state = { hasError: false, error: null };
  }

  static getDerivedStateFromError(error: unknown): ErrorBoundaryState {
    return { hasError: true, error };
  }

  componentDidCatch(error: unknown, info: ErrorInfo) {
    console.error('[ErrorBoundary] 畫面發生錯誤:', error, info?.componentStack);
  }

  componentDidUpdate(prevProps: ErrorBoundaryProps) {
    if (this.state.hasError && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ hasError: false, error: null });
    }
  }

  render() {
    if (!this.state.hasError) return this.props.children;

    const { onLeave, hideLeave } = this.props;
    if (onLeave) {
      return (
        <div role="alert" className="w-full max-w-lg mx-auto my-10 bg-white/90 rounded-3xl shadow-xl border border-sky-100 p-8 text-center text-sky-950">
          <AlertTriangle className="w-14 h-14 text-amber-500 mx-auto mb-4" />
          <h2 className="text-2xl font-black mb-2">這個畫面發生錯誤，你的資料不受影響</h2>
          <p className="text-sky-700 font-bold mb-5">可以切到其他分頁繼續使用，例如到「設定」還原備份。</p>
          <p className="text-left text-xs text-slate-600 bg-slate-50 border border-slate-200 rounded-xl p-3 mb-6 break-all whitespace-pre-wrap font-mono">
            錯誤訊息：{summarize(this.state.error)}
          </p>
          {!hideLeave && (
            <button
              type="button"
              onClick={onLeave}
              className="inline-flex items-center gap-2 px-6 py-3 bg-sky-500 hover:bg-sky-600 text-white font-black rounded-2xl shadow-md transition-colors"
            >
              <RotateCcw className="w-5 h-5" />
              回到第一個分頁
            </button>
          )}
        </div>
      );
    }

    return (
      <div className="app-scroll h-full bg-gradient-to-b from-sky-300 via-sky-100 to-white flex [align-items:safe_center] justify-center p-6 text-sky-950">
        <div role="alert" className="w-full max-w-lg bg-white/90 rounded-3xl shadow-xl border border-sky-100 p-8 text-center">
          <AlertTriangle className="w-14 h-14 text-amber-500 mx-auto mb-4" />
          <h1 className="text-2xl font-black mb-2">畫面發生錯誤，你的資料不受影響</h1>
          <p className="text-sky-700 font-bold mb-5">按下「重新載入」就能回到程式（會從第一個分頁開始）。</p>
          <p className="text-left text-xs text-slate-600 bg-slate-50 border border-slate-200 rounded-xl p-3 mb-6 break-all whitespace-pre-wrap font-mono">
            錯誤訊息：{summarize(this.state.error)}
          </p>
          <button
            type="button"
            onClick={() => {
              forgetSavedTabs();
              window.location.reload();
            }}
            className="inline-flex items-center gap-2 px-6 py-3 bg-sky-500 hover:bg-sky-600 text-white font-black rounded-2xl shadow-md transition-colors"
          >
            <RotateCcw className="w-5 h-5" />
            重新載入
          </button>
        </div>
      </div>
    );
  }
}
