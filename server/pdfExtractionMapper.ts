import type {
  PdfExtractionOutcome,
  PdfNoticeExtractionSuccessResponse,
  PdfPageTraceabilityStatus,
  PdfPageTraceabilitySummary,
  PublicExtractionErrorCode,
} from '../src/types/notice.ts';
import type {
  MappedExtractionError,
  MappedExtractionOutcome,
} from './noticeExtractionMapper.ts';
import {
  PdfExtractionError,
  type ExtractedPdfPage,
  type PdfExtractionErrorCode,
  type PdfExtractionHttpStatus,
  type PdfExtractionResult,
} from './pdfTextExtractor.ts';

export type MappedPdfExtractionOutcome =
  MappedExtractionOutcome<PdfNoticeExtractionSuccessResponse>;

interface PdfErrorDescriptor {
  httpStatus: PdfExtractionHttpStatus;
  code: PublicExtractionErrorCode;
  error: string;
  message: string;
  retryAfterSeconds?: number;
}

const PDF_ERROR_MAP: Record<PdfExtractionErrorCode, PdfErrorDescriptor> = {
  DOCUMENT_NOT_FOUND: {
    httpStatus: 404,
    code: 'DOCUMENT_NOT_FOUND',
    error: 'Document Not Found',
    message: 'Uploaded document was not found or has expired.',
  },
  UNSUPPORTED_DOCUMENT_TYPE: {
    httpStatus: 400,
    code: 'UNSUPPORTED_DOCUMENT',
    error: 'Unsupported Document',
    message: 'Native PDF text extraction only supports valid PDF documents.',
  },
  MALFORMED_PDF: {
    httpStatus: 400,
    code: 'INVALID_REQUEST',
    error: 'Invalid Document',
    message:
      'The uploaded PDF file is malformed, corrupted, or cannot be read.',
  },
  ENCRYPTED_PDF: {
    httpStatus: 400,
    code: 'INVALID_REQUEST',
    error: 'Invalid Document',
    message: 'Encrypted or password-protected PDF files are not supported.',
  },
  EXTRACTION_ABORTED: {
    httpStatus: 400,
    code: 'INVALID_REQUEST',
    error: 'Extraction Cancelled',
    message: 'PDF text extraction was cancelled before completion.',
  },
  PAGE_LIMIT_EXCEEDED: {
    httpStatus: 413,
    code: 'DOCUMENT_PROCESSING_LIMIT_OR_TIMEOUT',
    error: 'Document Complexity Exceeded',
    message:
      'PDF exceeds the maximum allowed page limit for text extraction.',
  },
  EXTRACTION_TIMEOUT: {
    httpStatus: 413,
    code: 'DOCUMENT_PROCESSING_LIMIT_OR_TIMEOUT',
    error: 'Processing Timeout',
    message:
      'PDF text extraction exceeded processing time limits and was stopped.',
  },
  WORKER_MEMORY_EXCEEDED: {
    httpStatus: 413,
    code: 'DOCUMENT_PROCESSING_LIMIT_OR_TIMEOUT',
    error: 'Document Complexity Exceeded',
    message:
      'The uploaded PDF exceeded safe memory limits during text extraction.',
  },
  EXTRACTION_CAPACITY_UNAVAILABLE: {
    httpStatus: 503,
    code: 'SERVICE_UNAVAILABLE',
    error: 'Service Busy',
    message:
      'Text extraction capacity is currently busy. Please try again shortly.',
    retryAfterSeconds: 5,
  },
  EXTRACTION_SERVICE_DISPOSED: {
    httpStatus: 503,
    code: 'SERVICE_UNAVAILABLE',
    error: 'Service Unavailable',
    message: 'Server is shutting down. Please retry shortly.',
    retryAfterSeconds: 5,
  },
  INTERNAL_EXTRACTION_ERROR: {
    httpStatus: 500,
    code: 'INTERNAL_PROCESSING_ERROR',
    error: 'Internal Server Error',
    message:
      'Unable to extract text from the uploaded PDF due to an unexpected processing error.',
  },
};

const FALLBACK_INTERNAL_PDF_ERROR: PdfErrorDescriptor = {
  httpStatus: 500,
  code: 'INTERNAL_PROCESSING_ERROR',
  error: 'Internal Server Error',
  message:
    'Unable to extract text from the uploaded PDF due to an unexpected processing error.',
};

const EMPTY_PDF_DESCRIPTOR: PdfErrorDescriptor = {
  httpStatus: 422,
  code: 'EMPTY_OR_UNREADABLE_DOCUMENT',
  error: 'Unreadable Document',
  message: 'No readable native text could be extracted from the uploaded PDF.',
};

const NON_NATIVE_IMAGES_PDF_DESCRIPTOR: PdfErrorDescriptor = {
  httpStatus: 422,
  code: 'EMPTY_OR_UNREADABLE_DOCUMENT',
  error: 'Unreadable Document',
  message:
    'No extractable native text was found in this PDF. The document contains image-based pages without readable native text.',
};

const NON_NATIVE_TEXT_PDF_DESCRIPTOR: PdfErrorDescriptor = {
  httpStatus: 422,
  code: 'EMPTY_OR_UNREADABLE_DOCUMENT',
  error: 'Unreadable Document',
  message:
    'No extractable native text was found in this PDF; the pages contain insufficient readable text or non-native graphics.',
};

function buildMappedPdfError(
  descriptor: PdfErrorDescriptor,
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

function isValidPageList(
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

function mapPageClassificationToStatus(
  classification: ExtractedPdfPage['classification'],
): PdfPageTraceabilityStatus {
  if (classification === 'native_text') {
    return 'native_text';
  }
  if (classification === 'blank') {
    return 'blank';
  }
  return 'non_native_or_blank_text';
}

function validateAndMapPages(
  pages: unknown,
  pageCount: number,
  nativeSet: Set<number>,
  unextractedSet: Set<number>,
  blankSet: Set<number>,
): PdfPageTraceabilitySummary[] | null {
  if (!Array.isArray(pages) || pages.length !== pageCount) {
    return null;
  }

  const seenPages = new Set<number>();
  const mapped: PdfPageTraceabilitySummary[] = [];

  for (const rawPage of pages) {
    if (!rawPage || typeof rawPage !== 'object') {
      return null;
    }
    const page = rawPage as Partial<ExtractedPdfPage>;
    if (
      typeof page.pageNumber !== 'number' ||
      !Number.isInteger(page.pageNumber) ||
      page.pageNumber < 1 ||
      page.pageNumber > pageCount ||
      seenPages.has(page.pageNumber)
    ) {
      return null;
    }
    seenPages.add(page.pageNumber);

    if (
      page.classification !== 'native_text' &&
      page.classification !== 'requires_ocr' &&
      page.classification !== 'blank'
    ) {
      return null;
    }

    if (
      typeof page.requiresOcr !== 'boolean' ||
      typeof page.hasImages !== 'boolean' ||
      typeof page.characterCount !== 'number' ||
      !Number.isFinite(page.characterCount) ||
      page.characterCount < 0 ||
      typeof page.meaningfulCharacterCount !== 'number' ||
      !Number.isFinite(page.meaningfulCharacterCount) ||
      page.meaningfulCharacterCount < 0
    ) {
      return null;
    }

    if (page.text !== undefined && typeof page.text !== 'string') {
      return null;
    }

    // Enforce consistent classification <-> requiresOcr <-> page bucket membership.
    if (page.classification === 'native_text') {
      if (page.requiresOcr || !nativeSet.has(page.pageNumber)) {
        return null;
      }
    } else if (page.classification === 'requires_ocr') {
      if (!page.requiresOcr || !unextractedSet.has(page.pageNumber)) {
        return null;
      }
    } else {
      if (page.requiresOcr || !blankSet.has(page.pageNumber)) {
        return null;
      }
    }

    mapped.push({
      pageNumber: page.pageNumber,
      status: mapPageClassificationToStatus(page.classification),
      hasExtractableText: page.classification === 'native_text',
      characterCount: Math.floor(page.characterCount),
      meaningfulCharacterCount: Math.floor(page.meaningfulCharacterCount),
      hasImages: page.hasImages,
    });
  }

  mapped.sort((a, b) => a.pageNumber - b.pageNumber);
  return mapped;
}

function buildPartialPdfWarning(
  pageCount: number,
  extractedPageCount: number,
  unextractedPages: readonly number[],
  hasImagesOnUnextracted: boolean,
): string {
  if (unextractedPages.length === 0) {
    return `Only ${extractedPageCount} of ${pageCount} pages yielded complete native text. Please verify the result against the original PDF.`;
  }

  const pageLabel = unextractedPages.length === 1 ? 'page' : 'pages';
  const listStr = unextractedPages.join(', ');
  const reason = hasImagesOnUnextracted
    ? 'contain image-based or non-native content'
    : 'contain non-native graphics or insufficient readable native text';

  return `Native text was extracted from ${extractedPageCount} of ${pageCount} pages. Unextracted ${pageLabel} ${listStr} ${reason}.`;
}

/**
 * Maps internal PdfExtractionError instances (or unknown errors) to sanitized,
 * frontend-safe HTTP status codes, public error codes, and static messages.
 */
export function mapPdfExtractionErrorToResponse(
  err: unknown,
  documentId?: string,
): MappedExtractionError {
  if (err instanceof PdfExtractionError) {
    const descriptor = Object.prototype.hasOwnProperty.call(
      PDF_ERROR_MAP,
      err.code,
    )
      ? PDF_ERROR_MAP[err.code]
      : FALLBACK_INTERNAL_PDF_ERROR;
    return buildMappedPdfError(descriptor, documentId);
  }

  return buildMappedPdfError(FALLBACK_INTERNAL_PDF_ERROR, documentId);
}

/**
 * Deterministically maps a PdfExtractionResult into a frontend-safe native PDF
 * extraction response without inventing confidence values, promoting partial/
 * empty/unreadable documents to complete, duplicating page text in metadata,
 * or promising scanned-PDF OCR fallback.
 */
export function mapPdfExtractionResultToResponse(input: {
  documentId: string;
  result: PdfExtractionResult;
}): MappedPdfExtractionOutcome {
  if (
    !input ||
    typeof input.documentId !== 'string' ||
    input.documentId.trim().length === 0
  ) {
    return {
      ok: false,
      ...buildMappedPdfError({
        httpStatus: 400,
        code: 'INVALID_REQUEST',
        error: 'Invalid Request',
        message: 'A valid document identifier is required for text extraction.',
      }),
    };
  }

  const documentId = input.documentId.trim();
  const result = input.result as Partial<PdfExtractionResult> | null | undefined;

  if (!result || typeof result !== 'object') {
    return {
      ok: false,
      ...buildMappedPdfError(FALLBACK_INTERNAL_PDF_ERROR, documentId),
    };
  }

  if (
    result.status !== 'extracted' &&
    result.status !== 'partial_ocr_required' &&
    result.status !== 'ocr_required' &&
    result.status !== 'empty'
  ) {
    return {
      ok: false,
      ...buildMappedPdfError(FALLBACK_INTERNAL_PDF_ERROR, documentId),
    };
  }

  if (
    typeof result.pageCount !== 'number' ||
    !Number.isInteger(result.pageCount) ||
    result.pageCount < 1 ||
    typeof result.durationMs !== 'number' ||
    !Number.isFinite(result.durationMs) ||
    result.durationMs < 0 ||
    typeof result.fullText !== 'string'
  ) {
    return {
      ok: false,
      ...buildMappedPdfError(FALLBACK_INTERNAL_PDF_ERROR, documentId),
    };
  }

  if (
    !isValidPageList(result.nativeTextPages, result.pageCount) ||
    !isValidPageList(result.ocrRequiredPages, result.pageCount) ||
    !isValidPageList(result.blankPages, result.pageCount)
  ) {
    return {
      ok: false,
      ...buildMappedPdfError(FALLBACK_INTERNAL_PDF_ERROR, documentId),
    };
  }

  const nativeSet = new Set(result.nativeTextPages);
  const unextractedSet = new Set(result.ocrRequiredPages);
  const blankSet = new Set(result.blankPages);

  // Every page 1..pageCount must belong to exactly one partition.
  if (nativeSet.size + unextractedSet.size + blankSet.size !== result.pageCount) {
    return {
      ok: false,
      ...buildMappedPdfError(FALLBACK_INTERNAL_PDF_ERROR, documentId),
    };
  }
  for (const p of nativeSet) {
    if (unextractedSet.has(p) || blankSet.has(p)) {
      return {
        ok: false,
        ...buildMappedPdfError(FALLBACK_INTERNAL_PDF_ERROR, documentId),
      };
    }
  }
  for (const p of unextractedSet) {
    if (blankSet.has(p)) {
      return {
        ok: false,
        ...buildMappedPdfError(FALLBACK_INTERNAL_PDF_ERROR, documentId),
      };
    }
  }

  const mappedPages = validateAndMapPages(
    result.pages,
    result.pageCount,
    nativeSet,
    unextractedSet,
    blankSet,
  );
  if (!mappedPages) {
    return {
      ok: false,
      ...buildMappedPdfError(FALLBACK_INTERNAL_PDF_ERROR, documentId),
    };
  }

  const sortedNativePages = [...result.nativeTextPages].sort((a, b) => a - b);
  const sortedUnextractedPages = [...result.ocrRequiredPages].sort(
    (a, b) => a - b,
  );
  const sortedBlankPages = [...result.blankPages].sort((a, b) => a - b);
  const hasImagesOnUnextracted = mappedPages.some(
    (page) => unextractedSet.has(page.pageNumber) && page.hasImages,
  );

  // Any document without native text pages or without usable non-whitespace text
  // is unreadable/empty and must return 422, even if incidental chars exist in fullText.
  if (
    result.status === 'ocr_required' ||
    result.status === 'empty' ||
    sortedNativePages.length === 0 ||
    result.fullText.trim().length === 0
  ) {
    if (result.status === 'ocr_required' || sortedUnextractedPages.length > 0) {
      return {
        ok: false,
        ...buildMappedPdfError(
          hasImagesOnUnextracted
            ? NON_NATIVE_IMAGES_PDF_DESCRIPTOR
            : NON_NATIVE_TEXT_PDF_DESCRIPTOR,
          documentId,
        ),
      };
    }
    return {
      ok: false,
      ...buildMappedPdfError(EMPTY_PDF_DESCRIPTOR, documentId),
    };
  }

  const isPartial =
    result.status === 'partial_ocr_required' ||
    sortedUnextractedPages.length > 0;

  const extractionStatus: PdfExtractionOutcome = isPartial
    ? 'partial'
    : 'complete';
  const isComplete = !isPartial;
  const warning = isPartial
    ? buildPartialPdfWarning(
        result.pageCount,
        sortedNativePages.length,
        sortedUnextractedPages,
        hasImagesOnUnextracted,
      )
    : undefined;

  const body: PdfNoticeExtractionSuccessResponse = {
    documentId,
    sourceType: 'pdf',
    pipeline: 'pdf_native',
    extractionStatus,
    isComplete,
    text: result.fullText,
    completeness: {
      isComplete,
      pageCount: result.pageCount,
      extractedPageCount: sortedNativePages.length,
      nativeTextPages: sortedNativePages,
      unextractedPages: sortedUnextractedPages,
      blankPages: sortedBlankPages,
      textNormalization: 'whitespace_and_line_breaks',
      pageBoundarySeparator: '\n\n',
    },
    ...(warning !== undefined ? {warning} : {}),
    sourceMetadata: {
      extractor: 'pdfjs_native',
      activeScriptingDisabled: true,
      pageCount: result.pageCount,
      extractedPageCount: sortedNativePages.length,
      durationMs: Math.max(0, Math.floor(result.durationMs)),
      pages: mappedPages,
    },
  };

  return {
    ok: true,
    httpStatus: 200,
    body,
  };
}
