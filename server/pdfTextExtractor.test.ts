import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type {Worker} from 'node:worker_threads';
import {PDFDocument, PDFName, PDFNumber, PDFString} from '@cantoo/pdf-lib';
import sharp from 'sharp';
import {
  PdfExtractionService,
  type PdfExtractionServiceOptions,
} from './pdfExtractionService.ts';
import {extractPdfText, PdfExtractionError} from './pdfTextExtractor.ts';
import {TempDocumentStore} from './tempDocumentStore.ts';
import {MAX_PDF_PAGES} from './validationErrors.ts';

function toUtf16BeHex(text: string): string {
  let hex = '<';
  for (let i = 0; i < text.length; i += 1) {
    hex += text.charCodeAt(i).toString(16).padStart(4, '0');
  }
  return `${hex}>`;
}

interface SyntheticPageSpec {
  lines?: string[];
  blank?: boolean;
  includePngImage?: boolean;
}

/**
 * Builds an in-memory PDF with a Type0 Identity-H font + ToUnicode CMap so
 * both English ASCII (0x0020..0x007E) and Hindi Devanagari (0x0900..0x097F)
 * code points round-trip deterministically through PDF.js without extra font dependencies.
 */
async function createSyntheticUnicodePdf(
  pagesSpec: readonly SyntheticPageSpec[],
  options: {includeJavaScriptAction?: boolean} = {},
): Promise<Buffer> {
  const doc = await PDFDocument.create();

  const cmap = [
    '/CIDInit /ProcSet findresource begin',
    '12 dict begin',
    'begincmap',
    '/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def',
    '/CMapName /Adobe-Identity-UCS def',
    '/CMapType 2 def',
    '1 begincodespacerange',
    '<0000> <FFFF>',
    'endcodespacerange',
    '2 beginbfrange',
    '<0020> <007E> <0020>',
    '<0900> <097F> <0900>',
    'endbfrange',
    'endcmap',
    'CMapName currentdict /CMap defineresource pop',
    'end',
    'end',
  ].join('\n');

  const toUnicodeRef = doc.context.register(doc.context.flateStream(cmap));
  const cidFontRef = doc.context.register(
    doc.context.obj({
      Type: PDFName.of('Font'),
      Subtype: PDFName.of('CIDFontType2'),
      BaseFont: PDFName.of('SyntheticUnicodeFont'),
      CIDSystemInfo: doc.context.obj({
        Registry: PDFString.of('Adobe'),
        Ordering: PDFString.of('Identity'),
        Supplement: PDFNumber.of(0),
      }),
      DW: PDFNumber.of(500),
    }),
  );
  const type0FontRef = doc.context.register(
    doc.context.obj({
      Type: PDFName.of('Font'),
      Subtype: PDFName.of('Type0'),
      BaseFont: PDFName.of('SyntheticUnicodeFont'),
      Encoding: PDFName.of('Identity-H'),
      DescendantFonts: doc.context.obj([cidFontRef]),
      ToUnicode: toUnicodeRef,
    }),
  );

  let embeddedImage: Awaited<ReturnType<PDFDocument['embedPng']>> | null = null;
  if (pagesSpec.some((spec) => spec.includePngImage)) {
    const pngBytes = await sharp({
      create: {
        width: 120,
        height: 80,
        channels: 3,
        background: {r: 245, g: 247, b: 250},
      },
    })
      .png()
      .toBuffer();
    embeddedImage = await doc.embedPng(pngBytes);
  }

  for (const spec of pagesSpec) {
    const page = doc.addPage([612, 792]);
    if (spec.blank) {
      continue;
    }

    if (spec.includePngImage && embeddedImage) {
      page.drawImage(embeddedImage, {x: 50, y: 500, width: 120, height: 80});
    }

    if (spec.lines && spec.lines.length > 0) {
      const operators: string[] = [];
      let y = 720;
      for (const line of spec.lines) {
        operators.push(
          `BT\n/FUni 12 Tf\n50 ${y} Td\n${toUtf16BeHex(line)} Tj\nET`,
        );
        y -= 20;
      }

      const contentRef = doc.context.register(
        doc.context.flateStream(operators.join('\n')),
      );
      page.node.set(
        PDFName.of('Resources'),
        doc.context.obj({
          Font: {
            FUni: type0FontRef,
          },
        }),
      );
      page.node.set(PDFName.of('Contents'), contentRef);
    }
  }

  if (options.includeJavaScriptAction) {
    const jsActionRef = doc.context.register(
      doc.context.obj({
        S: PDFName.of('JavaScript'),
        JS: PDFString.of(
          'globalThis.__PDF_JS_EXECUTED__ = true; app.alert("xss");',
        ),
      }),
    );
    doc.catalog.set(PDFName.of('OpenAction'), jsActionRef);
  }

  return Buffer.from(await doc.save());
}

test('extractPdfText extracts exact text from a one-page English PDF while normalizing whitespace and preserving line breaks', async () => {
  const pdfBuffer = await createSyntheticUnicodePdf([
    {
      lines: [
        '  Oakridge   Elementary School Notice  ',
        'Science   Museum   Trip:  Friday, 04 Dec 2026',
        'Please return the signed permission slip by Wednesday.',
      ],
    },
  ]);

  const result = await extractPdfText(pdfBuffer);
  const expectedText =
    'Oakridge Elementary School Notice\n' +
    'Science Museum Trip: Friday, 04 Dec 2026\n' +
    'Please return the signed permission slip by Wednesday.';

  assert.equal(result.pageCount, 1);
  assert.equal(result.status, 'extracted');
  assert.equal(result.fullText, expectedText);
  assert.deepEqual(result.nativeTextPages, [1]);
  assert.deepEqual(result.ocrRequiredPages, []);
  assert.deepEqual(result.blankPages, []);
  assert.equal(result.pages[0]?.text, expectedText);
  assert.equal(result.pages[0]?.classification, 'native_text');
  assert.equal(result.pages[0]?.requiresOcr, false);
});

test('extractPdfText preserves exact Hindi Devanagari Unicode text', async () => {
  const hindiLine1 = 'विद्यालय सूचना: वार्षिक परीक्षा समय-सारणी 2026';
  const hindiLine2 =
    'प्रधानाचार्य महोदय के आदेशानुसार दिनांक 25/11/2026 को विद्यालय बंद रहेगा।';
  const pdfBuffer = await createSyntheticUnicodePdf([
    {
      lines: [hindiLine1, hindiLine2],
    },
  ]);

  const result = await extractPdfText(pdfBuffer);
  const expected = `${hindiLine1}\n${hindiLine2}`;

  assert.equal(result.pageCount, 1);
  assert.equal(result.status, 'extracted');
  assert.equal(result.fullText, expected);
  assert.equal(result.pages[0]?.text, expected);
  assert.equal(result.pages[0]?.requiresOcr, false);
});

test('extractPdfText extracts exact bilingual Hindi-English PDF text', async () => {
  const line1 = 'Notice / सूचना: Parent-Teacher Meeting (अभिभावक-शिक्षक बैठक)';
  const line2 = 'Date / दिनांक: 28 November 2026 at 10:30 AM';
  const line3 = 'कृपया समय पर कक्षा कक्ष संख्या 12 में उपस्थित हों।';

  const pdfBuffer = await createSyntheticUnicodePdf([
    {lines: [line1, line2, line3]},
  ]);

  const result = await extractPdfText(pdfBuffer);
  const expected = `${line1}\n${line2}\n${line3}`;

  assert.equal(result.status, 'extracted');
  assert.equal(result.fullText, expected);
  assert.equal(result.pages[0]?.text, expected);
});

test('extractPdfText extracts multi-page PDF with exact page-specific text', async () => {
  const page1Text = 'Page 1: Winter Uniform Schedule begins Monday.';
  const page2Text = 'Page 2: प्रधानाचार्य सूचना - पुस्तकालय पुस्तक वापसी।';
  const page3Text = 'Page 3: Bus Route B will depart at 2:45 PM.';

  const pdfBuffer = await createSyntheticUnicodePdf([
    {lines: [page1Text]},
    {lines: [page2Text]},
    {lines: [page3Text]},
  ]);

  const result = await extractPdfText(pdfBuffer);

  assert.equal(result.pageCount, 3);
  assert.equal(result.status, 'extracted');
  assert.deepEqual(result.nativeTextPages, [1, 2, 3]);
  assert.equal(result.pages[0]?.pageNumber, 1);
  assert.equal(result.pages[0]?.text, page1Text);
  assert.equal(result.pages[1]?.pageNumber, 2);
  assert.equal(result.pages[1]?.text, page2Text);
  assert.equal(result.pages[2]?.pageNumber, 3);
  assert.equal(result.pages[2]?.text, page3Text);
  assert.equal(result.fullText, `${page1Text}\n\n${page2Text}\n\n${page3Text}`);
});

test('extractPdfText classifies image-only PDFs as requiring OCR and supports mixed PDFs', async () => {
  const imageOnlyPdf = await createSyntheticUnicodePdf([{includePngImage: true}]);
  const imageOnlyResult = await extractPdfText(imageOnlyPdf);

  assert.equal(imageOnlyResult.pageCount, 1);
  assert.equal(imageOnlyResult.status, 'ocr_required');
  assert.equal(imageOnlyResult.fullText, '');
  assert.deepEqual(imageOnlyResult.nativeTextPages, []);
  assert.deepEqual(imageOnlyResult.ocrRequiredPages, [1]);
  assert.equal(imageOnlyResult.pages[0]?.classification, 'requires_ocr');
  assert.equal(imageOnlyResult.pages[0]?.requiresOcr, true);
  assert.equal(imageOnlyResult.pages[0]?.hasImages, true);

  const mixedPdf = await createSyntheticUnicodePdf([
    {lines: ['Page 1: Native digital school circular header and instructions.']},
    {includePngImage: true},
  ]);
  const mixedResult = await extractPdfText(mixedPdf);
  assert.equal(mixedResult.status, 'partial_ocr_required');
  assert.deepEqual(mixedResult.nativeTextPages, [1]);
  assert.deepEqual(mixedResult.ocrRequiredPages, [2]);
});

test('extractPdfText handles blank PDF pages cleanly', async () => {
  const blankPdf = await createSyntheticUnicodePdf([{blank: true}]);
  const result = await extractPdfText(blankPdf);

  assert.equal(result.pageCount, 1);
  assert.equal(result.status, 'empty');
  assert.equal(result.fullText, '');
  assert.deepEqual(result.blankPages, [1]);
  assert.deepEqual(result.ocrRequiredPages, []);
  assert.equal(result.pages[0]?.classification, 'blank');
  assert.equal(result.pages[0]?.requiresOcr, false);
  assert.equal(result.pages[0]?.text, '');
});

test('extractPdfText enforces 30-page limit, rejects malformed/encrypted PDFs without stack leaks, and never executes PDF JS', async () => {
  // 31-page PDF rejected
  const overLimitPdf = await createSyntheticUnicodePdf(
    Array.from({length: MAX_PDF_PAGES + 1}, (_, idx) => ({
      lines: [`Notice page ${idx + 1} content line.`],
    })),
  );
  await assert.rejects(
    () => extractPdfText(overLimitPdf),
    (err: unknown) =>
      err instanceof PdfExtractionError &&
      err.code === 'PAGE_LIMIT_EXCEEDED' &&
      err.statusCode === 413,
  );

  // Malformed PDF rejected cleanly without stack trace or raw content leaks
  const malformedBytes = Buffer.from(
    '%PDF-1.7\nSECRET_RAW_PAYLOAD\nstartxref\n999999\n%%EOF\n',
  );
  await assert.rejects(
    () => extractPdfText(malformedBytes),
    (err: unknown) =>
      err instanceof PdfExtractionError &&
      err.code === 'MALFORMED_PDF' &&
      err.statusCode === 400 &&
      !err.message.includes('SECRET_RAW_PAYLOAD') &&
      !err.message.includes('node_modules'),
  );

  // Truncated PDF rejected cleanly
  const validPdf = await createSyntheticUnicodePdf([
    {lines: ['Valid notice content line for truncation test.']},
  ]);
  await assert.rejects(
    () => extractPdfText(validPdf.subarray(0, Math.floor(validPdf.length * 0.5))),
    (err: unknown) =>
      err instanceof PdfExtractionError &&
      err.code === 'MALFORMED_PDF' &&
      err.statusCode === 400,
  );

  // Encrypted PDF rejected cleanly
  const encryptedDoc = await PDFDocument.create();
  encryptedDoc.addPage([612, 792]).drawText('Secret circular', {x: 50, y: 720});
  await encryptedDoc.encrypt({
    userPassword: 'user-pass',
    ownerPassword: 'owner-pass',
  });
  const encryptedBytes = Buffer.from(await encryptedDoc.save());
  await assert.rejects(
    () => extractPdfText(encryptedBytes),
    (err: unknown) =>
      err instanceof PdfExtractionError &&
      err.code === 'ENCRYPTED_PDF' &&
      err.statusCode === 400,
  );

  // PDF with /OpenAction JavaScript extracts text safely without evaluating JS
  const jsPdf = await createSyntheticUnicodePdf(
    [{lines: ['School Picnic Circular: Bring water bottle and cap.']}],
    {includeJavaScriptAction: true},
  );
  const jsResult = await extractPdfText(jsPdf);
  assert.equal(
    jsResult.fullText,
    'School Picnic Circular: Bring water bottle and cap.',
  );
  assert.equal(
    (globalThis as Record<string, unknown>).__PDF_JS_EXECUTED__,
    undefined,
  );
});

test('PdfExtractionService runs in isolated workers, keeps original buffer in memory without disk writes, enforces timeouts, and handles expired/missing documents', async () => {
  let nowMs = 1_700_000_000_000;
  const prevTmpDir = process.env.TMPDIR;
  const scopedTmpDir = fs.mkdtempSync(
    path.join(os.tmpdir(), 'noticelens-pdf-tmp-'),
  );
  process.env.TMPDIR = scopedTmpDir;

  const tempStore = new TempDocumentStore({
    ttlMs: 1_000,
    cleanupIntervalMs: 0,
    now: () => nowMs,
  });
  const service = new PdfExtractionService({
    maxConcurrentExtractions: 2,
    timeoutMs: 10_000,
  });

  const beforeCwd = new Set(fs.readdirSync(process.cwd()));

  try {
    const pdfBytes = await createSyntheticUnicodePdf([
      {lines: ['Worker extraction notice: Parent meeting at 9:00 AM.']},
      {lines: ['प्रधानाचार्य: कृपया पहचान पत्र साथ लाएं।']},
    ]);
    const originalCopy = Buffer.from(pdfBytes);

    const stored = tempStore.save({
      fileType: 'pdf',
      mimeType: 'application/pdf',
      buffer: pdfBytes,
      takeOwnership: true,
    });

    const result = await service.extractFromTempStore(tempStore, stored.id);
    assert.equal(result.pageCount, 2);
    assert.equal(result.status, 'extracted');
    assert.equal(
      result.pages[0]?.text,
      'Worker extraction notice: Parent meeting at 9:00 AM.',
    );
    assert.equal(
      result.pages[1]?.text,
      'प्रधानाचार्य: कृपया पहचान पत्र साथ लाएं।',
    );

    // Original buffer remains intact in TempDocumentStore for downstream OCR
    const retained = tempStore.getInternal(stored.id);
    assert.ok(retained);
    assert.equal(Buffer.compare(retained.buffer, originalCopy), 0);

    // Non-PDF stored document rejected cleanly
    const pngBuffer = await sharp({
      create: {
        width: 32,
        height: 32,
        channels: 3,
        background: {r: 255, g: 255, b: 255},
      },
    })
      .png()
      .toBuffer();
    const storedPng = tempStore.save({
      fileType: 'png',
      mimeType: 'image/png',
      buffer: pngBuffer,
      takeOwnership: true,
    });
    await assert.rejects(
      () => service.extractFromTempStore(tempStore, storedPng.id),
      (err: unknown) =>
        err instanceof PdfExtractionError &&
        err.code === 'UNSUPPORTED_DOCUMENT_TYPE' &&
        err.statusCode === 400,
    );

    // Missing document rejected cleanly
    await assert.rejects(
      () => service.extractFromTempStore(tempStore, 'doc_nonexistent_id'),
      (err: unknown) =>
        err instanceof PdfExtractionError &&
        err.code === 'DOCUMENT_NOT_FOUND' &&
        err.statusCode === 404,
    );

    // Expired document rejected cleanly
    nowMs += 2_000;
    await assert.rejects(
      () => service.extractFromTempStore(tempStore, stored.id),
      (err: unknown) =>
        err instanceof PdfExtractionError &&
        err.code === 'DOCUMENT_NOT_FOUND' &&
        err.statusCode === 404,
    );

    assert.deepEqual(fs.readdirSync(process.cwd()), Array.from(beforeCwd));
    assert.deepEqual(
      fs.readdirSync(scopedTmpDir).filter((entry) => !entry.startsWith('tsx-')),
      [],
    );
    assert.equal(
      fs.existsSync(path.resolve(process.cwd(), 'server', 'uploads')),
      false,
    );
  } finally {
    await service.dispose();
    tempStore.dispose();
    if (prevTmpDir === undefined) {
      delete process.env.TMPDIR;
    } else {
      process.env.TMPDIR = prevTmpDir;
    }
    fs.rmSync(scopedTmpDir, {recursive: true, force: true});
  }
});

test('PdfExtractionService terminates stalled worker loops promptly on timeout', async () => {
  const stalledWorkerUrl = new URL(
    `data:text/javascript,${encodeURIComponent(
      `import { parentPort } from 'node:worker_threads';
       parentPort.on('message', () => {
         while (true) {}
       });`,
    )}`,
  );

  const service = new PdfExtractionService({
    maxConcurrentExtractions: 1,
    timeoutMs: 80,
    workerScriptUrl: stalledWorkerUrl,
  });

  const startedAt = Date.now();
  try {
    await assert.rejects(
      () => service.extractFromBuffer(Buffer.from('%PDF-1.7\n')),
      (err: unknown) =>
        err instanceof PdfExtractionError &&
        err.code === 'EXTRACTION_TIMEOUT' &&
        err.statusCode === 413,
    );
    const elapsed = Date.now() - startedAt;
    assert.ok(elapsed < 2000, `Expected prompt timeout, took ${elapsed}ms`);
    assert.equal(service.getStats().active, 0);
  } finally {
    await service.dispose();
  }
});

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return {promise, resolve, reject};
}

type InstrumentedTerminateMode =
  | 'default'
  | 'rejectWithoutExit'
  | 'syncThrowWithoutExit'
  | 'resolveEarlyWithoutExit'
  | 'neverSettle';

class InstrumentedPdfExtractionService extends PdfExtractionService {
  public createCount = 0;
  public terminateCalls = 0;
  public terminateHold: Promise<void> | null = null;
  public terminateError: Error | null = null;
  public terminateMode: InstrumentedTerminateMode = 'default';
  public onTerminateStart?: () => void;
  public onWorkerCreated?: (worker: Worker) => void;
  public workers: Worker[] = [];
  public origTerminateByWorker = new WeakMap<Worker, () => Promise<number>>();

  constructor(options: PdfExtractionServiceOptions = {}) {
    super(options);
  }

  protected override createWorker(): Worker {
    this.createCount += 1;
    const worker = super.createWorker();
    const origTerminate = worker.terminate.bind(worker);
    this.origTerminateByWorker.set(worker, origTerminate);

    const wrappedTerminate = () => {
      this.terminateCalls += 1;
      this.onTerminateStart?.();

      if (this.terminateMode === 'syncThrowWithoutExit') {
        throw (
          this.terminateError ?? new Error('Simulated sync terminate throw')
        );
      }
      if (this.terminateMode === 'rejectWithoutExit') {
        return Promise.reject(
          this.terminateError ??
            new Error('Simulated async terminate rejection'),
        );
      }
      if (this.terminateMode === 'resolveEarlyWithoutExit') {
        return Promise.resolve(0);
      }
      if (this.terminateMode === 'neverSettle') {
        return new Promise<number>(() => {});
      }

      return (async () => {
        if (this.terminateHold) {
          const keepLoopAlive = setTimeout(() => {}, 10_000);
          try {
            await this.terminateHold;
          } finally {
            clearTimeout(keepLoopAlive);
          }
        }
        if (this.terminateError) {
          await origTerminate().catch(() => {});
          throw this.terminateError;
        }
        return origTerminate();
      })();
    };

    worker.terminate = wrappedTerminate;
    this.workers.push(worker);
    this.onWorkerCreated?.(worker);
    return worker;
  }
}

test('PdfExtractionService lifecycle: keeps slot active until worker.terminate() settles on abort, timeout, and worker crash/exit', async () => {
  // 1. Abort barrier test
  {
    const messageReceived = createDeferred<void>();
    const hangingWorkerUrl = new URL(
      `data:text/javascript,${encodeURIComponent(
        `import { parentPort } from 'node:worker_threads';
         parentPort.on('message', () => {
           parentPort.postMessage({ id: -1, ready: true });
         });`,
      )}`,
    );
    const service = new InstrumentedPdfExtractionService({
      maxConcurrentExtractions: 1,
      timeoutMs: 10_000,
      workerScriptUrl: hangingWorkerUrl,
    });
    const terminateGate = createDeferred<void>();
    const terminateStarted = createDeferred<void>();
    service.terminateHold = terminateGate.promise;
    service.onTerminateStart = () => terminateStarted.resolve();
    service.onWorkerCreated = (worker) => {
      worker.on('message', (msg: {id: number; ready?: boolean}) => {
        if (msg?.ready) {
          messageReceived.resolve();
        }
      });
    };

    try {
      const ac = new AbortController();
      let settled = false;
      const runPromise = service
        .extractFromBuffer(Buffer.from('%PDF-1.7\n'), {signal: ac.signal})
        .finally(() => {
          settled = true;
        });

      await messageReceived.promise;
      assert.equal(service.getStats().active, 1);

      ac.abort();
      await terminateStarted.promise;

      // Active slot MUST stay occupied while termination is still pending
      assert.equal(settled, false);
      assert.equal(service.getStats().active, 1);
      assert.equal(service.terminateCalls, 1);
      await assert.rejects(
        () => service.extractFromBuffer(Buffer.from('%PDF-1.7\n')),
        (err: unknown) =>
          err instanceof PdfExtractionError &&
          err.code === 'EXTRACTION_CAPACITY_UNAVAILABLE' &&
          err.statusCode === 503,
      );

      terminateGate.resolve();
      await assert.rejects(
        () => runPromise,
        (err: unknown) =>
          err instanceof PdfExtractionError &&
          err.code === 'EXTRACTION_ABORTED' &&
          err.statusCode === 400,
      );
      assert.equal(service.getStats().active, 0);
      assert.equal(service.terminateCalls, 1);
    } finally {
      service.terminateHold = null;
      await service.dispose();
    }
  }

  // 2. Timeout barrier test
  {
    const stalledWorkerUrl = new URL(
      `data:text/javascript,${encodeURIComponent(
        `import { parentPort } from 'node:worker_threads';
         parentPort.on('message', () => {
           // stay idle in worker without replying until timeout fires
         });`,
      )}`,
    );
    const service = new InstrumentedPdfExtractionService({
      maxConcurrentExtractions: 1,
      timeoutMs: 40,
      workerScriptUrl: stalledWorkerUrl,
    });
    const terminateGate = createDeferred<void>();
    const terminateStarted = createDeferred<void>();
    service.terminateHold = terminateGate.promise;
    service.onTerminateStart = () => terminateStarted.resolve();

    try {
      let settled = false;
      const runPromise = service
        .extractFromBuffer(Buffer.from('%PDF-1.7\n'))
        .finally(() => {
          settled = true;
        });

      await terminateStarted.promise;
      assert.equal(settled, false);
      assert.equal(service.getStats().active, 1);
      assert.equal(service.terminateCalls, 1);
      await assert.rejects(
        () => service.extractFromBuffer(Buffer.from('%PDF-1.7\n')),
        (err: unknown) =>
          err instanceof PdfExtractionError &&
          err.code === 'EXTRACTION_CAPACITY_UNAVAILABLE',
      );

      terminateGate.resolve();
      await assert.rejects(
        () => runPromise,
        (err: unknown) =>
          err instanceof PdfExtractionError &&
          err.code === 'EXTRACTION_TIMEOUT' &&
          err.statusCode === 413,
      );
      assert.equal(service.getStats().active, 0);
      assert.equal(service.terminateCalls, 1);
    } finally {
      service.terminateHold = null;
      await service.dispose();
    }
  }

  // 3. Unexpected worker crash/exit: once real worker exit occurs, cleanup completes promptly even if terminate() settles later or rejects
  {
    const crashingWorkerUrl = new URL(
      `data:text/javascript,${encodeURIComponent(
        `import { parentPort } from 'node:worker_threads';
         parentPort.on('message', () => {
           process.exit(2);
         });`,
      )}`,
    );
    const service = new InstrumentedPdfExtractionService({
      maxConcurrentExtractions: 1,
      timeoutMs: 5_000,
      workerScriptUrl: crashingWorkerUrl,
    });
    const terminateGate = createDeferred<void>();
    const terminateStarted = createDeferred<void>();
    service.terminateHold = terminateGate.promise;
    service.onTerminateStart = () => terminateStarted.resolve();

    try {
      const runPromise = service.extractFromBuffer(Buffer.from('%PDF-1.7\n'));

      await terminateStarted.promise;
      await assert.rejects(
        () => runPromise,
        (err: unknown) =>
          err instanceof PdfExtractionError &&
          err.code === 'INTERNAL_EXTRACTION_ERROR' &&
          err.statusCode === 500,
      );
      assert.equal(service.terminateCalls, 1);
      assert.equal(service.getStats().active, 0);
      assert.equal(service.getStats().idle, 0);

      // Late rejection of the still-pending terminate() call after exit must not crash or reject unhandled
      terminateGate.reject(new Error('Late terminate failure after worker exit'));
      await new Promise((r) => setTimeout(r, 20));
    } finally {
      service.terminateHold = null;
      await service.dispose();
    }
  }
});

test('PdfExtractionService dispose(): idempotent concurrent calls await active/idle termination, reject new work, and survive termination rejection', async () => {
  const tempStore = new TempDocumentStore({cleanupIntervalMs: 0});
  const pdfBytes = await createSyntheticUnicodePdf([
    {lines: ['School circular line for dispose and pool tests.']},
  ]);
  const stored = tempStore.save({
    fileType: 'pdf',
    mimeType: 'application/pdf',
    buffer: pdfBytes,
  });

  // 1. Concurrent & repeated dispose() during active extraction + new attempt while disposing
  {
    const messageReceived = createDeferred<void>();
    const silentWorkerUrl = new URL(
      `data:text/javascript,${encodeURIComponent(
        `import { parentPort } from 'node:worker_threads';
         parentPort.on('message', () => {
           parentPort.postMessage({ id: -1, ready: true });
         });`,
      )}`,
    );
    const service = new InstrumentedPdfExtractionService({
      maxConcurrentExtractions: 1,
      timeoutMs: 10_000,
      workerScriptUrl: silentWorkerUrl,
    });
    const terminateGate = createDeferred<void>();
    const terminateStarted = createDeferred<void>();
    service.terminateHold = terminateGate.promise;
    service.onTerminateStart = () => terminateStarted.resolve();
    service.onWorkerCreated = (worker) => {
      worker.on('message', (msg: {ready?: boolean}) => {
        if (msg?.ready) {
          messageReceived.resolve();
        }
      });
    };

    const activePromise = service.extractFromTempStore(tempStore, stored.id);
    await messageReceived.promise;

    let dispose1Resolved = false;
    let dispose2Resolved = false;
    const disposeP1 = service.dispose().then(() => {
      dispose1Resolved = true;
    });
    const disposeP2 = service.dispose().then(() => {
      dispose2Resolved = true;
    });

    assert.equal(service.isDisposed(), true);
    await terminateStarted.promise;

    // Neither dispose() call may resolve until worker.terminate() settles
    await Promise.resolve();
    assert.equal(dispose1Resolved, false);
    assert.equal(dispose2Resolved, false);
    assert.equal(service.terminateCalls, 1);

    // New attempts immediately after disposal begins return 503 EXTRACTION_SERVICE_DISPOSED
    await assert.rejects(
      () => service.extractFromBuffer(pdfBytes),
      (err: unknown) =>
        err instanceof PdfExtractionError &&
        err.code === 'EXTRACTION_SERVICE_DISPOSED' &&
        err.statusCode === 503,
    );
    await assert.rejects(
      () => service.extractFromTempStore(tempStore, stored.id),
      (err: unknown) =>
        err instanceof PdfExtractionError &&
        err.code === 'EXTRACTION_SERVICE_DISPOSED' &&
        err.statusCode === 503,
    );

    terminateGate.resolve();
    await Promise.all([disposeP1, disposeP2]);
    assert.equal(dispose1Resolved, true);
    assert.equal(dispose2Resolved, true);

    await assert.rejects(
      () => activePromise,
      (err: unknown) =>
        err instanceof PdfExtractionError &&
        err.code === 'EXTRACTION_SERVICE_DISPOSED' &&
        err.statusCode === 503,
    );
    assert.equal(service.getStats().active, 0);
    assert.equal(service.getStats().idle, 0);

    // Repeated dispose() after completion resolves cleanly without re-terminating
    await service.dispose();
    assert.equal(service.terminateCalls, 1);
  }

  // 2. Dispose with idle pooled workers awaits all idle worker terminations
  {
    const service = new InstrumentedPdfExtractionService({
      maxConcurrentExtractions: 2,
      timeoutMs: 10_000,
    });
    const [r1, r2] = await Promise.all([
      service.extractFromBuffer(pdfBytes),
      service.extractFromBuffer(pdfBytes),
    ]);
    assert.equal(r1.status, 'extracted');
    assert.equal(r2.status, 'extracted');
    assert.equal(service.createCount, 2);
    assert.equal(service.getStats().idle, 2);

    const idleTerminateGate = createDeferred<void>();
    service.terminateHold = idleTerminateGate.promise;
    let disposeDone = false;
    const disposePromise = service.dispose().then(() => {
      disposeDone = true;
    });

    await Promise.resolve();
    assert.equal(disposeDone, false);
    assert.equal(service.terminateCalls, 2);

    idleTerminateGate.resolve();
    await disposePromise;
    assert.equal(disposeDone, true);
    assert.equal(service.getStats().active, 0);
    assert.equal(service.getStats().idle, 0);
  }

  // 3. Termination rejection does not leak unhandled rejections or leave tasks/workers tracked
  {
    const messageReceived = createDeferred<void>();
    const silentWorkerUrl = new URL(
      `data:text/javascript,${encodeURIComponent(
        `import { parentPort } from 'node:worker_threads';
         parentPort.on('message', () => {
           parentPort.postMessage({ id: -1, ready: true });
         });`,
      )}`,
    );
    const service = new InstrumentedPdfExtractionService({
      maxConcurrentExtractions: 1,
      timeoutMs: 10_000,
      workerScriptUrl: silentWorkerUrl,
    });
    service.terminateError = new Error('Simulated worker.terminate() failure');
    service.onWorkerCreated = (worker) => {
      worker.on('message', (msg: {ready?: boolean}) => {
        if (msg?.ready) {
          messageReceived.resolve();
        }
      });
    };

    const ac = new AbortController();
    const abortedRun = service.extractFromBuffer(pdfBytes, {signal: ac.signal});
    await messageReceived.promise;
    ac.abort();

    await assert.rejects(
      () => abortedRun,
      (err: unknown) =>
        err instanceof PdfExtractionError &&
        err.code === 'EXTRACTION_ABORTED',
    );
    assert.equal(service.getStats().active, 0);
    assert.equal(service.getStats().idle, 0);
    await service.dispose();
  }

  // 4. Healthy pooled workers are reused across extractions; dead idle workers are skipped
  {
    const service = new InstrumentedPdfExtractionService({
      maxConcurrentExtractions: 1,
      timeoutMs: 10_000,
    });
    try {
      const first = await service.extractFromBuffer(pdfBytes);
      assert.equal(first.status, 'extracted');
      assert.equal(service.createCount, 1);
      assert.equal(service.getStats().idle, 1);

      const second = await service.extractFromBuffer(pdfBytes);
      assert.equal(second.status, 'extracted');
      assert.equal(service.createCount, 1);
      assert.equal(service.getStats().idle, 1);

      // Kill the idle worker externally and await its exit -> pool evicts it automatically
      const idleExited = createDeferred<void>();
      const idleWorker = service.workers[0];
      idleWorker.once('exit', () => idleExited.resolve());
      service.terminateError = null;
      await idleWorker.terminate();
      await idleExited.promise;
      assert.equal(service.getStats().idle, 0);

      // Next extraction spawns a healthy replacement worker cleanly
      const third = await service.extractFromBuffer(pdfBytes);
      assert.equal(third.status, 'extracted');
      assert.equal(service.createCount, 2);
      assert.equal(service.getStats().active, 0);
    } finally {
      await service.dispose();
    }
  }

  tempStore.dispose();
});

test('PdfExtractionService termination failure safety: rejects, sync throws, early resolve, delayed exit, and never-settling terminate with real Workers', async () => {
  const unhandledRejections: unknown[] = [];
  const onUnhandledRejection = (reason: unknown) => {
    unhandledRejections.push(reason);
  };
  process.on('unhandledRejection', onUnhandledRejection);

  // Real Node.js worker that signals readiness, exits cleanly only on 'exit-now',
  // or returns a valid result on { id, succeed: true }.
  const controllableWorkerUrl = new URL(
    `data:text/javascript,${encodeURIComponent(
      `import { parentPort } from 'node:worker_threads';
       parentPort.on('message', (msg) => {
         if (msg === 'exit-now') {
           process.exit(0);
         }
         if (msg && typeof msg === 'object' && typeof msg.id === 'number') {
           parentPort.postMessage({ id: -1, ready: true });
         }
       });`,
    )}`,
  );

  try {
    // 1. terminate() rejects while real worker remains alive -> holds slot & blocks 2nd extraction & holds dispose() until real exit
    {
      const ready = createDeferred<void>();
      const terminateCalled = createDeferred<void>();
      const service = new InstrumentedPdfExtractionService({
        maxConcurrentExtractions: 1,
        timeoutMs: 10_000,
        workerScriptUrl: controllableWorkerUrl,
      });
      service.terminateMode = 'rejectWithoutExit';
      service.onTerminateStart = () => terminateCalled.resolve();
      service.onWorkerCreated = (worker) => {
        worker.on('message', (msg: {ready?: boolean}) => {
          if (msg?.ready) ready.resolve();
        });
      };

      const ac = new AbortController();
      let settled = false;
      const runPromise = service
        .extractFromBuffer(Buffer.from('%PDF-1.7\n'), {signal: ac.signal})
        .finally(() => {
          settled = true;
        });

      await ready.promise;
      const worker = service.workers[0];
      assert.notEqual(worker.threadId, -1);

      ac.abort();
      await terminateCalled.promise;
      await new Promise((r) => setTimeout(r, 30));

      // Worker is STILL alive -> slot MUST stay held and cannot be reused
      assert.equal(settled, false);
      assert.notEqual(worker.threadId, -1);
      assert.equal(service.getStats().active, 1);
      await assert.rejects(
        () => service.extractFromBuffer(Buffer.from('%PDF-1.7\n')),
        (err: unknown) =>
          err instanceof PdfExtractionError &&
          err.code === 'EXTRACTION_CAPACITY_UNAVAILABLE' &&
          err.statusCode === 503,
      );

      let disposeResolved = false;
      const disposePromise = service.dispose().then(() => {
        disposeResolved = true;
      });
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(disposeResolved, false);

      // Now let the real worker exit on its own -> slot & dispose settle cleanly
      worker.postMessage('exit-now');
      await disposePromise;
      assert.equal(disposeResolved, true);
      assert.equal(worker.threadId, -1);
      assert.equal(service.getStats().active, 0);
      await assert.rejects(
        () => runPromise,
        (err: unknown) =>
          err instanceof PdfExtractionError &&
          err.code === 'EXTRACTION_ABORTED' &&
          err.statusCode === 400,
      );
    }

    // 2. terminate() throws synchronously while real worker remains alive, then recovers after delayed exit so a new extraction succeeds
    {
      const ready = createDeferred<void>();
      const terminateCalled = createDeferred<void>();
      const service = new InstrumentedPdfExtractionService({
        maxConcurrentExtractions: 1,
        timeoutMs: 300,
        workerScriptUrl: controllableWorkerUrl,
      });
      service.terminateMode = 'syncThrowWithoutExit';
      service.onTerminateStart = () => terminateCalled.resolve();
      service.onWorkerCreated = (worker) => {
        worker.on('message', (msg: {ready?: boolean}) => {
          if (msg?.ready) ready.resolve();
        });
      };

      let settled = false;
      const timedOutRun = service
        .extractFromBuffer(Buffer.from('%PDF-1.7\n'))
        .finally(() => {
          settled = true;
        });

      await ready.promise;
      await terminateCalled.promise;
      await new Promise((r) => setTimeout(r, 30));

      const firstWorker = service.workers[0];
      assert.equal(settled, false);
      assert.notEqual(firstWorker.threadId, -1);
      assert.equal(service.getStats().active, 1);

      await assert.rejects(
        () => service.extractFromBuffer(Buffer.from('%PDF-1.7\n')),
        (err: unknown) =>
          err instanceof PdfExtractionError &&
          err.code === 'EXTRACTION_CAPACITY_UNAVAILABLE',
      );

      // Real worker finally exits -> slot frees and next extraction can run
      firstWorker.postMessage('exit-now');
      await assert.rejects(
        () => timedOutRun,
        (err: unknown) =>
          err instanceof PdfExtractionError &&
          err.code === 'EXTRACTION_TIMEOUT' &&
          err.statusCode === 413,
      );
      assert.equal(firstWorker.threadId, -1);
      assert.equal(service.getStats().active, 0);

      // Next extraction on the same service proceeds cleanly (real worker script still stays open until aborted cleanly)
      service.terminateMode = 'default';
      const nextReady = createDeferred<void>();
      service.onWorkerCreated = (w) => {
        w.on('message', (msg: {ready?: boolean}) => {
          if (msg?.ready) nextReady.resolve();
        });
      };
      const ac2 = new AbortController();
      const secondRun = service.extractFromBuffer(Buffer.from('%PDF-1.7\n'), {
        signal: ac2.signal,
        timeoutMs: 10_000,
      });
      await nextReady.promise;
      assert.equal(service.getStats().active, 1);
      ac2.abort();
      await assert.rejects(
        () => secondRun,
        (err: unknown) =>
          err instanceof PdfExtractionError &&
          err.code === 'EXTRACTION_ABORTED',
      );
      assert.equal(service.getStats().active, 0);
      await service.dispose();
    }

    // 3. terminate() resolves early while real worker is still alive -> slot stays occupied until real exit
    {
      const ready = createDeferred<void>();
      const terminateCalled = createDeferred<void>();
      const service = new InstrumentedPdfExtractionService({
        maxConcurrentExtractions: 1,
        timeoutMs: 10_000,
        workerScriptUrl: controllableWorkerUrl,
      });
      service.terminateMode = 'resolveEarlyWithoutExit';
      service.onTerminateStart = () => terminateCalled.resolve();
      service.onWorkerCreated = (worker) => {
        worker.on('message', (msg: {ready?: boolean}) => {
          if (msg?.ready) ready.resolve();
        });
      };

      const ac = new AbortController();
      let settled = false;
      const runPromise = service
        .extractFromBuffer(Buffer.from('%PDF-1.7\n'), {signal: ac.signal})
        .finally(() => {
          settled = true;
        });

      await ready.promise;
      const worker = service.workers[0];
      ac.abort();
      await terminateCalled.promise;
      await new Promise((r) => setTimeout(r, 30));

      // Even though terminate() resolved, real worker has not exited yet!
      assert.equal(settled, false);
      assert.notEqual(worker.threadId, -1);
      assert.equal(service.getStats().active, 1);
      await assert.rejects(
        () => service.extractFromBuffer(Buffer.from('%PDF-1.7\n')),
        (err: unknown) =>
          err instanceof PdfExtractionError &&
          err.code === 'EXTRACTION_CAPACITY_UNAVAILABLE',
      );

      worker.postMessage('exit-now');
      await assert.rejects(
        () => runPromise,
        (err: unknown) =>
          err instanceof PdfExtractionError &&
          err.code === 'EXTRACTION_ABORTED',
      );
      assert.equal(worker.threadId, -1);
      assert.equal(service.getStats().active, 0);
      await service.dispose();
    }

    // 4. Delayed exit releases only the affected slot (exactly once) in a 2-slot service
    {
      const ready1 = createDeferred<void>();
      const ready2 = createDeferred<void>();
      const service = new InstrumentedPdfExtractionService({
        maxConcurrentExtractions: 2,
        timeoutMs: 10_000,
        workerScriptUrl: controllableWorkerUrl,
      });
      let createdIdx = 0;
      service.onWorkerCreated = (worker) => {
        const idx = createdIdx++;
        if (idx === 0) {
          worker.terminate = () => Promise.reject(new Error('slot-1 fail'));
          worker.on('message', (msg: {ready?: boolean}) => {
            if (msg?.ready) ready1.resolve();
          });
        } else {
          worker.on('message', (msg: {ready?: boolean}) => {
            if (msg?.ready) ready2.resolve();
          });
        }
      };

      const ac1 = new AbortController();
      const ac2 = new AbortController();
      const p1 = service.extractFromBuffer(Buffer.from('%PDF-1.7\n'), {
        signal: ac1.signal,
      });
      const p2 = service.extractFromBuffer(Buffer.from('%PDF-1.7\n'), {
        signal: ac2.signal,
      });

      await Promise.all([ready1.promise, ready2.promise]);
      assert.equal(service.getStats().active, 2);

      ac1.abort();
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(service.getStats().active, 2);

      // 3rd request still blocked at capacity
      await assert.rejects(
        () => service.extractFromBuffer(Buffer.from('%PDF-1.7\n')),
        (err: unknown) =>
          err instanceof PdfExtractionError &&
          err.code === 'EXTRACTION_CAPACITY_UNAVAILABLE',
      );

      // Worker 1 exits -> active drops from 2 to 1 (exactly once), worker 2 still active
      service.workers[0].postMessage('exit-now');
      await assert.rejects(
        () => p1,
        (err: unknown) =>
          err instanceof PdfExtractionError &&
          err.code === 'EXTRACTION_ABORTED',
      );
      assert.equal(service.getStats().active, 1);

      ac2.abort();
      await assert.rejects(
        () => p2,
        (err: unknown) =>
          err instanceof PdfExtractionError &&
          err.code === 'EXTRACTION_ABORTED',
      );
      assert.equal(service.getStats().active, 0);
      await service.dispose();
    }

    // 5. Already-exited real worker is handled promptly even if terminate() rejects
    {
      const selfExitingWorkerUrl = new URL(
        `data:text/javascript,${encodeURIComponent(
          `import { parentPort } from 'node:worker_threads';
           parentPort.on('message', () => {
             process.exit(0);
           });`,
        )}`,
      );
      const service = new InstrumentedPdfExtractionService({
        maxConcurrentExtractions: 1,
        timeoutMs: 10_000,
        workerScriptUrl: selfExitingWorkerUrl,
      });
      service.terminateMode = 'rejectWithoutExit';

      const started = Date.now();
      await assert.rejects(
        () => service.extractFromBuffer(Buffer.from('%PDF-1.7\n')),
        (err: unknown) =>
          err instanceof PdfExtractionError &&
          err.code === 'INTERNAL_EXTRACTION_ERROR' &&
          err.statusCode === 500,
      );
      assert.ok(Date.now() - started < 2_000);
      assert.equal(service.getStats().active, 0);
      assert.equal(service.workers[0].threadId, -1);
      await service.dispose();
    }

    // 6. Concurrent abort, timeout, and dispose calls do not duplicate cleanup and share real exit settlement
    {
      const ready = createDeferred<void>();
      const service = new InstrumentedPdfExtractionService({
        maxConcurrentExtractions: 1,
        timeoutMs: 600,
        workerScriptUrl: controllableWorkerUrl,
      });
      service.terminateMode = 'rejectWithoutExit';
      service.onWorkerCreated = (worker) => {
        worker.on('message', (msg: {ready?: boolean}) => {
          if (msg?.ready) ready.resolve();
        });
      };

      const ac = new AbortController();
      const runPromise = service.extractFromBuffer(Buffer.from('%PDF-1.7\n'), {
        signal: ac.signal,
      });
      await ready.promise;

      let d1Done = false;
      let d2Done = false;
      ac.abort();
      const d1 = service.dispose().then(() => {
        d1Done = true;
      });
      const d2 = service.dispose().then(() => {
        d2Done = true;
      });

      await new Promise((r) => setTimeout(r, 650)); // Wait past timeoutMs (600ms)
      assert.equal(service.terminateCalls, 1);
      assert.equal(service.getStats().active, 1);
      assert.equal(d1Done, false);
      assert.equal(d2Done, false);

      service.workers[0].postMessage('exit-now');
      await Promise.all([d1, d2]);
      assert.equal(d1Done, true);
      assert.equal(d2Done, true);
      assert.equal(service.terminateCalls, 1);
      assert.equal(service.getStats().active, 0);
      await assert.rejects(
        () => runPromise,
        (err: unknown) =>
          err instanceof PdfExtractionError &&
          err.code === 'EXTRACTION_ABORTED',
      );
    }

    // 7a. Never-settling terminate() while worker stays alive retains slot & holds dispose() pending;
    //     once the real worker independently exits, cleanup completes & releases slot exactly once
    {
      const ready1 = createDeferred<void>();
      const ready2 = createDeferred<void>();
      const terminateCalled = createDeferred<void>();
      const service = new InstrumentedPdfExtractionService({
        maxConcurrentExtractions: 2,
        timeoutMs: 10_000,
        workerScriptUrl: controllableWorkerUrl,
      });
      let workerIdx = 0;
      service.onWorkerCreated = (worker) => {
        const idx = workerIdx++;
        if (idx === 0) {
          worker.terminate = () => {
            service.terminateCalls += 1;
            terminateCalled.resolve();
            return new Promise<number>(() => {});
          };
          worker.on('message', (msg: {ready?: boolean}) => {
            if (msg?.ready) ready1.resolve();
          });
        } else {
          worker.on('message', (msg: {ready?: boolean}) => {
            if (msg?.ready) ready2.resolve();
          });
        }
      };

      const ac1 = new AbortController();
      const ac2 = new AbortController();
      let settled1 = false;
      const p1 = service
        .extractFromBuffer(Buffer.from('%PDF-1.7\n'), {signal: ac1.signal})
        .finally(() => {
          settled1 = true;
        });
      const p2 = service.extractFromBuffer(Buffer.from('%PDF-1.7\n'), {
        signal: ac2.signal,
      });

      await Promise.all([ready1.promise, ready2.promise]);
      assert.equal(service.getStats().active, 2);

      ac1.abort();
      await terminateCalled.promise;
      await new Promise((r) => setTimeout(r, 35));

      // Neither termination settled nor worker exited -> slot 1 stays held at capacity 2
      assert.equal(settled1, false);
      assert.notEqual(service.workers[0].threadId, -1);
      assert.equal(service.getStats().active, 2);
      await assert.rejects(
        () => service.extractFromBuffer(Buffer.from('%PDF-1.7\n')),
        (err: unknown) =>
          err instanceof PdfExtractionError &&
          err.code === 'EXTRACTION_CAPACITY_UNAVAILABLE',
      );

      // Worker 1 independently exits even though its terminate() promise NEVER settles ->
      // slot 1 releases exactly once (2 -> 1), while worker 2 remains active
      service.workers[0].postMessage('exit-now');
      await assert.rejects(
        () => p1,
        (err: unknown) =>
          err instanceof PdfExtractionError &&
          err.code === 'EXTRACTION_ABORTED',
      );
      assert.equal(settled1, true);
      assert.equal(service.workers[0].threadId, -1);
      assert.equal(service.getStats().active, 1);

      ac2.abort();
      await assert.rejects(
        () => p2,
        (err: unknown) =>
          err instanceof PdfExtractionError &&
          err.code === 'EXTRACTION_ABORTED',
      );
      assert.equal(service.getStats().active, 0);
      await service.dispose();
    }

    // 7b. Never-settling terminate() AND worker never exits keeps slot occupied & dispose() pending indefinitely
    {
      const ready = createDeferred<void>();
      const terminateCalled = createDeferred<void>();
      const service = new InstrumentedPdfExtractionService({
        maxConcurrentExtractions: 1,
        timeoutMs: 10_000,
        workerScriptUrl: controllableWorkerUrl,
      });
      service.terminateMode = 'neverSettle';
      service.onTerminateStart = () => terminateCalled.resolve();
      service.onWorkerCreated = (worker) => {
        worker.on('message', (msg: {ready?: boolean}) => {
          if (msg?.ready) ready.resolve();
        });
      };

      const ac = new AbortController();
      let settled = false;
      const runPromise = service
        .extractFromBuffer(Buffer.from('%PDF-1.7\n'), {signal: ac.signal})
        .finally(() => {
          settled = true;
        });

      await ready.promise;
      const worker = service.workers[0];
      const origTerminate = service.origTerminateByWorker.get(worker)!;

      try {
        ac.abort();
        await terminateCalled.promise;
        let disposeResolved = false;
        const disposePromise = service.dispose().then(() => {
          disposeResolved = true;
        });
        await new Promise((r) => setTimeout(r, 40));

        assert.equal(settled, false);
        assert.equal(disposeResolved, false);
        assert.notEqual(worker.threadId, -1);
        assert.equal(service.getStats().active, 1);

        // Once the real worker finally exits during cleanup, both settle cleanly
        worker.postMessage('exit-now');
        await disposePromise;
        assert.equal(disposeResolved, true);
        assert.equal(service.getStats().active, 0);
        await assert.rejects(
          () => runPromise,
          (err: unknown) =>
            err instanceof PdfExtractionError &&
            err.code === 'EXTRACTION_ABORTED',
        );
      } finally {
        await origTerminate().catch(() => {});
      }
    }

    // 7c. Exit occurs BEFORE termination promise settles, and a later termination rejection causes zero unhandled rejections
    {
      const ready = createDeferred<void>();
      const terminateGate = createDeferred<number>();
      const terminateStarted = createDeferred<void>();
      const service = new InstrumentedPdfExtractionService({
        maxConcurrentExtractions: 1,
        timeoutMs: 10_000,
        workerScriptUrl: controllableWorkerUrl,
      });
      service.onWorkerCreated = (worker) => {
        worker.terminate = () => {
          terminateStarted.resolve();
          return terminateGate.promise;
        };
        worker.on('message', (msg: {ready?: boolean}) => {
          if (msg?.ready) ready.resolve();
        });
      };

      const ac = new AbortController();
      let settled = false;
      const runPromise = service
        .extractFromBuffer(Buffer.from('%PDF-1.7\n'), {signal: ac.signal})
        .finally(() => {
          settled = true;
        });

      await ready.promise;
      const worker = service.workers[0];
      ac.abort();
      await terminateStarted.promise;

      let disposeResolved = false;
      const disposePromise = service.dispose().then(() => {
        disposeResolved = true;
      });
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(settled, false);
      assert.equal(disposeResolved, false);

      // Worker exits BEFORE terminateGate settles -> cleanup & dispose complete immediately
      worker.postMessage('exit-now');
      await disposePromise;
      await assert.rejects(
        () => runPromise,
        (err: unknown) =>
          err instanceof PdfExtractionError &&
          err.code === 'EXTRACTION_ABORTED',
      );
      assert.equal(settled, true);
      assert.equal(disposeResolved, true);
      assert.equal(worker.threadId, -1);
      assert.equal(service.getStats().active, 0);

      // Now reject terminateGate after exit already completed -> must NOT produce an unhandledRejection
      terminateGate.reject(new Error('Late rejection after worker exited'));
      await new Promise((r) => setTimeout(r, 25));
    }

    // 8. Delayed worker crash ('error' + 'exit') after failed terminate() cleans up safely without crashing process, plus idle worker failure awaits exit in dispose()
    {
      const delayedErrorWorkerUrl = new URL(
        `data:text/javascript,${encodeURIComponent(
          `import { parentPort } from 'node:worker_threads';
           parentPort.on('message', (msg) => {
             if (msg && typeof msg === 'object' && typeof msg.id === 'number') {
               parentPort.postMessage({ id: -1, ready: true });
             } else if (msg === 'crash-later') {
               setTimeout(() => {
                 throw new Error('Delayed uncaught worker error after failed terminate');
               }, 30);
             }
           });`,
        )}`,
      );
      const service = new InstrumentedPdfExtractionService({
        maxConcurrentExtractions: 1,
        timeoutMs: 10_000,
        workerScriptUrl: delayedErrorWorkerUrl,
      });
      const ready = createDeferred<void>();
      const terminateCalled = createDeferred<void>();
      service.terminateMode = 'rejectWithoutExit';
      service.onTerminateStart = () => terminateCalled.resolve();
      service.onWorkerCreated = (worker) => {
        worker.on('message', (msg: {ready?: boolean}) => {
          if (msg?.ready) ready.resolve();
        });
      };

      const ac = new AbortController();
      const runPromise = service.extractFromBuffer(Buffer.from('%PDF-1.7\n'), {
        signal: ac.signal,
      });
      await ready.promise;
      const worker = service.workers[0];

      ac.abort();
      await terminateCalled.promise;
      assert.equal(service.getStats().active, 1);

      // Worker emits an uncaught error 30ms after terminate() failed; containment error listener prevents parent crash and exit cleans slot
      worker.postMessage('crash-later');
      await assert.rejects(
        () => runPromise,
        (err: unknown) =>
          err instanceof PdfExtractionError &&
          err.code === 'EXTRACTION_ABORTED',
      );
      assert.equal(worker.threadId, -1);
      assert.equal(service.getStats().active, 0);
      await service.dispose();
    }

    // 9a. Idle pooled worker whose terminate() rejects while alive keeps dispose() pending until real exit
    {
      const pdfBytes = await createSyntheticUnicodePdf([
        {lines: ['Idle worker termination failure safety test line.']},
      ]);
      const service = new InstrumentedPdfExtractionService({
        maxConcurrentExtractions: 1,
        timeoutMs: 10_000,
      });
      const result = await service.extractFromBuffer(pdfBytes);
      assert.equal(result.status, 'extracted');
      assert.equal(service.getStats().idle, 1);

      const idleWorker = service.workers[0];
      const origTerminate = service.origTerminateByWorker.get(idleWorker)!;
      idleWorker.terminate = () =>
        Promise.reject(new Error('Simulated idle worker terminate failure'));

      let disposeResolved = false;
      const disposePromise = service.dispose().then(() => {
        disposeResolved = true;
      });
      await new Promise((r) => setTimeout(r, 35));
      assert.equal(disposeResolved, false);
      assert.notEqual(idleWorker.threadId, -1);

      await origTerminate();
      await disposePromise;
      assert.equal(disposeResolved, true);
      assert.equal(idleWorker.threadId, -1);
      assert.equal(service.getStats().active, 0);
      assert.equal(service.getStats().idle, 0);
    }

    // 9b. Idle pooled worker whose terminate() never settles completes dispose() once the idle worker independently exits
    {
      const idleSelfExitWorkerUrl = new URL(
        `data:text/javascript,${encodeURIComponent(
          `import { parentPort } from 'node:worker_threads';
           parentPort.on('message', (msg) => {
             if (msg === 'exit-now') {
               process.exit(0);
               return;
             }
             if (msg && typeof msg === 'object' && typeof msg.id === 'number') {
               parentPort.postMessage({
                 id: msg.id,
                 ok: true,
                 result: {
                   status: 'extracted',
                   pageCount: 1,
                   fullText: 'Idle test text',
                   pages: [{
                     pageNumber: 1,
                     text: 'Idle test text',
                     meaningfulCharCount: 12,
                     hasImages: false,
                     classification: 'native_text',
                     requiresOcr: false,
                   }],
                   nativeTextPages: [1],
                   ocrRequiredPages: [],
                   blankPages: [],
                 },
               });
             }
           });`,
        )}`,
      );
      const service = new InstrumentedPdfExtractionService({
        maxConcurrentExtractions: 1,
        timeoutMs: 10_000,
        workerScriptUrl: idleSelfExitWorkerUrl,
      });
      const res = await service.extractFromBuffer(Buffer.from('%PDF-1.7\n'));
      assert.equal(res.status, 'extracted');
      assert.equal(service.getStats().idle, 1);

      const idleWorker = service.workers[0];
      idleWorker.terminate = () => new Promise<number>(() => {});

      let disposeResolved = false;
      const disposePromise = service.dispose().then(() => {
        disposeResolved = true;
      });
      await new Promise((r) => setTimeout(r, 35));
      assert.equal(disposeResolved, false);
      assert.notEqual(idleWorker.threadId, -1);

      idleWorker.postMessage('exit-now');
      await disposePromise;
      assert.equal(disposeResolved, true);
      assert.equal(idleWorker.threadId, -1);
      assert.equal(service.getStats().active, 0);
      assert.equal(service.getStats().idle, 0);
    }

    assert.deepEqual(unhandledRejections, []);
  } finally {
    process.off('unhandledRejection', onUnhandledRejection);
  }
});


