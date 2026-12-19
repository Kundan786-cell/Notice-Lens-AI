import {CheckCircle2, CheckSquare, Circle} from 'lucide-react';
import {useState} from 'react';
import {SurfaceCard} from '../components/ui/Card';
import {EmptyState, ErrorState, LoadingState} from '../components/ui/StateViews';
import type {
  AsyncStatus,
  AudienceType,
  ChecklistFilter,
  PageId,
  WorkspaceResponse,
} from '../types/notice';
import {filterChecklistItems} from '../utils/validation';

const ASSIGNEE_LABELS: Record<AudienceType, string> = {
  parent: 'Parent / Guardian',
  student: 'Student',
  both: 'Student & Parent',
};

interface ChecklistPageProps {
  status: AsyncStatus;
  workspace: WorkspaceResponse | null;
  error: string | null;
  onRetry: () => void;
  onNavigate: (page: PageId) => void;
}

const FILTER_OPTIONS: ReadonlyArray<{id: ChecklistFilter; label: string}> = [
  {id: 'all', label: 'All Items'},
  {id: 'upcoming', label: 'Upcoming'},
  {id: 'completed', label: 'Completed'},
];

export function ChecklistPage({
  status,
  workspace,
  error,
  onRetry,
  onNavigate,
}: ChecklistPageProps) {
  const [activeFilter, setActiveFilter] = useState<ChecklistFilter>('all');

  const allItems = workspace?.actions ?? [];
  const filteredItems = filterChecklistItems(allItems, activeFilter);

  const emptyMessageByFilter: Record<ChecklistFilter, {title: string; description: string}> = {
    all: {
      title: 'Your action checklist is empty',
      description:
        'Action items extracted from school notices—such as forms to sign, fees to review, or items to pack—will appear here.',
    },
    upcoming: {
      title: 'No upcoming action items',
      description:
        'Pending tasks for parents and students will show up here once school notices are processed.',
    },
    completed: {
      title: 'No completed action items',
      description:
        'Tasks you mark as finished will remain recorded here for quick family reference.',
    },
  };

  return (
    <div className="space-y-6">
      <SurfaceCard className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h2 className="font-display text-base font-semibold text-slate-900">
            Family Action Queue
          </h2>
          <p className="mt-0.5 text-sm text-slate-600">
            Filter tasks by completion status for students and guardians.
          </p>
        </div>

        <div
          role="tablist"
          aria-label="Filter action checklist items"
          className="inline-flex items-center gap-1 rounded-lg bg-slate-100 p-1 self-start sm:self-auto"
        >
          {FILTER_OPTIONS.map((tab) => {
            const isSelected = activeFilter === tab.id;
            const count = filterChecklistItems(allItems, tab.id).length;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={isSelected}
                onClick={() => setActiveFilter(tab.id)}
                className={`inline-flex min-h-[40px] items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-blue-700 sm:text-sm ${
                  isSelected
                    ? 'bg-white text-slate-900 shadow-xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                <span>{tab.label}</span>
                <span className="font-mono text-xs text-slate-500 tabular-nums">
                  {status === 'ready' ? count : '—'}
                </span>
              </button>
            );
          })}
        </div>
      </SurfaceCard>

      {status === 'loading' && (
        <LoadingState label="Loading action checklist..." rows={3} />
      )}

      {status === 'error' && (
        <ErrorState
          title="Could not load action checklist"
          message={error ?? 'Unable to connect to the workspace backend.'}
          onRetry={onRetry}
        />
      )}

      {status === 'ready' && filteredItems.length === 0 && (
        <EmptyState
          icon={CheckSquare}
          title={emptyMessageByFilter[activeFilter].title}
          description={emptyMessageByFilter[activeFilter].description}
          actionLabel="Upload Notice"
          actionHref="/upload"
          onAction={() => onNavigate('upload')}
        />
      )}

      {status === 'ready' && filteredItems.length > 0 && (
        <SurfaceCard className="divide-y divide-slate-200 p-0 sm:p-0">
          <ul aria-label="Checklist items" className="divide-y divide-slate-200">
            {filteredItems.map((item) => (
              <li
                key={item.id}
                className="flex flex-col gap-2 p-5 sm:flex-row sm:items-center sm:justify-between sm:px-6"
              >
                <div className="flex items-start gap-3">
                  {item.completed ? (
                    <CheckCircle2
                      className="mt-0.5 h-5 w-5 shrink-0 text-emerald-700"
                      aria-hidden="true"
                    />
                  ) : (
                    <Circle
                      className="mt-0.5 h-5 w-5 shrink-0 text-slate-400"
                      aria-hidden="true"
                    />
                  )}
                  <div className="space-y-1">
                    <p
                      className={`text-sm font-medium ${
                        item.completed
                          ? 'text-slate-500 line-through'
                          : 'text-slate-900'
                      }`}
                    >
                      {item.title}
                    </p>
                    <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-slate-500">
                      <span>{ASSIGNEE_LABELS[item.assignee]}</span>
                      {item.dueDate && (
                        <>
                          <span aria-hidden="true">·</span>
                          <span className="font-mono tabular-nums">
                            Due {item.dueDate}
                          </span>
                        </>
                      )}
                    </p>
                  </div>
                </div>
                <span
                  className={`text-xs font-medium whitespace-nowrap ${
                    item.completed ? 'text-emerald-700' : 'text-amber-700'
                  }`}
                >
                  {item.completed ? 'Completed' : 'Upcoming'}
                </span>
              </li>
            ))}
          </ul>
        </SurfaceCard>
      )}
    </div>
  );
}
