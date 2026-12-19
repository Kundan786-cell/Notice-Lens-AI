import type {NoticeAnalysisStatus, NoticeSummary} from '../types/notice';

export const NOTICE_STATUS_META: Record<
  NoticeAnalysisStatus,
  {label: string; srPrefix: string}
> = {
  processed: {
    label: 'Processed',
    srPrefix: 'Analysis status:',
  },
  pending: {
    label: 'Pending',
    srPrefix: 'Analysis status:',
  },
  error: {
    label: 'Error',
    srPrefix: 'Analysis status:',
  },
};

export function resolveNoticeStatus(
  notice: Pick<
    NoticeSummary,
    'status' | 'summary' | 'keyDates' | 'actionCount'
  >,
): NoticeAnalysisStatus {
  if (
    notice.status === 'processed' ||
    notice.status === 'pending' ||
    notice.status === 'error'
  ) {
    return notice.status;
  }

  const hasSummary = Boolean(notice.summary && notice.summary.trim().length > 0);
  const hasKeyDates = Boolean(notice.keyDates && notice.keyDates.length > 0);
  const hasActions = notice.actionCount > 0;

  return hasSummary || hasKeyDates || hasActions ? 'processed' : 'pending';
}
