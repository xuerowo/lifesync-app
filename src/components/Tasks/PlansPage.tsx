import { useState } from 'react';
import { motion } from 'framer-motion';
import { INDICATORS } from '../../constants/index.tsx';
import ViewSwitch from '../Shared/ViewSwitch.tsx';
import TasksView from './TasksView.tsx';
import TasksHistory from './TasksHistory.tsx';
import CalendarView from '../Calendar/CalendarView.tsx';
import type { Dispatch, SetStateAction } from 'react';
import type { IndicatorFilter } from '../../domain/calendar.ts';
import type { PlanView } from '../../platform/backStack.ts';
import type { EditingTask, EditingTaskHistory } from '../../types/ui.ts';

const PLAN_VIEW_TABS: readonly { id: PlanView; name: string }[] = [
  { id: 'list', name: '清單' },
  { id: 'calendar', name: '週曆' },
  { id: 'history', name: '任務歷史' },
];

const FILTERS: readonly { id: IndicatorFilter; name: string }[] = [
  { id: 'all', name: '全部' },
  ...INDICATORS.map(i => ({ id: i.id, name: i.name })),
];

interface PlansPageProps {
  planView: PlanView;
  setPlanView: (view: PlanView) => void;
  /** 週曆顯示哪一週（留在 App：切到別的分頁再回來，週不會跳回本週） */
  calendarDate: Date;
  setCalendarDate: Dispatch<SetStateAction<Date>>;
  setEditingTask: Dispatch<SetStateAction<EditingTask | null>>;
  setEditingTaskHistory: Dispatch<SetStateAction<EditingTaskHistory | null>>;
  setIsPriorityManagerOpen: Dispatch<SetStateAction<boolean>>;
  onCompleteSubTask?: (id: string) => void;
}

/** 「規劃」的「計畫清單」小分頁：上方是檢視切換和維度篩選（三個檢視共用），下面是選到的檢視 */
const PlansPage = ({
  planView, setPlanView, calendarDate, setCalendarDate,
  setEditingTask, setEditingTaskHistory, setIsPriorityManagerOpen, onCompleteSubTask
}: PlansPageProps) => {
  const [filterIndicator, setFilterIndicator] = useState<IndicatorFilter>('all');

  return (
    <div className="space-y-6 md:space-y-8">
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-3 md:gap-4">
        <ViewSwitch label="計畫清單的檢視" views={PLAN_VIEW_TABS} value={planView} onChange={setPlanView} />
        <div role="group" aria-label="依維度篩選" className="flex p-1 bg-white/40 backdrop-blur-md rounded-2xl border border-white/60 shadow-sm relative overflow-x-auto no-scrollbar">
          {FILTERS.map(({ id, name }) => {
            const isActive = filterIndicator === id;
            return (
              <button
                key={id}
                type="button"
                aria-pressed={isActive}
                onClick={() => setFilterIndicator(id)}
                className={`relative max-md:flex-1 px-3 md:px-4 py-2 md:py-1.5 rounded-xl text-[13px] md:text-xs font-black transition-colors duration-300 z-10 whitespace-nowrap ${isActive ? 'text-white' : 'text-sky-600 hover:text-sky-700'}`}
              >
                <span className="relative z-10">{name}</span>
                {isActive && (
                  <motion.div
                    layoutId="taskFilterHighlight"
                    className="absolute inset-0 bg-sky-500 rounded-xl shadow-md"
                    transition={{ type: "spring", stiffness: 500, damping: 35 }}
                  />
                )}
              </button>
            );
          })}
        </div>
      </div>

      {planView === 'list' && (
        <TasksView
          setEditingTask={setEditingTask}
          setIsPriorityManagerOpen={setIsPriorityManagerOpen}
          onCompleteSubTask={onCompleteSubTask}
          filterIndicator={filterIndicator}
        />
      )}
      {planView === 'calendar' && (
        <CalendarView calendarDate={calendarDate} setCalendarDate={setCalendarDate} setEditingTask={setEditingTask} filterIndicator={filterIndicator} />
      )}
      {/* 換維度時換 key：頁碼和勾選一起清掉 */}
      {planView === 'history' && (
        <TasksHistory key={filterIndicator} setEditingTaskHistory={setEditingTaskHistory} filterIndicator={filterIndicator} />
      )}
    </div>
  );
};

export default PlansPage;
