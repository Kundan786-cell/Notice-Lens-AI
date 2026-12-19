import {ArrowRight, Calendar, ClipboardList, FileSearch} from 'lucide-react';
import {SurfaceCard} from '../components/ui/Card';
import {EmptyState, ErrorState, LoadingState} from '../components/ui/StateViews';
import type {AsyncStatus, PageId, WorkspaceResponse} from '../types/notice';

interface AnalysisPageProps {
  status: AsyncStatus;
  workspace: WorkspaceResponse | null;
  error: string | null;
  onRetry: () => void;
  onNavigate: (page: PageId) => void;
  selectedNoticeId?: string | null;
  onSelectNotice?: (noticeId: string) => void;
}

const AUDIENCE_LABELS = {
  parent: 'Parents & Guardians',
  student: 'Students',
  both: 'Students & Parents',
} as const;

const PLANNED_SECTIONS = [
  {
    icon: FileSearch,
    title: 'Plain-Language Summary',
    description:
      'A concise explanation of what the school notice means for your student and family, written without administrative jargon.',
  },
  {
    icon: Calendar,
    title: 'Key Dates & Deadlines',
    description:
      'Important event times, permission slip cutoffs, and payment schedules organized chronologically.',
  },
  {
    icon: ClipboardList,
    title: 'Required Actions & Forms',
    description:
      'Specific signatures, items to pack, or responses needed from parents and students.',
  },
] as const;

export function AnalysisPage({
  status,
  workspace,
  error,
  onRetry,
  onNavigate,
  selectedNoticeId,
  onSelectNotice,
}: AnalysisPageProps) {
  const notices = workspace?.notices ?? [];
  const hasNotices = notices.length > 0;
  const activeNotice =
    notices.find((notice) => notice.id === selectedNoticeId) ?? notices[0];
  const linkedActions = (workspace?.actions ?? []).filter(
    (item) => activeNotice && item.noticeId === activeNotice.id,
  );

  return (
    <div className="space-y-8">
      {status === 'loading' && (
        <LoadingState label="Checking for analyzed notices..." rows={3} />
      )}

      {status === 'error' && (
        <ErrorState
          title="Unable to check analysis results"
          message={
            error ?? 'Could not reach the NoticeLens workspace service.'
          }
          onRetry={onRetry}
        />
      )}

      {status === 'ready' && !hasNotices && (
        <EmptyState
          icon={FileSearch}
          title="No notice analysis available yet"
          description="When a school notice is uploaded and analyzed in upcoming tasks, its structured breakdown will appear on this page."
          actionLabel="Go to Upload Notice"
          actionHref="/upload"
          onAction={() => onNavigate('upload')}
        />
      )}

      {status === 'ready' && activeNotice && (
        <div className="space-y-6">
          {notices.length > 1 && onSelectNotice && (
            <div
              role="tablist"
              aria-label="Select analyzed notice"
              className="flex flex-wrap items-center gap-2"
            >
              {notices.map((notice) => {
                const isSelected = notice.id === activeNotice.id;
                return (
                  <button
                    key={notice.id}
                    type="button"
                    role="tab"
                    aria-selected={isSelected}
                    onClick={() => onSelectNotice(notice.id)}
                    className={`min-h-[40px] rounded-lg border px-3.5 py-2 text-sm font-medium transition-colors whitespace-nowrap ${
                      isSelected
                        ? 'border-blue-700 bg-blue-700 text-white'
                        : 'border-slate-300 bg-white text-slate-700 hover:bg-slate-50'
                    }`}
                  >
                    {notice.title}
                  </button>
                );
              })}
            </div>
          )}

          <SurfaceCard>
            <div className="flex flex-col gap-4 border-b border-slate-200 pb-5 sm:flex-row sm:items-start sm:justify-between">
              <div className="space-y-1.5">
                <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-slate-500">
                  {activeNotice.schoolName && (
                    <>
                      <span>{activeNotice.schoolName}</span>
                      <span aria-hidden="true">·</span>
                    </>
                  )}
                  <span>{AUDIENCE_LABELS[activeNotice.audience]}</span>
                  <span aria-hidden="true">·</span>
                  <span className="font-mono tabular-nums">
                    {activeNotice.receivedAt}
                  </span>
                </p>
                <h2 className="font-display text-xl font-bold tracking-tight text-slate-900">
                  {activeNotice.title}
                </h2>
              </div>
              <a
                href="/checklist"
                onClick={(event) => {
                  event.preventDefault();
                  onNavigate('checklist');
                }}
                className="inline-flex min-h-[40px] shrink-0 items-center gap-1.5 text-sm font-medium text-blue-700 hover:text-blue-800 whitespace-nowrap"
              >
                <span>
                  View Checklist ({linkedActions.length || activeNotice.actionCount})
                </span>
                <ArrowRight className="h-4 w-4" aria-hidden="true" />
              </a>
            </div>

            <div className="mt-5 grid grid-cols-1 gap-6 md:grid-cols-2">
              <div>
                <h3 className="text-sm font-semibold text-slate-900">
                  Plain-Language Summary
                </h3>
                <p className="mt-1.5 text-sm leading-relaxed text-slate-600">
                  {activeNotice.summary ??
                    'Summary text is not attached to this notice entry yet.'}
                </p>
              </div>

              <div>
                <h3 className="text-sm font-semibold text-slate-900">
                  Key Dates &amp; Deadlines
                </h3>
                {activeNotice.keyDates && activeNotice.keyDates.length > 0 ? (
                  <ul className="mt-1.5 space-y-1.5 text-sm text-slate-600">
                    {activeNotice.keyDates.map((dateLabel) => (
                      <li key={dateLabel} className="font-mono text-xs sm:text-sm tabular-nums">
                        {dateLabel}
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="mt-1.5 text-sm text-slate-600">
                    No key dates recorded for this notice.
                  </p>
                )}
              </div>
            </div>
          </SurfaceCard>
        </div>
      )}

      <section aria-labelledby="analysis-structure-heading" className="space-y-4">
        <div className="flex flex-col gap-1 sm:flex-row sm:items-center sm:justify-between">
          <h2
            id="analysis-structure-heading"
            className="font-display text-lg font-semibold text-slate-900"
          >
            What Each Analysis Includes
          </h2>
          <p className="text-xs text-slate-500">
            Structured layout prepared for future notice breakdowns
          </p>
        </div>

        <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
          {PLANNED_SECTIONS.map((section) => {
            const Icon = section.icon;
            return (
              <SurfaceCard key={section.title}>
                <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-slate-100 text-slate-700">
                  <Icon className="h-5 w-5" aria-hidden="true" />
                </div>
                <h3 className="mt-4 font-display text-base font-semibold text-slate-900">
                  {section.title}
                </h3>
                <p className="mt-1.5 text-sm leading-relaxed text-slate-600">
                  {section.description}
                </p>
              </SurfaceCard>
            );
          })}
        </div>
      </section>
    </div>
  );
}
