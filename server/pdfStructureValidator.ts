import {EncryptedPDFError, PDFDocument, PDFRef} from '@cantoo/pdf-lib';
import {
  MAX_PDF_PAGES,
  StructuralValidationError,
  type StructuralLimits,
  type StructuralValidationMetadata,
} from './validationErrors.ts';

const PDF_HEADER_PATTERN = /^%PDF-(?:1\.[0-7]|2\.0)/;
const PDF_TRAILER_TAIL_BYTES = 1024;
const PDF_STARTXREF_EOF_PATTERN = /startxref\s+\d+[\r\n\s]+%%EOF/;

function hasValidPdfHeaderAndEof(bytes: Uint8Array): boolean {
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

function isEncryptedPdfError(err: unknown): boolean {
  if (err instanceof EncryptedPDFError) {
    return true;
  }
  if (err instanceof Error) {
    return (
      err.name === 'EncryptedPDFError' ||
      /Input document to `PDFDocument\.load` is encrypted/i.test(err.message)
    );
  }
  return false;
}

/**
 * Validates PDF structural integrity without executing JavaScript, active
 * actions, embedded attachments, or rendering page contents.
 */
export async function validatePdfStructure(
  bytes: Uint8Array,
  limits: StructuralLimits = {},
): Promise<StructuralValidationMetadata> {
  const maxPages = limits.maxPdfPages ?? MAX_PDF_PAGES;

  if (!hasValidPdfHeaderAndEof(bytes)) {
    throw new StructuralValidationError(
      'MALFORMED_PDF',
      'The PDF file is truncated, missing required end-of-file markers, or malformed.',
      400,
    );
  }

  let pdfDoc: PDFDocument;
  try {
    pdfDoc = await PDFDocument.load(bytes, {
      ignoreEncryption: false,
      throwOnInvalidObject: true,
      updateMetadata: false,
    });
  } catch (err) {
    if (isEncryptedPdfError(err)) {
      throw new StructuralValidationError(
        'ENCRYPTED_PDF',
        'Encrypted or password-protected PDF files are not supported. Please upload an unencrypted PDF.',
        400,
      );
    }

    // Encrypted COS strings/streams can fail strict object parsing before
    // PDFDocument.load inspects trailer /Encrypt; perform a secondary check
    // solely to surface a clear encryption error when applicable.
    try {
      const probe = await PDFDocument.load(bytes, {
        ignoreEncryption: false,
        throwOnInvalidObject: false,
        updateMetadata: false,
      });
      if (probe.isEncrypted) {
        throw new StructuralValidationError(
          'ENCRYPTED_PDF',
          'Encrypted or password-protected PDF files are not supported. Please upload an unencrypted PDF.',
          400,
        );
      }
    } catch (probeErr) {
      if (probeErr instanceof StructuralValidationError) {
        throw probeErr;
      }
      if (isEncryptedPdfError(probeErr)) {
        throw new StructuralValidationError(
          'ENCRYPTED_PDF',
          'Encrypted or password-protected PDF files are not supported. Please upload an unencrypted PDF.',
          400,
        );
      }
    }

    throw new StructuralValidationError(
      'MALFORMED_PDF',
      'The PDF file is malformed, corrupted, or unsupported and cannot be processed.',
      400,
    );
  }

  if (pdfDoc.isEncrypted) {
    throw new StructuralValidationError(
      'ENCRYPTED_PDF',
      'Encrypted or password-protected PDF files are not supported. Please upload an unencrypted PDF.',
      400,
    );
  }

  let pageCount: number;
  try {
    pageCount = pdfDoc.getPageCount();
  } catch {
    throw new StructuralValidationError(
      'MALFORMED_PDF',
      'The PDF page structure is corrupted and cannot be read.',
      400,
    );
  }

  if (!Number.isInteger(pageCount) || pageCount < 1) {
    throw new StructuralValidationError(
      'MALFORMED_PDF',
      'The PDF document contains no valid pages.',
      400,
    );
  }

  if (pageCount > maxPages) {
    throw new StructuralValidationError(
      'PAGE_LIMIT_EXCEEDED',
      `PDF exceeds the maximum allowed limit of ${maxPages} pages.`,
      413,
    );
  }

  try {
    const pages = pdfDoc.getPages();
    if (pages.length !== pageCount) {
      throw new Error('Page tree mismatch');
    }
    for (const page of pages) {
      const size = page.getSize();
      if (
        !Number.isFinite(size.width) ||
        !Number.isFinite(size.height) ||
        size.width <= 0 ||
        size.height <= 0
      ) {
        throw new Error('Invalid page dimensions');
      }

      const rawContents = page.node.Contents();
      if (rawContents instanceof PDFRef) {
        const resolved = pdfDoc.context.lookup(rawContents);
        if (!resolved) {
          throw new Error('Missing referenced page contents');
        }
      }
    }
  } catch {
    throw new StructuralValidationError(
      'MALFORMED_PDF',
      'The PDF page tree or page content references are corrupted.',
      400,
    );
  }

  return {
    valid: true,
    fileType: 'pdf',
    pageCount,
  };
}
