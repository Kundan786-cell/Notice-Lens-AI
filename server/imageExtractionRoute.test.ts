import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type {AddressInfo} from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {Worker} from 'node:worker_threads';
import {PDFDocument} from '@cantoo/pdf-lib';
import sharp from 'sharp';
import {
  createApp,
  createGracefulShutdownHandler,
  type CreateAppOptions,
} from '../server.ts';
import {ImageOcrError} from './imageOcrErrors.ts';
import type {ImageOcrResult} from './imageOcrExtractor.ts';
import {ImageOcrService, type ImageOcrServiceOptions} from './imageOcrService.ts';
import {
  PdfExtractionService,
  type PdfExtractionServiceOptions,
} from './pdfExtractionService.ts';
import {
  PdfExtractionError,
  type PdfExtractionResult,
} from './pdfTextExtractor.ts';
import {StructuralValidationService} from './structuralValidation.ts';
import {
  TempDocumentStore,
  type TempDocumentStoreOptions,
} from './tempDocumentStore.ts';

let previousTmpDir: string | undefined;
let suiteTmpDir: string;

test.before(() => {
  previousTmpDir = process.env.TMPDIR;
  suiteTmpDir = fs.mkdtempSync(
    path.join(os.tmpdir(), 'noticelens-extract-route-suite-'),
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

async function renderReadableNoticeImage(
  format: 'jpeg' | 'png' | 'webp' = 'png',
): Promise<Buffer> {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1100" height="420" viewBox="0 0 1100 420">
    <rect width="100%" height="100%" fill="#ffffff"/>
    <text x="60" y="95" font-family="Noto Sans, DejaVu Sans, sans-serif" font-size="38" font-weight="bold" fill="#111111">SCHOOL NOTICE</text>
    <text x="60" y="165" font-family="Noto Sans, DejaVu Sans, sans-serif" font-size="32" fill="#111111">Date: 19 Dec 2026</text>
    <text x="60" y="235" font-family="Noto Sans, DejaVu Sans, sans-serif" font-size="32" fill="#111111">Submit fee receipt at Room 12</text>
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

async function renderReadableNoticePng(): Promise<Buffer> {
  return renderReadableNoticeImage('png');
}

async function renderBlankWhitePng(): Promise<Buffer> {
  return sharp({
    create: {
      width: 400,
      height: 240,
      channels: 3,
      background: {r: 255, g: 255, b: 255},
    },
  })
    .png()
    .toBuffer();
}

async function makePdfBuffer(
  text = 'SCHOOL NOTICE\nSubmit library books by Friday at Room 14.',
): Promise<Buffer> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([612, 792]);
  const lines = text.split('\n');
  let y = 740;
  for (const line of lines) {
    page.drawText(line, {x: 40, y});
    y -= 24;
  }
  return Buffer.from(await doc.save());
}

async function makeScannedPdfBuffer(): Promise<Buffer> {
  const doc = await PDFDocument.create();
  const pngBytes = await renderBlankWhitePng();
  const img = await doc.embedPng(pngBytes);
  doc.addPage([612, 792]).drawImage(img, {
    x: 50,
    y: 450,
    width: 240,
    height: 140,
  });
  return Buffer.from(await doc.save());
}

async function makeBlankPdfBuffer(): Promise<Buffer> {
  const doc = await PDFDocument.create();
  doc.addPage([612, 792]);
  return Buffer.from(await doc.save());
}

async function makeMixedPartialPdfBuffer(): Promise<Buffer> {
  const doc = await PDFDocument.create();
  doc
    .addPage([612, 792])
    .drawText('Page 1 Native Notice: Assembly starts at 08:30 AM in Hall B.', {
      x: 40,
      y: 740,
    });
  const pngBytes = await renderBlankWhitePng();
  const img = await doc.embedPng(pngBytes);
  doc.addPage([612, 792]).drawImage(img, {
    x: 50,
    y: 450,
    width: 240,
    height: 140,
  });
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

const ROUTE_SENSITIVE_LEAK_REGEX =
  /(\bworker\b|worker_threads|tesseract|traineddata|langpath|noticelens-ocr-lang-|pdfjs(?!_native\b)|node_modules|maxoldgenerationsize|maxyounggenerationsize|err_worker_|stack\b|\bat\s+[a-z0-9_$.]+\s*\(|(?:\/[a-z0-9._-]+){2,}|[a-z]:\\)/i;

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return {promise, resolve, reject};
}

class InstrumentedRoutePdfService extends PdfExtractionService {
  public tempStoreCallCount = 0;
  public bufferCallCount = 0;
  public createWorkerCount = 0;
  public maxObservedActive = 0;
  public wrapCreatedWorker?: (worker: Worker) => void;
  public onExtractSettled?: () => void;

  constructor(options: PdfExtractionServiceOptions = {}) {
    super({maxConcurrentExtractions: 1, ...options});
  }

  protected override createWorker(): Worker {
    this.createWorkerCount += 1;
    const worker = super.createWorker();
    this.wrapCreatedWorker?.(worker);
    return worker;
  }

  public override async extractFromTempStore(
    ...args: Parameters<PdfExtractionService['extractFromTempStore']>
  ) {
    this.tempStoreCallCount += 1;
    try {
      return await super.extractFromTempStore(...args);
    } finally {
      this.onExtractSettled?.();
    }
  }

  public override async extractFromBuffer(
    ...args: Parameters<PdfExtractionService['extractFromBuffer']>
  ) {
    this.bufferCallCount += 1;
    this.maxObservedActive = Math.max(
      this.maxObservedActive,
      this.getStats().active + 1,
    );
    return super.extractFromBuffer(...args);
  }
}

class InstrumentedRouteOcrService extends ImageOcrService {
  public tempStoreCallCount = 0;
  public bufferCallCount = 0;

  constructor(options: ImageOcrServiceOptions = {}) {
    super(options);
  }

  public override async extractFromTempStore(
    ...args: Parameters<ImageOcrService['extractFromTempStore']>
  ) {
    this.tempStoreCallCount += 1;
    return super.extractFromTempStore(...args);
  }

  public override async extractFromBuffer(
    ...args: Parameters<ImageOcrService['extractFromBuffer']>
  ) {
    this.bufferCallCount += 1;
    return super.extractFromBuffer(...args);
  }
}

async function withRouteServer(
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

test('POST /api/notices/:documentId/extract runs real offline OCR on uploaded PNG and cleans temp dirs', async () => {
  const pngBuffer = await renderReadableNoticePng();

  await withRouteServer(async ({baseUrl, imageOcrService}) => {
    const uploadRes = await fetch(`${baseUrl}/api/notices/upload`, {
      method: 'POST',
      body: buildUploadFormData('school-notice.png', 'image/png', pngBuffer),
    });
    assert.equal(uploadRes.status, 201);
    const uploadJson = (await uploadRes.json()) as {documentId: string};
    assert.ok(uploadJson.documentId.startsWith('doc_'));

    const extractRes = await fetch(
      `${baseUrl}/api/notices/${encodeURIComponent(uploadJson.documentId)}/extract`,
      {method: 'POST'},
    );
    assert.equal(extractRes.status, 200);
    assert.match(
      extractRes.headers.get('content-type') ?? '',
      /application\/json/,
    );

    const body = (await extractRes.json()) as Record<string, unknown>;
    assert.equal(body.documentId, uploadJson.documentId);
    assert.equal(body.sourceType, 'png');
    assert.equal(body.pipeline, 'image_ocr');
    assert.equal(body.extractionStatus, 'complete');
    assert.equal(body.isComplete, true);
    assert.equal(body.warning, undefined);
    assert.match(String(body.text), /SCHOOL NOTICE/i);
    assert.match(String(body.text), /Room 12/i);

    const confidence = body.confidence as {
      score: number;
      band: string;
      disclaimer: string;
    };
    assert.ok(confidence.score >= 75);
    assert.equal(confidence.band, 'high');
    assert.match(confidence.disclaimer, /does not guarantee factual correctness/i);

    const completeness = body.completeness as {
      isComplete: boolean;
      inkCoverageRatio: number;
    };
    assert.equal(completeness.isComplete, true);
    assert.ok(completeness.inkCoverageRatio >= 0);

    const sourceMetadata = body.sourceMetadata as {
      languageMode: string;
      width: number;
      height: number;
      selectedOrientation: number;
      orientationCorrected: boolean;
      durationMs: number;
    };
    assert.equal(sourceMetadata.languageMode, 'eng+hin');
    assert.equal(sourceMetadata.width, 1100);
    assert.equal(sourceMetadata.height, 420);
    assert.equal(sourceMetadata.selectedOrientation, 0);
    assert.equal(sourceMetadata.orientationCorrected, false);
    assert.equal(body.rawLines, undefined);
    assert.equal(body.buffer, undefined);
    assert.equal(imageOcrService.getStats().active, 0);
  });

  assert.equal(countOcrTempDirs(), 0);
});

test('POST /api/notices/:documentId/extract dispatches uploaded PDFs to PdfExtractionService and never invokes ImageOcrService', async () => {
  const pdfBuffer = await makePdfBuffer();
  let ocrCalled = 0;
  const spyImageOcrService = new ImageOcrService();
  const origImageExtract =
    spyImageOcrService.extractFromTempStore.bind(spyImageOcrService);
  spyImageOcrService.extractFromTempStore = async (...args) => {
    ocrCalled += 1;
    return origImageExtract(...args);
  };

  await withRouteServer(
    async ({baseUrl, pdfExtractionService}) => {
      assert.equal(pdfExtractionService.getStats().maxConcurrent, 1);

      const uploadRes = await fetch(`${baseUrl}/api/notices/upload`, {
        method: 'POST',
        body: buildUploadFormData('notice.pdf', 'application/pdf', pdfBuffer),
      });
      assert.equal(uploadRes.status, 201);
      const {documentId} = (await uploadRes.json()) as {documentId: string};

      const extractRes = await fetch(
        `${baseUrl}/api/notices/${encodeURIComponent(documentId)}/extract`,
        {method: 'POST'},
      );
      assert.equal(extractRes.status, 200);
      assert.match(
        extractRes.headers.get('content-type') ?? '',
        /application\/json/,
      );

      const body = (await extractRes.json()) as Record<string, unknown>;
      assert.equal(body.documentId, documentId);
      assert.equal(body.sourceType, 'pdf');
      assert.equal(body.pipeline, 'pdf_native');
      assert.equal(body.extractionStatus, 'complete');
      assert.equal(body.isComplete, true);
      assert.equal(body.confidence, undefined);
      assert.equal(body.warning, undefined);
      assert.match(String(body.text), /SCHOOL NOTICE/i);
      assert.match(String(body.text), /Room 14/i);
      assert.deepEqual(body.completeness, {
        isComplete: true,
        pageCount: 1,
        extractedPageCount: 1,
        nativeTextPages: [1],
        unextractedPages: [],
        blankPages: [],
        textNormalization: 'whitespace_and_line_breaks',
        pageBoundarySeparator: '\n\n',
      });
      assert.equal(ocrCalled, 0);
      assert.equal(pdfExtractionService.getStats().active, 0);
    },
    {imageOcrService: spyImageOcrService},
  );
});

test('POST /api/notices/:documentId/extract dispatches JPEG, PNG, and WEBP to ImageOcrService and never invokes PdfExtractionService', async () => {
  const formats: Array<{
    fileType: 'jpeg' | 'png' | 'webp';
    mimeType: string;
    filename: string;
  }> = [
    {fileType: 'jpeg', mimeType: 'image/jpeg', filename: 'notice.jpg'},
    {fileType: 'png', mimeType: 'image/png', filename: 'notice.png'},
    {fileType: 'webp', mimeType: 'image/webp', filename: 'notice.webp'},
  ];

  let pdfCalled = 0;
  const spyPdfService = {
    isDisposed: () => false,
    getStats: () => ({active: 0, idle: 0, maxConcurrent: 1}),
    dispose: async () => {},
    extractFromTempStore: async () => {
      pdfCalled += 1;
      throw new Error('PdfExtractionService should not be called for images');
    },
  } as unknown as PdfExtractionService;

  await withRouteServer(
    async ({baseUrl}) => {
      for (const fmt of formats) {
        const imgBuf = await renderReadableNoticeImage(fmt.fileType);
        const uploadRes = await fetch(`${baseUrl}/api/notices/upload`, {
          method: 'POST',
          body: buildUploadFormData(fmt.filename, fmt.mimeType, imgBuf),
        });
        assert.equal(uploadRes.status, 201);
        const {documentId} = (await uploadRes.json()) as {documentId: string};

        const extractRes = await fetch(
          `${baseUrl}/api/notices/${encodeURIComponent(documentId)}/extract`,
          {method: 'POST'},
        );
        assert.equal(extractRes.status, 200);
        const body = (await extractRes.json()) as Record<string, unknown>;
        assert.equal(body.documentId, documentId);
        assert.equal(body.sourceType, fmt.fileType);
        assert.equal(body.pipeline, 'image_ocr');
        assert.equal(body.extractionStatus, 'complete');
        assert.equal(body.isComplete, true);
        assert.ok(body.confidence);
      }
      assert.equal(pdfCalled, 0);
    },
    {pdfExtractionService: spyPdfService},
  );

  assert.equal(countOcrTempDirs(), 0);
});

test('POST /api/notices/:documentId/extract returns 404 for missing or expired documentId and 400 for whitespace documentId', async () => {
  const blankPng = await renderBlankWhitePng();

  await withRouteServer(
    async ({baseUrl, store}) => {
      const missingRes = await fetch(
        `${baseUrl}/api/notices/doc_does_not_exist/extract`,
        {method: 'POST'},
      );
      assert.equal(missingRes.status, 404);
      const missingJson = (await missingRes.json()) as {code: string};
      assert.equal(missingJson.code, 'DOCUMENT_NOT_FOUND');

      const whitespaceRes = await fetch(`${baseUrl}/api/notices/%20%20/extract`, {
        method: 'POST',
      });
      assert.equal(whitespaceRes.status, 400);
      const whitespaceJson = (await whitespaceRes.json()) as {code: string};
      assert.equal(whitespaceJson.code, 'INVALID_REQUEST');

      const stored = store.save({
        fileType: 'png',
        mimeType: 'image/png',
        buffer: blankPng,
      });
      await new Promise((r) => setTimeout(r, 40));

      const expiredRes = await fetch(
        `${baseUrl}/api/notices/${encodeURIComponent(stored.id)}/extract`,
        {method: 'POST'},
      );
      assert.equal(expiredRes.status, 404);
      const expiredJson = (await expiredRes.json()) as {code: string};
      assert.equal(expiredJson.code, 'DOCUMENT_NOT_FOUND');
    },
    {},
    {ttlMs: 15},
  );
});

test('POST /api/notices/:documentId/extract enforces per-document in-flight guard and releases on both success and failure', async () => {
  const pngBuffer = await renderBlankWhitePng();
  let callCount = 0;
  let shouldFail = false;
  let releaseFirst!: () => void;
  let rejectFirst!: (err: Error) => void;
  let enteredFirst!: () => void;

  const stubService = {
    isDisposed: () => false,
    getStats: () => ({active: 0, maxConcurrent: 1}),
    dispose: async () => {},
    extractFromTempStore: async () => {
      callCount += 1;
      enteredFirst?.();
      return new Promise<ImageOcrResult>((resolve, reject) => {
        releaseFirst = () =>
          resolve({
            status: 'extracted',
            isComplete: true,
            text: 'NOTICE OK',
            confidence: 88,
            inkCoverageRatio: 0.96,
            languageMode: 'eng+hin',
            sourceType: 'png',
            width: 400,
            height: 240,
            selectedOrientation: 0,
            orientationFallbackUsed: false,
            candidateAttempts: 1,
            durationMs: 25,
          });
        rejectFirst = (err) => reject(err);
        if (shouldFail) {
          // wait for explicit reject call in failure phase
        }
      });
    },
  } as unknown as ImageOcrService;

  await withRouteServer(
    async ({baseUrl, store}) => {
      const stored = store.save({
        fileType: 'png',
        mimeType: 'image/png',
        buffer: pngBuffer,
      });

      const firstEntered = new Promise<void>((resolve) => {
        enteredFirst = resolve;
      });
      const firstReq = fetch(
        `${baseUrl}/api/notices/${encodeURIComponent(stored.id)}/extract`,
        {method: 'POST'},
      );
      await firstEntered;

      // Duplicate concurrent request for same documentId -> 503 + Retry-After: 5
      const dupReq = await fetch(
        `${baseUrl}/api/notices/${encodeURIComponent(stored.id)}/extract`,
        {method: 'POST'},
      );
      assert.equal(dupReq.status, 503);
      assert.equal(dupReq.headers.get('retry-after'), '5');
      const dupJson = (await dupReq.json()) as {code: string};
      assert.equal(dupJson.code, 'SERVICE_UNAVAILABLE');
      assert.equal(callCount, 1);

      releaseFirst();
      const firstRes = await firstReq;
      assert.equal(firstRes.status, 200);

      // Phase 2: Failure releases the per-document in-flight guard cleanly
      shouldFail = true;
      const secondEntered = new Promise<void>((resolve) => {
        enteredFirst = resolve;
      });
      const failingReq = fetch(
        `${baseUrl}/api/notices/${encodeURIComponent(stored.id)}/extract`,
        {method: 'POST'},
      );
      await secondEntered;
      rejectFirst(new ImageOcrError('INTERNAL_OCR_ERROR', 'boom', 500));
      const failRes = await failingReq;
      assert.equal(failRes.status, 500);

      // Subsequent retry runs without being stuck in-flight
      shouldFail = false;
      const thirdEntered = new Promise<void>((resolve) => {
        enteredFirst = resolve;
      });
      const retryReq = fetch(
        `${baseUrl}/api/notices/${encodeURIComponent(stored.id)}/extract`,
        {method: 'POST'},
      );
      await thirdEntered;
      releaseFirst();
      const retryRes = await retryReq;
      assert.equal(retryRes.status, 200);
      assert.equal(callCount, 3);
    },
    {imageOcrService: stubService},
  );
});

test('POST /api/notices/:documentId/extract rejects concurrent extraction on a different document with 503 busy', async () => {
  const pngBuffer = await renderBlankWhitePng();
  let active = 0;
  let releaseJob!: () => void;
  let enteredJob!: () => void;
  const calledDocIds: string[] = [];

  const busyStubService = {
    isDisposed: () => false,
    getStats: () => ({active, maxConcurrent: 1}),
    dispose: async () => {},
    extractFromTempStore: async (_store: TempDocumentStore, docId: string) => {
      calledDocIds.push(docId);
      active = 1;
      enteredJob?.();
      try {
        return await new Promise<ImageOcrResult>((resolve) => {
          releaseJob = () =>
            resolve({
              status: 'extracted',
              isComplete: true,
              text: `TEXT FOR ${docId}`,
              confidence: 86,
              inkCoverageRatio: 0.95,
              languageMode: 'eng+hin',
              sourceType: 'png',
              width: 400,
              height: 240,
              selectedOrientation: 0,
              orientationFallbackUsed: false,
              candidateAttempts: 1,
              durationMs: 20,
            });
        });
      } finally {
        active = 0;
      }
    },
  } as unknown as ImageOcrService;

  await withRouteServer(
    async ({baseUrl, store}) => {
      const docA = store.save({
        fileType: 'png',
        mimeType: 'image/png',
        buffer: pngBuffer,
      });
      const docB = store.save({
        fileType: 'png',
        mimeType: 'image/png',
        buffer: pngBuffer,
      });

      const firstReady = new Promise<void>((resolve) => {
        enteredJob = resolve;
      });
      const firstReq = fetch(
        `${baseUrl}/api/notices/${encodeURIComponent(docA.id)}/extract`,
        {method: 'POST'},
      );
      await firstReady;

      const secondRes = await fetch(
        `${baseUrl}/api/notices/${encodeURIComponent(docB.id)}/extract`,
        {method: 'POST'},
      );
      assert.equal(secondRes.status, 503);
      assert.equal(secondRes.headers.get('retry-after'), '5');
      const secondJson = (await secondRes.json()) as {code: string};
      assert.equal(secondJson.code, 'SERVICE_UNAVAILABLE');
      assert.deepEqual(calledDocIds, [docA.id]);

      releaseJob();
      const firstRes = await firstReq;
      assert.equal(firstRes.status, 200);

      // Once docA settles, docB extraction succeeds
      const thirdReady = new Promise<void>((resolve) => {
        enteredJob = resolve;
      });
      const thirdReq = fetch(
        `${baseUrl}/api/notices/${encodeURIComponent(docB.id)}/extract`,
        {method: 'POST'},
      );
      await thirdReady;
      releaseJob();
      const thirdRes = await thirdReq;
      assert.equal(thirdRes.status, 200);
      assert.deepEqual(calledDocIds, [docA.id, docB.id]);
    },
    {imageOcrService: busyStubService},
  );
});

test('POST /api/notices/:documentId/extract maps OCR timeout to 413 and cleans temp dirs', async () => {
  const spinWorkerUrl = new URL(
    `data:text/javascript,${encodeURIComponent(
      `import { parentPort } from 'node:worker_threads';
       parentPort.on('message', () => {
         while (true) {}
       });`,
    )}`,
  );
  const pngBuffer = await renderBlankWhitePng();

  await withRouteServer(
    async ({baseUrl, store, imageOcrService}) => {
      const stored = store.save({
        fileType: 'png',
        mimeType: 'image/png',
        buffer: pngBuffer,
      });

      const res = await fetch(
        `${baseUrl}/api/notices/${encodeURIComponent(stored.id)}/extract`,
        {method: 'POST'},
      );
      assert.equal(res.status, 413);
      const body = (await res.json()) as {
        code: string;
        message: string;
        extractionStatus?: string;
      };
      assert.equal(body.code, 'DOCUMENT_PROCESSING_LIMIT_OR_TIMEOUT');
      assert.equal(body.extractionStatus, undefined);
      assert.match(body.message, /time limits/i);
      assert.equal(imageOcrService.getStats().active, 0);
    },
    {
      imageOcr: {
        timeoutMs: 80,
        workerScriptUrl: spinWorkerUrl,
      },
    },
  );

  assert.equal(countOcrTempDirs(), 0);
});

test('POST /api/notices/:documentId/extract maps blank image to 422 EMPTY_OR_UNREADABLE_DOCUMENT via real OCR', async () => {
  const blankPng = await renderBlankWhitePng();

  await withRouteServer(async ({baseUrl}) => {
    const uploadRes = await fetch(`${baseUrl}/api/notices/upload`, {
      method: 'POST',
      body: buildUploadFormData('blank.png', 'image/png', blankPng),
    });
    assert.equal(uploadRes.status, 201);
    const {documentId} = (await uploadRes.json()) as {documentId: string};

    const extractRes = await fetch(
      `${baseUrl}/api/notices/${encodeURIComponent(documentId)}/extract`,
      {method: 'POST'},
    );
    assert.equal(extractRes.status, 422);
    const body = (await extractRes.json()) as {
      code: string;
      documentId?: string;
      message: string;
    };
    assert.equal(body.code, 'EMPTY_OR_UNREADABLE_DOCUMENT');
    assert.equal(body.documentId, documentId);
  });

  assert.equal(countOcrTempDirs(), 0);
});

test('POST /api/notices/:documentId/extract preserves partial and low_confidence states without upgrading to complete', async () => {
  const pngBuffer = await renderBlankWhitePng();
  let nextResult!: ImageOcrResult;

  const stubService = {
    isDisposed: () => false,
    getStats: () => ({active: 0, maxConcurrent: 1}),
    dispose: async () => {},
    extractFromTempStore: async () => nextResult,
  } as unknown as ImageOcrService;

  await withRouteServer(
    async ({baseUrl, store}) => {
      const stored = store.save({
        fileType: 'png',
        mimeType: 'image/png',
        buffer: pngBuffer,
      });

      nextResult = {
        status: 'partial',
        isComplete: false,
        text: 'LAB NOTICE\nRoom 204',
        confidence: 81,
        inkCoverageRatio: 0.62,
        completenessWarning: 'Bottom section could not be read reliably.',
        languageMode: 'eng+hin',
        sourceType: 'png',
        width: 400,
        height: 240,
        selectedOrientation: 0,
        orientationFallbackUsed: false,
        candidateAttempts: 1,
        durationMs: 35,
      };

      const partialRes = await fetch(
        `${baseUrl}/api/notices/${encodeURIComponent(stored.id)}/extract`,
        {method: 'POST'},
      );
      assert.equal(partialRes.status, 200);
      const partialJson = (await partialRes.json()) as {
        extractionStatus: string;
        isComplete: boolean;
        warning?: string;
        confidence: {score: number; band: string};
      };
      assert.equal(partialJson.extractionStatus, 'partial');
      assert.equal(partialJson.isComplete, false);
      assert.equal(partialJson.confidence.band, 'high');
      assert.match(partialJson.warning ?? '', /could not be read reliably/i);

      nextResult = {
        status: 'extracted',
        isComplete: true,
        text: 'Faint blurry notice line',
        confidence: 47,
        inkCoverageRatio: 0.9,
        languageMode: 'eng+hin',
        sourceType: 'png',
        width: 400,
        height: 240,
        selectedOrientation: 90,
        orientationFallbackUsed: true,
        candidateAttempts: 2,
        durationMs: 42,
      };

      const lowRes = await fetch(
        `${baseUrl}/api/notices/${encodeURIComponent(stored.id)}/extract`,
        {method: 'POST'},
      );
      assert.equal(lowRes.status, 200);
      const lowJson = (await lowRes.json()) as {
        extractionStatus: string;
        isComplete: boolean;
        warning?: string;
        confidence: {score: number; band: string};
        sourceMetadata: {
          selectedOrientation: number;
          orientationCorrected: boolean;
        };
      };
      assert.equal(lowJson.extractionStatus, 'low_confidence');
      assert.equal(lowJson.isComplete, false);
      assert.equal(lowJson.confidence.band, 'low');
      assert.match(lowJson.warning ?? '', /low|confidence/i);
      assert.equal(lowJson.sourceMetadata.selectedOrientation, 90);
      assert.equal(lowJson.sourceMetadata.orientationCorrected, true);
    },
    {imageOcrService: stubService},
  );
});

test('POST /api/notices/:documentId/extract sanitizes worker crashes into 500 INTERNAL_PROCESSING_ERROR without internal leakage', async () => {
  const crashWorkerUrl = new URL(
    `data:text/javascript,${encodeURIComponent(
      `import { parentPort } from 'node:worker_threads';
       parentPort.on('message', (req) => {
         parentPort.postMessage({
           id: req.id,
           ok: false,
           error: {
             code: 'INTERNAL_OCR_ERROR',
             message: 'Tesseract worker_threads crash at /tmp/noticelens-ocr-lang-secret/eng.traineddata stack: Object.run (/app/server.ts:1:1)',
             statusCode: 500,
           },
         });
       });`,
    )}`,
  );
  const pngBuffer = await renderBlankWhitePng();

  await withRouteServer(
    async ({baseUrl, store}) => {
      const stored = store.save({
        fileType: 'png',
        mimeType: 'image/png',
        buffer: pngBuffer,
      });

      const res = await fetch(
        `${baseUrl}/api/notices/${encodeURIComponent(stored.id)}/extract`,
        {method: 'POST'},
      );
      assert.equal(res.status, 500);
      const body = (await res.json()) as {
        error: string;
        code: string;
        message: string;
      };
      assert.equal(body.code, 'INTERNAL_PROCESSING_ERROR');
      assert.doesNotMatch(
        JSON.stringify(body),
        /tesseract|worker_threads|traineddata|noticelens-ocr-lang-|stack|server\.ts/i,
      );
    },
    {
      imageOcr: {
        timeoutMs: 2_000,
        workerScriptUrl: crashWorkerUrl,
      },
    },
  );

  assert.equal(countOcrTempDirs(), 0);
});

test('POST /api/notices/:documentId/extract enforces extraction rate limiting with 429 + Retry-After', async () => {
  const pngBuffer = await renderBlankWhitePng();
  const stubService = {
    isDisposed: () => false,
    getStats: () => ({active: 0, maxConcurrent: 1}),
    dispose: async () => {},
    extractFromTempStore: async () => {
      throw new ImageOcrError('EMPTY_OCR_OUTPUT', 'No text', 422);
    },
  } as unknown as ImageOcrService;

  await withRouteServer(
    async ({baseUrl, store}) => {
      const stored = store.save({
        fileType: 'png',
        mimeType: 'image/png',
        buffer: pngBuffer,
      });

      for (let i = 0; i < 2; i += 1) {
        const okRes = await fetch(
          `${baseUrl}/api/notices/${encodeURIComponent(stored.id)}/extract`,
          {method: 'POST'},
        );
        assert.equal(okRes.status, 422);
      }

      const limitedRes = await fetch(
        `${baseUrl}/api/notices/${encodeURIComponent(stored.id)}/extract`,
        {method: 'POST'},
      );
      assert.equal(limitedRes.status, 429);
      const retryAfter = Number(limitedRes.headers.get('retry-after'));
      assert.ok(Number.isFinite(retryAfter) && retryAfter >= 1);
      const body = (await limitedRes.json()) as {error: string};
      assert.equal(body.error, 'Too Many Requests');
    },
    {
      imageOcrService: stubService,
      extractionRateLimit: {windowMs: 60_000, maxRequests: 2},
    },
  );
});

test('POST /api/notices/:documentId/extract aborts OCR on client disconnect and keeps per-doc lock until cleanup completes', async () => {
  const pngBuffer = await renderBlankWhitePng();
  let invocation = 0;
  let observedSignalAborted = false;
  let cleanupStarted = false;
  let cleanupFinished = false;
  let enteredSlowJob!: () => void;

  const abortAwareService = {
    isDisposed: () => false,
    getStats: () => ({active: 0, maxConcurrent: 1}),
    dispose: async () => {},
    extractFromTempStore: async (
      _store: TempDocumentStore,
      _docId: string,
      opts?: {signal?: AbortSignal},
    ): Promise<ImageOcrResult> => {
      invocation += 1;
      if (invocation === 1) {
        return new Promise<ImageOcrResult>((_resolve, reject) => {
          enteredSlowJob();
          const onAbort = () => {
            observedSignalAborted = true;
            cleanupStarted = true;
            setTimeout(() => {
              cleanupFinished = true;
              reject(new ImageOcrError('OCR_ABORTED', 'Aborted', 400));
            }, 90);
          };
          opts?.signal?.addEventListener('abort', onAbort, {once: true});
        });
      }
      return {
        status: 'extracted',
        isComplete: true,
        text: 'RETRY OK',
        confidence: 90,
        inkCoverageRatio: 0.96,
        languageMode: 'eng+hin',
        sourceType: 'png',
        width: 400,
        height: 240,
        selectedOrientation: 0,
        orientationFallbackUsed: false,
        candidateAttempts: 1,
        durationMs: 12,
      };
    },
  } as unknown as ImageOcrService;

  await withRouteServer(
    async ({baseUrl, store}) => {
      const stored = store.save({
        fileType: 'png',
        mimeType: 'image/png',
        buffer: pngBuffer,
      });

      const url = new URL(
        `${baseUrl}/api/notices/${encodeURIComponent(stored.id)}/extract`,
      );
      const jobStarted = new Promise<void>((resolve) => {
        enteredSlowJob = resolve;
      });

      const req = http.request({
        hostname: url.hostname,
        port: url.port,
        path: url.pathname,
        method: 'POST',
      });
      req.on('error', () => {
        // Expected after destroying client socket
      });
      req.end();

      await jobStarted;
      req.destroy(new Error('Client disconnected'));

      // Shortly after disconnect (while 90ms cleanup is still running),
      // duplicate request for same documentId must receive 503 rather than racing cleanup.
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(observedSignalAborted, true);
      assert.equal(cleanupStarted, true);
      assert.equal(cleanupFinished, false);

      const duringCleanupRes = await fetch(url, {method: 'POST'});
      assert.equal(duringCleanupRes.status, 503);
      assert.equal(duringCleanupRes.headers.get('retry-after'), '5');

      // Wait until cleanup settles, then retry must succeed
      await new Promise((r) => setTimeout(r, 100));
      assert.equal(cleanupFinished, true);

      const retryRes = await fetch(url, {method: 'POST'});
      assert.equal(retryRes.status, 200);
      const retryBody = (await retryRes.json()) as {text: string};
      assert.equal(retryBody.text, 'RETRY OK');
      assert.equal(invocation, 2);
    },
    {imageOcrService: abortAwareService},
  );
});

test('Graceful shutdown rejects new extract requests immediately and awaits imageOcrService.dispose() before TempDocumentStore.dispose()', async () => {
  const pngBuffer = await renderBlankWhitePng();
  const store = new TempDocumentStore({cleanupIntervalMs: 60_000});
  const stored = store.save({
    fileType: 'png',
    mimeType: 'image/png',
    buffer: pngBuffer,
  });

  const events: string[] = [];
  const slowDisposeWorkerUrl = new URL(
    `data:text/javascript,${encodeURIComponent(
      `import { parentPort } from 'node:worker_threads';
       parentPort.on('message', () => {
         // Wait until parent terminates worker during shutdown
       });`,
    )}`,
  );
  const imageOcrService = new ImageOcrService({
    timeoutMs: 5_000,
    workerScriptUrl: slowDisposeWorkerUrl,
  });

  const originalOcrDispose = imageOcrService.dispose.bind(imageOcrService);
  imageOcrService.dispose = async () => {
    events.push('ocr_dispose_start');
    await originalOcrDispose();
    await new Promise((r) => setTimeout(r, 50));
    events.push('ocr_dispose_end');
  };

  const originalStoreDispose = store.dispose.bind(store);
  store.dispose = () => {
    events.push('store_dispose');
    originalStoreDispose();
  };

  const validationService = new StructuralValidationService();
  const app = await createApp({
    isProduction: true,
    tempStore: store,
    validationService,
    imageOcrService,
  });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${address.port}`;

  // Kick off an active OCR worker job before shutdown
  const inFlightExtractPromise = fetch(
    `${baseUrl}/api/notices/${encodeURIComponent(stored.id)}/extract`,
    {method: 'POST'},
  );
  await new Promise((r) => setTimeout(r, 60));

  const exitCodes: number[] = [];
  let shutdownResolve!: () => void;
  const shutdownDone = new Promise<void>((resolve) => {
    shutdownResolve = resolve;
  });

  const handleShutdown = createGracefulShutdownHandler({
    server,
    tempStore: store,
    validationService,
    imageOcrService,
    timeoutMs: 3_000,
    onExit: (code) => {
      events.push(`exit_${code}`);
      exitCodes.push(code);
      shutdownResolve();
    },
  });

  handleShutdown();

  // New extract requests arriving once shutdown starts must fail immediately with 503
  const rejectedRes = await fetch(
    `${baseUrl}/api/notices/${encodeURIComponent(stored.id)}/extract`,
    {method: 'POST'},
  ).catch(() => null);
  if (rejectedRes) {
    assert.equal(rejectedRes.status, 503);
    assert.equal(rejectedRes.headers.get('retry-after'), '5');
  }

  const inFlightRes = await inFlightExtractPromise;
  assert.equal(inFlightRes.status, 503);

  await shutdownDone;
  assert.deepEqual(exitCodes, [0]);
  assert.deepEqual(events, [
    'ocr_dispose_start',
    'ocr_dispose_end',
    'store_dispose',
    'exit_0',
  ]);
  assert.equal(countOcrTempDirs(), 0);
});

async function runTsxChildSnippet(
  code: string,
): Promise<{exitCode: number | null; stdout: string; stderr: string; elapsedMs: number}> {
  const tsxCli = path.resolve(process.cwd(), 'node_modules/tsx/dist/cli.mjs');
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [tsxCli, '-e', code], {
      cwd: process.cwd(),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk);
    });
    child.on('error', reject);
    child.on('close', (exitCode) => {
      resolve({
        exitCode,
        stdout,
        stderr,
        elapsedMs: Date.now() - start,
      });
    });
  });
}

test('Graceful shutdown keeps forceTimer referenced in a real Node event loop when OCR disposal never resolves', async () => {
  // Runs in an isolated child process with a no-op onExit (does NOT call process.exit)
  // so Node exits ONLY if no referenced event-loop handles remain.
  const childScript = `
    import http from 'node:http';
    import { createGracefulShutdownHandler } from './server.ts';
    import { TempDocumentStore } from './server/tempDocumentStore.ts';

    (async () => {
      const tempStore = new TempDocumentStore({ cleanupIntervalMs: 60_000 });
      tempStore.save({
        fileType: 'png',
        mimeType: 'image/png',
        buffer: Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
      });
      const events = [];
      const originalDispose = tempStore.dispose.bind(tempStore);
      tempStore.dispose = () => {
        events.push('store_disposed:' + tempStore.isDisposed());
        originalDispose();
        events.push('store_after:' + tempStore.isDisposed() + ':' + tempStore.getStats().count);
      };

      const server = http.createServer((_req, res) => res.end('ok'));
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

      const hangingOcrService = {
        dispose: () => new Promise(() => {}),
      };

      const startedAt = Date.now();
      const handleShutdown = createGracefulShutdownHandler({
        server,
        tempStore,
        imageOcrService: hangingOcrService,
        timeoutMs: 120,
        onExit: (code) => {
          events.push('onExit:' + code + ':elapsed=' + (Date.now() - startedAt));
        },
      });

      // Trigger repeatedly; must neither create duplicate timers nor duplicate onExit calls
      handleShutdown();
      handleShutdown();
      handleShutdown();

      process.on('beforeExit', () => {
        console.log('EVENTS_JSON:' + JSON.stringify(events));
      });
    })();
  `;

  const result = await runTsxChildSnippet(childScript);
  assert.equal(result.exitCode, 0, `stderr: ${result.stderr}`);
  const line = result.stdout
    .split('\n')
    .find((entry) => entry.startsWith('EVENTS_JSON:'));
  assert.ok(line, `Expected EVENTS_JSON line in stdout: ${result.stdout}`);
  const events = JSON.parse(line.slice('EVENTS_JSON:'.length)) as string[];

  assert.equal(events.length, 3);
  assert.equal(events[0], 'store_disposed:false');
  assert.equal(events[1], 'store_after:true:0');
  assert.match(events[2], /^onExit:1:elapsed=\d+$/);
  const reportedElapsed = Number(events[2].split('elapsed=')[1]);
  assert.ok(
    reportedElapsed >= 90,
    `Expected timeout ~120ms to elapse before onExit(1), got ${reportedElapsed}ms`,
  );
});

test('Normal graceful shutdown clears the referenced forceTimer so Node exits promptly without waiting for timeoutMs', async () => {
  // Uses a 30s shutdown timeout and a no-op onExit; if forceTimer were not cleared
  // on normal completion, the referenced timer would keep the child alive for 30s.
  const childScript = `
    import http from 'node:http';
    import { createGracefulShutdownHandler } from './server.ts';
    import { TempDocumentStore } from './server/tempDocumentStore.ts';

    (async () => {
      const tempStore = new TempDocumentStore({ cleanupIntervalMs: 60_000 });
      const events = [];
      let ocrDisposeCalls = 0;
      const ocrService = {
        dispose: async () => {
          ocrDisposeCalls += 1;
          await new Promise((r) => setTimeout(r, 20));
          events.push('ocr_disposed');
        },
      };

      const server = http.createServer((_req, res) => res.end('ok'));
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

      const handleShutdown = createGracefulShutdownHandler({
        server,
        tempStore,
        imageOcrService: ocrService,
        timeoutMs: 30_000,
        onExit: (code) => {
          events.push('onExit:' + code + ':ocrCalls=' + ocrDisposeCalls + ':storeDisposed=' + tempStore.isDisposed());
        },
      });

      handleShutdown();
      handleShutdown();

      process.on('beforeExit', () => {
        console.log('NORMAL_EVENTS_JSON:' + JSON.stringify(events));
      });
    })();
  `;

  const result = await runTsxChildSnippet(childScript);
  assert.equal(result.exitCode, 0, `stderr: ${result.stderr}`);
  assert.ok(
    result.elapsedMs < 10_000,
    `Expected prompt exit after clearing 30s forceTimer, took ${result.elapsedMs}ms`,
  );
  const line = result.stdout
    .split('\n')
    .find((entry) => entry.startsWith('NORMAL_EVENTS_JSON:'));
  assert.ok(line, `Expected NORMAL_EVENTS_JSON line in stdout: ${result.stdout}`);
  const events = JSON.parse(
    line.slice('NORMAL_EVENTS_JSON:'.length),
  ) as string[];
  assert.deepEqual(events, [
    'ocr_disposed',
    'onExit:0:ocrCalls=1:storeDisposed=true',
  ]);
});

test('Graceful shutdown handles rejecting OCR disposal and repeated calls without duplicate exits or unhandled rejections', async () => {
  const pngBuffer = await renderBlankWhitePng();
  const store = new TempDocumentStore({cleanupIntervalMs: 60_000});
  store.save({
    fileType: 'png',
    mimeType: 'image/png',
    buffer: pngBuffer,
  });

  const server = http.createServer((_req, res) => res.end('ok'));
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });

  let disposeCalls = 0;
  const failingOcrService = {
    dispose: async () => {
      disposeCalls += 1;
      throw new Error('Simulated dispose failure');
    },
  } as unknown as ImageOcrService;

  const exitCodes: number[] = [];
  let shutdownResolve!: () => void;
  const shutdownDone = new Promise<void>((resolve) => {
    shutdownResolve = resolve;
  });

  const handleShutdown = createGracefulShutdownHandler({
    server,
    tempStore: store,
    imageOcrService: failingOcrService,
    timeoutMs: 1_000,
    onExit: (code) => {
      exitCodes.push(code);
      shutdownResolve();
    },
  });

  handleShutdown();
  handleShutdown();
  await shutdownDone;

  assert.equal(disposeCalls, 1);
  assert.deepEqual(exitCodes, [0]);
  assert.equal(store.isDisposed(), true);
  assert.deepEqual(store.getStats(), {count: 0, totalBytes: 0});
});

test('POST /api/notices/:documentId/extract resolves missing/expired documents (404) before checking service capacity', async () => {
  const busyImageService = {
    isDisposed: () => false,
    getStats: () => ({active: 1, maxConcurrent: 1}),
    dispose: async () => {},
    extractFromTempStore: async () => {
      throw new Error('Should not invoke busy image OCR');
    },
  } as unknown as ImageOcrService;
  const busyPdfService = {
    isDisposed: () => false,
    getStats: () => ({active: 1, idle: 0, maxConcurrent: 1}),
    dispose: async () => {},
    extractFromTempStore: async () => {
      throw new Error('Should not invoke busy PDF extraction');
    },
  } as unknown as PdfExtractionService;

  const pdfBuffer = await makePdfBuffer();

  await withRouteServer(
    async ({baseUrl, store}) => {
      const missingRes = await fetch(
        `${baseUrl}/api/notices/doc_missing_before_capacity/extract`,
        {method: 'POST'},
      );
      assert.equal(missingRes.status, 404);
      assert.equal(
        ((await missingRes.json()) as {code: string}).code,
        'DOCUMENT_NOT_FOUND',
      );

      const expiringPdf = store.save({
        fileType: 'pdf',
        mimeType: 'application/pdf',
        buffer: pdfBuffer,
      });
      await new Promise((r) => setTimeout(r, 40));

      const expiredRes = await fetch(
        `${baseUrl}/api/notices/${encodeURIComponent(expiringPdf.id)}/extract`,
        {method: 'POST'},
      );
      assert.equal(expiredRes.status, 404);
      assert.equal(
        ((await expiredRes.json()) as {code: string}).code,
        'DOCUMENT_NOT_FOUND',
      );
    },
    {
      imageOcrService: busyImageService,
      pdfExtractionService: busyPdfService,
    },
    {ttlMs: 15},
  );
});

test('POST /api/notices/:documentId/extract rejects unsupported stored fileType safely without invoking either service', async () => {
  let ocrCalled = 0;
  let pdfCalled = 0;
  const spyOcr = {
    isDisposed: () => false,
    getStats: () => ({active: 0, maxConcurrent: 1}),
    dispose: async () => {},
    extractFromTempStore: async () => {
      ocrCalled += 1;
      throw new Error('Should not run');
    },
  } as unknown as ImageOcrService;
  const spyPdf = {
    isDisposed: () => false,
    getStats: () => ({active: 0, idle: 0, maxConcurrent: 1}),
    dispose: async () => {},
    extractFromTempStore: async () => {
      pdfCalled += 1;
      throw new Error('Should not run');
    },
  } as unknown as PdfExtractionService;

  await withRouteServer(
    async ({baseUrl, store}) => {
      const oddDoc = store.save({
        fileType: 'svg' as unknown as 'png',
        mimeType: 'image/svg+xml',
        buffer: Buffer.from('<svg></svg>'),
      });

      const res = await fetch(
        `${baseUrl}/api/notices/${encodeURIComponent(oddDoc.id)}/extract`,
        {method: 'POST'},
      );
      assert.equal(res.status, 400);
      const body = (await res.json()) as {code: string; documentId: string};
      assert.equal(body.code, 'UNSUPPORTED_DOCUMENT');
      assert.equal(body.documentId, oddDoc.id);
      assert.equal(ocrCalled, 0);
      assert.equal(pdfCalled, 0);
    },
    {imageOcrService: spyOcr, pdfExtractionService: spyPdf},
  );
});

test('POST /api/notices/:documentId/extract enforces per-document guard for PDFs and isolates image vs PDF capacity pools', async () => {
  const pngBuffer = await renderBlankWhitePng();
  const pdfBuffer = await makePdfBuffer();

  let imageActive = 0;
  let pdfActive = 0;
  let enteredImage!: () => void;
  let releaseImage!: () => void;
  let enteredPdf!: () => void;
  let releasePdf!: () => void;
  const imageCalls: string[] = [];
  const pdfCalls: string[] = [];

  const stubImageService = {
    isDisposed: () => false,
    getStats: () => ({active: imageActive, maxConcurrent: 1}),
    dispose: async () => {},
    extractFromTempStore: async (_store: TempDocumentStore, docId: string) => {
      imageCalls.push(docId);
      imageActive = 1;
      enteredImage?.();
      try {
        return await new Promise<ImageOcrResult>((resolve) => {
          releaseImage = () =>
            resolve({
              status: 'extracted',
              isComplete: true,
              text: `IMG ${docId}`,
              confidence: 91,
              inkCoverageRatio: 0.95,
              languageMode: 'eng+hin',
              sourceType: 'png',
              width: 400,
              height: 240,
              selectedOrientation: 0,
              orientationFallbackUsed: false,
              candidateAttempts: 1,
              durationMs: 10,
            });
        });
      } finally {
        imageActive = 0;
      }
    },
  } as unknown as ImageOcrService;

  const stubPdfService = {
    isDisposed: () => false,
    getStats: () => ({active: pdfActive, idle: 0, maxConcurrent: 1}),
    dispose: async () => {},
    extractFromTempStore: async (_store: TempDocumentStore, docId: string) => {
      pdfCalls.push(docId);
      pdfActive = 1;
      enteredPdf?.();
      try {
        return await new Promise<PdfExtractionResult>((resolve) => {
          releasePdf = () =>
            resolve({
              pageCount: 1,
              status: 'extracted',
              fullText: `PDF ${docId}`,
              pages: [
                {
                  pageNumber: 1,
                  text: `PDF ${docId}`,
                  characterCount: 10,
                  meaningfulCharacterCount: 9,
                  classification: 'native_text',
                  requiresOcr: false,
                  hasImages: false,
                },
              ],
              nativeTextPages: [1],
              ocrRequiredPages: [],
              blankPages: [],
              durationMs: 10,
            });
        });
      } finally {
        pdfActive = 0;
      }
    },
  } as unknown as PdfExtractionService;

  await withRouteServer(
    async ({baseUrl, store}) => {
      const imgDoc = store.save({
        fileType: 'png',
        mimeType: 'image/png',
        buffer: pngBuffer,
      });
      const pdfDocA = store.save({
        fileType: 'pdf',
        mimeType: 'application/pdf',
        buffer: pdfBuffer,
      });
      const pdfDocB = store.save({
        fileType: 'pdf',
        mimeType: 'application/pdf',
        buffer: pdfBuffer,
      });

      // 1. Busy image OCR blocks neither pdfDocA, while busy PDF still rejects second PDF doc
      const imgReady = new Promise<void>((resolve) => {
        enteredImage = resolve;
      });
      const imgReq = fetch(
        `${baseUrl}/api/notices/${encodeURIComponent(imgDoc.id)}/extract`,
        {method: 'POST'},
      );
      await imgReady;

      const pdfReady = new Promise<void>((resolve) => {
        enteredPdf = resolve;
      });
      const pdfReqA = fetch(
        `${baseUrl}/api/notices/${encodeURIComponent(pdfDocA.id)}/extract`,
        {method: 'POST'},
      );
      await pdfReady;

      // Same-doc PDF duplicate rejected by shared in-flight guard
      const dupPdfRes = await fetch(
        `${baseUrl}/api/notices/${encodeURIComponent(pdfDocA.id)}/extract`,
        {method: 'POST'},
      );
      assert.equal(dupPdfRes.status, 503);
      assert.equal(dupPdfRes.headers.get('retry-after'), '5');

      // Different PDF docB rejected by PDF capacity (active=1, maxConcurrent=1)
      const busyPdfBRes = await fetch(
        `${baseUrl}/api/notices/${encodeURIComponent(pdfDocB.id)}/extract`,
        {method: 'POST'},
      );
      assert.equal(busyPdfBRes.status, 503);
      assert.equal(busyPdfBRes.headers.get('retry-after'), '5');
      assert.deepEqual(pdfCalls, [pdfDocA.id]);
      assert.deepEqual(imageCalls, [imgDoc.id]);

      releaseImage();
      releasePdf();
      assert.equal((await imgReq).status, 200);
      assert.equal((await pdfReqA).status, 200);

      // Once pdfDocA completes, pdfDocB succeeds
      const pdfBReady = new Promise<void>((resolve) => {
        enteredPdf = resolve;
      });
      const pdfReqB = fetch(
        `${baseUrl}/api/notices/${encodeURIComponent(pdfDocB.id)}/extract`,
        {method: 'POST'},
      );
      await pdfBReady;
      releasePdf();
      assert.equal((await pdfReqB).status, 200);
    },
    {imageOcrService: stubImageService, pdfExtractionService: stubPdfService},
  );
});

test('POST /api/notices/:documentId/extract maps PDF partial (200) and scanned/blank PDFs (422 EMPTY_OR_UNREADABLE_DOCUMENT) without confidence fields', async () => {
  const partialPdf = await makeMixedPartialPdfBuffer();
  const scannedPdf = await makeScannedPdfBuffer();
  const blankPdf = await makeBlankPdfBuffer();

  await withRouteServer(async ({baseUrl}) => {
    // 1. Mixed native + scanned PDF -> 200 partial
    const upPartial = await fetch(`${baseUrl}/api/notices/upload`, {
      method: 'POST',
      body: buildUploadFormData('partial.pdf', 'application/pdf', partialPdf),
    });
    assert.equal(upPartial.status, 201);
    const {documentId: partialId} = (await upPartial.json()) as {
      documentId: string;
    };

    const resPartial = await fetch(
      `${baseUrl}/api/notices/${encodeURIComponent(partialId)}/extract`,
      {method: 'POST'},
    );
    assert.equal(resPartial.status, 200);
    const partialBody = (await resPartial.json()) as Record<string, unknown>;
    assert.equal(partialBody.pipeline, 'pdf_native');
    assert.equal(partialBody.extractionStatus, 'partial');
    assert.equal(partialBody.isComplete, false);
    assert.equal(partialBody.confidence, undefined);
    assert.match(String(partialBody.text), /Page 1 Native Notice/i);
    assert.match(String(partialBody.warning), /1 of 2 pages/i);
    assert.deepEqual(
      (partialBody.completeness as {unextractedPages: number[]}).unextractedPages,
      [2],
    );

    // 2. Image-only scanned PDF -> 422 EMPTY_OR_UNREADABLE_DOCUMENT
    const upScanned = await fetch(`${baseUrl}/api/notices/upload`, {
      method: 'POST',
      body: buildUploadFormData('scanned.pdf', 'application/pdf', scannedPdf),
    });
    assert.equal(upScanned.status, 201);
    const {documentId: scannedId} = (await upScanned.json()) as {
      documentId: string;
    };

    const resScanned = await fetch(
      `${baseUrl}/api/notices/${encodeURIComponent(scannedId)}/extract`,
      {method: 'POST'},
    );
    assert.equal(resScanned.status, 422);
    const scannedBody = (await resScanned.json()) as {
      code: string;
      documentId?: string;
      message: string;
    };
    assert.equal(scannedBody.code, 'EMPTY_OR_UNREADABLE_DOCUMENT');
    assert.equal(scannedBody.documentId, scannedId);
    assert.match(scannedBody.message, /image-based|native text/i);

    // 3. Blank PDF -> 422 EMPTY_OR_UNREADABLE_DOCUMENT
    const upBlank = await fetch(`${baseUrl}/api/notices/upload`, {
      method: 'POST',
      body: buildUploadFormData('blank.pdf', 'application/pdf', blankPdf),
    });
    assert.equal(upBlank.status, 201);
    const {documentId: blankId} = (await upBlank.json()) as {
      documentId: string;
    };

    const resBlank = await fetch(
      `${baseUrl}/api/notices/${encodeURIComponent(blankId)}/extract`,
      {method: 'POST'},
    );
    assert.equal(resBlank.status, 422);
    const blankBody = (await resBlank.json()) as {
      code: string;
      documentId?: string;
    };
    assert.equal(blankBody.code, 'EMPTY_OR_UNREADABLE_DOCUMENT');
    assert.equal(blankBody.documentId, blankId);
  });
});

test('POST /api/notices/:documentId/extract aborts PDF extraction on client disconnect, avoids writing to closed response, and holds lock until worker cleanup finishes', async () => {
  const pdfBuffer = await makePdfBuffer();
  let invocation = 0;
  let observedAbort = false;
  let cleanupFinished = false;
  let enteredPdfJob!: () => void;

  const abortAwarePdfService = {
    isDisposed: () => false,
    getStats: () => ({active: 0, idle: 0, maxConcurrent: 1}),
    dispose: async () => {},
    extractFromTempStore: async (
      _store: TempDocumentStore,
      _docId: string,
      opts?: {signal?: AbortSignal},
    ): Promise<PdfExtractionResult> => {
      invocation += 1;
      if (invocation === 1) {
        return new Promise<PdfExtractionResult>((_resolve, reject) => {
          enteredPdfJob();
          const onAbort = () => {
            observedAbort = true;
            setTimeout(() => {
              cleanupFinished = true;
              reject(new PdfExtractionError('EXTRACTION_ABORTED', 'Aborted', 400));
            }, 90);
          };
          opts?.signal?.addEventListener('abort', onAbort, {once: true});
        });
      }
      return {
        pageCount: 1,
        status: 'extracted',
        fullText: 'PDF RETRY OK',
        pages: [
          {
            pageNumber: 1,
            text: 'PDF RETRY OK',
            characterCount: 12,
            meaningfulCharacterCount: 10,
            classification: 'native_text',
            requiresOcr: false,
            hasImages: false,
          },
        ],
        nativeTextPages: [1],
        ocrRequiredPages: [],
        blankPages: [],
        durationMs: 12,
      };
    },
  } as unknown as PdfExtractionService;

  let writesAfterClose = 0;
  const store = new TempDocumentStore({cleanupIntervalMs: 0});
  const validationService = new StructuralValidationService();
  const imageOcrService = new ImageOcrService();
  const app = await createApp({
    isProduction: true,
    tempStore: store,
    validationService,
    imageOcrService,
    pdfExtractionService: abortAwarePdfService,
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

  try {
    const {port} = server.address() as AddressInfo;
    const stored = store.save({
      fileType: 'pdf',
      mimeType: 'application/pdf',
      buffer: pdfBuffer,
    });
    const url = new URL(
      `http://127.0.0.1:${port}/api/notices/${encodeURIComponent(stored.id)}/extract`,
    );
    const jobStarted = new Promise<void>((resolve) => {
      enteredPdfJob = resolve;
    });

    const req = http.request({
      hostname: url.hostname,
      port: url.port,
      path: url.pathname,
      method: 'POST',
    });
    req.on('error', () => {});
    req.end();

    await jobStarted;
    req.destroy(new Error('Client disconnected'));

    await new Promise((r) => setTimeout(r, 25));
    assert.equal(observedAbort, true);
    assert.equal(cleanupFinished, false);

    // Per-document guard still holds while cleanup runs
    const duringCleanup = await fetch(url, {method: 'POST'});
    assert.equal(duringCleanup.status, 503);
    assert.equal(duringCleanup.headers.get('retry-after'), '5');

    await new Promise((r) => setTimeout(r, 100));
    assert.equal(cleanupFinished, true);
    assert.equal(writesAfterClose, 0);

    const retryRes = await fetch(url, {method: 'POST'});
    assert.equal(retryRes.status, 200);
    const retryBody = (await retryRes.json()) as {text: string; pipeline: string};
    assert.equal(retryBody.pipeline, 'pdf_native');
    assert.equal(retryBody.text, 'PDF RETRY OK');
    assert.equal(invocation, 2);
  } finally {
    await imageOcrService.dispose().catch(() => {});
    await validationService.dispose().catch(() => {});
    store.dispose();
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  }
});

test('Graceful shutdown disposes imageOcrService, pdfExtractionService, and validationService before TempDocumentStore.dispose() and rejects new PDF requests immediately', async () => {
  const pdfBuffer = await makePdfBuffer();
  const store = new TempDocumentStore({cleanupIntervalMs: 60_000});
  const stored = store.save({
    fileType: 'pdf',
    mimeType: 'application/pdf',
    buffer: pdfBuffer,
  });

  const events: string[] = [];
  const slowWorkerUrl = new URL(
    `data:text/javascript,${encodeURIComponent(
      `import { parentPort } from 'node:worker_threads';
       parentPort.on('message', () => {});`,
    )}`,
  );

  const imageOcrService = new ImageOcrService();
  const origOcrDispose = imageOcrService.dispose.bind(imageOcrService);
  imageOcrService.dispose = async () => {
    events.push('ocr_dispose');
    await origOcrDispose();
  };

  const pdfExtractionService = new PdfExtractionService({
    maxConcurrentExtractions: 1,
    timeoutMs: 5_000,
    workerScriptUrl: slowWorkerUrl,
  });
  const origPdfDispose = pdfExtractionService.dispose.bind(pdfExtractionService);
  pdfExtractionService.dispose = async () => {
    events.push('pdf_dispose_start');
    await origPdfDispose();
    await new Promise((r) => setTimeout(r, 50));
    events.push('pdf_dispose_end');
  };

  const validationService = new StructuralValidationService();
  const origValDispose = validationService.dispose.bind(validationService);
  validationService.dispose = async () => {
    events.push('validation_dispose');
    await origValDispose();
  };

  const origStoreDispose = store.dispose.bind(store);
  store.dispose = () => {
    events.push('store_dispose');
    origStoreDispose();
  };

  const app = await createApp({
    isProduction: true,
    tempStore: store,
    validationService,
    imageOcrService,
    pdfExtractionService,
  });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const {port} = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;

  const inFlightPdfPromise = fetch(
    `${baseUrl}/api/notices/${encodeURIComponent(stored.id)}/extract`,
    {method: 'POST'},
  );
  await new Promise((r) => setTimeout(r, 60));

  const exitCodes: number[] = [];
  let shutdownResolve!: () => void;
  const shutdownDone = new Promise<void>((resolve) => {
    shutdownResolve = resolve;
  });

  const handleShutdown = createGracefulShutdownHandler({
    server,
    tempStore: store,
    validationService,
    imageOcrService,
    pdfExtractionService,
    timeoutMs: 3_000,
    onExit: (code) => {
      events.push(`exit_${code}`);
      exitCodes.push(code);
      shutdownResolve();
    },
  });

  handleShutdown();
  handleShutdown();

  const rejectedNewPdf = await fetch(
    `${baseUrl}/api/notices/${encodeURIComponent(stored.id)}/extract`,
    {method: 'POST'},
  ).catch(() => null);
  if (rejectedNewPdf) {
    assert.equal(rejectedNewPdf.status, 503);
    assert.equal(rejectedNewPdf.headers.get('retry-after'), '5');
  }

  const inFlightRes = await inFlightPdfPromise;
  assert.equal(inFlightRes.status, 503);

  await shutdownDone;
  assert.deepEqual(exitCodes, [0]);
  assert.ok(events.indexOf('ocr_dispose') < events.indexOf('store_dispose'));
  assert.ok(events.indexOf('pdf_dispose_end') < events.indexOf('store_dispose'));
  assert.ok(events.indexOf('validation_dispose') < events.indexOf('store_dispose'));
  assert.equal(events.at(-1), 'exit_0');
});

test('Graceful shutdown handles rejecting pdfExtractionService disposal and repeated calls safely', async () => {
  const store = new TempDocumentStore({cleanupIntervalMs: 60_000});
  const server = http.createServer((_req, res) => res.end('ok'));
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });

  let pdfDisposeCalls = 0;
  const failingPdfService = {
    dispose: async () => {
      pdfDisposeCalls += 1;
      throw new Error('Simulated PDF dispose failure');
    },
  } as unknown as PdfExtractionService;

  const exitCodes: number[] = [];
  let shutdownResolve!: () => void;
  const shutdownDone = new Promise<void>((resolve) => {
    shutdownResolve = resolve;
  });

  const handleShutdown = createGracefulShutdownHandler({
    server,
    tempStore: store,
    pdfExtractionService: failingPdfService,
    timeoutMs: 1_000,
    onExit: (code) => {
      exitCodes.push(code);
      shutdownResolve();
    },
  });

  handleShutdown();
  handleShutdown();
  await shutdownDone;

  assert.equal(pdfDisposeCalls, 1);
  assert.deepEqual(exitCodes, [0]);
  assert.equal(store.isDisposed(), true);
});

test('Real-worker PDF concurrency: enforces per-doc lock, PDF capacity=1, burst isolation, and slot recovery without blocking image OCR', async () => {
  const pdfBufferA = await makePdfBuffer('REAL CONCURRENCY PDF A');
  const pdfBufferB = await makePdfBuffer('REAL CONCURRENCY PDF B');
  const pngBuffer = await renderReadableNoticePng();

  const pdfService = new InstrumentedRoutePdfService();
  const ocrService = new InstrumentedRouteOcrService();

  let nextPostGate: {
    entered: ReturnType<typeof createDeferred<void>>;
    release: ReturnType<typeof createDeferred<void>>;
  } | null = {
    entered: createDeferred<void>(),
    release: createDeferred<void>(),
  };
  const firstDispatchedGate = nextPostGate.entered;
  const releaseFirstDispatchGate = nextPostGate.release;

  pdfService.wrapCreatedWorker = (worker) => {
    const origPostMessage = worker.postMessage.bind(worker);
    worker.postMessage = ((...args: Parameters<Worker['postMessage']>) => {
      if (nextPostGate) {
        const gate = nextPostGate;
        nextPostGate = null;
        gate.entered.resolve();
        void gate.release.promise.then(() => {
          origPostMessage(...args);
        });
        return;
      }
      origPostMessage(...args);
    }) as Worker['postMessage'];
  };

  await withRouteServer(
    async ({baseUrl, store}) => {
      const pdfDocA = store.save({
        fileType: 'pdf',
        mimeType: 'application/pdf',
        buffer: pdfBufferA,
      });
      const pdfDocB = store.save({
        fileType: 'pdf',
        mimeType: 'application/pdf',
        buffer: pdfBufferB,
      });
      const pngDoc = store.save({
        fileType: 'png',
        mimeType: 'image/png',
        buffer: pngBuffer,
      });

      // 1. Start real PDF worker extraction on pdfDocA and pause deterministically at postMessage
      const firstPdfPromise = fetch(
        `${baseUrl}/api/notices/${encodeURIComponent(pdfDocA.id)}/extract`,
        {method: 'POST'},
      );
      await firstDispatchedGate.promise;
      assert.equal(pdfService.getStats().active, 1);

      // 2. Duplicate same-doc PDF -> 503 via shared per-document guard
      const dupSamePdf = await fetch(
        `${baseUrl}/api/notices/${encodeURIComponent(pdfDocA.id)}/extract`,
        {method: 'POST'},
      );
      assert.equal(dupSamePdf.status, 503);
      assert.equal(dupSamePdf.headers.get('retry-after'), '5');
      assert.equal(
        ((await dupSamePdf.json()) as {code: string}).code,
        'SERVICE_UNAVAILABLE',
      );

      // 3. Different PDF docB -> 503 via PDF capacity=1
      const busyDiffPdf = await fetch(
        `${baseUrl}/api/notices/${encodeURIComponent(pdfDocB.id)}/extract`,
        {method: 'POST'},
      );
      assert.equal(busyDiffPdf.status, 503);
      assert.equal(busyDiffPdf.headers.get('retry-after'), '5');
      assert.equal(
        ((await busyDiffPdf.json()) as {code: string}).code,
        'SERVICE_UNAVAILABLE',
      );
      assert.equal(pdfService.bufferCallCount, 1);

      // 4. Independent image OCR succeeds via real ImageOcrService while PDF worker is busy
      const concurrentImgRes = await fetch(
        `${baseUrl}/api/notices/${encodeURIComponent(pngDoc.id)}/extract`,
        {method: 'POST'},
      );
      assert.equal(concurrentImgRes.status, 200);
      const concurrentImgBody = (await concurrentImgRes.json()) as Record<
        string,
        unknown
      >;
      assert.equal(concurrentImgBody.pipeline, 'image_ocr');
      assert.equal(concurrentImgBody.extractionStatus, 'complete');
      assert.equal(ocrService.tempStoreCallCount, 1);
      assert.equal(ocrService.getStats().active, 0);
      assert.equal(pdfService.bufferCallCount, 1);

      // 5. Release pdfDocA barrier -> completes 200 and restores capacity
      releaseFirstDispatchGate.resolve();
      const firstPdfRes = await firstPdfPromise;
      assert.equal(firstPdfRes.status, 200);
      const firstPdfBody = (await firstPdfRes.json()) as Record<string, unknown>;
      assert.equal(firstPdfBody.pipeline, 'pdf_native');
      assert.match(String(firstPdfBody.text), /REAL CONCURRENCY PDF A/);
      assert.equal(pdfService.getStats().active, 0);

      // 6. Now pdfDocB executes and succeeds -> 200
      const secondPdfRes = await fetch(
        `${baseUrl}/api/notices/${encodeURIComponent(pdfDocB.id)}/extract`,
        {method: 'POST'},
      );
      assert.equal(secondPdfRes.status, 200);
      const secondPdfBody = (await secondPdfRes.json()) as Record<
        string,
        unknown
      >;
      assert.equal(secondPdfBody.pipeline, 'pdf_native');
      assert.match(String(secondPdfBody.text), /REAL CONCURRENCY PDF B/);
      assert.equal(pdfService.getStats().active, 0);

      // 7. Simultaneous 5-request burst against real PdfExtractionService
      const beforeBurstBuffers = pdfService.bufferCallCount;
      const beforeBurstOcrCalls = ocrService.tempStoreCallCount;
      const burstGate = {
        entered: createDeferred<void>(),
        release: createDeferred<void>(),
      };
      nextPostGate = burstGate;
      let rejectedCount = 0;
      const allRejectionsReturned = createDeferred<void>();
      const trackBurstFetch = (url: string) =>
        fetch(url, {method: 'POST'}).then((res) => {
          if (res.status !== 200) {
            rejectedCount += 1;
            if (rejectedCount === 4) {
              allRejectionsReturned.resolve();
            }
          }
          return res;
        });

      const burstPromises = [
        trackBurstFetch(
          `${baseUrl}/api/notices/${encodeURIComponent(pdfDocA.id)}/extract`,
        ),
        trackBurstFetch(
          `${baseUrl}/api/notices/${encodeURIComponent(pdfDocA.id)}/extract`,
        ),
        trackBurstFetch(
          `${baseUrl}/api/notices/${encodeURIComponent(pdfDocB.id)}/extract`,
        ),
        trackBurstFetch(
          `${baseUrl}/api/notices/${encodeURIComponent(pdfDocA.id)}/extract`,
        ),
        trackBurstFetch(
          `${baseUrl}/api/notices/${encodeURIComponent(pdfDocB.id)}/extract`,
        ),
      ];
      await burstGate.entered.promise;
      await allRejectionsReturned.promise;
      assert.equal(pdfService.getStats().active, 1);
      burstGate.release.resolve();
      const burstResponses = await Promise.all(burstPromises);
      const sortedStatuses = burstResponses
        .map((r) => r.status)
        .sort((a, b) => a - b);
      assert.deepEqual(sortedStatuses, [200, 503, 503, 503, 503]);
      assert.equal(pdfService.bufferCallCount - beforeBurstBuffers, 1);
      assert.equal(pdfService.maxObservedActive, 1);
      assert.equal(pdfService.getStats().active, 0);
      assert.equal(ocrService.tempStoreCallCount, beforeBurstOcrCalls);
    },
    {pdfExtractionService: pdfService, imageOcrService: ocrService},
  );

  assert.equal(countOcrTempDirs(), 0);
});

test('Real-worker reverse isolation: while PDF extraction is genuinely busy, an image extraction proceeds independently', async () => {
  const pdfBuffer = await makePdfBuffer('BUSY PDF NOTICE');
  const pngBuffer = await renderReadableNoticePng();

  const pdfService = new InstrumentedRoutePdfService();
  const ocrService = new InstrumentedRouteOcrService();

  const pdfBusyEntered = createDeferred<void>();
  const releasePdfBusy = createDeferred<void>();
  let holdOnce = true;

  pdfService.wrapCreatedWorker = (worker) => {
    const origPostMessage = worker.postMessage.bind(worker);
    worker.postMessage = ((...args: Parameters<Worker['postMessage']>) => {
      if (holdOnce) {
        holdOnce = false;
        pdfBusyEntered.resolve();
        void releasePdfBusy.promise.then(() => {
          origPostMessage(...args);
        });
        return;
      }
      origPostMessage(...args);
    }) as Worker['postMessage'];
  };

  await withRouteServer(
    async ({baseUrl, store}) => {
      const pdfDoc = store.save({
        fileType: 'pdf',
        mimeType: 'application/pdf',
        buffer: pdfBuffer,
      });
      const pngDoc = store.save({
        fileType: 'png',
        mimeType: 'image/png',
        buffer: pngBuffer,
      });

      const pdfPromise = fetch(
        `${baseUrl}/api/notices/${encodeURIComponent(pdfDoc.id)}/extract`,
        {method: 'POST'},
      );
      await pdfBusyEntered.promise;
      assert.equal(pdfService.getStats().active, 1);

      // Image extraction runs through real ImageOcrService without touching PDF service
      const imgRes = await fetch(
        `${baseUrl}/api/notices/${encodeURIComponent(pngDoc.id)}/extract`,
        {method: 'POST'},
      );
      assert.equal(imgRes.status, 200);
      const imgJson = (await imgRes.json()) as Record<string, unknown>;
      assert.equal(imgJson.documentId, pngDoc.id);
      assert.equal(imgJson.sourceType, 'png');
      assert.equal(imgJson.pipeline, 'image_ocr');
      assert.equal(imgJson.extractionStatus, 'complete');
      assert.match(String(imgJson.text), /SCHOOL NOTICE/i);
      assert.equal(ocrService.tempStoreCallCount, 1);
      assert.equal(ocrService.bufferCallCount, 1);
      assert.equal(ocrService.getStats().active, 0);
      assert.equal(pdfService.tempStoreCallCount, 1);

      releasePdfBusy.resolve();
      const pdfRes = await pdfPromise;
      assert.equal(pdfRes.status, 200);
      const pdfJson = (await pdfRes.json()) as Record<string, unknown>;
      assert.equal(pdfJson.pipeline, 'pdf_native');
      assert.equal(pdfService.getStats().active, 0);
      assert.equal(ocrService.tempStoreCallCount, 1);
    },
    {pdfExtractionService: pdfService, imageOcrService: ocrService},
  );

  assert.equal(countOcrTempDirs(), 0);
});

test('Real-worker PDF abort/disconnect: holds per-doc lock and capacity until actual worker exit, writes nothing to closed response, and unlocks cleanly for retry', async () => {
  const pdfBuffer = await makePdfBuffer('REAL ABORT PDF');
  const pdfService = new InstrumentedRoutePdfService();
  const imageOcrService = new ImageOcrService();
  const validationService = new StructuralValidationService();
  const store = new TempDocumentStore({cleanupIntervalMs: 0});

  let useAbortHold = true;
  let workerExited = false;
  const dispatchedGate = createDeferred<void>();
  const terminateEnteredGate = createDeferred<void>();
  const terminateHoldGate = createDeferred<void>();
  const workerExitedGate = createDeferred<void>();
  let extractSettledGate = createDeferred<void>();

  pdfService.wrapCreatedWorker = (worker) => {
    if (!useAbortHold) {
      return;
    }
    const origPostMessage = worker.postMessage.bind(worker);
    const origTerminate = worker.terminate.bind(worker);
    worker.once('exit', () => {
      workerExited = true;
      workerExitedGate.resolve();
    });
    worker.postMessage = ((...args: Parameters<Worker['postMessage']>) => {
      if (useAbortHold) {
        dispatchedGate.resolve();
        // Keep real worker alive awaiting termination without early completion
        return;
      }
      origPostMessage(...args);
    }) as Worker['postMessage'];
    worker.terminate = async () => {
      terminateEnteredGate.resolve();
      await terminateHoldGate.promise;
      return origTerminate();
    };
  };

  pdfService.onExtractSettled = () => {
    extractSettledGate.resolve();
  };

  let writesAfterClose = 0;
  const app = await createApp({
    isProduction: true,
    tempStore: store,
    validationService,
    imageOcrService,
    pdfExtractionService: pdfService,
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

  try {
    const {port} = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${port}`;
    const docA = store.save({
      fileType: 'pdf',
      mimeType: 'application/pdf',
      buffer: pdfBuffer,
    });
    const docB = store.save({
      fileType: 'pdf',
      mimeType: 'application/pdf',
      buffer: pdfBuffer,
    });

    const targetUrl = new URL(
      `${baseUrl}/api/notices/${encodeURIComponent(docA.id)}/extract`,
    );
    const req = http.request({
      hostname: targetUrl.hostname,
      port: targetUrl.port,
      path: targetUrl.pathname,
      method: 'POST',
    });
    req.on('error', () => {});
    req.end();

    // 1. Wait until real worker is active and dispatched
    await dispatchedGate.promise;
    assert.equal(pdfService.getStats().active, 1);

    // 2. Client disconnects -> abort signal reaches worker.terminate()
    req.destroy(new Error('Client disconnected'));
    await terminateEnteredGate.promise;

    // 3. While worker termination has not yet settled, lock & capacity MUST remain held
    assert.equal(workerExited, false);
    assert.equal(pdfService.getStats().active, 1);

    const dupDuringTermination = await fetch(targetUrl, {method: 'POST'});
    assert.equal(dupDuringTermination.status, 503);
    assert.equal(dupDuringTermination.headers.get('retry-after'), '5');

    const diffDocDuringTermination = await fetch(
      `${baseUrl}/api/notices/${encodeURIComponent(docB.id)}/extract`,
      {method: 'POST'},
    );
    assert.equal(diffDocDuringTermination.status, 503);
    assert.equal(diffDocDuringTermination.headers.get('retry-after'), '5');

    // 4. Release termination and await actual worker exit + extractFromTempStore settlement
    terminateHoldGate.resolve();
    await Promise.all([workerExitedGate.promise, extractSettledGate.promise]);
    // Yield one macrotask so route handler's finally block releases inFlightExtractions
    await new Promise<void>((resolve) => setImmediate(resolve));

    assert.equal(workerExited, true);
    assert.equal(pdfService.getStats().active, 0);
    assert.equal(writesAfterClose, 0);

    // 5. Retry on docA & docB executes cleanly with real PDF.js worker
    useAbortHold = false;
    extractSettledGate = createDeferred<void>();
    const retryRes = await fetch(targetUrl, {method: 'POST'});
    assert.equal(retryRes.status, 200);
    const retryBody = (await retryRes.json()) as {
      pipeline: string;
      text: string;
    };
    assert.equal(retryBody.pipeline, 'pdf_native');
    assert.match(retryBody.text, /REAL ABORT PDF/);
    assert.equal(pdfService.getStats().active, 0);
    assert.equal(writesAfterClose, 0);
  } finally {
    await Promise.allSettled([
      pdfService.dispose(),
      imageOcrService.dispose(),
      validationService.dispose(),
    ]);
    store.dispose();
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  }
});

test('POST /api/notices/:documentId/extract maps PDF worker timeout (413) and worker crashes/errors (500/400/413) without internal leaks', async () => {
  const pdfBuffer = await makePdfBuffer();

  // 1. Real worker spin timeout -> 413 DOCUMENT_PROCESSING_LIMIT_OR_TIMEOUT
  {
    const spinWorkerUrl = new URL(
      `data:text/javascript,${encodeURIComponent(
        `import { parentPort } from 'node:worker_threads';
         parentPort.on('message', () => {
           while (true) {}
         });`,
      )}`,
    );
    await withRouteServer(
      async ({baseUrl, store, pdfExtractionService}) => {
        const stored = store.save({
          fileType: 'pdf',
          mimeType: 'application/pdf',
          buffer: pdfBuffer,
        });
        const res = await fetch(
          `${baseUrl}/api/notices/${encodeURIComponent(stored.id)}/extract`,
          {method: 'POST'},
        );
        assert.equal(res.status, 413);
        const body = (await res.json()) as {
          code: string;
          documentId?: string;
          message: string;
          extractionStatus?: string;
        };
        assert.equal(body.code, 'DOCUMENT_PROCESSING_LIMIT_OR_TIMEOUT');
        assert.equal(body.documentId, stored.id);
        assert.equal(body.extractionStatus, undefined);
        assert.match(body.message, /time limits/i);
        assert.doesNotMatch(JSON.stringify(body), ROUTE_SENSITIVE_LEAK_REGEX);
        assert.equal(pdfExtractionService.getStats().active, 0);
      },
      {
        pdfExtraction: {
          maxConcurrentExtractions: 1,
          timeoutMs: 80,
          workerScriptUrl: spinWorkerUrl,
        },
      },
    );
  }

  // 2. Worker-reported errors with internal PDF.js/path/stack strings -> sanitized HTTP mapping
  {
    const errorCases: Array<{
      internalCode: string;
      internalStatus: number;
      expectedHttpStatus: number;
      expectedPublicCode: string;
    }> = [
      {
        internalCode: 'INTERNAL_EXTRACTION_ERROR',
        internalStatus: 500,
        expectedHttpStatus: 500,
        expectedPublicCode: 'INTERNAL_PROCESSING_ERROR',
      },
      {
        internalCode: 'WORKER_MEMORY_EXCEEDED',
        internalStatus: 413,
        expectedHttpStatus: 413,
        expectedPublicCode: 'DOCUMENT_PROCESSING_LIMIT_OR_TIMEOUT',
      },
      {
        internalCode: 'PAGE_LIMIT_EXCEEDED',
        internalStatus: 413,
        expectedHttpStatus: 413,
        expectedPublicCode: 'DOCUMENT_PROCESSING_LIMIT_OR_TIMEOUT',
      },
      {
        internalCode: 'MALFORMED_PDF',
        internalStatus: 400,
        expectedHttpStatus: 400,
        expectedPublicCode: 'INVALID_REQUEST',
      },
      {
        internalCode: 'ENCRYPTED_PDF',
        internalStatus: 400,
        expectedHttpStatus: 400,
        expectedPublicCode: 'INVALID_REQUEST',
      },
    ];

    for (const errCase of errorCases) {
      const errWorkerUrl = new URL(
        `data:text/javascript,${encodeURIComponent(
          `import { parentPort } from 'node:worker_threads';
           parentPort.on('message', (req) => {
             parentPort.postMessage({
               id: req.id,
               ok: false,
               error: {
                 code: ${JSON.stringify(errCase.internalCode)},
                 message: 'pdfjs-dist worker_threads failure in /app/node_modules/pdfjs-dist/legacy/build/pdf.mjs maxOldGenerationSizeMb=256 stack: at parse (/app/server/pdfTextExtractor.ts:1:1)',
                 statusCode: ${errCase.internalStatus},
               },
             });
           });`,
        )}`,
      );

      await withRouteServer(
        async ({baseUrl, store, pdfExtractionService}) => {
          const stored = store.save({
            fileType: 'pdf',
            mimeType: 'application/pdf',
            buffer: pdfBuffer,
          });
          const res = await fetch(
            `${baseUrl}/api/notices/${encodeURIComponent(stored.id)}/extract`,
            {method: 'POST'},
          );
          assert.equal(res.status, errCase.expectedHttpStatus);
          const body = (await res.json()) as {
            code: string;
            documentId?: string;
            extractionStatus?: string;
            message: string;
          };
          assert.equal(body.code, errCase.expectedPublicCode);
          assert.equal(body.documentId, stored.id);
          assert.equal(body.extractionStatus, undefined);
          assert.doesNotMatch(
            JSON.stringify(body),
            ROUTE_SENSITIVE_LEAK_REGEX,
            `Internal leak for ${errCase.internalCode}`,
          );
          assert.equal(pdfExtractionService.getStats().active, 0);
        },
        {
          pdfExtraction: {
            maxConcurrentExtractions: 1,
            timeoutMs: 2_000,
            workerScriptUrl: errWorkerUrl,
          },
        },
      );
    }
  }

  // 3. Abrupt PDF worker exit -> 500 INTERNAL_PROCESSING_ERROR without leaking exit details
  {
    const exitWorkerUrl = new URL(
      `data:text/javascript,${encodeURIComponent(
        `import { parentPort } from 'node:worker_threads';
         parentPort.on('message', () => {
           process.exit(1);
         });`,
      )}`,
    );

    await withRouteServer(
      async ({baseUrl, store, pdfExtractionService}) => {
        const stored = store.save({
          fileType: 'pdf',
          mimeType: 'application/pdf',
          buffer: pdfBuffer,
        });
        const res = await fetch(
          `${baseUrl}/api/notices/${encodeURIComponent(stored.id)}/extract`,
          {method: 'POST'},
        );
        assert.equal(res.status, 500);
        const body = (await res.json()) as {
          code: string;
          documentId?: string;
          extractionStatus?: string;
        };
        assert.equal(body.code, 'INTERNAL_PROCESSING_ERROR');
        assert.equal(body.documentId, stored.id);
        assert.equal(body.extractionStatus, undefined);
        assert.doesNotMatch(JSON.stringify(body), ROUTE_SENSITIVE_LEAK_REGEX);
        assert.equal(pdfExtractionService.getStats().active, 0);
      },
      {
        pdfExtraction: {
          maxConcurrentExtractions: 1,
          timeoutMs: 2_000,
          workerScriptUrl: exitWorkerUrl,
        },
      },
    );
  }
});

test('createApp PDF concurrency config defaults to 1, resists explicit undefined, and respects explicit positive values', async () => {
  const disposeCreatedApp = async (
    app: Awaited<ReturnType<typeof createApp>>,
  ) => {
    const store = app.locals.tempDocumentStore as TempDocumentStore;
    const validationService = app.locals
      .structuralValidationService as StructuralValidationService;
    const imageOcrService = app.locals.imageOcrService as ImageOcrService;
    const pdfExtractionService = app.locals
      .pdfExtractionService as PdfExtractionService;
    await Promise.allSettled([
      imageOcrService.dispose(),
      pdfExtractionService.dispose(),
      validationService.dispose(),
    ]);
    store.dispose();
  };

  // 1. Default createApp() -> maxConcurrent === 1
  {
    const defaultApp = await createApp({isProduction: true});
    try {
      const pdfService = defaultApp.locals
        .pdfExtractionService as PdfExtractionService;
      assert.equal(pdfService.getStats().maxConcurrent, 1);
    } finally {
      await disposeCreatedApp(defaultApp);
    }
  }

  // 2. Explicit undefined maxConcurrentExtractions -> still 1 (never falls back to 2)
  //    Verified both by getStats() and runtime 503 enforcement on 2nd concurrent PDF
  {
    const pdfBuffer = await makePdfBuffer('EXPLICIT UNDEFINED PDF');
    let gateReleased = false;
    let releaseWorkerGate: (() => void) | undefined;
    const gateServer = http.createServer((_req, res) => {
      releaseWorkerGate = () => {
        if (gateReleased) {
          return;
        }
        gateReleased = true;
        res.setHeader('Connection', 'close');
        res.statusCode = 200;
        res.end('go');
      };
    });
    await new Promise<void>((resolve) => {
      gateServer.listen(0, '127.0.0.1', () => resolve());
    });
    const gatePort = (gateServer.address() as AddressInfo).port;
    const workerEntered = createDeferred<void>();

    const holdWorkerUrl = new URL(
      `data:text/javascript,${encodeURIComponent(
        `import http from 'node:http';
         import { parentPort } from 'node:worker_threads';
         parentPort.on('message', (req) => {
           http.get({ hostname: '127.0.0.1', port: ${gatePort}, path: '/', agent: false }, (res) => {
             res.resume();
             res.on('end', () => {
               parentPort.postMessage({
                 id: req.id,
                 ok: true,
                 result: {
                   pageCount: 1,
                   status: 'extracted',
                   fullText: 'FIRST OK',
                   pages: [{
                     pageNumber: 1,
                     text: 'FIRST OK',
                     characterCount: 8,
                     meaningfulCharacterCount: 7,
                     classification: 'native_text',
                     requiresOcr: false,
                     hasImages: false,
                   }],
                   nativeTextPages: [1],
                   ocrRequiredPages: [],
                   blankPages: [],
                   durationMs: 5,
                 },
               });
             });
           });
         });`,
      )}`,
    );

    const undefApp = await createApp({
      isProduction: true,
      pdfExtraction: {
        maxConcurrentExtractions: undefined,
        workerScriptUrl: holdWorkerUrl,
      },
    });
    const server = http.createServer((req, res) => {
      undefApp(req, res);
    });
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve());
    });

    const origGateEmit = gateServer.emit.bind(gateServer);
    gateServer.emit = ((event: string, ...args: unknown[]) => {
      if (event === 'request') {
        workerEntered.resolve();
      }
      return origGateEmit(event, ...args);
    }) as typeof gateServer.emit;

    try {
      const pdfService = undefApp.locals
        .pdfExtractionService as PdfExtractionService;
      assert.equal(pdfService.getStats().maxConcurrent, 1);

      const store = undefApp.locals.tempDocumentStore as TempDocumentStore;
      const docA = store.save({
        fileType: 'pdf',
        mimeType: 'application/pdf',
        buffer: pdfBuffer,
      });
      const docB = store.save({
        fileType: 'pdf',
        mimeType: 'application/pdf',
        buffer: pdfBuffer,
      });
      const {port} = server.address() as AddressInfo;
      const baseUrl = `http://127.0.0.1:${port}`;

      const firstPromise = fetch(
        `${baseUrl}/api/notices/${encodeURIComponent(docA.id)}/extract`,
        {method: 'POST'},
      );
      await workerEntered.promise;
      assert.equal(pdfService.getStats().active, 1);

      const secondRes = await fetch(
        `${baseUrl}/api/notices/${encodeURIComponent(docB.id)}/extract`,
        {method: 'POST'},
      );
      assert.equal(secondRes.status, 503);
      assert.equal(secondRes.headers.get('retry-after'), '5');

      assert.ok(releaseWorkerGate, 'Expected gateServer to capture releaseWorkerGate');
      releaseWorkerGate();
      const firstRes = await firstPromise;
      assert.equal(firstRes.status, 200);
      assert.equal(pdfService.getStats().active, 0);
    } finally {
      releaseWorkerGate?.();
      await disposeCreatedApp(undefApp);
      gateServer.closeAllConnections?.();
      await new Promise<void>((resolve) => {
        gateServer.close(() => resolve());
      });
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    }
  }

  // 3. Explicit positive value (2) remains supported
  {
    const explicitApp = await createApp({
      isProduction: true,
      pdfExtraction: {maxConcurrentExtractions: 2},
    });
    try {
      const pdfService = explicitApp.locals
        .pdfExtractionService as PdfExtractionService;
      assert.equal(pdfService.getStats().maxConcurrent, 2);
    } finally {
      await disposeCreatedApp(explicitApp);
    }
  }
});

test('POST /api/notices/:documentId/extract preserves connected pre-flight contracts and skips all response writes when disconnected', async () => {
  const pngBuffer = await renderBlankWhitePng();
  const pdfBuffer = await makePdfBuffer('PREFLIGHT PDF');

  let imageActive = 0;
  let pdfActive = 0;
  let imageDisposed = false;
  let pdfDisposed = false;
  let imageCalls = 0;
  let pdfCalls = 0;
  let enteredInFlight = createDeferred<void>();
  let releaseInFlight = createDeferred<void>();

  const stubImageService = {
    isDisposed: () => imageDisposed,
    getStats: () => ({active: imageActive, maxConcurrent: 1}),
    dispose: async () => {
      imageDisposed = true;
    },
    extractFromTempStore: async (): Promise<ImageOcrResult> => {
      imageCalls += 1;
      enteredInFlight.resolve();
      await releaseInFlight.promise;
      return {
        status: 'extracted',
        isComplete: true,
        text: 'OK',
        confidence: 95,
        inkCoverageRatio: 0.9,
        languageMode: 'eng+hin',
        sourceType: 'png',
        width: 400,
        height: 240,
        selectedOrientation: 0,
        orientationFallbackUsed: false,
        candidateAttempts: 1,
        durationMs: 5,
      };
    },
  } as unknown as ImageOcrService;

  const stubPdfService = {
    isDisposed: () => pdfDisposed,
    getStats: () => ({active: pdfActive, idle: 0, maxConcurrent: 1}),
    dispose: async () => {
      pdfDisposed = true;
    },
    extractFromTempStore: async (): Promise<PdfExtractionResult> => {
      pdfCalls += 1;
      return {
        pageCount: 1,
        status: 'extracted',
        fullText: 'OK',
        pages: [
          {
            pageNumber: 1,
            text: 'OK',
            characterCount: 2,
            meaningfulCharacterCount: 2,
            classification: 'native_text',
            requiresOcr: false,
            hasImages: false,
          },
        ],
        nativeTextPages: [1],
        ocrRequiredPages: [],
        blankPages: [],
        durationMs: 5,
      };
    },
  } as unknown as PdfExtractionService;

  const store = new TempDocumentStore({cleanupIntervalMs: 0});
  const validationService = new StructuralValidationService();
  const app = await createApp({
    isProduction: true,
    tempStore: store,
    validationService,
    imageOcrService: stubImageService,
    pdfExtractionService: stubPdfService,
    extractionRateLimit: {windowMs: 60_000, maxRequests: 100},
  });

  let activeDisconnectTrigger: (() => void) | null = null;
  let activeCleanupAfterRoute: (() => void) | null = null;
  let trackWrites = false;
  let writeAttemptsWhileDisconnected = 0;

  const baseRateLimiter = app.locals.extractionRateLimiter as {
    consume: (key: string) => {allowed: boolean; retryAfterSeconds: number};
  };
  const origConsume = baseRateLimiter.consume.bind(baseRateLimiter);
  baseRateLimiter.consume = (key: string) => {
    const decision = origConsume(key);
    if (activeDisconnectTrigger) {
      const trigger = activeDisconnectTrigger;
      const afterRoute = activeCleanupAfterRoute;
      activeDisconnectTrigger = null;
      activeCleanupAfterRoute = null;
      trigger();
      trackWrites = true;
      queueMicrotask(() => {
        trackWrites = false;
        afterRoute?.();
      });
    }
    return decision;
  };

  const server = http.createServer((req, res) => {
    const preModeHeader = req.headers['x-test-disconnect'];
    const preMode =
      preModeHeader === 'req-aborted' ||
      preModeHeader === 'res-destroyed' ||
      preModeHeader === 'res-ended'
        ? preModeHeader
        : 'none';

    const midModeHeader = req.headers['x-mid-preflight-disconnect'];
    const midMode =
      midModeHeader === 'req-aborted' ||
      midModeHeader === 'res-destroyed' ||
      midModeHeader === 'res-ended'
        ? midModeHeader
        : 'none';

    const rawEnd = res.end.bind(res);
    const instrumentResponse = () => {
      const origSetHeader = res.setHeader.bind(res);
      const origWriteHead = res.writeHead.bind(res);
      const origWrite = res.write.bind(res);
      const origEnd = res.end.bind(res);

      res.setHeader = ((name: string, value: number | string | readonly string[]) => {
        if (trackWrites) {
          writeAttemptsWhileDisconnected += 1;
        }
        return origSetHeader(name, value);
      }) as typeof res.setHeader;
      res.writeHead = ((...args: unknown[]) => {
        if (trackWrites) {
          writeAttemptsWhileDisconnected += 1;
        }
        return (origWriteHead as (...a: unknown[]) => typeof res)(...args);
      }) as typeof res.writeHead;
      res.write = ((...args: unknown[]) => {
        if (trackWrites) {
          writeAttemptsWhileDisconnected += 1;
        }
        return (origWrite as (...a: unknown[]) => boolean)(...args);
      }) as typeof res.write;
      res.end = ((...args: unknown[]) => {
        if (trackWrites) {
          writeAttemptsWhileDisconnected += 1;
        }
        return (origEnd as (...a: unknown[]) => typeof res)(...args);
      }) as typeof res.end;
    };

    if (midMode !== 'none') {
      instrumentResponse();
      activeDisconnectTrigger = () => {
        if (midMode === 'req-aborted') {
          Object.defineProperty(req, 'aborted', {value: true, configurable: true});
          return;
        }
        if (midMode === 'res-destroyed') {
          Object.defineProperty(res, 'destroyed', {value: true, configurable: true});
          return;
        }
        Object.defineProperty(res, 'writableEnded', {
          value: true,
          configurable: true,
        });
      };
      activeCleanupAfterRoute = () => {
        // Restore normal flags only so test HTTP socket closes cleanly without affecting route under test
        if (midMode === 'res-destroyed') {
          Object.defineProperty(res, 'destroyed', {value: false, configurable: true});
        }
        if (midMode === 'res-ended') {
          Object.defineProperty(res, 'writableEnded', {
            value: false,
            configurable: true,
          });
        }
        res.socket?.destroy();
        if (!res.destroyed && !res.writableEnded) {
          rawEnd();
        }
      };
      app(req, res);
      return;
    }

    if (preMode === 'req-aborted') {
      Object.defineProperty(req, 'aborted', {value: true, configurable: true});
      trackWrites = true;
      instrumentResponse();
      app(req, res);
      trackWrites = false;
      if (!res.writableEnded && !res.destroyed) {
        res.destroy();
      }
      return;
    }

    if (preMode === 'res-destroyed') {
      res.once('close', () => {
        trackWrites = true;
        instrumentResponse();
        app(req, res);
        trackWrites = false;
      });
      res.destroy();
      return;
    }

    if (preMode === 'res-ended') {
      res.statusCode = 204;
      res.end();
      trackWrites = true;
      instrumentResponse();
      app(req, res);
      trackWrites = false;
      return;
    }

    app(req, res);
  });

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });

  try {
    const {port} = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${port}`;

    const pngDoc = store.save({
      fileType: 'png',
      mimeType: 'image/png',
      buffer: pngBuffer,
    });
    const pdfDoc = store.save({
      fileType: 'pdf',
      mimeType: 'application/pdf',
      buffer: pdfBuffer,
    });
    const oddDoc = store.save({
      fileType: 'svg' as unknown as 'png',
      mimeType: 'image/svg+xml',
      buffer: Buffer.from('<svg/>'),
    });

    // Helper for triggering disconnected pre-flight requests via raw http.request
    const sendDisconnectedPreFlight = async (
      urlPath: string,
      headerName: 'x-test-disconnect' | 'x-mid-preflight-disconnect',
      mode: 'req-aborted' | 'res-destroyed' | 'res-ended',
    ) => {
      await new Promise<void>((resolve) => {
        const req = http.request(
          {
            hostname: '127.0.0.1',
            port,
            path: urlPath,
            method: 'POST',
            headers: {[headerName]: mode},
          },
          (res) => {
            res.resume();
            res.on('end', () => resolve());
            res.on('close', () => resolve());
          },
        );
        req.on('error', () => resolve());
        req.on('close', () => resolve());
        req.end();
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
    };

    // Part A: Connected pre-flight responses preserve exact contracts
    {
      const invalidRes = await fetch(`${baseUrl}/api/notices/%20/extract`, {
        method: 'POST',
      });
      assert.equal(invalidRes.status, 400);
      assert.equal(((await invalidRes.json()) as {code: string}).code, 'INVALID_REQUEST');

      const missingRes = await fetch(`${baseUrl}/api/notices/doc_missing/extract`, {
        method: 'POST',
      });
      assert.equal(missingRes.status, 404);
      assert.equal(
        ((await missingRes.json()) as {code: string}).code,
        'DOCUMENT_NOT_FOUND',
      );

      const unsupportedRes = await fetch(
        `${baseUrl}/api/notices/${encodeURIComponent(oddDoc.id)}/extract`,
        {method: 'POST'},
      );
      assert.equal(unsupportedRes.status, 400);
      assert.equal(
        ((await unsupportedRes.json()) as {code: string}).code,
        'UNSUPPORTED_DOCUMENT',
      );

      imageActive = 1;
      const busyImgRes = await fetch(
        `${baseUrl}/api/notices/${encodeURIComponent(pngDoc.id)}/extract`,
        {method: 'POST'},
      );
      assert.equal(busyImgRes.status, 503);
      assert.equal(busyImgRes.headers.get('retry-after'), '5');
      assert.equal(
        ((await busyImgRes.json()) as {code: string}).code,
        'SERVICE_UNAVAILABLE',
      );
      imageActive = 0;

      pdfActive = 1;
      const busyPdfRes = await fetch(
        `${baseUrl}/api/notices/${encodeURIComponent(pdfDoc.id)}/extract`,
        {method: 'POST'},
      );
      assert.equal(busyPdfRes.status, 503);
      assert.equal(busyPdfRes.headers.get('retry-after'), '5');
      assert.equal(
        ((await busyPdfRes.json()) as {code: string}).code,
        'SERVICE_UNAVAILABLE',
      );
      pdfActive = 0;
    }

    // Part B: Pre-app AND mid-route pre-flight disconnects NEVER write headers/body
    // 1. Invalid documentId across all three disconnect flags (before app & mid-handler)
    await sendDisconnectedPreFlight('/api/notices/%20/extract', 'x-test-disconnect', 'req-aborted');
    await sendDisconnectedPreFlight('/api/notices/%20/extract', 'x-test-disconnect', 'res-destroyed');
    await sendDisconnectedPreFlight('/api/notices/%20/extract', 'x-test-disconnect', 'res-ended');
    await sendDisconnectedPreFlight('/api/notices/%20/extract', 'x-mid-preflight-disconnect', 'req-aborted');
    await sendDisconnectedPreFlight('/api/notices/%20/extract', 'x-mid-preflight-disconnect', 'res-destroyed');
    await sendDisconnectedPreFlight('/api/notices/%20/extract', 'x-mid-preflight-disconnect', 'res-ended');

    // 2. Missing/expired document
    await sendDisconnectedPreFlight('/api/notices/doc_missing/extract', 'x-mid-preflight-disconnect', 'req-aborted');
    await sendDisconnectedPreFlight('/api/notices/doc_missing/extract', 'x-mid-preflight-disconnect', 'res-destroyed');

    // 3. Unsupported stored fileType
    await sendDisconnectedPreFlight(
      `/api/notices/${encodeURIComponent(oddDoc.id)}/extract`,
      'x-mid-preflight-disconnect',
      'res-destroyed',
    );

    // 4. Duplicate in-flight document
    enteredInFlight = createDeferred<void>();
    releaseInFlight = createDeferred<void>();
    const activeReq = fetch(
      `${baseUrl}/api/notices/${encodeURIComponent(pngDoc.id)}/extract`,
      {method: 'POST'},
    );
    await enteredInFlight.promise;
    const connectedDup = await fetch(
      `${baseUrl}/api/notices/${encodeURIComponent(pngDoc.id)}/extract`,
      {method: 'POST'},
    );
    assert.equal(connectedDup.status, 503);
    assert.equal(connectedDup.headers.get('retry-after'), '5');
    await sendDisconnectedPreFlight(
      `/api/notices/${encodeURIComponent(pngDoc.id)}/extract`,
      'x-mid-preflight-disconnect',
      'res-destroyed',
    );
    await sendDisconnectedPreFlight(
      `/api/notices/${encodeURIComponent(pngDoc.id)}/extract`,
      'x-mid-preflight-disconnect',
      'res-ended',
    );
    releaseInFlight.resolve();
    assert.equal((await activeReq).status, 200);

    // 5. Busy image & busy PDF services
    imageActive = 1;
    await sendDisconnectedPreFlight(
      `/api/notices/${encodeURIComponent(pngDoc.id)}/extract`,
      'x-mid-preflight-disconnect',
      'req-aborted',
    );
    imageActive = 0;

    pdfActive = 1;
    await sendDisconnectedPreFlight(
      `/api/notices/${encodeURIComponent(pdfDoc.id)}/extract`,
      'x-mid-preflight-disconnect',
      'res-destroyed',
    );
    pdfActive = 0;

    // 6. Disposed service
    pdfDisposed = true;
    const connectedDisposed = await fetch(
      `${baseUrl}/api/notices/${encodeURIComponent(pdfDoc.id)}/extract`,
      {method: 'POST'},
    );
    assert.equal(connectedDisposed.status, 503);
    assert.equal(connectedDisposed.headers.get('retry-after'), '5');
    assert.equal(connectedDisposed.headers.get('connection'), 'close');
    await sendDisconnectedPreFlight(
      `/api/notices/${encodeURIComponent(pdfDoc.id)}/extract`,
      'x-mid-preflight-disconnect',
      'res-destroyed',
    );
    await sendDisconnectedPreFlight(
      `/api/notices/${encodeURIComponent(pdfDoc.id)}/extract`,
      'x-mid-preflight-disconnect',
      'res-ended',
    );

    assert.equal(writeAttemptsWhileDisconnected, 0);
    assert.equal(imageCalls, 1);
    assert.equal(pdfCalls, 0);
  } finally {
    await Promise.allSettled([
      stubImageService.dispose(),
      stubPdfService.dispose(),
      validationService.dispose(),
    ]);
    store.dispose();
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  }
});

test('Graceful shutdown logs safe diagnostics for every service rejection without leaking raw messages or blocking sibling/store cleanup', async () => {
  const store = new TempDocumentStore({cleanupIntervalMs: 60_000});
  const server = http.createServer((_req, res) => res.end('ok'));
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });

  const events: string[] = [];
  const loggedDiagnostics: string[] = [];
  const origConsoleError = console.error;
  console.error = (...args: unknown[]) => {
    loggedDiagnostics.push(args.map(String).join(' '));
  };

  let ocrCalls = 0;
  let pdfCalls = 0;
  let validationCalls = 0;
  const pdfGate = createDeferred<void>();

  const rejectingOcrService = {
    dispose: async () => {
      ocrCalls += 1;
      events.push('ocr_reject');
      throw new Error(
        'SECRET_OCR_NOTICE_TEXT /tmp/noticelens-ocr-lang-secret/eng.traineddata',
      );
    },
  } as unknown as ImageOcrService;

  const delayedRejectingPdfService = {
    dispose: async () => {
      pdfCalls += 1;
      events.push('pdf_start');
      await pdfGate.promise;
      events.push('pdf_reject');
      const err = new TypeError('SECRET_PDF_CONTENT pdfjs-dist/legacy/build/pdf.mjs');
      (err as Error & {code?: string}).code = 'ERR_PDF_CLEANUP';
      throw err;
    },
  } as unknown as PdfExtractionService;

  const throwingValidationService = {
    dispose: () => {
      validationCalls += 1;
      events.push('validation_throw_sync');
      throw new RangeError('SECRET_VALIDATION_BUFFER');
    },
  } as unknown as StructuralValidationService;

  const origStoreDispose = store.dispose.bind(store);
  store.dispose = () => {
    events.push('store_dispose');
    origStoreDispose();
  };

  const exitCodes: number[] = [];
  const shutdownDone = createDeferred<void>();

  try {
    const handleShutdown = createGracefulShutdownHandler({
      server,
      tempStore: store,
      imageOcrService: rejectingOcrService,
      pdfExtractionService: delayedRejectingPdfService,
      validationService: throwingValidationService,
      timeoutMs: 2_000,
      onExit: (code) => {
        events.push(`exit_${code}`);
        exitCodes.push(code);
        shutdownDone.resolve();
      },
    });

    handleShutdown();
    handleShutdown();

    // Yield microtasks: ocr & validation rejected immediately, pdf is still pending -> store MUST NOT dispose yet
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(store.isDisposed(), false);
    assert.equal(events.includes('store_dispose'), false);

    // Release delayed PDF rejection -> all dependent disposals settle, THEN store disposes
    pdfGate.resolve();
    await shutdownDone.promise;

    assert.equal(ocrCalls, 1);
    assert.equal(pdfCalls, 1);
    assert.equal(validationCalls, 1);
    assert.deepEqual(exitCodes, [0]);
    assert.equal(store.isDisposed(), true);

    assert.ok(events.indexOf('pdf_reject') < events.indexOf('store_dispose'));
    assert.ok(events.indexOf('ocr_reject') < events.indexOf('store_dispose'));
    assert.ok(
      events.indexOf('validation_throw_sync') < events.indexOf('store_dispose'),
    );
    assert.equal(events.at(-1), 'exit_0');

    // Diagnostics identify each service and safe error name/code without raw message leaks
    assert.equal(loggedDiagnostics.length, 3);
    const joined = loggedDiagnostics.join('\n');
    assert.match(joined, /imageOcrService: Error\b/);
    assert.match(joined, /pdfExtractionService: TypeError\(ERR_PDF_CLEANUP\)/);
    assert.match(joined, /validationService: RangeError\b/);
    assert.doesNotMatch(
      joined,
      /(SECRET_OCR_NOTICE_TEXT|SECRET_PDF_CONTENT|SECRET_VALIDATION_BUFFER|noticelens-ocr-lang|pdfjs-dist|traineddata)/,
    );
  } finally {
    console.error = origConsoleError;
  }
});

test('Graceful shutdown force timer does not call service dispose() a second time and normal multi-service shutdown clears forceTimer', async () => {
  // 1. Force timeout path: dispose() is called strictly once per service
  {
    const store = new TempDocumentStore({cleanupIntervalMs: 60_000});
    const server = http.createServer((_req, res) => res.end('ok'));
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve());
    });

    let ocrDisposeCalls = 0;
    let pdfDisposeCalls = 0;
    let validationDisposeCalls = 0;

    const hangingOcr = {
      dispose: () => {
        ocrDisposeCalls += 1;
        return new Promise<void>(() => {});
      },
    } as unknown as ImageOcrService;
    const hangingPdf = {
      dispose: () => {
        pdfDisposeCalls += 1;
        return new Promise<void>(() => {});
      },
    } as unknown as PdfExtractionService;
    const hangingValidation = {
      dispose: () => {
        validationDisposeCalls += 1;
        return new Promise<void>(() => {});
      },
    } as unknown as StructuralValidationService;

    const exitCodes: number[] = [];
    const exitDone = createDeferred<void>();

    const handleShutdown = createGracefulShutdownHandler({
      server,
      tempStore: store,
      imageOcrService: hangingOcr,
      pdfExtractionService: hangingPdf,
      validationService: hangingValidation,
      timeoutMs: 60,
      onExit: (code) => {
        exitCodes.push(code);
        exitDone.resolve();
      },
    });

    handleShutdown();
    await exitDone.promise;

    assert.deepEqual(exitCodes, [1]);
    assert.equal(store.isDisposed(), true);
    assert.equal(ocrDisposeCalls, 1);
    assert.equal(pdfDisposeCalls, 1);
    assert.equal(validationDisposeCalls, 1);

    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  }

  // 2. Normal shutdown with OCR + PDF + Validation clears 30s forceTimer cleanly
  const childScript = `
    import http from 'node:http';
    import { createGracefulShutdownHandler } from './server.ts';
    import { TempDocumentStore } from './server/tempDocumentStore.ts';

    (async () => {
      const tempStore = new TempDocumentStore({ cleanupIntervalMs: 60_000 });
      const events = [];
      let ocrCalls = 0;
      let pdfCalls = 0;
      let valCalls = 0;

      const server = http.createServer((_req, res) => res.end('ok'));
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

      const handleShutdown = createGracefulShutdownHandler({
        server,
        tempStore,
        imageOcrService: { dispose: async () => { ocrCalls += 1; events.push('ocr'); } },
        pdfExtractionService: { dispose: async () => { pdfCalls += 1; events.push('pdf'); } },
        validationService: { dispose: async () => { valCalls += 1; events.push('val'); } },
        timeoutMs: 30_000,
        onExit: (code) => {
          events.push('exit:' + code + ':' + ocrCalls + ':' + pdfCalls + ':' + valCalls + ':' + tempStore.isDisposed());
        },
      });

      handleShutdown();
      process.on('beforeExit', () => {
        console.log('MULTI_NORMAL:' + JSON.stringify(events));
      });
    })();
  `;

  const result = await runTsxChildSnippet(childScript);
  assert.equal(result.exitCode, 0, `stderr: ${result.stderr}`);
  assert.ok(
    result.elapsedMs < 10_000,
    `Expected prompt exit after clearing 30s forceTimer, took ${result.elapsedMs}ms`,
  );
  const line = result.stdout
    .split('\n')
    .find((entry) => entry.startsWith('MULTI_NORMAL:'));
  assert.ok(line, `Expected MULTI_NORMAL line in stdout: ${result.stdout}`);
  const events = JSON.parse(line.slice('MULTI_NORMAL:'.length)) as string[];
  assert.equal(events.at(-1), 'exit:0:1:1:1:true');
});




