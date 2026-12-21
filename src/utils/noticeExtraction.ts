import type {
  ImageNoticeExtractionSuccessResponse,
  ImageOcrConfidenceBand,
  NoticeExtractionSuccessResponse,
  NoticeStructureInfo,
  NoticeExtractionPhase,
  NoticeExtractionFailureInfo,
  PdfNoticeExtractionSuccessResponse,
  PdfPageTraceabilityStatus,
  PdfPageTraceabilitySummary,
  PublicExtractionErrorCode,
  SessionNoticeExtractionRecord,
  SupportedImageNoticeFileType,
  SupportedNoticeFileType,
  UploadNoticeResponse,
} from '../types/notice';

export const MAX_SESSION_EXTRACTIONS = 10;
export const DEFAULT_BUSY_RETRY_AFTER_SECONDS = 5;
export const DEFAULT_RATE_LIMIT_RETRY_AFTER_SECONDS = 10;
export const MIN_RETRY_AFTER_SECONDS = 1;
export const MAX_RETRY_AFTER_SECONDS = 300;

const SUPPORTED_FILE_TYPES = new Set<SupportedNoticeFileType>([
  'pdf',
  'jpeg',
  'png',
  'webp',
]);

const SUPPORTED_IMAGE_TYPES = new Set<SupportedImageNoticeFileType>([
  'jpeg',
  'png',
  'webp',
]);

const VALID_CONFIDENCE_BANDS = new Set<ImageOcrConfidenceBand>([
  'high',
  'medium',
  'low',
]);

const VALID_ORIENTATIONS = new Set<0 | 90 | 180 | 270>([0, 90, 180, 270]);

const VALID_PDF_PAGE_STATUSES = new Set<PdfPageTraceabilityStatus>([
  'native_text',
  'non_native_or_blank_text',
  'blank',
]);

const KNOWN_PUBLIC_ERROR_CODES = new Set<PublicExtractionErrorCode>([
  'INVALID_REQUEST',
  'UNSUPPORTED_DOCUMENT',
  'DOCUMENT_NOT_FOUND',
  'EMPTY_OR_UNREADABLE_DOCUMENT',
  'DOCUMENT_PROCESSING_LIMIT_OR_TIMEOUT',
  'SERVICE_UNAVAILABLE',
  'INTERNAL_PROCESSING_ERROR',
]);

const EXTRACTION_OUTCOME_LABELS: Record<NoticeExtractionPhase, string> = {
  idle: 'Ready',
  uploading: 'Uploading',
  extracting: 'Extracting',
  complete: 'Complete',
  partial: 'Partial',
  low_confidence: 'Low Confidence',
  cancelled: 'Cancelled',
  error: 'Failed',
};

export function getExtractionOutcomeLabel(
  phase: NoticeExtractionPhase,
): string {
  return EXTRACTION_OUTCOME_LABELS[phase];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function sanitizePublicMessage(value: unknown, fallback: string): string {
  if (typeof value !== 'string') {
    return fallback;
  }
  const normalized = value.replace(/\s+/g, ' ').trim();
  if (!normalized || normalized.length > 300) {
    return fallback;
  }
  return normalized;
}

export function parseRetryAfterSeconds(
  headerValue: string | null | undefined,
  fallbackSeconds?: number,
): number | undefined {
  if (typeof headerValue !== 'string' || headerValue.trim().length === 0) {
    return fallbackSeconds;
  }
  const trimmed = headerValue.trim();

  if (/^\d+$/.test(trimmed)) {
    const parsed = Number.parseInt(trimmed, 10);
    if (Number.isFinite(parsed) && parsed >= 0) {
      return Math.min(
        MAX_RETRY_AFTER_SECONDS,
        Math.max(MIN_RETRY_AFTER_SECONDS, parsed),
      );
    }
  }

  const parsedDate = Date.parse(trimmed);
  if (Number.isFinite(parsedDate)) {
    const deltaSeconds = Math.ceil((parsedDate - Date.now()) / 1000);
    if (deltaSeconds > 0) {
      return Math.min(MAX_RETRY_AFTER_SECONDS, deltaSeconds);
    }
    return MIN_RETRY_AFTER_SECONDS;
  }

  return fallbackSeconds;
}

export function isDocumentExpired(
  expiresAt: string | null | undefined,
  nowMs = Date.now(),
): boolean {
  if (!isNonEmptyString(expiresAt)) {
    return true;
  }
  const expiresMs = Date.parse(expiresAt);
  if (!Number.isFinite(expiresMs)) {
    return true;
  }
  return nowMs >= expiresMs;
}

function validateStructureInfo(
  value: unknown,
): NoticeStructureInfo | undefined | null {
  if (value === undefined) {
    return undefined;
  }
  if (!isPlainObject(value)) {
    return null;
  }
  const structure: NoticeStructureInfo = {};
  if (value.pageCount !== undefined) {
    if (
      typeof value.pageCount !== 'number' ||
      !Number.isInteger(value.pageCount) ||
      value.pageCount < 1
    ) {
      return null;
    }
    structure.pageCount = value.pageCount;
  }
  if (value.width !== undefined) {
    if (
      typeof value.width !== 'number' ||
      !Number.isFinite(value.width) ||
      value.width <= 0
    ) {
      return null;
    }
    structure.width = Math.floor(value.width);
  }
  if (value.height !== undefined) {
    if (
      typeof value.height !== 'number' ||
      !Number.isFinite(value.height) ||
      value.height <= 0
    ) {
      return null;
    }
    structure.height = Math.floor(value.height);
  }
  return structure;
}

export function validateUploadNoticeResponse(
  payload: unknown,
): UploadNoticeResponse | null {
  if (!isPlainObject(payload)) {
    return null;
  }
  if (
    !isNonEmptyString(payload.documentId) ||
    typeof payload.fileType !== 'string' ||
    !SUPPORTED_FILE_TYPES.has(payload.fileType as SupportedNoticeFileType) ||
    !isNonEmptyString(payload.mimeType) ||
    typeof payload.sizeBytes !== 'number' ||
    !Number.isFinite(payload.sizeBytes) ||
    payload.sizeBytes < 0 ||
    !isNonEmptyString(payload.expiresAt) ||
    !Number.isFinite(Date.parse(payload.expiresAt)) ||
    typeof payload.ttlSeconds !== 'number' ||
    !Number.isFinite(payload.ttlSeconds) ||
    payload.ttlSeconds <= 0 ||
    typeof payload.message !== 'string'
  ) {
    return null;
  }

  const structure = validateStructureInfo(payload.structure);
  if (structure === null) {
    return null;
  }

  return {
    documentId: payload.documentId.trim(),
    fileType: payload.fileType as SupportedNoticeFileType,
    mimeType: payload.mimeType,
    sizeBytes: payload.sizeBytes,
    expiresAt: payload.expiresAt,
    ttlSeconds: payload.ttlSeconds,
    ...(structure !== undefined ? {structure} : {}),
    message: payload.message,
  };
}

function isValidPageNumberList(
  value: unknown,
  pageCount: number,
): value is number[] {
  if (!Array.isArray(value)) {
    return false;
  }
  const seen = new Set<number>();
  for (const item of value) {
    if (
      typeof item !== 'number' ||
      !Number.isInteger(item) ||
      item < 1 ||
      item > pageCount ||
      seen.has(item)
    ) {
      return false;
    }
    seen.add(item);
  }
  return true;
}

function validateImageExtractionResponse(
  payload: Record<string, unknown>,
): ImageNoticeExtractionSuccessResponse | null {
  if (
    !isNonEmptyString(payload.documentId) ||
    typeof payload.sourceType !== 'string' ||
    !SUPPORTED_IMAGE_TYPES.has(
      payload.sourceType as SupportedImageNoticeFileType,
    ) ||
    payload.pipeline !== 'image_ocr' ||
    (payload.extractionStatus !== 'complete' &&
      payload.extractionStatus !== 'partial' &&
      payload.extractionStatus !== 'low_confidence') ||
    typeof payload.isComplete !== 'boolean' ||
    !isNonEmptyString(payload.text)
  ) {
    return null;
  }

  const confidence = payload.confidence;
  const completeness = payload.completeness;
  const sourceMetadata = payload.sourceMetadata;

  if (
    !isPlainObject(confidence) ||
    !isPlainObject(completeness) ||
    !isPlainObject(sourceMetadata)
  ) {
    return null;
  }

  if (
    typeof confidence.score !== 'number' ||
    !Number.isFinite(confidence.score) ||
    confidence.score < 0 ||
    confidence.score > 100 ||
    typeof confidence.band !== 'string' ||
    !VALID_CONFIDENCE_BANDS.has(confidence.band as ImageOcrConfidenceBand) ||
    !isNonEmptyString(confidence.disclaimer)
  ) {
    return null;
  }

  if (
    typeof completeness.isComplete !== 'boolean' ||
    typeof completeness.inkCoverageRatio !== 'number' ||
    !Number.isFinite(completeness.inkCoverageRatio) ||
    completeness.inkCoverageRatio < 0 ||
    completeness.inkCoverageRatio > 1
  ) {
    return null;
  }

  if (
    sourceMetadata.languageMode !== 'eng+hin' ||
    typeof sourceMetadata.width !== 'number' ||
    !Number.isFinite(sourceMetadata.width) ||
    sourceMetadata.width <= 0 ||
    typeof sourceMetadata.height !== 'number' ||
    !Number.isFinite(sourceMetadata.height) ||
    sourceMetadata.height <= 0 ||
    typeof sourceMetadata.selectedOrientation !== 'number' ||
    !VALID_ORIENTATIONS.has(
      sourceMetadata.selectedOrientation as 0 | 90 | 180 | 270,
    ) ||
    typeof sourceMetadata.orientationCorrected !== 'boolean' ||
    typeof sourceMetadata.durationMs !== 'number' ||
    !Number.isFinite(sourceMetadata.durationMs) ||
    sourceMetadata.durationMs < 0
  ) {
    return null;
  }

  // Truthfulness invariants: never promote partial or low-confidence responses.
  if (completeness.isComplete !== payload.isComplete) {
    return null;
  }
  if (
    confidence.score < 60 &&
    payload.extractionStatus !== 'low_confidence'
  ) {
    return null;
  }
  if (payload.extractionStatus === 'complete') {
    if (!payload.isComplete) {
      return null;
    }
  } else {
    if (payload.isComplete || !isNonEmptyString(payload.warning)) {
      return null;
    }
  }

  const warning = isNonEmptyString(payload.warning)
    ? payload.warning.trim()
    : undefined;

  return {
    documentId: payload.documentId.trim(),
    sourceType: payload.sourceType as SupportedImageNoticeFileType,
    pipeline: 'image_ocr',
    extractionStatus: payload.extractionStatus,
    isComplete: payload.isComplete,
    text: payload.text,
    confidence: {
      score: confidence.score,
      band: confidence.band as ImageOcrConfidenceBand,
      disclaimer: confidence.disclaimer,
    },
    completeness: {
      isComplete: completeness.isComplete,
      inkCoverageRatio: completeness.inkCoverageRatio,
    },
    ...(warning !== undefined ? {warning} : {}),
    sourceMetadata: {
      languageMode: 'eng+hin',
      width: Math.floor(sourceMetadata.width),
      height: Math.floor(sourceMetadata.height),
      selectedOrientation: sourceMetadata.selectedOrientation as 0 | 90 | 180 | 270,
      orientationCorrected: sourceMetadata.orientationCorrected,
      durationMs: Math.floor(sourceMetadata.durationMs),
    },
  };
}

function validatePdfExtractionResponse(
  payload: Record<string, unknown>,
): PdfNoticeExtractionSuccessResponse | null {
  // Never accept fabricated confidence fields on native PDF extraction responses.
  if ('confidence' in payload && payload.confidence !== undefined) {
    return null;
  }

  if (
    !isNonEmptyString(payload.documentId) ||
    payload.sourceType !== 'pdf' ||
    payload.pipeline !== 'pdf_native' ||
    (payload.extractionStatus !== 'complete' &&
      payload.extractionStatus !== 'partial') ||
    typeof payload.isComplete !== 'boolean' ||
    !isNonEmptyString(payload.text)
  ) {
    return null;
  }

  const completeness = payload.completeness;
  const sourceMetadata = payload.sourceMetadata;

  if (!isPlainObject(completeness) || !isPlainObject(sourceMetadata)) {
    return null;
  }

  if (
    typeof completeness.isComplete !== 'boolean' ||
    typeof completeness.pageCount !== 'number' ||
    !Number.isInteger(completeness.pageCount) ||
    completeness.pageCount < 1 ||
    typeof completeness.extractedPageCount !== 'number' ||
    !Number.isInteger(completeness.extractedPageCount) ||
    completeness.extractedPageCount < 1 ||
    completeness.textNormalization !== 'whitespace_and_line_breaks' ||
    completeness.pageBoundarySeparator !== '\n\n'
  ) {
    return null;
  }

  const pageCount = completeness.pageCount;

  if (
    !isValidPageNumberList(completeness.nativeTextPages, pageCount) ||
    !isValidPageNumberList(completeness.unextractedPages, pageCount) ||
    !isValidPageNumberList(completeness.blankPages, pageCount)
  ) {
    return null;
  }

  const nativeSet = new Set(completeness.nativeTextPages);
  const unextractedSet = new Set(completeness.unextractedPages);
  const blankSet = new Set(completeness.blankPages);

  if (
    nativeSet.size + unextractedSet.size + blankSet.size !== pageCount ||
    completeness.extractedPageCount !== nativeSet.size
  ) {
    return null;
  }
  for (const p of nativeSet) {
    if (unextractedSet.has(p) || blankSet.has(p)) {
      return null;
    }
  }
  for (const p of unextractedSet) {
    if (blankSet.has(p)) {
      return null;
    }
  }

  if (
    sourceMetadata.extractor !== 'pdfjs_native' ||
    sourceMetadata.activeScriptingDisabled !== true ||
    sourceMetadata.pageCount !== pageCount ||
    sourceMetadata.extractedPageCount !== completeness.extractedPageCount ||
    typeof sourceMetadata.durationMs !== 'number' ||
    !Number.isFinite(sourceMetadata.durationMs) ||
    sourceMetadata.durationMs < 0 ||
    !Array.isArray(sourceMetadata.pages) ||
    sourceMetadata.pages.length !== pageCount
  ) {
    return null;
  }

  const seenPages = new Set<number>();
  const validatedPages: PdfPageTraceabilitySummary[] = [];

  for (const rawPage of sourceMetadata.pages) {
    if (!isPlainObject(rawPage)) {
      return null;
    }
    if (
      typeof rawPage.pageNumber !== 'number' ||
      !Number.isInteger(rawPage.pageNumber) ||
      rawPage.pageNumber < 1 ||
      rawPage.pageNumber > pageCount ||
      seenPages.has(rawPage.pageNumber) ||
      typeof rawPage.status !== 'string' ||
      !VALID_PDF_PAGE_STATUSES.has(rawPage.status as PdfPageTraceabilityStatus) ||
      typeof rawPage.hasExtractableText !== 'boolean' ||
      typeof rawPage.characterCount !== 'number' ||
      !Number.isFinite(rawPage.characterCount) ||
      rawPage.characterCount < 0 ||
      typeof rawPage.meaningfulCharacterCount !== 'number' ||
      !Number.isFinite(rawPage.meaningfulCharacterCount) ||
      rawPage.meaningfulCharacterCount < 0 ||
      typeof rawPage.hasImages !== 'boolean'
    ) {
      return null;
    }
    seenPages.add(rawPage.pageNumber);
    validatedPages.push({
      pageNumber: rawPage.pageNumber,
      status: rawPage.status as PdfPageTraceabilityStatus,
      hasExtractableText: rawPage.hasExtractableText,
      characterCount: Math.floor(rawPage.characterCount),
      meaningfulCharacterCount: Math.floor(rawPage.meaningfulCharacterCount),
      hasImages: rawPage.hasImages,
    });
  }

  validatedPages.sort((a, b) => a.pageNumber - b.pageNumber);

  // Truthfulness invariants: never promote partial PDFs to complete.
  if (completeness.isComplete !== payload.isComplete) {
    return null;
  }
  if (unextractedSet.size > 0 && payload.extractionStatus !== 'partial') {
    return null;
  }
  if (payload.extractionStatus === 'complete') {
    if (!payload.isComplete || unextractedSet.size > 0) {
      return null;
    }
  } else {
    if (payload.isComplete || !isNonEmptyString(payload.warning)) {
      return null;
    }
  }

  const warning = isNonEmptyString(payload.warning)
    ? payload.warning.trim()
    : undefined;

  return {
    documentId: payload.documentId.trim(),
    sourceType: 'pdf',
    pipeline: 'pdf_native',
    extractionStatus: payload.extractionStatus,
    isComplete: payload.isComplete,
    text: payload.text,
    completeness: {
      isComplete: completeness.isComplete,
      pageCount,
      extractedPageCount: completeness.extractedPageCount,
      nativeTextPages: [...completeness.nativeTextPages].sort((a, b) => a - b),
      unextractedPages: [...completeness.unextractedPages].sort((a, b) => a - b),
      blankPages: [...completeness.blankPages].sort((a, b) => a - b),
      textNormalization: 'whitespace_and_line_breaks',
      pageBoundarySeparator: '\n\n',
    },
    ...(warning !== undefined ? {warning} : {}),
    sourceMetadata: {
      extractor: 'pdfjs_native',
      activeScriptingDisabled: true,
      pageCount,
      extractedPageCount: sourceMetadata.extractedPageCount,
      durationMs: Math.floor(sourceMetadata.durationMs),
      pages: validatedPages,
    },
  };
}

export function validateExtractionSuccessResponse(
  payload: unknown,
): NoticeExtractionSuccessResponse | null {
  if (!isPlainObject(payload)) {
    return null;
  }
  if (payload.pipeline === 'image_ocr') {
    return validateImageExtractionResponse(payload);
  }
  if (payload.pipeline === 'pdf_native') {
    return validatePdfExtractionResponse(payload);
  }
  return null;
}

function extractPublicErrorCode(
  payload: unknown,
): PublicExtractionErrorCode | undefined {
  if (!isPlainObject(payload) || typeof payload.code !== 'string') {
    return undefined;
  }
  return KNOWN_PUBLIC_ERROR_CODES.has(payload.code as PublicExtractionErrorCode)
    ? (payload.code as PublicExtractionErrorCode)
    : undefined;
}

export function classifyUploadFailure(input: {
  httpStatus?: number;
  payload?: unknown;
  retryAfterHeader?: string | null;
  isNetworkError?: boolean;
  nowMs?: number;
}): NoticeExtractionFailureInfo {
  const nowMs = input.nowMs ?? Date.now();
  const payloadObj = isPlainObject(input.payload) ? input.payload : null;
  const rawError = sanitizePublicMessage(
    payloadObj?.error,
    input.isNetworkError ? 'Network Error' : 'Upload Failed',
  );

  if (input.isNetworkError) {
    return {
      error: 'Network Error',
      message:
        'Network error while uploading the notice. Please check your connection and try again.',
      recovery: 'reupload_required',
    };
  }

  const status = input.httpStatus;
  if (status === 429 || status === 503) {
    const fallback =
      status === 429
        ? DEFAULT_RATE_LIMIT_RETRY_AFTER_SECONDS
        : DEFAULT_BUSY_RETRY_AFTER_SECONDS;
    const retryAfterSeconds = parseRetryAfterSeconds(
      input.retryAfterHeader,
      fallback,
    );
    return {
      httpStatus: status,
      error: rawError,
      message: sanitizePublicMessage(
        payloadObj?.message,
        status === 429
          ? 'Too many upload requests. Please wait before trying again.'
          : 'Upload service is temporarily busy. Please wait before trying again.',
      ),
      recovery: 'reupload_required',
      retryAfterSeconds,
      retryAvailableAt:
        retryAfterSeconds !== undefined
          ? nowMs + retryAfterSeconds * 1000
          : undefined,
    };
  }

  return {
    httpStatus: status,
    error: rawError,
    message: sanitizePublicMessage(
      payloadObj?.message,
      status !== undefined
        ? `Upload failed with status ${status}.`
        : 'Upload failed unexpectedly. Please try again.',
    ),
    recovery: 'reupload_required',
  };
}

export function classifyExtractionFailure(input: {
  httpStatus?: number;
  payload?: unknown;
  retryAfterHeader?: string | null;
  isNetworkError?: boolean;
  expiresAt?: string;
  nowMs?: number;
}): NoticeExtractionFailureInfo {
  const nowMs = input.nowMs ?? Date.now();
  const payloadObj = isPlainObject(input.payload) ? input.payload : null;
  const code = extractPublicErrorCode(input.payload);
  const expired = isDocumentExpired(input.expiresAt, nowMs);

  if (input.isNetworkError) {
    return {
      error: 'Network Error',
      message: expired
        ? 'Network error while extracting text, and the temporary upload has expired. Please upload the notice again.'
        : 'Network error while extracting text. You can retry extraction while the temporary upload remains available.',
      recovery: expired ? 'reupload_required' : 'retry_extract',
    };
  }

  const status = input.httpStatus;

  // Handle 429 strictly by HTTP status too (backend rate-limit 429 omits `code`).
  if (status === 429) {
    const retryAfterSeconds = parseRetryAfterSeconds(
      input.retryAfterHeader,
      DEFAULT_RATE_LIMIT_RETRY_AFTER_SECONDS,
    );
    return {
      httpStatus: 429,
      code,
      error: sanitizePublicMessage(payloadObj?.error, 'Too Many Requests'),
      message: sanitizePublicMessage(
        payloadObj?.message,
        'Too many extraction requests. Please wait before retrying.',
      ),
      recovery: expired ? 'reupload_required' : 'retry_extract',
      retryAfterSeconds,
      retryAvailableAt:
        !expired && retryAfterSeconds !== undefined
          ? nowMs + retryAfterSeconds * 1000
          : undefined,
    };
  }

  if (status === 503 || code === 'SERVICE_UNAVAILABLE') {
    const retryAfterSeconds = parseRetryAfterSeconds(
      input.retryAfterHeader,
      DEFAULT_BUSY_RETRY_AFTER_SECONDS,
    );
    return {
      httpStatus: status ?? 503,
      code: 'SERVICE_UNAVAILABLE',
      error: sanitizePublicMessage(payloadObj?.error, 'Service Busy'),
      message: sanitizePublicMessage(
        payloadObj?.message,
        'Text extraction capacity is currently busy. Please wait before retrying.',
      ),
      recovery: expired ? 'reupload_required' : 'retry_extract',
      retryAfterSeconds,
      retryAvailableAt:
        !expired && retryAfterSeconds !== undefined
          ? nowMs + retryAfterSeconds * 1000
          : undefined,
    };
  }

  if (status === 404 || code === 'DOCUMENT_NOT_FOUND') {
    return {
      httpStatus: 404,
      code: 'DOCUMENT_NOT_FOUND',
      error: sanitizePublicMessage(payloadObj?.error, 'Document Not Found'),
      message: sanitizePublicMessage(
        payloadObj?.message,
        'Uploaded document was not found or has expired. Please upload the notice again.',
      ),
      recovery: 'reupload_required',
    };
  }

  if (status === 422 || code === 'EMPTY_OR_UNREADABLE_DOCUMENT') {
    return {
      httpStatus: 422,
      code: 'EMPTY_OR_UNREADABLE_DOCUMENT',
      error: sanitizePublicMessage(payloadObj?.error, 'Unreadable Document'),
      message: sanitizePublicMessage(
        payloadObj?.message,
        'No readable text could be extracted from this document. Please upload a clearer image or a text-based PDF.',
      ),
      recovery: 'reupload_required',
    };
  }

  if (status === 413 || code === 'DOCUMENT_PROCESSING_LIMIT_OR_TIMEOUT') {
    return {
      httpStatus: 413,
      code: 'DOCUMENT_PROCESSING_LIMIT_OR_TIMEOUT',
      error: sanitizePublicMessage(
        payloadObj?.error,
        'Processing Limit Exceeded',
      ),
      message: sanitizePublicMessage(
        payloadObj?.message,
        'The document exceeded processing size or time limits. Please upload a smaller or simpler file.',
      ),
      recovery: 'reupload_required',
    };
  }

  if (status === 400) {
    return {
      httpStatus: 400,
      code: code ?? 'INVALID_REQUEST',
      error: sanitizePublicMessage(payloadObj?.error, 'Invalid Request'),
      message: sanitizePublicMessage(
        payloadObj?.message,
        'The document could not be processed for text extraction. Please upload a valid file.',
      ),
      recovery: 'reupload_required',
    };
  }

  return {
    httpStatus: status,
    code: code ?? 'INTERNAL_PROCESSING_ERROR',
    error: sanitizePublicMessage(payloadObj?.error, 'Extraction Failed'),
    message: sanitizePublicMessage(
      payloadObj?.message,
      'Unable to extract text from this notice due to an unexpected error. Please upload the notice again.',
    ),
    recovery: 'reupload_required',
  };
}

export function createCancelledExtractionFailure(
  expiresAt: string,
  nowMs = Date.now(),
): NoticeExtractionFailureInfo {
  const expired = isDocumentExpired(expiresAt, nowMs);
  if (expired) {
    return {
      error: 'Extraction Cancelled',
      message:
        'Text extraction was cancelled and the temporary upload has expired. Please upload the notice again.',
      recovery: 'reupload_required',
    };
  }
  return {
    error: 'Extraction Cancelled',
    message:
      'Text extraction was cancelled. Wait a moment for cleanup before retrying extraction with the uploaded document.',
    recovery: 'retry_extract',
    retryAfterSeconds: DEFAULT_BUSY_RETRY_AFTER_SECONDS,
    retryAvailableAt: nowMs + DEFAULT_BUSY_RETRY_AFTER_SECONDS * 1000,
  };
}

export function upsertSessionRecord(
  records: readonly SessionNoticeExtractionRecord[],
  next: SessionNoticeExtractionRecord,
  maxRecords = MAX_SESSION_EXTRACTIONS,
): SessionNoticeExtractionRecord[] {
  const limit = Math.max(1, Math.floor(maxRecords));
  const existingIndex = records.findIndex((record) => record.id === next.id);
  if (existingIndex >= 0) {
    const updated = [...records];
    updated[existingIndex] = next;
    return updated.slice(0, limit);
  }
  return [next, ...records].slice(0, limit);
}

export function getRemainingRetrySeconds(
  record: Pick<SessionNoticeExtractionRecord, 'failure'> | null,
  nowMs = Date.now(),
): number {
  const retryAt = record?.failure?.retryAvailableAt;
  if (typeof retryAt !== 'number' || !Number.isFinite(retryAt)) {
    return 0;
  }
  const remaining = Math.ceil((retryAt - nowMs) / 1000);
  return remaining > 0 ? remaining : 0;
}

export function canRetryExtraction(
  record: SessionNoticeExtractionRecord | null,
  nowMs = Date.now(),
): boolean {
  if (!record) {
    return false;
  }
  if (record.phase !== 'error' && record.phase !== 'cancelled') {
    return false;
  }
  if (record.failure?.recovery !== 'retry_extract') {
    return false;
  }
  if (isDocumentExpired(record.expiresAt, nowMs)) {
    return false;
  }
  return getRemainingRetrySeconds(record, nowMs) === 0;
}

export interface NoticeExtractionFileInput {
  file: File | Blob;
  fileType: SupportedNoticeFileType;
  name: string;
  size: number;
  mimeType: string;
}

export interface NoticeExtractionSessionState {
  records: SessionNoticeExtractionRecord[];
  activeRecordId: string | null;
  phase: NoticeExtractionPhase;
  uploadError: NoticeExtractionFailureInfo | null;
  isBusy: boolean;
}

export interface NoticeExtractionControllerDeps {
  fetchImpl?: typeof fetch;
  now?: () => number;
  maxRecords?: number;
  onStateChange?: (state: NoticeExtractionSessionState) => void;
}

function isAbortError(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) {
    return true;
  }
  if (err instanceof DOMException && err.name === 'AbortError') {
    return true;
  }
  if (err instanceof Error && err.name === 'AbortError') {
    return true;
  }
  return false;
}

async function safeReadJson(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

/**
 * Pure, testable controller for in-memory upload -> automatic extraction ->
 * safe retry -> cancellation workflow. Never persists data outside memory and
 * never fabricates NoticeSummary or ActionItem records.
 */
export function createNoticeExtractionController(
  deps: NoticeExtractionControllerDeps = {},
) {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const now = deps.now ?? (() => Date.now());
  const maxRecords = Math.max(
    1,
    Math.floor(deps.maxRecords ?? MAX_SESSION_EXTRACTIONS),
  );

  let state: NoticeExtractionSessionState = {
    records: [],
    activeRecordId: null,
    phase: 'idle',
    uploadError: null,
    isBusy: false,
  };

  let isSubmitting = false;
  let requestToken = 0;
  let activeController: AbortController | null = null;
  let activeDocumentId: string | null = null;
  let disposed = false;

  const emit = (next: NoticeExtractionSessionState) => {
    state = next;
    if (!disposed) {
      deps.onStateChange?.(state);
    }
  };

  const getState = (): NoticeExtractionSessionState => state;

  const runExtractionRequest = async (
    record: SessionNoticeExtractionRecord,
    token: number,
    controller: AbortController,
  ): Promise<void> => {
    const startMs = now();
    const extractingRecord: SessionNoticeExtractionRecord = {
      ...record,
      phase: 'extracting',
      result: null,
      failure: null,
    };

    emit({
      records: upsertSessionRecord(state.records, extractingRecord, maxRecords),
      activeRecordId: extractingRecord.id,
      phase: 'extracting',
      uploadError: null,
      isBusy: true,
    });

    try {
      const extractResponse = await fetchImpl(
        `/api/notices/${encodeURIComponent(record.documentId)}/extract`,
        {
          method: 'POST',
          signal: controller.signal,
          headers: {Accept: 'application/json'},
        },
      );

      if (disposed || requestToken !== token) {
        return;
      }

      const payload = await safeReadJson(extractResponse);
      if (disposed || requestToken !== token) {
        return;
      }

      if (!extractResponse.ok) {
        const failure = classifyExtractionFailure({
          httpStatus: extractResponse.status,
          payload,
          retryAfterHeader: extractResponse.headers.get('retry-after'),
          expiresAt: record.expiresAt,
          nowMs: now(),
        });
        const failedRecord: SessionNoticeExtractionRecord = {
          ...extractingRecord,
          phase: 'error',
          result: null,
          failure,
        };
        emit({
          records: upsertSessionRecord(state.records, failedRecord, maxRecords),
          activeRecordId: failedRecord.id,
          phase: 'error',
          uploadError: null,
          isBusy: false,
        });
        return;
      }

      const validated = validateExtractionSuccessResponse(payload);
      if (!validated || validated.documentId !== record.documentId) {
        const failure: NoticeExtractionFailureInfo = {
          httpStatus: extractResponse.status,
          code: 'INTERNAL_PROCESSING_ERROR',
          error: 'Invalid Extraction Response',
          message:
            'The server returned an invalid or incomplete extraction response. Please upload the notice again.',
          recovery: 'reupload_required',
        };
        const failedRecord: SessionNoticeExtractionRecord = {
          ...extractingRecord,
          phase: 'error',
          result: null,
          failure,
        };
        emit({
          records: upsertSessionRecord(state.records, failedRecord, maxRecords),
          activeRecordId: failedRecord.id,
          phase: 'error',
          uploadError: null,
          isBusy: false,
        });
        return;
      }

      const completedRecord: SessionNoticeExtractionRecord = {
        ...extractingRecord,
        phase: validated.extractionStatus,
        result: validated,
        failure: null,
      };
      emit({
        records: upsertSessionRecord(state.records, completedRecord, maxRecords),
        activeRecordId: completedRecord.id,
        phase: validated.extractionStatus,
        uploadError: null,
        isBusy: false,
      });
    } catch (err) {
      if (disposed || requestToken !== token) {
        return;
      }
      if (isAbortError(err, controller.signal)) {
        const failure = createCancelledExtractionFailure(
          record.expiresAt,
          now() || startMs,
        );
        const cancelledRecord: SessionNoticeExtractionRecord = {
          ...extractingRecord,
          phase: 'cancelled',
          result: null,
          failure,
        };
        emit({
          records: upsertSessionRecord(
            state.records,
            cancelledRecord,
            maxRecords,
          ),
          activeRecordId: cancelledRecord.id,
          phase: 'cancelled',
          uploadError: null,
          isBusy: false,
        });
        return;
      }

      const failure = classifyExtractionFailure({
        isNetworkError: true,
        expiresAt: record.expiresAt,
        nowMs: now(),
      });
      const failedRecord: SessionNoticeExtractionRecord = {
        ...extractingRecord,
        phase: 'error',
        result: null,
        failure,
      };
      emit({
        records: upsertSessionRecord(state.records, failedRecord, maxRecords),
        activeRecordId: failedRecord.id,
        phase: 'error',
        uploadError: null,
        isBusy: false,
      });
    }
  };

  const startUploadAndExtract = async (
    fileInput: NoticeExtractionFileInput,
  ): Promise<void> => {
    if (disposed || isSubmitting) {
      return;
    }

    isSubmitting = true;
    const token = ++requestToken;
    const controller = new AbortController();
    activeController = controller;
    activeDocumentId = null;

    emit({
      ...state,
      activeRecordId: null,
      phase: 'uploading',
      uploadError: null,
      isBusy: true,
    });

    try {
      const formData = new FormData();
      const uploadBody =
        fileInput.file instanceof File &&
        fileInput.file.type.trim().toLowerCase() === fileInput.mimeType
          ? fileInput.file
          : new Blob([fileInput.file], {type: fileInput.mimeType});
      formData.append('file', uploadBody, fileInput.name);

      const uploadResponse = await fetchImpl('/api/notices/upload', {
        method: 'POST',
        body: formData,
        signal: controller.signal,
      });

      if (disposed || requestToken !== token) {
        return;
      }

      const uploadPayload = await safeReadJson(uploadResponse);
      if (disposed || requestToken !== token) {
        return;
      }

      if (!uploadResponse.ok) {
        const uploadError = classifyUploadFailure({
          httpStatus: uploadResponse.status,
          payload: uploadPayload,
          retryAfterHeader: uploadResponse.headers.get('retry-after'),
          nowMs: now(),
        });
        emit({
          ...state,
          phase: 'error',
          uploadError,
          isBusy: false,
        });
        return;
      }

      const validatedUpload = validateUploadNoticeResponse(uploadPayload);
      if (!validatedUpload) {
        emit({
          ...state,
          phase: 'error',
          uploadError: {
            httpStatus: uploadResponse.status,
            error: 'Invalid Upload Response',
            message: 'Server returned an unexpected upload response.',
            recovery: 'reupload_required',
          },
          isBusy: false,
        });
        return;
      }

      const sessionRecord: SessionNoticeExtractionRecord = {
        id: validatedUpload.documentId,
        documentId: validatedUpload.documentId,
        fileName: fileInput.name,
        fileType: validatedUpload.fileType,
        mimeType: validatedUpload.mimeType,
        sizeBytes: validatedUpload.sizeBytes,
        uploadedAt: new Date(now()).toISOString(),
        expiresAt: validatedUpload.expiresAt,
        ttlSeconds: validatedUpload.ttlSeconds,
        ...(validatedUpload.structure
          ? {structure: validatedUpload.structure}
          : {}),
        phase: 'extracting',
        result: null,
        failure: null,
      };

      activeDocumentId = sessionRecord.documentId;
      await runExtractionRequest(sessionRecord, token, controller);
    } catch (err) {
      if (disposed || requestToken !== token) {
        return;
      }
      if (isAbortError(err, controller.signal)) {
        emit({
          ...state,
          phase: 'cancelled',
          uploadError: {
            error: 'Upload Cancelled',
            message: 'Notice upload was cancelled before extraction started.',
            recovery: 'reupload_required',
          },
          isBusy: false,
        });
        return;
      }
      emit({
        ...state,
        phase: 'error',
        uploadError: classifyUploadFailure({
          isNetworkError: true,
          nowMs: now(),
        }),
        isBusy: false,
      });
    } finally {
      if (requestToken === token) {
        isSubmitting = false;
        activeController = null;
        activeDocumentId = null;
      }
    }
  };

  const retryExtraction = async (recordId?: string): Promise<void> => {
    if (disposed || isSubmitting) {
      return;
    }

    const targetId = recordId ?? state.activeRecordId;
    if (!targetId) {
      return;
    }

    const existing = state.records.find((r) => r.id === targetId);
    if (!existing) {
      return;
    }

    const currentMs = now();
    if (isDocumentExpired(existing.expiresAt, currentMs)) {
      const expiredRecord: SessionNoticeExtractionRecord = {
        ...existing,
        phase: 'error',
        result: null,
        failure: {
          httpStatus: 404,
          code: 'DOCUMENT_NOT_FOUND',
          error: 'Document Expired',
          message:
            'The temporary upload has expired. Please upload the notice again.',
          recovery: 'reupload_required',
        },
      };
      emit({
        records: upsertSessionRecord(state.records, expiredRecord, maxRecords),
        activeRecordId: expiredRecord.id,
        phase: 'error',
        uploadError: null,
        isBusy: false,
      });
      return;
    }

    if (!canRetryExtraction(existing, currentMs)) {
      return;
    }

    isSubmitting = true;
    const token = ++requestToken;
    const controller = new AbortController();
    activeController = controller;
    activeDocumentId = existing.documentId;

    try {
      await runExtractionRequest(existing, token, controller);
    } finally {
      if (requestToken === token) {
        isSubmitting = false;
        activeController = null;
        activeDocumentId = null;
      }
    }
  };

  const cancel = (): void => {
    if (!isSubmitting && !activeController) {
      return;
    }

    const prevDocId = activeDocumentId;
    const prevController = activeController;
    requestToken += 1;
    isSubmitting = false;
    activeController = null;
    activeDocumentId = null;
    prevController?.abort();

    if (prevDocId) {
      const existing = state.records.find((r) => r.documentId === prevDocId);
      if (existing) {
        const failure = createCancelledExtractionFailure(
          existing.expiresAt,
          now(),
        );
        const cancelledRecord: SessionNoticeExtractionRecord = {
          ...existing,
          phase: 'cancelled',
          result: null,
          failure,
        };
        emit({
          records: upsertSessionRecord(
            state.records,
            cancelledRecord,
            maxRecords,
          ),
          activeRecordId: cancelledRecord.id,
          phase: 'cancelled',
          uploadError: null,
          isBusy: false,
        });
        return;
      }
    }

    emit({
      ...state,
      phase: 'cancelled',
      uploadError: {
        error: 'Upload Cancelled',
        message: 'Notice upload was cancelled before extraction started.',
        recovery: 'reupload_required',
      },
      isBusy: false,
    });
  };

  const clearActive = (): void => {
    if (isSubmitting) {
      return;
    }
    emit({
      ...state,
      activeRecordId: null,
      phase: 'idle',
      uploadError: null,
      isBusy: false,
    });
  };

  const selectRecord = (recordId: string): void => {
    if (state.records.some((r) => r.id === recordId)) {
      emit({
        ...state,
        activeRecordId: recordId,
      });
    }
  };

  const dispose = (): void => {
    disposed = true;
    requestToken += 1;
    isSubmitting = false;
    activeDocumentId = null;
    activeController?.abort();
    activeController = null;
  };

  return {
    getState,
    startUploadAndExtract,
    retryExtraction,
    cancel,
    clearActive,
    selectRecord,
    dispose,
  };
}
