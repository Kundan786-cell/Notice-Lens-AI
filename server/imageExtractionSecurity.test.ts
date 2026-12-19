import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type {AddressInfo} from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {Worker} from 'node:worker_threads';
import {PDFDocument} from '@cantoo/pdf-lib';
import sharp from 'sharp';
import {createApp, type CreateAppOptions} from '../server.ts';
import {
  ImageOcrError,
  type ImageOcrErrorCode,
  type ImageOcrHttpStatus,
} from './imageOcrErrors.ts';
import type {ImageOcrResult} from './imageOcrExtractor.ts';
import {ImageOcrService, type ImageOcrServiceOptions} from './imageOcrService.ts';
import {
  PdfExtractionService,
  type PdfExtractionServiceOptions,
} from './pdfExtractionService.ts';
import type {UploadRateLimiter} from './rateLimiter.ts';
import {StructuralValidationService} from './structuralValidation.ts';
import {
  TempDocumentStore,
  type TempDocumentStoreOptions,
} from './tempDocumentStore.ts';
import {MAX_NOTICE_FILE_BYTES} from '../src/utils/fileValidation.ts';

let previousTmpDir: string | undefined;
let suiteTmpDir: string;

test.before(() => {
  previousTmpDir = process.env.TMPDIR;
  suiteTmpDir = fs.mkdtempSync(
    path.join(os.tmpdir(), 'noticelens-extract-sec-suite-'),
  );
  process.env.TMPDIR = suiteTmpDir;
});

test.after(() => {
  if (previousTmpDir === undefined) {
    delete process.env.TMPDIR;
  } else {
    process.env.TMPDIR = previousTmpDir;
  }
  fs.rmSync(suiteTmpDir, {recursive: true, force: true});
});

function countOcrTempDirs(): number {
  if (!fs.existsSync(suiteTmpDir)) {
    return 0;
  }
  return fs
    .readdirSync(suiteTmpDir)
    .filter((entry) => entry.startsWith('noticelens-ocr-lang-')).length;
}

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return {promise, resolve, reject};
}

async function renderNoticeImage(
  format: 'jpeg' | 'png' | 'webp',
  lines: readonly string[],
): Promise<Buffer> {
  const height = Math.max(360, 140 + lines.length * 64);
  const textEls = lines
    .map((line, i) => {
      const escaped = line
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
      const size = i === 0 ? 38 : 32;
      const weight = i === 0 ? 'bold' : 'normal';
      return `<text x="60" y="${95 + i * 64}" font-family="Noto Sans, DejaVu Sans, sans-serif" font-size="${size}" font-weight="${weight}" fill="#111111">${escaped}</text>`;
    })
    .join('\n');

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1080" height="${height}" viewBox="0 0 1080 ${height}">
    <rect width="100%" height="100%" fill="#ffffff"/>
    ${textEls}
  </svg>`;

  const img = sharp(Buffer.from(svg));
  if (format === 'jpeg') {
    return img.jpeg({quality: 92}).toBuffer();
  }
  if (format === 'webp') {
    return img.webp({quality: 92}).toBuffer();
  }
  return img.png().toBuffer();
}

async function renderPartialNoticePng(): Promise<Buffer> {
  const dots: string[] = [];
  for (let row = 0; row < 4; row += 1) {
    const y = 300 + row * 48;
    for (let x = 70; x < 760; x += 18) {
      dots.push(
        `<circle cx="${x}" cy="${y + ((x / 18) % 2) * 8}" r="5" fill="#7a7a7a"/>`,
      );
    }
  }
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="900" height="540">
    <rect width="100%" height="100%" fill="#ffffff"/>
    <text x="60" y="95" font-family="Noto Sans, DejaVu Sans, sans-serif" font-size="38" font-weight="bold" fill="#111111">NOTICE: LAB SCHEDULE</text>
    <text x="60" y="165" font-family="Noto Sans, DejaVu Sans, sans-serif" font-size="34" fill="#111111">Room 204 at 11:00 AM</text>
    ${dots.join('\n')}
  </svg>`;
  return sharp(Buffer.from(svg)).png().toBuffer();
}

async function renderSolidImage(
  format: 'jpeg' | 'png' | 'webp',
  width = 32,
  height = 32,
): Promise<Buffer> {
  const img = sharp({
    create: {
      width,
      height,
      channels: 3,
      background: {r: 255, g: 255, b: 255},
    },
  });
  if (format === 'jpeg') {
    return img.jpeg().toBuffer();
  }
  if (format === 'webp') {
    return img.webp().toBuffer();
  }
  return img.png().toBuffer();
}

async function makePdfBuffer(): Promise<Buffer> {
  const doc = await PDFDocument.create();
  doc.addPage([612, 792]).drawText('School Notice PDF', {x: 40, y: 740});
  return Buffer.from(await doc.save());
}

function buildUploadFormData(
  filename: string,
  mimeType: string,
  content: Buffer,
): FormData {
  const form = new FormData();
  const copy = new Uint8Array(content.byteLength);
  copy.set(content);
  form.append('file', new Blob([copy], {type: mimeType}), filename);
  return form;
}

const SENSITIVE_LEAK_REGEX =
  /(\bworker\b|worker_threads|tesseract|traineddata|langpath|noticelens-ocr-lang-|pdfjs(?!_native\b)|node_modules|maxoldgenerationsize|maxyounggenerationsize|err_worker_|stack\b|\bat\s+[a-z0-9_$.]+\s*\(|(?:\/[a-z0-9._-]+){2,}|[a-z]:\\)/i;

class InstrumentedPdfExtractionService extends PdfExtractionService {
  public tempStoreCallCount = 0;
  public bufferCallCount = 0;
  public createWorkerCount = 0;

  constructor(options: PdfExtractionServiceOptions = {}) {
    super({maxConcurrentExtractions: 1, ...options});
  }

  protected override createWorker(): Worker {
    this.createWorkerCount += 1;
    return super.createWorker();
  }

  public override async extractFromTempStore(
    ...args: Parameters<PdfExtractionService['extractFromTempStore']>
  ) {
    this.tempStoreCallCount += 1;
    return super.extractFromTempStore(...args);
  }

  public override async extractFromBuffer(
    ...args: Parameters<PdfExtractionService['extractFromBuffer']>
  ) {
    this.bufferCallCount += 1;
    return super.extractFromBuffer(...args);
  }
}

async function withTestServer(
  run: (ctx: {
    baseUrl: string;
    app: Awaited<ReturnType<typeof createApp>>;
    store: TempDocumentStore;
    validationService: StructuralValidationService;
    imageOcrService: ImageOcrService;
    pdfExtractionService: PdfExtractionService;
  }) => Promise<void>,
  appOptions: Partial<CreateAppOptions> = {},
  storeOptions: TempDocumentStoreOptions = {},
): Promise<void> {
  const store =
    appOptions.tempStore ??
    new TempDocumentStore({cleanupIntervalMs: 0, ...storeOptions});
  const validationService =
    appOptions.validationService ??
    new StructuralValidationService({maxConcurrentValidations: 2});
  const imageOcrService =
    appOptions.imageOcrService ?? new ImageOcrService(appOptions.imageOcr);
  const pdfExtractionService =
    appOptions.pdfExtractionService ??
    new PdfExtractionService({
      maxConcurrentExtractions: 1,
      ...appOptions.pdfExtraction,
    });

  const app = await createApp({
    isProduction: true,
    tempStore: store,
    validationService,
    imageOcrService,
    pdfExtractionService,
    ...appOptions,
  });

  const server = http.createServer(app);
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${address.port}`;

  try {
    await run({
      baseUrl,
      app,
      store,
      validationService,
      imageOcrService,
      pdfExtractionService,
    });
  } finally {
    await Promise.allSettled([
      imageOcrService.dispose(),
      pdfExtractionService.dispose(),
      validationService.dispose(),
    ]);
    store.dispose();
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  }
}

class InstrumentedImageOcrService extends ImageOcrService {
  public bufferCallCount = 0;
  public tempStoreCallCount = 0;
  public spawnCount = 0;
  public maxObservedActive = 0;
  public spawnedWorkers: Worker[] = [];
  public onSpawn?: (worker: Worker) => void;
  public holdTerminateGate?: Promise<void>;

  constructor(options: ImageOcrServiceOptions = {}) {
    super(options);
  }

  public override async extractFromBuffer(
    ...args: Parameters<ImageOcrService['extractFromBuffer']>
  ) {
    this.bufferCallCount += 1;
    const activeBefore = this.getStats().active + 1;
    this.maxObservedActive = Math.max(this.maxObservedActive, activeBefore);
    return super.extractFromBuffer(...args);
  }

  public override async extractFromTempStore(
    ...args: Parameters<ImageOcrService['extractFromTempStore']>
  ) {
    this.tempStoreCallCount += 1;
    return super.extractFromTempStore(...args);
  }
}

// Inject test hook via prototype/subclass helper where spawnOuterWorker is private in TS
function attachSpawnSpy(
  service: InstrumentedImageOcrService,
  hooks: {
    onSpawn?: (worker: Worker) => void;
    wrapWorker?: (worker: Worker) => Worker;
  } = {},
): void {
  const internal = service as unknown as {
    spawnOuterWorker: () => Worker;
  };
  const originalSpawn = internal.spawnOuterWorker.bind(service);
  internal.spawnOuterWorker = () => {
    service.spawnCount += 1;
    const rawWorker = originalSpawn();
    const wrapped = hooks.wrapWorker ? hooks.wrapWorker(rawWorker) : rawWorker;
    service.spawnedWorkers.push(wrapped);
    hooks.onSpawn?.(wrapped);
    service.onSpawn?.(wrapped);
    return wrapped;
  };
}

test('API correctness: extracts JPEG, PNG, and WEBP notices via real OCR and preserves partial end-to-end', async () => {
  const cases: Array<{
    format: 'jpeg' | 'png' | 'webp';
    filename: string;
    mime: string;
    headline: string;
    detail: string;
  }> = [
    {
      format: 'jpeg',
      filename: 'fee-notice.jpg',
      mime: 'image/jpeg',
      headline: 'ANNUAL FEE NOTICE',
      detail: 'Pay tuition at Office 04',
    },
    {
      format: 'png',
      filename: 'exam-notice.png',
      mime: 'image/png',
      headline: 'SCIENCE LAB NOTICE',
      detail: 'Report to Room 18',
    },
    {
      format: 'webp',
      filename: 'bus-notice.webp',
      mime: 'image/webp',
      headline: 'BUS ROUTE NOTICE',
      detail: 'Gate 2 departs 07:45 AM',
    },
  ];

  await withTestServer(async ({baseUrl, imageOcrService}) => {
    for (const item of cases) {
      const imgBuf = await renderNoticeImage(item.format, [
        item.headline,
        item.detail,
      ]);
      const uploadRes = await fetch(`${baseUrl}/api/notices/upload`, {
        method: 'POST',
        body: buildUploadFormData(item.filename, item.mime, imgBuf),
      });
      assert.equal(uploadRes.status, 201, `Upload failed for ${item.format}`);
      const {documentId} = (await uploadRes.json()) as {documentId: string};

      const extractRes = await fetch(
        `${baseUrl}/api/notices/${encodeURIComponent(documentId)}/extract`,
        {method: 'POST'},
      );
      assert.equal(extractRes.status, 200, `Extract failed for ${item.format}`);
      const body = (await extractRes.json()) as Record<string, unknown>;
      assert.equal(body.documentId, documentId);
      assert.equal(body.sourceType, item.format);
      assert.equal(body.pipeline, 'image_ocr');
      assert.equal(body.extractionStatus, 'complete');
      assert.equal(body.isComplete, true);
      assert.equal(body.warning, undefined);
      assert.match(String(body.text), new RegExp(item.headline, 'i'));
      assert.doesNotMatch(JSON.stringify(body), SENSITIVE_LEAK_REGEX);
    }

    // Real OCR partial notice MUST stay partial end-to-end
    const partialPng = await renderPartialNoticePng();
    const partialUpload = await fetch(`${baseUrl}/api/notices/upload`, {
      method: 'POST',
      body: buildUploadFormData('partial.png', 'image/png', partialPng),
    });
    assert.equal(partialUpload.status, 201);
    const {documentId: partialDocId} = (await partialUpload.json()) as {
      documentId: string;
    };

    const partialExtract = await fetch(
      `${baseUrl}/api/notices/${encodeURIComponent(partialDocId)}/extract`,
      {method: 'POST'},
    );
    assert.equal(partialExtract.status, 200);
    const partialBody = (await partialExtract.json()) as {
      extractionStatus: string;
      isComplete: boolean;
      completeness: {isComplete: boolean};
      warning?: string;
      text: string;
    };
    assert.equal(partialBody.extractionStatus, 'partial');
    assert.equal(partialBody.isComplete, false);
    assert.equal(partialBody.completeness.isComplete, false);
    assert.ok(partialBody.warning && partialBody.warning.length > 0);
    assert.match(partialBody.text, /LAB SCHEDULE/i);
    assert.equal(imageOcrService.getStats().active, 0);
  });

  assert.equal(countOcrTempDirs(), 0);
});

test('API truthfulness & sanitization: never promotes low-confidence/contradictory/empty outputs and never leaks internal error details', async () => {
  const pngBuffer = await renderSolidImage('png');
  let nextAction!: () => Promise<ImageOcrResult>;

  const stubService = {
    isDisposed: () => false,
    getStats: () => ({active: 0, maxConcurrent: 1}),
    dispose: async () => {},
    extractFromTempStore: async () => nextAction(),
  } as unknown as ImageOcrService;

  await withTestServer(
    async ({baseUrl, store}) => {
      const stored = store.save({
        fileType: 'png',
        mimeType: 'image/png',
        buffer: pngBuffer,
      });

      // 1. Contradictory low-confidence result marked complete internally -> forced incomplete
      nextAction = async () => ({
        status: 'extracted',
        isComplete: true,
        text: 'UNCLEAR NOTICE',
        confidence: 59,
        inkCoverageRatio: 0.95,
        languageMode: 'eng+hin',
        sourceType: 'png',
        width: 32,
        height: 32,
        selectedOrientation: 0,
        orientationFallbackUsed: false,
        candidateAttempts: 1,
        durationMs: 10,
      });
      const lowRes = await fetch(
        `${baseUrl}/api/notices/${encodeURIComponent(stored.id)}/extract`,
        {method: 'POST'},
      );
      assert.equal(lowRes.status, 200);
      const lowBody = (await lowRes.json()) as {
        extractionStatus: string;
        isComplete: boolean;
        warning?: string;
      };
      assert.equal(lowBody.extractionStatus, 'low_confidence');
      assert.equal(lowBody.isComplete, false);
      assert.match(lowBody.warning ?? '', /low|confidence/i);

      // 2. Contradictory status='extracted' with isComplete=false -> forced partial
      nextAction = async () => ({
        status: 'extracted',
        isComplete: false,
        text: 'PARTIAL NOTICE',
        confidence: 91,
        inkCoverageRatio: 0.7,
        languageMode: 'eng+hin',
        sourceType: 'png',
        width: 32,
        height: 32,
        selectedOrientation: 0,
        orientationFallbackUsed: false,
        candidateAttempts: 1,
        durationMs: 10,
      });
      const partialRes = await fetch(
        `${baseUrl}/api/notices/${encodeURIComponent(stored.id)}/extract`,
        {method: 'POST'},
      );
      assert.equal(partialRes.status, 200);
      const partialBody = (await partialRes.json()) as {
        extractionStatus: string;
        isComplete: boolean;
      };
      assert.equal(partialBody.extractionStatus, 'partial');
      assert.equal(partialBody.isComplete, false);

      // 3. Empty whitespace text -> never complete, returns 422
      nextAction = async () => ({
        status: 'extracted',
        isComplete: true,
        text: '   \n\t  ',
        confidence: 99,
        inkCoverageRatio: 1,
        languageMode: 'eng+hin',
        sourceType: 'png',
        width: 32,
        height: 32,
        selectedOrientation: 0,
        orientationFallbackUsed: false,
        candidateAttempts: 1,
        durationMs: 10,
      });
      const emptyRes = await fetch(
        `${baseUrl}/api/notices/${encodeURIComponent(stored.id)}/extract`,
        {method: 'POST'},
      );
      assert.equal(emptyRes.status, 422);
      const emptyBody = (await emptyRes.json()) as {
        code: string;
        extractionStatus?: string;
      };
      assert.equal(emptyBody.code, 'EMPTY_OR_UNREADABLE_DOCUMENT');
      assert.equal(emptyBody.extractionStatus, undefined);

      // 4. Every ImageOcrErrorCode & raw unexpected exception sanitized over HTTP
      const matrix: Array<[ImageOcrErrorCode, ImageOcrHttpStatus, string]> = [
        ['MALFORMED_IMAGE', 400, 'INVALID_REQUEST'],
        ['UNSUPPORTED_IMAGE_INPUT', 400, 'UNSUPPORTED_DOCUMENT'],
        ['DOCUMENT_NOT_FOUND', 404, 'DOCUMENT_NOT_FOUND'],
        ['DIMENSION_LIMIT_EXCEEDED', 413, 'DOCUMENT_PROCESSING_LIMIT_OR_TIMEOUT'],
        ['PIXEL_LIMIT_EXCEEDED', 413, 'DOCUMENT_PROCESSING_LIMIT_OR_TIMEOUT'],
        ['OCR_OUTPUT_LIMIT_EXCEEDED', 413, 'DOCUMENT_PROCESSING_LIMIT_OR_TIMEOUT'],
        ['OCR_TIMEOUT', 413, 'DOCUMENT_PROCESSING_LIMIT_OR_TIMEOUT'],
        ['WORKER_MEMORY_EXCEEDED', 413, 'DOCUMENT_PROCESSING_LIMIT_OR_TIMEOUT'],
        ['EMPTY_OCR_OUTPUT', 422, 'EMPTY_OR_UNREADABLE_DOCUMENT'],
        ['UNUSABLE_OCR_OUTPUT', 422, 'EMPTY_OR_UNREADABLE_DOCUMENT'],
        ['OCR_LANGUAGE_DATA_ERROR', 500, 'INTERNAL_PROCESSING_ERROR'],
        ['INTERNAL_OCR_ERROR', 500, 'INTERNAL_PROCESSING_ERROR'],
      ];

      for (const [internalCode, status, publicCode] of matrix) {
        nextAction = async () => {
          throw new ImageOcrError(
            internalCode,
            `Worker 42 failed inside tesseract langPath=/tmp/noticelens-ocr-lang-secret/eng.traineddata maxOldGenerationSizeMb=384\n at Object.run (/app/server/imageOcrWorker.ts:10:3)`,
            status,
          );
        };
        const errRes = await fetch(
          `${baseUrl}/api/notices/${encodeURIComponent(stored.id)}/extract`,
          {method: 'POST'},
        );
        assert.equal(errRes.status, status);
        const errBody = (await errRes.json()) as {
          code: string;
          message: string;
          extractionStatus?: string;
        };
        assert.equal(errBody.code, publicCode);
        assert.equal(errBody.extractionStatus, undefined);
        assert.doesNotMatch(
          JSON.stringify(errBody),
          SENSITIVE_LEAK_REGEX,
          `Internal leakage for ${internalCode}`,
        );
      }

      // 5. Raw unknown Error -> sanitized 500
      nextAction = async () => {
        throw new Error(
          'ERR_WORKER_OUT_OF_MEMORY in /app/applet/node_modules/tesseract.js/worker at run (/app/server.ts:9:1)',
        );
      };
      const unknownRes = await fetch(
        `${baseUrl}/api/notices/${encodeURIComponent(stored.id)}/extract`,
        {method: 'POST'},
      );
      assert.equal(unknownRes.status, 500);
      const unknownJson = (await unknownRes.json()) as {code: string};
      assert.equal(unknownJson.code, 'INTERNAL_PROCESSING_ERROR');
      assert.doesNotMatch(JSON.stringify(unknownJson), SENSITIVE_LEAK_REGEX);
    },
    {imageOcrService: stubService},
  );
});

test('Security boundary: rejected uploads, PDFs, malformed IDs, and expired documents never invoke OCR', async () => {
  const service = new InstrumentedImageOcrService();
  attachSpawnSpy(service);
  const pdfService = new InstrumentedPdfExtractionService();

  const validPng = await renderSolidImage('png', 64, 64);
  const validPdf = await makePdfBuffer();

  // Deterministic clock keeps live PDF upload+extraction isolated from expiry assertions
  let currentNowMs = 1_000_000;

  await withTestServer(
    async ({baseUrl, store}) => {
      // 1. Invalid extension (.txt)
      const extRes = await fetch(`${baseUrl}/api/notices/upload`, {
        method: 'POST',
        body: buildUploadFormData(
          'notice.txt',
          'text/plain',
          Buffer.from('Hello'),
        ),
      });
      assert.equal(extRes.status, 400);

      // 2. Invalid MIME type (application/octet-stream)
      const mimeRes = await fetch(`${baseUrl}/api/notices/upload`, {
        method: 'POST',
        body: buildUploadFormData(
          'notice.png',
          'application/octet-stream',
          validPng,
        ),
      });
      assert.equal(mimeRes.status, 400);

      // 3. Invalid magic bytes
      const magicRes = await fetch(`${baseUrl}/api/notices/upload`, {
        method: 'POST',
        body: buildUploadFormData(
          'fake.png',
          'image/png',
          Buffer.from('<html><script>alert(1)</script></html>'),
        ),
      });
      assert.equal(magicRes.status, 400);

      // 4. Corrupted / truncated image
      const corruptRes = await fetch(`${baseUrl}/api/notices/upload`, {
        method: 'POST',
        body: buildUploadFormData(
          'corrupt.png',
          'image/png',
          validPng.subarray(0, Math.floor(validPng.length * 0.5)),
        ),
      });
      assert.equal(corruptRes.status, 400);

      // 5. Oversized file (> 10 MB)
      const oversizedBuf = Buffer.concat([
        validPng,
        Buffer.alloc(MAX_NOTICE_FILE_BYTES + 1 - validPng.length, 0),
      ]);
      const bigRes = await fetch(`${baseUrl}/api/notices/upload`, {
        method: 'POST',
        body: buildUploadFormData('huge.png', 'image/png', oversizedBuf),
      });
      assert.equal(bigRes.status, 413);

      // 6. Excessive image dimensions (10,001 x 10 PNG)
      const widePng = await renderSolidImage('png', 10_001, 10);
      const wideRes = await fetch(`${baseUrl}/api/notices/upload`, {
        method: 'POST',
        body: buildUploadFormData('wide.png', 'image/png', widePng),
      });
      assert.equal(wideRes.status, 413);

      // 7. Excessive pixel count (6,000 x 5,000 = 30 MP PNG)
      const bombPng = await renderSolidImage('png', 6_000, 5_000);
      const bombRes = await fetch(`${baseUrl}/api/notices/upload`, {
        method: 'POST',
        body: buildUploadFormData('bomb.png', 'image/png', bombPng),
      });
      assert.equal(bombRes.status, 413);

      // 8. Format mismatch / structurally invalid image (PNG bytes claiming JPEG)
      const spoofRes = await fetch(`${baseUrl}/api/notices/upload`, {
        method: 'POST',
        body: buildUploadFormData('mismatch.jpg', 'image/jpeg', validPng),
      });
      assert.equal(spoofRes.status, 400);

      assert.deepEqual(store.getStats(), {count: 0, totalBytes: 0});

      // 9. Uploaded PDF dispatches to PdfExtractionService and NEVER enters ImageOcrService
      const pdfUpload = await fetch(`${baseUrl}/api/notices/upload`, {
        method: 'POST',
        body: buildUploadFormData('notice.pdf', 'application/pdf', validPdf),
      });
      assert.equal(pdfUpload.status, 201);
      const {documentId: pdfId} = (await pdfUpload.json()) as {
        documentId: string;
      };
      const pdfExtract = await fetch(
        `${baseUrl}/api/notices/${encodeURIComponent(pdfId)}/extract`,
        {method: 'POST'},
      );
      assert.equal(pdfExtract.status, 200);
      const pdfBody = (await pdfExtract.json()) as Record<string, unknown>;
      assert.equal(pdfBody.documentId, pdfId);
      assert.equal(pdfBody.sourceType, 'pdf');
      assert.equal(pdfBody.pipeline, 'pdf_native');
      assert.equal(pdfBody.extractionStatus, 'complete');
      assert.equal(pdfBody.isComplete, true);
      assert.equal(pdfBody.confidence, undefined);
      assert.match(String(pdfBody.text), /School Notice PDF/i);
      assert.doesNotMatch(JSON.stringify(pdfBody), SENSITIVE_LEAK_REGEX);
      assert.equal(pdfService.tempStoreCallCount, 1);
      assert.equal(pdfService.bufferCallCount, 1);
      assert.equal(pdfService.createWorkerCount, 1);
      assert.equal(pdfService.getStats().active, 0);

      // 10. Blank/malformed/missing IDs
      const blankIdRes = await fetch(`${baseUrl}/api/notices/%20%09%20/extract`, {
        method: 'POST',
      });
      assert.equal(blankIdRes.status, 400);
      assert.equal(
        ((await blankIdRes.json()) as {code: string}).code,
        'INVALID_REQUEST',
      );

      const missingIdRes = await fetch(
        `${baseUrl}/api/notices/doc_missing_id/extract`,
        {method: 'POST'},
      );
      assert.equal(missingIdRes.status, 404);
      assert.equal(
        ((await missingIdRes.json()) as {code: string}).code,
        'DOCUMENT_NOT_FOUND',
      );

      // 11. Expired temporary documents (image & PDF) -> 404 without invoking OCR or PDF engine
      const expiringPng = store.save({
        fileType: 'png',
        mimeType: 'image/png',
        buffer: validPng,
      });
      const expiringPdf = store.save({
        fileType: 'pdf',
        mimeType: 'application/pdf',
        buffer: validPdf,
      });
      currentNowMs += 1_001;

      const expiredPngRes = await fetch(
        `${baseUrl}/api/notices/${encodeURIComponent(expiringPng.id)}/extract`,
        {method: 'POST'},
      );
      assert.equal(expiredPngRes.status, 404);
      assert.equal(
        ((await expiredPngRes.json()) as {code: string}).code,
        'DOCUMENT_NOT_FOUND',
      );

      const expiredPdfRes = await fetch(
        `${baseUrl}/api/notices/${encodeURIComponent(expiringPdf.id)}/extract`,
        {method: 'POST'},
      );
      assert.equal(expiredPdfRes.status, 404);
      assert.equal(
        ((await expiredPdfRes.json()) as {code: string}).code,
        'DOCUMENT_NOT_FOUND',
      );

      // Crucial invariants:
      // - Image OCR execution and worker spawn never ran (including for PDFs)
      // - PDF service did not run again for malformed, missing, or expired docs
      assert.equal(service.tempStoreCallCount, 0);
      assert.equal(service.bufferCallCount, 0);
      assert.equal(service.spawnCount, 0);
      assert.equal(pdfService.tempStoreCallCount, 1);
      assert.equal(pdfService.bufferCallCount, 1);
    },
    {imageOcrService: service, pdfExtractionService: pdfService},
    {ttlMs: 1_000, now: () => currentNowMs},
  );

  assert.equal(countOcrTempDirs(), 0);
});

test('Concurrency with real ImageOcrService: deterministic single-job enforcement across same-doc, cross-doc, and 5-request burst', async () => {
  const noticePng = await renderNoticeImage('png', [
    'CONCURRENCY TEST NOTICE',
    'Hall 09 at 10:00 AM',
  ]);
  const service = new InstrumentedImageOcrService({timeoutMs: 25_000});
  let workerSpawnedGate = createDeferred<void>();
  attachSpawnSpy(service, {
    onSpawn: () => {
      workerSpawnedGate.resolve();
    },
  });

  await withTestServer(
    async ({baseUrl, store}) => {
      const docA = store.save({
        fileType: 'png',
        mimeType: 'image/png',
        buffer: noticePng,
      });
      const docB = store.save({
        fileType: 'png',
        mimeType: 'image/png',
        buffer: noticePng,
      });

      // 1. Same-document deterministic barrier: wait until outer worker is active
      const firstReq = fetch(
        `${baseUrl}/api/notices/${encodeURIComponent(docA.id)}/extract`,
        {method: 'POST'},
      );
      await workerSpawnedGate.promise;

      const sameDocSecond = await fetch(
        `${baseUrl}/api/notices/${encodeURIComponent(docA.id)}/extract`,
        {method: 'POST'},
      );
      assert.equal(sameDocSecond.status, 503);
      assert.equal(sameDocSecond.headers.get('retry-after'), '5');
      assert.equal(
        ((await sameDocSecond.json()) as {code: string}).code,
        'SERVICE_UNAVAILABLE',
      );

      // 2. Cross-document deterministic barrier while docA worker is still active
      const diffDocSecond = await fetch(
        `${baseUrl}/api/notices/${encodeURIComponent(docB.id)}/extract`,
        {method: 'POST'},
      );
      assert.equal(diffDocSecond.status, 503);
      assert.equal(diffDocSecond.headers.get('retry-after'), '5');
      assert.equal(
        ((await diffDocSecond.json()) as {code: string}).code,
        'SERVICE_UNAVAILABLE',
      );

      const firstRes = await firstReq;
      assert.equal(firstRes.status, 200);
      assert.equal(service.bufferCallCount, 1);
      assert.equal(service.spawnCount, 1);
      assert.equal(service.getStats().active, 0);

      // 3. Simultaneous 5-request burst (3 same-doc + 2 different-doc)
      workerSpawnedGate = createDeferred<void>();
      const beforeBurstBuffers = service.bufferCallCount;
      const beforeBurstSpawns = service.spawnCount;
      const burstResponses = await Promise.all([
        fetch(`${baseUrl}/api/notices/${encodeURIComponent(docA.id)}/extract`, {
          method: 'POST',
        }),
        fetch(`${baseUrl}/api/notices/${encodeURIComponent(docA.id)}/extract`, {
          method: 'POST',
        }),
        fetch(`${baseUrl}/api/notices/${encodeURIComponent(docB.id)}/extract`, {
          method: 'POST',
        }),
        fetch(`${baseUrl}/api/notices/${encodeURIComponent(docA.id)}/extract`, {
          method: 'POST',
        }),
        fetch(`${baseUrl}/api/notices/${encodeURIComponent(docB.id)}/extract`, {
          method: 'POST',
        }),
      ]);
      const sortedStatuses = burstResponses.map((r) => r.status).sort((a, b) => a - b);
      assert.deepEqual(sortedStatuses, [200, 503, 503, 503, 503]);
      assert.equal(service.bufferCallCount - beforeBurstBuffers, 1);
      assert.equal(service.spawnCount - beforeBurstSpawns, 1);
      assert.equal(service.maxObservedActive, 1);
      assert.equal(service.getStats().active, 0);
    },
    {imageOcrService: service},
  );

  assert.equal(countOcrTempDirs(), 0);
});

test('Rate limiting: extraction limiter isolates upload limiter and remains bounded under key churn', async () => {
  const pngBuffer = await renderSolidImage('png');
  const stubService = {
    isDisposed: () => false,
    getStats: () => ({active: 0, maxConcurrent: 1}),
    dispose: async () => {},
    extractFromTempStore: async () => ({
      status: 'extracted',
      isComplete: true,
      text: 'RATE LIMIT OK',
      confidence: 88,
      inkCoverageRatio: 0.95,
      languageMode: 'eng+hin',
      sourceType: 'png',
      width: 32,
      height: 32,
      selectedOrientation: 0,
      orientationFallbackUsed: false,
      candidateAttempts: 1,
      durationMs: 10,
    }),
  } as unknown as ImageOcrService;

  // 1. Cross-limiter independence: exhausting extraction limiter must NOT affect uploads, and vice versa
  await withTestServer(
    async ({baseUrl, store}) => {
      const stored = store.save({
        fileType: 'png',
        mimeType: 'image/png',
        buffer: pngBuffer,
      });

      // Exhaust extraction quota (2 requests)
      for (let i = 0; i < 2; i += 1) {
        const res = await fetch(
          `${baseUrl}/api/notices/${encodeURIComponent(stored.id)}/extract`,
          {method: 'POST'},
        );
        assert.equal(res.status, 200);
      }
      const extractBlocked = await fetch(
        `${baseUrl}/api/notices/${encodeURIComponent(stored.id)}/extract`,
        {method: 'POST'},
      );
      assert.equal(extractBlocked.status, 429);
      const extractRetry = Number(extractBlocked.headers.get('retry-after'));
      assert.ok(Number.isFinite(extractRetry) && extractRetry >= 1);

      // Upload limiter still has full independent quota (2 uploads)
      for (let i = 0; i < 2; i += 1) {
        const upRes = await fetch(`${baseUrl}/api/notices/upload`, {
          method: 'POST',
          body: buildUploadFormData(`up-${i}.png`, 'image/png', pngBuffer),
        });
        assert.equal(upRes.status, 201);
      }
      const uploadBlocked = await fetch(`${baseUrl}/api/notices/upload`, {
        method: 'POST',
        body: buildUploadFormData('up-blocked.png', 'image/png', pngBuffer),
      });
      assert.equal(uploadBlocked.status, 429);
    },
    {
      imageOcrService: stubService,
      rateLimit: {windowMs: 60_000, maxRequests: 2},
      extractionRateLimit: {windowMs: 60_000, maxRequests: 2},
    },
  );

  // 2. Bounded memory under key churn on extraction endpoint (maxKeys: 3)
  await withTestServer(
    async ({baseUrl, app, store}) => {
      const stored = store.save({
        fileType: 'png',
        mimeType: 'image/png',
        buffer: pngBuffer,
      });

      const limiter = app.locals.extractionRateLimiter as UploadRateLimiter;
      for (let i = 0; i < 3; i += 1) {
        const okRes = await fetch(
          `${baseUrl}/api/notices/${encodeURIComponent(stored.id)}/extract`,
          {
            method: 'POST',
            headers: {'X-Forwarded-For': `198.51.100.${i + 10}`},
          },
        );
        assert.equal(okRes.status, 200);
      }
      assert.equal(limiter.getTrackedKeyCount(), 3);

      // Churn 12 new distinct client IPs -> fail closed with 429 without exceeding maxKeys=3
      for (let i = 0; i < 12; i += 1) {
        const churnRes = await fetch(
          `${baseUrl}/api/notices/${encodeURIComponent(stored.id)}/extract`,
          {
            method: 'POST',
            headers: {'X-Forwarded-For': `203.0.113.${i + 1}`},
          },
        );
        assert.equal(churnRes.status, 429);
        const retryAfter = Number(churnRes.headers.get('retry-after'));
        assert.ok(Number.isFinite(retryAfter) && retryAfter >= 1);
        assert.equal(limiter.getTrackedKeyCount(), 3);
      }
    },
    {
      imageOcrService: stubService,
      trustProxy: 1,
      extractionRateLimit: {windowMs: 60_000, maxRequests: 2, maxKeys: 3},
    },
  );
});

test('Abort & real-worker cleanup ordering: keeps capacity locked until outer worker exits and temp dir cleans up, and handles all disconnect phases', async () => {
  const multiLineNotice = await renderNoticeImage('png', [
    'ANNUAL SPORTS DAY NOTICE',
    'Track & Field Registration Counter 02',
    'Bring signed permission form before 18 Dec',
    'Principal Signature Verified',
  ]);

  // 1. Real outer Worker + real ImageOcrService:
  //    (a) disconnect during worker initialization,
  //    (b) capacity remains busy (503) UNTIL worker.terminate() AND temp dir cleanup settle,
  //    (c) disconnect during active Tesseract recognition,
  //    (d) retry afterwards succeeds with 200 and zero leaked temp dirs.
  {
    const service = new InstrumentedImageOcrService({timeoutMs: 25_000});
    let spawnGate = createDeferred<void>();
    let terminateHold = createDeferred<void>();
    let useTerminateHold = false;
    let terminateInvoked = false;
    let workerExited = false;

    attachSpawnSpy(service, {
      onSpawn: () => spawnGate.resolve(),
      wrapWorker: (worker) => {
        worker.once('exit', () => {
          workerExited = true;
        });
        const origTerminate = worker.terminate.bind(worker);
        worker.terminate = async () => {
          terminateInvoked = true;
          if (useTerminateHold) {
            await terminateHold.promise;
          }
          return origTerminate();
        };
        return worker;
      },
    });

    await withTestServer(
      async ({baseUrl, store}) => {
        const stored = store.save({
          fileType: 'png',
          mimeType: 'image/png',
          buffer: multiLineNotice,
        });

        // (a) Disconnect right as worker spawns (init phase) with held terminate() gate
        // so we deterministically verify capacity is NOT released early!
        useTerminateHold = true;
        const acInit = new AbortController();
        const initReq = fetch(
          `${baseUrl}/api/notices/${encodeURIComponent(stored.id)}/extract`,
          {method: 'POST', signal: acInit.signal},
        ).catch(() => null);

        await spawnGate.promise;
        acInit.abort();

        // Wait until worker.terminate() has been entered (held at terminateHold)
        while (!terminateInvoked) {
          await new Promise((r) => setTimeout(r, 5));
        }

        // Invariant: while worker termination & temp-dir cleanup are still pending,
        // active === 1 and workerExited === false and concurrent requests receive 503!
        assert.equal(workerExited, false);
        assert.equal(service.getStats().active, 1);
        const busyDuringCleanup = await fetch(
          `${baseUrl}/api/notices/${encodeURIComponent(stored.id)}/extract`,
          {method: 'POST'},
        );
        assert.equal(busyDuringCleanup.status, 503);
        assert.equal(busyDuringCleanup.headers.get('retry-after'), '5');

        // Release worker termination gate and await full cleanup settlement
        terminateHold.resolve();
        await initReq;
        while (service.getStats().active > 0) {
          await new Promise((r) => setTimeout(r, 5));
        }
        assert.equal(workerExited, true);
        assert.equal(service.getStats().active, 0);
        assert.equal(countOcrTempDirs(), 0);

        // (b) Disconnect during active Tesseract recognition on a real outer worker
        useTerminateHold = false;
        spawnGate = createDeferred<void>();
        terminateInvoked = false;
        workerExited = false;
        const acActive = new AbortController();
        const activeReq = fetch(
          `${baseUrl}/api/notices/${encodeURIComponent(stored.id)}/extract`,
          {method: 'POST', signal: acActive.signal},
        ).catch(() => null);

        await spawnGate.promise;
        // Let worker advance into active Tesseract recognition before aborting
        await new Promise((r) => setTimeout(r, 150));
        acActive.abort();
        await activeReq;
        while (service.getStats().active > 0) {
          await new Promise((r) => setTimeout(r, 5));
        }
        assert.equal(workerExited, true);
        assert.equal(service.getStats().active, 0);
        assert.equal(countOcrTempDirs(), 0);

        // (c) Subsequent full extraction succeeds cleanly -> 200 complete
        const okRes = await fetch(
          `${baseUrl}/api/notices/${encodeURIComponent(stored.id)}/extract`,
          {method: 'POST'},
        );
        assert.equal(okRes.status, 200);
        const okJson = (await okRes.json()) as {
          extractionStatus: string;
          isComplete: boolean;
          text: string;
        };
        assert.equal(okJson.extractionStatus, 'complete');
        assert.equal(okJson.isComplete, true);
        assert.match(okJson.text, /SPORTS DAY/i);
        assert.equal(service.getStats().active, 0);
        assert.equal(countOcrTempDirs(), 0);
      },
      {imageOcrService: service},
    );
  }

  // 2. Disconnect before OCR starts (aborted while streaming request body)
  {
    const service = new InstrumentedImageOcrService();
    await withTestServer(
      async ({baseUrl, store}) => {
        const stored = store.save({
          fileType: 'png',
          mimeType: 'image/png',
          buffer: multiLineNotice,
        });
        const url = new URL(
          `${baseUrl}/api/notices/${encodeURIComponent(stored.id)}/extract`,
        );
        await new Promise<void>((resolve) => {
          const req = http.request({
            hostname: url.hostname,
            port: url.port,
            path: url.pathname,
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'Transfer-Encoding': 'chunked',
            },
          });
          req.on('error', () => resolve());
          req.write('{');
          setTimeout(() => {
            req.destroy(new Error('Disconnect before route'));
            resolve();
          }, 15);
        });
        await new Promise((r) => setTimeout(r, 30));
        assert.equal(service.tempStoreCallCount, 0);
        assert.equal(service.bufferCallCount, 0);
      },
      {imageOcrService: service},
    );
  }

  // 3. Disconnect during OCR timeout (spinning worker) & during worker failure
  {
    const spinWorkerUrl = new URL(
      `data:text/javascript,${encodeURIComponent(
        `import { parentPort } from 'node:worker_threads';
         parentPort.on('message', () => {
           while (true) {}
         });`,
      )}`,
    );
    const service = new InstrumentedImageOcrService({
      timeoutMs: 80,
      workerScriptUrl: spinWorkerUrl,
    });
    const spawned = createDeferred<void>();
    attachSpawnSpy(service, {onSpawn: () => spawned.resolve()});

    await withTestServer(
      async ({baseUrl, store}) => {
        const stored = store.save({
          fileType: 'png',
          mimeType: 'image/png',
          buffer: multiLineNotice,
        });
        const ac = new AbortController();
        const reqPromise = fetch(
          `${baseUrl}/api/notices/${encodeURIComponent(stored.id)}/extract`,
          {method: 'POST', signal: ac.signal},
        ).catch(() => null);
        await spawned.promise;
        setTimeout(() => ac.abort(), 70);
        await reqPromise;
        while (service.getStats().active > 0) {
          await new Promise((r) => setTimeout(r, 5));
        }
        assert.equal(service.getStats().active, 0);
        assert.equal(countOcrTempDirs(), 0);
      },
      {imageOcrService: service},
    );
  }

  {
    const delayedFailWorkerUrl = new URL(
      `data:text/javascript,${encodeURIComponent(
        `import { parentPort } from 'node:worker_threads';
         parentPort.on('message', (req) => {
           setTimeout(() => {
             parentPort.postMessage({
               id: req.id,
               ok: false,
               error: { code: 'INTERNAL_OCR_ERROR', message: 'fail', statusCode: 500 },
             });
           }, 120);
         });`,
      )}`,
    );
    const service = new InstrumentedImageOcrService({
      timeoutMs: 2_000,
      workerScriptUrl: delayedFailWorkerUrl,
    });
    const spawned = createDeferred<void>();
    attachSpawnSpy(service, {onSpawn: () => spawned.resolve()});

    await withTestServer(
      async ({baseUrl, store}) => {
        const stored = store.save({
          fileType: 'png',
          mimeType: 'image/png',
          buffer: multiLineNotice,
        });
        const ac = new AbortController();
        const reqPromise = fetch(
          `${baseUrl}/api/notices/${encodeURIComponent(stored.id)}/extract`,
          {method: 'POST', signal: ac.signal},
        ).catch(() => null);
        await spawned.promise;
        ac.abort();
        await reqPromise;
        while (service.getStats().active > 0) {
          await new Promise((r) => setTimeout(r, 5));
        }
        assert.equal(service.getStats().active, 0);
        assert.equal(countOcrTempDirs(), 0);

        // Lock must be released so next request executes (gets 500 from worker rather than 503)
        const followUp = await fetch(
          `${baseUrl}/api/notices/${encodeURIComponent(stored.id)}/extract`,
          {method: 'POST'},
        );
        assert.equal(followUp.status, 500);
      },
      {imageOcrService: service},
    );
  }
});

test('Cleanup & per-document lock release after partial, low-confidence, error, and closed-response paths', async () => {
  const partialPng = await renderPartialNoticePng();
  const blankPng = await renderSolidImage('png');

  await withTestServer(async ({baseUrl, store, imageOcrService}) => {
    // Partial real OCR -> active=0, tempDirs=0, same doc can re-run cleanly
    const partialDoc = store.save({
      fileType: 'png',
      mimeType: 'image/png',
      buffer: partialPng,
    });
    const p1 = await fetch(
      `${baseUrl}/api/notices/${encodeURIComponent(partialDoc.id)}/extract`,
      {method: 'POST'},
    );
    assert.equal(p1.status, 200);
    assert.equal(
      ((await p1.json()) as {extractionStatus: string}).extractionStatus,
      'partial',
    );
    assert.equal(imageOcrService.getStats().active, 0);
    assert.equal(countOcrTempDirs(), 0);

    const p2 = await fetch(
      `${baseUrl}/api/notices/${encodeURIComponent(partialDoc.id)}/extract`,
      {method: 'POST'},
    );
    assert.equal(p2.status, 200);
    assert.equal(imageOcrService.getStats().active, 0);
    assert.equal(countOcrTempDirs(), 0);

    // 422 blank image -> active=0, tempDirs=0, lock released
    const blankDoc = store.save({
      fileType: 'png',
      mimeType: 'image/png',
      buffer: blankPng,
    });
    const b1 = await fetch(
      `${baseUrl}/api/notices/${encodeURIComponent(blankDoc.id)}/extract`,
      {method: 'POST'},
    );
    assert.equal(b1.status, 422);
    assert.equal(imageOcrService.getStats().active, 0);
    assert.equal(countOcrTempDirs(), 0);

    const b2 = await fetch(
      `${baseUrl}/api/notices/${encodeURIComponent(blankDoc.id)}/extract`,
      {method: 'POST'},
    );
    assert.equal(b2.status, 422);
    assert.equal(imageOcrService.getStats().active, 0);
    assert.equal(countOcrTempDirs(), 0);
  });

  // Low-confidence extraction (real outer Worker returning confidence: 45) -> cleanup + lock release
  {
    const lowConfidenceWorkerUrl = new URL(
      `data:text/javascript,${encodeURIComponent(
        `import { parentPort } from 'node:worker_threads';
         parentPort.on('message', (req) => {
           parentPort.postMessage({
             id: req.id,
             ok: true,
             result: {
               text: 'BLURRY NOTICE',
               languageMode: 'eng+hin',
               confidence: 45,
               selectedOrientation: 0,
               orientationFallbackUsed: false,
               candidateAttempts: 1,
               durationMs: 18,
               status: 'extracted',
               isComplete: true,
               inkCoverageRatio: 0.92,
               sourceType: 'png',
               width: 32,
               height: 32,
             },
           });
         });`,
      )}`,
    );
    const service = new InstrumentedImageOcrService({
      timeoutMs: 2_000,
      workerScriptUrl: lowConfidenceWorkerUrl,
    });
    await withTestServer(
      async ({baseUrl, store}) => {
        const doc = store.save({
          fileType: 'png',
          mimeType: 'image/png',
          buffer: blankPng,
        });
        for (let attempt = 0; attempt < 2; attempt += 1) {
          const res = await fetch(
            `${baseUrl}/api/notices/${encodeURIComponent(doc.id)}/extract`,
            {method: 'POST'},
          );
          assert.equal(res.status, 200);
          const json = (await res.json()) as {
            extractionStatus: string;
            isComplete: boolean;
            confidence: {band: string; score: number};
            warning?: string;
          };
          assert.equal(json.extractionStatus, 'low_confidence');
          assert.equal(json.isComplete, false);
          assert.equal(json.confidence.band, 'low');
          assert.match(json.warning ?? '', /low|confidence/i);
          assert.equal(service.getStats().active, 0);
          assert.equal(countOcrTempDirs(), 0);
        }
      },
      {imageOcrService: service},
    );
  }

  // No HTTP response writes after client connection is closed
  {
    const gate = createDeferred<void>();
    const release = createDeferred<void>();
    let writesAfterClose = 0;
    const delayedService = {
      isDisposed: () => false,
      getStats: () => ({active: 0, maxConcurrent: 1}),
      dispose: async () => {},
      extractFromTempStore: async (): Promise<ImageOcrResult> => {
        gate.resolve();
        await release.promise;
        return {
          status: 'extracted',
          isComplete: true,
          text: 'TOO LATE',
          confidence: 95,
          inkCoverageRatio: 0.99,
          languageMode: 'eng+hin',
          sourceType: 'png',
          width: 32,
          height: 32,
          selectedOrientation: 0,
          orientationFallbackUsed: false,
          candidateAttempts: 1,
          durationMs: 15,
        };
      },
    } as unknown as ImageOcrService;

    const store = new TempDocumentStore({cleanupIntervalMs: 0});
    const validationService = new StructuralValidationService();
    const app = await createApp({
      isProduction: true,
      tempStore: store,
      validationService,
      imageOcrService: delayedService,
    });
    const server = http.createServer((req, res) => {
      let closed = false;
      res.on('close', () => {
        closed = true;
      });
      const origWrite = res.write.bind(res);
      const origEnd = res.end.bind(res);
      res.write = ((...args: unknown[]) => {
        if (closed || res.destroyed) {
          writesAfterClose += 1;
        }
        return (origWrite as (...a: unknown[]) => boolean)(...args);
      }) as typeof res.write;
      res.end = ((...args: unknown[]) => {
        if (closed || res.destroyed) {
          writesAfterClose += 1;
        }
        return (origEnd as (...a: unknown[]) => typeof res)(...args);
      }) as typeof res.end;
      app(req, res);
    });
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve());
    });
    const {port} = server.address() as AddressInfo;
    const doc = store.save({
      fileType: 'png',
      mimeType: 'image/png',
      buffer: blankPng,
    });

    try {
      const ac = new AbortController();
      const pending = fetch(
        `http://127.0.0.1:${port}/api/notices/${encodeURIComponent(doc.id)}/extract`,
        {method: 'POST', signal: ac.signal},
      ).catch(() => null);

      await gate.promise;
      ac.abort();
      await pending;
      await new Promise((r) => setTimeout(r, 20));
      release.resolve();
      await new Promise((r) => setTimeout(r, 30));

      assert.equal(writesAfterClose, 0);
    } finally {
      await validationService.dispose();
      store.dispose();
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    }
  }
});
