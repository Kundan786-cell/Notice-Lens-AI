import {
  AlertCircle,
  ArrowRight,
  CheckCircle2,
  CheckSquare,
  Clock,
  FileSearch,
  FileText,
  Upload,
} from 'lucide-react';
import {SurfaceCard} from '../components/ui/Card';
import {EmptyState, ErrorState, LoadingState} from '../components/ui/StateViews';
import type {
  AsyncStatus,
  NoticeAnalysisStatus,
  PageId,
  WorkspaceResponse,
} from '../types/notice';
import {NOTICE_STATUS_META, resolveNoticeStatus} from '../utils/noticeStatus';

interface HomePageProps {
  status: AsyncStatus;
  workspace: WorkspaceResponse | null;
  error: string | null;
  onRetry: () => void;
  onNavigate: (page: PageId) => void;
  onSelectNotice?: (noticeId: string) => void;
}

const WORKFLOW_STEPS = [
  {
    step: '01',
    title: 'Capture a school notice',
    description:
      'Add a photo, PDF, or text circular from your school newsletter, portal, or paper handout.',
    targetPage: 'upload' as PageId,
    linkLabel: 'Open Upload',
  },
  {
    step: '02',
    title: 'Read in plain language',
    description:
      'Review a clear summary highlighting what changed, who it affects, and key dates without jargon.',
    targetPage: 'analysis' as PageId,
    linkLabel: 'View Analysis',
  },
  {
    step: '03',
    title: 'Complete family actions',
    description:
      'Turn permission slips, supply lists, and payment deadlines into a shared checklist.',
    targetPage: 'checklist' as PageId,
    linkLabel: 'Open Checklist',
  },
] as const;

const AUDIENCE_LABELS = {
  parent: 'Parents & Guardians',
  student: 'Students',
  both: 'Students & Parents',
} as const;

const STATUS_BADGE_STYLES: Record<
  NoticeAnalysisStatus,
  {className: string; Icon: typeof CheckCircle2}
> = {
  processed: {
    className: 'border-emerald-200 bg-emerald-50 text-emerald-800',
    Icon: CheckCircle2,
  },
  pending: {
    className: 'border-amber-200 bg-amber-50 text-amber-900',
    Icon: Clock,
  },
  error: {
    className: 'border-red-200 bg-red-50 text-red-800',
    Icon: AlertCircle,
  },
};

export function HomePage({
  status,
  workspace,
  error,
  onRetry,
  onNavigate,
  onSelectNotice,
}: HomePageProps) {
  const notices = workspace?.notices ?? [];
  const noticeCount = notices.length;
  const openActionCount =
    workspace?.actions.filter((item) => !item.completed).length ?? 0;
  const completedActionCount =
    workspace?.actions.filter((item) => item.completed).length ?? 0;

  return (
    <div className="space-y-8">
      <SurfaceCard>
        <div className="flex flex-col gap-6 lg:flex-row lg:items-center lg:justify-between">
          <div className="max-w-2xl space-y-2">
            <p className="text-xs font-medium tracking-wide text-slate-500">
              Students &amp; Parents · Initial Workspace
            </p>
            <h2 className="font-display text-xl font-bold tracking-tight text-slate-900 [text-wrap:balance] sm:text-2xl">
              Keep every school circular clear, organized, and actionable.
            </h2>
            <p className="text-sm leading-relaxed text-slate-600 sm:text-base">
              NoticeLens AI helps families turn dense school announcements into
              plain-language summaries and clear action checklists.
            </p>
          </div>
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center shrink-0">
            <a
              href="/upload"
              onClick={(event) => {
                event.preventDefault();
                onNavigate('upload');
              }}
              className="inline-flex min-h-[44px] items-center justify-center gap-2 rounded-lg bg-blue-700 px-5 py-2.5 text-sm font-semibold text-white transition-colors hover:bg-blue-800 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-700 whitespace-nowrap shrink-0"
            >
              <Upload className="h-4 w-4" aria-hidden="true" />
              <span>Upload Notice</span>
            </a>
            <a
              href="/checklist"
              onClick={(event) => {
                event.preventDefault();
                onNavigate('checklist');
              }}
              className="inline-flex min-h-[44px] items-center justify-center gap-2 rounded-lg border border-slate-300 bg-white px-4 py-2.5 text-sm font-medium text-slate-800 transition-colors hover:bg-slate-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-700 whitespace-nowrap shrink-0"
            >
              <CheckSquare className="h-4 w-4" aria-hidden="true" />
              <span>Action Checklist</span>
            </a>
          </div>
        </div>

        <div className="mt-6 grid grid-cols-3 gap-3 border-t border-slate-200 pt-5 sm:gap-4 sm:pt-6">
          <div>
            <p className="text-xs font-medium text-slate-500">Notices</p>
            <p className="mt-1 font-mono text-xl font-semibold text-slate-900 tabular-nums sm:text-2xl">
              {status === 'ready' ? noticeCount : '—'}
            </p>
          </div>
          <div>
            <p className="text-xs font-medium text-slate-500">Open Actions</p>
            <p className="mt-1 font-mono text-xl font-semibold text-slate-900 tabular-nums sm:text-2xl">
              {status === 'ready' ? openActionCount : '—'}
            </p>
          </div>
          <div>
            <p className="text-xs font-medium text-slate-500">Completed</p>
            <p className="mt-1 font-mono text-xl font-semibold text-slate-900 tabular-nums sm:text-2xl">
              {status === 'ready' ? completedActionCount : '—'}
            </p>
          </div>
        </div>
      </SurfaceCard>

      <section aria-labelledby="recent-notices-heading" className="space-y-4">
        <div className="flex items-center justify-between gap-4">
          <h2
            id="recent-notices-heading"
            className="font-display text-lg font-semibold text-slate-900"
          >
            Recent Notices
          </h2>
          <a
            href="/analysis"
            onClick={(event) => {
              event.preventDefault();
              onNavigate('analysis');
            }}
            className="inline-flex min-h-[40px] items-center gap-1.5 text-sm font-medium text-blue-700 hover:text-blue-800 whitespace-nowrap"
          >
            <span>Go to Analysis</span>
            <ArrowRight className="h-4 w-4" aria-hidden="true" />
          </a>
        </div>

        {status === 'loading' && (
          <LoadingState label="Loading recent notices..." rows={3} />
        )}

        {status === 'error' && (
          <ErrorState
            title="Could not load workspace notices"
            message={
              error ?? 'The workspace backend did not respond as expected.'
            }
            onRetry={onRetry}
          />
        )}

        {status === 'ready' && noticeCount === 0 && (
          <EmptyState
            icon={FileText}
            title="No school notices analyzed yet"
            description="Once document upload and AI analysis are connected in the next phase, your school circulars and plain-language summaries will appear here."
            actionLabel="Go to Upload Notice"
            actionHref="/upload"
            onAction={() => onNavigate('upload')}
          />
        )}

        {status === 'ready' && noticeCount > 0 && (
          <SurfaceCard className="divide-y divide-slate-200 p-0 sm:p-0">
            {notices.map((notice) => {
              const noticeStatus = resolveNoticeStatus(notice);
              const statusMeta = NOTICE_STATUS_META[noticeStatus];
              const {className: badgeClassName, Icon: StatusIcon} =
                STATUS_BADGE_STYLES[noticeStatus];

              return (
                <div
                  key={notice.id}
                  className="flex flex-col gap-3 p-5 sm:flex-row sm:items-center sm:justify-between sm:px-6"
                >
                  <div className="min-w-0 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <h3 className="min-w-0 truncate font-display text-base font-semibold text-slate-900">
                        {notice.title}
                      </h3>
                      <span
                        data-notice-status={noticeStatus}
                        className={`inline-flex shrink-0 items-center gap-1.5 rounded-md border px-2 py-0.5 text-xs font-medium ${badgeClassName}`}
                      >
                        <StatusIcon
                          className="h-3.5 w-3.5 shrink-0"
                          aria-hidden="true"
                        />
                        <span className="sr-only">{statusMeta.srPrefix} </span>
                        <span>{statusMeta.label}</span>
                      </span>
                    </div>
                    <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-slate-500">
                      {notice.schoolName && (
                        <>
                          <span>{notice.schoolName}</span>
                          <span aria-hidden="true">·</span>
                        </>
                      )}
                      <span>{AUDIENCE_LABELS[notice.audience]}</span>
                      <span aria-hidden="true">·</span>
                      <span className="font-mono tabular-nums">
                        {notice.receivedAt}
                      </span>
                      <span aria-hidden="true">·</span>
                      <span className="font-mono tabular-nums">
                        {notice.actionCount}{' '}
                        {notice.actionCount === 1 ? 'action' : 'actions'}
                      </span>
                    </p>
                    {noticeStatus === 'error' && notice.statusMessage && (
                      <p className="text-xs text-red-700">
                        {notice.statusMessage}
                      </p>
                    )}
                  </div>
                  <a
                    href="/analysis"
                    onClick={(event) => {
                      event.preventDefault();
                      if (onSelectNotice) {
                        onSelectNotice(notice.id);
                      }
                      onNavigate('analysis');
                    }}
                    className="inline-flex min-h-[40px] shrink-0 items-center gap-1.5 text-sm font-medium text-blue-700 hover:text-blue-800 whitespace-nowrap"
                  >
                    <span>View Analysis</span>
                    <ArrowRight className="h-4 w-4" aria-hidden="true" />
                  </a>
                </div>
              );
            })}
          </SurfaceCard>
        )}
      </section>

      <section aria-labelledby="workflow-heading" className="space-y-4">
        <h2
          id="workflow-heading"
          className="font-display text-lg font-semibold text-slate-900"
        >
          How NoticeLens AI Works
        </h2>

        <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
          {WORKFLOW_STEPS.map((item) => (
            <SurfaceCard
              key={item.step}
              className="flex flex-col justify-between"
            >
              <div>
                <p className="font-mono text-xs font-medium text-blue-700 tabular-nums">
                  {item.step}.
                </p>
                <h3 className="mt-2 font-display text-base font-semibold text-slate-900">
                  {item.title}
                </h3>
                <p className="mt-1.5 text-sm leading-relaxed text-slate-600">
                  {item.description}
                </p>
              </div>
              <div className="mt-5 border-t border-slate-100 pt-3">
                <a
                  href={
                    item.targetPage === 'upload'
                      ? '/upload'
                      : item.targetPage === 'analysis'
                        ? '/analysis'
                        : '/checklist'
                  }
                  onClick={(event) => {
                    event.preventDefault();
                    onNavigate(item.targetPage);
                  }}
                  className="inline-flex min-h-[40px] items-center gap-1.5 text-sm font-medium text-blue-700 hover:text-blue-800 whitespace-nowrap"
                >
                  <span>{item.linkLabel}</span>
                  <ArrowRight className="h-4 w-4" aria-hidden="true" />
                </a>
              </div>
            </SurfaceCard>
          ))}
        </div>
      </section>

      <SurfaceCard className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex items-start gap-3">
          <div className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-slate-100 text-slate-700">
            <FileSearch className="h-5 w-5" aria-hidden="true" />
          </div>
          <div>
            <h3 className="text-sm font-semibold text-slate-900">
              Built for clarity and family privacy
            </h3>
            <p className="mt-0.5 text-sm text-slate-600">
              Learn how NoticeLens AI structures notices for students and parents.
            </p>
          </div>
        </div>
        <a
          href="/about"
          onClick={(event) => {
            event.preventDefault();
            onNavigate('about');
          }}
          className="inline-flex min-h-[44px] items-center justify-center rounded-lg border border-slate-300 bg-white px-4 py-2 text-sm font-medium text-slate-800 transition-colors hover:bg-slate-50 whitespace-nowrap shrink-0"
        >
          About NoticeLens AI
        </a>
      </SurfaceCard>
    </div>
  );
}
