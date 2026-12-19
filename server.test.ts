import assert from 'node:assert/strict';
import http from 'node:http';
import type {AddressInfo} from 'node:net';
import test from 'node:test';
import {PDFDocument} from '@cantoo/pdf-lib';
import sharp from 'sharp';
import {
  createApp,
  createGracefulShutdownHandler,
  resolveTrustProxySetting,
  type CreateAppOptions,
} from './server';
import {StructuralValidationService} from './server/structuralValidation';
import {
  TempDocumentStore,
  type TempDocumentStoreOptions,
} from './server/tempDocumentStore';
import {MAX_NOTICE_FILE_BYTES} from './src/utils/fileValidation';

async function makePdf(pageCount = 1): Promise<Buffer> {
  const doc = await PDFDocument.create();
  for (let i = 0; i < pageCount; i++) {
    doc.addPage([612, 792]).drawText(`Notice page ${i + 1}`, {x: 40, y: 740});
  }
  return Buffer.from(await doc.save());
}

async function makeEncryptedPdf(): Promise<Buffer> {
  const doc = await PDFDocument.create();
  doc.addPage([612, 792]).drawText('Protected notice', {x: 40, y: 740});
  await doc.encrypt({userPassword: 'secret', ownerPassword: 'owner'});
  return Buffer.from(await doc.save());
}

async function makeImage(
  format: 'jpeg' | 'png' | 'webp',
  width = 32,
  height = 32,
): Promise<Buffer> {
  const base = sharp({
    create: {width, height, channels: 3, background: {r: 240, g: 244, b: 248}},
  });
  if (format === 'jpeg') {
    return base.jpeg().toBuffer();
  }
  if (format === 'png') {
    return base.png().toBuffer();
  }
  return base.webp().toBuffer();
}

const PDF_BUFFER = await makePdf(1);
const JPEG_BUFFER = await makeImage('jpeg');
const PNG_BUFFER = await makeImage('png');
const WEBP_BUFFER = await makeImage('webp');

async function withServer(
  run: (
    baseUrl: string,
    store: TempDocumentStore,
    validationService: StructuralValidationService,
  ) => Promise<void>,
  storeOptions: TempDocumentStoreOptions = {},
  appOptions: Partial<CreateAppOptions> = {},
): Promise<void> {
  const store = new TempDocumentStore({
    cleanupIntervalMs: 0,
    ...storeOptions,
  });
  const validationService =
    appOptions.validationService ??
    new StructuralValidationService({
      maxConcurrentValidations: appOptions.maxConcurrentValidations ?? 3,
      ...appOptions.structuralValidation,
    });
  const app = await createApp({
    isProduction: true,
    tempStore: store,
    validationService,
    ...appOptions,
  });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${address.port}`;
  try {
    await run(baseUrl, store, validationService);
  } finally {
    await validationService.dispose();
    store.dispose();
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  }
}

function buildUploadFormData(
  filename: string,
  mimeType: string,
  content: Buffer,
): FormData {
  const form = new FormData();
  const copy = new Uint8Array(content.byteLength);
  copy.set(content);
  const blob = new Blob([copy], {type: mimeType});
  form.append('file', blob, filename);
  return form;
}

test('API endpoints return expected JSON and security headers', async () => {
  await withServer(async (baseUrl) => {
    const healthRes = await fetch(`${baseUrl}/api/health`);
    assert.equal(healthRes.status, 200);
    assert.equal(healthRes.headers.get('x-powered-by'), null);
    assert.equal(healthRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(
      healthRes.headers.get('referrer-policy'),
      'strict-origin-when-cross-origin',
    );
    const healthJson = (await healthRes.json()) as {status: string; service: string};
    assert.equal(healthJson.status, 'ok');
    assert.equal(healthJson.service, 'noticelens-api');

    const workspaceRes = await fetch(`${baseUrl}/api/workspace`);
    assert.equal(workspaceRes.status, 200);
    const workspaceJson = (await workspaceRes.json()) as {
      notices: unknown[];
      actions: unknown[];
      milestone: string;
    };
    assert.deepEqual(workspaceJson.notices, []);
    assert.deepEqual(workspaceJson.actions, []);
    assert.equal(workspaceJson.milestone, '1.2');
  });
});

test('Unknown /api/* routes return HTTP 404 JSON instead of falling through to SPA', async () => {
  await withServer(async (baseUrl) => {
    const getUnknown = await fetch(`${baseUrl}/api/nonexistent`);
    assert.equal(getUnknown.status, 404);
    assert.match(getUnknown.headers.get('content-type') ?? '', /application\/json/);
    const getBody = (await getUnknown.json()) as {error: string; message: string};
    assert.equal(getBody.error, 'Not Found');
    assert.match(getBody.message, /\/api\/nonexistent/);

    const postUnknown = await fetch(`${baseUrl}/api/unknown-action`, {
      method: 'POST',
    });
    assert.equal(postUnknown.status, 404);
    assert.match(postUnknown.headers.get('content-type') ?? '', /application\/json/);
  });
});

test('POST /api/notices/upload accepts valid PDF, JPEG, PNG, and WEBP uploads', async () => {
  await withServer(async (baseUrl, store) => {
    const cases: Array<{
      name: string;
      mime: string;
      buf: Buffer;
      expectedType: string;
    }> = [
      {name: 'school-notice.pdf', mime: 'application/pdf', buf: PDF_BUFFER, expectedType: 'pdf'},
      {name: 'photo.jpg', mime: 'image/jpeg', buf: JPEG_BUFFER, expectedType: 'jpeg'},
      {name: 'scan.png', mime: 'image/png', buf: PNG_BUFFER, expectedType: 'png'},
      {name: 'flyer.webp', mime: 'image/webp', buf: WEBP_BUFFER, expectedType: 'webp'},
    ];

    for (const item of cases) {
      const form = buildUploadFormData(item.name, item.mime, item.buf);
      const res = await fetch(`${baseUrl}/api/notices/upload`, {
        method: 'POST',
        body: form,
      });
      assert.equal(res.status, 201, `Expected 201 for ${item.name}`);
      const json = (await res.json()) as Record<string, unknown>;
      assert.equal(json.fileType, item.expectedType);
      assert.equal(json.mimeType, item.mime);
      assert.equal(json.sizeBytes, item.buf.length);
      assert.equal(json.buffer, undefined);
      assert.ok(typeof json.documentId === 'string' && json.documentId.startsWith('doc_'));
      if (item.expectedType === 'pdf') {
        assert.deepEqual(json.structure, {pageCount: 1});
      } else {
        assert.deepEqual(json.structure, {width: 32, height: 32});
      }
      const internal = store.getInternal(json.documentId as string);
      assert.ok(internal);
      assert.deepEqual(internal.buffer, item.buf);
    }
  });
});

test('POST /api/notices/upload rejects unsupported types, spoofed MIME, bad signatures, empty, and >10MB files', async () => {
  await withServer(async (baseUrl) => {
    // Unsupported extension + MIME
    const txtRes = await fetch(`${baseUrl}/api/notices/upload`, {
      method: 'POST',
      body: buildUploadFormData('note.txt', 'text/plain', Buffer.from('Hello')),
    });
    assert.equal(txtRes.status, 400);

    // Spoofed MIME (PNG bytes claiming JPEG)
    const spoofRes = await fetch(`${baseUrl}/api/notices/upload`, {
      method: 'POST',
      body: buildUploadFormData('fake.jpg', 'image/jpeg', PNG_BUFFER),
    });
    assert.equal(spoofRes.status, 400);

    // Invalid file signature claiming PDF
    const badSigRes = await fetch(`${baseUrl}/api/notices/upload`, {
      method: 'POST',
      body: buildUploadFormData(
        'malicious.pdf',
        'application/pdf',
        Buffer.from('<html>alert(1)</html>'),
      ),
    });
    assert.equal(badSigRes.status, 400);

    // Empty file
    const emptyRes = await fetch(`${baseUrl}/api/notices/upload`, {
      method: 'POST',
      body: buildUploadFormData('empty.pdf', 'application/pdf', Buffer.alloc(0)),
    });
    assert.equal(emptyRes.status, 400);

    // File larger than 10 MB
    const oversizedBuf = Buffer.concat([
      PDF_BUFFER,
      Buffer.alloc(MAX_NOTICE_FILE_BYTES + 1 - PDF_BUFFER.length, 0x20),
    ]);
    const bigRes = await fetch(`${baseUrl}/api/notices/upload`, {
      method: 'POST',
      body: buildUploadFormData('oversized.pdf', 'application/pdf', oversizedBuf),
    });
    assert.equal(bigRes.status, 413);
    const bigJson = (await bigRes.json()) as {error: string};
    assert.equal(bigJson.error, 'File Too Large');
  });
});

test('POST /api/notices/upload handles malformed multipart requests and storage limits safely', async () => {
  await withServer(
    async (baseUrl) => {
      // Non-multipart request
      const jsonReq = await fetch(`${baseUrl}/api/notices/upload`, {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({file: 'abc'}),
      });
      assert.equal(jsonReq.status, 400);

      // Malformed multipart boundary
      const badBoundaryRes = await fetch(`${baseUrl}/api/notices/upload`, {
        method: 'POST',
        headers: {'Content-Type': 'multipart/form-data; boundary=---invalid'},
        body: 'not-valid-multipart-content',
      });
      assert.equal(badBoundaryRes.status, 400);
      assert.match(
        badBoundaryRes.headers.get('content-type') ?? '',
        /application\/json/,
      );

      // First upload fills maxEntries=1; second hits capacity 503
      const first = await fetch(`${baseUrl}/api/notices/upload`, {
        method: 'POST',
        body: buildUploadFormData('one.pdf', 'application/pdf', PDF_BUFFER),
      });
      assert.equal(first.status, 201);

      const second = await fetch(`${baseUrl}/api/notices/upload`, {
        method: 'POST',
        body: buildUploadFormData('two.pdf', 'application/pdf', PDF_BUFFER),
      });
      assert.equal(second.status, 503);
    },
    {maxEntries: 1},
  );
});

test('POST /api/notices/upload rejects excess concurrent uploads with HTTP 503 before Multer buffers and releases slots', async () => {
  await withServer(
    async (baseUrl) => {
      const boundary = '----ConcurrentTestBoundary';
      const head =
        `--${boundary}\r\n` +
        `Content-Disposition: form-data; name="file"; filename="slow.pdf"\r\n` +
        `Content-Type: application/pdf\r\n\r\n`;
      const tail = `\r\n--${boundary}--\r\n`;

      const url = new URL(`${baseUrl}/api/notices/upload`);
      const firstRequestPromise = new Promise<{status: number; body: string}>(
        (resolve, reject) => {
          const req = http.request(
            {
              hostname: url.hostname,
              port: url.port,
              path: url.pathname,
              method: 'POST',
              headers: {
                'Content-Type': `multipart/form-data; boundary=${boundary}`,
              },
            },
            (res) => {
              let body = '';
              res.on('data', (chunk) => {
                body += String(chunk);
              });
              res.on('end', () => {
                resolve({status: res.statusCode ?? 0, body});
              });
            },
          );
          req.on('error', reject);
          req.write(head);
          req.write(PDF_BUFFER.subarray(0, 16));

          // While first request is actively streaming in-flight, send second upload
          setTimeout(async () => {
            try {
              const second = await fetch(`${baseUrl}/api/notices/upload`, {
                method: 'POST',
                body: buildUploadFormData('second.pdf', 'application/pdf', PDF_BUFFER),
              });
              assert.equal(second.status, 503);
              assert.equal(second.headers.get('retry-after'), '5');
              const secondJson = (await second.json()) as {error: string};
              assert.equal(secondJson.error, 'Server Busy');
            } catch (err) {
              req.destroy();
              reject(err);
              return;
            }
            req.write(PDF_BUFFER.subarray(16));
            req.end(tail);
          }, 50);
        },
      );

      const firstResult = await firstRequestPromise;
      assert.equal(firstResult.status, 201);

      // Slot must be released after first upload finishes
      const third = await fetch(`${baseUrl}/api/notices/upload`, {
        method: 'POST',
        body: buildUploadFormData('after.pdf', 'application/pdf', PDF_BUFFER),
      });
      assert.equal(third.status, 201);
    },
    {},
    {maxConcurrentUploads: 1},
  );
});

test('POST /api/notices/upload enforces rate limits with 429 + Retry-After and ignores spoofed X-Forwarded-For by default', async () => {
  assert.equal(resolveTrustProxySetting(undefined), false);
  assert.equal(resolveTrustProxySetting('true'), 1);
  assert.equal(resolveTrustProxySetting('2'), 2);

  await withServer(
    async (baseUrl) => {
      for (let i = 0; i < 2; i++) {
        const res = await fetch(`${baseUrl}/api/notices/upload`, {
          method: 'POST',
          headers: {'X-Forwarded-For': `203.0.113.${i + 1}`},
          body: buildUploadFormData(`ok-${i}.pdf`, 'application/pdf', PDF_BUFFER),
        });
        assert.equal(res.status, 201);
      }

      // Spoofing a new X-Forwarded-For IP does NOT bypass rate limit when trustProxy=false
      const blocked = await fetch(`${baseUrl}/api/notices/upload`, {
        method: 'POST',
        headers: {'X-Forwarded-For': '198.51.100.99'},
        body: buildUploadFormData('blocked.pdf', 'application/pdf', PDF_BUFFER),
      });
      assert.equal(blocked.status, 429);
      const retryAfter = Number(blocked.headers.get('retry-after'));
      assert.ok(Number.isFinite(retryAfter) && retryAfter >= 1);
      const body = (await blocked.json()) as {error: string};
      assert.equal(body.error, 'Too Many Requests');
    },
    {},
    {
      rateLimit: {windowMs: 60_000, maxRequests: 2},
      trustProxy: false,
    },
  );
});

test('Oversized JSON request body returns HTTP 413 JSON instead of 500', async () => {
  await withServer(async (baseUrl) => {
    const largePayload = JSON.stringify({data: 'a'.repeat(150 * 1024)});
    const res = await fetch(`${baseUrl}/api/workspace`, {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: largePayload,
    });
    assert.equal(res.status, 413);
    assert.match(res.headers.get('content-type') ?? '', /application\/json/);
    const json = (await res.json()) as {error: string; message: string};
    assert.equal(json.error, 'Payload Too Large');
  });
});

test('Graceful shutdown closes HTTP server, disposes TempDocumentStore, and prevents duplicate execution', async () => {
  const store = new TempDocumentStore({cleanupIntervalMs: 60_000});
  store.save({
    fileType: 'pdf',
    mimeType: 'application/pdf',
    buffer: PDF_BUFFER,
  });
  const app = await createApp({isProduction: true, tempStore: store});
  const server = http.createServer(app);
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });

  const exitCodes: number[] = [];
  let shutdownResolve!: () => void;
  const shutdownDone = new Promise<void>((resolve) => {
    shutdownResolve = resolve;
  });

  const handleShutdown = createGracefulShutdownHandler({
    server,
    tempStore: store,
    timeoutMs: 2_000,
    onExit: (code) => {
      exitCodes.push(code);
      shutdownResolve();
    },
  });

  // Trigger twice to verify idempotency
  handleShutdown();
  handleShutdown();

  await shutdownDone;
  assert.deepEqual(exitCodes, [0]);
  assert.deepEqual(store.getStats(), {count: 0, totalBytes: 0});
  assert.equal(server.listening, false);
});

test('POST /api/notices/upload returns HTTP 503 JSON when TempDocumentStore is disposed', async () => {
  await withServer(async (baseUrl, store) => {
    store.dispose();
    const res = await fetch(`${baseUrl}/api/notices/upload`, {
      method: 'POST',
      body: buildUploadFormData('late.pdf', 'application/pdf', PDF_BUFFER),
    });
    assert.equal(res.status, 503);
    assert.equal(res.headers.get('retry-after'), '5');
    const json = (await res.json()) as {error: string};
    assert.equal(json.error, 'Service Unavailable');
    assert.deepEqual(store.getStats(), {count: 0, totalBytes: 0});
  });
});

test('POST /api/notices/upload rejects structurally invalid PDFs, encrypted PDFs, >30 page PDFs, corrupted images, and bomb images', async () => {
  await withServer(async (baseUrl, store) => {
    // Truncated PDF -> 400
    const truncatedPdf = PDF_BUFFER.subarray(0, PDF_BUFFER.length - 15);
    const truncRes = await fetch(`${baseUrl}/api/notices/upload`, {
      method: 'POST',
      body: buildUploadFormData('truncated.pdf', 'application/pdf', truncatedPdf),
    });
    assert.equal(truncRes.status, 400);
    const truncJson = (await truncRes.json()) as {error: string; message: string};
    assert.equal(truncJson.error, 'Invalid Document');
    assert.doesNotMatch(truncJson.message, /Error:|at\s+/);

    // Header-only malformed PDF -> 400
    const stubRes = await fetch(`${baseUrl}/api/notices/upload`, {
      method: 'POST',
      body: buildUploadFormData(
        'stub.pdf',
        'application/pdf',
        Buffer.from('%PDF-1.7\n1 0 obj\n<<>>\nendobj\n'),
      ),
    });
    assert.equal(stubRes.status, 400);

    // Encrypted PDF -> 400 with clear encryption message
    const encPdf = await makeEncryptedPdf();
    const encRes = await fetch(`${baseUrl}/api/notices/upload`, {
      method: 'POST',
      body: buildUploadFormData('locked.pdf', 'application/pdf', encPdf),
    });
    assert.equal(encRes.status, 400);
    const encJson = (await encRes.json()) as {error: string; message: string};
    assert.match(encJson.message, /encrypted|password-protected/i);

    // > 30 page PDF -> 413
    const tooManyPagesPdf = await makePdf(31);
    const pagesRes = await fetch(`${baseUrl}/api/notices/upload`, {
      method: 'POST',
      body: buildUploadFormData('long.pdf', 'application/pdf', tooManyPagesPdf),
    });
    assert.equal(pagesRes.status, 413);
    const pagesJson = (await pagesRes.json()) as {error: string};
    assert.equal(pagesJson.error, 'Document Complexity Exceeded');

    // Corrupted PNG -> 400
    const corruptPng = PNG_BUFFER.subarray(0, Math.floor(PNG_BUFFER.length * 0.5));
    const corruptImgRes = await fetch(`${baseUrl}/api/notices/upload`, {
      method: 'POST',
      body: buildUploadFormData('corrupt.png', 'image/png', corruptPng),
    });
    assert.equal(corruptImgRes.status, 400);

    // Decompression bomb (>25 MP) PNG -> 413
    const bombPng = await makeImage('png', 6_000, 5_000);
    const bombRes = await fetch(`${baseUrl}/api/notices/upload`, {
      method: 'POST',
      body: buildUploadFormData('bomb.png', 'image/png', bombPng),
    });
    assert.equal(bombRes.status, 413);

    // Nothing should have been stored in TempDocumentStore
    assert.deepEqual(store.getStats(), {count: 0, totalBytes: 0});
  });
});

test('POST /api/notices/upload returns 413 on validation timeout and 503 when validation capacity is exhausted or shutting down', async () => {
  // 1. Timeout / worker termination -> 413
  const spinWorkerUrl = new URL(
    `data:text/javascript,${encodeURIComponent(
      `import { parentPort } from 'node:worker_threads';
       parentPort.on('message', () => {
         while (true) {}
       });`,
    )}`,
  );
  await withServer(
    async (baseUrl, store) => {
      const res = await fetch(`${baseUrl}/api/notices/upload`, {
        method: 'POST',
        body: buildUploadFormData('spin.pdf', 'application/pdf', PDF_BUFFER),
      });
      assert.equal(res.status, 413);
      const json = (await res.json()) as {error: string; message: string};
      assert.equal(json.error, 'Document Complexity Exceeded');
      assert.match(json.message, /time limits/i);
      assert.deepEqual(store.getStats(), {count: 0, totalBytes: 0});
    },
    {},
    {
      structuralValidation: {
        maxConcurrentValidations: 1,
        timeoutMs: 80,
        workerScriptUrl: spinWorkerUrl,
      },
    },
  );

  // 2. Concurrent validation capacity (503) & shutdown during active validation (503)
  const slowWorkerUrl = new URL(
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
  await withServer(
    async (baseUrl, store, validationService) => {
      const firstPromise = fetch(`${baseUrl}/api/notices/upload`, {
        method: 'POST',
        body: buildUploadFormData('first.pdf', 'application/pdf', PDF_BUFFER),
      });

      // Give first request a brief moment to enter validation worker
      await new Promise((r) => setTimeout(r, 40));

      const secondRes = await fetch(`${baseUrl}/api/notices/upload`, {
        method: 'POST',
        body: buildUploadFormData('second.pdf', 'application/pdf', PDF_BUFFER),
      });
      assert.equal(secondRes.status, 503);
      assert.equal(secondRes.headers.get('retry-after'), '5');
      const secondJson = (await secondRes.json()) as {error: string};
      assert.equal(secondJson.error, 'Validation Unavailable');

      const firstRes = await firstPromise;
      assert.equal(firstRes.status, 201);

      // Now trigger disposal while a validation is active
      const thirdPromise = fetch(`${baseUrl}/api/notices/upload`, {
        method: 'POST',
        body: buildUploadFormData('shutdown.pdf', 'application/pdf', PDF_BUFFER),
      });
      await new Promise((r) => setTimeout(r, 40));
      await validationService.dispose();

      const thirdRes = await thirdPromise;
      assert.equal(thirdRes.status, 503);
      assert.equal(thirdRes.headers.get('retry-after'), '5');
      const thirdJson = (await thirdRes.json()) as {error: string};
      assert.equal(thirdJson.error, 'Service Unavailable');
      assert.equal(store.getStats().count, 1);
    },
    {},
    {
      maxConcurrentUploads: 5,
      structuralValidation: {
        maxConcurrentValidations: 1,
        timeoutMs: 5_000,
        workerScriptUrl: slowWorkerUrl,
      },
    },
  );
});

test('POST /api/notices/upload handles genuine client disconnect safely without writing to destroyed response or leaking slots', async () => {
  const slowWorkerUrl = new URL(
    `data:text/javascript,${encodeURIComponent(
      `import { parentPort } from 'node:worker_threads';
       parentPort.on('message', (req) => {
         setTimeout(() => {
           parentPort.postMessage({
             id: req.id,
             ok: true,
             result: { valid: true, fileType: req.fileType, pageCount: 1 },
           });
         }, 400);
       });`,
    )}`,
  );

  await withServer(
    async (baseUrl, store, validationService) => {
      const boundary = '----DisconnectBoundary';
      const payload = Buffer.concat([
        Buffer.from(
          `--${boundary}\r\n` +
            `Content-Disposition: form-data; name="file"; filename="abort.pdf"\r\n` +
            `Content-Type: application/pdf\r\n\r\n`,
        ),
        PDF_BUFFER,
        Buffer.from(`\r\n--${boundary}--\r\n`),
      ]);

      const url = new URL(`${baseUrl}/api/notices/upload`);
      await new Promise<void>((resolve) => {
        const req = http.request({
          hostname: url.hostname,
          port: url.port,
          path: url.pathname,
          method: 'POST',
          headers: {
            'Content-Type': `multipart/form-data; boundary=${boundary}`,
            'Content-Length': String(payload.length),
          },
        });
        req.on('error', () => {
          // Expected when client destroys the socket
          resolve();
        });
        req.write(payload);
        req.end();

        // Wait until request enters slow validation worker, then abruptly disconnect
        setTimeout(() => {
          req.destroy(new Error('Client disconnected'));
          resolve();
        }, 60);
      });

      // Give server event loop a brief tick to process disconnect and worker termination
      await new Promise((r) => setTimeout(r, 80));

      assert.equal(validationService.getStats().active, 0);
      assert.deepEqual(store.getStats(), {count: 0, totalBytes: 0});

      // Upload slot must be released (maxConcurrentUploads: 1) so next valid upload succeeds
      const followUp = await fetch(`${baseUrl}/api/notices/upload`, {
        method: 'POST',
        body: buildUploadFormData('after-abort.pdf', 'application/pdf', PDF_BUFFER),
      });
      assert.equal(followUp.status, 201);
      assert.equal(validationService.getStats().active, 0);
      assert.equal(store.getStats().count, 1);
    },
    {},
    {
      maxConcurrentUploads: 1,
      structuralValidation: {
        maxConcurrentValidations: 1,
        timeoutMs: 5_000,
        workerScriptUrl: slowWorkerUrl,
      },
    },
  );
});

