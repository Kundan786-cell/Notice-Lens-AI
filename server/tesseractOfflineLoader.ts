import fs from 'node:fs/promises';
import {createRequire} from 'node:module';
import os from 'node:os';
import path from 'node:path';
import {createWorker, OEM, type Worker as TesseractWorker} from 'tesseract.js';
import {DEFAULT_OCR_INIT_TIMEOUT_MS, ImageOcrError} from './imageOcrErrors.ts';
import {OCR_LANGUAGE_MODE} from './imageOcrScoring.ts';

const require = createRequire(import.meta.url);

export interface OfflineTrainedDataPaths {
  engGzPath: string;
  hinGzPath: string;
}

export interface OfflineTrainedDataHandle {
  langPath: string;
  cleanup: () => Promise<void>;
}

export interface CreateOfflineWorkerOptions {
  initTimeoutMs?: number;
  initCleanupGraceMs?: number;
  workerExitTimeoutMs?: number;
  trainedDataPaths?: OfflineTrainedDataPaths;
  preparedLangPath?: string;
  signal?: AbortSignal;
  workerFactory?: typeof createWorker;
}

const DEFAULT_WORKER_EXIT_TIMEOUT_MS = 5_000;
const DEFAULT_INIT_CLEANUP_GRACE_MS = 5_000;
const ERROR_HANDLER_CLEANUP_GRACE_MS = 50;

/**
 * Resolves the locally installed `4.0.0_best_int` English and Hindi traineddata
 * files shipped inside `@tesseract.js-data/eng` and `@tesseract.js-data/hin`.
 */
export function resolveLocalTrainedDataPaths(): OfflineTrainedDataPaths {
  try {
    const engPkgDir = path.dirname(
      require.resolve('@tesseract.js-data/eng/package.json'),
    );
    const hinPkgDir = path.dirname(
      require.resolve('@tesseract.js-data/hin/package.json'),
    );
    return {
      engGzPath: path.join(engPkgDir, '4.0.0_best_int', 'eng.traineddata.gz'),
      hinGzPath: path.join(hinPkgDir, '4.0.0_best_int', 'hin.traineddata.gz'),
    };
  } catch {
    throw new ImageOcrError(
      'OCR_LANGUAGE_DATA_ERROR',
      'Required offline OCR language packages are not available.',
      500,
    );
  }
}

/**
 * Creates an ephemeral temporary directory with symlinks to both `eng.traineddata.gz`
 * and `hin.traineddata.gz` so Tesseract.js 7 can load `eng+hin` offline from a
 * single `langPath` without network access or package modification.
 */
export async function prepareOfflineTrainedDataDir(
  paths: OfflineTrainedDataPaths = resolveLocalTrainedDataPaths(),
): Promise<OfflineTrainedDataHandle> {
  try {
    await Promise.all([
      fs.access(paths.engGzPath),
      fs.access(paths.hinGzPath),
    ]);
  } catch {
    throw new ImageOcrError(
      'OCR_LANGUAGE_DATA_ERROR',
      'Local English or Hindi OCR traineddata file is missing.',
      500,
    );
  }

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'noticelens-ocr-lang-'));
  let cleanupPromise: Promise<void> | null = null;

  const cleanup = (): Promise<void> => {
    if (!cleanupPromise) {
      cleanupPromise = fs
        .rm(tmpDir, {recursive: true, force: true})
        .catch(() => {});
    }
    return cleanupPromise;
  };

  try {
    const engLink = path.join(tmpDir, 'eng.traineddata.gz');
    const hinLink = path.join(tmpDir, 'hin.traineddata.gz');
    await Promise.all([
      fs.symlink(paths.engGzPath, engLink),
      fs.symlink(paths.hinGzPath, hinLink),
    ]);
    return {langPath: tmpDir, cleanup};
  } catch {
    await cleanup();
    throw new ImageOcrError(
      'OCR_LANGUAGE_DATA_ERROR',
      'Unable to prepare temporary offline OCR language directory.',
      500,
    );
  }
}

interface InternalNodeWorkerLike {
  exitCode?: number | null;
  once?: (event: 'exit', listener: (code: number) => void) => unknown;
  off?: (event: 'exit', listener: (code: number) => void) => unknown;
}

const pendingWorkerTerminations = new WeakMap<object, Promise<void>>();

/**
 * Tesseract.js `worker.terminate()` calls Node `Worker.terminate()` without
 * returning or awaiting its Promise, leaving the underlying Worker thread and
 * MessagePort open briefly after `worker.terminate()` resolves. Attaching an
 * `'exit'` listener before calling `terminate()` guarantees deterministic shutdown.
 */
export async function terminateTesseractWorkerDeterministically(
  tesseractWorker: TesseractWorker | null | undefined,
  exitTimeoutMs = DEFAULT_WORKER_EXIT_TIMEOUT_MS,
  unrefGuardTimer = false,
): Promise<void> {
  if (!tesseractWorker) {
    return;
  }

  const existing = pendingWorkerTerminations.get(tesseractWorker);
  if (existing) {
    return existing;
  }

  const boundedExitWaitMs = Math.max(
    10,
    Math.floor(exitTimeoutMs ?? DEFAULT_WORKER_EXIT_TIMEOUT_MS),
  );

  const terminationPromise = (async () => {
    const rawWorker = (
      tesseractWorker as unknown as {worker?: InternalNodeWorkerLike | null}
    ).worker;

    let exitPromise: Promise<void> | null = null;
    if (
      rawWorker &&
      typeof rawWorker.once === 'function' &&
      (rawWorker.exitCode === undefined || rawWorker.exitCode === null)
    ) {
      exitPromise = new Promise<void>((resolve) => {
        let done = false;
        const finish = () => {
          if (done) {
            return;
          }
          done = true;
          clearTimeout(guard);
          if (typeof rawWorker.off === 'function') {
            rawWorker.off('exit', finish);
          }
          resolve();
        };
        const guard = setTimeout(finish, boundedExitWaitMs);
        if (unrefGuardTimer) {
          guard.unref();
        }
        rawWorker.once?.('exit', finish);
      });
    }

    await tesseractWorker.terminate().catch(() => {});
    if (exitPromise) {
      await exitPromise;
    }
  })();

  pendingWorkerTerminations.set(tesseractWorker, terminationPromise);
  return terminationPromise;
}

/**
 * Initializes a single offline Tesseract.js worker configured for `eng+hin`
 * with `cacheMethod: 'none'`, no CDN downloads, and bounded init timeout.
 *
 * When `preparedLangPath` is not provided by a parent supervisor, this loader
 * owns the temporary symlink directory and deletes it only AFTER initialization
 * succeeds or any in-flight worker has been deterministically terminated so
 * abort/timeout cannot trigger ENOENT inside `tesseract.js` and orphan a worker.
 */
export async function createOfflineTesseractWorker(
  options: CreateOfflineWorkerOptions = {},
): Promise<TesseractWorker> {
  if (options.signal?.aborted) {
    throw new ImageOcrError(
      'OCR_ABORTED',
      'Image OCR initialization was cancelled before starting.',
      400,
    );
  }

  const initTimeoutMs = Math.max(
    10,
    Math.floor(options.initTimeoutMs ?? DEFAULT_OCR_INIT_TIMEOUT_MS),
  );
  const workerFactory = options.workerFactory ?? createWorker;

  let ownedHandle: OfflineTrainedDataHandle | null = null;
  let langPath: string;

  if (options.preparedLangPath) {
    try {
      await Promise.all([
        fs.access(path.join(options.preparedLangPath, 'eng.traineddata.gz')),
        fs.access(path.join(options.preparedLangPath, 'hin.traineddata.gz')),
      ]);
      langPath = options.preparedLangPath;
    } catch {
      throw new ImageOcrError(
        'OCR_LANGUAGE_DATA_ERROR',
        'Prepared offline OCR language directory is missing required traineddata.',
        500,
      );
    }
  } else {
    ownedHandle = await prepareOfflineTrainedDataDir(options.trainedDataPaths);
    if (options.signal?.aborted) {
      await ownedHandle.cleanup().catch(() => {});
      throw new ImageOcrError(
        'OCR_ABORTED',
        'Image OCR initialization was cancelled before worker startup.',
        400,
      );
    }
    langPath = ownedHandle.langPath;
  }

  let settled = false;
  let errorHandlerFired = false;
  let onErrorHandlerHook: (() => void) | null = null;
  let rejectInit!: (err: Error) => void;
  const failureRace = new Promise<never>((_, reject) => {
    rejectInit = reject;
  });

  const settleFailureOnce = (err: Error) => {
    if (settled) {
      return;
    }
    settled = true;
    rejectInit(err);
  };

  const onAbort = () => {
    settleFailureOnce(
      new ImageOcrError(
        'OCR_ABORTED',
        'Image OCR initialization was cancelled during setup.',
        400,
      ),
    );
  };
  if (options.signal) {
    options.signal.addEventListener('abort', onAbort, {once: true});
  }

  const timer = setTimeout(() => {
    settleFailureOnce(
      new ImageOcrError(
        'OCR_TIMEOUT',
        'OCR engine initialization exceeded time limits and was terminated.',
        413,
      ),
    );
  }, initTimeoutMs);

  let workerPromise: Promise<TesseractWorker> | null = null;

  try {
    // Work around tesseract.js@7.0.0 bug where loadLanguage/initialize failures
    // do not reject createWorker() unless rejected via errorHandler.
    workerPromise = workerFactory(OCR_LANGUAGE_MODE, OEM.LSTM_ONLY, {
      langPath,
      cacheMethod: 'none',
      gzip: true,
      workerBlobURL: false,
      errorHandler: () => {
        errorHandlerFired = true;
        onErrorHandlerHook?.();
        settleFailureOnce(
          new ImageOcrError(
            'OCR_LANGUAGE_DATA_ERROR',
            'Offline OCR engine failed to initialize local language models.',
            500,
          ),
        );
      },
    });

    const worker = await Promise.race([workerPromise, failureRace]);
    settled = true;
    clearTimeout(timer);
    if (options.signal) {
      options.signal.removeEventListener('abort', onAbort);
    }
    if (ownedHandle) {
      // Traineddata is now held inside WASM Emscripten FS; remove temp symlinks immediately.
      await ownedHandle.cleanup();
    }
    return worker;
  } catch (err) {
    settled = true;
    clearTimeout(timer);
    if (options.signal) {
      options.signal.removeEventListener('abort', onAbort);
    }

    if (workerPromise) {
      // Separate Phase 1 (bounded wait for workerPromise settlement) from Phase 2
      // (awaiting deterministic worker exit). Once a worker instance has resolved,
      // never treat the init grace deadline as proof of termination.
      let resolvedLateWorker: TesseractWorker | null = null;
      let phase1TimedOut = false;
      const initOutcome = workerPromise.then(
        (lateWorker) => {
          resolvedLateWorker = lateWorker;
          return 'resolved' as const;
        },
        () => 'rejected' as const,
      );

      // Attach late termination unconditionally so even a worker resolving after
      // the bounded init-wait deadline is deterministically stopped and awaited.
      const ensureLateWorkerTerminated = initOutcome.then((status) => {
        if (status === 'resolved' && resolvedLateWorker) {
          return terminateTesseractWorkerDeterministically(
            resolvedLateWorker,
            options.workerExitTimeoutMs,
            phase1TimedOut,
          );
        }
        return undefined;
      });
      ensureLateWorkerTerminated.catch(() => {});

      const baseInitGraceMs = Math.max(
        10,
        Math.floor(options.initCleanupGraceMs ?? DEFAULT_INIT_CLEANUP_GRACE_MS),
      );

      const phase1Outcome = await new Promise<'settled' | 'deadline'>((resolve) => {
        let phase1Done = false;
        let deadlineTimer: ReturnType<typeof setTimeout> | null = null;
        let errorGraceTimer: ReturnType<typeof setTimeout> | null = null;

        const finishPhase1 = (result: 'settled' | 'deadline') => {
          if (phase1Done) {
            return;
          }
          phase1Done = true;
          if (result === 'deadline') {
            phase1TimedOut = true;
          }
          if (deadlineTimer) {
            clearTimeout(deadlineTimer);
            deadlineTimer = null;
          }
          if (errorGraceTimer) {
            clearTimeout(errorGraceTimer);
            errorGraceTimer = null;
          }
          resolve(result);
        };

        void initOutcome.then(() => finishPhase1('settled'));

        deadlineTimer = setTimeout(() => finishPhase1('deadline'), baseInitGraceMs);

        const scheduleErrorGrace = () => {
          if (!phase1Done && !errorGraceTimer) {
            errorGraceTimer = setTimeout(
              () => finishPhase1('deadline'),
              Math.min(baseInitGraceMs, ERROR_HANDLER_CLEANUP_GRACE_MS),
            );
          }
        };

        if (errorHandlerFired) {
          scheduleErrorGrace();
        } else {
          onErrorHandlerHook = scheduleErrorGrace;
        }
      });
      onErrorHandlerHook = null;

      if (phase1Outcome === 'settled' && resolvedLateWorker) {
        await ensureLateWorkerTerminated;
      }
    }

    if (ownedHandle) {
      await ownedHandle.cleanup().catch(() => {});
    }

    if (err instanceof ImageOcrError) {
      throw err;
    }
    throw new ImageOcrError(
      'OCR_LANGUAGE_DATA_ERROR',
      'Unable to initialize the offline OCR engine.',
      500,
    );
  }
}
