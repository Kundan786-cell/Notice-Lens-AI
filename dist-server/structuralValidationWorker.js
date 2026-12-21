var __defProp = Object.defineProperty;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __esm = (fn, res) => function __init() {
  return fn && (res = (0, fn[__getOwnPropNames(fn)[0]])(fn = 0)), res;
};
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};

// server/validationErrors.ts
var MAX_PDF_PAGES, MAX_IMAGE_WIDTH, MAX_IMAGE_HEIGHT, MAX_IMAGE_PIXELS, StructuralValidationError;
var init_validationErrors = __esm({
  "server/validationErrors.ts"() {
    "use strict";
    MAX_PDF_PAGES = 30;
    MAX_IMAGE_WIDTH = 1e4;
    MAX_IMAGE_HEIGHT = 1e4;
    MAX_IMAGE_PIXELS = 25e6;
    StructuralValidationError = class extends Error {
      constructor(code, message, statusCode) {
        super(message);
        this.name = "StructuralValidationError";
        this.code = code;
        this.statusCode = statusCode;
      }
    };
  }
});

// server/pdfStructureValidator.ts
var pdfStructureValidator_exports = {};
__export(pdfStructureValidator_exports, {
  validatePdfStructure: () => validatePdfStructure
});
import { EncryptedPDFError, PDFDocument, PDFRef } from "@cantoo/pdf-lib";
function hasValidPdfHeaderAndEof(bytes) {
  if (bytes.byteLength < 16) {
    return false;
  }
  const head = Buffer.from(bytes.subarray(0, 16)).toString("latin1");
  if (!PDF_HEADER_PATTERN.test(head)) {
    return false;
  }
  const tailOffset = Math.max(0, bytes.byteLength - PDF_TRAILER_TAIL_BYTES);
  const tail = Buffer.from(bytes.subarray(tailOffset)).toString("latin1");
  return PDF_STARTXREF_EOF_PATTERN.test(tail);
}
function isEncryptedPdfError(err) {
  if (err instanceof EncryptedPDFError) {
    return true;
  }
  if (err instanceof Error) {
    return err.name === "EncryptedPDFError" || /Input document to `PDFDocument\.load` is encrypted/i.test(err.message);
  }
  return false;
}
async function validatePdfStructure(bytes, limits = {}) {
  const maxPages = limits.maxPdfPages ?? MAX_PDF_PAGES;
  if (!hasValidPdfHeaderAndEof(bytes)) {
    throw new StructuralValidationError(
      "MALFORMED_PDF",
      "The PDF file is truncated, missing required end-of-file markers, or malformed.",
      400
    );
  }
  let pdfDoc;
  try {
    pdfDoc = await PDFDocument.load(bytes, {
      ignoreEncryption: false,
      throwOnInvalidObject: true,
      updateMetadata: false
    });
  } catch (err) {
    if (isEncryptedPdfError(err)) {
      throw new StructuralValidationError(
        "ENCRYPTED_PDF",
        "Encrypted or password-protected PDF files are not supported. Please upload an unencrypted PDF.",
        400
      );
    }
    try {
      const probe = await PDFDocument.load(bytes, {
        ignoreEncryption: false,
        throwOnInvalidObject: false,
        updateMetadata: false
      });
      if (probe.isEncrypted) {
        throw new StructuralValidationError(
          "ENCRYPTED_PDF",
          "Encrypted or password-protected PDF files are not supported. Please upload an unencrypted PDF.",
          400
        );
      }
    } catch (probeErr) {
      if (probeErr instanceof StructuralValidationError) {
        throw probeErr;
      }
      if (isEncryptedPdfError(probeErr)) {
        throw new StructuralValidationError(
          "ENCRYPTED_PDF",
          "Encrypted or password-protected PDF files are not supported. Please upload an unencrypted PDF.",
          400
        );
      }
    }
    throw new StructuralValidationError(
      "MALFORMED_PDF",
      "The PDF file is malformed, corrupted, or unsupported and cannot be processed.",
      400
    );
  }
  if (pdfDoc.isEncrypted) {
    throw new StructuralValidationError(
      "ENCRYPTED_PDF",
      "Encrypted or password-protected PDF files are not supported. Please upload an unencrypted PDF.",
      400
    );
  }
  let pageCount;
  try {
    pageCount = pdfDoc.getPageCount();
  } catch {
    throw new StructuralValidationError(
      "MALFORMED_PDF",
      "The PDF page structure is corrupted and cannot be read.",
      400
    );
  }
  if (!Number.isInteger(pageCount) || pageCount < 1) {
    throw new StructuralValidationError(
      "MALFORMED_PDF",
      "The PDF document contains no valid pages.",
      400
    );
  }
  if (pageCount > maxPages) {
    throw new StructuralValidationError(
      "PAGE_LIMIT_EXCEEDED",
      `PDF exceeds the maximum allowed limit of ${maxPages} pages.`,
      413
    );
  }
  try {
    const pages = pdfDoc.getPages();
    if (pages.length !== pageCount) {
      throw new Error("Page tree mismatch");
    }
    for (const page of pages) {
      const size = page.getSize();
      if (!Number.isFinite(size.width) || !Number.isFinite(size.height) || size.width <= 0 || size.height <= 0) {
        throw new Error("Invalid page dimensions");
      }
      const rawContents = page.node.Contents();
      if (rawContents instanceof PDFRef) {
        const resolved = pdfDoc.context.lookup(rawContents);
        if (!resolved) {
          throw new Error("Missing referenced page contents");
        }
      }
    }
  } catch {
    throw new StructuralValidationError(
      "MALFORMED_PDF",
      "The PDF page tree or page content references are corrupted.",
      400
    );
  }
  return {
    valid: true,
    fileType: "pdf",
    pageCount
  };
}
var PDF_HEADER_PATTERN, PDF_TRAILER_TAIL_BYTES, PDF_STARTXREF_EOF_PATTERN;
var init_pdfStructureValidator = __esm({
  "server/pdfStructureValidator.ts"() {
    "use strict";
    init_validationErrors();
    PDF_HEADER_PATTERN = /^%PDF-(?:1\.[0-7]|2\.0)/;
    PDF_TRAILER_TAIL_BYTES = 1024;
    PDF_STARTXREF_EOF_PATTERN = /startxref\s+\d+[\r\n\s]+%%EOF/;
  }
});

// server/imageStructureValidator.ts
var imageStructureValidator_exports = {};
__export(imageStructureValidator_exports, {
  validateImageStructure: () => validateImageStructure
});
import sharp from "sharp";
function isPixelLimitError(err) {
  return err instanceof Error && /exceeds pixel limit/i.test(err.message);
}
async function validateImageStructure(bytes, expectedType, limits = {}) {
  const maxWidth = limits.maxImageWidth ?? MAX_IMAGE_WIDTH;
  const maxHeight = limits.maxImageHeight ?? MAX_IMAGE_HEIGHT;
  const maxPixels = limits.maxImagePixels ?? MAX_IMAGE_PIXELS;
  sharp.cache(false);
  sharp.concurrency(1);
  const input = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let metadata;
  try {
    metadata = await sharp(input, {
      limitInputPixels: maxPixels,
      failOn: "error"
    }).metadata();
  } catch (err) {
    if (isPixelLimitError(err)) {
      throw new StructuralValidationError(
        "PIXEL_LIMIT_EXCEEDED",
        `Image exceeds the maximum allowed limit of ${Math.round(maxPixels / 1e6)} megapixels.`,
        413
      );
    }
    throw new StructuralValidationError(
      "MALFORMED_IMAGE",
      "The image file is corrupted, truncated, or cannot be decoded.",
      400
    );
  }
  if (metadata.format !== expectedType) {
    throw new StructuralValidationError(
      "MALFORMED_IMAGE",
      "The image content format does not match a valid JPEG, PNG, or WEBP image.",
      400
    );
  }
  const width = metadata.width;
  const height = metadata.height;
  if (typeof width !== "number" || typeof height !== "number" || !Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new StructuralValidationError(
      "MALFORMED_IMAGE",
      "The image header contains invalid dimensions.",
      400
    );
  }
  if (width > maxWidth || height > maxHeight) {
    throw new StructuralValidationError(
      "DIMENSION_LIMIT_EXCEEDED",
      `Image dimensions exceed the maximum allowed limit of ${maxWidth.toLocaleString("en-US")} \xD7 ${maxHeight.toLocaleString("en-US")} pixels.`,
      413
    );
  }
  const frameCount = typeof metadata.pages === "number" && Number.isInteger(metadata.pages) && metadata.pages > 1 ? metadata.pages : 1;
  const totalPixels = width * height * frameCount;
  if (!Number.isFinite(totalPixels) || totalPixels > maxPixels) {
    throw new StructuralValidationError(
      "PIXEL_LIMIT_EXCEEDED",
      `Image exceeds the maximum allowed limit of ${Math.round(maxPixels / 1e6)} megapixels.`,
      413
    );
  }
  try {
    const decodeOptions = {
      limitInputPixels: maxPixels,
      failOn: "error",
      ...frameCount > 1 ? { pages: frameCount } : {}
    };
    await sharp(input, decodeOptions).stats();
  } catch (err) {
    if (isPixelLimitError(err)) {
      throw new StructuralValidationError(
        "PIXEL_LIMIT_EXCEEDED",
        `Image exceeds the maximum allowed limit of ${Math.round(maxPixels / 1e6)} megapixels.`,
        413
      );
    }
    throw new StructuralValidationError(
      "MALFORMED_IMAGE",
      "The image data is corrupted or truncated and cannot be decoded.",
      400
    );
  }
  return {
    valid: true,
    fileType: expectedType,
    width,
    height
  };
}
var init_imageStructureValidator = __esm({
  "server/imageStructureValidator.ts"() {
    "use strict";
    init_validationErrors();
  }
});

// server/structuralValidationWorker.ts
init_validationErrors();
import { parentPort } from "node:worker_threads";
if (!parentPort) {
  throw new Error("structuralValidationWorker must run inside a Worker thread.");
}
var port = parentPort;
var pdfValidatorPromise = null;
var imageValidatorPromise = null;
function getPdfValidator() {
  if (!pdfValidatorPromise) {
    pdfValidatorPromise = Promise.resolve().then(() => (init_pdfStructureValidator(), pdfStructureValidator_exports));
  }
  return pdfValidatorPromise;
}
function getImageValidator() {
  if (!imageValidatorPromise) {
    imageValidatorPromise = Promise.resolve().then(() => (init_imageStructureValidator(), imageStructureValidator_exports));
  }
  return imageValidatorPromise;
}
port.on("message", async (request) => {
  try {
    let result;
    if (request.fileType === "pdf") {
      const { validatePdfStructure: validatePdfStructure2 } = await getPdfValidator();
      result = await validatePdfStructure2(request.bytes, request.limits);
    } else {
      const { validateImageStructure: validateImageStructure2 } = await getImageValidator();
      result = await validateImageStructure2(
        request.bytes,
        request.fileType,
        request.limits
      );
    }
    const response = {
      id: request.id,
      ok: true,
      result
    };
    port.postMessage(response);
  } catch (err) {
    if (err instanceof StructuralValidationError) {
      const response2 = {
        id: request.id,
        ok: false,
        error: {
          code: err.code,
          message: err.message,
          statusCode: err.statusCode
        }
      };
      port.postMessage(response2);
      return;
    }
    const response = {
      id: request.id,
      ok: false,
      error: {
        code: "INTERNAL_VALIDATION_ERROR",
        message: "Unable to validate the uploaded document due to an unexpected error.",
        statusCode: 500
      }
    };
    port.postMessage(response);
  }
});
