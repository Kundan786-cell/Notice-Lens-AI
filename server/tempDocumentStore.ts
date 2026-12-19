import crypto from 'node:crypto';
import type {SupportedNoticeFileType} from '../src/types/notice.ts';

export const DEFAULT_TEMP_TTL_MS = 15 * 60 * 1000; // 15 minutes
export const DEFAULT_MAX_TEMP_DOCUMENTS = 50;
export const DEFAULT_MAX_TEMP_TOTAL_BYTES = 100 * 1024 * 1024; // 100 MB
const DEFAULT_CLEANUP_INTERVAL_MS = 60 * 1000;

export interface StoredNoticeDocument {
  readonly id: string;
  readonly fileType: SupportedNoticeFileType;
  readonly mimeType: string;
  readonly sizeBytes: number;
  readonly buffer: Buffer;
  readonly createdAt: number;
  readonly expiresAt: number;
}

export interface SaveNoticeDocumentInput {
  fileType: SupportedNoticeFileType;
  mimeType: string;
  buffer: Buffer;
  /**
   * When true, the caller guarantees exclusive ownership of `buffer` and will
   * not retain or mutate it after calling save(), avoiding an extra Buffer copy.
   */
  takeOwnership?: boolean;
}

export interface SaveNoticeDocumentResult {
  id: string;
  fileType: SupportedNoticeFileType;
  mimeType: string;
  sizeBytes: number;
  createdAt: number;
  expiresAt: number;
  ttlSeconds: number;
}

export interface TempDocumentStoreOptions {
  ttlMs?: number;
  maxEntries?: number;
  maxTotalBytes?: number;
  cleanupIntervalMs?: number;
  now?: () => number;
}

export class TempStoreCapacityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TempStoreCapacityError';
  }
}

export class TempStoreDisposedError extends Error {
  constructor(
    message = 'Temporary document store has been disposed and cannot accept new uploads.',
  ) {
    super(message);
    this.name = 'TempStoreDisposedError';
  }
}

/**
 * In-memory temporary storage for uploaded notice buffers awaiting OCR/AI processing.
 * Note: Entries expire after 15 minutes by default and are lost on server restart.
 * Deployment constraint: Process-local RAM requires a single application instance;
 * horizontal scaling or scale-to-zero requires moving to shared temporary storage.
 */
export class TempDocumentStore {
  private readonly entries = new Map<string, StoredNoticeDocument>();
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly maxTotalBytes: number;
  private readonly now: () => number;
  private totalBytes = 0;
  private disposed = false;
  private cleanupTimer: ReturnType<typeof setInterval> | null = null;

  constructor(options: TempDocumentStoreOptions = {}) {
    this.ttlMs = options.ttlMs ?? DEFAULT_TEMP_TTL_MS;
    this.maxEntries = options.maxEntries ?? DEFAULT_MAX_TEMP_DOCUMENTS;
    this.maxTotalBytes = options.maxTotalBytes ?? DEFAULT_MAX_TEMP_TOTAL_BYTES;
    this.now = options.now ?? (() => Date.now());

    const intervalMs = options.cleanupIntervalMs ?? DEFAULT_CLEANUP_INTERVAL_MS;
    if (intervalMs > 0) {
      this.cleanupTimer = setInterval(() => {
        this.purgeExpired();
      }, intervalMs);
      this.cleanupTimer.unref();
    }
  }

  public isDisposed(): boolean {
    return this.disposed;
  }

  public purgeExpired(): number {
    if (this.disposed) {
      return 0;
    }
    const currentTime = this.now();
    let removed = 0;
    for (const [id, entry] of this.entries.entries()) {
      if (entry.expiresAt <= currentTime) {
        this.entries.delete(id);
        this.totalBytes = Math.max(0, this.totalBytes - entry.sizeBytes);
        removed += 1;
      }
    }
    return removed;
  }

  public save(input: SaveNoticeDocumentInput): SaveNoticeDocumentResult {
    if (this.disposed) {
      throw new TempStoreDisposedError();
    }
    this.purgeExpired();

    const sizeBytes = input.buffer.byteLength;
    if (this.entries.size >= this.maxEntries) {
      throw new TempStoreCapacityError(
        'Temporary upload queue is full. Please try again in a few minutes.',
      );
    }

    if (this.totalBytes + sizeBytes > this.maxTotalBytes) {
      throw new TempStoreCapacityError(
        'Temporary storage memory limit reached. Please try again in a few minutes.',
      );
    }

    const id = `doc_${crypto.randomBytes(18).toString('base64url')}`;
    const createdAt = this.now();
    const expiresAt = createdAt + this.ttlMs;
    const ownedBuffer = input.takeOwnership
      ? input.buffer
      : Buffer.from(input.buffer);

    const record: StoredNoticeDocument = Object.freeze({
      id,
      fileType: input.fileType,
      mimeType: input.mimeType,
      sizeBytes,
      buffer: ownedBuffer,
      createdAt,
      expiresAt,
    });

    this.entries.set(id, record);
    this.totalBytes += sizeBytes;

    return {
      id,
      fileType: record.fileType,
      mimeType: record.mimeType,
      sizeBytes: record.sizeBytes,
      createdAt: record.createdAt,
      expiresAt: record.expiresAt,
      ttlSeconds: Math.round(this.ttlMs / 1000),
    };
  }

  /**
   * Internal server-only accessor for upcoming OCR / AI processing pipelines.
   * Never expose raw buffers directly through public API responses.
   */
  public getInternal(id: string): StoredNoticeDocument | null {
    if (this.disposed) {
      return null;
    }
    this.purgeExpired();
    const entry = this.entries.get(id);
    if (!entry) {
      return null;
    }
    return entry;
  }

  public delete(id: string): boolean {
    if (this.disposed) {
      return false;
    }
    const entry = this.entries.get(id);
    if (!entry) {
      return false;
    }
    this.entries.delete(id);
    this.totalBytes = Math.max(0, this.totalBytes - entry.sizeBytes);
    return true;
  }

  public getStats(): {count: number; totalBytes: number} {
    this.purgeExpired();
    return {
      count: this.entries.size,
      totalBytes: this.totalBytes,
    };
  }

  public dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer);
      this.cleanupTimer = null;
    }
    this.entries.clear();
    this.totalBytes = 0;
  }
}
