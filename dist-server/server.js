// server.ts
import "dotenv/config";
import express from "express";
import multer from "multer";
import fs2 from "node:fs";
import path2 from "node:path";
import { fileURLToPath } from "node:url";

// server/validationErrors.ts
var MAX_PDF_PAGES = 30;
var MAX_IMAGE_WIDTH = 1e4;
var MAX_IMAGE_HEIGHT = 1e4;
var MAX_IMAGE_PIXELS = 25e6;
var DEFAULT_VALIDATION_TIMEOUT_MS = 5e3;
var DEFAULT_MAX_CONCURRENT_VALIDATIONS = 3;
var DEFAULT_WORKER_OLD_GEN_MB = 128;
var DEFAULT_WORKER_YOUNG_GEN_MB = 32;
var StructuralValidationError = class extends Error {
  constructor(code, message, statusCode) {
    super(message);
    this.name = "StructuralValidationError";
    this.code = code;
    this.statusCode = statusCode;
  }
};
var ValidationTimeoutError = class extends StructuralValidationError {
  constructor(message = "Document validation exceeded processing time limits and was terminated.") {
    super("VALIDATION_TIMEOUT", message, 413);
    this.name = "ValidationTimeoutError";
  }
};
var ValidationCapacityError = class extends StructuralValidationError {
  constructor(message = "Document validation capacity is currently busy. Please try again shortly.") {
    super("VALIDATION_CAPACITY_UNAVAILABLE", message, 503);
    this.name = "ValidationCapacityError";
  }
};
var ValidationServiceDisposedError = class extends StructuralValidationError {
  constructor(message = "Server is shutting down and cannot validate new uploads.") {
    super("VALIDATION_SERVICE_DISPOSED", message, 503);
    this.name = "ValidationServiceDisposedError";
  }
};

// server/imageOcrErrors.ts
var MAX_CONCURRENT_OCR_JOBS = 1;
var DEFAULT_OCR_TIMEOUT_MS = 25e3;
var DEFAULT_OCR_MAX_DIMENSION_PX = 2e3;
var DEFAULT_MAX_OCR_OUTPUT_CHARS = 1e5;
var DEFAULT_MAX_ORIENTATION_CANDIDATES = 4;
var DEFAULT_OCR_WORKER_OLD_GEN_MB = 384;
var DEFAULT_OCR_WORKER_YOUNG_GEN_MB = 64;
var OCR_MAX_IMAGE_WIDTH = MAX_IMAGE_WIDTH;
var OCR_MAX_IMAGE_HEIGHT = MAX_IMAGE_HEIGHT;
var OCR_MAX_IMAGE_PIXELS = MAX_IMAGE_PIXELS;
var ImageOcrError = class extends Error {
  constructor(code, message, statusCode) {
    super(message);
    this.name = "ImageOcrError";
    this.code = code;
    this.statusCode = statusCode;
  }
};

// server/imageOcrService.ts
import { Worker } from "node:worker_threads";

// server/tesseractOfflineLoader.ts
import fs from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { createWorker, OEM } from "tesseract.js";
var require2 = createRequire(import.meta.url);
function resolveLocalTrainedDataPaths() {
  try {
    const engPkgDir = path.dirname(
      require2.resolve("@tesseract.js-data/eng/package.json")
    );
    const hinPkgDir = path.dirname(
      require2.resolve("@tesseract.js-data/hin/package.json")
    );
    return {
      engGzPath: path.join(engPkgDir, "4.0.0_best_int", "eng.traineddata.gz"),
      hinGzPath: path.join(hinPkgDir, "4.0.0_best_int", "hin.traineddata.gz")
    };
  } catch {
    throw new ImageOcrError(
      "OCR_LANGUAGE_DATA_ERROR",
      "Required offline OCR language packages are not available.",
      500
    );
  }
}
async function prepareOfflineTrainedDataDir(paths = resolveLocalTrainedDataPaths()) {
  try {
    await Promise.all([
      fs.access(paths.engGzPath),
      fs.access(paths.hinGzPath)
    ]);
  } catch {
    throw new ImageOcrError(
      "OCR_LANGUAGE_DATA_ERROR",
      "Local English or Hindi OCR traineddata file is missing.",
      500
    );
  }
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "noticelens-ocr-lang-"));
  let cleanupPromise = null;
  const cleanup = () => {
    if (!cleanupPromise) {
      cleanupPromise = fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {
      });
    }
    return cleanupPromise;
  };
  try {
    const engLink = path.join(tmpDir, "eng.traineddata.gz");
    const hinLink = path.join(tmpDir, "hin.traineddata.gz");
    await Promise.all([
      fs.symlink(paths.engGzPath, engLink),
      fs.symlink(paths.hinGzPath, hinLink)
    ]);
    return { langPath: tmpDir, cleanup };
  } catch {
    await cleanup();
    throw new ImageOcrError(
      "OCR_LANGUAGE_DATA_ERROR",
      "Unable to prepare temporary offline OCR language directory.",
      500
    );
  }
}

// server/imageOcrService.ts
var DEFAULT_OCR_WORKER_SCRIPT_URL = new URL(
  import.meta.url.endsWith(".ts") ? "./imageOcrWorker.ts" : "./imageOcrWorker.js",
  import.meta.url
);
var ImageOcrService = class {
  constructor(options = {}) {
    this.maxConcurrentJobs = MAX_CONCURRENT_OCR_JOBS;
    this.activeTasks = /* @__PURE__ */ new Set();
    this.nextRequestId = 1;
    this.disposed = false;
    this.disposePromise = null;
    this.timeoutMs = Math.max(
      10,
      Math.floor(options.timeoutMs ?? DEFAULT_OCR_TIMEOUT_MS)
    );
    this.maxDimensionPx = Math.max(
      64,
      Math.floor(options.maxDimensionPx ?? DEFAULT_OCR_MAX_DIMENSION_PX)
    );
    this.maxOutputChars = Math.max(
      100,
      Math.floor(options.maxOutputChars ?? DEFAULT_MAX_OCR_OUTPUT_CHARS)
    );
    this.maxOrientationCandidates = Math.min(
      4,
      Math.max(
        1,
        Math.floor(
          options.maxOrientationCandidates ?? DEFAULT_MAX_ORIENTATION_CANDIDATES
        )
      )
    );
    this.maxWidth = Math.max(1, Math.floor(options.maxWidth ?? OCR_MAX_IMAGE_WIDTH));
    this.maxHeight = Math.max(1, Math.floor(options.maxHeight ?? OCR_MAX_IMAGE_HEIGHT));
    this.maxPixels = Math.max(1, Math.floor(options.maxPixels ?? OCR_MAX_IMAGE_PIXELS));
    this.workerResourceLimits = options.workerResourceLimits ?? {
      maxOldGenerationSizeMb: DEFAULT_OCR_WORKER_OLD_GEN_MB,
      maxYoungGenerationSizeMb: DEFAULT_OCR_WORKER_YOUNG_GEN_MB,
      stackSizeMb: 4
    };
    this.workerScriptUrl = options.workerScriptUrl ?? DEFAULT_OCR_WORKER_SCRIPT_URL;
  }
  isDisposed() {
    return this.disposed;
  }
  getStats() {
    return {
      active: this.activeTasks.size,
      maxConcurrent: this.maxConcurrentJobs
    };
  }
  spawnOuterWorker() {
    return new Worker(this.workerScriptUrl, {
      resourceLimits: this.workerResourceLimits
    });
  }
  async extractFromBuffer(buffer, options = {}) {
    if (this.disposed) {
      throw new ImageOcrError(
        "OCR_SERVICE_DISPOSED",
        "Image OCR service is shutting down.",
        503
      );
    }
    if (options.signal?.aborted) {
      throw new ImageOcrError(
        "OCR_ABORTED",
        "Image OCR extraction was cancelled before starting.",
        400
      );
    }
    if (this.activeTasks.size >= this.maxConcurrentJobs) {
      throw new ImageOcrError(
        "OCR_CAPACITY_UNAVAILABLE",
        "Image OCR capacity is currently busy. Please try again shortly.",
        503
      );
    }
    const effectiveTimeoutMs = Math.max(
      10,
      Math.floor(options.timeoutMs ?? this.timeoutMs)
    );
    const requestId = this.nextRequestId++;
    const transferableBytes = new Uint8Array(buffer.byteLength);
    transferableBytes.set(buffer);
    return new Promise((resolve, reject) => {
      let settled = false;
      let timer = null;
      let worker = null;
      let langHandle = null;
      let langHandlePromise = null;
      let cleanupPromise = null;
      const onMessage = (msg) => {
        if (settled || msg.id !== requestId) {
          return;
        }
        settled = true;
        if (msg.ok) {
          void terminateAndSettle(() => resolve(msg.result));
          return;
        }
        void terminateAndSettle(
          () => reject(
            new ImageOcrError(
              msg.error.code,
              msg.error.message,
              msg.error.statusCode
            )
          )
        );
      };
      const onError = (err) => {
        if (err?.code === "ERR_WORKER_OUT_OF_MEMORY") {
          void finishWithError(
            new ImageOcrError(
              "WORKER_MEMORY_EXCEEDED",
              "Image exceeded safe memory limits during OCR processing.",
              413
            )
          );
          return;
        }
        void finishWithError(
          new ImageOcrError(
            "INTERNAL_OCR_ERROR",
            "Unable to extract text from the uploaded image due to an unexpected worker error.",
            500
          )
        );
      };
      const onExit = (code) => {
        if (settled) {
          return;
        }
        if (this.disposed) {
          void finishWithError(
            new ImageOcrError(
              "OCR_SERVICE_DISPOSED",
              "Image OCR service is shutting down.",
              503
            )
          );
          return;
        }
        void finishWithError(
          new ImageOcrError(
            "INTERNAL_OCR_ERROR",
            `Image OCR worker exited unexpectedly (code ${code}).`,
            500
          )
        );
      };
      const onAbort = () => {
        void finishWithError(
          new ImageOcrError(
            "OCR_ABORTED",
            "Image OCR extraction was cancelled during processing.",
            400
          )
        );
      };
      const detachListeners = () => {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        if (worker) {
          worker.off("message", onMessage);
          worker.off("error", onError);
          worker.off("exit", onExit);
        }
        if (options.signal) {
          options.signal.removeEventListener("abort", onAbort);
        }
      };
      const terminateAndSettle = (fn) => {
        detachListeners();
        if (!cleanupPromise) {
          const workerToStop = worker;
          const pendingHandle = langHandlePromise;
          cleanupPromise = (async () => {
            if (workerToStop) {
              await workerToStop.terminate().catch(() => {
              });
            }
            const handleToClean = langHandle ?? (pendingHandle ? await pendingHandle.catch(() => null) : null);
            if (handleToClean) {
              await handleToClean.cleanup().catch(() => {
              });
            }
            this.activeTasks.delete(task);
          })();
        }
        if (fn) {
          return cleanupPromise.then(fn, fn);
        }
        return cleanupPromise;
      };
      const finishWithError = (err) => {
        if (settled) {
          return cleanupPromise ?? Promise.resolve();
        }
        settled = true;
        return terminateAndSettle(() => reject(err));
      };
      const task = {
        cancel: finishWithError
      };
      this.activeTasks.add(task);
      if (options.signal) {
        options.signal.addEventListener("abort", onAbort, { once: true });
      }
      timer = setTimeout(() => {
        void finishWithError(
          new ImageOcrError(
            "OCR_TIMEOUT",
            "Image OCR extraction exceeded processing time limits and was terminated.",
            413
          )
        );
      }, effectiveTimeoutMs);
      timer.unref();
      void (async () => {
        try {
          langHandlePromise = prepareOfflineTrainedDataDir();
          const createdHandle = await langHandlePromise;
          if (settled || this.disposed || options.signal?.aborted) {
            await createdHandle.cleanup().catch(() => {
            });
            if (!settled) {
              await finishWithError(
                this.disposed ? new ImageOcrError(
                  "OCR_SERVICE_DISPOSED",
                  "Image OCR service is shutting down.",
                  503
                ) : new ImageOcrError(
                  "OCR_ABORTED",
                  "Image OCR extraction was cancelled during processing.",
                  400
                )
              );
            }
            return;
          }
          langHandle = createdHandle;
          const spawnedWorker = this.spawnOuterWorker();
          if (settled || this.disposed || options.signal?.aborted) {
            await spawnedWorker.terminate().catch(() => {
            });
            await createdHandle.cleanup().catch(() => {
            });
            if (!settled) {
              await finishWithError(
                this.disposed ? new ImageOcrError(
                  "OCR_SERVICE_DISPOSED",
                  "Image OCR service is shutting down.",
                  503
                ) : new ImageOcrError(
                  "OCR_ABORTED",
                  "Image OCR extraction was cancelled during processing.",
                  400
                )
              );
            }
            return;
          }
          worker = spawnedWorker;
          worker.on("message", onMessage);
          worker.on("error", onError);
          worker.on("exit", onExit);
          const workerOptions = {
            ...options.expectedType ? { expectedType: options.expectedType } : {},
            maxWidth: options.maxWidth ?? this.maxWidth,
            maxHeight: options.maxHeight ?? this.maxHeight,
            maxPixels: options.maxPixels ?? this.maxPixels,
            maxDimensionPx: options.maxDimensionPx ?? this.maxDimensionPx,
            maxOutputChars: options.maxOutputChars ?? this.maxOutputChars,
            maxOrientationCandidates: options.maxOrientationCandidates ?? this.maxOrientationCandidates,
            timeoutMs: effectiveTimeoutMs,
            ...options.initTimeoutMs !== void 0 ? { initTimeoutMs: options.initTimeoutMs } : {},
            ...options.psmMode !== void 0 ? { psmMode: options.psmMode } : {}
          };
          const request = {
            id: requestId,
            bytes: transferableBytes,
            preparedLangPath: createdHandle.langPath,
            options: workerOptions
          };
          worker.postMessage(request, [transferableBytes.buffer]);
        } catch (err) {
          if (err instanceof ImageOcrError) {
            await finishWithError(err);
            return;
          }
          await finishWithError(
            new ImageOcrError(
              "INTERNAL_OCR_ERROR",
              "Unable to dispatch image for OCR processing.",
              500
            )
          );
        }
      })();
    });
  }
  async extractFromTempStore(tempStore, documentId, options = {}) {
    if (this.disposed) {
      throw new ImageOcrError(
        "OCR_SERVICE_DISPOSED",
        "Image OCR service is shutting down.",
        503
      );
    }
    const stored = tempStore.getInternal(documentId);
    if (!stored) {
      throw new ImageOcrError(
        "DOCUMENT_NOT_FOUND",
        "Uploaded document was not found or has expired.",
        404
      );
    }
    if (stored.fileType === "pdf") {
      throw new ImageOcrError(
        "UNSUPPORTED_IMAGE_INPUT",
        "Image OCR only supports JPEG, PNG, and WEBP image documents.",
        400
      );
    }
    return this.extractFromBuffer(stored.buffer, {
      ...options,
      expectedType: stored.fileType
    });
  }
  dispose() {
    if (!this.disposePromise) {
      this.disposed = true;
      const cleanups = [];
      for (const task of Array.from(this.activeTasks)) {
        cleanups.push(
          task.cancel(
            new ImageOcrError(
              "OCR_SERVICE_DISPOSED",
              "Image OCR service is shutting down.",
              503
            )
          )
        );
      }
      this.disposePromise = Promise.allSettled(cleanups).then(() => void 0);
    }
    return this.disposePromise;
  }
};

// server/noticeExtractionMapper.ts
var OCR_CONFIDENCE_HIGH_MIN = 75;
var OCR_CONFIDENCE_MEDIUM_MIN = 60;
var OCR_CONFIDENCE_DISCLAIMER = "Confidence reflects character recognition certainty only and does not guarantee factual correctness.";
var DEFAULT_PARTIAL_WARNING = "Some text or table regions in the notice could not be reliably extracted. Please verify the result against the original image.";
var DEFAULT_LOW_CONFIDENCE_WARNING = "Text recognition confidence is low for this image. Please review the extracted text carefully against the original notice.";
var SUPPORTED_IMAGE_TYPES = /* @__PURE__ */ new Set([
  "jpeg",
  "png",
  "webp"
]);
var VALID_ORIENTATIONS = /* @__PURE__ */ new Set([0, 90, 180, 270]);
var INTERNAL_LEAK_PATTERN = /(\bworker\b|worker_threads|tesseract|traineddata|langpath|noticelens-ocr-lang-|node_modules|maxoldgenerationsize|maxyounggenerationsize|err_worker_|stack\b|\bat\s+[a-z0-9_$.]+\s*\(|(?:\/[a-z0-9._-]+){2,}|[a-z]:\\)/i;
var IMAGE_OCR_ERROR_MAP = {
  DOCUMENT_NOT_FOUND: {
    httpStatus: 404,
    code: "DOCUMENT_NOT_FOUND",
    error: "Document Not Found",
    message: "Uploaded document was not found or has expired."
  },
  UNSUPPORTED_IMAGE_INPUT: {
    httpStatus: 400,
    code: "UNSUPPORTED_DOCUMENT",
    error: "Unsupported Document",
    message: "Image text extraction only supports valid JPEG, PNG, and WEBP images."
  },
  MALFORMED_IMAGE: {
    httpStatus: 400,
    code: "INVALID_REQUEST",
    error: "Invalid Document",
    message: "The uploaded image file is corrupted, truncated, or cannot be decoded."
  },
  OCR_ABORTED: {
    httpStatus: 400,
    code: "INVALID_REQUEST",
    error: "Extraction Cancelled",
    message: "Image text extraction was cancelled before completion."
  },
  DIMENSION_LIMIT_EXCEEDED: {
    httpStatus: 413,
    code: "DOCUMENT_PROCESSING_LIMIT_OR_TIMEOUT",
    error: "Document Complexity Exceeded",
    message: "Image dimensions exceed the maximum allowed size for text extraction."
  },
  PIXEL_LIMIT_EXCEEDED: {
    httpStatus: 413,
    code: "DOCUMENT_PROCESSING_LIMIT_OR_TIMEOUT",
    error: "Document Complexity Exceeded",
    message: "Image resolution exceeds the maximum allowed limit for text extraction."
  },
  OCR_OUTPUT_LIMIT_EXCEEDED: {
    httpStatus: 413,
    code: "DOCUMENT_PROCESSING_LIMIT_OR_TIMEOUT",
    error: "Output Limit Exceeded",
    message: "Extracted text exceeds the maximum allowed response size limit."
  },
  OCR_TIMEOUT: {
    httpStatus: 413,
    code: "DOCUMENT_PROCESSING_LIMIT_OR_TIMEOUT",
    error: "Processing Timeout",
    message: "Image text extraction exceeded processing time limits and was stopped."
  },
  WORKER_MEMORY_EXCEEDED: {
    httpStatus: 413,
    code: "DOCUMENT_PROCESSING_LIMIT_OR_TIMEOUT",
    error: "Document Complexity Exceeded",
    message: "The uploaded image exceeded safe memory limits during text extraction."
  },
  EMPTY_OCR_OUTPUT: {
    httpStatus: 422,
    code: "EMPTY_OR_UNREADABLE_DOCUMENT",
    error: "Unreadable Document",
    message: "No readable text could be extracted from the uploaded image."
  },
  UNUSABLE_OCR_OUTPUT: {
    httpStatus: 422,
    code: "EMPTY_OR_UNREADABLE_DOCUMENT",
    error: "Unreadable Document",
    message: "Extracted image text had insufficient clarity or confidence to use reliably."
  },
  OCR_CAPACITY_UNAVAILABLE: {
    httpStatus: 503,
    code: "SERVICE_UNAVAILABLE",
    error: "Service Busy",
    message: "Text extraction capacity is currently busy. Please try again shortly.",
    retryAfterSeconds: 5
  },
  OCR_SERVICE_DISPOSED: {
    httpStatus: 503,
    code: "SERVICE_UNAVAILABLE",
    error: "Service Unavailable",
    message: "Server is shutting down. Please retry shortly.",
    retryAfterSeconds: 5
  },
  OCR_LANGUAGE_DATA_ERROR: {
    httpStatus: 500,
    code: "INTERNAL_PROCESSING_ERROR",
    error: "Internal Server Error",
    message: "Unable to extract text from the uploaded image due to an internal processing configuration error."
  },
  INTERNAL_OCR_ERROR: {
    httpStatus: 500,
    code: "INTERNAL_PROCESSING_ERROR",
    error: "Internal Server Error",
    message: "Unable to extract text from the uploaded image due to an unexpected processing error."
  }
};
var FALLBACK_INTERNAL_ERROR = {
  httpStatus: 500,
  code: "INTERNAL_PROCESSING_ERROR",
  error: "Internal Server Error",
  message: "Unable to extract text from the uploaded image due to an unexpected processing error."
};
function classifyOcrConfidenceBand(score) {
  if (score >= OCR_CONFIDENCE_HIGH_MIN) {
    return "high";
  }
  if (score >= OCR_CONFIDENCE_MEDIUM_MIN) {
    return "medium";
  }
  return "low";
}
function sanitizePublicWarning(rawWarning, fallbackWarning) {
  if (typeof rawWarning !== "string") {
    return fallbackWarning;
  }
  const normalized = rawWarning.replace(/\s+/g, " ").trim();
  if (!normalized || normalized.length > 300) {
    return fallbackWarning;
  }
  if (INTERNAL_LEAK_PATTERN.test(normalized)) {
    return fallbackWarning;
  }
  return normalized;
}
function buildMappedError(descriptor, documentId) {
  const safeDocumentId = typeof documentId === "string" && documentId.trim().length > 0 ? documentId.trim() : void 0;
  return {
    httpStatus: descriptor.httpStatus,
    ...descriptor.retryAfterSeconds !== void 0 ? { retryAfterSeconds: descriptor.retryAfterSeconds } : {},
    body: {
      error: descriptor.error,
      code: descriptor.code,
      message: descriptor.message,
      ...safeDocumentId ? { documentId: safeDocumentId } : {}
    }
  };
}
function mapImageOcrErrorToResponse(err, documentId) {
  if (err instanceof ImageOcrError) {
    const descriptor = Object.prototype.hasOwnProperty.call(
      IMAGE_OCR_ERROR_MAP,
      err.code
    ) ? IMAGE_OCR_ERROR_MAP[err.code] : FALLBACK_INTERNAL_ERROR;
    return buildMappedError(descriptor, documentId);
  }
  return buildMappedError(FALLBACK_INTERNAL_ERROR, documentId);
}
function mapImageOcrResultToResponse(input) {
  if (!input || typeof input.documentId !== "string" || input.documentId.trim().length === 0) {
    return {
      ok: false,
      ...buildMappedError({
        httpStatus: 400,
        code: "INVALID_REQUEST",
        error: "Invalid Request",
        message: "A valid document identifier is required for text extraction."
      })
    };
  }
  const documentId = input.documentId.trim();
  const result = input.result;
  if (!result || typeof result !== "object") {
    return {
      ok: false,
      ...buildMappedError(FALLBACK_INTERNAL_ERROR, documentId)
    };
  }
  if (typeof result.text !== "string" || result.text.trim().length === 0) {
    return {
      ok: false,
      ...buildMappedError(IMAGE_OCR_ERROR_MAP.EMPTY_OCR_OUTPUT, documentId)
    };
  }
  if (typeof result.confidence !== "number" || !Number.isFinite(result.confidence) || result.confidence < 0 || result.confidence > 100) {
    return {
      ok: false,
      ...buildMappedError(FALLBACK_INTERNAL_ERROR, documentId)
    };
  }
  if (typeof result.inkCoverageRatio !== "number" || !Number.isFinite(result.inkCoverageRatio) || result.inkCoverageRatio < 0 || result.inkCoverageRatio > 1) {
    return {
      ok: false,
      ...buildMappedError(FALLBACK_INTERNAL_ERROR, documentId)
    };
  }
  if (result.status !== "extracted" && result.status !== "partial") {
    return {
      ok: false,
      ...buildMappedError(FALLBACK_INTERNAL_ERROR, documentId)
    };
  }
  if (typeof result.isComplete !== "boolean") {
    return {
      ok: false,
      ...buildMappedError(FALLBACK_INTERNAL_ERROR, documentId)
    };
  }
  if (!result.sourceType || !SUPPORTED_IMAGE_TYPES.has(result.sourceType)) {
    return {
      ok: false,
      ...buildMappedError(
        IMAGE_OCR_ERROR_MAP.UNSUPPORTED_IMAGE_INPUT,
        documentId
      )
    };
  }
  if (result.languageMode !== "eng+hin" || typeof result.width !== "number" || !Number.isFinite(result.width) || result.width <= 0 || typeof result.height !== "number" || !Number.isFinite(result.height) || result.height <= 0 || result.selectedOrientation === void 0 || !VALID_ORIENTATIONS.has(result.selectedOrientation) || typeof result.durationMs !== "number" || !Number.isFinite(result.durationMs) || result.durationMs < 0) {
    return {
      ok: false,
      ...buildMappedError(FALLBACK_INTERNAL_ERROR, documentId)
    };
  }
  const confidenceScore = Number(result.confidence.toFixed(2));
  const confidenceBand = classifyOcrConfidenceBand(confidenceScore);
  const inkCoverageRatio = Number(result.inkCoverageRatio.toFixed(3));
  let extractionStatus;
  let isComplete;
  let warning;
  if (confidenceScore < OCR_CONFIDENCE_MEDIUM_MIN) {
    extractionStatus = "low_confidence";
    isComplete = false;
    warning = sanitizePublicWarning(
      result.completenessWarning,
      DEFAULT_LOW_CONFIDENCE_WARNING
    );
    if (!/confidence|low/i.test(warning)) {
      warning = DEFAULT_LOW_CONFIDENCE_WARNING;
    }
  } else if (result.status === "partial" || result.isComplete === false) {
    extractionStatus = "partial";
    isComplete = false;
    warning = sanitizePublicWarning(
      result.completenessWarning,
      DEFAULT_PARTIAL_WARNING
    );
  } else {
    extractionStatus = "complete";
    isComplete = true;
    warning = void 0;
  }
  const body = {
    documentId,
    sourceType: result.sourceType,
    pipeline: "image_ocr",
    extractionStatus,
    isComplete,
    text: result.text,
    confidence: {
      score: confidenceScore,
      band: confidenceBand,
      disclaimer: OCR_CONFIDENCE_DISCLAIMER
    },
    completeness: {
      isComplete,
      inkCoverageRatio
    },
    ...warning !== void 0 ? { warning } : {},
    sourceMetadata: {
      languageMode: "eng+hin",
      width: Math.floor(result.width),
      height: Math.floor(result.height),
      selectedOrientation: result.selectedOrientation,
      orientationCorrected: typeof result.orientationFallbackUsed === "boolean" ? result.orientationFallbackUsed || result.selectedOrientation !== 0 : result.selectedOrientation !== 0,
      durationMs: Math.max(0, Math.floor(result.durationMs))
    }
  };
  return {
    ok: true,
    httpStatus: 200,
    body
  };
}

// server/pdfTextExtractor.ts
import * as pdfjsLib from "pdfjs-dist/legacy/build/pdf.mjs";
var MAX_PDF_EXTRACTION_PAGES = MAX_PDF_PAGES;
var DEFAULT_PDF_EXTRACTION_TIMEOUT_MS = 1e4;
var PdfExtractionError = class extends Error {
  constructor(code, message, statusCode) {
    super(message);
    this.name = "PdfExtractionError";
    this.code = code;
    this.statusCode = statusCode;
  }
};
var IMAGE_OPERATOR_CODES = /* @__PURE__ */ new Set([
  pdfjsLib.OPS.paintImageXObject,
  pdfjsLib.OPS.paintInlineImageXObject,
  pdfjsLib.OPS.paintImageMaskXObject,
  pdfjsLib.OPS.paintImageXObjectRepeat,
  pdfjsLib.OPS.paintImageMaskXObjectRepeat
]);
var VISUAL_NON_TEXT_OPERATOR_CODES = /* @__PURE__ */ new Set([
  ...IMAGE_OPERATOR_CODES,
  pdfjsLib.OPS.paintFormXObjectBegin,
  pdfjsLib.OPS.stroke,
  pdfjsLib.OPS.closeStroke,
  pdfjsLib.OPS.fill,
  pdfjsLib.OPS.eoFill,
  pdfjsLib.OPS.fillStroke,
  pdfjsLib.OPS.eoFillStroke,
  pdfjsLib.OPS.closeFillStroke,
  pdfjsLib.OPS.closeEOFillStroke,
  pdfjsLib.OPS.shadingFill
]);

// server/pdfExtractionMapper.ts
var PDF_ERROR_MAP = {
  DOCUMENT_NOT_FOUND: {
    httpStatus: 404,
    code: "DOCUMENT_NOT_FOUND",
    error: "Document Not Found",
    message: "Uploaded document was not found or has expired."
  },
  UNSUPPORTED_DOCUMENT_TYPE: {
    httpStatus: 400,
    code: "UNSUPPORTED_DOCUMENT",
    error: "Unsupported Document",
    message: "Native PDF text extraction only supports valid PDF documents."
  },
  MALFORMED_PDF: {
    httpStatus: 400,
    code: "INVALID_REQUEST",
    error: "Invalid Document",
    message: "The uploaded PDF file is malformed, corrupted, or cannot be read."
  },
  ENCRYPTED_PDF: {
    httpStatus: 400,
    code: "INVALID_REQUEST",
    error: "Invalid Document",
    message: "Encrypted or password-protected PDF files are not supported."
  },
  EXTRACTION_ABORTED: {
    httpStatus: 400,
    code: "INVALID_REQUEST",
    error: "Extraction Cancelled",
    message: "PDF text extraction was cancelled before completion."
  },
  PAGE_LIMIT_EXCEEDED: {
    httpStatus: 413,
    code: "DOCUMENT_PROCESSING_LIMIT_OR_TIMEOUT",
    error: "Document Complexity Exceeded",
    message: "PDF exceeds the maximum allowed page limit for text extraction."
  },
  EXTRACTION_TIMEOUT: {
    httpStatus: 413,
    code: "DOCUMENT_PROCESSING_LIMIT_OR_TIMEOUT",
    error: "Processing Timeout",
    message: "PDF text extraction exceeded processing time limits and was stopped."
  },
  WORKER_MEMORY_EXCEEDED: {
    httpStatus: 413,
    code: "DOCUMENT_PROCESSING_LIMIT_OR_TIMEOUT",
    error: "Document Complexity Exceeded",
    message: "The uploaded PDF exceeded safe memory limits during text extraction."
  },
  EXTRACTION_CAPACITY_UNAVAILABLE: {
    httpStatus: 503,
    code: "SERVICE_UNAVAILABLE",
    error: "Service Busy",
    message: "Text extraction capacity is currently busy. Please try again shortly.",
    retryAfterSeconds: 5
  },
  EXTRACTION_SERVICE_DISPOSED: {
    httpStatus: 503,
    code: "SERVICE_UNAVAILABLE",
    error: "Service Unavailable",
    message: "Server is shutting down. Please retry shortly.",
    retryAfterSeconds: 5
  },
  INTERNAL_EXTRACTION_ERROR: {
    httpStatus: 500,
    code: "INTERNAL_PROCESSING_ERROR",
    error: "Internal Server Error",
    message: "Unable to extract text from the uploaded PDF due to an unexpected processing error."
  }
};
var FALLBACK_INTERNAL_PDF_ERROR = {
  httpStatus: 500,
  code: "INTERNAL_PROCESSING_ERROR",
  error: "Internal Server Error",
  message: "Unable to extract text from the uploaded PDF due to an unexpected processing error."
};
var EMPTY_PDF_DESCRIPTOR = {
  httpStatus: 422,
  code: "EMPTY_OR_UNREADABLE_DOCUMENT",
  error: "Unreadable Document",
  message: "No readable native text could be extracted from the uploaded PDF."
};
var NON_NATIVE_IMAGES_PDF_DESCRIPTOR = {
  httpStatus: 422,
  code: "EMPTY_OR_UNREADABLE_DOCUMENT",
  error: "Unreadable Document",
  message: "No extractable native text was found in this PDF. The document contains image-based pages without readable native text."
};
var NON_NATIVE_TEXT_PDF_DESCRIPTOR = {
  httpStatus: 422,
  code: "EMPTY_OR_UNREADABLE_DOCUMENT",
  error: "Unreadable Document",
  message: "No extractable native text was found in this PDF; the pages contain insufficient readable text or non-native graphics."
};
function buildMappedPdfError(descriptor, documentId) {
  const safeDocumentId = typeof documentId === "string" && documentId.trim().length > 0 ? documentId.trim() : void 0;
  return {
    httpStatus: descriptor.httpStatus,
    ...descriptor.retryAfterSeconds !== void 0 ? { retryAfterSeconds: descriptor.retryAfterSeconds } : {},
    body: {
      error: descriptor.error,
      code: descriptor.code,
      message: descriptor.message,
      ...safeDocumentId ? { documentId: safeDocumentId } : {}
    }
  };
}
function isValidPageList(value, pageCount) {
  if (!Array.isArray(value)) {
    return false;
  }
  const seen = /* @__PURE__ */ new Set();
  for (const item of value) {
    if (typeof item !== "number" || !Number.isInteger(item) || item < 1 || item > pageCount || seen.has(item)) {
      return false;
    }
    seen.add(item);
  }
  return true;
}
function mapPageClassificationToStatus(classification) {
  if (classification === "native_text") {
    return "native_text";
  }
  if (classification === "blank") {
    return "blank";
  }
  return "non_native_or_blank_text";
}
function validateAndMapPages(pages, pageCount, nativeSet, unextractedSet, blankSet) {
  if (!Array.isArray(pages) || pages.length !== pageCount) {
    return null;
  }
  const seenPages = /* @__PURE__ */ new Set();
  const mapped = [];
  for (const rawPage of pages) {
    if (!rawPage || typeof rawPage !== "object") {
      return null;
    }
    const page = rawPage;
    if (typeof page.pageNumber !== "number" || !Number.isInteger(page.pageNumber) || page.pageNumber < 1 || page.pageNumber > pageCount || seenPages.has(page.pageNumber)) {
      return null;
    }
    seenPages.add(page.pageNumber);
    if (page.classification !== "native_text" && page.classification !== "requires_ocr" && page.classification !== "blank") {
      return null;
    }
    if (typeof page.requiresOcr !== "boolean" || typeof page.hasImages !== "boolean" || typeof page.characterCount !== "number" || !Number.isFinite(page.characterCount) || page.characterCount < 0 || typeof page.meaningfulCharacterCount !== "number" || !Number.isFinite(page.meaningfulCharacterCount) || page.meaningfulCharacterCount < 0) {
      return null;
    }
    if (page.text !== void 0 && typeof page.text !== "string") {
      return null;
    }
    if (page.classification === "native_text") {
      if (page.requiresOcr || !nativeSet.has(page.pageNumber)) {
        return null;
      }
    } else if (page.classification === "requires_ocr") {
      if (!page.requiresOcr || !unextractedSet.has(page.pageNumber)) {
        return null;
      }
    } else {
      if (page.requiresOcr || !blankSet.has(page.pageNumber)) {
        return null;
      }
    }
    mapped.push({
      pageNumber: page.pageNumber,
      status: mapPageClassificationToStatus(page.classification),
      hasExtractableText: page.classification === "native_text",
      characterCount: Math.floor(page.characterCount),
      meaningfulCharacterCount: Math.floor(page.meaningfulCharacterCount),
      hasImages: page.hasImages
    });
  }
  mapped.sort((a, b) => a.pageNumber - b.pageNumber);
  return mapped;
}
function buildPartialPdfWarning(pageCount, extractedPageCount, unextractedPages, hasImagesOnUnextracted) {
  if (unextractedPages.length === 0) {
    return `Only ${extractedPageCount} of ${pageCount} pages yielded complete native text. Please verify the result against the original PDF.`;
  }
  const pageLabel = unextractedPages.length === 1 ? "page" : "pages";
  const listStr = unextractedPages.join(", ");
  const reason = hasImagesOnUnextracted ? "contain image-based or non-native content" : "contain non-native graphics or insufficient readable native text";
  return `Native text was extracted from ${extractedPageCount} of ${pageCount} pages. Unextracted ${pageLabel} ${listStr} ${reason}.`;
}
function mapPdfExtractionErrorToResponse(err, documentId) {
  if (err instanceof PdfExtractionError) {
    const descriptor = Object.prototype.hasOwnProperty.call(
      PDF_ERROR_MAP,
      err.code
    ) ? PDF_ERROR_MAP[err.code] : FALLBACK_INTERNAL_PDF_ERROR;
    return buildMappedPdfError(descriptor, documentId);
  }
  return buildMappedPdfError(FALLBACK_INTERNAL_PDF_ERROR, documentId);
}
function mapPdfExtractionResultToResponse(input) {
  if (!input || typeof input.documentId !== "string" || input.documentId.trim().length === 0) {
    return {
      ok: false,
      ...buildMappedPdfError({
        httpStatus: 400,
        code: "INVALID_REQUEST",
        error: "Invalid Request",
        message: "A valid document identifier is required for text extraction."
      })
    };
  }
  const documentId = input.documentId.trim();
  const result = input.result;
  if (!result || typeof result !== "object") {
    return {
      ok: false,
      ...buildMappedPdfError(FALLBACK_INTERNAL_PDF_ERROR, documentId)
    };
  }
  if (result.status !== "extracted" && result.status !== "partial_ocr_required" && result.status !== "ocr_required" && result.status !== "empty") {
    return {
      ok: false,
      ...buildMappedPdfError(FALLBACK_INTERNAL_PDF_ERROR, documentId)
    };
  }
  if (typeof result.pageCount !== "number" || !Number.isInteger(result.pageCount) || result.pageCount < 1 || typeof result.durationMs !== "number" || !Number.isFinite(result.durationMs) || result.durationMs < 0 || typeof result.fullText !== "string") {
    return {
      ok: false,
      ...buildMappedPdfError(FALLBACK_INTERNAL_PDF_ERROR, documentId)
    };
  }
  if (!isValidPageList(result.nativeTextPages, result.pageCount) || !isValidPageList(result.ocrRequiredPages, result.pageCount) || !isValidPageList(result.blankPages, result.pageCount)) {
    return {
      ok: false,
      ...buildMappedPdfError(FALLBACK_INTERNAL_PDF_ERROR, documentId)
    };
  }
  const nativeSet = new Set(result.nativeTextPages);
  const unextractedSet = new Set(result.ocrRequiredPages);
  const blankSet = new Set(result.blankPages);
  if (nativeSet.size + unextractedSet.size + blankSet.size !== result.pageCount) {
    return {
      ok: false,
      ...buildMappedPdfError(FALLBACK_INTERNAL_PDF_ERROR, documentId)
    };
  }
  for (const p of nativeSet) {
    if (unextractedSet.has(p) || blankSet.has(p)) {
      return {
        ok: false,
        ...buildMappedPdfError(FALLBACK_INTERNAL_PDF_ERROR, documentId)
      };
    }
  }
  for (const p of unextractedSet) {
    if (blankSet.has(p)) {
      return {
        ok: false,
        ...buildMappedPdfError(FALLBACK_INTERNAL_PDF_ERROR, documentId)
      };
    }
  }
  const mappedPages = validateAndMapPages(
    result.pages,
    result.pageCount,
    nativeSet,
    unextractedSet,
    blankSet
  );
  if (!mappedPages) {
    return {
      ok: false,
      ...buildMappedPdfError(FALLBACK_INTERNAL_PDF_ERROR, documentId)
    };
  }
  const sortedNativePages = [...result.nativeTextPages].sort((a, b) => a - b);
  const sortedUnextractedPages = [...result.ocrRequiredPages].sort(
    (a, b) => a - b
  );
  const sortedBlankPages = [...result.blankPages].sort((a, b) => a - b);
  const hasImagesOnUnextracted = mappedPages.some(
    (page) => unextractedSet.has(page.pageNumber) && page.hasImages
  );
  if (result.status === "ocr_required" || result.status === "empty" || sortedNativePages.length === 0 || result.fullText.trim().length === 0) {
    if (result.status === "ocr_required" || sortedUnextractedPages.length > 0) {
      return {
        ok: false,
        ...buildMappedPdfError(
          hasImagesOnUnextracted ? NON_NATIVE_IMAGES_PDF_DESCRIPTOR : NON_NATIVE_TEXT_PDF_DESCRIPTOR,
          documentId
        )
      };
    }
    return {
      ok: false,
      ...buildMappedPdfError(EMPTY_PDF_DESCRIPTOR, documentId)
    };
  }
  const isPartial = result.status === "partial_ocr_required" || sortedUnextractedPages.length > 0;
  const extractionStatus = isPartial ? "partial" : "complete";
  const isComplete = !isPartial;
  const warning = isPartial ? buildPartialPdfWarning(
    result.pageCount,
    sortedNativePages.length,
    sortedUnextractedPages,
    hasImagesOnUnextracted
  ) : void 0;
  const body = {
    documentId,
    sourceType: "pdf",
    pipeline: "pdf_native",
    extractionStatus,
    isComplete,
    text: result.fullText,
    completeness: {
      isComplete,
      pageCount: result.pageCount,
      extractedPageCount: sortedNativePages.length,
      nativeTextPages: sortedNativePages,
      unextractedPages: sortedUnextractedPages,
      blankPages: sortedBlankPages,
      textNormalization: "whitespace_and_line_breaks",
      pageBoundarySeparator: "\n\n"
    },
    ...warning !== void 0 ? { warning } : {},
    sourceMetadata: {
      extractor: "pdfjs_native",
      activeScriptingDisabled: true,
      pageCount: result.pageCount,
      extractedPageCount: sortedNativePages.length,
      durationMs: Math.max(0, Math.floor(result.durationMs)),
      pages: mappedPages
    }
  };
  return {
    ok: true,
    httpStatus: 200,
    body
  };
}

// server/pdfExtractionService.ts
import { Worker as Worker2 } from "node:worker_threads";
var DEFAULT_MAX_CONCURRENT_PDF_EXTRACTIONS = 2;
var DEFAULT_EXTRACTION_WORKER_OLD_GEN_MB = 256;
var DEFAULT_EXTRACTION_WORKER_YOUNG_GEN_MB = 32;
var DEFAULT_WORKER_SCRIPT_URL = new URL(
  import.meta.url.endsWith(".ts") ? "./pdfExtractionWorker.ts" : "./pdfExtractionWorker.js",
  import.meta.url
);
var PdfExtractionService = class {
  constructor(options = {}) {
    this.idleWorkers = [];
    this.idleWorkerCleanup = /* @__PURE__ */ new Map();
    this.activeTasks = /* @__PURE__ */ new Set();
    this.exitedWorkers = /* @__PURE__ */ new WeakSet();
    this.workerExitPromises = /* @__PURE__ */ new WeakMap();
    this.terminatingIdleWorkers = /* @__PURE__ */ new Set();
    this.pendingIdleTerminations = /* @__PURE__ */ new Set();
    this.nextRequestId = 1;
    this.disposed = false;
    this.disposePromise = null;
    this.maxConcurrentExtractions = Math.max(
      1,
      Math.floor(
        options.maxConcurrentExtractions ?? DEFAULT_MAX_CONCURRENT_PDF_EXTRACTIONS
      )
    );
    this.timeoutMs = Math.max(
      10,
      Math.floor(options.timeoutMs ?? DEFAULT_PDF_EXTRACTION_TIMEOUT_MS)
    );
    this.maxPages = Math.max(
      1,
      Math.floor(options.maxPages ?? MAX_PDF_EXTRACTION_PAGES)
    );
    this.minNativeTextChars = options.minNativeTextChars;
    this.workerResourceLimits = options.workerResourceLimits ?? {
      maxOldGenerationSizeMb: DEFAULT_EXTRACTION_WORKER_OLD_GEN_MB,
      maxYoungGenerationSizeMb: DEFAULT_EXTRACTION_WORKER_YOUNG_GEN_MB,
      stackSizeMb: 4
    };
    this.workerScriptUrl = options.workerScriptUrl ?? DEFAULT_WORKER_SCRIPT_URL;
  }
  isDisposed() {
    return this.disposed;
  }
  getStats() {
    return {
      active: this.activeTasks.size,
      idle: this.idleWorkers.length,
      maxConcurrent: this.maxConcurrentExtractions
    };
  }
  createWorker() {
    const worker = new Worker2(this.workerScriptUrl, {
      resourceLimits: this.workerResourceLimits
    });
    worker.unref();
    return worker;
  }
  detachIdleListeners(worker) {
    const cleanup = this.idleWorkerCleanup.get(worker);
    if (cleanup) {
      cleanup();
      this.idleWorkerCleanup.delete(worker);
    }
  }
  hasWorkerExited(worker) {
    return this.exitedWorkers.has(worker) || worker.threadId === -1;
  }
  observeWorkerExit(worker) {
    const existing = this.workerExitPromises.get(worker);
    if (existing) {
      return existing;
    }
    if (this.hasWorkerExited(worker)) {
      const resolved = Promise.resolve();
      this.workerExitPromises.set(worker, resolved);
      return resolved;
    }
    const exitPromise = new Promise((resolve) => {
      const onExited = () => {
        this.exitedWorkers.add(worker);
        worker.off("exit", onExited);
        resolve();
      };
      worker.once("exit", onExited);
      if (this.hasWorkerExited(worker)) {
        onExited();
      }
    });
    this.workerExitPromises.set(worker, exitPromise);
    return exitPromise;
  }
  /**
   * Issues worker.terminate() and treats confirmed worker exit (threadId === -1
   * or an observed 'exit' event) as the decisive condition for cleanup.
   *
   * - If terminate() resolves early while the worker is alive, cleanup waits for exit.
   * - If terminate() rejects, throws synchronously, or never settles, rejections are
   *   handled safely and cleanup completes as soon as actual exit is confirmed.
   * - If neither exit nor termination occurs, cleanup stays pending so the worker
   *   remains tracked and active capacity cannot be exceeded.
   */
  confirmWorkerTermination(worker) {
    this.detachIdleListeners(worker);
    const exitPromise = this.observeWorkerExit(worker);
    let onContainmentError = null;
    if (!this.hasWorkerExited(worker)) {
      worker.ref();
      onContainmentError = () => {
      };
      worker.on("error", onContainmentError);
      void exitPromise.then(() => {
        if (onContainmentError) {
          worker.off("error", onContainmentError);
          onContainmentError = null;
        }
      });
    }
    try {
      Promise.resolve(worker.terminate()).catch(() => {
      });
    } catch {
    }
    return exitPromise;
  }
  terminateIdleWorker(worker) {
    this.detachIdleListeners(worker);
    if (this.hasWorkerExited(worker)) {
      return Promise.resolve();
    }
    this.terminatingIdleWorkers.add(worker);
    const termination = this.confirmWorkerTermination(worker).finally(() => {
      this.terminatingIdleWorkers.delete(worker);
      this.pendingIdleTerminations.delete(termination);
    });
    this.pendingIdleTerminations.add(termination);
    return termination;
  }
  acquireWorker() {
    while (this.idleWorkers.length > 0) {
      const existing = this.idleWorkers.pop();
      this.detachIdleListeners(existing);
      if (!this.hasWorkerExited(existing)) {
        this.observeWorkerExit(existing);
        existing.ref();
        return existing;
      }
    }
    const created = this.createWorker();
    this.observeWorkerExit(created);
    created.ref();
    return created;
  }
  releaseIdleWorker(worker) {
    if (this.disposed || this.hasWorkerExited(worker) || this.idleWorkers.length >= this.maxConcurrentExtractions) {
      void this.terminateIdleWorker(worker);
      return;
    }
    worker.unref();
    const onIdleExit = () => {
      const idx = this.idleWorkers.indexOf(worker);
      if (idx !== -1) {
        this.idleWorkers.splice(idx, 1);
      }
      this.detachIdleListeners(worker);
    };
    const onIdleError = () => {
      onIdleExit();
      void this.terminateIdleWorker(worker);
    };
    worker.once("exit", onIdleExit);
    worker.once("error", onIdleError);
    this.idleWorkerCleanup.set(worker, () => {
      worker.off("exit", onIdleExit);
      worker.off("error", onIdleError);
    });
    this.idleWorkers.push(worker);
  }
  async extractFromBuffer(buffer, options = {}) {
    if (this.disposed) {
      throw new PdfExtractionError(
        "EXTRACTION_SERVICE_DISPOSED",
        "PDF extraction service is shutting down.",
        503
      );
    }
    if (options.signal?.aborted) {
      throw new PdfExtractionError(
        "EXTRACTION_ABORTED",
        "PDF text extraction was cancelled before starting.",
        400
      );
    }
    if (this.activeTasks.size >= this.maxConcurrentExtractions) {
      throw new PdfExtractionError(
        "EXTRACTION_CAPACITY_UNAVAILABLE",
        "PDF extraction capacity is currently busy. Please try again shortly.",
        503
      );
    }
    const worker = this.acquireWorker();
    const requestId = this.nextRequestId++;
    const effectiveTimeoutMs = Math.max(
      10,
      Math.floor(options.timeoutMs ?? this.timeoutMs)
    );
    const transferableBytes = new Uint8Array(buffer.byteLength);
    transferableBytes.set(buffer);
    return new Promise((resolve, reject) => {
      let settled = false;
      let timer = null;
      let terminationPromise = null;
      const detachTaskListeners = () => {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        worker.off("message", onMessage);
        worker.off("error", onError);
        worker.off("exit", onExit);
        if (options.signal) {
          options.signal.removeEventListener("abort", onAbort);
        }
      };
      const terminateAndReleaseSlot = () => {
        if (!terminationPromise) {
          terminationPromise = this.confirmWorkerTermination(worker).finally(
            () => {
              this.activeTasks.delete(task);
            }
          );
        }
        return terminationPromise;
      };
      const finishWithTermination = (err) => {
        if (settled) {
          return terminationPromise ?? Promise.resolve();
        }
        settled = true;
        detachTaskListeners();
        return terminateAndReleaseSlot().then(() => {
          reject(err);
        });
      };
      const task = {
        worker,
        cancel: finishWithTermination
      };
      this.activeTasks.add(task);
      const onMessage = (msg) => {
        if (settled || msg.id !== requestId) {
          return;
        }
        settled = true;
        detachTaskListeners();
        this.activeTasks.delete(task);
        this.releaseIdleWorker(worker);
        if (msg.ok) {
          resolve(msg.result);
          return;
        }
        reject(
          new PdfExtractionError(
            msg.error.code,
            msg.error.message,
            msg.error.statusCode
          )
        );
      };
      const onError = (err) => {
        if (err?.code === "ERR_WORKER_OUT_OF_MEMORY") {
          void finishWithTermination(
            new PdfExtractionError(
              "WORKER_MEMORY_EXCEEDED",
              "PDF document exceeded safe memory limits during text extraction.",
              413
            )
          );
          return;
        }
        void finishWithTermination(
          new PdfExtractionError(
            "INTERNAL_EXTRACTION_ERROR",
            "Unable to extract text from the PDF document due to an unexpected worker error.",
            500
          )
        );
      };
      const onExit = (code) => {
        if (settled) {
          return;
        }
        if (this.disposed) {
          void finishWithTermination(
            new PdfExtractionError(
              "EXTRACTION_SERVICE_DISPOSED",
              "PDF extraction service is shutting down.",
              503
            )
          );
          return;
        }
        void finishWithTermination(
          new PdfExtractionError(
            "INTERNAL_EXTRACTION_ERROR",
            `PDF extraction worker exited unexpectedly (code ${code}).`,
            500
          )
        );
      };
      const onAbort = () => {
        void finishWithTermination(
          new PdfExtractionError(
            "EXTRACTION_ABORTED",
            "PDF text extraction was cancelled during processing.",
            400
          )
        );
      };
      worker.on("message", onMessage);
      worker.on("error", onError);
      worker.on("exit", onExit);
      if (options.signal) {
        options.signal.addEventListener("abort", onAbort, { once: true });
      }
      timer = setTimeout(() => {
        void finishWithTermination(
          new PdfExtractionError(
            "EXTRACTION_TIMEOUT",
            "PDF text extraction exceeded processing time limits and was terminated.",
            413
          )
        );
      }, effectiveTimeoutMs);
      timer.unref();
      const workerOptions = {
        maxPages: options.maxPages ?? this.maxPages,
        timeoutMs: effectiveTimeoutMs,
        ...options.minNativeTextChars !== void 0 || this.minNativeTextChars !== void 0 ? {
          minNativeTextChars: options.minNativeTextChars ?? this.minNativeTextChars
        } : {}
      };
      const request = {
        id: requestId,
        bytes: transferableBytes,
        options: workerOptions
      };
      try {
        worker.postMessage(request, [transferableBytes.buffer]);
      } catch {
        void finishWithTermination(
          new PdfExtractionError(
            "INTERNAL_EXTRACTION_ERROR",
            "Unable to dispatch PDF document for text extraction.",
            500
          )
        );
      }
    });
  }
  /**
   * Extracts native text from a temporarily stored document while keeping the
   * original buffer intact in TempDocumentStore (for downstream OCR if needed).
   */
  async extractFromTempStore(tempStore, documentId, options = {}) {
    if (this.disposed) {
      throw new PdfExtractionError(
        "EXTRACTION_SERVICE_DISPOSED",
        "PDF extraction service is shutting down.",
        503
      );
    }
    const stored = tempStore.getInternal(documentId);
    if (!stored) {
      throw new PdfExtractionError(
        "DOCUMENT_NOT_FOUND",
        "Uploaded document was not found or has expired.",
        404
      );
    }
    if (stored.fileType !== "pdf") {
      throw new PdfExtractionError(
        "UNSUPPORTED_DOCUMENT_TYPE",
        "Native PDF text extraction only supports PDF documents.",
        400
      );
    }
    return this.extractFromBuffer(stored.buffer, options);
  }
  dispose() {
    if (!this.disposePromise) {
      this.disposed = true;
      const cleanups = [];
      for (const task of Array.from(this.activeTasks)) {
        cleanups.push(
          task.cancel(
            new PdfExtractionError(
              "EXTRACTION_SERVICE_DISPOSED",
              "PDF extraction service is shutting down.",
              503
            )
          )
        );
      }
      while (this.idleWorkers.length > 0) {
        const worker = this.idleWorkers.pop();
        if (worker) {
          cleanups.push(this.terminateIdleWorker(worker));
        }
      }
      for (const pending of Array.from(this.pendingIdleTerminations)) {
        cleanups.push(pending);
      }
      this.disposePromise = Promise.allSettled(cleanups).then(() => void 0);
    }
    return this.disposePromise;
  }
};

// server/rateLimiter.ts
var DEFAULT_WINDOW_MS = 60 * 1e3;
var DEFAULT_MAX_REQUESTS = 20;
var DEFAULT_MAX_KEYS = 1e3;
var UploadRateLimiter = class {
  constructor(options = {}) {
    this.buckets = /* @__PURE__ */ new Map();
    this.windowMs = Math.max(100, options.windowMs ?? DEFAULT_WINDOW_MS);
    this.maxRequests = Math.max(1, options.maxRequests ?? DEFAULT_MAX_REQUESTS);
    this.maxKeys = Math.max(1, options.maxKeys ?? DEFAULT_MAX_KEYS);
    this.now = options.now ?? (() => Date.now());
  }
  purgeExpired(currentTime = this.now()) {
    let removed = 0;
    for (const [key, bucket] of this.buckets.entries()) {
      if (bucket.resetAt <= currentTime) {
        this.buckets.delete(key);
        removed += 1;
      }
    }
    return removed;
  }
  getEarliestResetAt(currentTime) {
    let earliest = currentTime + this.windowMs;
    let found = false;
    for (const bucket of this.buckets.values()) {
      if (!found || bucket.resetAt < earliest) {
        earliest = bucket.resetAt;
        found = true;
      }
    }
    return earliest;
  }
  consume(key) {
    const currentTime = this.now();
    const existing = this.buckets.get(key);
    if (existing && existing.resetAt > currentTime) {
      if (existing.count >= this.maxRequests) {
        const retryAfterSeconds = Math.max(
          1,
          Math.ceil((existing.resetAt - currentTime) / 1e3)
        );
        return {
          allowed: false,
          limit: this.maxRequests,
          remaining: 0,
          retryAfterSeconds,
          resetAt: existing.resetAt
        };
      }
      existing.count += 1;
      return {
        allowed: true,
        limit: this.maxRequests,
        remaining: Math.max(0, this.maxRequests - existing.count),
        retryAfterSeconds: 0,
        resetAt: existing.resetAt
      };
    }
    if (existing) {
      this.buckets.delete(key);
    }
    if (this.buckets.size >= this.maxKeys) {
      this.purgeExpired(currentTime);
    }
    if (this.buckets.size >= this.maxKeys) {
      const earliestResetAt = this.getEarliestResetAt(currentTime);
      const retryAfterSeconds = Math.max(
        1,
        Math.ceil((earliestResetAt - currentTime) / 1e3)
      );
      return {
        allowed: false,
        limit: this.maxRequests,
        remaining: 0,
        retryAfterSeconds,
        resetAt: earliestResetAt,
        capacityLimited: true
      };
    }
    const resetAt = currentTime + this.windowMs;
    this.buckets.set(key, { count: 1, resetAt });
    return {
      allowed: true,
      limit: this.maxRequests,
      remaining: Math.max(0, this.maxRequests - 1),
      retryAfterSeconds: 0,
      resetAt
    };
  }
  getTrackedKeyCount() {
    this.purgeExpired();
    return this.buckets.size;
  }
  clear() {
    this.buckets.clear();
  }
};

// server/structuralValidation.ts
import { Worker as Worker3 } from "node:worker_threads";
var DEFAULT_WORKER_SCRIPT_URL2 = new URL(
  import.meta.url.endsWith(".ts") ? "./structuralValidationWorker.ts" : "./structuralValidationWorker.js",
  import.meta.url
);
var StructuralValidationService = class {
  constructor(options = {}) {
    this.idleWorkers = [];
    this.activeTasks = /* @__PURE__ */ new Set();
    this.nextRequestId = 1;
    this.disposed = false;
    this.maxConcurrentValidations = Math.max(
      1,
      Math.floor(
        options.maxConcurrentValidations ?? DEFAULT_MAX_CONCURRENT_VALIDATIONS
      )
    );
    this.timeoutMs = Math.max(
      10,
      Math.floor(options.timeoutMs ?? DEFAULT_VALIDATION_TIMEOUT_MS)
    );
    this.limits = options.limits ?? {};
    this.workerResourceLimits = options.workerResourceLimits ?? {
      maxOldGenerationSizeMb: DEFAULT_WORKER_OLD_GEN_MB,
      maxYoungGenerationSizeMb: DEFAULT_WORKER_YOUNG_GEN_MB,
      stackSizeMb: 4
    };
    this.workerScriptUrl = options.workerScriptUrl ?? DEFAULT_WORKER_SCRIPT_URL2;
  }
  isDisposed() {
    return this.disposed;
  }
  getStats() {
    return {
      active: this.activeTasks.size,
      idle: this.idleWorkers.length,
      maxConcurrent: this.maxConcurrentValidations
    };
  }
  createWorker() {
    const worker = new Worker3(this.workerScriptUrl, {
      resourceLimits: this.workerResourceLimits
    });
    worker.unref();
    return worker;
  }
  acquireWorker() {
    const existing = this.idleWorkers.pop();
    if (existing) {
      return existing;
    }
    return this.createWorker();
  }
  releaseIdleWorker(worker) {
    if (this.disposed || this.idleWorkers.length >= this.maxConcurrentValidations) {
      void worker.terminate();
      return;
    }
    this.idleWorkers.push(worker);
  }
  async validate(input) {
    if (this.disposed) {
      throw new ValidationServiceDisposedError();
    }
    if (input.signal?.aborted) {
      throw new StructuralValidationError(
        "VALIDATION_ABORTED",
        "Upload request was cancelled before validation started.",
        400
      );
    }
    if (this.activeTasks.size >= this.maxConcurrentValidations) {
      throw new ValidationCapacityError();
    }
    const worker = this.acquireWorker();
    const requestId = this.nextRequestId++;
    const transferableBytes = new Uint8Array(input.buffer.byteLength);
    transferableBytes.set(input.buffer);
    return new Promise((resolve, reject) => {
      let settled = false;
      let timer = null;
      const cleanupListeners = () => {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        worker.off("message", onMessage);
        worker.off("error", onError);
        worker.off("exit", onExit);
        if (input.signal) {
          input.signal.removeEventListener("abort", onAbort);
        }
        this.activeTasks.delete(task);
      };
      const finishWithTermination = (err) => {
        if (settled) {
          return;
        }
        settled = true;
        cleanupListeners();
        void worker.terminate();
        reject(err);
      };
      const task = {
        worker,
        cancel: finishWithTermination
      };
      this.activeTasks.add(task);
      const onMessage = (msg) => {
        if (settled || msg.id !== requestId) {
          return;
        }
        settled = true;
        cleanupListeners();
        this.releaseIdleWorker(worker);
        if (msg.ok) {
          resolve(msg.result);
          return;
        }
        reject(
          new StructuralValidationError(
            msg.error.code,
            msg.error.message,
            msg.error.statusCode
          )
        );
      };
      const onError = (err) => {
        if (err?.code === "ERR_WORKER_OUT_OF_MEMORY") {
          finishWithTermination(
            new StructuralValidationError(
              "WORKER_MEMORY_EXCEEDED",
              "Document exceeded safe memory limits during validation.",
              413
            )
          );
          return;
        }
        finishWithTermination(
          new StructuralValidationError(
            "INTERNAL_VALIDATION_ERROR",
            "Unable to validate the uploaded document due to an unexpected server error.",
            500
          )
        );
      };
      const onExit = (code) => {
        if (settled) {
          return;
        }
        if (this.disposed) {
          finishWithTermination(new ValidationServiceDisposedError());
          return;
        }
        finishWithTermination(
          new StructuralValidationError(
            "INTERNAL_VALIDATION_ERROR",
            `Document validation worker exited unexpectedly (code ${code}).`,
            500
          )
        );
      };
      const onAbort = () => {
        finishWithTermination(
          new StructuralValidationError(
            "VALIDATION_ABORTED",
            "Upload request was cancelled during validation.",
            400
          )
        );
      };
      worker.on("message", onMessage);
      worker.on("error", onError);
      worker.on("exit", onExit);
      if (input.signal) {
        input.signal.addEventListener("abort", onAbort, { once: true });
      }
      timer = setTimeout(() => {
        finishWithTermination(new ValidationTimeoutError());
      }, this.timeoutMs);
      timer.unref();
      const request = {
        id: requestId,
        fileType: input.fileType,
        bytes: transferableBytes,
        limits: this.limits
      };
      try {
        worker.postMessage(request, [transferableBytes.buffer]);
      } catch {
        finishWithTermination(
          new StructuralValidationError(
            "INTERNAL_VALIDATION_ERROR",
            "Unable to dispatch document for validation.",
            500
          )
        );
      }
    });
  }
  async dispose() {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    const terminations = [];
    for (const task of Array.from(this.activeTasks)) {
      task.cancel(new ValidationServiceDisposedError());
      terminations.push(task.worker.terminate());
    }
    while (this.idleWorkers.length > 0) {
      const worker = this.idleWorkers.pop();
      if (worker) {
        terminations.push(worker.terminate());
      }
    }
    await Promise.allSettled(terminations);
  }
};

// server/tempDocumentStore.ts
import crypto from "node:crypto";
var DEFAULT_TEMP_TTL_MS = 15 * 60 * 1e3;
var DEFAULT_MAX_TEMP_DOCUMENTS = 50;
var DEFAULT_MAX_TEMP_TOTAL_BYTES = 100 * 1024 * 1024;
var DEFAULT_CLEANUP_INTERVAL_MS = 60 * 1e3;
var TempStoreCapacityError = class extends Error {
  constructor(message) {
    super(message);
    this.name = "TempStoreCapacityError";
  }
};
var TempStoreDisposedError = class extends Error {
  constructor(message = "Temporary document store has been disposed and cannot accept new uploads.") {
    super(message);
    this.name = "TempStoreDisposedError";
  }
};
var TempDocumentStore = class {
  constructor(options = {}) {
    this.entries = /* @__PURE__ */ new Map();
    this.totalBytes = 0;
    this.disposed = false;
    this.cleanupTimer = null;
    this.ttlMs = options.ttlMs ?? DEFAULT_TEMP_TTL_MS;
    this.maxEntries = options.maxEntries ?? DEFAULT_MAX_TEMP_DOCUMENTS;
    this.maxTotalBytes = options.maxTotalBytes ?? DEFAULT_MAX_TEMP_TOTAL_BYTES;
    this.now = options.now ?? (() => Date.now());
    const intervalMs = options.cleanupIntervalMs ?? DEFAULT_CLEANUP_INTERVAL_MS;
    if (intervalMs > 0) {
      this.cleanupTimer = setInterval(() => {
        this.purgeExpired();
      }, intervalMs);
      this.cleanupTimer.unref();
    }
  }
  isDisposed() {
    return this.disposed;
  }
  purgeExpired() {
    if (this.disposed) {
      return 0;
    }
    const currentTime = this.now();
    let removed = 0;
    for (const [id, entry] of this.entries.entries()) {
      if (entry.expiresAt <= currentTime) {
        this.entries.delete(id);
        this.totalBytes = Math.max(0, this.totalBytes - entry.sizeBytes);
        removed += 1;
      }
    }
    return removed;
  }
  save(input) {
    if (this.disposed) {
      throw new TempStoreDisposedError();
    }
    this.purgeExpired();
    const sizeBytes = input.buffer.byteLength;
    if (this.entries.size >= this.maxEntries) {
      throw new TempStoreCapacityError(
        "Temporary upload queue is full. Please try again in a few minutes."
      );
    }
    if (this.totalBytes + sizeBytes > this.maxTotalBytes) {
      throw new TempStoreCapacityError(
        "Temporary storage memory limit reached. Please try again in a few minutes."
      );
    }
    const id = `doc_${crypto.randomBytes(18).toString("base64url")}`;
    const createdAt = this.now();
    const expiresAt = createdAt + this.ttlMs;
    const ownedBuffer = input.takeOwnership ? input.buffer : Buffer.from(input.buffer);
    const record = Object.freeze({
      id,
      fileType: input.fileType,
      mimeType: input.mimeType,
      sizeBytes,
      buffer: ownedBuffer,
      createdAt,
      expiresAt
    });
    this.entries.set(id, record);
    this.totalBytes += sizeBytes;
    return {
      id,
      fileType: record.fileType,
      mimeType: record.mimeType,
      sizeBytes: record.sizeBytes,
      createdAt: record.createdAt,
      expiresAt: record.expiresAt,
      ttlSeconds: Math.round(this.ttlMs / 1e3)
    };
  }
  /**
   * Internal server-only accessor for upcoming OCR / AI processing pipelines.
   * Never expose raw buffers directly through public API responses.
   */
  getInternal(id) {
    if (this.disposed) {
      return null;
    }
    this.purgeExpired();
    const entry = this.entries.get(id);
    if (!entry) {
      return null;
    }
    return entry;
  }
  delete(id) {
    if (this.disposed) {
      return false;
    }
    const entry = this.entries.get(id);
    if (!entry) {
      return false;
    }
    this.entries.delete(id);
    this.totalBytes = Math.max(0, this.totalBytes - entry.sizeBytes);
    return true;
  }
  getStats() {
    this.purgeExpired();
    return {
      count: this.entries.size,
      totalBytes: this.totalBytes
    };
  }
  dispose() {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer);
      this.cleanupTimer = null;
    }
    this.entries.clear();
    this.totalBytes = 0;
  }
};

// src/utils/fileValidation.ts
var MAX_NOTICE_FILE_BYTES = 10 * 1024 * 1024;
var EXTENSION_TO_TYPE = {
  ".pdf": "pdf",
  ".jpg": "jpeg",
  ".jpeg": "jpeg",
  ".png": "png",
  ".webp": "webp"
};
var MIME_TO_TYPE = {
  "application/pdf": "pdf",
  "image/jpeg": "jpeg",
  "image/png": "png",
  "image/webp": "webp"
};
var TYPE_TO_LABEL = {
  pdf: "PDF",
  jpeg: "JPEG",
  png: "PNG",
  webp: "WEBP"
};
var TYPE_TO_CANONICAL_MIME = {
  pdf: "application/pdf",
  jpeg: "image/jpeg",
  png: "image/png",
  webp: "image/webp"
};
function getCanonicalMimeType(fileType) {
  return TYPE_TO_CANONICAL_MIME[fileType];
}
function getFileExtension(filename) {
  const trimmed = filename.trim();
  const lastSlash = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  const baseName = lastSlash >= 0 ? trimmed.slice(lastSlash + 1) : trimmed;
  const dotIndex = baseName.lastIndexOf(".");
  if (dotIndex <= 0 || dotIndex === baseName.length - 1) {
    return "";
  }
  return baseName.slice(dotIndex).toLowerCase();
}
function detectFileSignature(bytes) {
  if (bytes.length === 0) {
    return null;
  }
  if (bytes.length >= 5 && bytes[0] === 37 && bytes[1] === 80 && bytes[2] === 68 && bytes[3] === 70 && bytes[4] === 45) {
    return "pdf";
  }
  if (bytes.length >= 8 && bytes[0] === 137 && bytes[1] === 80 && bytes[2] === 78 && bytes[3] === 71 && bytes[4] === 13 && bytes[5] === 10 && bytes[6] === 26 && bytes[7] === 10) {
    return "png";
  }
  if (bytes.length >= 4 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) {
    return "jpeg";
  }
  if (bytes.length >= 12 && bytes[0] === 82 && bytes[1] === 73 && bytes[2] === 70 && bytes[3] === 70 && bytes[8] === 87 && bytes[9] === 69 && bytes[10] === 66 && bytes[11] === 80) {
    return "webp";
  }
  return null;
}
function validateNoticeFileMetadata(input, options = {}) {
  if (!Number.isFinite(input.size) || input.size <= 0) {
    return {
      valid: false,
      error: "The selected file is empty. Please choose a valid notice file."
    };
  }
  if (input.size > MAX_NOTICE_FILE_BYTES) {
    return {
      valid: false,
      error: "File exceeds the 10 MB maximum size limit."
    };
  }
  const ext = getFileExtension(input.name);
  const extType = EXTENSION_TO_TYPE[ext];
  if (!extType) {
    return {
      valid: false,
      error: "Unsupported file type. Please choose a PDF, JPEG, PNG, or WEBP file."
    };
  }
  const normalizedMime = input.mimeType.trim().toLowerCase();
  if (!normalizedMime) {
    if (options.allowEmptyMime) {
      return {
        valid: true,
        fileType: extType,
        mimeType: TYPE_TO_CANONICAL_MIME[extType]
      };
    }
    return {
      valid: false,
      error: "Unsupported or missing file MIME type. Allowed formats are PDF, JPEG, PNG, and WEBP."
    };
  }
  const mimeTypeMatch = MIME_TO_TYPE[normalizedMime];
  if (!mimeTypeMatch) {
    return {
      valid: false,
      error: "Unsupported or missing file MIME type. Allowed formats are PDF, JPEG, PNG, and WEBP."
    };
  }
  if (extType !== mimeTypeMatch) {
    return {
      valid: false,
      error: `File MIME type (${normalizedMime}) does not match the ${TYPE_TO_LABEL[extType]} file extension.`
    };
  }
  return {
    valid: true,
    fileType: extType,
    mimeType: TYPE_TO_CANONICAL_MIME[extType]
  };
}
function validateNoticeFileBytes(input, options = {}) {
  const metaCheck = validateNoticeFileMetadata(input, options);
  if (!metaCheck.valid || !metaCheck.fileType) {
    return metaCheck;
  }
  if (input.bytes.length === 0) {
    return {
      valid: false,
      error: "The selected file is empty. Please choose a valid notice file."
    };
  }
  if (input.bytes.length > MAX_NOTICE_FILE_BYTES) {
    return {
      valid: false,
      error: "File exceeds the 10 MB maximum size limit."
    };
  }
  const detected = detectFileSignature(input.bytes);
  if (!detected) {
    return {
      valid: false,
      error: "Invalid file signature. The file does not appear to be a valid PDF, JPEG, PNG, or WEBP document."
    };
  }
  if (detected !== metaCheck.fileType) {
    return {
      valid: false,
      error: `File content (${TYPE_TO_LABEL[detected]}) does not match the claimed ${TYPE_TO_LABEL[metaCheck.fileType]} file format.`
    };
  }
  return {
    valid: true,
    fileType: detected,
    mimeType: TYPE_TO_CANONICAL_MIME[detected]
  };
}

// server.ts
var __filename = fileURLToPath(import.meta.url);
var __dirname = path2.dirname(__filename);
var PORT = Number(process.env.PORT) || 3e3;
var isProduction = process.env.NODE_ENV === "production";
var DEFAULT_MAX_CONCURRENT_UPLOADS = 5;
var DEFAULT_MAX_CONCURRENT_PDF_EXTRACTIONS2 = 1;
var DEFAULT_SHUTDOWN_TIMEOUT_MS = 1e4;
function parsePositiveInt(value, fallback) {
  if (typeof value === "number" && Number.isFinite(value) && value >= 1) {
    return Math.floor(value);
  }
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number.parseInt(value.trim(), 10);
    if (Number.isFinite(parsed) && parsed >= 1) {
      return parsed;
    }
  }
  return fallback;
}
function resolveTrustProxySetting(value) {
  if (typeof value === "number") {
    return Number.isFinite(value) && value > 0 ? Math.floor(value) : false;
  }
  if (typeof value === "boolean") {
    return value ? 1 : false;
  }
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    if (!normalized || normalized === "false" || normalized === "0") {
      return false;
    }
    if (normalized === "true") {
      return 1;
    }
    const hops = Number.parseInt(normalized, 10);
    if (Number.isFinite(hops) && hops > 0) {
      return hops;
    }
  }
  return false;
}
async function createApp(options = {}) {
  const prod = options.isProduction ?? isProduction;
  const defaultDistDir = path2.basename(__dirname) === "dist-server" ? path2.resolve(__dirname, "..", "dist") : path2.resolve(__dirname, "dist");
  const distDir = options.distDir ?? defaultDistDir;
  const tempStore = options.tempStore ?? new TempDocumentStore();
  const maxConcurrentValidations = parsePositiveInt(
    options.maxConcurrentValidations ?? process.env.MAX_CONCURRENT_VALIDATIONS,
    3
  );
  const validationService = options.validationService ?? new StructuralValidationService({
    maxConcurrentValidations,
    ...options.structuralValidation
  });
  const imageOcrService = options.imageOcrService ?? new ImageOcrService(options.imageOcr);
  const pdfExtractionService = options.pdfExtractionService ?? new PdfExtractionService({
    ...options.pdfExtraction,
    maxConcurrentExtractions: options.pdfExtraction?.maxConcurrentExtractions ?? DEFAULT_MAX_CONCURRENT_PDF_EXTRACTIONS2
  });
  const maxConcurrentUploads = parsePositiveInt(
    options.maxConcurrentUploads ?? process.env.MAX_CONCURRENT_UPLOADS,
    DEFAULT_MAX_CONCURRENT_UPLOADS
  );
  const rateLimiter = options.rateLimit === false ? null : new UploadRateLimiter(options.rateLimit);
  const extractionRateLimiter = options.extractionRateLimit === false ? null : new UploadRateLimiter(options.extractionRateLimit);
  const trustProxySetting = resolveTrustProxySetting(
    options.trustProxy ?? process.env.TRUST_PROXY
  );
  let activeUploads = 0;
  const inFlightExtractions = /* @__PURE__ */ new Set();
  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", trustProxySetting);
  app.locals.tempDocumentStore = tempStore;
  app.locals.structuralValidationService = validationService;
  app.locals.imageOcrService = imageOcrService;
  app.locals.pdfExtractionService = pdfExtractionService;
  app.locals.uploadRateLimiter = rateLimiter;
  app.locals.extractionRateLimiter = extractionRateLimiter;
  const isRequestDisconnected = (req, res) => req.aborted || res.destroyed || res.writableEnded;
  app.use((req, res, next) => {
    if (isRequestDisconnected(req, res)) {
      return;
    }
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
    res.setHeader(
      "Permissions-Policy",
      "camera=(), microphone=(), geolocation=()"
    );
    res.setHeader("Cross-Origin-Opener-Policy", "same-origin-allow-popups");
    next();
  });
  app.use(express.json());
  const upload = multer({
    storage: multer.memoryStorage(),
    limits: {
      fileSize: MAX_NOTICE_FILE_BYTES,
      files: 1,
      fields: 10,
      fieldSize: 64 * 1024
    }
  }).single("file");
  app.get("/api/health", (_req, res) => {
    res.json({
      status: "ok",
      service: "noticelens-api",
      timestamp: (/* @__PURE__ */ new Date()).toISOString()
    });
  });
  app.get("/api/workspace", (_req, res) => {
    res.json({
      notices: [],
      actions: [],
      milestone: "1.2"
    });
  });
  app.post("/api/notices/upload", (req, res) => {
    if (rateLimiter) {
      const clientKey = req.ip || req.socket.remoteAddress || "unknown";
      const decision = rateLimiter.consume(clientKey);
      if (!decision.allowed) {
        res.setHeader("Retry-After", String(decision.retryAfterSeconds));
        res.status(429).json({
          error: "Too Many Requests",
          message: "Too many upload requests from this client. Please wait before trying again."
        });
        return;
      }
    }
    if (!req.is("multipart/form-data")) {
      res.status(400).json({
        error: "Invalid Request",
        message: "Upload requests must use multipart/form-data."
      });
      return;
    }
    if (tempStore.isDisposed() || validationService.isDisposed()) {
      res.setHeader("Retry-After", "5");
      res.status(503).json({
        error: "Service Unavailable",
        message: "Server is shutting down. Please retry shortly."
      });
      return;
    }
    if (activeUploads >= maxConcurrentUploads) {
      res.setHeader("Retry-After", "5");
      res.status(503).json({
        error: "Server Busy",
        message: "Too many concurrent uploads are currently in progress. Please try again shortly."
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
    res.once("finish", releaseUploadSlot);
    res.once("close", handleClientDisconnect);
    req.once("aborted", handleClientDisconnect);
    upload(req, res, (err) => {
      void (async () => {
        if (err) {
          releaseUploadSlot();
          if (err instanceof multer.MulterError) {
            if (err.code === "LIMIT_FILE_SIZE") {
              res.status(413).json({
                error: "File Too Large",
                message: "Uploaded file exceeds the 10 MB maximum size limit."
              });
              return;
            }
            if (err.code === "LIMIT_FILE_COUNT" || err.code === "LIMIT_UNEXPECTED_FILE") {
              res.status(400).json({
                error: "Invalid Upload",
                message: 'Upload exactly one file under the "file" field.'
              });
              return;
            }
          }
          res.status(400).json({
            error: "Malformed Multipart Request",
            message: "The uploaded multipart request is malformed or incomplete."
          });
          return;
        }
        if (!req.file) {
          releaseUploadSlot();
          res.status(400).json({
            error: "Missing File",
            message: "No file was provided. Please select a PDF, JPEG, PNG, or WEBP file."
          });
          return;
        }
        const fileRef = req.file;
        const uploadBuffer = req.file.buffer;
        const validation = validateNoticeFileBytes({
          name: req.file.originalname,
          size: req.file.size,
          mimeType: req.file.mimetype,
          bytes: uploadBuffer
        });
        if (!validation.valid || !validation.fileType) {
          fileRef.buffer = void 0;
          releaseUploadSlot();
          res.status(400).json({
            error: "Invalid File",
            message: validation.error ?? "Uploaded file does not meet format or signature requirements."
          });
          return;
        }
        if (tempStore.isDisposed() || validationService.isDisposed()) {
          fileRef.buffer = void 0;
          releaseUploadSlot();
          res.setHeader("Retry-After", "5");
          res.status(503).json({
            error: "Service Unavailable",
            message: "Server is shutting down. Please retry shortly."
          });
          return;
        }
        let structure;
        try {
          const structureResult = await validationService.validate({
            fileType: validation.fileType,
            buffer: uploadBuffer,
            signal: abortController.signal
          });
          structure = {
            ...structureResult.pageCount !== void 0 ? { pageCount: structureResult.pageCount } : {},
            ...structureResult.width !== void 0 && structureResult.height !== void 0 ? { width: structureResult.width, height: structureResult.height } : {}
          };
        } catch (valErr) {
          fileRef.buffer = void 0;
          releaseUploadSlot();
          if (res.writableEnded || res.destroyed) {
            return;
          }
          if (valErr instanceof ValidationServiceDisposedError) {
            res.setHeader("Retry-After", "5");
            res.status(503).json({
              error: "Service Unavailable",
              message: "Server is shutting down. Please retry shortly."
            });
            return;
          }
          if (valErr instanceof ValidationCapacityError) {
            res.setHeader("Retry-After", "5");
            res.status(503).json({
              error: "Validation Unavailable",
              message: valErr.message
            });
            return;
          }
          if (valErr instanceof StructuralValidationError) {
            const errorLabel = valErr.statusCode === 413 ? "Document Complexity Exceeded" : valErr.statusCode === 503 ? "Validation Unavailable" : valErr.statusCode === 400 ? "Invalid Document" : "Internal Server Error";
            res.status(valErr.statusCode).json({
              error: errorLabel,
              message: valErr.message
            });
            return;
          }
          res.status(500).json({
            error: "Internal Server Error",
            message: "Unable to validate the uploaded document due to an unexpected server error."
          });
          return;
        }
        if (res.writableEnded || res.destroyed) {
          fileRef.buffer = void 0;
          releaseUploadSlot();
          return;
        }
        fileRef.buffer = void 0;
        const canonicalMime = getCanonicalMimeType(validation.fileType);
        try {
          const stored = tempStore.save({
            fileType: validation.fileType,
            mimeType: canonicalMime,
            buffer: uploadBuffer,
            takeOwnership: true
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
            message: "Notice uploaded and structurally validated in temporary storage (expires in 15 minutes)."
          });
        } catch (storeErr) {
          releaseUploadSlot();
          if (storeErr instanceof TempStoreDisposedError) {
            res.setHeader("Retry-After", "5");
            res.status(503).json({
              error: "Service Unavailable",
              message: "Server is shutting down. Please retry shortly."
            });
            return;
          }
          if (storeErr instanceof TempStoreCapacityError) {
            res.status(503).json({
              error: "Storage Busy",
              message: storeErr.message
            });
            return;
          }
          res.status(500).json({
            error: "Upload Failed",
            message: "Unable to store the uploaded document temporarily."
          });
        }
      })().catch(() => {
        releaseUploadSlot();
        if (!res.headersSent && !res.writableEnded) {
          res.status(500).json({
            error: "Internal Server Error",
            message: "An unexpected server error occurred during upload."
          });
        }
      });
    });
  });
  app.post(
    "/api/notices/:documentId/extract",
    async (req, res) => {
      const sendJsonIfConnected = (status, body, headers) => {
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
        const clientKey = req.ip || req.socket.remoteAddress || "unknown";
        const decision = extractionRateLimiter.consume(clientKey);
        if (!decision.allowed) {
          sendJsonIfConnected(
            429,
            {
              error: "Too Many Requests",
              message: "Too many extraction requests from this client. Please wait before trying again."
            },
            { "Retry-After": String(decision.retryAfterSeconds) }
          );
          return;
        }
      }
      const rawParam = Array.isArray(req.params.documentId) ? req.params.documentId[0] : req.params.documentId;
      const documentId = typeof rawParam === "string" ? rawParam.trim() : "";
      if (!documentId) {
        sendJsonIfConnected(400, {
          error: "Invalid Request",
          code: "INVALID_REQUEST",
          message: "A valid document identifier is required for text extraction."
        });
        return;
      }
      if (tempStore.isDisposed() || imageOcrService.isDisposed() || pdfExtractionService.isDisposed()) {
        const disposedResp = mapImageOcrErrorToResponse(
          new ImageOcrError(
            "OCR_SERVICE_DISPOSED",
            "Text extraction service is shutting down.",
            503
          ),
          documentId
        );
        sendJsonIfConnected(disposedResp.httpStatus, disposedResp.body, {
          ...disposedResp.retryAfterSeconds !== void 0 ? { "Retry-After": String(disposedResp.retryAfterSeconds) } : {},
          Connection: "close"
        });
        return;
      }
      const stored = tempStore.getInternal(documentId);
      if (!stored) {
        const missingResp = mapImageOcrErrorToResponse(
          new ImageOcrError(
            "DOCUMENT_NOT_FOUND",
            "Uploaded document was not found or has expired.",
            404
          ),
          documentId
        );
        sendJsonIfConnected(missingResp.httpStatus, missingResp.body);
        return;
      }
      const storedFileType = stored.fileType;
      const isImageType = storedFileType === "jpeg" || storedFileType === "png" || storedFileType === "webp";
      const isPdfType = storedFileType === "pdf";
      if (!isImageType && !isPdfType) {
        sendJsonIfConnected(400, {
          error: "Unsupported Document",
          code: "UNSUPPORTED_DOCUMENT",
          message: "Text extraction only supports valid PDF, JPEG, PNG, and WEBP documents.",
          documentId
        });
        return;
      }
      if (inFlightExtractions.has(documentId)) {
        const busyResp = isPdfType ? mapPdfExtractionErrorToResponse(
          new PdfExtractionError(
            "EXTRACTION_CAPACITY_UNAVAILABLE",
            "Text extraction is already in progress for this document.",
            503
          ),
          documentId
        ) : mapImageOcrErrorToResponse(
          new ImageOcrError(
            "OCR_CAPACITY_UNAVAILABLE",
            "Image OCR extraction is already in progress for this document.",
            503
          ),
          documentId
        );
        sendJsonIfConnected(
          busyResp.httpStatus,
          busyResp.body,
          busyResp.retryAfterSeconds !== void 0 ? { "Retry-After": String(busyResp.retryAfterSeconds) } : void 0
        );
        return;
      }
      if (isImageType) {
        const ocrStats = imageOcrService.getStats();
        const maxOcrConcurrent = typeof ocrStats.maxConcurrent === "number" && ocrStats.maxConcurrent >= 1 ? ocrStats.maxConcurrent : MAX_CONCURRENT_OCR_JOBS;
        if (ocrStats.active >= maxOcrConcurrent) {
          const capacityResp = mapImageOcrErrorToResponse(
            new ImageOcrError(
              "OCR_CAPACITY_UNAVAILABLE",
              "Image OCR capacity is currently busy.",
              503
            ),
            documentId
          );
          sendJsonIfConnected(
            capacityResp.httpStatus,
            capacityResp.body,
            capacityResp.retryAfterSeconds !== void 0 ? { "Retry-After": String(capacityResp.retryAfterSeconds) } : void 0
          );
          return;
        }
      } else {
        const pdfStats = pdfExtractionService.getStats();
        const maxPdfConcurrent = typeof pdfStats.maxConcurrent === "number" && pdfStats.maxConcurrent >= 1 ? pdfStats.maxConcurrent : DEFAULT_MAX_CONCURRENT_PDF_EXTRACTIONS2;
        if (pdfStats.active >= maxPdfConcurrent) {
          const capacityResp = mapPdfExtractionErrorToResponse(
            new PdfExtractionError(
              "EXTRACTION_CAPACITY_UNAVAILABLE",
              "PDF extraction capacity is currently busy.",
              503
            ),
            documentId
          );
          sendJsonIfConnected(
            capacityResp.httpStatus,
            capacityResp.body,
            capacityResp.retryAfterSeconds !== void 0 ? { "Retry-After": String(capacityResp.retryAfterSeconds) } : void 0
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
      res.once("close", handleClientDisconnect);
      req.once("aborted", handleClientDisconnect);
      inFlightExtractions.add(documentId);
      try {
        if (isRequestDisconnected(req, res)) {
          abortController.abort();
          return;
        }
        if (isImageType) {
          const result2 = await imageOcrService.extractFromTempStore(
            tempStore,
            documentId,
            { signal: abortController.signal }
          );
          if (abortController.signal.aborted || isRequestDisconnected(req, res)) {
            return;
          }
          const mapped2 = mapImageOcrResultToResponse({ documentId, result: result2 });
          sendJsonIfConnected(
            mapped2.httpStatus,
            mapped2.body,
            !mapped2.ok && mapped2.retryAfterSeconds !== void 0 ? { "Retry-After": String(mapped2.retryAfterSeconds) } : void 0
          );
          return;
        }
        const result = await pdfExtractionService.extractFromTempStore(
          tempStore,
          documentId,
          { signal: abortController.signal }
        );
        if (abortController.signal.aborted || isRequestDisconnected(req, res)) {
          return;
        }
        const mapped = mapPdfExtractionResultToResponse({ documentId, result });
        sendJsonIfConnected(
          mapped.httpStatus,
          mapped.body,
          !mapped.ok && mapped.retryAfterSeconds !== void 0 ? { "Retry-After": String(mapped.retryAfterSeconds) } : void 0
        );
      } catch (err) {
        if (abortController.signal.aborted || isRequestDisconnected(req, res)) {
          return;
        }
        const mappedErr = isImageType ? mapImageOcrErrorToResponse(err, documentId) : mapPdfExtractionErrorToResponse(err, documentId);
        const closeOnDisposed = mappedErr.httpStatus === 503 && (tempStore.isDisposed() || (isImageType ? imageOcrService.isDisposed() : pdfExtractionService.isDisposed()));
        sendJsonIfConnected(mappedErr.httpStatus, mappedErr.body, {
          ...mappedErr.retryAfterSeconds !== void 0 ? { "Retry-After": String(mappedErr.retryAfterSeconds) } : {},
          ...closeOnDisposed ? { Connection: "close" } : {}
        });
      } finally {
        res.off("close", handleClientDisconnect);
        req.off("aborted", handleClientDisconnect);
        inFlightExtractions.delete(documentId);
      }
    }
  );
  app.use("/api", (req, res) => {
    res.status(404).json({
      error: "Not Found",
      message: `API endpoint ${req.method} ${req.originalUrl} was not found.`
    });
  });
  app.use(
    (err, req, res, next) => {
      if (req.path.startsWith("/api")) {
        if (res.headersSent || isRequestDisconnected(req, res)) {
          return;
        }
        const bodyErr = err;
        if (bodyErr.type === "entity.too.large" || bodyErr.status === 413) {
          res.status(413).json({
            error: "Payload Too Large",
            message: "JSON request body exceeds the maximum allowed size."
          });
          return;
        }
        if (err instanceof SyntaxError) {
          res.status(400).json({
            error: "Invalid JSON",
            message: "Request body contains malformed JSON."
          });
          return;
        }
        res.status(500).json({
          error: "Internal Server Error",
          message: "An unexpected server error occurred."
        });
        return;
      }
      next(err);
    }
  );
  if (!prod) {
    const { createServer: createViteServer } = await import("vite");
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa"
    });
    app.use(vite.middlewares);
  } else {
    app.use(express.static(distDir));
    app.get("*", (_req, res) => {
      const indexPath = path2.join(distDir, "index.html");
      if (fs2.existsSync(indexPath)) {
        res.sendFile(indexPath);
      } else {
        res.status(404).send("Production build not found. Run npm run build first.");
      }
    });
  }
  return app;
}
function classifyShutdownError(err) {
  if (err instanceof Error) {
    const rawName = typeof err.name === "string" ? err.name.trim() : "";
    const safeName = rawName && /^[A-Za-z0-9_.-]{1,64}$/.test(rawName) ? rawName : "Error";
    const rawCode = err.code;
    if (typeof rawCode === "string") {
      const safeCode = rawCode.trim();
      if (safeCode && /^[A-Za-z0-9_.-]{1,64}$/.test(safeCode)) {
        return `${safeName}(${safeCode})`;
      }
    }
    return safeName;
  }
  if (err === null) {
    return "NullRejection";
  }
  return `NonError(${typeof err})`;
}
function disposeServiceSafely(serviceName, service) {
  if (!service) {
    return Promise.resolve();
  }
  try {
    return Promise.resolve(service.dispose()).catch((err) => {
      console.error(
        `[NoticeLens] Graceful shutdown failed to dispose ${serviceName}: ${classifyShutdownError(err)}`
      );
    });
  } catch (err) {
    console.error(
      `[NoticeLens] Graceful shutdown failed to dispose ${serviceName}: ${classifyShutdownError(err)}`
    );
    return Promise.resolve();
  }
}
function createGracefulShutdownHandler(options) {
  const {
    server,
    tempStore,
    validationService,
    imageOcrService,
    pdfExtractionService,
    timeoutMs = DEFAULT_SHUTDOWN_TIMEOUT_MS,
    onExit = (code) => process.exit(code)
  } = options;
  let isShuttingDown = false;
  let exitDispatched = false;
  const finalizeExit = (code) => {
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
    const ocrDisposePromise = disposeServiceSafely(
      "imageOcrService",
      imageOcrService
    );
    const pdfDisposePromise = disposeServiceSafely(
      "pdfExtractionService",
      pdfExtractionService
    );
    const validationDisposePromise = disposeServiceSafely(
      "validationService",
      validationService
    );
    const dependentDisposals = Promise.allSettled([
      ocrDisposePromise,
      pdfDisposePromise,
      validationDisposePromise
    ]);
    const forceTimer = setTimeout(() => {
      server.closeAllConnections?.();
      tempStore.dispose();
      finalizeExit(1);
    }, timeoutMs);
    server.close((err) => {
      void (async () => {
        await dependentDisposals;
        clearTimeout(forceTimer);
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
    maxConcurrentExtractions: DEFAULT_MAX_CONCURRENT_PDF_EXTRACTIONS2
  });
  const app = await createApp({
    tempStore,
    validationService,
    imageOcrService,
    pdfExtractionService
  });
  const server = app.listen(PORT, "0.0.0.0", () => {
    console.log(`NoticeLens AI server listening on http://localhost:${PORT}`);
  });
  const handleShutdown = createGracefulShutdownHandler({
    server,
    tempStore,
    validationService,
    imageOcrService,
    pdfExtractionService
  });
  process.on("SIGTERM", handleShutdown);
  process.on("SIGINT", handleShutdown);
}
var isMainModule = typeof process.argv[1] === "string" && path2.resolve(process.argv[1]) === __filename;
if (isMainModule) {
  startServer().catch((err) => {
    console.error("Failed to start server:", err);
    process.exit(1);
  });
}
export {
  createApp,
  createGracefulShutdownHandler,
  resolveTrustProxySetting
};
