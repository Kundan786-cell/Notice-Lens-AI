import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';
import {
  assemblePageTextFromSpans,
  classifyPdfPage,
  summarizePdfExtractionStatus,
  type PdfDocumentExtractionStatus,
  type PdfPageClassification,
  type PdfTextSpan,
} from './pdfTextNormalization.ts';
import {MAX_PDF_PAGES} from './validationErrors.ts';

export const MAX_PDF_EXTRACTION_PAGES = MAX_PDF_PAGES;
export const DEFAULT_PDF_EXTRACTION_TIMEOUT_MS = 10_000;

export type PdfExtractionErrorCode =
  | 'MALFORMED_PDF'
  | 'ENCRYPTED_PDF'
  | 'PAGE_LIMIT_EXCEEDED'
  | 'EXTRACTION_TIMEOUT'
  | 'EXTRACTION_ABORTED'
  | 'DOCUMENT_NOT_FOUND'
  | 'UNSUPPORTED_DOCUMENT_TYPE'
  | 'WORKER_MEMORY_EXCEEDED'
  | 'EXTRACTION_CAPACITY_UNAVAILABLE'
  | 'EXTRACTION_SERVICE_DISPOSED'
  | 'INTERNAL_EXTRACTION_ERROR';

export type PdfExtractionHttpStatus = 400 | 404 | 413 | 422 | 500 | 503;

export class PdfExtractionError extends Error {
  public readonly code: PdfExtractionErrorCode;
  public readonly statusCode: PdfExtractionHttpStatus;

  constructor(
    code: PdfExtractionErrorCode,
    message: string,
    statusCode: PdfExtractionHttpStatus,
  ) {
    super(message);
    this.name = 'PdfExtractionError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

export interface ExtractPdfTextOptions {
  maxPages?: number;
  timeoutMs?: number;
  minNativeTextChars?: number;
  signal?: AbortSignal;
}

export interface ExtractedPdfPage {
  pageNumber: number;
  text: string;
  characterCount: number;
  meaningfulCharacterCount: number;
  classification: PdfPageClassification;
  requiresOcr: boolean;
  hasImages: boolean;
}

export interface PdfExtractionResult {
  pageCount: number;
  status: PdfDocumentExtractionStatus;
  fullText: string;
  pages: ExtractedPdfPage[];
  nativeTextPages: number[];
  ocrRequiredPages: number[];
  blankPages: number[];
  durationMs: number;
}

const IMAGE_OPERATOR_CODES = new Set<number>([
  pdfjsLib.OPS.paintImageXObject,
  pdfjsLib.OPS.paintInlineImageXObject,
  pdfjsLib.OPS.paintImageMaskXObject,
  pdfjsLib.OPS.paintImageXObjectRepeat,
  pdfjsLib.OPS.paintImageMaskXObjectRepeat,
]);

const VISUAL_NON_TEXT_OPERATOR_CODES = new Set<number>([
  ...IMAGE_OPERATOR_CODES,
  pdfjsLib.OPS.paintFormXObjectBegin,
  pdfjsLib.OPS.stroke,
  pdfjsLib.OPS.closeStroke,
  pdfjsLib.OPS.fill,
  pdfjsLib.OPS.eoFill,
  pdfjsLib.OPS.fillStroke,
  pdfjsLib.OPS.eoFillStroke,
  pdfjsLib.OPS.closeFillStroke,
  pdfjsLib.OPS.closeEOFillStroke,
  pdfjsLib.OPS.shadingFill,
]);

const PDF_HEADER_PATTERN = /^%PDF-(?:1\.[0-7]|2\.0)/;
const PDF_TRAILER_TAIL_BYTES = 1024;
const PDF_STARTXREF_EOF_PATTERN = /startxref\s+\d+[\r\n\s]+%%EOF/;

function hasBasicPdfStructureMarkers(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 16) {
    return false;
  }
  const head = Buffer.from(bytes.subarray(0, 16)).toString('latin1');
  if (!PDF_HEADER_PATTERN.test(head)) {
    return false;
  }
  const tailOffset = Math.max(0, bytes.byteLength - PDF_TRAILER_TAIL_BYTES);
  const tail = Buffer.from(bytes.subarray(tailOffset)).toString('latin1');
  return PDF_STARTXREF_EOF_PATTERN.test(tail);
}

function isEncryptedPdfException(err: unknown): boolean {
  if (err && typeof err === 'object') {
    const record = err as {name?: unknown; message?: unknown};
    if (record.name === 'PasswordException') {
      return true;
    }
    if (
      typeof record.message === 'string' &&
      /password|encrypted/i.test(record.message)
    ) {
      return true;
    }
  }
  return false;
}

function isMalformedPdfException(err: unknown): boolean {
  if (err && typeof err === 'object') {
    const record = err as {name?: unknown};
    return (
      record.name === 'InvalidPDFException' ||
      record.name === 'FormatError' ||
      record.name === 'MissingPDFException' ||
      record.name === 'UnexpectedResponseException' ||
      record.name === 'UnknownErrorException'
    );
  }
  return false;
}

function toPdfTextSpan(item: unknown): PdfTextSpan | null {
  if (!item || typeof item !== 'object') {
    return null;
  }
  const candidate = item as {
    str?: unknown;
    hasEOL?: unknown;
    transform?: unknown;
    width?: unknown;
    height?: unknown;
  };
  if (typeof candidate.str !== 'string') {
    return null;
  }

  const transform = Array.isArray(candidate.transform)
    ? candidate.transform
    : null;
  const x =
    transform && typeof transform[4] === 'number' ? transform[4] : undefined;
  const y =
    transform && typeof transform[5] === 'number' ? transform[5] : undefined;
  const scaleY =
    transform && typeof transform[3] === 'number'
      ? Math.abs(transform[3])
      : undefined;

  return {
    str: candidate.str,
    hasEOL: Boolean(candidate.hasEOL),
    ...(x !== undefined ? {x} : {}),
    ...(y !== undefined ? {y} : {}),
    ...(typeof candidate.width === 'number' ? {width: candidate.width} : {}),
    ...(typeof candidate.height === 'number' && candidate.height > 0
      ? {height: candidate.height}
      : scaleY !== undefined && scaleY > 0
        ? {height: scaleY}
        : {}),
  };
}

/**
 * Extracts native text page by page from an in-memory PDF buffer using
 * `pdfjs-dist` with JavaScript evaluation and active scripting disabled.
 *
 * Original caller buffers are never mutated, detached, or written to disk.
 */
export async function extractPdfText(
  bytes: Uint8Array | Buffer,
  options: ExtractPdfTextOptions = {},
): Promise<PdfExtractionResult> {
  const startedAt = Date.now();
  const maxPages = Math.max(
    1,
    Math.floor(options.maxPages ?? MAX_PDF_EXTRACTION_PAGES),
  );
  const timeoutMs = Math.max(
    10,
    Math.floor(options.timeoutMs ?? DEFAULT_PDF_EXTRACTION_TIMEOUT_MS),
  );
  const minNativeTextChars = options.minNativeTextChars;

  if (options.signal?.aborted) {
    throw new PdfExtractionError(
      'EXTRACTION_ABORTED',
      'PDF text extraction was cancelled before starting.',
      400,
    );
  }

  if (!bytes || !hasBasicPdfStructureMarkers(bytes)) {
    throw new PdfExtractionError(
      'MALFORMED_PDF',
      'The PDF file is truncated, missing required end-of-file markers, or malformed.',
      400,
    );
  }

  // Copy bytes into an isolated Uint8Array so PDF.js worker transfer never
  // detaches or mutates the caller's in-memory Buffer.
  const isolatedBytes = new Uint8Array(bytes.byteLength);
  isolatedBytes.set(bytes);

  const loadingTask = pdfjsLib.getDocument({
    data: isolatedBytes,
    disableFontFace: true,
    useSystemFonts: false,
    enableXfa: false,
    disableRange: true,
    disableStream: true,
    disableAutoFetch: true,
    disableWorkerRendering: true,
    useWorkerFetch: false,
    stopAtErrors: true,
    verbosity: 0,
  });

  let pdfDoc: pdfjsLib.PDFDocumentProxy | null = null;
  let timedOut = false;
  let aborted = false;
  let timeoutError: PdfExtractionError | null = null;
  let timeoutTimer: ReturnType<typeof setTimeout> | null = null;

  const triggerCancel = (err: PdfExtractionError) => {
    if (!timeoutError) {
      timeoutError = err;
    }
    void Promise.resolve(loadingTask.destroy()).catch(() => {});
  };

  const onAbort = () => {
    aborted = true;
    triggerCancel(
      new PdfExtractionError(
        'EXTRACTION_ABORTED',
        'PDF text extraction was cancelled during processing.',
        400,
      ),
    );
  };

  if (options.signal) {
    options.signal.addEventListener('abort', onAbort, {once: true});
  }

  const deadlinePromise = new Promise<never>((_, reject) => {
    timeoutTimer = setTimeout(() => {
      timedOut = true;
      const err = new PdfExtractionError(
        'EXTRACTION_TIMEOUT',
        'PDF text extraction exceeded the maximum allowed processing time.',
        413,
      );
      triggerCancel(err);
      reject(err);
    }, timeoutMs);
    timeoutTimer.unref();
  });

  const extractionWork = (async (): Promise<PdfExtractionResult> => {
    pdfDoc = await loadingTask.promise;

    if (timedOut || aborted) {
      throw (
        timeoutError ??
        new PdfExtractionError(
          'EXTRACTION_ABORTED',
          'PDF text extraction was cancelled.',
          400,
        )
      );
    }

    const pageCount = pdfDoc.numPages;
    if (!Number.isInteger(pageCount) || pageCount < 1) {
      throw new PdfExtractionError(
        'MALFORMED_PDF',
        'The PDF document contains no readable pages.',
        400,
      );
    }

    if (pageCount > maxPages) {
      throw new PdfExtractionError(
        'PAGE_LIMIT_EXCEEDED',
        `PDF exceeds the maximum allowed limit of ${maxPages} pages.`,
        413,
      );
    }

    const pages: ExtractedPdfPage[] = [];
    const nativeTextPages: number[] = [];
    const ocrRequiredPages: number[] = [];
    const blankPages: number[] = [];

    for (let pageNumber = 1; pageNumber <= pageCount; pageNumber += 1) {
      if (timedOut || aborted) {
        throw (
          timeoutError ??
          new PdfExtractionError(
            'EXTRACTION_ABORTED',
            'PDF text extraction was cancelled.',
            400,
          )
        );
      }

      const page = await pdfDoc.getPage(pageNumber);
      try {
        const textContent = await page.getTextContent({
          includeMarkedContent: false,
          disableNormalization: false,
        });

        const spans: PdfTextSpan[] = [];
        for (const item of textContent.items) {
          const span = toPdfTextSpan(item);
          if (span) {
            spans.push(span);
          }
        }

        const pageText = assemblePageTextFromSpans(spans);

        let hasImages = false;
        let hasVisualOps = false;
        try {
          const operatorList = await page.getOperatorList();
          for (const opCode of operatorList.fnArray) {
            if (IMAGE_OPERATOR_CODES.has(opCode)) {
              hasImages = true;
              hasVisualOps = true;
              break;
            }
            if (VISUAL_NON_TEXT_OPERATOR_CODES.has(opCode)) {
              hasVisualOps = true;
            }
          }
        } catch {
          // If operator inspection fails on a complex graphics state while text
          // extraction succeeded, fall back to text-only classification.
          hasImages = false;
          hasVisualOps = false;
        }

        const classificationResult = classifyPdfPage({
          text: pageText,
          hasImages,
          hasVisualOps,
          minNativeTextChars,
        });

        pages.push({
          pageNumber,
          text: pageText,
          characterCount: pageText.length,
          meaningfulCharacterCount:
            classificationResult.meaningfulCharacterCount,
          classification: classificationResult.classification,
          requiresOcr: classificationResult.requiresOcr,
          hasImages,
        });

        if (classificationResult.classification === 'native_text') {
          nativeTextPages.push(pageNumber);
        } else if (classificationResult.requiresOcr) {
          ocrRequiredPages.push(pageNumber);
        } else {
          blankPages.push(pageNumber);
        }
      } finally {
        await Promise.resolve(page.cleanup()).catch(() => {});
      }
    }

    const status = summarizePdfExtractionStatus(pages);
    const fullText = pages
      .map((page) => page.text)
      .filter((text) => text.length > 0)
      .join('\n\n');

    return {
      pageCount,
      status,
      fullText,
      pages,
      nativeTextPages,
      ocrRequiredPages,
      blankPages,
      durationMs: Math.max(0, Date.now() - startedAt),
    };
  })();

  try {
    return await Promise.race([extractionWork, deadlinePromise]);
  } catch (err) {
    if (timeoutError) {
      throw timeoutError;
    }
    if (err instanceof PdfExtractionError) {
      throw err;
    }
    if (isEncryptedPdfException(err)) {
      throw new PdfExtractionError(
        'ENCRYPTED_PDF',
        'Encrypted or password-protected PDF files are not supported.',
        400,
      );
    }
    if (isMalformedPdfException(err)) {
      throw new PdfExtractionError(
        'MALFORMED_PDF',
        'The PDF file is malformed, corrupted, or unsupported and cannot be processed.',
        400,
      );
    }
    throw new PdfExtractionError(
      'INTERNAL_EXTRACTION_ERROR',
      'Unable to extract text from the PDF document due to an unexpected error.',
      500,
    );
  } finally {
    if (timeoutTimer) {
      clearTimeout(timeoutTimer);
      timeoutTimer = null;
    }
    if (options.signal) {
      options.signal.removeEventListener('abort', onAbort);
    }
    // Wait briefly for extractionWork to settle cleanly after loadingTask.destroy()
    // so there are no unhandled rejections before releasing PDFDocumentProxy resources.
    await Promise.allSettled([extractionWork]);
    if (pdfDoc) {
      await Promise.resolve((pdfDoc as pdfjsLib.PDFDocumentProxy).cleanup()).catch(
        () => {},
      );
    }
    await Promise.resolve(loadingTask.destroy()).catch(() => {});
  }
}
