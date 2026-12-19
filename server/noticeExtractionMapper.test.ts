import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ImageOcrError,
  type ImageOcrErrorCode,
  type ImageOcrHttpStatus,
} from './imageOcrErrors.ts';
import type {ImageOcrResult} from './imageOcrExtractor.ts';
import {
  OCR_CONFIDENCE_DISCLAIMER,
  classifyOcrConfidenceBand,
  mapImageOcrErrorToResponse,
  mapImageOcrResultToResponse,
} from './noticeExtractionMapper.ts';
import type {
  ImageNoticeExtractionSuccessResponse,
  NoticeExtractionSuccessResponse,
  PdfNoticeExtractionSuccessResponse,
} from '../src/types/notice.ts';

function makeBaseResult(overrides: Partial<ImageOcrResult> = {}): ImageOcrResult {
  return {
    text: 'ANNUAL FEE NOTICE\nPay tuition fees by 15 April.',
    languageMode: 'eng+hin',
    confidence: 88.5,
    selectedOrientation: 0,
    orientationFallbackUsed: false,
    candidateAttempts: 1,
    durationMs: 420,
    status: 'extracted',
    isComplete: true,
    inkCoverageRatio: 0.985,
    sourceType: 'png',
    width: 960,
    height: 640,
    ...overrides,
  };
}

const INTERNAL_LEAK_REGEX =
  /worker|tesseract|traineddata|langpath|noticelens-ocr-lang|node_modules|maxoldgenerationsize|maxyounggenerationsize|stack|\/app\/|c:\\/i;

test('classifyOcrConfidenceBand handles exact boundary thresholds (59, 60, 74, 75)', () => {
  assert.equal(classifyOcrConfidenceBand(0), 'low');
  assert.equal(classifyOcrConfidenceBand(59), 'low');
  assert.equal(classifyOcrConfidenceBand(59.99), 'low');
  assert.equal(classifyOcrConfidenceBand(60), 'medium');
  assert.equal(classifyOcrConfidenceBand(74), 'medium');
  assert.equal(classifyOcrConfidenceBand(74.99), 'medium');
  assert.equal(classifyOcrConfidenceBand(75), 'high');
  assert.equal(classifyOcrConfidenceBand(100), 'high');
});

test('mapImageOcrResultToResponse maps complete extraction faithfully and strips internal fields', () => {
  const inputWithInternalNoise = {
    ...makeBaseResult({
      confidence: 75,
      selectedOrientation: 90,
      orientationFallbackUsed: true,
      candidateAttempts: 4,
    }),
    workerId: 7,
    langPath: '/tmp/noticelens-ocr-lang-xyz',
    uncapturedInkPixels: 42,
    psmMode: 'sparse_text',
  } as ImageOcrResult;

  const mapped = mapImageOcrResultToResponse({
    documentId: 'doc_test123',
    result: inputWithInternalNoise,
  });

  assert.equal(mapped.ok, true);
  if (!mapped.ok) return;

  assert.equal(mapped.httpStatus, 200);
  assert.equal(mapped.body.documentId, 'doc_test123');
  assert.equal(mapped.body.sourceType, 'png');
  assert.equal(mapped.body.pipeline, 'image_ocr');
  assert.equal(mapped.body.extractionStatus, 'complete');
  assert.equal(mapped.body.isComplete, true);
  assert.equal(mapped.body.completeness.isComplete, true);
  assert.equal(mapped.body.completeness.inkCoverageRatio, 0.985);
  assert.equal(mapped.body.confidence.score, 75);
  assert.equal(mapped.body.confidence.band, 'high');
  assert.equal(mapped.body.confidence.disclaimer, OCR_CONFIDENCE_DISCLAIMER);
  assert.equal(mapped.body.warning, undefined);
  assert.deepEqual(mapped.body.sourceMetadata, {
    languageMode: 'eng+hin',
    width: 960,
    height: 640,
    selectedOrientation: 90,
    orientationCorrected: true,
    durationMs: 420,
  });

  const serialized = JSON.stringify(mapped.body);
  assert.equal('candidateAttempts' in mapped.body.sourceMetadata, false);
  assert.equal('workerId' in mapped.body, false);
  assert.equal('langPath' in mapped.body, false);
  assert.doesNotMatch(serialized, INTERNAL_LEAK_REGEX);
});

test('mapImageOcrResultToResponse enforces medium confidence boundary (60, 74) and partial vs low_confidence rules', () => {
  const complete60 = mapImageOcrResultToResponse({
    documentId: 'doc_60',
    result: makeBaseResult({confidence: 60}),
  });
  assert.equal(complete60.ok, true);
  if (complete60.ok) {
    assert.equal(complete60.body.extractionStatus, 'complete');
    assert.equal(complete60.body.isComplete, true);
    assert.equal(complete60.body.confidence.band, 'medium');
    assert.equal(complete60.body.warning, undefined);
  }

  const complete74 = mapImageOcrResultToResponse({
    documentId: 'doc_74',
    result: makeBaseResult({confidence: 74}),
  });
  assert.equal(complete74.ok, true);
  if (complete74.ok) {
    assert.equal(complete74.body.extractionStatus, 'complete');
    assert.equal(complete74.body.confidence.band, 'medium');
  }

  const low59 = mapImageOcrResultToResponse({
    documentId: 'doc_59',
    result: makeBaseResult({
      confidence: 59,
      status: 'partial',
      isComplete: false,
      completenessWarning: undefined,
    }),
  });
  assert.equal(low59.ok, true);
  if (low59.ok) {
    assert.equal(low59.body.extractionStatus, 'low_confidence');
    assert.equal(low59.body.isComplete, false);
    assert.equal(low59.body.completeness.isComplete, false);
    assert.equal(low59.body.confidence.band, 'low');
    assert.ok(low59.body.warning && /low.*confidence|confidence.*low/i.test(low59.body.warning));
  }

  const low45GenericWarn = mapImageOcrResultToResponse({
    documentId: 'doc_45',
    result: makeBaseResult({
      confidence: 45,
      status: 'partial',
      isComplete: false,
      completenessWarning: 'Some dark text regions could not be reliably extracted.',
    }),
  });
  assert.equal(low45GenericWarn.ok, true);
  if (low45GenericWarn.ok) {
    assert.equal(low45GenericWarn.body.extractionStatus, 'low_confidence');
    assert.equal(low45GenericWarn.body.isComplete, false);
    assert.match(low45GenericWarn.body.warning ?? '', /confidence is low/i);
  }

  const partial85 = mapImageOcrResultToResponse({
    documentId: 'doc_partial',
    result: makeBaseResult({
      confidence: 85,
      status: 'partial',
      isComplete: false,
      completenessWarning: undefined,
    }),
  });
  assert.equal(partial85.ok, true);
  if (partial85.ok) {
    assert.equal(partial85.body.extractionStatus, 'partial');
    assert.equal(partial85.body.isComplete, false);
    assert.equal(partial85.body.completeness.isComplete, false);
    assert.equal(partial85.body.confidence.band, 'high');
    assert.ok(partial85.body.warning && partial85.body.warning.length > 0);
  }
});

test('mapImageOcrResultToResponse never promotes contradictory status/completeness or low-confidence results to complete', () => {
  // Contradiction 1: status='extracted' but isComplete=false
  const contradictionA = mapImageOcrResultToResponse({
    documentId: 'doc_c1',
    result: makeBaseResult({
      status: 'extracted',
      isComplete: false,
      confidence: 91,
    }),
  });
  assert.equal(contradictionA.ok, true);
  if (contradictionA.ok) {
    assert.equal(contradictionA.body.extractionStatus, 'partial');
    assert.equal(contradictionA.body.isComplete, false);
    assert.equal(contradictionA.body.completeness.isComplete, false);
    assert.ok(contradictionA.body.warning);
  }

  // Contradiction 2: status='partial' but isComplete=true
  const contradictionB = mapImageOcrResultToResponse({
    documentId: 'doc_c2',
    result: makeBaseResult({
      status: 'partial',
      isComplete: true,
      confidence: 88,
    }),
  });
  assert.equal(contradictionB.ok, true);
  if (contradictionB.ok) {
    assert.equal(contradictionB.body.extractionStatus, 'partial');
    assert.equal(contradictionB.body.isComplete, false);
    assert.equal(contradictionB.body.completeness.isComplete, false);
    assert.ok(contradictionB.body.warning);
  }

  // Contradiction 3: status='extracted' and isComplete=true, but confidence=59 (<60)
  const contradictionC = mapImageOcrResultToResponse({
    documentId: 'doc_c3',
    result: makeBaseResult({
      status: 'extracted',
      isComplete: true,
      confidence: 59,
    }),
  });
  assert.equal(contradictionC.ok, true);
  if (contradictionC.ok) {
    assert.equal(contradictionC.body.extractionStatus, 'low_confidence');
    assert.equal(contradictionC.body.isComplete, false);
    assert.equal(contradictionC.body.completeness.isComplete, false);
    assert.ok(contradictionC.body.warning);
  }
});

test('mapImageOcrResultToResponse handles empty text, missing/leaked warnings, and malformed numbers safely', () => {
  const emptyText = mapImageOcrResultToResponse({
    documentId: 'doc_empty',
    result: makeBaseResult({text: '   \n\t  '}),
  });
  assert.equal(emptyText.ok, false);
  if (!emptyText.ok) {
    assert.equal(emptyText.httpStatus, 422);
    assert.equal(emptyText.body.code, 'EMPTY_OR_UNREADABLE_DOCUMENT');
    assert.equal(emptyText.body.documentId, 'doc_empty');
  }

  const leakedWarning = mapImageOcrResultToResponse({
    documentId: 'doc_leak_warn',
    result: makeBaseResult({
      status: 'partial',
      isComplete: false,
      confidence: 80,
      completenessWarning:
        'Tesseract worker failed at /tmp/noticelens-ocr-lang-123/eng.traineddata.gz',
    }),
  });
  assert.equal(leakedWarning.ok, true);
  if (leakedWarning.ok) {
    assert.equal(leakedWarning.body.extractionStatus, 'partial');
    assert.ok(leakedWarning.body.warning);
    assert.doesNotMatch(leakedWarning.body.warning, INTERNAL_LEAK_REGEX);
  }

  const nanConfidence = mapImageOcrResultToResponse({
    documentId: 'doc_nan',
    result: makeBaseResult({confidence: Number.NaN}),
  });
  assert.equal(nanConfidence.ok, false);
  if (!nanConfidence.ok) {
    assert.equal(nanConfidence.httpStatus, 500);
    assert.equal(nanConfidence.body.code, 'INTERNAL_PROCESSING_ERROR');
  }

  const badDocId = mapImageOcrResultToResponse({
    documentId: '   ',
    result: makeBaseResult(),
  });
  assert.equal(badDocId.ok, false);
  if (!badDocId.ok) {
    assert.equal(badDocId.httpStatus, 400);
    assert.equal(badDocId.body.code, 'INVALID_REQUEST');
  }
});

test('mapImageOcrErrorToResponse maps every ImageOcrErrorCode and unknown errors safely without leaking internals', () => {
  const expected: Array<
    [ImageOcrErrorCode, ImageOcrHttpStatus, string, number | undefined]
  > = [
    ['DOCUMENT_NOT_FOUND', 404, 'DOCUMENT_NOT_FOUND', undefined],
    ['UNSUPPORTED_IMAGE_INPUT', 400, 'UNSUPPORTED_DOCUMENT', undefined],
    ['MALFORMED_IMAGE', 400, 'INVALID_REQUEST', undefined],
    ['OCR_ABORTED', 400, 'INVALID_REQUEST', undefined],
    [
      'DIMENSION_LIMIT_EXCEEDED',
      413,
      'DOCUMENT_PROCESSING_LIMIT_OR_TIMEOUT',
      undefined,
    ],
    [
      'PIXEL_LIMIT_EXCEEDED',
      413,
      'DOCUMENT_PROCESSING_LIMIT_OR_TIMEOUT',
      undefined,
    ],
    [
      'OCR_OUTPUT_LIMIT_EXCEEDED',
      413,
      'DOCUMENT_PROCESSING_LIMIT_OR_TIMEOUT',
      undefined,
    ],
    ['OCR_TIMEOUT', 413, 'DOCUMENT_PROCESSING_LIMIT_OR_TIMEOUT', undefined],
    [
      'WORKER_MEMORY_EXCEEDED',
      413,
      'DOCUMENT_PROCESSING_LIMIT_OR_TIMEOUT',
      undefined,
    ],
    ['EMPTY_OCR_OUTPUT', 422, 'EMPTY_OR_UNREADABLE_DOCUMENT', undefined],
    ['UNUSABLE_OCR_OUTPUT', 422, 'EMPTY_OR_UNREADABLE_DOCUMENT', undefined],
    ['OCR_CAPACITY_UNAVAILABLE', 503, 'SERVICE_UNAVAILABLE', 5],
    ['OCR_SERVICE_DISPOSED', 503, 'SERVICE_UNAVAILABLE', 5],
    ['OCR_LANGUAGE_DATA_ERROR', 500, 'INTERNAL_PROCESSING_ERROR', undefined],
    ['INTERNAL_OCR_ERROR', 500, 'INTERNAL_PROCESSING_ERROR', undefined],
  ];

  for (const [code, status, publicCode, retryAfter] of expected) {
    const rawSensitiveErr = new ImageOcrError(
      code,
      `Worker 99 crashed in /app/applet/server/imageOcrWorker.ts (maxOldGenerationSizeMb=384) tesseract langPath=/tmp/noticelens-ocr-lang-abc\n    at run (/app/applet/server/x.ts:10:2)`,
      status,
    );
    const mapped = mapImageOcrErrorToResponse(rawSensitiveErr, 'doc_err_1');
    assert.equal(mapped.httpStatus, status, `Status mismatch for ${code}`);
    assert.equal(mapped.body.code, publicCode, `Code mismatch for ${code}`);
    assert.equal(mapped.retryAfterSeconds, retryAfter);
    assert.equal(mapped.body.documentId, 'doc_err_1');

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
      'Tesseract worker exited (code 137) at /app/applet/server/imageOcrWorker.ts:50',
    ),
    'raw string failure /tmp/noticelens-ocr-lang-1',
    null,
    undefined,
  ]) {
    const mapped = mapImageOcrErrorToResponse(unknownErr, 'doc_unk');
    assert.equal(mapped.httpStatus, 500);
    assert.equal(mapped.body.code, 'INTERNAL_PROCESSING_ERROR');
    assert.equal(mapped.body.documentId, 'doc_unk');
    assert.doesNotMatch(JSON.stringify(mapped.body), INTERNAL_LEAK_REGEX);
  }
});

test('NoticeExtractionSuccessResponse supports backward-compatible union narrowing by pipeline without PDF confidence', () => {
  const mappedImage = mapImageOcrResultToResponse({
    documentId: 'doc_img_compat',
    result: makeBaseResult(),
  });
  assert.equal(mappedImage.ok, true);
  if (!mappedImage.ok) return;

  const imageAsUnion: NoticeExtractionSuccessResponse = mappedImage.body;
  const pdfAsUnion: NoticeExtractionSuccessResponse = {
    documentId: 'doc_pdf_compat',
    sourceType: 'pdf',
    pipeline: 'pdf_native',
    extractionStatus: 'partial',
    isComplete: false,
    text: 'Page 1 notice text',
    completeness: {
      isComplete: false,
      pageCount: 3,
      extractedPageCount: 1,
      nativeTextPages: [1],
      unextractedPages: [2],
      blankPages: [3],
      textNormalization: 'whitespace_and_line_breaks',
      pageBoundarySeparator: '\n\n',
    },
    warning: 'One page could not be read via native text extraction.',
    sourceMetadata: {
      extractor: 'pdfjs_native',
      activeScriptingDisabled: true,
      pageCount: 3,
      extractedPageCount: 1,
      durationMs: 45,
      pages: [
        {
          pageNumber: 1,
          status: 'native_text',
          hasExtractableText: true,
          characterCount: 18,
          meaningfulCharacterCount: 15,
          hasImages: false,
        },
        {
          pageNumber: 2,
          status: 'non_native_or_blank_text',
          hasExtractableText: false,
          characterCount: 0,
          meaningfulCharacterCount: 0,
          hasImages: true,
        },
        {
          pageNumber: 3,
          status: 'blank',
          hasExtractableText: false,
          characterCount: 0,
          meaningfulCharacterCount: 0,
          hasImages: false,
        },
      ],
    },
  };

  function readPipelineSummary(resp: NoticeExtractionSuccessResponse): {
    pipeline: string;
    confidenceScore?: number;
    pageCount?: number;
  } {
    if (resp.pipeline === 'image_ocr') {
      const narrowed: ImageNoticeExtractionSuccessResponse = resp;
      return {
        pipeline: narrowed.pipeline,
        confidenceScore: narrowed.confidence.score,
      };
    }
    const narrowedPdf: PdfNoticeExtractionSuccessResponse = resp;
    return {
      pipeline: narrowedPdf.pipeline,
      pageCount: narrowedPdf.completeness.pageCount,
    };
  }

  assert.deepEqual(readPipelineSummary(imageAsUnion), {
    pipeline: 'image_ocr',
    confidenceScore: 88.5,
  });
  assert.deepEqual(readPipelineSummary(pdfAsUnion), {
    pipeline: 'pdf_native',
    pageCount: 3,
  });
  assert.equal('confidence' in pdfAsUnion, false);
  assert.deepEqual(pdfAsUnion.completeness.nativeTextPages, [1]);
  assert.deepEqual(pdfAsUnion.completeness.unextractedPages, [2]);
  assert.deepEqual(pdfAsUnion.completeness.blankPages, [3]);
});

