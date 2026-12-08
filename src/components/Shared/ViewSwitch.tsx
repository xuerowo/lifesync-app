// 同一個小分頁裡切換檢視的一排按鈕（計畫清單：清單／週曆／任務歷史；抽卡大廳：抽卡／卡池設定／抽卡紀錄）。
// 不用 <nav>：端到端測試用 `nav button` 找主分頁和小分頁，多一個 nav 會讓順序對不上。

interface ViewSwitchProps<T extends string> {
  /** 給螢幕閱讀器的名稱，例如「計畫清單的檢視」 */
  label: string;
  views: readonly { id: T; name: string }[];
  value: T;
  onChange: (view: T) => void;
}

const ViewSwitch = <T extends string>({ label, views, value, onChange }: ViewSwitchProps<T>) => (
  <div role="tablist" aria-label={label} className="inline-flex max-md:flex max-md:w-full gap-1 p-1 bg-white/50 backdrop-blur-md border border-white/70 rounded-2xl shadow-sm">
    {views.map(view => {
      const selected = view.id === value;
      return (
        <button
          key={view.id}
          type="button"
          role="tab"
          aria-selected={selected}
          onClick={() => onChange(view.id)}
          className={`px-4 md:px-5 py-2 max-md:flex-1 max-md:min-h-[44px] rounded-xl text-[13px] md:text-sm font-black whitespace-nowrap transition-colors ${selected ? 'bg-sky-500 text-white shadow-md shadow-sky-200/60' : 'text-sky-600 hover:bg-white/70'}`}
        >
          {view.name}
        </button>
      );
    })}
  </div>
);

export default ViewSwitch;
