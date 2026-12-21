import {Worker, type ResourceLimits} from 'node:worker_threads';
import {
  DEFAULT_MAX_OCR_OUTPUT_CHARS,
  DEFAULT_MAX_ORIENTATION_CANDIDATES,
  DEFAULT_OCR_MAX_DIMENSION_PX,
  DEFAULT_OCR_TIMEOUT_MS,
  DEFAULT_OCR_WORKER_OLD_GEN_MB,
  DEFAULT_OCR_WORKER_YOUNG_GEN_MB,
  ImageOcrError,
  MAX_CONCURRENT_OCR_JOBS,
  OCR_MAX_IMAGE_HEIGHT,
  OCR_MAX_IMAGE_PIXELS,
  OCR_MAX_IMAGE_WIDTH,
} from './imageOcrErrors.ts';
import type {
  ExtractImageTextOptions,
  ImageOcrResult,
} from './imageOcrExtractor.ts';
import type {
  WorkerImageOcrRequest,
  WorkerImageOcrResponse,
} from './imageOcrWorker.ts';
import type {TempDocumentStore} from './tempDocumentStore.ts';
import {
  prepareOfflineTrainedDataDir,
  type OfflineTrainedDataHandle,
} from './tesseractOfflineLoader.ts';

export interface ImageOcrServiceOptions {
  timeoutMs?: number;
  maxDimensionPx?: number;
  maxOutputChars?: number;
  maxOrientationCandidates?: number;
  maxWidth?: number;
  maxHeight?: number;
  maxPixels?: number;
  workerResourceLimits?: ResourceLimits;
  workerScriptUrl?: URL;
}

interface ActiveOcrTask {
  cancel: (err: Error) => Promise<void>;
}

const DEFAULT_OCR_WORKER_SCRIPT_URL = new URL(
  import.meta.url.endsWith('.ts')
    ? './imageOcrWorker.ts'
    : './imageOcrWorker.js',
  import.meta.url,
);

/**
 * Bounded offline image OCR service.
 *
 * Enforces strictly 1 active OCR job at a time (no unbounded queues or retries),
 * owns the ephemeral offline language symlink directory in the parent process,
 * runs Sharp + Tesseract inside an isolated outer `worker_threads` worker with
 * V8 heap limits and hard timeout enforcement, and awaits outer worker termination
 * plus temp-directory cleanup before releasing the concurrency slot.
 */
export class ImageOcrService {
  private readonly maxConcurrentJobs = MAX_CONCURRENT_OCR_JOBS;
  private readonly timeoutMs: number;
  private readonly maxDimensionPx: number;
  private readonly maxOutputChars: number;
  private readonly maxOrientationCandidates: number;
  private readonly maxWidth: number;
  private readonly maxHeight: number;
  private readonly maxPixels: number;
  private readonly workerResourceLimits: ResourceLimits;
  private readonly workerScriptUrl: URL;
  private readonly activeTasks = new Set<ActiveOcrTask>();
  private nextRequestId = 1;
  private disposed = false;
  private disposePromise: Promise<void> | null = null;

  constructor(options: ImageOcrServiceOptions = {}) {
    this.timeoutMs = Math.max(
      10,
      Math.floor(options.timeoutMs ?? DEFAULT_OCR_TIMEOUT_MS),
    );
    this.maxDimensionPx = Math.max(
      64,
      Math.floor(options.maxDimensionPx ?? DEFAULT_OCR_MAX_DIMENSION_PX),
    );
    this.maxOutputChars = Math.max(
      100,
      Math.floor(options.maxOutputChars ?? DEFAULT_MAX_OCR_OUTPUT_CHARS),
    );
    this.maxOrientationCandidates = Math.min(
      4,
      Math.max(
        1,
        Math.floor(
          options.maxOrientationCandidates ?? DEFAULT_MAX_ORIENTATION_CANDIDATES,
        ),
      ),
    );
    this.maxWidth = Math.max(1, Math.floor(options.maxWidth ?? OCR_MAX_IMAGE_WIDTH));
    this.maxHeight = Math.max(1, Math.floor(options.maxHeight ?? OCR_MAX_IMAGE_HEIGHT));
    this.maxPixels = Math.max(1, Math.floor(options.maxPixels ?? OCR_MAX_IMAGE_PIXELS));
    this.workerResourceLimits = options.workerResourceLimits ?? {
      maxOldGenerationSizeMb: DEFAULT_OCR_WORKER_OLD_GEN_MB,
      maxYoungGenerationSizeMb: DEFAULT_OCR_WORKER_YOUNG_GEN_MB,
      stackSizeMb: 4,
    };
    this.workerScriptUrl = options.workerScriptUrl ?? DEFAULT_OCR_WORKER_SCRIPT_URL;
  }

  public isDisposed(): boolean {
    return this.disposed;
  }

  public getStats(): {active: number; maxConcurrent: number} {
    return {
      active: this.activeTasks.size,
      maxConcurrent: this.maxConcurrentJobs,
    };
  }

  private spawnOuterWorker(): Worker {
    return new Worker(this.workerScriptUrl, {
      resourceLimits: this.workerResourceLimits,
    });
  }

  public async extractFromBuffer(
    buffer: Buffer | Uint8Array,
    options: Omit<
      ExtractImageTextOptions,
      'workerLoaderOptions' | 'preparedLangPath'
    > = {},
  ): Promise<ImageOcrResult> {
    if (this.disposed) {
      throw new ImageOcrError(
        'OCR_SERVICE_DISPOSED',
        'Image OCR service is shutting down.',
        503,
      );
    }

    if (options.signal?.aborted) {
      throw new ImageOcrError(
        'OCR_ABORTED',
        'Image OCR extraction was cancelled before starting.',
        400,
      );
    }

    if (this.activeTasks.size >= this.maxConcurrentJobs) {
      throw new ImageOcrError(
        'OCR_CAPACITY_UNAVAILABLE',
        'Image OCR capacity is currently busy. Please try again shortly.',
        503,
      );
    }

    const effectiveTimeoutMs = Math.max(
      10,
      Math.floor(options.timeoutMs ?? this.timeoutMs),
    );
    const requestId = this.nextRequestId++;

    // Transfer an isolated copy so caller buffers (e.g. TempDocumentStore) remain untouched.
    const transferableBytes = new Uint8Array(buffer.byteLength);
    transferableBytes.set(buffer);

    return new Promise<ImageOcrResult>((resolve, reject) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      let worker: Worker | null = null;
      let langHandle: OfflineTrainedDataHandle | null = null;
      let langHandlePromise: Promise<OfflineTrainedDataHandle> | null = null;
      let cleanupPromise: Promise<void> | null = null;

      const onMessage = (msg: WorkerImageOcrResponse) => {
        if (settled || msg.id !== requestId) {
          return;
        }
        settled = true;
        if (msg.ok) {
          void terminateAndSettle(() => resolve(msg.result));
          return;
        }
        void terminateAndSettle(() =>
          reject(
            new ImageOcrError(
              msg.error.code,
              msg.error.message,
              msg.error.statusCode,
            ),
          ),
        );
      };

      const onError = (err: Error & {code?: string}) => {
        if (err?.code === 'ERR_WORKER_OUT_OF_MEMORY') {
          void finishWithError(
            new ImageOcrError(
              'WORKER_MEMORY_EXCEEDED',
              'Image exceeded safe memory limits during OCR processing.',
              413,
            ),
          );
          return;
        }
        void finishWithError(
          new ImageOcrError(
            'INTERNAL_OCR_ERROR',
            'Unable to extract text from the uploaded image due to an unexpected worker error.',
            500,
          ),
        );
      };

      const onExit = (code: number) => {
        if (settled) {
          return;
        }
        if (this.disposed) {
          void finishWithError(
            new ImageOcrError(
              'OCR_SERVICE_DISPOSED',
              'Image OCR service is shutting down.',
              503,
            ),
          );
          return;
        }
        void finishWithError(
          new ImageOcrError(
            'INTERNAL_OCR_ERROR',
            `Image OCR worker exited unexpectedly (code ${code}).`,
            500,
          ),
        );
      };

      const onAbort = () => {
        void finishWithError(
          new ImageOcrError(
            'OCR_ABORTED',
            'Image OCR extraction was cancelled during processing.',
            400,
          ),
        );
      };

      const detachListeners = () => {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        if (worker) {
          worker.off('message', onMessage);
          worker.off('error', onError);
          worker.off('exit', onExit);
        }
        if (options.signal) {
          options.signal.removeEventListener('abort', onAbort);
        }
      };

      const terminateAndSettle = (fn?: () => void): Promise<void> => {
        detachListeners();
        if (!cleanupPromise) {
          const workerToStop = worker;
          const pendingHandle = langHandlePromise;
          cleanupPromise = (async () => {
            if (workerToStop) {
              await workerToStop.terminate().catch(() => {});
            }
            const handleToClean =
              langHandle ?? (pendingHandle ? await pendingHandle.catch(() => null) : null);
            if (handleToClean) {
              await handleToClean.cleanup().catch(() => {});
            }
            this.activeTasks.delete(task);
          })();
        }
        if (fn) {
          return cleanupPromise.then(fn, fn);
        }
        return cleanupPromise;
      };

      const finishWithError = (err: Error): Promise<void> => {
        if (settled) {
          return cleanupPromise ?? Promise.resolve();
        }
        settled = true;
        return terminateAndSettle(() => reject(err));
      };

      // Reserve the single concurrency slot synchronously BEFORE any await.
      const task: ActiveOcrTask = {
        cancel: finishWithError,
      };
      this.activeTasks.add(task);

      if (options.signal) {
        options.signal.addEventListener('abort', onAbort, {once: true});
      }

      timer = setTimeout(() => {
        void finishWithError(
          new ImageOcrError(
            'OCR_TIMEOUT',
            'Image OCR extraction exceeded processing time limits and was terminated.',
            413,
          ),
        );
      }, effectiveTimeoutMs);
      timer.unref();

      void (async () => {
        try {
          langHandlePromise = prepareOfflineTrainedDataDir();
          const createdHandle = await langHandlePromise;
          if (settled || this.disposed || options.signal?.aborted) {
            await createdHandle.cleanup().catch(() => {});
            if (!settled) {
              await finishWithError(
                this.disposed
                  ? new ImageOcrError(
                      'OCR_SERVICE_DISPOSED',
                      'Image OCR service is shutting down.',
                      503,
                    )
                  : new ImageOcrError(
                      'OCR_ABORTED',
                      'Image OCR extraction was cancelled during processing.',
                      400,
                    ),
              );
            }
            return;
          }
          langHandle = createdHandle;

          const spawnedWorker = this.spawnOuterWorker();
          if (settled || this.disposed || options.signal?.aborted) {
            await spawnedWorker.terminate().catch(() => {});
            await createdHandle.cleanup().catch(() => {});
            if (!settled) {
              await finishWithError(
                this.disposed
                  ? new ImageOcrError(
                      'OCR_SERVICE_DISPOSED',
                      'Image OCR service is shutting down.',
                      503,
                    )
                  : new ImageOcrError(
                      'OCR_ABORTED',
                      'Image OCR extraction was cancelled during processing.',
                      400,
                    ),
              );
            }
            return;
          }
          worker = spawnedWorker;

          worker.on('message', onMessage);
          worker.on('error', onError);
          worker.on('exit', onExit);

          const workerOptions: NonNullable<WorkerImageOcrRequest['options']> = {
            ...(options.expectedType ? {expectedType: options.expectedType} : {}),
            maxWidth: options.maxWidth ?? this.maxWidth,
            maxHeight: options.maxHeight ?? this.maxHeight,
            maxPixels: options.maxPixels ?? this.maxPixels,
            maxDimensionPx: options.maxDimensionPx ?? this.maxDimensionPx,
            maxOutputChars: options.maxOutputChars ?? this.maxOutputChars,
            maxOrientationCandidates:
              options.maxOrientationCandidates ?? this.maxOrientationCandidates,
            timeoutMs: effectiveTimeoutMs,
            ...(options.initTimeoutMs !== undefined
              ? {initTimeoutMs: options.initTimeoutMs}
              : {}),
            ...(options.psmMode !== undefined ? {psmMode: options.psmMode} : {}),
          };

          const request: WorkerImageOcrRequest = {
            id: requestId,
            bytes: transferableBytes,
            preparedLangPath: createdHandle.langPath,
            options: workerOptions,
          };

          worker.postMessage(request, [transferableBytes.buffer]);
        } catch (err) {
          if (err instanceof ImageOcrError) {
            await finishWithError(err);
            return;
          }
          await finishWithError(
            new ImageOcrError(
              'INTERNAL_OCR_ERROR',
              'Unable to dispatch image for OCR processing.',
              500,
            ),
          );
        }
      })();
    });
  }

  public async extractFromTempStore(
    tempStore: TempDocumentStore,
    documentId: string,
    options: Omit<
      ExtractImageTextOptions,
      'workerLoaderOptions' | 'expectedType' | 'preparedLangPath'
    > = {},
  ): Promise<ImageOcrResult> {
    if (this.disposed) {
      throw new ImageOcrError(
        'OCR_SERVICE_DISPOSED',
        'Image OCR service is shutting down.',
        503,
      );
    }

    const stored = tempStore.getInternal(documentId);
    if (!stored) {
      throw new ImageOcrError(
        'DOCUMENT_NOT_FOUND',
        'Uploaded document was not found or has expired.',
        404,
      );
    }

    if (stored.fileType === 'pdf') {
      throw new ImageOcrError(
        'UNSUPPORTED_IMAGE_INPUT',
        'Image OCR only supports JPEG, PNG, and WEBP image documents.',
        400,
      );
    }

    return this.extractFromBuffer(stored.buffer, {
      ...options,
      expectedType: stored.fileType,
    });
  }

  public dispose(): Promise<void> {
    if (!this.disposePromise) {
      this.disposed = true;
      const cleanups: Promise<void>[] = [];
      for (const task of Array.from(this.activeTasks)) {
        cleanups.push(
          task.cancel(
            new ImageOcrError(
              'OCR_SERVICE_DISPOSED',
              'Image OCR service is shutting down.',
              503,
            ),
          ),
        );
      }
      this.disposePromise = Promise.allSettled(cleanups).then(() => undefined);
    }
    return this.disposePromise;
  }
}
