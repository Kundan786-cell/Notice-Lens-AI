import type {SupportedNoticeFileType} from '../src/types/notice.ts';

export const MAX_PDF_PAGES = 30;
export const MAX_IMAGE_WIDTH = 10_000;
export const MAX_IMAGE_HEIGHT = 10_000;
export const MAX_IMAGE_PIXELS = 25_000_000; // 25 megapixels

export const DEFAULT_VALIDATION_TIMEOUT_MS = 5_000;
export const DEFAULT_MAX_CONCURRENT_VALIDATIONS = 3;
export const DEFAULT_WORKER_OLD_GEN_MB = 128;
export const DEFAULT_WORKER_YOUNG_GEN_MB = 32;

export type ValidationErrorCode =
  | 'MALFORMED_PDF'
  | 'ENCRYPTED_PDF'
  | 'PAGE_LIMIT_EXCEEDED'
  | 'MALFORMED_IMAGE'
  | 'DIMENSION_LIMIT_EXCEEDED'
  | 'PIXEL_LIMIT_EXCEEDED'
  | 'VALIDATION_TIMEOUT'
  | 'WORKER_MEMORY_EXCEEDED'
  | 'VALIDATION_CAPACITY_UNAVAILABLE'
  | 'VALIDATION_SERVICE_DISPOSED'
  | 'VALIDATION_ABORTED'
  | 'INTERNAL_VALIDATION_ERROR';

export type ValidationHttpStatus = 400 | 413 | 500 | 503;

export interface StructuralValidationMetadata {
  valid: true;
  fileType: SupportedNoticeFileType;
  pageCount?: number;
  width?: number;
  height?: number;
}

export interface StructuralLimits {
  maxPdfPages?: number;
  maxImageWidth?: number;
  maxImageHeight?: number;
  maxImagePixels?: number;
}

export class StructuralValidationError extends Error {
  public readonly code: ValidationErrorCode;
  public readonly statusCode: ValidationHttpStatus;

  constructor(
    code: ValidationErrorCode,
    message: string,
    statusCode: ValidationHttpStatus,
  ) {
    super(message);
    this.name = 'StructuralValidationError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

export class ValidationTimeoutError extends StructuralValidationError {
  constructor(
    message = 'Document validation exceeded processing time limits and was terminated.',
  ) {
    super('VALIDATION_TIMEOUT', message, 413);
    this.name = 'ValidationTimeoutError';
  }
}

export class ValidationCapacityError extends StructuralValidationError {
  constructor(
    message = 'Document validation capacity is currently busy. Please try again shortly.',
  ) {
    super('VALIDATION_CAPACITY_UNAVAILABLE', message, 503);
    this.name = 'ValidationCapacityError';
  }
}

export class ValidationServiceDisposedError extends StructuralValidationError {
  constructor(
    message = 'Server is shutting down and cannot validate new uploads.',
  ) {
    super('VALIDATION_SERVICE_DISPOSED', message, 503);
    this.name = 'ValidationServiceDisposedError';
  }
}
