import {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import type {SessionNoticeExtractionRecord} from '../types/notice';
import {
  createNoticeExtractionController,
  getRemainingRetrySeconds,
  type NoticeExtractionFileInput,
  type NoticeExtractionSessionState,
} from '../utils/noticeExtraction';

export interface UseNoticeExtractionResult extends NoticeExtractionSessionState {
  activeRecord: SessionNoticeExtractionRecord | null;
  nowMs: number;
  startUploadAndExtract: (input: NoticeExtractionFileInput) => Promise<void>;
  retryExtraction: (recordId?: string) => Promise<void>;
  cancel: () => void;
  clearActive: () => void;
  selectRecord: (recordId: string) => void;
}

const INITIAL_STATE: NoticeExtractionSessionState = {
  records: [],
  activeRecordId: null,
  phase: 'idle',
  uploadError: null,
  isBusy: false,
};

/**
 * In-memory session hook for NoticeLens AI upload-to-extraction state.
 * Must be mounted above page routing (in App.tsx) so navigating between
 * /upload and /analysis never cancels active work or discards results.
 * Never persists extracted text to localStorage, sessionStorage, or IndexedDB.
 */
export function useNoticeExtraction(): UseNoticeExtractionResult {
  const [sessionState, setSessionState] =
    useState<NoticeExtractionSessionState>(INITIAL_STATE);
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const controllerRef = useRef<ReturnType<
    typeof createNoticeExtractionController
  > | null>(null);

  useEffect(() => {
    const controller = createNoticeExtractionController({
      onStateChange: (next) => {
        setSessionState(next);
        setNowMs(Date.now());
      },
    });
    controllerRef.current = controller;

    return () => {
      controller.dispose();
      if (controllerRef.current === controller) {
        controllerRef.current = null;
      }
    };
  }, []);

  const hasActiveCooldown = useMemo(() => {
    const now = nowMs;
    const uploadCooldown =
      typeof sessionState.uploadError?.retryAvailableAt === 'number' &&
      sessionState.uploadError.retryAvailableAt > now;
    if (uploadCooldown) {
      return true;
    }
    return sessionState.records.some(
      (record) => getRemainingRetrySeconds(record, now) > 0,
    );
  }, [nowMs, sessionState.records, sessionState.uploadError]);

  useEffect(() => {
    if (!hasActiveCooldown) {
      return;
    }
    const timer = setInterval(() => {
      setNowMs(Date.now());
    }, 1000);
    return () => clearInterval(timer);
  }, [hasActiveCooldown]);

  const startUploadAndExtract = useCallback(
    async (input: NoticeExtractionFileInput) => {
      await controllerRef.current?.startUploadAndExtract(input);
    },
    [],
  );

  const retryExtraction = useCallback(async (recordId?: string) => {
    await controllerRef.current?.retryExtraction(recordId);
  }, []);

  const cancel = useCallback(() => {
    controllerRef.current?.cancel();
  }, []);

  const clearActive = useCallback(() => {
    controllerRef.current?.clearActive();
  }, []);

  const selectRecord = useCallback((recordId: string) => {
    controllerRef.current?.selectRecord(recordId);
  }, []);

  const activeRecord = useMemo(() => {
    if (!sessionState.activeRecordId) {
      return null;
    }
    return (
      sessionState.records.find(
        (record) => record.id === sessionState.activeRecordId,
      ) ?? null
    );
  }, [sessionState.activeRecordId, sessionState.records]);

  return {
    ...sessionState,
    activeRecord,
    nowMs,
    startUploadAndExtract,
    retryExtraction,
    cancel,
    clearActive,
    selectRecord,
  };
}
