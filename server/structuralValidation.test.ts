import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {PDFDocument} from '@cantoo/pdf-lib';
import sharp from 'sharp';
import {validateImageStructure} from './imageStructureValidator';
import {validatePdfStructure} from './pdfStructureValidator';
import {StructuralValidationService} from './structuralValidation';
import {
  MAX_IMAGE_HEIGHT,
  MAX_IMAGE_PIXELS,
  MAX_IMAGE_WIDTH,
  MAX_PDF_PAGES,
  StructuralValidationError,
  ValidationCapacityError,
  ValidationServiceDisposedError,
  ValidationTimeoutError,
} from './validationErrors';

async function createSyntheticPdf(pageCount: number): Promise<Buffer> {
  const doc = await PDFDocument.create();
  for (let i = 0; i < pageCount; i++) {
    const page = doc.addPage([612, 792]);
    page.drawText(`School Notice Page ${i + 1}`, {x: 50, y: 720, size: 14});
  }
  return Buffer.from(await doc.save());
}

async function createEncryptedSyntheticPdf(): Promise<Buffer> {
  const doc = await PDFDocument.create();
  doc.addPage([612, 792]).drawText('Confidential School Notice', {x: 50, y: 720});
  await doc.encrypt({
    userPassword: 'parent-password',
    ownerPassword: 'school-admin-password',
  });
  return Buffer.from(await doc.save());
}

async function createSyntheticImage(
  format: 'jpeg' | 'png' | 'webp',
  width = 120,
  height = 80,
): Promise<Buffer> {
  const base = sharp({
    create: {
      width,
      height,
      channels: 3,
      background: {r: 245, g: 247, b: 250},
    },
  });
  if (format === 'jpeg') {
    return base.jpeg({quality: 80}).toBuffer();
  }
  if (format === 'png') {
    return base.png().toBuffer();
  }
  return base.webp().toBuffer();
}

test('PDF validator accepts valid 1-page and 30-page synthetic PDFs', async () => {
  const onePage = await createSyntheticPdf(1);
  const onePageResult = await validatePdfStructure(onePage);
  assert.deepEqual(onePageResult, {
    valid: true,
    fileType: 'pdf',
    pageCount: 1,
  });

  const maxPagePdf = await createSyntheticPdf(MAX_PDF_PAGES);
  const maxPageResult = await validatePdfStructure(maxPagePdf);
  assert.deepEqual(maxPageResult, {
    valid: true,
    fileType: 'pdf',
    pageCount: MAX_PDF_PAGES,
  });
});

test('PDF validator rejects truncated and malformed PDFs without leaking stack traces', async () => {
  const valid = await createSyntheticPdf(1);

  // Truncated before %%EOF
  const missingEof = valid.subarray(0, valid.length - 12);
  await assert.rejects(
    () => validatePdfStructure(missingEof),
    (err: unknown) =>
      err instanceof StructuralValidationError &&
      err.statusCode === 400 &&
      err.code === 'MALFORMED_PDF',
  );

  // Truncated mid-document
  const midCut = valid.subarray(0, Math.floor(valid.length * 0.5));
  await assert.rejects(
    () => validatePdfStructure(midCut),
    (err: unknown) =>
      err instanceof StructuralValidationError &&
      err.statusCode === 400 &&
      err.code === 'MALFORMED_PDF',
  );

  // Header-only stub with fake %%EOF
  const stubPdf = Buffer.from(
    '%PDF-1.7\n1 0 obj\n<<>>\nendobj\nstartxref\n0\n%%EOF\n',
  );
  await assert.rejects(
    () => validatePdfStructure(stubPdf),
    (err: unknown) =>
      err instanceof StructuralValidationError &&
      err.statusCode === 400 &&
      err.code === 'MALFORMED_PDF',
  );
});

test('PDF validator rejects encrypted/password-protected PDFs with a clear 400 error', async () => {
  const encrypted = await createEncryptedSyntheticPdf();
  await assert.rejects(
    () => validatePdfStructure(encrypted),
    (err: unknown) =>
      err instanceof StructuralValidationError &&
      err.statusCode === 400 &&
      err.code === 'ENCRYPTED_PDF' &&
      /encrypted|password-protected/i.test(err.message),
  );
});

test('PDF validator rejects PDFs exceeding 30 pages with HTTP 413', async () => {
  const overLimit = await createSyntheticPdf(MAX_PDF_PAGES + 1);
  await assert.rejects(
    () => validatePdfStructure(overLimit),
    (err: unknown) =>
      err instanceof StructuralValidationError &&
      err.statusCode === 413 &&
      err.code === 'PAGE_LIMIT_EXCEEDED',
  );
});

test('Image validator accepts valid JPEG, PNG, and WEBP images and reports dimensions', async () => {
  for (const format of ['jpeg', 'png', 'webp'] as const) {
    const img = await createSyntheticImage(format, 160, 90);
    const result = await validateImageStructure(img, format);
    assert.deepEqual(result, {
      valid: true,
      fileType: format,
      width: 160,
      height: 90,
    });
  }
});

test('Image validator rejects corrupted/truncated images and format mismatches with HTTP 400', async () => {
  for (const format of ['jpeg', 'png', 'webp'] as const) {
    const img = await createSyntheticImage(format, 128, 128);
    const truncated = img.subarray(0, Math.floor(img.length * 0.55));
    await assert.rejects(
      () => validateImageStructure(truncated, format),
      (err: unknown) =>
        err instanceof StructuralValidationError &&
        err.statusCode === 400 &&
        err.code === 'MALFORMED_IMAGE',
    );
  }

  // Valid PNG claiming to be JPEG
  const pngBytes = await createSyntheticImage('png', 64, 64);
  await assert.rejects(
    () => validateImageStructure(pngBytes, 'jpeg'),
    (err: unknown) =>
      err instanceof StructuralValidationError &&
      err.statusCode === 400 &&
      err.code === 'MALFORMED_IMAGE',
  );
});

test('Image validator rejects images exceeding 10,000x10,000 dimensions or 25 megapixels with HTTP 413', async () => {
  // Exceeds width limit (10,001 x 10 = 0.1 MP, still violates 10,000 px max width)
  const widePng = await createSyntheticImage('png', MAX_IMAGE_WIDTH + 1, 10);
  await assert.rejects(
    () => validateImageStructure(widePng, 'png'),
    (err: unknown) =>
      err instanceof StructuralValidationError &&
      err.statusCode === 413 &&
      err.code === 'DIMENSION_LIMIT_EXCEEDED',
  );

  // Exceeds height limit (10 x 10,001)
  const tallPng = await createSyntheticImage('png', 10, MAX_IMAGE_HEIGHT + 1);
  await assert.rejects(
    () => validateImageStructure(tallPng, 'png'),
    (err: unknown) =>
      err instanceof StructuralValidationError &&
      err.statusCode === 413 &&
      err.code === 'DIMENSION_LIMIT_EXCEEDED',
  );

  // Exceeds 25 MP decompression bomb limit (6,000 x 5,000 = 30 MP, each side <= 10,000)
  const bombPng = await createSyntheticImage('png', 6_000, 5_000);
  assert.ok(bombPng.byteLength < 512 * 1024);
  await assert.rejects(
    () => validateImageStructure(bombPng, 'png'),
    (err: unknown) =>
      err instanceof StructuralValidationError &&
      err.statusCode === 413 &&
      err.code === 'PIXEL_LIMIT_EXCEEDED' &&
      MAX_IMAGE_PIXELS === 25_000_000,
  );
});

test('StructuralValidationService validates PDFs and images in isolated workers without writing permanent files', async () => {
  const prevTmpDir = process.env.TMPDIR;
  const scopedTmpDir = fs.mkdtempSync(
    path.join(os.tmpdir(), 'noticelens-sv-tmp-'),
  );
  process.env.TMPDIR = scopedTmpDir;

  const service = new StructuralValidationService({
    maxConcurrentValidations: 2,
    timeoutMs: 5_000,
  });

  const beforeDirEntries = new Set(fs.readdirSync(process.cwd()));

  try {
    const pdf = await createSyntheticPdf(2);
    const pdfMeta = await service.validate({fileType: 'pdf', buffer: pdf});
    assert.deepEqual(pdfMeta, {valid: true, fileType: 'pdf', pageCount: 2});

    const png = await createSyntheticImage('png', 80, 60);
    const pngMeta = await service.validate({fileType: 'png', buffer: png});
    assert.deepEqual(pngMeta, {
      valid: true,
      fileType: 'png',
      width: 80,
      height: 60,
    });

    const afterDirEntries = fs.readdirSync(process.cwd());
    const afterTmpEntries = fs
      .readdirSync(scopedTmpDir)
      .filter((entry) => !entry.startsWith('tsx-'));
    assert.deepEqual(afterDirEntries, Array.from(beforeDirEntries));
    assert.deepEqual(afterTmpEntries, []);
  } finally {
    await service.dispose();
    if (prevTmpDir === undefined) {
      delete process.env.TMPDIR;
    } else {
      process.env.TMPDIR = prevTmpDir;
    }
    fs.rmSync(scopedTmpDir, {recursive: true, force: true});
  }
});

test('StructuralValidationService terminates synchronous CPU-bound worker loops on timeout', async () => {
  // Inline ESM worker URL using data: URL that spins synchronously forever to prove
  // worker.terminate() interrupts synchronous CPU execution rather than relying on JS timers.
  const cpuSpinWorkerUrl = new URL(
    `data:text/javascript,${encodeURIComponent(
      `import { parentPort } from 'node:worker_threads';
       parentPort.on('message', () => {
         while (true) {}
       });`,
    )}`,
  );

  const service = new StructuralValidationService({
    maxConcurrentValidations: 1,
    timeoutMs: 80,
    workerScriptUrl: cpuSpinWorkerUrl,
  });

  const startedAt = Date.now();
  try {
    await assert.rejects(
      () =>
        service.validate({
          fileType: 'pdf',
          buffer: Buffer.from('%PDF-1.7\n'),
        }),
      ValidationTimeoutError,
    );
    const elapsedMs = Date.now() - startedAt;
    assert.ok(elapsedMs < 2000, `Expected prompt termination, took ${elapsedMs}ms`);
    assert.equal(service.getStats().active, 0);
  } finally {
    await service.dispose();
  }
});

test('StructuralValidationService enforces concurrent validation capacity and handles shutdown during validation', async () => {
  // Delayed worker resolves after 250ms so we can test concurrent capacity + shutdown cleanly
  const delayedWorkerUrl = new URL(
    `data:text/javascript,${encodeURIComponent(
      `import { parentPort } from 'node:worker_threads';
       parentPort.on('message', (req) => {
         setTimeout(() => {
           parentPort.postMessage({
             id: req.id,
             ok: true,
             result: { valid: true, fileType: req.fileType, pageCount: 1 },
           });
         }, 250);
       });`,
    )}`,
  );

  const service = new StructuralValidationService({
    maxConcurrentValidations: 1,
    timeoutMs: 5_000,
    workerScriptUrl: delayedWorkerUrl,
  });

  try {
    const firstPromise = service.validate({
      fileType: 'pdf',
      buffer: Buffer.from('%PDF-1.7\n'),
    });

    // Second concurrent validation must immediately fail with ValidationCapacityError (503)
    await assert.rejects(
      () =>
        service.validate({
          fileType: 'pdf',
          buffer: Buffer.from('%PDF-1.7\n'),
        }),
      (err: unknown) =>
        err instanceof ValidationCapacityError && err.statusCode === 503,
    );

    const firstResult = await firstPromise;
    assert.equal(firstResult.valid, true);

    // Trigger dispose() while a validation is in flight -> rejects with ValidationServiceDisposedError
    const inFlight = service.validate({
      fileType: 'pdf',
      buffer: Buffer.from('%PDF-1.7\n'),
    });
    const disposePromise = service.dispose();

    await assert.rejects(
      () => inFlight,
      (err: unknown) =>
        err instanceof ValidationServiceDisposedError && err.statusCode === 503,
    );
    await disposePromise;

    // Subsequent validations after disposal reject immediately
    await assert.rejects(
      () =>
        service.validate({
          fileType: 'pdf',
          buffer: Buffer.from('%PDF-1.7\n'),
        }),
      ValidationServiceDisposedError,
    );
  } finally {
    await service.dispose();
    // Sanity check: no stray temp artifacts created inside server/
    assert.equal(
      fs.existsSync(path.resolve(process.cwd(), 'server', 'uploads')),
      false,
    );
  }
});
