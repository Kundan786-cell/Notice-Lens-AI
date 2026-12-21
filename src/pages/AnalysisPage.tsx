import {
  AlertCircle,
  AlertTriangle,
  ArrowRight,
  Calendar,
  ClipboardList,
  FileSearch,
  Loader2,
  RefreshCw,
  XCircle,
} from 'lucide-react';
import {SurfaceCard} from '../components/ui/Card';
import {EmptyState, ErrorState, LoadingState} from '../components/ui/StateViews';
import type {UseNoticeExtractionResult} from '../hooks/useNoticeExtraction';
import type {
  AsyncStatus,
  NoticeExtractionPhase,
  PageId,
  PdfPageTraceabilityStatus,
  WorkspaceResponse,
} from '../types/notice';
import {
  canRetryExtraction,
  getExtractionOutcomeLabel,
  getRemainingRetrySeconds,
  isDocumentExpired,
  MAX_SESSION_EXTRACTIONS,
} from '../utils/noticeExtraction';
import {formatFileSize} from '../utils/validation';

interface AnalysisPageProps {
  status: AsyncStatus;
  workspace: WorkspaceResponse | null;
  error: string | null;
  onRetry: () => void;
  onNavigate: (page: PageId) => void;
  selectedNoticeId?: string | null;
  onSelectNotice?: (noticeId: string) => void;
  extraction?: UseNoticeExtractionResult;
}

const AUDIENCE_LABELS = {
  parent: 'Parents & Guardians',
  student: 'Students',
  both: 'Students & Parents',
} as const;

const OUTCOME_BADGE_CLASSES: Record<NoticeExtractionPhase, string> = {
  idle: 'border-slate-200 bg-slate-100 text-slate-700',
  uploading: 'border-blue-200 bg-blue-50 text-blue-800',
  extracting: 'border-blue-200 bg-blue-50 text-blue-800',
  complete: 'border-emerald-200 bg-emerald-100 text-emerald-900',
  partial: 'border-amber-300 bg-amber-100 text-amber-900',
  low_confidence: 'border-amber-300 bg-amber-100 text-amber-900',
  cancelled: 'border-slate-300 bg-slate-100 text-slate-800',
  error: 'border-red-200 bg-red-100 text-red-900',
};

const PDF_PAGE_STATUS_LABELS: Record<PdfPageTraceabilityStatus, string> = {
  native_text: 'Native text',
  non_native_or_blank_text: 'Unextracted (scanned or non-native)',
  blank: 'Blank',
};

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
  extraction,
}: AnalysisPageProps) {
  const notices = workspace?.notices ?? [];
  const hasNotices = notices.length > 0;
  const activeNotice =
    notices.find((notice) => notice.id === selectedNoticeId) ?? notices[0];
  const linkedActions = (workspace?.actions ?? []).filter(
    (item) => activeNotice && item.noticeId === activeNotice.id,
  );

  const sessionRecords = extraction?.records ?? [];
  const hasSessionRecords = sessionRecords.length > 0;
  const activeSessionRecord = hasSessionRecords
    ? (extraction?.activeRecord ?? sessionRecords[0])
    : null;
  const effectiveNowMs =
    extraction && extraction.nowMs > 0 ? extraction.nowMs : Date.now();
  const sessionRetryRemaining = getRemainingRetrySeconds(
    activeSessionRecord,
    effectiveNowMs,
  );
  const sessionDocExpired = activeSessionRecord
    ? isDocumentExpired(activeSessionRecord.expiresAt, effectiveNowMs)
    : false;
  const sessionCanRetryNow = canRetryExtraction(
    activeSessionRecord,
    effectiveNowMs,
  );
  const sessionSupportsRetry =
    Boolean(activeSessionRecord) &&
    (activeSessionRecord?.phase === 'error' ||
      activeSessionRecord?.phase === 'cancelled') &&
    activeSessionRecord?.failure?.recovery === 'retry_extract' &&
    !sessionDocExpired;
  const activeSessionResult = activeSessionRecord?.result ?? null;

  return (
    <div className="space-y-8">
      {hasSessionRecords && activeSessionRecord && (
        <section
          aria-labelledby="session-extractions-heading"
          className="space-y-4"
        >
          <div className="flex flex-col gap-1 sm:flex-row sm:items-center sm:justify-between">
            <h2
              id="session-extractions-heading"
              className="font-display text-lg font-semibold text-slate-900"
            >
              Session Extracted Notices
            </h2>
            <p className="text-xs text-slate-500">
              In-memory only ({sessionRecords.length}/{MAX_SESSION_EXTRACTIONS}{' '}
              records) · cleared on refresh or tab close
            </p>
          </div>

          {sessionRecords.length > 1 && extraction && (
            <div
              role="tablist"
              aria-label="Select session extracted notice"
              className="flex flex-wrap items-center gap-2"
            >
              {sessionRecords.map((record) => {
                const isSelected = record.id === activeSessionRecord.id;
                return (
                  <button
                    key={record.id}
                    type="button"
                    role="tab"
                    aria-selected={isSelected}
                    onClick={() => extraction.selectRecord(record.id)}
                    className={`inline-flex min-h-[40px] max-w-full items-center gap-2 rounded-lg border px-3.5 py-2 text-sm font-medium transition-colors ${
                      isSelected
                        ? 'border-blue-700 bg-blue-700 text-white'
                        : 'border-slate-300 bg-white text-slate-700 hover:bg-slate-50'
                    }`}
                  >
                    <span className="truncate max-w-[180px]">
                      {record.fileName}
                    </span>
                    <span
                      className={`text-xs ${
                        isSelected ? 'text-blue-100' : 'text-slate-500'
                      }`}
                    >
                      ({getExtractionOutcomeLabel(record.phase)})
                    </span>
                  </button>
                );
              })}
            </div>
          )}

          <SurfaceCard>
            <div className="flex flex-col gap-4 border-b border-slate-200 pb-5 sm:flex-row sm:items-start sm:justify-between">
              <div className="min-w-0 space-y-1.5">
                <div className="flex flex-wrap items-center gap-2">
                  <h3 className="truncate font-display text-xl font-bold tracking-tight text-slate-900">
                    {activeSessionRecord.fileName}
                  </h3>
                  <span
                    data-extraction-status={activeSessionRecord.phase}
                    className={`inline-flex items-center rounded-md border px-2 py-0.5 text-xs font-medium ${OUTCOME_BADGE_CLASSES[activeSessionRecord.phase]}`}
                  >
                    {getExtractionOutcomeLabel(activeSessionRecord.phase)}
                  </span>
                </div>
                <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-slate-500">
                  <span>{activeSessionRecord.fileType.toUpperCase()}</span>
                  <span aria-hidden="true">·</span>
                  <span>
                    {activeSessionRecord.fileType === 'pdf'
                      ? 'Native PDF Extraction'
                      : 'Image OCR'}
                  </span>
                  <span aria-hidden="true">·</span>
                  <span className="font-mono tabular-nums">
                    {formatFileSize(activeSessionRecord.sizeBytes)}
                  </span>
                  <span aria-hidden="true">·</span>
                  <span className="font-mono tabular-nums">
                    Uploaded{' '}
                    {new Date(activeSessionRecord.uploadedAt).toLocaleTimeString()}
                  </span>
                  <span aria-hidden="true">·</span>
                  <span className="font-mono tabular-nums">
                    {sessionDocExpired
                      ? 'Temp upload expired'
                      : `Expires ${new Date(
                          activeSessionRecord.expiresAt,
                        ).toLocaleTimeString()}`}
                  </span>
                </p>
                <p className="font-mono text-xs text-slate-500">
                  Document ID: {activeSessionRecord.documentId}
                </p>
              </div>
              <a
                href="/upload"
                onClick={(event) => {
                  event.preventDefault();
                  onNavigate('upload');
                }}
                className="inline-flex min-h-[40px] shrink-0 items-center gap-1.5 text-sm font-medium text-blue-700 hover:text-blue-800 whitespace-nowrap"
              >
                <span>Upload Another</span>
                <ArrowRight className="h-4 w-4" aria-hidden="true" />
              </a>
            </div>

            {activeSessionRecord.phase === 'extracting' && (
              <div
                role="status"
                aria-live="polite"
                className="mt-5 flex flex-col gap-3 rounded-lg border border-blue-200 bg-blue-50 p-4 text-blue-950 sm:flex-row sm:items-center sm:justify-between"
              >
                <div className="flex items-start gap-3">
                  <Loader2
                    className="mt-0.5 h-5 w-5 shrink-0 animate-spin text-blue-700"
                    aria-hidden="true"
                  />
                  <div className="text-sm">
                    <p className="font-semibold">Extracting text...</p>
                    <p className="mt-0.5 text-blue-800">
                      Processing continues even while you view this page.
                    </p>
                  </div>
                </div>
                {extraction && (
                  <button
                    type="button"
                    onClick={() => extraction.cancel()}
                    className="inline-flex min-h-[40px] shrink-0 items-center justify-center gap-1.5 rounded-lg border border-blue-300 bg-white px-3.5 py-2 text-xs font-semibold text-blue-900 transition-colors hover:bg-blue-100 whitespace-nowrap"
                  >
                    <XCircle className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>Cancel</span>
                  </button>
                )}
              </div>
            )}

            {(activeSessionRecord.phase === 'error' ||
              activeSessionRecord.phase === 'cancelled') && (
              <div
                role="alert"
                className="mt-5 rounded-lg border border-red-200 bg-red-50 p-4 text-red-900"
              >
                <div className="flex items-start gap-3">
                  <AlertCircle
                    className="mt-0.5 h-5 w-5 shrink-0 text-red-700"
                    aria-hidden="true"
                  />
                  <div className="min-w-0 flex-1 space-y-2 text-sm">
                    <p className="font-semibold">
                      {activeSessionRecord.phase === 'cancelled'
                        ? 'Text extraction was cancelled'
                        : 'Text extraction failed'}
                    </p>
                    <p className="text-red-800">
                      {activeSessionRecord.failure?.message ??
                        'No readable text is available for this upload.'}
                    </p>
                    <p className="text-xs text-red-800">
                      No notice summary, key dates, or action items were
                      generated.
                    </p>
                    <div className="flex flex-wrap items-center gap-2.5 pt-1">
                      {sessionSupportsRetry && extraction && (
                        <button
                          type="button"
                          disabled={!sessionCanRetryNow}
                          onClick={() => {
                            void extraction.retryExtraction(
                              activeSessionRecord.id,
                            );
                          }}
                          className="inline-flex min-h-[40px] items-center justify-center gap-1.5 rounded-lg border border-red-300 bg-white px-3.5 py-2 text-xs font-semibold text-red-900 transition-colors hover:bg-red-100 disabled:cursor-not-allowed disabled:opacity-60 whitespace-nowrap"
                        >
                          <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                          <span>
                            {sessionRetryRemaining > 0
                              ? `Retry Extraction (${sessionRetryRemaining}s)`
                              : 'Retry Extraction'}
                          </span>
                        </button>
                      )}
                      {!sessionSupportsRetry && (
                        <a
                          href="/upload"
                          onClick={(event) => {
                            event.preventDefault();
                            onNavigate('upload');
                          }}
                          className="inline-flex min-h-[40px] items-center justify-center rounded-lg border border-red-300 bg-white px-3.5 py-2 text-xs font-semibold text-red-900 transition-colors hover:bg-red-100 whitespace-nowrap"
                        >
                          Upload Another Notice
                        </a>
                      )}
                    </div>
                  </div>
                </div>
              </div>
            )}

            {activeSessionResult && (
              <div className="mt-5 space-y-5">
                {activeSessionResult.warning && (
                  <div
                    role="alert"
                    className="flex items-start gap-3 rounded-lg border border-amber-300 bg-amber-50 p-4 text-amber-950"
                  >
                    <AlertTriangle
                      className="mt-0.5 h-5 w-5 shrink-0 text-amber-700"
                      aria-hidden="true"
                    />
                    <div className="text-sm">
                      <p className="font-semibold">
                        {activeSessionResult.extractionStatus ===
                        'low_confidence'
                          ? 'Low-confidence extraction warning'
                          : 'Partial extraction warning'}
                      </p>
                      <p className="mt-0.5 text-amber-900">
                        {activeSessionResult.warning}
                      </p>
                    </div>
                  </div>
                )}

                {activeSessionResult.pipeline === 'image_ocr' && (
                  <div className="rounded-lg border border-slate-200 bg-slate-50 p-4 space-y-3">
                    <h4 className="text-sm font-semibold text-slate-900">
                      OCR Quality Details
                    </h4>
                    <dl className="grid grid-cols-2 gap-3 text-xs sm:grid-cols-4">
                      <div>
                        <dt className="text-slate-500">Confidence Score</dt>
                        <dd className="mt-0.5 font-mono text-sm font-semibold text-slate-900 tabular-nums">
                          {Math.round(activeSessionResult.confidence.score)}%
                        </dd>
                      </div>
                      <div>
                        <dt className="text-slate-500">Confidence Band</dt>
                        <dd className="mt-0.5 font-medium capitalize text-slate-900">
                          {activeSessionResult.confidence.band}
                        </dd>
                      </div>
                      <div>
                        <dt className="text-slate-500">Ink Coverage</dt>
                        <dd className="mt-0.5 font-mono font-medium text-slate-900 tabular-nums">
                          {Math.round(
                            activeSessionResult.completeness.inkCoverageRatio *
                              100,
                          )}
                          %
                        </dd>
                      </div>
                      <div>
                        <dt className="text-slate-500">Orientation &amp; Time</dt>
                        <dd className="mt-0.5 font-mono font-medium text-slate-900 tabular-nums">
                          {activeSessionResult.sourceMetadata.selectedOrientation}
                          °
                          {activeSessionResult.sourceMetadata
                            .orientationCorrected
                            ? ' (corrected)'
                            : ''}
                          {' · '}
                          {activeSessionResult.sourceMetadata.durationMs}ms
                        </dd>
                      </div>
                    </dl>
                    <p className="border-t border-slate-200 pt-2.5 text-xs text-slate-700">
                      {activeSessionResult.confidence.disclaimer}
                    </p>
                  </div>
                )}

                {activeSessionResult.pipeline === 'pdf_native' && (
                  <div className="rounded-lg border border-slate-200 bg-slate-50 p-4 space-y-3">
                    <div className="flex flex-col gap-1 sm:flex-row sm:items-center sm:justify-between">
                      <h4 className="text-sm font-semibold text-slate-900">
                        PDF Page Coverage
                      </h4>
                      <span className="font-mono text-xs text-slate-500">
                        pdfjs_native · active scripting disabled ·{' '}
                        {activeSessionResult.sourceMetadata.durationMs}ms
                      </span>
                    </div>
                    <dl className="grid grid-cols-2 gap-3 text-xs sm:grid-cols-4">
                      <div>
                        <dt className="text-slate-500">Pages Extracted</dt>
                        <dd className="mt-0.5 font-mono text-sm font-semibold text-slate-900 tabular-nums">
                          {activeSessionResult.completeness.extractedPageCount}{' '}
                          / {activeSessionResult.completeness.pageCount}
                        </dd>
                      </div>
                      <div>
                        <dt className="text-slate-500">Native Text Pages</dt>
                        <dd className="mt-0.5 font-mono font-medium text-slate-900">
                          {activeSessionResult.completeness.nativeTextPages
                            .length > 0
                            ? activeSessionResult.completeness.nativeTextPages.join(
                                ', ',
                              )
                            : 'None'}
                        </dd>
                      </div>
                      <div>
                        <dt className="text-slate-500">Unextracted Pages</dt>
                        <dd className="mt-0.5 font-mono font-medium text-slate-900">
                          {activeSessionResult.completeness.unextractedPages
                            .length > 0
                            ? activeSessionResult.completeness.unextractedPages.join(
                                ', ',
                              )
                            : 'None'}
                        </dd>
                      </div>
                      <div>
                        <dt className="text-slate-500">Blank Pages</dt>
                        <dd className="mt-0.5 font-mono font-medium text-slate-900">
                          {activeSessionResult.completeness.blankPages.length >
                          0
                            ? activeSessionResult.completeness.blankPages.join(
                                ', ',
                              )
                            : 'None'}
                        </dd>
                      </div>
                    </dl>
                    <div className="overflow-x-auto border-t border-slate-200 pt-3">
                      <table className="w-full text-left text-xs text-slate-700">
                        <thead className="text-slate-500">
                          <tr>
                            <th className="pb-1.5 pr-4 font-medium">Page</th>
                            <th className="pb-1.5 pr-4 font-medium">Status</th>
                            <th className="pb-1.5 pr-4 font-medium">Chars</th>
                            <th className="pb-1.5 pr-4 font-medium">
                              Meaningful Chars
                            </th>
                            <th className="pb-1.5 font-medium">Images</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-200">
                          {activeSessionResult.sourceMetadata.pages.map(
                            (page) => (
                              <tr key={page.pageNumber}>
                                <td className="py-1.5 pr-4 font-mono tabular-nums">
                                  Page {page.pageNumber}
                                </td>
                                <td className="py-1.5 pr-4">
                                  {PDF_PAGE_STATUS_LABELS[page.status]}
                                </td>
                                <td className="py-1.5 pr-4 font-mono tabular-nums">
                                  {page.characterCount}
                                </td>
                                <td className="py-1.5 pr-4 font-mono tabular-nums">
                                  {page.meaningfulCharacterCount}
                                </td>
                                <td className="py-1.5">
                                  {page.hasImages ? 'Yes' : 'No'}
                                </td>
                              </tr>
                            ),
                          )}
                        </tbody>
                      </table>
                    </div>
                  </div>
                )}

                <div className="space-y-2">
                  <div className="flex flex-col gap-1 sm:flex-row sm:items-center sm:justify-between">
                    <h4 className="text-sm font-semibold text-slate-900">
                      Raw Extracted Text (not an AI summary)
                    </h4>
                  </div>
                  <p className="text-xs text-slate-600">
                    Summaries, key dates, and action items are not generated
                    yet. This is the raw text extracted directly from the
                    uploaded notice.
                  </p>
                  <pre className="max-h-96 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-slate-200 bg-slate-50 p-4 font-mono text-xs leading-relaxed text-slate-900 sm:text-sm">
                    {activeSessionResult.text}
                  </pre>
                </div>
              </div>
            )}
          </SurfaceCard>
        </section>
      )}

      {!hasSessionRecords && status === 'loading' && (
        <LoadingState label="Checking for analyzed notices..." rows={3} />
      )}

      {!hasSessionRecords && status === 'error' && (
        <ErrorState
          title="Unable to check analysis results"
          message={
            error ?? 'Could not reach the NoticeLens workspace service.'
          }
          onRetry={onRetry}
        />
      )}

      {status === 'ready' && !hasNotices && !hasSessionRecords && (
        <EmptyState
          icon={FileSearch}
          title="No notice analysis available yet"
          description="When a school notice is uploaded and extracted, its raw text and extraction quality details will appear on this page."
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
