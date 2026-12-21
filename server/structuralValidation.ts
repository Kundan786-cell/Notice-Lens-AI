import {Worker, type ResourceLimits} from 'node:worker_threads';
import type {SupportedNoticeFileType} from '../src/types/notice.ts';
import type {
  WorkerValidationRequest,
  WorkerValidationResponse,
} from './structuralValidationWorker.ts';
import {
  DEFAULT_MAX_CONCURRENT_VALIDATIONS,
  DEFAULT_VALIDATION_TIMEOUT_MS,
  DEFAULT_WORKER_OLD_GEN_MB,
  DEFAULT_WORKER_YOUNG_GEN_MB,
  StructuralValidationError,
  ValidationCapacityError,
  ValidationServiceDisposedError,
  ValidationTimeoutError,
  type StructuralLimits,
  type StructuralValidationMetadata,
} from './validationErrors.ts';

export interface StructuralValidationServiceOptions {
  maxConcurrentValidations?: number;
  timeoutMs?: number;
  limits?: StructuralLimits;
  workerResourceLimits?: ResourceLimits;
  workerScriptUrl?: URL;
}

export interface ValidateDocumentInput {
  fileType: SupportedNoticeFileType;
  buffer: Buffer | Uint8Array;
  signal?: AbortSignal;
}

interface ActiveTask {
  worker: Worker;
  cancel: (err: Error) => void;
}

const DEFAULT_WORKER_SCRIPT_URL = new URL(
  import.meta.url.endsWith('.ts')
    ? './structuralValidationWorker.ts'
    : './structuralValidationWorker.js',
  import.meta.url,
);

/**
 * Isolated worker-pool structural validation service.
 *
 * Each validation executes inside a Node worker_threads isolate with bounded
 * V8 heap resourceLimits and a hard timeout that calls worker.terminate() to
 * interrupt synchronous CPU-intensive parsing or decompression loops.
 *
 * Idle workers are reused up to maxConcurrentValidations for low latency,
 * while timed-out, aborted, or errored workers are terminated and discarded.
 */
export class StructuralValidationService {
  private readonly maxConcurrentValidations: number;
  private readonly timeoutMs: number;
  private readonly limits: StructuralLimits;
  private readonly workerResourceLimits: ResourceLimits;
  private readonly workerScriptUrl: URL;
  private readonly idleWorkers: Worker[] = [];
  private readonly activeTasks = new Set<ActiveTask>();
  private nextRequestId = 1;
  private disposed = false;

  constructor(options: StructuralValidationServiceOptions = {}) {
    this.maxConcurrentValidations = Math.max(
      1,
      Math.floor(
        options.maxConcurrentValidations ?? DEFAULT_MAX_CONCURRENT_VALIDATIONS,
      ),
    );
    this.timeoutMs = Math.max(
      10,
      Math.floor(options.timeoutMs ?? DEFAULT_VALIDATION_TIMEOUT_MS),
    );
    this.limits = options.limits ?? {};
    this.workerResourceLimits = options.workerResourceLimits ?? {
      maxOldGenerationSizeMb: DEFAULT_WORKER_OLD_GEN_MB,
      maxYoungGenerationSizeMb: DEFAULT_WORKER_YOUNG_GEN_MB,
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
      maxConcurrent: this.maxConcurrentValidations,
    };
  }

  private createWorker(): Worker {
    const worker = new Worker(this.workerScriptUrl, {
      resourceLimits: this.workerResourceLimits,
    });
    worker.unref();
    return worker;
  }

  private acquireWorker(): Worker {
    const existing = this.idleWorkers.pop();
    if (existing) {
      return existing;
    }
    return this.createWorker();
  }

  private releaseIdleWorker(worker: Worker): void {
    if (this.disposed || this.idleWorkers.length >= this.maxConcurrentValidations) {
      void worker.terminate();
      return;
    }
    this.idleWorkers.push(worker);
  }

  public async validate(
    input: ValidateDocumentInput,
  ): Promise<StructuralValidationMetadata> {
    if (this.disposed) {
      throw new ValidationServiceDisposedError();
    }

    if (input.signal?.aborted) {
      throw new StructuralValidationError(
        'VALIDATION_ABORTED',
        'Upload request was cancelled before validation started.',
        400,
      );
    }

    if (this.activeTasks.size >= this.maxConcurrentValidations) {
      throw new ValidationCapacityError();
    }

    const worker = this.acquireWorker();
    const requestId = this.nextRequestId++;

    // Create an isolated copy whose ArrayBuffer can be transferred into the
    // Worker without detaching the caller's Buffer or shared Node Buffer pools.
    const transferableBytes = new Uint8Array(input.buffer.byteLength);
    transferableBytes.set(input.buffer);

    return new Promise<StructuralValidationMetadata>((resolve, reject) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | null = null;

      const cleanupListeners = () => {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        worker.off('message', onMessage);
        worker.off('error', onError);
        worker.off('exit', onExit);
        if (input.signal) {
          input.signal.removeEventListener('abort', onAbort);
        }
        this.activeTasks.delete(task);
      };

      const finishWithTermination = (err: Error) => {
        if (settled) {
          return;
        }
        settled = true;
        cleanupListeners();
        void worker.terminate();
        reject(err);
      };

      const task: ActiveTask = {
        worker,
        cancel: finishWithTermination,
      };
      this.activeTasks.add(task);

      const onMessage = (msg: WorkerValidationResponse) => {
        if (settled || msg.id !== requestId) {
          return;
        }
        settled = true;
        cleanupListeners();
        this.releaseIdleWorker(worker);

        if (msg.ok) {
          resolve(msg.result);
          return;
        }
        reject(
          new StructuralValidationError(
            msg.error.code,
            msg.error.message,
            msg.error.statusCode,
          ),
        );
      };

      const onError = (err: Error & {code?: string}) => {
        if (err?.code === 'ERR_WORKER_OUT_OF_MEMORY') {
          finishWithTermination(
            new StructuralValidationError(
              'WORKER_MEMORY_EXCEEDED',
              'Document exceeded safe memory limits during validation.',
              413,
            ),
          );
          return;
        }
        finishWithTermination(
          new StructuralValidationError(
            'INTERNAL_VALIDATION_ERROR',
            'Unable to validate the uploaded document due to an unexpected server error.',
            500,
          ),
        );
      };

      const onExit = (code: number) => {
        if (settled) {
          return;
        }
        if (this.disposed) {
          finishWithTermination(new ValidationServiceDisposedError());
          return;
        }
        finishWithTermination(
          new StructuralValidationError(
            'INTERNAL_VALIDATION_ERROR',
            `Document validation worker exited unexpectedly (code ${code}).`,
            500,
          ),
        );
      };

      const onAbort = () => {
        finishWithTermination(
          new StructuralValidationError(
            'VALIDATION_ABORTED',
            'Upload request was cancelled during validation.',
            400,
          ),
        );
      };

      worker.on('message', onMessage);
      worker.on('error', onError);
      worker.on('exit', onExit);
      if (input.signal) {
        input.signal.addEventListener('abort', onAbort, {once: true});
      }

      timer = setTimeout(() => {
        finishWithTermination(new ValidationTimeoutError());
      }, this.timeoutMs);
      timer.unref();

      const request: WorkerValidationRequest = {
        id: requestId,
        fileType: input.fileType,
        bytes: transferableBytes,
        limits: this.limits,
      };

      try {
        worker.postMessage(request, [transferableBytes.buffer]);
      } catch {
        finishWithTermination(
          new StructuralValidationError(
            'INTERNAL_VALIDATION_ERROR',
            'Unable to dispatch document for validation.',
            500,
          ),
        );
      }
    });
  }

  public async dispose(): Promise<void> {
    if (this.disposed) {
      return;
    }
    this.disposed = true;

    const terminations: Promise<number>[] = [];

    for (const task of Array.from(this.activeTasks)) {
      task.cancel(new ValidationServiceDisposedError());
      terminations.push(task.worker.terminate());
    }

    while (this.idleWorkers.length > 0) {
      const worker = this.idleWorkers.pop();
      if (worker) {
        terminations.push(worker.terminate());
      }
    }

    await Promise.allSettled(terminations);
  }
}
