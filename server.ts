import 'dotenv/config';
import express, {
  type Express,
  type NextFunction,
  type Request,
  type Response,
} from 'express';
import type http from 'node:http';
import multer from 'multer';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {
  ImageOcrError,
  MAX_CONCURRENT_OCR_JOBS,
} from './server/imageOcrErrors.ts';
import {
  ImageOcrService,
  type ImageOcrServiceOptions,
} from './server/imageOcrService.ts';
import {
  mapImageOcrErrorToResponse,
  mapImageOcrResultToResponse,
} from './server/noticeExtractionMapper.ts';
import {
  mapPdfExtractionErrorToResponse,
  mapPdfExtractionResultToResponse,
} from './server/pdfExtractionMapper.ts';
import {
  PdfExtractionService,
  type PdfExtractionServiceOptions,
} from './server/pdfExtractionService.ts';
import {PdfExtractionError} from './server/pdfTextExtractor.ts';
import {
  UploadRateLimiter,
  type RateLimiterOptions,
} from './server/rateLimiter.ts';
import {
  StructuralValidationService,
  type StructuralValidationServiceOptions,
} from './server/structuralValidation.ts';
import {
  TempDocumentStore,
  TempStoreCapacityError,
  TempStoreDisposedError,
} from './server/tempDocumentStore.ts';
import {
  StructuralValidationError,
  ValidationCapacityError,
  ValidationServiceDisposedError,
} from './server/validationErrors.ts';
import {
  MAX_NOTICE_FILE_BYTES,
  getCanonicalMimeType,
  validateNoticeFileBytes,
} from './src/utils/fileValidation.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3000;
const isProduction = process.env.NODE_ENV === 'production';
const DEFAULT_MAX_CONCURRENT_UPLOADS = 5;
const DEFAULT_MAX_CONCURRENT_PDF_EXTRACTIONS = 1;
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 10_000;

function parsePositiveInt(value: unknown, fallback: number): number {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 1) {
    return Math.floor(value);
  }
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number.parseInt(value.trim(), 10);
    if (Number.isFinite(parsed) && parsed >= 1) {
      return parsed;
    }
  }
  return fallback;
}

/**
 * Only trust reverse-proxy hops when explicitly configured by the deployment.
 * Never enable blanket `trust proxy: true` so client-supplied X-Forwarded-For
 * headers cannot spoof rate-limit keys.
 */
export function resolveTrustProxySetting(value: unknown): boolean | number {
  if (typeof value === 'number') {
    return Number.isFinite(value) && value > 0 ? Math.floor(value) : false;
  }
  if (typeof value === 'boolean') {
    return value ? 1 : false;
  }
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (!normalized || normalized === 'false' || normalized === '0') {
      return false;
    }
    if (normalized === 'true') {
      return 1;
    }
    const hops = Number.parseInt(normalized, 10);
    if (Number.isFinite(hops) && hops > 0) {
      return hops;
    }
  }
  return false;
}

export interface CreateAppOptions {
  isProduction?: boolean;
  distDir?: string;
  tempStore?: TempDocumentStore;
  validationService?: StructuralValidationService;
  structuralValidation?: StructuralValidationServiceOptions;
  imageOcrService?: ImageOcrService;
  imageOcr?: ImageOcrServiceOptions;
  pdfExtractionService?: PdfExtractionService;
  pdfExtraction?: PdfExtractionServiceOptions;
  maxConcurrentUploads?: number;
  maxConcurrentValidations?: number;
  rateLimit?: RateLimiterOptions | false;
  extractionRateLimit?: RateLimiterOptions | false;
  trustProxy?: boolean | number | string;
}

export async function createApp(
  options: CreateAppOptions = {},
): Promise<Express> {
  const prod = options.isProduction ?? isProduction;
  const defaultDistDir =
    path.basename(__dirname) === 'dist-server'
      ? path.resolve(__dirname, '..', 'dist')
      : path.resolve(__dirname, 'dist');
  const distDir = options.distDir ?? defaultDistDir;
  const tempStore = options.tempStore ?? new TempDocumentStore();
  const maxConcurrentValidations = parsePositiveInt(
    options.maxConcurrentValidations ?? process.env.MAX_CONCURRENT_VALIDATIONS,
    3,
  );
  const validationService =
    options.validationService ??
    new StructuralValidationService({
      maxConcurrentValidations,
      ...options.structuralValidation,
    });
  const imageOcrService =
    options.imageOcrService ?? new ImageOcrService(options.imageOcr);
  const pdfExtractionService =
    options.pdfExtractionService ??
    new PdfExtractionService({
      ...options.pdfExtraction,
      maxConcurrentExtractions:
        options.pdfExtraction?.maxConcurrentExtractions ??
        DEFAULT_MAX_CONCURRENT_PDF_EXTRACTIONS,
    });
  const maxConcurrentUploads = parsePositiveInt(
    options.maxConcurrentUploads ?? process.env.MAX_CONCURRENT_UPLOADS,
    DEFAULT_MAX_CONCURRENT_UPLOADS,
  );
  const rateLimiter =
    options.rateLimit === false
      ? null
      : new UploadRateLimiter(options.rateLimit);
  const extractionRateLimiter =
    options.extractionRateLimit === false
      ? null
      : new UploadRateLimiter(options.extractionRateLimit);
  const trustProxySetting = resolveTrustProxySetting(
    options.trustProxy ?? process.env.TRUST_PROXY,
  );

  let activeUploads = 0;
  const inFlightExtractions = new Set<string>();

  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', trustProxySetting);
  app.locals.tempDocumentStore = tempStore;
  app.locals.structuralValidationService = validationService;
  app.locals.imageOcrService = imageOcrService;
  app.locals.pdfExtractionService = pdfExtractionService;
  app.locals.uploadRateLimiter = rateLimiter;
  app.locals.extractionRateLimiter = extractionRateLimiter;

  const isRequestDisconnected = (req: Request, res: Response): boolean =>
    req.aborted || res.destroyed || res.writableEnded;

  app.use((req: Request, res: Response, next: NextFunction) => {
    if (isRequestDisconnected(req, res)) {
      return;
    }
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader(
      'Permissions-Policy',
      'camera=(), microphone=(), geolocation=()',
    );
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin-allow-popups');
    next();
  });

  app.use(express.json());

  const upload = multer({
    storage: multer.memoryStorage(),
    limits: {
      fileSize: MAX_NOTICE_FILE_BYTES,
      files: 1,
      fields: 10,
      fieldSize: 64 * 1024,
    },
  }).single('file');

  // Health endpoint to verify backend connectivity
  app.get('/api/health', (_req: Request, res: Response) => {
    res.json({
      status: 'ok',
      service: 'noticelens-api',
      timestamp: new Date().toISOString(),
    });
  });

  // Initial empty workspace state (Task 1.1: no fabricated notices or AI results)
  app.get('/api/workspace', (_req: Request, res: Response) => {
    res.json({
      notices: [],
      actions: [],
      milestone: '1.2',
    });
  });

  // Temporary notice file upload endpoint (memory-only, 15-min TTL, no disk writes, no AI yet)
  app.post('/api/notices/upload', (req: Request, res: Response) => {
    if (rateLimiter) {
      const clientKey = req.ip || req.socket.remoteAddress || 'unknown';
      const decision = rateLimiter.consume(clientKey);
      if (!decision.allowed) {
        res.setHeader('Retry-After', String(decision.retryAfterSeconds));
        res.status(429).json({
          error: 'Too Many Requests',
          message:
            'Too many upload requests from this client. Please wait before trying again.',
        });
        return;
      }
    }

    if (!req.is('multipart/form-data')) {
      res.status(400).json({
        error: 'Invalid Request',
        message: 'Upload requests must use multipart/form-data.',
      });
      return;
    }

    if (tempStore.isDisposed() || validationService.isDisposed()) {
      res.setHeader('Retry-After', '5');
      res.status(503).json({
        error: 'Service Unavailable',
        message: 'Server is shutting down. Please retry shortly.',
      });
      return;
    }

    if (activeUploads >= maxConcurrentUploads) {
      res.setHeader('Retry-After', '5');
      res.status(503).json({
        error: 'Server Busy',
        message:
          'Too many concurrent uploads are currently in progress. Please try again shortly.',
      });
      return;
    }

    activeUploads += 1;
    let slotReleased = false;
    const abortController = new AbortController();
    const releaseUploadSlot = () => {
      if (slotReleased) {
        return;
      }
      slotReleased = true;
      activeUploads = Math.max(0, activeUploads - 1);
    };
    const handleClientDisconnect = () => {
      if (!res.writableEnded) {
        abortController.abort();
      }
      releaseUploadSlot();
    };

    res.once('finish', releaseUploadSlot);
    res.once('close', handleClientDisconnect);
    req.once('aborted', handleClientDisconnect);

    upload(req, res, (err: unknown) => {
      void (async () => {
        if (err) {
          releaseUploadSlot();
          if (err instanceof multer.MulterError) {
            if (err.code === 'LIMIT_FILE_SIZE') {
              res.status(413).json({
                error: 'File Too Large',
                message: 'Uploaded file exceeds the 10 MB maximum size limit.',
              });
              return;
            }
            if (
              err.code === 'LIMIT_FILE_COUNT' ||
              err.code === 'LIMIT_UNEXPECTED_FILE'
            ) {
              res.status(400).json({
                error: 'Invalid Upload',
                message: 'Upload exactly one file under the "file" field.',
              });
              return;
            }
          }
          res.status(400).json({
            error: 'Malformed Multipart Request',
            message: 'The uploaded multipart request is malformed or incomplete.',
          });
          return;
        }

        if (!req.file) {
          releaseUploadSlot();
          res.status(400).json({
            error: 'Missing File',
            message:
              'No file was provided. Please select a PDF, JPEG, PNG, or WEBP file.',
          });
          return;
        }

        const fileRef = req.file as Partial<Express.Multer.File>;
        const uploadBuffer = req.file.buffer;
        const validation = validateNoticeFileBytes({
          name: req.file.originalname,
          size: req.file.size,
          mimeType: req.file.mimetype,
          bytes: uploadBuffer,
        });

        if (!validation.valid || !validation.fileType) {
          fileRef.buffer = undefined;
          releaseUploadSlot();
          res.status(400).json({
            error: 'Invalid File',
            message:
              validation.error ??
              'Uploaded file does not meet format or signature requirements.',
          });
          return;
        }

        if (tempStore.isDisposed() || validationService.isDisposed()) {
          fileRef.buffer = undefined;
          releaseUploadSlot();
          res.setHeader('Retry-After', '5');
          res.status(503).json({
            error: 'Service Unavailable',
            message: 'Server is shutting down. Please retry shortly.',
          });
          return;
        }

        let structure: {pageCount?: number; width?: number; height?: number};
        try {
          const structureResult = await validationService.validate({
            fileType: validation.fileType,
            buffer: uploadBuffer,
            signal: abortController.signal,
          });
          structure = {
            ...(structureResult.pageCount !== undefined
              ? {pageCount: structureResult.pageCount}
              : {}),
            ...(structureResult.width !== undefined &&
            structureResult.height !== undefined
              ? {width: structureResult.width, height: structureResult.height}
              : {}),
          };
        } catch (valErr) {
          fileRef.buffer = undefined;
          releaseUploadSlot();
          if (res.writableEnded || res.destroyed) {
            return;
          }
          if (valErr instanceof ValidationServiceDisposedError) {
            res.setHeader('Retry-After', '5');
            res.status(503).json({
              error: 'Service Unavailable',
              message: 'Server is shutting down. Please retry shortly.',
            });
            return;
          }
          if (valErr instanceof ValidationCapacityError) {
            res.setHeader('Retry-After', '5');
            res.status(503).json({
              error: 'Validation Unavailable',
              message: valErr.message,
            });
            return;
          }
          if (valErr instanceof StructuralValidationError) {
            const errorLabel =
              valErr.statusCode === 413
                ? 'Document Complexity Exceeded'
                : valErr.statusCode === 503
                  ? 'Validation Unavailable'
                  : valErr.statusCode === 400
                    ? 'Invalid Document'
                    : 'Internal Server Error';
            res.status(valErr.statusCode).json({
              error: errorLabel,
              message: valErr.message,
            });
            return;
          }
          res.status(500).json({
            error: 'Internal Server Error',
            message:
              'Unable to validate the uploaded document due to an unexpected server error.',
          });
          return;
        }

        if (res.writableEnded || res.destroyed) {
          fileRef.buffer = undefined;
          releaseUploadSlot();
          return;
        }

        // Transfer exclusive ownership of Multer's per-request buffer to TempDocumentStore
        fileRef.buffer = undefined;
        const canonicalMime = getCanonicalMimeType(validation.fileType);

        try {
          const stored = tempStore.save({
            fileType: validation.fileType,
            mimeType: canonicalMime,
            buffer: uploadBuffer,
            takeOwnership: true,
          });

          releaseUploadSlot();
          res.status(201).json({
            documentId: stored.id,
            fileType: stored.fileType,
            mimeType: stored.mimeType,
            sizeBytes: stored.sizeBytes,
            expiresAt: new Date(stored.expiresAt).toISOString(),
            ttlSeconds: stored.ttlSeconds,
            structure,
            message:
              'Notice uploaded and structurally validated in temporary storage (expires in 15 minutes).',
          });
        } catch (storeErr) {
          releaseUploadSlot();
          if (storeErr instanceof TempStoreDisposedError) {
            res.setHeader('Retry-After', '5');
            res.status(503).json({
              error: 'Service Unavailable',
              message: 'Server is shutting down. Please retry shortly.',
            });
            return;
          }
          if (storeErr instanceof TempStoreCapacityError) {
            res.status(503).json({
              error: 'Storage Busy',
              message: storeErr.message,
            });
            return;
          }
          res.status(500).json({
            error: 'Upload Failed',
            message: 'Unable to store the uploaded document temporarily.',
          });
        }
      })().catch(() => {
        releaseUploadSlot();
        if (!res.headersSent && !res.writableEnded) {
          res.status(500).json({
            error: 'Internal Server Error',
            message: 'An unexpected server error occurred during upload.',
          });
        }
      });
    });
  });

  // Unified text extraction endpoint for validated TempDocumentStore documents (images via offline OCR, PDFs via native extraction)
  app.post(
    '/api/notices/:documentId/extract',
    async (req: Request, res: Response) => {
      const sendJsonIfConnected = (
        status: number,
        body: unknown,
        headers?: Record<string, string>,
      ): void => {
        if (isRequestDisconnected(req, res)) {
          return;
        }
        if (headers) {
          for (const [headerName, headerValue] of Object.entries(headers)) {
            res.setHeader(headerName, headerValue);
          }
        }
        res.status(status).json(body);
      };

      if (isRequestDisconnected(req, res)) {
        return;
      }

      if (extractionRateLimiter) {
        const clientKey = req.ip || req.socket.remoteAddress || 'unknown';
        const decision = extractionRateLimiter.consume(clientKey);
        if (!decision.allowed) {
          sendJsonIfConnected(
            429,
            {
              error: 'Too Many Requests',
              message:
                'Too many extraction requests from this client. Please wait before trying again.',
            },
            {'Retry-After': String(decision.retryAfterSeconds)},
          );
          return;
        }
      }

      const rawParam = Array.isArray(req.params.documentId)
        ? req.params.documentId[0]
        : req.params.documentId;
      const documentId =
        typeof rawParam === 'string' ? rawParam.trim() : '';

      if (!documentId) {
        sendJsonIfConnected(400, {
          error: 'Invalid Request',
          code: 'INVALID_REQUEST',
          message: 'A valid document identifier is required for text extraction.',
        });
        return;
      }

      if (
        tempStore.isDisposed() ||
        imageOcrService.isDisposed() ||
        pdfExtractionService.isDisposed()
      ) {
        const disposedResp = mapImageOcrErrorToResponse(
          new ImageOcrError(
            'OCR_SERVICE_DISPOSED',
            'Text extraction service is shutting down.',
            503,
          ),
          documentId,
        );
        sendJsonIfConnected(disposedResp.httpStatus, disposedResp.body, {
          ...(disposedResp.retryAfterSeconds !== undefined
            ? {'Retry-After': String(disposedResp.retryAfterSeconds)}
            : {}),
          Connection: 'close',
        });
        return;
      }

      const stored = tempStore.getInternal(documentId);
      if (!stored) {
        const missingResp = mapImageOcrErrorToResponse(
          new ImageOcrError(
            'DOCUMENT_NOT_FOUND',
            'Uploaded document was not found or has expired.',
            404,
          ),
          documentId,
        );
        sendJsonIfConnected(missingResp.httpStatus, missingResp.body);
        return;
      }

      const storedFileType = stored.fileType;
      const isImageType =
        storedFileType === 'jpeg' ||
        storedFileType === 'png' ||
        storedFileType === 'webp';
      const isPdfType = storedFileType === 'pdf';

      if (!isImageType && !isPdfType) {
        sendJsonIfConnected(400, {
          error: 'Unsupported Document',
          code: 'UNSUPPORTED_DOCUMENT',
          message:
            'Text extraction only supports valid PDF, JPEG, PNG, and WEBP documents.',
          documentId,
        });
        return;
      }

      if (inFlightExtractions.has(documentId)) {
        const busyResp = isPdfType
          ? mapPdfExtractionErrorToResponse(
              new PdfExtractionError(
                'EXTRACTION_CAPACITY_UNAVAILABLE',
                'Text extraction is already in progress for this document.',
                503,
              ),
              documentId,
            )
          : mapImageOcrErrorToResponse(
              new ImageOcrError(
                'OCR_CAPACITY_UNAVAILABLE',
                'Image OCR extraction is already in progress for this document.',
                503,
              ),
              documentId,
            );
        sendJsonIfConnected(
          busyResp.httpStatus,
          busyResp.body,
          busyResp.retryAfterSeconds !== undefined
            ? {'Retry-After': String(busyResp.retryAfterSeconds)}
            : undefined,
        );
        return;
      }

      if (isImageType) {
        const ocrStats = imageOcrService.getStats();
        const maxOcrConcurrent =
          typeof ocrStats.maxConcurrent === 'number' &&
          ocrStats.maxConcurrent >= 1
            ? ocrStats.maxConcurrent
            : MAX_CONCURRENT_OCR_JOBS;
        if (ocrStats.active >= maxOcrConcurrent) {
          const capacityResp = mapImageOcrErrorToResponse(
            new ImageOcrError(
              'OCR_CAPACITY_UNAVAILABLE',
              'Image OCR capacity is currently busy.',
              503,
            ),
            documentId,
          );
          sendJsonIfConnected(
            capacityResp.httpStatus,
            capacityResp.body,
            capacityResp.retryAfterSeconds !== undefined
              ? {'Retry-After': String(capacityResp.retryAfterSeconds)}
              : undefined,
          );
          return;
        }
      } else {
        const pdfStats = pdfExtractionService.getStats();
        const maxPdfConcurrent =
          typeof pdfStats.maxConcurrent === 'number' &&
          pdfStats.maxConcurrent >= 1
            ? pdfStats.maxConcurrent
            : DEFAULT_MAX_CONCURRENT_PDF_EXTRACTIONS;
        if (pdfStats.active >= maxPdfConcurrent) {
          const capacityResp = mapPdfExtractionErrorToResponse(
            new PdfExtractionError(
              'EXTRACTION_CAPACITY_UNAVAILABLE',
              'PDF extraction capacity is currently busy.',
              503,
            ),
            documentId,
          );
          sendJsonIfConnected(
            capacityResp.httpStatus,
            capacityResp.body,
            capacityResp.retryAfterSeconds !== undefined
              ? {'Retry-After': String(capacityResp.retryAfterSeconds)}
              : undefined,
          );
          return;
        }
      }

      if (isRequestDisconnected(req, res)) {
        return;
      }

      const abortController = new AbortController();
      const handleClientDisconnect = () => {
        if (!res.writableEnded) {
          abortController.abort();
        }
      };

      res.once('close', handleClientDisconnect);
      req.once('aborted', handleClientDisconnect);

      inFlightExtractions.add(documentId);
      try {
        if (isRequestDisconnected(req, res)) {
          abortController.abort();
          return;
        }

        if (isImageType) {
          const result = await imageOcrService.extractFromTempStore(
            tempStore,
            documentId,
            {signal: abortController.signal},
          );

          if (abortController.signal.aborted || isRequestDisconnected(req, res)) {
            return;
          }

          const mapped = mapImageOcrResultToResponse({documentId, result});
          sendJsonIfConnected(
            mapped.httpStatus,
            mapped.body,
            !mapped.ok && mapped.retryAfterSeconds !== undefined
              ? {'Retry-After': String(mapped.retryAfterSeconds)}
              : undefined,
          );
          return;
        }

        const result = await pdfExtractionService.extractFromTempStore(
          tempStore,
          documentId,
          {signal: abortController.signal},
        );

        if (abortController.signal.aborted || isRequestDisconnected(req, res)) {
          return;
        }

        const mapped = mapPdfExtractionResultToResponse({documentId, result});
        sendJsonIfConnected(
          mapped.httpStatus,
          mapped.body,
          !mapped.ok && mapped.retryAfterSeconds !== undefined
            ? {'Retry-After': String(mapped.retryAfterSeconds)}
            : undefined,
        );
      } catch (err) {
        if (abortController.signal.aborted || isRequestDisconnected(req, res)) {
          return;
        }
        const mappedErr = isImageType
          ? mapImageOcrErrorToResponse(err, documentId)
          : mapPdfExtractionErrorToResponse(err, documentId);
        const closeOnDisposed =
          mappedErr.httpStatus === 503 &&
          (tempStore.isDisposed() ||
            (isImageType
              ? imageOcrService.isDisposed()
              : pdfExtractionService.isDisposed()));
        sendJsonIfConnected(mappedErr.httpStatus, mappedErr.body, {
          ...(mappedErr.retryAfterSeconds !== undefined
            ? {'Retry-After': String(mappedErr.retryAfterSeconds)}
            : {}),
          ...(closeOnDisposed ? {Connection: 'close'} : {}),
        });
      } finally {
        res.off('close', handleClientDisconnect);
        req.off('aborted', handleClientDisconnect);
        inFlightExtractions.delete(documentId);
      }
    },
  );

  // Return JSON 404 for unknown /api/* routes before Vite or SPA fallback
  app.use('/api', (req: Request, res: Response) => {
    res.status(404).json({
      error: 'Not Found',
      message: `API endpoint ${req.method} ${req.originalUrl} was not found.`,
    });
  });

  // Safe JSON error fallback for malformed or oversized API payloads
  app.use(
    (err: unknown, req: Request, res: Response, next: NextFunction) => {
      if (req.path.startsWith('/api')) {
        if (res.headersSent || isRequestDisconnected(req, res)) {
          return;
        }
        const bodyErr = err as {type?: string; status?: number};
        if (
          bodyErr.type === 'entity.too.large' ||
          bodyErr.status === 413
        ) {
          res.status(413).json({
            error: 'Payload Too Large',
            message: 'JSON request body exceeds the maximum allowed size.',
          });
          return;
        }
        if (err instanceof SyntaxError) {
          res.status(400).json({
            error: 'Invalid JSON',
            message: 'Request body contains malformed JSON.',
          });
          return;
        }
        res.status(500).json({
          error: 'Internal Server Error',
          message: 'An unexpected server error occurred.',
        });
        return;
      }
      next(err);
    },
  );

  if (!prod) {
    const {createServer: createViteServer} = await import('vite');
    const vite = await createViteServer({
      server: {middlewareMode: true},
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    app.use(express.static(distDir));
    app.get('*', (_req: Request, res: Response) => {
      const indexPath = path.join(distDir, 'index.html');
      if (fs.existsSync(indexPath)) {
        res.sendFile(indexPath);
      } else {
        res.status(404).send('Production build not found. Run npm run build first.');
      }
    });
  }

  return app;
}

export interface GracefulShutdownOptions {
  server: http.Server;
  tempStore: TempDocumentStore;
  validationService?: StructuralValidationService;
  imageOcrService?: ImageOcrService;
  pdfExtractionService?: PdfExtractionService;
  timeoutMs?: number;
  onExit?: (code: number) => void;
}

function classifyShutdownError(err: unknown): string {
  if (err instanceof Error) {
    const rawName = typeof err.name === 'string' ? err.name.trim() : '';
    const safeName =
      rawName && /^[A-Za-z0-9_.-]{1,64}$/.test(rawName) ? rawName : 'Error';
    const rawCode = (err as {code?: unknown}).code;
    if (typeof rawCode === 'string') {
      const safeCode = rawCode.trim();
      if (safeCode && /^[A-Za-z0-9_.-]{1,64}$/.test(safeCode)) {
        return `${safeName}(${safeCode})`;
      }
    }
    return safeName;
  }
  if (err === null) {
    return 'NullRejection';
  }
  return `NonError(${typeof err})`;
}

function disposeServiceSafely(
  serviceName: 'imageOcrService' | 'pdfExtractionService' | 'validationService',
  service: {dispose: () => Promise<void> | void} | undefined,
): Promise<void> {
  if (!service) {
    return Promise.resolve();
  }
  try {
    return Promise.resolve(service.dispose()).catch((err: unknown) => {
      console.error(
        `[NoticeLens] Graceful shutdown failed to dispose ${serviceName}: ${classifyShutdownError(err)}`,
      );
    });
  } catch (err: unknown) {
    console.error(
      `[NoticeLens] Graceful shutdown failed to dispose ${serviceName}: ${classifyShutdownError(err)}`,
    );
    return Promise.resolve();
  }
}

export function createGracefulShutdownHandler(
  options: GracefulShutdownOptions,
): () => void {
  const {
    server,
    tempStore,
    validationService,
    imageOcrService,
    pdfExtractionService,
    timeoutMs = DEFAULT_SHUTDOWN_TIMEOUT_MS,
    onExit = (code: number) => process.exit(code),
  } = options;
  let isShuttingDown = false;
  let exitDispatched = false;

  const finalizeExit = (code: number) => {
    if (exitDispatched) {
      return;
    }
    exitDispatched = true;
    onExit(code);
  };

  return () => {
    if (isShuttingDown) {
      return;
    }
    isShuttingDown = true;

    // 1. Stop accepting new work immediately and initiate worker cleanup once per service.
    const ocrDisposePromise = disposeServiceSafely(
      'imageOcrService',
      imageOcrService,
    );
    const pdfDisposePromise = disposeServiceSafely(
      'pdfExtractionService',
      pdfExtractionService,
    );
    const validationDisposePromise = disposeServiceSafely(
      'validationService',
      validationService,
    );
    const dependentDisposals = Promise.allSettled([
      ocrDisposePromise,
      pdfDisposePromise,
      validationDisposePromise,
    ]);

    const forceTimer = setTimeout(() => {
      server.closeAllConnections?.();
      tempStore.dispose();
      finalizeExit(1);
    }, timeoutMs);

    server.close((err?: Error) => {
      void (async () => {
        // 2. Await OCR, PDF extraction, and validation cleanup before disposing TempDocumentStore.
        await dependentDisposals;
        clearTimeout(forceTimer);
        // 3. Dispose TempDocumentStore after dependent worker cleanup has settled.
        tempStore.dispose();
        finalizeExit(err ? 1 : 0);
      })();
    });
    server.closeIdleConnections?.();
    void dependentDisposals.then(() => {
      const idleCloseTimer = setTimeout(() => {
        if (!exitDispatched) {
          server.closeIdleConnections?.();
        }
      }, 0);
      idleCloseTimer.unref();
    });
  };
}

async function startServer() {
  const tempStore = new TempDocumentStore();
  const validationService = new StructuralValidationService();
  const imageOcrService = new ImageOcrService();
  const pdfExtractionService = new PdfExtractionService({
    maxConcurrentExtractions: DEFAULT_MAX_CONCURRENT_PDF_EXTRACTIONS,
  });
  const app = await createApp({
    tempStore,
    validationService,
    imageOcrService,
    pdfExtractionService,
  });
  const server = app.listen(PORT, '0.0.0.0', () => {
    console.log(`NoticeLens AI server listening on http://localhost:${PORT}`);
  });

  const handleShutdown = createGracefulShutdownHandler({
    server,
    tempStore,
    validationService,
    imageOcrService,
    pdfExtractionService,
  });
  process.on('SIGTERM', handleShutdown);
  process.on('SIGINT', handleShutdown);
}

const isMainModule =
  typeof process.argv[1] === 'string' &&
  path.resolve(process.argv[1]) === __filename;

if (isMainModule) {
  startServer().catch((err) => {
    console.error('Failed to start server:', err);
    process.exit(1);
  });
}
