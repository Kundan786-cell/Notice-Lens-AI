import type {
  ImageNoticeExtractionSuccessResponse,
  ImageOcrConfidenceBand,
  ImageOcrExtractionOutcome,
  NoticeExtractionErrorResponse,
  NoticeExtractionSuccessResponse,
  PublicExtractionErrorCode,
  SupportedImageNoticeFileType,
} from '../src/types/notice.ts';
import {
  ImageOcrError,
  type ImageOcrErrorCode,
  type ImageOcrHttpStatus,
} from './imageOcrErrors.ts';
import type {ImageOcrResult} from './imageOcrExtractor.ts';

export const OCR_CONFIDENCE_HIGH_MIN = 75;
export const OCR_CONFIDENCE_MEDIUM_MIN = 60;

export const OCR_CONFIDENCE_DISCLAIMER =
  'Confidence reflects character recognition certainty only and does not guarantee factual correctness.';

const DEFAULT_PARTIAL_WARNING =
  'Some text or table regions in the notice could not be reliably extracted. Please verify the result against the original image.';

const DEFAULT_LOW_CONFIDENCE_WARNING =
  'Text recognition confidence is low for this image. Please review the extracted text carefully against the original notice.';

const SUPPORTED_IMAGE_TYPES = new Set<SupportedImageNoticeFileType>([
  'jpeg',
  'png',
  'webp',
]);

const VALID_ORIENTATIONS = new Set<0 | 90 | 180 | 270>([0, 90, 180, 270]);

const INTERNAL_LEAK_PATTERN =
  /(\bworker\b|worker_threads|tesseract|traineddata|langpath|noticelens-ocr-lang-|node_modules|maxoldgenerationsize|maxyounggenerationsize|err_worker_|stack\b|\bat\s+[a-z0-9_$.]+\s*\(|(?:\/[a-z0-9._-]+){2,}|[a-z]:\\)/i;

export interface MappedExtractionError {
  httpStatus: ImageOcrHttpStatus;
  retryAfterSeconds?: number;
  body: NoticeExtractionErrorResponse;
}

export type MappedExtractionOutcome<
  TSuccess extends NoticeExtractionSuccessResponse = NoticeExtractionSuccessResponse,
> =
  | {
      ok: true;
      httpStatus: 200;
      body: TSuccess;
    }
  | ({ok: false} & MappedExtractionError);

export type MappedImageExtractionOutcome =
  MappedExtractionOutcome<ImageNoticeExtractionSuccessResponse>;

interface ErrorDescriptor {
  httpStatus: ImageOcrHttpStatus;
  code: PublicExtractionErrorCode;
  error: string;
  message: string;
  retryAfterSeconds?: number;
}

const IMAGE_OCR_ERROR_MAP: Record<ImageOcrErrorCode, ErrorDescriptor> = {
  DOCUMENT_NOT_FOUND: {
    httpStatus: 404,
    code: 'DOCUMENT_NOT_FOUND',
    error: 'Document Not Found',
    message: 'Uploaded document was not found or has expired.',
  },
  UNSUPPORTED_IMAGE_INPUT: {
    httpStatus: 400,
    code: 'UNSUPPORTED_DOCUMENT',
    error: 'Unsupported Document',
    message:
      'Image text extraction only supports valid JPEG, PNG, and WEBP images.',
  },
  MALFORMED_IMAGE: {
    httpStatus: 400,
    code: 'INVALID_REQUEST',
    error: 'Invalid Document',
    message:
      'The uploaded image file is corrupted, truncated, or cannot be decoded.',
  },
  OCR_ABORTED: {
    httpStatus: 400,
    code: 'INVALID_REQUEST',
    error: 'Extraction Cancelled',
    message: 'Image text extraction was cancelled before completion.',
  },
  DIMENSION_LIMIT_EXCEEDED: {
    httpStatus: 413,
    code: 'DOCUMENT_PROCESSING_LIMIT_OR_TIMEOUT',
    error: 'Document Complexity Exceeded',
    message:
      'Image dimensions exceed the maximum allowed size for text extraction.',
  },
  PIXEL_LIMIT_EXCEEDED: {
    httpStatus: 413,
    code: 'DOCUMENT_PROCESSING_LIMIT_OR_TIMEOUT',
    error: 'Document Complexity Exceeded',
    message:
      'Image resolution exceeds the maximum allowed limit for text extraction.',
  },
  OCR_OUTPUT_LIMIT_EXCEEDED: {
    httpStatus: 413,
    code: 'DOCUMENT_PROCESSING_LIMIT_OR_TIMEOUT',
    error: 'Output Limit Exceeded',
    message:
      'Extracted text exceeds the maximum allowed response size limit.',
  },
  OCR_TIMEOUT: {
    httpStatus: 413,
    code: 'DOCUMENT_PROCESSING_LIMIT_OR_TIMEOUT',
    error: 'Processing Timeout',
    message:
      'Image text extraction exceeded processing time limits and was stopped.',
  },
  WORKER_MEMORY_EXCEEDED: {
    httpStatus: 413,
    code: 'DOCUMENT_PROCESSING_LIMIT_OR_TIMEOUT',
    error: 'Document Complexity Exceeded',
    message:
      'The uploaded image exceeded safe memory limits during text extraction.',
  },
  EMPTY_OCR_OUTPUT: {
    httpStatus: 422,
    code: 'EMPTY_OR_UNREADABLE_DOCUMENT',
    error: 'Unreadable Document',
    message: 'No readable text could be extracted from the uploaded image.',
  },
  UNUSABLE_OCR_OUTPUT: {
    httpStatus: 422,
    code: 'EMPTY_OR_UNREADABLE_DOCUMENT',
    error: 'Unreadable Document',
    message:
      'Extracted image text had insufficient clarity or confidence to use reliably.',
  },
  OCR_CAPACITY_UNAVAILABLE: {
    httpStatus: 503,
    code: 'SERVICE_UNAVAILABLE',
    error: 'Service Busy',
    message:
      'Text extraction capacity is currently busy. Please try again shortly.',
    retryAfterSeconds: 5,
  },
  OCR_SERVICE_DISPOSED: {
    httpStatus: 503,
    code: 'SERVICE_UNAVAILABLE',
    error: 'Service Unavailable',
    message: 'Server is shutting down. Please retry shortly.',
    retryAfterSeconds: 5,
  },
  OCR_LANGUAGE_DATA_ERROR: {
    httpStatus: 500,
    code: 'INTERNAL_PROCESSING_ERROR',
    error: 'Internal Server Error',
    message:
      'Unable to extract text from the uploaded image due to an internal processing configuration error.',
  },
  INTERNAL_OCR_ERROR: {
    httpStatus: 500,
    code: 'INTERNAL_PROCESSING_ERROR',
    error: 'Internal Server Error',
    message:
      'Unable to extract text from the uploaded image due to an unexpected processing error.',
  },
};

const FALLBACK_INTERNAL_ERROR: ErrorDescriptor = {
  httpStatus: 500,
  code: 'INTERNAL_PROCESSING_ERROR',
  error: 'Internal Server Error',
  message:
    'Unable to extract text from the uploaded image due to an unexpected processing error.',
};

export function classifyOcrConfidenceBand(
  score: number,
): ImageOcrConfidenceBand {
  if (score >= OCR_CONFIDENCE_HIGH_MIN) {
    return 'high';
  }
  if (score >= OCR_CONFIDENCE_MEDIUM_MIN) {
    return 'medium';
  }
  return 'low';
}

function sanitizePublicWarning(
  rawWarning: unknown,
  fallbackWarning: string,
): string {
  if (typeof rawWarning !== 'string') {
    return fallbackWarning;
  }
  const normalized = rawWarning.replace(/\s+/g, ' ').trim();
  if (!normalized || normalized.length > 300) {
    return fallbackWarning;
  }
  if (INTERNAL_LEAK_PATTERN.test(normalized)) {
    return fallbackWarning;
  }
  return normalized;
}

function buildMappedError(
  descriptor: ErrorDescriptor,
  documentId?: string,
): MappedExtractionError {
  const safeDocumentId =
    typeof documentId === 'string' && documentId.trim().length > 0
      ? documentId.trim()
      : undefined;

  return {
    httpStatus: descriptor.httpStatus,
    ...(descriptor.retryAfterSeconds !== undefined
      ? {retryAfterSeconds: descriptor.retryAfterSeconds}
      : {}),
    body: {
      error: descriptor.error,
      code: descriptor.code,
      message: descriptor.message,
      ...(safeDocumentId ? {documentId: safeDocumentId} : {}),
    },
  };
}

/**
 * Maps internal ImageOcrError instances (or unknown errors) to sanitized,
 * frontend-safe HTTP status codes, public error codes, and messages.
 *
 * Canonical static messages are always used so raw exceptions, stack traces,
 * worker IDs, Tesseract internals, paths, or memory limits never leak.
 */
export function mapImageOcrErrorToResponse(
  err: unknown,
  documentId?: string,
): MappedExtractionError {
  if (err instanceof ImageOcrError) {
    const descriptor = Object.prototype.hasOwnProperty.call(
      IMAGE_OCR_ERROR_MAP,
      err.code,
    )
      ? IMAGE_OCR_ERROR_MAP[err.code]
      : FALLBACK_INTERNAL_ERROR;
    return buildMappedError(descriptor, documentId);
  }

  return buildMappedError(FALLBACK_INTERNAL_ERROR, documentId);
}

/**
 * Deterministically maps an ImageOcrResult into a frontend-safe extraction
 * response without inventing confidence scores, promoting partial/low-confidence
 * results to complete, or exposing internal worker/Tesseract fields.
 */
export function mapImageOcrResultToResponse(input: {
  documentId: string;
  result: ImageOcrResult;
}): MappedImageExtractionOutcome {
  if (
    !input ||
    typeof input.documentId !== 'string' ||
    input.documentId.trim().length === 0
  ) {
    return {
      ok: false,
      ...buildMappedError({
        httpStatus: 400,
        code: 'INVALID_REQUEST',
        error: 'Invalid Request',
        message: 'A valid document identifier is required for text extraction.',
      }),
    };
  }

  const documentId = input.documentId.trim();
  const result = input.result as Partial<ImageOcrResult> | null | undefined;

  if (!result || typeof result !== 'object') {
    return {
      ok: false,
      ...buildMappedError(FALLBACK_INTERNAL_ERROR, documentId),
    };
  }

  if (typeof result.text !== 'string' || result.text.trim().length === 0) {
    return {
      ok: false,
      ...buildMappedError(IMAGE_OCR_ERROR_MAP.EMPTY_OCR_OUTPUT, documentId),
    };
  }

  if (
    typeof result.confidence !== 'number' ||
    !Number.isFinite(result.confidence) ||
    result.confidence < 0 ||
    result.confidence > 100
  ) {
    return {
      ok: false,
      ...buildMappedError(FALLBACK_INTERNAL_ERROR, documentId),
    };
  }

  if (
    typeof result.inkCoverageRatio !== 'number' ||
    !Number.isFinite(result.inkCoverageRatio) ||
    result.inkCoverageRatio < 0 ||
    result.inkCoverageRatio > 1
  ) {
    return {
      ok: false,
      ...buildMappedError(FALLBACK_INTERNAL_ERROR, documentId),
    };
  }

  if (result.status !== 'extracted' && result.status !== 'partial') {
    return {
      ok: false,
      ...buildMappedError(FALLBACK_INTERNAL_ERROR, documentId),
    };
  }

  if (typeof result.isComplete !== 'boolean') {
    return {
      ok: false,
      ...buildMappedError(FALLBACK_INTERNAL_ERROR, documentId),
    };
  }

  if (
    !result.sourceType ||
    !SUPPORTED_IMAGE_TYPES.has(result.sourceType)
  ) {
    return {
      ok: false,
      ...buildMappedError(
        IMAGE_OCR_ERROR_MAP.UNSUPPORTED_IMAGE_INPUT,
        documentId,
      ),
    };
  }

  if (
    result.languageMode !== 'eng+hin' ||
    typeof result.width !== 'number' ||
    !Number.isFinite(result.width) ||
    result.width <= 0 ||
    typeof result.height !== 'number' ||
    !Number.isFinite(result.height) ||
    result.height <= 0 ||
    result.selectedOrientation === undefined ||
    !VALID_ORIENTATIONS.has(result.selectedOrientation) ||
    typeof result.durationMs !== 'number' ||
    !Number.isFinite(result.durationMs) ||
    result.durationMs < 0
  ) {
    return {
      ok: false,
      ...buildMappedError(FALLBACK_INTERNAL_ERROR, documentId),
    };
  }

  const confidenceScore = Number(result.confidence.toFixed(2));
  const confidenceBand = classifyOcrConfidenceBand(confidenceScore);
  const inkCoverageRatio = Number(result.inkCoverageRatio.toFixed(3));

  let extractionStatus: ImageOcrExtractionOutcome;
  let isComplete: boolean;
  let warning: string | undefined;

  if (confidenceScore < OCR_CONFIDENCE_MEDIUM_MIN) {
    extractionStatus = 'low_confidence';
    isComplete = false;
    warning = sanitizePublicWarning(
      result.completenessWarning,
      DEFAULT_LOW_CONFIDENCE_WARNING,
    );
    // Ensure a low-confidence result always surfaces an explicit low-confidence warning
    // rather than an unrelated or generic partial-coverage message.
    if (!/confidence|low/i.test(warning)) {
      warning = DEFAULT_LOW_CONFIDENCE_WARNING;
    }
  } else if (result.status === 'partial' || result.isComplete === false) {
    // Handles both valid partial results and contradictory (status vs isComplete) pairs safely.
    extractionStatus = 'partial';
    isComplete = false;
    warning = sanitizePublicWarning(
      result.completenessWarning,
      DEFAULT_PARTIAL_WARNING,
    );
  } else {
    extractionStatus = 'complete';
    isComplete = true;
    warning = undefined;
  }

  const body: ImageNoticeExtractionSuccessResponse = {
    documentId,
    sourceType: result.sourceType,
    pipeline: 'image_ocr',
    extractionStatus,
    isComplete,
    text: result.text,
    confidence: {
      score: confidenceScore,
      band: confidenceBand,
      disclaimer: OCR_CONFIDENCE_DISCLAIMER,
    },
    completeness: {
      isComplete,
      inkCoverageRatio,
    },
    ...(warning !== undefined ? {warning} : {}),
    sourceMetadata: {
      languageMode: 'eng+hin',
      width: Math.floor(result.width),
      height: Math.floor(result.height),
      selectedOrientation: result.selectedOrientation,
      orientationCorrected:
        typeof result.orientationFallbackUsed === 'boolean'
          ? result.orientationFallbackUsed || result.selectedOrientation !== 0
          : result.selectedOrientation !== 0,
      durationMs: Math.max(0, Math.floor(result.durationMs)),
    },
  };

  return {
    ok: true,
    httpStatus: 200,
    body,
  };
}
