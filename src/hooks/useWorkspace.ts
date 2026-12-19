import {useCallback, useEffect, useState} from 'react';
import type {AsyncStatus, WorkspaceResponse} from '../types/notice';

interface UseWorkspaceResult {
  status: AsyncStatus;
  data: WorkspaceResponse | null;
  error: string | null;
  reload: () => void;
}

export function useWorkspace(): UseWorkspaceResult {
  const [status, setStatus] = useState<AsyncStatus>('loading');
  const [data, setData] = useState<WorkspaceResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  const reload = useCallback(() => {
    setAttempt((prev) => prev + 1);
  }, []);

  useEffect(() => {
    const controller = new AbortController();

    async function fetchWorkspace() {
      setStatus('loading');
      setError(null);
      try {
        const response = await fetch('/api/workspace', {
          signal: controller.signal,
          headers: {Accept: 'application/json'},
        });
        if (!response.ok) {
          throw new Error(`Workspace request failed (${response.status})`);
        }
        const payload = (await response.json()) as WorkspaceResponse;
        setData(payload);
        setStatus('ready');
      } catch (err) {
        if (controller.signal.aborted) {
          return;
        }
        const message =
          err instanceof Error
            ? err.message
            : 'Unable to reach the NoticeLens workspace service.';
        setError(message);
        setStatus('error');
      }
    }

    void fetchWorkspace();
    return () => controller.abort();
  }, [attempt]);

  return {status, data, error, reload};
}
