import assert from 'node:assert/strict';
import test from 'node:test';
import type {
  ImageNoticeExtractionSuccessResponse,
  PdfNoticeExtractionSuccessResponse,
  UploadNoticeResponse,
} from '../types/notice';
import {
  canRetryExtraction,
  classifyExtractionFailure,
  createNoticeExtractionController,
  DEFAULT_BUSY_RETRY_AFTER_SECONDS,
  DEFAULT_RATE_LIMIT_RETRY_AFTER_SECONDS,
  getRemainingRetrySeconds,
  MAX_SESSION_EXTRACTIONS,
  type NoticeExtractionFileInput,
  type NoticeExtractionSessionState,
  parseRetryAfterSeconds,
  upsertSessionRecord,
  validateExtractionSuccessResponse,
} from './noticeExtraction';

const BASE_TIME_MS = Date.parse('2026-12-20T12:00:00.000Z');
const FUTURE_EXPIRES_AT = new Date(BASE_TIME_MS + 15 * 60 * 1000).toISOString();
const PAST_EXPIRES_AT = new Date(BASE_TIME_MS - 1000).toISOString();

function makeFileInput(overrides: Partial<NoticeExtractionFileInput> = {}): NoticeExtractionFileInput {
  const bytes = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34]);
  return {
    file: new Blob([bytes], {type: 'application/pdf'}),
    fileType: 'pdf',
    name: 'school-notice.pdf',
    size: bytes.byteLength,
    mimeType: 'application/pdf',
    ...overrides,
  };
}

function makeUploadResponse(
  documentId: string,
  overrides: Partial<UploadNoticeResponse> = {},
): UploadNoticeResponse {
  return {
    documentId,
    fileType: 'pdf',
    mimeType: 'application/pdf',
    sizeBytes: 2048,
    expiresAt: FUTURE_EXPIRES_AT,
    ttlSeconds: 900,
    structure: {pageCount: 2},
    message: 'Notice uploaded successfully.',
    ...overrides,
  };
}

function makePdfSuccess(
  documentId: string,
  overrides: Partial<PdfNoticeExtractionSuccessResponse> = {},
): PdfNoticeExtractionSuccessResponse {
  return {
    documentId,
    sourceType: 'pdf',
    pipeline: 'pdf_native',
    extractionStatus: 'complete',
    isComplete: true,
    text: 'Page one notice text.\n\nPage two details.',
    completeness: {
      isComplete: true,
      pageCount: 2,
      extractedPageCount: 2,
      nativeTextPages: [1, 2],
      unextractedPages: [],
      blankPages: [],
      textNormalization: 'whitespace_and_line_breaks',
      pageBoundarySeparator: '\n\n',
    },
    sourceMetadata: {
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
          characterCount: 21,
          meaningfulCharacterCount: 18,
          hasImages: false,
        },
        {
          pageNumber: 2,
          status: 'native_text',
          hasExtractableText: true,
          characterCount: 17,
          meaningfulCharacterCount: 15,
          hasImages: false,
        },
      ],
    },
    ...overrides,
  };
}

function makeImageSuccess(
  documentId: string,
  overrides: Partial<ImageNoticeExtractionSuccessResponse> = {},
): ImageNoticeExtractionSuccessResponse {
  return {
    documentId,
    sourceType: 'png',
    pipeline: 'image_ocr',
    extractionStatus: 'complete',
    isComplete: true,
    text: 'Parent teacher meeting on Friday at 10 AM.',
    confidence: {
      score: 88,
      band: 'high',
      disclaimer: 'OCR confidence is an estimate. Please verify dates and figures.',
    },
    completeness: {
      isComplete: true,
      inkCoverageRatio: 0.24,
    },
    sourceMetadata: {
      languageMode: 'eng+hin',
      width: 1200,
      height: 1600,
      selectedOrientation: 0,
      orientationCorrected: false,
      durationMs: 650,
    },
    ...overrides,
  };
}

function jsonResponse(
  body: unknown,
  status = 200,
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json',
      ...headers,
    },
  });
}

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return {promise, resolve, reject};
}

test('1. Valid PDF complete extraction succeeds with native PDF metadata and no confidence field', async () => {
  const docId = 'doc_pdfComplete0000000001';
  const calls: string[] = [];
  const phases: string[] = [];

  const controller = createNoticeExtractionController({
    now: () => BASE_TIME_MS,
    onStateChange: (next) => phases.push(next.phase),
    fetchImpl: async (input) => {
      const url = String(input);
      calls.push(url);
      if (url === '/api/notices/upload') {
        return jsonResponse(makeUploadResponse(docId), 201);
      }
      if (url === `/api/notices/${docId}/extract`) {
        return jsonResponse(makePdfSuccess(docId), 200);
      }
      throw new Error(`Unexpected URL: ${url}`);
    },
  });

  await controller.startUploadAndExtract(makeFileInput());
  const state = controller.getState();

  assert.deepEqual(calls, [
    '/api/notices/upload',
    `/api/notices/${docId}/extract`,
  ]);
  assert.deepEqual(phases, ['uploading', 'extracting', 'complete']);
  assert.equal(state.phase, 'complete');
  assert.equal(state.isBusy, false);
  assert.equal(state.records.length, 1);
  assert.equal(state.activeRecordId, docId);
  assert.equal(state.records[0].result?.pipeline, 'pdf_native');
  assert.equal(state.records[0].result?.extractionStatus, 'complete');
  assert.equal('confidence' in (state.records[0].result ?? {}), false);
});

test('2. Partial PDF extraction preserves partial status, warning, and unextracted page list', async () => {
  const docId = 'doc_pdfPartial00000000002';
  const partialPdf = makePdfSuccess(docId, {
    extractionStatus: 'partial',
    isComplete: false,
    warning: 'Page 2 contains scanned or non-native content and was not extracted.',
    completeness: {
      isComplete: false,
      pageCount: 2,
      extractedPageCount: 1,
      nativeTextPages: [1],
      unextractedPages: [2],
      blankPages: [],
      textNormalization: 'whitespace_and_line_breaks',
      pageBoundarySeparator: '\n\n',
    },
    sourceMetadata: {
      extractor: 'pdfjs_native',
      activeScriptingDisabled: true,
      pageCount: 2,
      extractedPageCount: 1,
      durationMs: 55,
      pages: [
        {
          pageNumber: 1,
          status: 'native_text',
          hasExtractableText: true,
          characterCount: 21,
          meaningfulCharacterCount: 18,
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
      ],
    },
  });

  const controller = createNoticeExtractionController({
    now: () => BASE_TIME_MS,
    fetchImpl: async (input) => {
      const url = String(input);
      if (url === '/api/notices/upload') {
        return jsonResponse(makeUploadResponse(docId), 201);
      }
      return jsonResponse(partialPdf, 200);
    },
  });

  await controller.startUploadAndExtract(makeFileInput());
  const record = controller.getState().records[0];

  assert.equal(record.phase, 'partial');
  assert.equal(record.result?.extractionStatus, 'partial');
  assert.equal(record.result?.isComplete, false);
  assert.match(record.result?.warning ?? '', /scanned or non-native/i);
  if (record.result?.pipeline === 'pdf_native') {
    assert.deepEqual(record.result.completeness.unextractedPages, [2]);
  } else {
    assert.fail('Expected pdf_native result');
  }
});

test('3. Complete image extraction preserves OCR confidence score, band, and disclaimer', async () => {
  const docId = 'doc_imgComplete0000000003';
  const controller = createNoticeExtractionController({
    now: () => BASE_TIME_MS,
    fetchImpl: async (input) => {
      const url = String(input);
      if (url === '/api/notices/upload') {
        return jsonResponse(
          makeUploadResponse(docId, {
            fileType: 'png',
            mimeType: 'image/png',
            structure: {width: 1200, height: 1600},
          }),
          201,
        );
      }
      return jsonResponse(makeImageSuccess(docId), 200);
    },
  });

  await controller.startUploadAndExtract(
    makeFileInput({
      file: new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], {type: 'image/png'}),
      fileType: 'png',
      name: 'circular.png',
      mimeType: 'image/png',
    }),
  );

  const record = controller.getState().records[0];
  assert.equal(record.phase, 'complete');
  assert.equal(record.result?.pipeline, 'image_ocr');
  if (record.result?.pipeline === 'image_ocr') {
    assert.equal(record.result.confidence.score, 88);
    assert.equal(record.result.confidence.band, 'high');
    assert.match(record.result.confidence.disclaimer, /estimate/i);
  }
});

test('4. Partial and low-confidence image extraction stay honestly labeled with warnings', async () => {
  const partialDocId = 'doc_imgPartial00000000004';
  const lowDocId = 'doc_imgLowConf00000000005';

  const controller = createNoticeExtractionController({
    now: () => BASE_TIME_MS,
    fetchImpl: async (input) => {
      const url = String(input);
      if (url === '/api/notices/upload') {
        const nextId = controller.getState().records.length === 0 ? partialDocId : lowDocId;
        return jsonResponse(
          makeUploadResponse(nextId, {
            fileType: 'png',
            mimeType: 'image/png',
            structure: {width: 800, height: 1000},
          }),
          201,
        );
      }
      if (url.includes(partialDocId)) {
        return jsonResponse(
          makeImageSuccess(partialDocId, {
            extractionStatus: 'partial',
            isComplete: false,
            warning: 'Some ink regions could not be transcribed reliably.',
            confidence: {
              score: 71,
              band: 'medium',
              disclaimer: 'Verify extracted text against the original image.',
            },
            completeness: {
              isComplete: false,
              inkCoverageRatio: 0.45,
            },
          }),
          200,
        );
      }
      return jsonResponse(
        makeImageSuccess(lowDocId, {
          extractionStatus: 'low_confidence',
          isComplete: false,
          warning: 'OCR confidence is low; double-check all dates and names.',
          confidence: {
            score: 48,
            band: 'low',
            disclaimer: 'Verify extracted text against the original image.',
          },
          completeness: {
            isComplete: false,
            inkCoverageRatio: 0.18,
          },
        }),
        200,
      );
    },
  });

  await controller.startUploadAndExtract(
    makeFileInput({fileType: 'png', mimeType: 'image/png', name: 'partial.png'}),
  );
  assert.equal(controller.getState().phase, 'partial');
  assert.match(controller.getState().records[0].result?.warning ?? '', /ink regions/i);

  await controller.startUploadAndExtract(
    makeFileInput({fileType: 'png', mimeType: 'image/png', name: 'blurry.png'}),
  );
  assert.equal(controller.getState().phase, 'low_confidence');
  assert.equal(controller.getState().records[0].phase, 'low_confidence');
  assert.match(controller.getState().records[0].result?.warning ?? '', /low/i);
});

test('5. Invalid API extraction response fails safely with reupload_required and no result', async () => {
  const docId = 'doc_invalidResp0000000006';
  const controller = createNoticeExtractionController({
    now: () => BASE_TIME_MS,
    fetchImpl: async (input) => {
      const url = String(input);
      if (url === '/api/notices/upload') {
        return jsonResponse(makeUploadResponse(docId), 201);
      }
      // Missing completeness / sourceMetadata and mismatched status
      return jsonResponse({documentId: docId, text: 'hello'}, 200);
    },
  });

  await controller.startUploadAndExtract(makeFileInput());
  const state = controller.getState();
  const record = state.records[0];

  assert.equal(state.phase, 'error');
  assert.equal(record.result, null);
  assert.equal(record.failure?.recovery, 'reupload_required');
  assert.match(record.failure?.error ?? '', /Invalid Extraction Response/i);

  // Also ensure low confidence score cannot masquerade as complete
  assert.equal(
    validateExtractionSuccessResponse(
      makeImageSuccess(docId, {
        extractionStatus: 'complete',
        isComplete: true,
        confidence: {score: 52, band: 'low', disclaimer: 'Low score'},
      }),
    ),
    null,
  );
});

test('6. 404 expired document returns reupload_required and prevents retry', async () => {
  const docId = 'doc_expired40400000000007';
  const controller = createNoticeExtractionController({
    now: () => BASE_TIME_MS,
    fetchImpl: async (input) => {
      const url = String(input);
      if (url === '/api/notices/upload') {
        return jsonResponse(makeUploadResponse(docId), 201);
      }
      return jsonResponse(
        {
          error: 'Document Not Found',
          code: 'DOCUMENT_NOT_FOUND',
          message: 'Uploaded document has expired.',
          documentId: docId,
        },
        404,
      );
    },
  });

  await controller.startUploadAndExtract(makeFileInput());
  const record = controller.getState().records[0];

  assert.equal(record.phase, 'error');
  assert.equal(record.result, null);
  assert.equal(record.failure?.httpStatus, 404);
  assert.equal(record.failure?.code, 'DOCUMENT_NOT_FOUND');
  assert.equal(record.failure?.recovery, 'reupload_required');
  assert.equal(canRetryExtraction(record, BASE_TIME_MS), false);
});

test('7. 422 unreadable document returns reupload_required with no fabricated text', async () => {
  const docId = 'doc_unreadable42200000008';
  const controller = createNoticeExtractionController({
    now: () => BASE_TIME_MS,
    fetchImpl: async (input) => {
      const url = String(input);
      if (url === '/api/notices/upload') {
        return jsonResponse(makeUploadResponse(docId), 201);
      }
      return jsonResponse(
        {
          error: 'Unreadable Document',
          code: 'EMPTY_OR_UNREADABLE_DOCUMENT',
          message: 'No readable native text was found in this PDF.',
          documentId: docId,
        },
        422,
      );
    },
  });

  await controller.startUploadAndExtract(makeFileInput());
  const record = controller.getState().records[0];

  assert.equal(record.phase, 'error');
  assert.equal(record.result, null);
  assert.equal(record.failure?.httpStatus, 422);
  assert.equal(record.failure?.code, 'EMPTY_OR_UNREADABLE_DOCUMENT');
  assert.equal(record.failure?.recovery, 'reupload_required');
  assert.equal(canRetryExtraction(record, BASE_TIME_MS), false);
});

test('8. 429 (without code) and 503 enforce Retry-After cooldowns and allow retry once elapsed', async () => {
  const docId = 'doc_retry4295030000000009';
  let currentNow = BASE_TIME_MS;
  let extractAttempt = 0;

  const controller = createNoticeExtractionController({
    now: () => currentNow,
    fetchImpl: async (input) => {
      const url = String(input);
      if (url === '/api/notices/upload') {
        return jsonResponse(makeUploadResponse(docId), 201);
      }
      extractAttempt += 1;
      if (extractAttempt === 1) {
        // Real backend rate-limit 429 omits `code`
        return jsonResponse(
          {error: 'Too Many Requests', message: 'Rate limit exceeded.'},
          429,
          {'retry-after': '7'},
        );
      }
      if (extractAttempt === 2) {
        return jsonResponse(
          {
            error: 'Service Busy',
            code: 'SERVICE_UNAVAILABLE',
            message: 'Extraction worker is busy.',
          },
          503,
          {'retry-after': '5'},
        );
      }
      return jsonResponse(makePdfSuccess(docId), 200);
    },
  });

  await controller.startUploadAndExtract(makeFileInput());
  let record = controller.getState().records[0];
  assert.equal(record.failure?.httpStatus, 429);
  assert.equal(record.failure?.recovery, 'retry_extract');
  assert.equal(getRemainingRetrySeconds(record, currentNow), 7);
  assert.equal(canRetryExtraction(record, currentNow), false);

  // Attempting retry before cooldown expires does nothing
  await controller.retryExtraction(docId);
  assert.equal(extractAttempt, 1);

  // Advance clock past 429 cooldown
  currentNow += 7000;
  assert.equal(canRetryExtraction(record, currentNow), true);
  await controller.retryExtraction(docId);
  assert.equal(extractAttempt, 2);

  record = controller.getState().records[0];
  assert.equal(record.failure?.httpStatus, 503);
  assert.equal(record.failure?.code, 'SERVICE_UNAVAILABLE');
  assert.equal(getRemainingRetrySeconds(record, currentNow), 5);

  // Advance clock past 503 cooldown and succeed
  currentNow += 5000;
  await controller.retryExtraction(docId);
  assert.equal(extractAttempt, 3);
  assert.equal(controller.getState().phase, 'complete');

  // Verify default fallback retry-after seconds when header missing
  assert.equal(
    classifyExtractionFailure({
      httpStatus: 429,
      expiresAt: FUTURE_EXPIRES_AT,
      nowMs: BASE_TIME_MS,
    }).retryAfterSeconds,
    DEFAULT_RATE_LIMIT_RETRY_AFTER_SECONDS,
  );
  assert.equal(
    classifyExtractionFailure({
      httpStatus: 503,
      expiresAt: FUTURE_EXPIRES_AT,
      nowMs: BASE_TIME_MS,
    }).retryAfterSeconds,
    DEFAULT_BUSY_RETRY_AFTER_SECONDS,
  );
  assert.equal(
    classifyExtractionFailure({
      httpStatus: 503,
      expiresAt: PAST_EXPIRES_AT,
      nowMs: BASE_TIME_MS,
    }).recovery,
    'reupload_required',
  );
  assert.equal(parseRetryAfterSeconds('999'), 300);
});

test('9. Duplicate submissions and duplicate retries are ignored while in flight', async () => {
  const docId = 'doc_dedupe000000000000010';
  const uploadDeferred = createDeferred<Response>();
  const extractStarted = createDeferred<void>();
  const extractDeferred = createDeferred<Response>();
  let uploadCalls = 0;
  let extractCalls = 0;

  const controller = createNoticeExtractionController({
    now: () => BASE_TIME_MS,
    fetchImpl: async (input) => {
      const url = String(input);
      if (url === '/api/notices/upload') {
        uploadCalls += 1;
        return uploadDeferred.promise;
      }
      extractCalls += 1;
      extractStarted.resolve();
      return extractDeferred.promise;
    },
  });

  const first = controller.startUploadAndExtract(makeFileInput());
  const duplicate = controller.startUploadAndExtract(makeFileInput());

  uploadDeferred.resolve(jsonResponse(makeUploadResponse(docId), 201));
  await duplicate;
  assert.equal(uploadCalls, 1);

  // Wait deterministically until the extract request has actually started
  await extractStarted.promise;

  // Trigger another duplicate during extracting phase
  await controller.startUploadAndExtract(makeFileInput());
  await controller.retryExtraction(docId);
  assert.equal(extractCalls, 1);

  extractDeferred.resolve(jsonResponse(makePdfSuccess(docId), 200));
  await first;
  assert.equal(controller.getState().phase, 'complete');
});

test('10. Cancellation aborts active request, guards against stale responses, and respects dispose()', async () => {
  const docId = 'doc_cancel000000000000011';
  const extractStarted = createDeferred<void>();
  const extractDeferred = createDeferred<Response>();
  let receivedSignal: AbortSignal | undefined;
  const snapshots: NoticeExtractionSessionState[] = [];

  const controller = createNoticeExtractionController({
    now: () => BASE_TIME_MS,
    onStateChange: (next) => snapshots.push(next),
    fetchImpl: async (input, init) => {
      const url = String(input);
      if (url === '/api/notices/upload') {
        return jsonResponse(makeUploadResponse(docId), 201);
      }
      receivedSignal = init?.signal ?? undefined;
      extractStarted.resolve();
      return extractDeferred.promise;
    },
  });

  const run = controller.startUploadAndExtract(makeFileInput());
  await extractStarted.promise;

  // Confirm extracting has started deterministically
  assert.equal(controller.getState().phase, 'extracting');
  controller.cancel();

  assert.equal(receivedSignal?.aborted, true);
  assert.equal(controller.getState().phase, 'cancelled');
  assert.equal(
    controller.getState().records[0].failure?.recovery,
    'retry_extract',
  );
  assert.equal(
    getRemainingRetrySeconds(controller.getState().records[0], BASE_TIME_MS),
    DEFAULT_BUSY_RETRY_AFTER_SECONDS,
  );

  // Late stale response resolves AFTER cancel; must NOT overwrite cancelled state
  extractDeferred.resolve(jsonResponse(makePdfSuccess(docId), 200));
  await run;

  assert.equal(controller.getState().phase, 'cancelled');
  assert.equal(controller.getState().records[0].result, null);

  // Dispose suppresses future listener emissions
  const countBeforeDispose = snapshots.length;
  controller.dispose();
  controller.clearActive();
  assert.equal(snapshots.length, countBeforeDispose);
});

test('11. Session records stay preserved across view switching and record selection', async () => {
  const docA = 'doc_navA0000000000000012';
  const docB = 'doc_navB0000000000000013';
  let seq = 0;

  const controller = createNoticeExtractionController({
    now: () => BASE_TIME_MS,
    fetchImpl: async (input) => {
      const url = String(input);
      if (url === '/api/notices/upload') {
        seq += 1;
        return jsonResponse(makeUploadResponse(seq === 1 ? docA : docB), 201);
      }
      const id = url.includes(docA) ? docA : docB;
      return jsonResponse(makePdfSuccess(id), 200);
    },
  });

  await controller.startUploadAndExtract(makeFileInput({name: 'first.pdf'}));
  await controller.startUploadAndExtract(makeFileInput({name: 'second.pdf'}));

  assert.equal(controller.getState().records.length, 2);
  assert.equal(controller.getState().activeRecordId, docB);

  controller.selectRecord(docA);
  assert.equal(controller.getState().activeRecordId, docA);
  assert.equal(controller.getState().records.length, 2);

  controller.clearActive();
  assert.equal(controller.getState().activeRecordId, null);
  assert.equal(controller.getState().records.length, 2);
});

test('12. Session retains strictly at most 10 extraction records (newest kept)', async () => {
  let index = 0;
  const controller = createNoticeExtractionController({
    now: () => BASE_TIME_MS,
    fetchImpl: async (input) => {
      const url = String(input);
      if (url === '/api/notices/upload') {
        index += 1;
        const id = `doc_limit_${String(index).padStart(14, '0')}`;
        return jsonResponse(makeUploadResponse(id), 201);
      }
      const match = url.match(/\/api\/notices\/([^/]+)\/extract$/);
      const id = match?.[1] ?? 'doc_unknown';
      return jsonResponse(makePdfSuccess(id), 200);
    },
  });

  for (let i = 1; i <= 12; i += 1) {
    await controller.startUploadAndExtract(
      makeFileInput({name: `notice-${i}.pdf`}),
    );
  }

  const records = controller.getState().records;
  assert.equal(records.length, MAX_SESSION_EXTRACTIONS);
  assert.equal(records[0].fileName, 'notice-12.pdf');
  assert.equal(records[9].fileName, 'notice-3.pdf');
  assert.equal(
    records.some((r) => r.fileName === 'notice-1.pdf'),
    false,
  );
  assert.equal(
    records.some((r) => r.fileName === 'notice-2.pdf'),
    false,
  );

  // Also test pure upsert helper directly
  const capped = upsertSessionRecord(records, {
    ...records[0],
    id: 'doc_limit_extra0000000001',
    documentId: 'doc_limit_extra0000000001',
    fileName: 'notice-13.pdf',
  });
  assert.equal(capped.length, 10);
  assert.equal(capped[0].fileName, 'notice-13.pdf');
});

test('13. Rejects fabricated confidence on PDF responses and emits no summary or action items', () => {
  const docId = 'doc_noFab0000000000000014';
  const forgedPdfWithConfidence = {
    ...makePdfSuccess(docId),
    confidence: {
      score: 99,
      band: 'high',
      disclaimer: 'Fabricated',
    },
  };

  assert.equal(
    validateExtractionSuccessResponse(forgedPdfWithConfidence),
    null,
  );

  const validPdf = validateExtractionSuccessResponse(makePdfSuccess(docId));
  assert.ok(validPdf);
  assert.equal('confidence' in validPdf, false);
  assert.equal('summary' in validPdf, false);
  assert.equal('actions' in validPdf, false);
  assert.equal('keyDates' in validPdf, false);
});
