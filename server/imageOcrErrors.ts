import {
  MAX_IMAGE_HEIGHT,
  MAX_IMAGE_PIXELS,
  MAX_IMAGE_WIDTH,
} from './validationErrors.ts';

export const MAX_CONCURRENT_OCR_JOBS = 1;
export const DEFAULT_OCR_TIMEOUT_MS = 25_000;
export const DEFAULT_OCR_INIT_TIMEOUT_MS = 10_000;
export const DEFAULT_OCR_MAX_DIMENSION_PX = 2_000;
export const DEFAULT_MAX_OCR_OUTPUT_CHARS = 100_000;
export const DEFAULT_MAX_ORIENTATION_CANDIDATES = 4;
export const DEFAULT_OCR_WORKER_OLD_GEN_MB = 384;
export const DEFAULT_OCR_WORKER_YOUNG_GEN_MB = 64;

export const OCR_MAX_IMAGE_WIDTH = MAX_IMAGE_WIDTH;
export const OCR_MAX_IMAGE_HEIGHT = MAX_IMAGE_HEIGHT;
export const OCR_MAX_IMAGE_PIXELS = MAX_IMAGE_PIXELS;

export type ImageOcrErrorCode =
  | 'DOCUMENT_NOT_FOUND'
  | 'UNSUPPORTED_IMAGE_INPUT'
  | 'MALFORMED_IMAGE'
  | 'DIMENSION_LIMIT_EXCEEDED'
  | 'PIXEL_LIMIT_EXCEEDED'
  | 'EMPTY_OCR_OUTPUT'
  | 'UNUSABLE_OCR_OUTPUT'
  | 'OCR_OUTPUT_LIMIT_EXCEEDED'
  | 'OCR_TIMEOUT'
  | 'OCR_ABORTED'
  | 'OCR_CAPACITY_UNAVAILABLE'
  | 'OCR_SERVICE_DISPOSED'
  | 'WORKER_MEMORY_EXCEEDED'
  | 'OCR_LANGUAGE_DATA_ERROR'
  | 'INTERNAL_OCR_ERROR';

export type ImageOcrHttpStatus = 400 | 404 | 413 | 422 | 500 | 503;

export class ImageOcrError extends Error {
  public readonly code: ImageOcrErrorCode;
  public readonly statusCode: ImageOcrHttpStatus;

  constructor(
    code: ImageOcrErrorCode,
    message: string,
    statusCode: ImageOcrHttpStatus,
  ) {
    super(message);
    this.name = 'ImageOcrError';
    this.code = code;
    this.statusCode = statusCode;
  }
}
