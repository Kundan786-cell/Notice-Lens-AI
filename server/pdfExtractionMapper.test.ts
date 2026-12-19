import assert from 'node:assert/strict';
import test from 'node:test';
import type {
  NoticeExtractionSuccessResponse,
  PdfNoticeExtractionSuccessResponse,
} from '../src/types/notice.ts';
import {
  mapPdfExtractionErrorToResponse,
  mapPdfExtractionResultToResponse,
} from './pdfExtractionMapper.ts';
import {
  PdfExtractionError,
  type ExtractedPdfPage,
  type PdfExtractionErrorCode,
  type PdfExtractionHttpStatus,
  type PdfExtractionResult,
} from './pdfTextExtractor.ts';

function makePage(
  pageNumber: number,
  overrides: Partial<ExtractedPdfPage> = {},
): ExtractedPdfPage {
  const text = overrides.text ?? `Page ${pageNumber}: School circular notice text.`;
  return {
    pageNumber,
    text,
    characterCount: text.length,
    meaningfulCharacterCount: text.replace(/[^\p{L}\p{M}\p{N}]/gu, '').length,
    classification: 'native_text',
    requiresOcr: false,
    hasImages: false,
    ...overrides,
  };
}

function makeBasePdfResult(
  overrides: Partial<PdfExtractionResult> = {},
): PdfExtractionResult {
  const pages = overrides.pages ?? [makePage(1)];
  return {
    pageCount: pages.length,
    status: 'extracted',
    fullText: pages
      .map((p) => p.text)
      .filter((t) => t.length > 0)
      .join('\n\n'),
    pages,
    nativeTextPages: pages
      .filter((p) => p.classification === 'native_text')
      .map((p) => p.pageNumber),
    ocrRequiredPages: pages
      .filter((p) => p.requiresOcr)
      .map((p) => p.pageNumber),
    blankPages: pages
      .filter((p) => p.classification === 'blank')
      .map((p) => p.pageNumber),
    durationMs: 38,
    ...overrides,
  };
}

const INTERNAL_LEAK_REGEX =
  /(\bworker\b|worker_threads|pdfjs-dist|pdfextractionworker|node_modules|maxoldgenerationsize|maxyounggenerationsize|err_worker_|stack\b|\bat\s+[a-z0-9_$.]+\s*\(|(?:\/[a-z0-9._-]+){2,}|[a-z]:\\)/i;

test('mapPdfExtractionResultToResponse maps complete native PDF accurately without confidence or duplicated page text', () => {
  const page1 = makePage(1, {text: 'ANNUAL DAY NOTICE\nReport at 9:00 AM.'});
  const page2 = makePage(2, {
    text: 'प्रधानाचार्य सूचना: कृपया प्रवेश पत्र लाएं।',
  });
  const noisyResult = {
    ...makeBasePdfResult({pages: [page1, page2], durationMs: 42.7}),
    workerId: 9,
    internalBufferPath: '/tmp/secret-pdf.pdf',
  } as PdfExtractionResult;

  const mapped = mapPdfExtractionResultToResponse({
    documentId: 'doc_pdf_complete',
    result: noisyResult,
  });

  assert.equal(mapped.ok, true);
  if (!mapped.ok) return;

  assert.equal(mapped.httpStatus, 200);
  const unionBody: NoticeExtractionSuccessResponse = mapped.body;
  assert.equal(unionBody.pipeline, 'pdf_native');
  if (unionBody.pipeline !== 'pdf_native') return;

  const body: PdfNoticeExtractionSuccessResponse = unionBody;
  assert.equal(body.documentId, 'doc_pdf_complete');
  assert.equal(body.sourceType, 'pdf');
  assert.equal(body.pipeline, 'pdf_native');
  assert.equal(body.extractionStatus, 'complete');
  assert.equal(body.isComplete, true);
  assert.equal(body.warning, undefined);
  assert.equal(
    body.text,
    'ANNUAL DAY NOTICE\nReport at 9:00 AM.\n\nप्रधानाचार्य सूचना: कृपया प्रवेश पत्र लाएं।',
  );
  assert.equal('confidence' in body, false);

  assert.deepEqual(body.completeness, {
    isComplete: true,
    pageCount: 2,
    extractedPageCount: 2,
    nativeTextPages: [1, 2],
    unextractedPages: [],
    blankPages: [],
    textNormalization: 'whitespace_and_line_breaks',
    pageBoundarySeparator: '\n\n',
  });

  assert.deepEqual(body.sourceMetadata, {
    extractor: 'pdfjs_native',
    activeScriptingDisabled: true,
    pageCount: 2,
    extractedPageCount: 2,
    durationMs: 42,
    pages: [
      {
        pageNumber: 1,
        status: 'native_text',
        hasExtractableText: true,
        characterCount: page1.characterCount,
        meaningfulCharacterCount: page1.meaningfulCharacterCount,
        hasImages: false,
      },
      {
        pageNumber: 2,
        status: 'native_text',
        hasExtractableText: true,
        characterCount: page2.characterCount,
        meaningfulCharacterCount: page2.meaningfulCharacterCount,
        hasImages: false,
      },
    ],
  });

  for (const metaPage of body.sourceMetadata.pages) {
    assert.equal('text' in metaPage, false);
    assert.equal('requiresOcr' in metaPage, false);
  }
  assert.equal('workerId' in body, false);
  assert.equal('internalBufferPath' in body, false);
  assert.doesNotMatch(JSON.stringify(body), INTERNAL_LEAK_REGEX);
});

test('mapPdfExtractionResultToResponse maps extracted PDF with blank pages to 200 complete and preserves blank metadata', () => {
  const pages = [
    makePage(1, {text: 'Exam Time Table: Mathematics on Monday.'}),
    makePage(2, {
      text: '',
      characterCount: 0,
      meaningfulCharacterCount: 0,
      classification: 'blank',
      requiresOcr: false,
      hasImages: false,
    }),
  ];
  const mapped = mapPdfExtractionResultToResponse({
    documentId: 'doc_pdf_blank_trailing',
    result: makeBasePdfResult({pages, status: 'extracted'}),
  });

  assert.equal(mapped.ok, true);
  if (!mapped.ok) return;

  assert.equal(mapped.httpStatus, 200);
  assert.equal(mapped.body.extractionStatus, 'complete');
  assert.equal(mapped.body.isComplete, true);
  assert.equal(mapped.body.warning, undefined);
  assert.equal('confidence' in mapped.body, false);
  assert.deepEqual(mapped.body.completeness.nativeTextPages, [1]);
  assert.deepEqual(mapped.body.completeness.unextractedPages, []);
  assert.deepEqual(mapped.body.completeness.blankPages, [2]);
  assert.equal(mapped.body.completeness.pageCount, 2);
  assert.equal(mapped.body.completeness.extractedPageCount, 1);
  assert.equal(mapped.body.sourceMetadata.pages[1]?.status, 'blank');
  assert.equal(mapped.body.sourceMetadata.pages[1]?.hasExtractableText, false);
});

test('mapPdfExtractionResultToResponse maps partial_ocr_required accurately without promising OCR fallback or misclaiming scanned pages', () => {
  // 1. Mixed PDF where page 2 actually has images -> image-based explanation, no OCR promise
  const imageMixedPages = [
    makePage(1, {text: 'Transport circular for Bus Route 4.'}),
    makePage(2, {
      text: '',
      characterCount: 0,
      meaningfulCharacterCount: 0,
      classification: 'requires_ocr',
      requiresOcr: true,
      hasImages: true,
    }),
    makePage(3, {
      text: '',
      characterCount: 0,
      meaningfulCharacterCount: 0,
      classification: 'blank',
      requiresOcr: false,
      hasImages: false,
    }),
  ];
  const mappedWithImage = mapPdfExtractionResultToResponse({
    documentId: 'doc_pdf_partial_img',
    result: makeBasePdfResult({
      pages: imageMixedPages,
      status: 'partial_ocr_required',
    }),
  });

  assert.equal(mappedWithImage.ok, true);
  if (!mappedWithImage.ok) return;

  assert.equal(mappedWithImage.httpStatus, 200);
  assert.equal(mappedWithImage.body.extractionStatus, 'partial');
  assert.equal(mappedWithImage.body.isComplete, false);
  assert.equal(mappedWithImage.body.completeness.isComplete, false);
  assert.equal('confidence' in mappedWithImage.body, false);
  assert.deepEqual(mappedWithImage.body.completeness.nativeTextPages, [1]);
  assert.deepEqual(mappedWithImage.body.completeness.unextractedPages, [2]);
  assert.deepEqual(mappedWithImage.body.completeness.blankPages, [3]);
  assert.equal(
    mappedWithImage.body.sourceMetadata.pages[1]?.status,
    'non_native_or_blank_text',
  );
  assert.equal(mappedWithImage.body.sourceMetadata.pages[1]?.hasImages, true);
  assert.match(mappedWithImage.body.warning ?? '', /1 of 3 pages/i);
  assert.match(mappedWithImage.body.warning ?? '', /\b2\b/);
  assert.doesNotMatch(
    mappedWithImage.body.warning ?? '',
    /\bocr\b|fallback|will be processed/i,
  );

  // 2. Mixed PDF where page 2 has NO images (hasImages: false, e.g. vector graphics / 2-char token)
  // Warning must NOT claim page 2 is scanned/image-based!
  const nonImageMixedPages = [
    makePage(1, {text: 'Sports schedule notice for Class 8.'}),
    makePage(2, {
      text: '2',
      characterCount: 1,
      meaningfulCharacterCount: 1,
      classification: 'requires_ocr',
      requiresOcr: true,
      hasImages: false,
    }),
  ];
  const mappedNoImage = mapPdfExtractionResultToResponse({
    documentId: 'doc_pdf_partial_vector',
    result: makeBasePdfResult({
      pages: nonImageMixedPages,
      status: 'partial_ocr_required',
    }),
  });

  assert.equal(mappedNoImage.ok, true);
  if (!mappedNoImage.ok) return;
  assert.equal(mappedNoImage.body.extractionStatus, 'partial');
  assert.equal(mappedNoImage.body.isComplete, false);
  assert.doesNotMatch(mappedNoImage.body.warning ?? '', /scanned|image-based/i);
  assert.match(mappedNoImage.body.warning ?? '', /\b2\b/);
});

test('mapPdfExtractionResultToResponse maps scanned, empty, incidental-text, and whitespace PDFs to 422', () => {
  // 1. Fully scanned PDF (hasImages: true)
  const scanned = mapPdfExtractionResultToResponse({
    documentId: 'doc_pdf_scanned',
    result: makeBasePdfResult({
      status: 'ocr_required',
      pages: [
        makePage(1, {
          text: '',
          characterCount: 0,
          meaningfulCharacterCount: 0,
          classification: 'requires_ocr',
          requiresOcr: true,
          hasImages: true,
        }),
      ],
    }),
  });
  assert.equal(scanned.ok, false);
  if (!scanned.ok) {
    assert.equal(scanned.httpStatus, 422);
    assert.equal(scanned.body.code, 'EMPTY_OR_UNREADABLE_DOCUMENT');
    assert.equal(scanned.body.documentId, 'doc_pdf_scanned');
    assert.doesNotMatch(scanned.body.message, /fallback|\bocr\b/i);
  }

  // 2. Empty blank PDF
  const empty = mapPdfExtractionResultToResponse({
    documentId: 'doc_pdf_empty',
    result: makeBasePdfResult({
      status: 'empty',
      pages: [
        makePage(1, {
          text: '',
          characterCount: 0,
          meaningfulCharacterCount: 0,
          classification: 'blank',
          requiresOcr: false,
          hasImages: false,
        }),
      ],
    }),
  });
  assert.equal(empty.ok, false);
  if (!empty.ok) {
    assert.equal(empty.httpStatus, 422);
    assert.equal(empty.body.code, 'EMPTY_OR_UNREADABLE_DOCUMENT');
  }

  // 3. Incidental 1-11 character text with NO native text pages (even if fullText is non-empty!)
  // Must NOT claim scanned when hasImages is false.
  const incidental = mapPdfExtractionResultToResponse({
    documentId: 'doc_pdf_incidental',
    result: makeBasePdfResult({
      status: 'ocr_required',
      fullText: 'Page 1',
      pages: [
        makePage(1, {
          text: 'Page 1',
          characterCount: 6,
          meaningfulCharacterCount: 5,
          classification: 'requires_ocr',
          requiresOcr: true,
          hasImages: false,
        }),
      ],
    }),
  });
  assert.equal(incidental.ok, false);
  if (!incidental.ok) {
    assert.equal(incidental.httpStatus, 422);
    assert.equal(incidental.body.code, 'EMPTY_OR_UNREADABLE_DOCUMENT');
    assert.doesNotMatch(incidental.body.message, /scanned|image-based/i);
  }

  // 4. Contradictory status='extracted' with whitespace-only fullText -> 422
  const whitespace = mapPdfExtractionResultToResponse({
    documentId: 'doc_pdf_ws',
    result: makeBasePdfResult({
      status: 'extracted',
      fullText: '   \n\t  ',
      pages: [makePage(1, {text: '   '})],
    }),
  });
  assert.equal(whitespace.ok, false);
  if (!whitespace.ok) {
    assert.equal(whitespace.httpStatus, 422);
    assert.equal(whitespace.body.code, 'EMPTY_OR_UNREADABLE_DOCUMENT');
  }

  // 5. Contradictory status='extracted' with no nativeTextPages -> 422
  const noNative = mapPdfExtractionResultToResponse({
    documentId: 'doc_pdf_no_native',
    result: makeBasePdfResult({
      status: 'extracted',
      fullText: '123',
      pages: [
        makePage(1, {
          text: '123',
          characterCount: 3,
          meaningfulCharacterCount: 3,
          classification: 'requires_ocr',
          requiresOcr: true,
          hasImages: false,
        }),
      ],
    }),
  });
  assert.equal(noNative.ok, false);
  if (!noNative.ok) {
    assert.equal(noNative.httpStatus, 422);
    assert.equal(noNative.body.code, 'EMPTY_OR_UNREADABLE_DOCUMENT');
  }
});

test('mapPdfExtractionResultToResponse rejects invalid documentId and contradictory/malformed result invariants cleanly', () => {
  const badDocId = mapPdfExtractionResultToResponse({
    documentId: '   ',
    result: makeBasePdfResult(),
  });
  assert.equal(badDocId.ok, false);
  if (!badDocId.ok) {
    assert.equal(badDocId.httpStatus, 400);
    assert.equal(badDocId.body.code, 'INVALID_REQUEST');
  }

  // Contradictory status='extracted' with ocrRequiredPages=[2] -> downgraded truthfully to partial
  const contradictoryPartial = mapPdfExtractionResultToResponse({
    documentId: 'doc_pdf_contra_partial',
    result: makeBasePdfResult({
      status: 'extracted',
      pages: [
        makePage(1, {text: 'Valid native page text here.'}),
        makePage(2, {
          text: '',
          characterCount: 0,
          meaningfulCharacterCount: 0,
          classification: 'requires_ocr',
          requiresOcr: true,
          hasImages: true,
        }),
      ],
    }),
  });
  assert.equal(contradictoryPartial.ok, true);
  if (contradictoryPartial.ok) {
    assert.equal(contradictoryPartial.body.extractionStatus, 'partial');
    assert.equal(contradictoryPartial.body.isComplete, false);
    assert.ok(contradictoryPartial.body.warning);
  }

  // Malformed invariants -> sanitized 500 INTERNAL_PROCESSING_ERROR
  const invalidCases: Array<Partial<PdfExtractionResult>> = [
    {pageCount: 0, pages: []},
    {pageCount: 2, pages: [makePage(1)]}, // length mismatch
    {durationMs: Number.NaN},
    {nativeTextPages: [1, 1], pageCount: 2, pages: [makePage(1), makePage(2)]}, // duplicate
    {nativeTextPages: [1], ocrRequiredPages: [1], pages: [makePage(1)]}, // overlapping buckets
    {pages: [makePage(1, {classification: 'native_text', requiresOcr: true})]}, // classification/flag mismatch
    {pages: [makePage(1, {pageNumber: 99})]}, // out-of-range 1-based page number
  ];

  for (const badPatch of invalidCases) {
    const res = mapPdfExtractionResultToResponse({
      documentId: 'doc_pdf_invalid_invariants',
      result: makeBasePdfResult(badPatch),
    });
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.httpStatus, 500);
      assert.equal(res.body.code, 'INTERNAL_PROCESSING_ERROR');
      assert.doesNotMatch(JSON.stringify(res.body), INTERNAL_LEAK_REGEX);
    }
  }
});

test('mapPdfExtractionErrorToResponse maps every PdfExtractionErrorCode and unknown errors safely without leaking internals', () => {
  const expected: Array<
    [PdfExtractionErrorCode, PdfExtractionHttpStatus, string, number | undefined]
  > = [
    ['DOCUMENT_NOT_FOUND', 404, 'DOCUMENT_NOT_FOUND', undefined],
    ['UNSUPPORTED_DOCUMENT_TYPE', 400, 'UNSUPPORTED_DOCUMENT', undefined],
    ['MALFORMED_PDF', 400, 'INVALID_REQUEST', undefined],
    ['ENCRYPTED_PDF', 400, 'INVALID_REQUEST', undefined],
    ['EXTRACTION_ABORTED', 400, 'INVALID_REQUEST', undefined],
    [
      'PAGE_LIMIT_EXCEEDED',
      413,
      'DOCUMENT_PROCESSING_LIMIT_OR_TIMEOUT',
      undefined,
    ],
    [
      'EXTRACTION_TIMEOUT',
      413,
      'DOCUMENT_PROCESSING_LIMIT_OR_TIMEOUT',
      undefined,
    ],
    [
      'WORKER_MEMORY_EXCEEDED',
      413,
      'DOCUMENT_PROCESSING_LIMIT_OR_TIMEOUT',
      undefined,
    ],
    ['EXTRACTION_CAPACITY_UNAVAILABLE', 503, 'SERVICE_UNAVAILABLE', 5],
    ['EXTRACTION_SERVICE_DISPOSED', 503, 'SERVICE_UNAVAILABLE', 5],
    ['INTERNAL_EXTRACTION_ERROR', 500, 'INTERNAL_PROCESSING_ERROR', undefined],
  ];

  for (const [code, status, publicCode, retryAfter] of expected) {
    const rawSensitiveErr = new PdfExtractionError(
      code,
      `PDF extraction worker exited unexpectedly (code 137) in /app/applet/server/pdfExtractionWorker.ts (maxOldGenerationSizeMb=256) pdfjs\n    at run (/app/applet/server/x.ts:10:2)`,
      status,
    );
    const mapped = mapPdfExtractionErrorToResponse(rawSensitiveErr, 'doc_pdf_err');
    assert.equal(mapped.httpStatus, status, `Status mismatch for ${code}`);
    assert.equal(mapped.body.code, publicCode, `Code mismatch for ${code}`);
    assert.equal(mapped.retryAfterSeconds, retryAfter);
    assert.equal(mapped.body.documentId, 'doc_pdf_err');

    const serialized = JSON.stringify(mapped.body);
    assert.doesNotMatch(
      serialized,
      INTERNAL_LEAK_REGEX,
      `Internal details leaked for ${code}: ${serialized}`,
    );
    assert.equal('stack' in mapped.body, false);
  }

  for (const unknownErr of [
    new Error(
      'ERR_WORKER_OUT_OF_MEMORY in /app/applet/node_modules/pdfjs-dist at run (/app/server.ts:9:1)',
    ),
    'raw pdf worker string /tmp/secret.pdf',
    null,
    undefined,
  ]) {
    const mapped = mapPdfExtractionErrorToResponse(unknownErr, 'doc_pdf_unk');
    assert.equal(mapped.httpStatus, 500);
    assert.equal(mapped.body.code, 'INTERNAL_PROCESSING_ERROR');
    assert.equal(mapped.body.documentId, 'doc_pdf_unk');
    assert.doesNotMatch(JSON.stringify(mapped.body), INTERNAL_LEAK_REGEX);
  }
});
