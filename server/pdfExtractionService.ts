import {Worker, type ResourceLimits} from 'node:worker_threads';
import type {
  WorkerPdfExtractionRequest,
  WorkerPdfExtractionResponse,
} from './pdfExtractionWorker.ts';
import {
  DEFAULT_PDF_EXTRACTION_TIMEOUT_MS,
  MAX_PDF_EXTRACTION_PAGES,
  PdfExtractionError,
  type ExtractPdfTextOptions,
  type PdfExtractionResult,
} from './pdfTextExtractor.ts';
import type {TempDocumentStore} from './tempDocumentStore.ts';

export const DEFAULT_MAX_CONCURRENT_PDF_EXTRACTIONS = 2;
export const DEFAULT_EXTRACTION_WORKER_OLD_GEN_MB = 256;
export const DEFAULT_EXTRACTION_WORKER_YOUNG_GEN_MB = 32;

export interface PdfExtractionServiceOptions {
  maxConcurrentExtractions?: number;
  timeoutMs?: number;
  maxPages?: number;
  minNativeTextChars?: number;
  workerResourceLimits?: ResourceLimits;
  workerScriptUrl?: URL;
}

interface ActiveExtractionTask {
  worker: Worker;
  cancel: (err: Error) => Promise<void>;
}

const DEFAULT_WORKER_SCRIPT_URL = new URL(
  import.meta.url.endsWith('.ts')
    ? './pdfExtractionWorker.ts'
    : './pdfExtractionWorker.js',
  import.meta.url,
);

/**
 * Worker-isolated native PDF text extraction service.
 *
 * Executes PDF.js parsing and text extraction inside bounded worker_threads
 * isolates with V8 heap limits, hard worker.terminate() timeout enforcement,
 * and zero disk writes while keeping caller/TempDocumentStore buffers intact.
 */
export class PdfExtractionService {
  private readonly maxConcurrentExtractions: number;
  private readonly timeoutMs: number;
  private readonly maxPages: number;
  private readonly minNativeTextChars?: number;
  private readonly workerResourceLimits: ResourceLimits;
  private readonly workerScriptUrl: URL;
  private readonly idleWorkers: Worker[] = [];
  private readonly idleWorkerCleanup = new Map<Worker, () => void>();
  private readonly activeTasks = new Set<ActiveExtractionTask>();
  private readonly exitedWorkers = new WeakSet<Worker>();
  private readonly workerExitPromises = new WeakMap<Worker, Promise<void>>();
  private readonly terminatingIdleWorkers = new Set<Worker>();
  private readonly pendingIdleTerminations = new Set<Promise<void>>();
  private nextRequestId = 1;
  private disposed = false;
  private disposePromise: Promise<void> | null = null;

  constructor(options: PdfExtractionServiceOptions = {}) {
    this.maxConcurrentExtractions = Math.max(
      1,
      Math.floor(
        options.maxConcurrentExtractions ??
          DEFAULT_MAX_CONCURRENT_PDF_EXTRACTIONS,
      ),
    );
    this.timeoutMs = Math.max(
      10,
      Math.floor(options.timeoutMs ?? DEFAULT_PDF_EXTRACTION_TIMEOUT_MS),
    );
    this.maxPages = Math.max(
      1,
      Math.floor(options.maxPages ?? MAX_PDF_EXTRACTION_PAGES),
    );
    this.minNativeTextChars = options.minNativeTextChars;
    this.workerResourceLimits = options.workerResourceLimits ?? {
      maxOldGenerationSizeMb: DEFAULT_EXTRACTION_WORKER_OLD_GEN_MB,
      maxYoungGenerationSizeMb: DEFAULT_EXTRACTION_WORKER_YOUNG_GEN_MB,
      stackSizeMb: 4,
    };
    this.workerScriptUrl = options.workerScriptUrl ?? DEFAULT_WORKER_SCRIPT_URL;
  }

  public isDisposed(): boolean {
    return this.disposed;
  }

  public getStats(): {active: number; idle: number; maxConcurrent: number} {
    return {
      active: this.activeTasks.size,
      idle: this.idleWorkers.length,
      maxConcurrent: this.maxConcurrentExtractions,
    };
  }

  protected createWorker(): Worker {
    const worker = new Worker(this.workerScriptUrl, {
      resourceLimits: this.workerResourceLimits,
    });
    worker.unref();
    return worker;
  }

  private detachIdleListeners(worker: Worker): void {
    const cleanup = this.idleWorkerCleanup.get(worker);
    if (cleanup) {
      cleanup();
      this.idleWorkerCleanup.delete(worker);
    }
  }

  private hasWorkerExited(worker: Worker): boolean {
    return this.exitedWorkers.has(worker) || worker.threadId === -1;
  }

  private observeWorkerExit(worker: Worker): Promise<void> {
    const existing = this.workerExitPromises.get(worker);
    if (existing) {
      return existing;
    }

    if (this.hasWorkerExited(worker)) {
      const resolved = Promise.resolve();
      this.workerExitPromises.set(worker, resolved);
      return resolved;
    }

    const exitPromise = new Promise<void>((resolve) => {
      const onExited = () => {
        this.exitedWorkers.add(worker);
        worker.off('exit', onExited);
        resolve();
      };
      worker.once('exit', onExited);
      if (this.hasWorkerExited(worker)) {
        onExited();
      }
    });

    this.workerExitPromises.set(worker, exitPromise);
    return exitPromise;
  }

  /**
   * Issues worker.terminate() and treats confirmed worker exit (threadId === -1
   * or an observed 'exit' event) as the decisive condition for cleanup.
   *
   * - If terminate() resolves early while the worker is alive, cleanup waits for exit.
   * - If terminate() rejects, throws synchronously, or never settles, rejections are
   *   handled safely and cleanup completes as soon as actual exit is confirmed.
   * - If neither exit nor termination occurs, cleanup stays pending so the worker
   *   remains tracked and active capacity cannot be exceeded.
   */
  private confirmWorkerTermination(worker: Worker): Promise<void> {
    this.detachIdleListeners(worker);
    const exitPromise = this.observeWorkerExit(worker);

    let onContainmentError: (() => void) | null = null;
    if (!this.hasWorkerExited(worker)) {
      worker.ref();
      onContainmentError = () => {};
      worker.on('error', onContainmentError);
      void exitPromise.then(() => {
        if (onContainmentError) {
          worker.off('error', onContainmentError);
          onContainmentError = null;
        }
      });
    }

    try {
      Promise.resolve(worker.terminate()).catch(() => {});
    } catch {
      // Actual worker exit observed by exitPromise remains decisive.
    }

    return exitPromise;
  }

  private terminateIdleWorker(worker: Worker): Promise<void> {
    this.detachIdleListeners(worker);
    if (this.hasWorkerExited(worker)) {
      return Promise.resolve();
    }
    this.terminatingIdleWorkers.add(worker);
    const termination = this.confirmWorkerTermination(worker).finally(() => {
      this.terminatingIdleWorkers.delete(worker);
      this.pendingIdleTerminations.delete(termination);
    });
    this.pendingIdleTerminations.add(termination);
    return termination;
  }

  private acquireWorker(): Worker {
    while (this.idleWorkers.length > 0) {
      const existing = this.idleWorkers.pop()!;
      this.detachIdleListeners(existing);
      if (!this.hasWorkerExited(existing)) {
        this.observeWorkerExit(existing);
        existing.ref();
        return existing;
      }
    }
    const created = this.createWorker();
    this.observeWorkerExit(created);
    created.ref();
    return created;
  }

  private releaseIdleWorker(worker: Worker): void {
    if (
      this.disposed ||
      this.hasWorkerExited(worker) ||
      this.idleWorkers.length >= this.maxConcurrentExtractions
    ) {
      void this.terminateIdleWorker(worker);
      return;
    }

    worker.unref();

    const onIdleExit = () => {
      const idx = this.idleWorkers.indexOf(worker);
      if (idx !== -1) {
        this.idleWorkers.splice(idx, 1);
      }
      this.detachIdleListeners(worker);
    };

    const onIdleError = () => {
      onIdleExit();
      void this.terminateIdleWorker(worker);
    };

    worker.once('exit', onIdleExit);
    worker.once('error', onIdleError);
    this.idleWorkerCleanup.set(worker, () => {
      worker.off('exit', onIdleExit);
      worker.off('error', onIdleError);
    });
    this.idleWorkers.push(worker);
  }

  public async extractFromBuffer(
    buffer: Buffer | Uint8Array,
    options: ExtractPdfTextOptions = {},
  ): Promise<PdfExtractionResult> {
    if (this.disposed) {
      throw new PdfExtractionError(
        'EXTRACTION_SERVICE_DISPOSED',
        'PDF extraction service is shutting down.',
        503,
      );
    }

    if (options.signal?.aborted) {
      throw new PdfExtractionError(
        'EXTRACTION_ABORTED',
        'PDF text extraction was cancelled before starting.',
        400,
      );
    }

    if (this.activeTasks.size >= this.maxConcurrentExtractions) {
      throw new PdfExtractionError(
        'EXTRACTION_CAPACITY_UNAVAILABLE',
        'PDF extraction capacity is currently busy. Please try again shortly.',
        503,
      );
    }

    const worker = this.acquireWorker();
    const requestId = this.nextRequestId++;
    const effectiveTimeoutMs = Math.max(
      10,
      Math.floor(options.timeoutMs ?? this.timeoutMs),
    );

    // Copy into a dedicated Uint8Array so transferring to the worker thread
    // leaves the caller's original in-memory Buffer untouched.
    const transferableBytes = new Uint8Array(buffer.byteLength);
    transferableBytes.set(buffer);

    return new Promise<PdfExtractionResult>((resolve, reject) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      let terminationPromise: Promise<void> | null = null;

      const detachTaskListeners = () => {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        worker.off('message', onMessage);
        worker.off('error', onError);
        worker.off('exit', onExit);
        if (options.signal) {
          options.signal.removeEventListener('abort', onAbort);
        }
      };

      const terminateAndReleaseSlot = (): Promise<void> => {
        if (!terminationPromise) {
          terminationPromise = this.confirmWorkerTermination(worker).finally(
            () => {
              this.activeTasks.delete(task);
            },
          );
        }
        return terminationPromise;
      };

      const finishWithTermination = (err: Error): Promise<void> => {
        if (settled) {
          return terminationPromise ?? Promise.resolve();
        }
        settled = true;
        detachTaskListeners();
        return terminateAndReleaseSlot().then(() => {
          reject(err);
        });
      };

      const task: ActiveExtractionTask = {
        worker,
        cancel: finishWithTermination,
      };
      this.activeTasks.add(task);

      const onMessage = (msg: WorkerPdfExtractionResponse) => {
        if (settled || msg.id !== requestId) {
          return;
        }
        settled = true;
        detachTaskListeners();
        this.activeTasks.delete(task);
        this.releaseIdleWorker(worker);

        if (msg.ok) {
          resolve(msg.result);
          return;
        }
        reject(
          new PdfExtractionError(
            msg.error.code,
            msg.error.message,
            msg.error.statusCode,
          ),
        );
      };

      const onError = (err: Error & {code?: string}) => {
        if (err?.code === 'ERR_WORKER_OUT_OF_MEMORY') {
          void finishWithTermination(
            new PdfExtractionError(
              'WORKER_MEMORY_EXCEEDED',
              'PDF document exceeded safe memory limits during text extraction.',
              413,
            ),
          );
          return;
        }
        void finishWithTermination(
          new PdfExtractionError(
            'INTERNAL_EXTRACTION_ERROR',
            'Unable to extract text from the PDF document due to an unexpected worker error.',
            500,
          ),
        );
      };

      const onExit = (code: number) => {
        if (settled) {
          return;
        }
        if (this.disposed) {
          void finishWithTermination(
            new PdfExtractionError(
              'EXTRACTION_SERVICE_DISPOSED',
              'PDF extraction service is shutting down.',
              503,
            ),
          );
          return;
        }
        void finishWithTermination(
          new PdfExtractionError(
            'INTERNAL_EXTRACTION_ERROR',
            `PDF extraction worker exited unexpectedly (code ${code}).`,
            500,
          ),
        );
      };

      const onAbort = () => {
        void finishWithTermination(
          new PdfExtractionError(
            'EXTRACTION_ABORTED',
            'PDF text extraction was cancelled during processing.',
            400,
          ),
        );
      };

      worker.on('message', onMessage);
      worker.on('error', onError);
      worker.on('exit', onExit);
      if (options.signal) {
        options.signal.addEventListener('abort', onAbort, {once: true});
      }

      timer = setTimeout(() => {
        void finishWithTermination(
          new PdfExtractionError(
            'EXTRACTION_TIMEOUT',
            'PDF text extraction exceeded processing time limits and was terminated.',
            413,
          ),
        );
      }, effectiveTimeoutMs);
      timer.unref();

      const workerOptions: Omit<ExtractPdfTextOptions, 'signal'> = {
        maxPages: options.maxPages ?? this.maxPages,
        timeoutMs: effectiveTimeoutMs,
        ...(options.minNativeTextChars !== undefined ||
        this.minNativeTextChars !== undefined
          ? {
              minNativeTextChars:
                options.minNativeTextChars ?? this.minNativeTextChars,
            }
          : {}),
      };

      const request: WorkerPdfExtractionRequest = {
        id: requestId,
        bytes: transferableBytes,
        options: workerOptions,
      };

      try {
        worker.postMessage(request, [transferableBytes.buffer]);
      } catch {
        void finishWithTermination(
          new PdfExtractionError(
            'INTERNAL_EXTRACTION_ERROR',
            'Unable to dispatch PDF document for text extraction.',
            500,
          ),
        );
      }
    });
  }

  /**
   * Extracts native text from a temporarily stored document while keeping the
   * original buffer intact in TempDocumentStore (for downstream OCR if needed).
   */
  public async extractFromTempStore(
    tempStore: TempDocumentStore,
    documentId: string,
    options: ExtractPdfTextOptions = {},
  ): Promise<PdfExtractionResult> {
    if (this.disposed) {
      throw new PdfExtractionError(
        'EXTRACTION_SERVICE_DISPOSED',
        'PDF extraction service is shutting down.',
        503,
      );
    }

    const stored = tempStore.getInternal(documentId);
    if (!stored) {
      throw new PdfExtractionError(
        'DOCUMENT_NOT_FOUND',
        'Uploaded document was not found or has expired.',
        404,
      );
    }

    if (stored.fileType !== 'pdf') {
      throw new PdfExtractionError(
        'UNSUPPORTED_DOCUMENT_TYPE',
        'Native PDF text extraction only supports PDF documents.',
        400,
      );
    }

    return this.extractFromBuffer(stored.buffer, options);
  }

  public dispose(): Promise<void> {
    if (!this.disposePromise) {
      this.disposed = true;
      const cleanups: Promise<unknown>[] = [];

      for (const task of Array.from(this.activeTasks)) {
        cleanups.push(
          task.cancel(
            new PdfExtractionError(
              'EXTRACTION_SERVICE_DISPOSED',
              'PDF extraction service is shutting down.',
              503,
            ),
          ),
        );
      }

      while (this.idleWorkers.length > 0) {
        const worker = this.idleWorkers.pop();
        if (worker) {
          cleanups.push(this.terminateIdleWorker(worker));
        }
      }

      for (const pending of Array.from(this.pendingIdleTerminations)) {
        cleanups.push(pending);
      }

      this.disposePromise = Promise.allSettled(cleanups).then(() => undefined);
    }
    return this.disposePromise;
  }
}
