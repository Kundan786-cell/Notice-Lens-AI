import assert from 'node:assert/strict';
import test from 'node:test';
import {renderToStaticMarkup} from 'react-dom/server';
import type {UseNoticeExtractionResult} from '../hooks/useNoticeExtraction';
import type {
  ImageNoticeExtractionSuccessResponse,
  PdfNoticeExtractionSuccessResponse,
  SessionNoticeExtractionRecord,
  WorkspaceResponse,
} from '../types/notice';
import {AnalysisPage} from './AnalysisPage';
import {ChecklistPage} from './ChecklistPage';
import {HomePage} from './HomePage';
import {NotFoundPage} from './NotFoundPage';
import {UploadPage} from './UploadPage';

const EMPTY_WORKSPACE: WorkspaceResponse = {
  notices: [],
  actions: [],
  milestone: '1.1',
};

const FIXTURE_WORKSPACE: WorkspaceResponse = {
  milestone: '1.1',
  notices: [
    {
      id: 'fixture-notice-1',
      title: 'Sample Science Museum Trip',
      schoolName: 'Oakridge Elementary',
      receivedAt: '2026-11-20',
      audience: 'both',
      actionCount: 2,
      summary: 'Students in Grade 5 will visit the science museum next Thursday.',
      keyDates: ['2026-11-26 · Permission slip deadline', '2026-12-03 · Trip day'],
    },
  ],
  actions: [
    {
      id: 'fixture-action-1',
      noticeId: 'fixture-notice-1',
      title: 'Return signed permission form',
      dueDate: '2026-11-26',
      assignee: 'parent',
      completed: false,
    },
    {
      id: 'fixture-action-2',
      noticeId: 'fixture-notice-1',
      title: 'Pack refillable water bottle',
      assignee: 'student',
      completed: true,
    },
  ],
};

const noop = () => {};
const asyncNoop = async () => {};
const FIXED_NOW_MS = Date.parse('2026-12-20T12:00:00.000Z');
const FIXED_EXPIRES_AT = new Date(FIXED_NOW_MS + 15 * 60 * 1000).toISOString();
const FIXED_UPLOADED_AT = new Date(FIXED_NOW_MS).toISOString();

function makeExtractionState(
  overrides: Partial<UseNoticeExtractionResult> = {},
): UseNoticeExtractionResult {
  const records = overrides.records ?? [];
  const activeRecordId = overrides.activeRecordId ?? null;
  const activeRecord =
    overrides.activeRecord !== undefined
      ? overrides.activeRecord
      : records.find((r) => r.id === activeRecordId) ?? null;
  return {
    records,
    activeRecordId,
    activeRecord,
    phase: overrides.phase ?? 'idle',
    uploadError: overrides.uploadError ?? null,
    isBusy: overrides.isBusy ?? false,
    nowMs: overrides.nowMs ?? FIXED_NOW_MS,
    startUploadAndExtract: asyncNoop,
    retryExtraction: asyncNoop,
    cancel: noop,
    clearActive: noop,
    selectRecord: noop,
  };
}

function makePdfRecord(
  overrides: Partial<SessionNoticeExtractionRecord> = {},
): SessionNoticeExtractionRecord {
  return {
    id: 'doc_ssrPdf000000000000001',
    documentId: 'doc_ssrPdf000000000000001',
    fileName: 'annual-day.pdf',
    fileType: 'pdf',
    mimeType: 'application/pdf',
    sizeBytes: 4096,
    uploadedAt: FIXED_UPLOADED_AT,
    expiresAt: FIXED_EXPIRES_AT,
    ttlSeconds: 900,
    structure: {pageCount: 2},
    phase: 'complete',
    result: {
      documentId: 'doc_ssrPdf000000000000001',
      sourceType: 'pdf',
      pipeline: 'pdf_native',
      extractionStatus: 'complete',
      isComplete: true,
      text: 'Annual day begins at 9 AM.',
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
        durationMs: 38,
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
            status: 'native_text',
            hasExtractableText: true,
            characterCount: 8,
            meaningfulCharacterCount: 7,
            hasImages: false,
          },
        ],
      },
    },
    failure: null,
    ...overrides,
  };
}

function makeImageRecord(
  overrides: Partial<SessionNoticeExtractionRecord> = {},
): SessionNoticeExtractionRecord {
  return {
    id: 'doc_ssrImg000000000000002',
    documentId: 'doc_ssrImg000000000000002',
    fileName: 'ptm-flyer.png',
    fileType: 'png',
    mimeType: 'image/png',
    sizeBytes: 8192,
    uploadedAt: FIXED_UPLOADED_AT,
    expiresAt: FIXED_EXPIRES_AT,
    ttlSeconds: 900,
    structure: {width: 1200, height: 1600},
    phase: 'complete',
    result: {
      documentId: 'doc_ssrImg000000000000002',
      sourceType: 'png',
      pipeline: 'image_ocr',
      extractionStatus: 'complete',
      isComplete: true,
      text: 'PTM scheduled on Saturday.',
      confidence: {
        score: 84,
        band: 'high',
        disclaimer: 'OCR confidence is an estimate. Please verify details.',
      },
      completeness: {
        isComplete: true,
        inkCoverageRatio: 0.22,
      },
      sourceMetadata: {
        languageMode: 'eng+hin',
        width: 1200,
        height: 1600,
        selectedOrientation: 0,
        orientationCorrected: false,
        durationMs: 740,
      },
    },
    failure: null,
    ...overrides,
  };
}

test('HomePage renders empty state and populated notices state accurately', () => {
  const emptyHtml = renderToStaticMarkup(
    <HomePage
      status="ready"
      workspace={EMPTY_WORKSPACE}
      error={null}
      onRetry={noop}
      onNavigate={noop}
    />,
  );
  assert.match(emptyHtml, /No school notices analyzed yet/);

  const populatedHtml = renderToStaticMarkup(
    <HomePage
      status="ready"
      workspace={FIXTURE_WORKSPACE}
      error={null}
      onRetry={noop}
      onNavigate={noop}
    />,
  );
  assert.match(populatedHtml, /Sample Science Museum Trip/);
  assert.match(populatedHtml, /Oakridge Elementary/);
  assert.match(populatedHtml, /2 actions/);
  assert.match(populatedHtml, /data-notice-status="processed"/);
  assert.match(populatedHtml, /Analysis status:/);
  assert.match(populatedHtml, />Processed</);
  assert.doesNotMatch(populatedHtml, /No school notices analyzed yet/);
});

test('HomePage renders Processed, Pending, and Error status badges based on analysis progress', () => {
  const statusWorkspace: WorkspaceResponse = {
    milestone: '1.2',
    notices: [
      {
        id: 'notice-processed',
        title: 'Annual Sports Day Schedule',
        schoolName: 'Oakridge Elementary',
        receivedAt: '2026-11-21',
        audience: 'both',
        actionCount: 1,
        status: 'processed',
      },
      {
        id: 'notice-pending',
        title: 'Winter Concert Circular',
        schoolName: 'Oakridge Elementary',
        receivedAt: '2026-11-22',
        audience: 'parent',
        actionCount: 0,
        status: 'pending',
      },
      {
        id: 'notice-error',
        title: 'Unreadable Bus Route Scan',
        schoolName: 'Oakridge Elementary',
        receivedAt: '2026-11-23',
        audience: 'both',
        actionCount: 0,
        status: 'error',
        statusMessage: 'Could not extract readable text from this scan.',
      },
    ],
    actions: [],
  };

  const html = renderToStaticMarkup(
    <HomePage
      status="ready"
      workspace={statusWorkspace}
      error={null}
      onRetry={noop}
      onNavigate={noop}
    />,
  );

  assert.match(html, /data-notice-status="processed"/);
  assert.match(html, />Processed</);
  assert.match(html, /data-notice-status="pending"/);
  assert.match(html, />Pending</);
  assert.match(html, /data-notice-status="error"/);
  assert.match(html, />Error</);
  assert.match(html, /Could not extract readable text from this scan\./);
});

test('AnalysisPage renders empty state and populated notice analysis accurately', () => {
  const emptyHtml = renderToStaticMarkup(
    <AnalysisPage
      status="ready"
      workspace={EMPTY_WORKSPACE}
      error={null}
      onRetry={noop}
      onNavigate={noop}
    />,
  );
  assert.match(emptyHtml, /No notice analysis available yet/);

  const populatedHtml = renderToStaticMarkup(
    <AnalysisPage
      status="ready"
      workspace={FIXTURE_WORKSPACE}
      error={null}
      onRetry={noop}
      onNavigate={noop}
      selectedNoticeId="fixture-notice-1"
    />,
  );
  assert.match(populatedHtml, /Sample Science Museum Trip/);
  assert.match(populatedHtml, /Students in Grade 5 will visit the science museum/);
  assert.match(populatedHtml, /2026-11-26 · Permission slip deadline/);
});

test('ChecklistPage renders empty state and populated action items accurately', () => {
  const emptyHtml = renderToStaticMarkup(
    <ChecklistPage
      status="ready"
      workspace={EMPTY_WORKSPACE}
      error={null}
      onRetry={noop}
      onNavigate={noop}
    />,
  );
  assert.match(emptyHtml, /Your action checklist is empty/);

  const populatedHtml = renderToStaticMarkup(
    <ChecklistPage
      status="ready"
      workspace={FIXTURE_WORKSPACE}
      error={null}
      onRetry={noop}
      onNavigate={noop}
    />,
  );
  assert.match(populatedHtml, /Return signed permission form/);
  assert.match(populatedHtml, /Pack refillable water bottle/);
  assert.match(populatedHtml, /Upcoming/);
  assert.match(populatedHtml, /Completed/);
});

test('NotFoundPage renders requested invalid path safely', () => {
  const html = renderToStaticMarkup(
    <NotFoundPage pathname="/missing-section" onNavigate={noop} />,
  );
  assert.match(html, /We couldn&#x27;t find that page|We couldn't find that page/);
  assert.match(html, /\/missing-section/);
  assert.match(html, /Return to Dashboard/);
});

test('UploadPage renders drag-and-drop upload zone with accessible file input', () => {
  const html = renderToStaticMarkup(<UploadPage onNavigate={noop} />);
  assert.match(html, /data-testid="notice-dropzone"/);
  assert.match(html, /data-drag-active="false"/);
  assert.match(html, /Drag and drop a PDF or image here, or choose a file/);
  assert.match(html, /Select File/);
});

test('UploadPage renders uploading, extracting+Cancel, outcome+View Analysis, and retry/reupload states', () => {
  const uploadingHtml = renderToStaticMarkup(
    <UploadPage
      onNavigate={noop}
      extraction={makeExtractionState({phase: 'uploading', isBusy: true})}
    />,
  );
  assert.match(uploadingHtml, /Step 1 of 2: Uploading notice/);
  assert.match(uploadingHtml, /Cancel/);

  const extractingRecord = makePdfRecord({phase: 'extracting', result: null});
  const extractingHtml = renderToStaticMarkup(
    <UploadPage
      onNavigate={noop}
      extraction={makeExtractionState({
        records: [extractingRecord],
        activeRecordId: extractingRecord.id,
        phase: 'extracting',
        isBusy: true,
      })}
    />,
  );
  assert.match(extractingHtml, /Step 2 of 2: Extracting text/);
  assert.match(extractingHtml, /doc_ssrPdf000000000000001/);
  assert.match(extractingHtml, /Cancel/);

  const completePdf = makePdfRecord();
  const completeHtml = renderToStaticMarkup(
    <UploadPage
      onNavigate={noop}
      extraction={makeExtractionState({
        records: [completePdf],
        activeRecordId: completePdf.id,
        phase: 'complete',
      })}
    />,
  );
  assert.match(completeHtml, /data-extraction-status="complete"/);
  assert.match(completeHtml, /View Analysis/);
  assert.match(completeHtml, /Upload Another Notice/);
  assert.doesNotMatch(completeHtml, /confidence/i);

  const retryErrorRecord = makePdfRecord({
    phase: 'error',
    result: null,
    failure: {
      httpStatus: 503,
      code: 'SERVICE_UNAVAILABLE',
      error: 'Service Busy',
      message: 'Worker pool is busy right now.',
      recovery: 'retry_extract',
      retryAfterSeconds: 5,
      retryAvailableAt: FIXED_NOW_MS + 4000,
    },
  });
  const retryHtml = renderToStaticMarkup(
    <UploadPage
      onNavigate={noop}
      extraction={makeExtractionState({
        records: [retryErrorRecord],
        activeRecordId: retryErrorRecord.id,
        phase: 'error',
      })}
    />,
  );
  assert.match(retryHtml, /Retry Extraction \(4s\)/);

  const expired404Record = makePdfRecord({
    phase: 'error',
    result: null,
    failure: {
      httpStatus: 404,
      code: 'DOCUMENT_NOT_FOUND',
      error: 'Document Not Found',
      message: 'Uploaded document has expired.',
      recovery: 'reupload_required',
    },
  });
  const expiredHtml = renderToStaticMarkup(
    <UploadPage
      onNavigate={noop}
      extraction={makeExtractionState({
        records: [expired404Record],
        activeRecordId: expired404Record.id,
        phase: 'error',
      })}
    />,
  );
  assert.match(expiredHtml, /Please upload the notice again/);
  assert.doesNotMatch(expiredHtml, /Retry Extraction/);
});

test('AnalysisPage renders PDF without confidence, partial traceability, OCR with disclaimer, failures, and multi-record tabs', () => {
  const completePdf = makePdfRecord();
  const pdfHtml = renderToStaticMarkup(
    <AnalysisPage
      status="ready"
      workspace={EMPTY_WORKSPACE}
      error={null}
      onRetry={noop}
      onNavigate={noop}
      extraction={makeExtractionState({
        records: [completePdf],
        activeRecordId: completePdf.id,
        phase: 'complete',
      })}
    />,
  );
  assert.match(pdfHtml, /Native PDF Extraction/);
  assert.match(pdfHtml, /Raw Extracted Text \(not an AI summary\)/);
  assert.match(pdfHtml, /Annual day begins at 9 AM\./);
  assert.match(pdfHtml, /pdfjs_native/);
  assert.match(pdfHtml, /active scripting disabled/);
  assert.doesNotMatch(pdfHtml, /Confidence Score/);
  assert.doesNotMatch(pdfHtml, /No notice analysis available yet/);

  const basePdfResult = makePdfRecord().result as PdfNoticeExtractionSuccessResponse;
  const partialPdf = makePdfRecord({
    id: 'doc_ssrPdfPartial00000003',
    documentId: 'doc_ssrPdfPartial00000003',
    fileName: 'mixed-scan.pdf',
    phase: 'partial',
    result: {
      ...basePdfResult,
      documentId: 'doc_ssrPdfPartial00000003',
      pipeline: 'pdf_native',
      extractionStatus: 'partial',
      isComplete: false,
      warning: 'Page 2 contains scanned content and was skipped.',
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
        durationMs: 44,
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
        ],
      },
    },
  });

  const completeImg = makeImageRecord();
  const multiHtml = renderToStaticMarkup(
    <AnalysisPage
      status="ready"
      workspace={EMPTY_WORKSPACE}
      error={null}
      onRetry={noop}
      onNavigate={noop}
      extraction={makeExtractionState({
        records: [completeImg, partialPdf],
        activeRecordId: completeImg.id,
        phase: 'complete',
      })}
    />,
  );
  assert.match(multiHtml, /role="tablist"/);
  assert.match(multiHtml, /ptm-flyer\.png/);
  assert.match(multiHtml, /mixed-scan\.pdf/);
  assert.match(multiHtml, /Confidence Score/);
  assert.match(multiHtml, /84%/);
  assert.match(multiHtml, /OCR confidence is an estimate/);

  const partialHtml = renderToStaticMarkup(
    <AnalysisPage
      status="ready"
      workspace={EMPTY_WORKSPACE}
      error={null}
      onRetry={noop}
      onNavigate={noop}
      extraction={makeExtractionState({
        records: [partialPdf],
        activeRecordId: partialPdf.id,
        phase: 'partial',
      })}
    />,
  );
  assert.match(partialHtml, /Partial extraction warning/);
  assert.match(partialHtml, /Unextracted \(scanned or non-native\)/);

  const baseImageResult = makeImageRecord()
    .result as ImageNoticeExtractionSuccessResponse;
  const lowImg = makeImageRecord({
    phase: 'low_confidence',
    result: {
      ...baseImageResult,
      pipeline: 'image_ocr',
      extractionStatus: 'low_confidence',
      isComplete: false,
      warning: 'OCR confidence is low; double-check all values.',
      confidence: {
        score: 41,
        band: 'low',
        disclaimer: 'OCR confidence is an estimate. Please verify details.',
      },
      completeness: {isComplete: false, inkCoverageRatio: 0.12},
    },
  });
  const lowHtml = renderToStaticMarkup(
    <AnalysisPage
      status="ready"
      workspace={EMPTY_WORKSPACE}
      error={null}
      onRetry={noop}
      onNavigate={noop}
      extraction={makeExtractionState({
        records: [lowImg],
        activeRecordId: lowImg.id,
        phase: 'low_confidence',
      })}
    />,
  );
  assert.match(lowHtml, /Low-confidence extraction warning/);
  assert.match(lowHtml, /41%/);

  const failedRecord = makePdfRecord({
    phase: 'error',
    result: null,
    failure: {
      httpStatus: 422,
      code: 'EMPTY_OR_UNREADABLE_DOCUMENT',
      error: 'Unreadable Document',
      message: 'No readable text could be extracted.',
      recovery: 'reupload_required',
    },
  });
  const failedHtml = renderToStaticMarkup(
    <AnalysisPage
      status="ready"
      workspace={EMPTY_WORKSPACE}
      error={null}
      onRetry={noop}
      onNavigate={noop}
      extraction={makeExtractionState({
        records: [failedRecord],
        activeRecordId: failedRecord.id,
        phase: 'error',
      })}
    />,
  );
  assert.match(failedHtml, /Text extraction failed/);
  assert.match(failedHtml, /No notice summary, key dates, or action items were generated/);
  assert.doesNotMatch(failedHtml, /Annual day begins at 9 AM/);
});

