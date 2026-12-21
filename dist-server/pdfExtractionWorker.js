// server/pdfExtractionWorker.ts
import { parentPort } from "node:worker_threads";

// server/pdfTextExtractor.ts
import * as pdfjsLib from "pdfjs-dist/legacy/build/pdf.mjs";

// server/pdfTextNormalization.ts
var DEFAULT_MIN_NATIVE_TEXT_CHARS = 12;
var CONTROL_CHARS_EXCEPT_LF_TAB = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;
var HORIZONTAL_WHITESPACE_RUN = /[ \t\f\v\u00A0]+/g;
var MEANINGFUL_TEXT_CHAR_PATTERN = /[\p{L}\p{M}\p{N}]/gu;
function normalizePdfText(rawText) {
  if (!rawText) {
    return "";
  }
  const unifiedNewlines = rawText.replace(/\r\n?/g, "\n").replace(CONTROL_CHARS_EXCEPT_LF_TAB, "");
  const normalizedLines = unifiedNewlines.split("\n").map((line) => line.replace(HORIZONTAL_WHITESPACE_RUN, " ").trim());
  return normalizedLines.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}
function assemblePageTextFromSpans(spans) {
  if (spans.length === 0) {
    return "";
  }
  const lines = [];
  let currentLine = "";
  let prevSpan = null;
  const flushLine = () => {
    lines.push(currentLine);
    currentLine = "";
    prevSpan = null;
  };
  for (const span of spans) {
    const text = typeof span.str === "string" ? span.str : "";
    if (prevSpan) {
      const hasCoords = typeof prevSpan.y === "number" && Number.isFinite(prevSpan.y) && typeof span.y === "number" && Number.isFinite(span.y);
      const refHeight = Math.max(
        Math.abs(prevSpan.height ?? 0),
        Math.abs(span.height ?? 0),
        10
      );
      if (hasCoords) {
        const dy = Math.abs(span.y - prevSpan.y);
        if (dy > Math.max(2, refHeight * 0.45)) {
          flushLine();
        }
      }
    }
    if (text.length > 0) {
      if (currentLine.length > 0 && prevSpan) {
        const endsWithSpace = /\s$/.test(currentLine);
        const startsWithSpace = /^\s/.test(text);
        if (!endsWithSpace && !startsWithSpace) {
          const hasHorizontalCoords = typeof prevSpan.x === "number" && Number.isFinite(prevSpan.x) && typeof prevSpan.width === "number" && Number.isFinite(prevSpan.width) && typeof span.x === "number" && Number.isFinite(span.x);
          if (hasHorizontalCoords) {
            const prevEnd = prevSpan.x + prevSpan.width;
            const gap = span.x - prevEnd;
            const refHeight = Math.max(
              Math.abs(prevSpan.height ?? 0),
              Math.abs(span.height ?? 0),
              10
            );
            if (gap > Math.max(1.5, refHeight * 0.16)) {
              currentLine += " ";
            }
          }
        }
      }
      currentLine += text;
      prevSpan = span;
    }
    if (span.hasEOL) {
      flushLine();
    }
  }
  if (currentLine.length > 0) {
    lines.push(currentLine);
  }
  return normalizePdfText(lines.join("\n"));
}
function countMeaningfulTextChars(text) {
  if (!text) {
    return 0;
  }
  const matches = text.match(MEANINGFUL_TEXT_CHAR_PATTERN);
  return matches ? matches.length : 0;
}
function classifyPdfPage(input) {
  const minChars = Math.max(
    1,
    Math.floor(input.minNativeTextChars ?? DEFAULT_MIN_NATIVE_TEXT_CHARS)
  );
  const meaningfulCharacterCount = countMeaningfulTextChars(input.text);
  if (meaningfulCharacterCount >= minChars) {
    return {
      classification: "native_text",
      requiresOcr: false,
      meaningfulCharacterCount
    };
  }
  if (input.hasImages || Boolean(input.hasVisualOps) || meaningfulCharacterCount > 0) {
    return {
      classification: "requires_ocr",
      requiresOcr: true,
      meaningfulCharacterCount
    };
  }
  return {
    classification: "blank",
    requiresOcr: false,
    meaningfulCharacterCount: 0
  };
}
function summarizePdfExtractionStatus(pages) {
  if (pages.length === 0) {
    return "empty";
  }
  const hasNative = pages.some((page) => page.classification === "native_text");
  const hasOcr = pages.some((page) => page.requiresOcr);
  if (hasNative && hasOcr) {
    return "partial_ocr_required";
  }
  if (hasNative) {
    return "extracted";
  }
  if (hasOcr) {
    return "ocr_required";
  }
  return "empty";
}

// server/validationErrors.ts
var MAX_PDF_PAGES = 30;

// server/pdfTextExtractor.ts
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
var PDF_HEADER_PATTERN = /^%PDF-(?:1\.[0-7]|2\.0)/;
var PDF_TRAILER_TAIL_BYTES = 1024;
var PDF_STARTXREF_EOF_PATTERN = /startxref\s+\d+[\r\n\s]+%%EOF/;
function hasBasicPdfStructureMarkers(bytes) {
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
function isEncryptedPdfException(err) {
  if (err && typeof err === "object") {
    const record = err;
    if (record.name === "PasswordException") {
      return true;
    }
    if (typeof record.message === "string" && /password|encrypted/i.test(record.message)) {
      return true;
    }
  }
  return false;
}
function isMalformedPdfException(err) {
  if (err && typeof err === "object") {
    const record = err;
    return record.name === "InvalidPDFException" || record.name === "FormatError" || record.name === "MissingPDFException" || record.name === "UnexpectedResponseException" || record.name === "UnknownErrorException";
  }
  return false;
}
function toPdfTextSpan(item) {
  if (!item || typeof item !== "object") {
    return null;
  }
  const candidate = item;
  if (typeof candidate.str !== "string") {
    return null;
  }
  const transform = Array.isArray(candidate.transform) ? candidate.transform : null;
  const x = transform && typeof transform[4] === "number" ? transform[4] : void 0;
  const y = transform && typeof transform[5] === "number" ? transform[5] : void 0;
  const scaleY = transform && typeof transform[3] === "number" ? Math.abs(transform[3]) : void 0;
  return {
    str: candidate.str,
    hasEOL: Boolean(candidate.hasEOL),
    ...x !== void 0 ? { x } : {},
    ...y !== void 0 ? { y } : {},
    ...typeof candidate.width === "number" ? { width: candidate.width } : {},
    ...typeof candidate.height === "number" && candidate.height > 0 ? { height: candidate.height } : scaleY !== void 0 && scaleY > 0 ? { height: scaleY } : {}
  };
}
async function extractPdfText(bytes, options = {}) {
  const startedAt = Date.now();
  const maxPages = Math.max(
    1,
    Math.floor(options.maxPages ?? MAX_PDF_EXTRACTION_PAGES)
  );
  const timeoutMs = Math.max(
    10,
    Math.floor(options.timeoutMs ?? DEFAULT_PDF_EXTRACTION_TIMEOUT_MS)
  );
  const minNativeTextChars = options.minNativeTextChars;
  if (options.signal?.aborted) {
    throw new PdfExtractionError(
      "EXTRACTION_ABORTED",
      "PDF text extraction was cancelled before starting.",
      400
    );
  }
  if (!bytes || !hasBasicPdfStructureMarkers(bytes)) {
    throw new PdfExtractionError(
      "MALFORMED_PDF",
      "The PDF file is truncated, missing required end-of-file markers, or malformed.",
      400
    );
  }
  const isolatedBytes = new Uint8Array(bytes.byteLength);
  isolatedBytes.set(bytes);
  const loadingTask = pdfjsLib.getDocument({
    data: isolatedBytes,
    disableFontFace: true,
    useSystemFonts: false,
    enableXfa: false,
    disableRange: true,
    disableStream: true,
    disableAutoFetch: true,
    disableWorkerRendering: true,
    useWorkerFetch: false,
    stopAtErrors: true,
    verbosity: 0
  });
  let pdfDoc = null;
  let timedOut = false;
  let aborted = false;
  let timeoutError = null;
  let timeoutTimer = null;
  const triggerCancel = (err) => {
    if (!timeoutError) {
      timeoutError = err;
    }
    void Promise.resolve(loadingTask.destroy()).catch(() => {
    });
  };
  const onAbort = () => {
    aborted = true;
    triggerCancel(
      new PdfExtractionError(
        "EXTRACTION_ABORTED",
        "PDF text extraction was cancelled during processing.",
        400
      )
    );
  };
  if (options.signal) {
    options.signal.addEventListener("abort", onAbort, { once: true });
  }
  const deadlinePromise = new Promise((_, reject) => {
    timeoutTimer = setTimeout(() => {
      timedOut = true;
      const err = new PdfExtractionError(
        "EXTRACTION_TIMEOUT",
        "PDF text extraction exceeded the maximum allowed processing time.",
        413
      );
      triggerCancel(err);
      reject(err);
    }, timeoutMs);
    timeoutTimer.unref();
  });
  const extractionWork = (async () => {
    pdfDoc = await loadingTask.promise;
    if (timedOut || aborted) {
      throw timeoutError ?? new PdfExtractionError(
        "EXTRACTION_ABORTED",
        "PDF text extraction was cancelled.",
        400
      );
    }
    const pageCount = pdfDoc.numPages;
    if (!Number.isInteger(pageCount) || pageCount < 1) {
      throw new PdfExtractionError(
        "MALFORMED_PDF",
        "The PDF document contains no readable pages.",
        400
      );
    }
    if (pageCount > maxPages) {
      throw new PdfExtractionError(
        "PAGE_LIMIT_EXCEEDED",
        `PDF exceeds the maximum allowed limit of ${maxPages} pages.`,
        413
      );
    }
    const pages = [];
    const nativeTextPages = [];
    const ocrRequiredPages = [];
    const blankPages = [];
    for (let pageNumber = 1; pageNumber <= pageCount; pageNumber += 1) {
      if (timedOut || aborted) {
        throw timeoutError ?? new PdfExtractionError(
          "EXTRACTION_ABORTED",
          "PDF text extraction was cancelled.",
          400
        );
      }
      const page = await pdfDoc.getPage(pageNumber);
      try {
        const textContent = await page.getTextContent({
          includeMarkedContent: false,
          disableNormalization: false
        });
        const spans = [];
        for (const item of textContent.items) {
          const span = toPdfTextSpan(item);
          if (span) {
            spans.push(span);
          }
        }
        const pageText = assemblePageTextFromSpans(spans);
        let hasImages = false;
        let hasVisualOps = false;
        try {
          const operatorList = await page.getOperatorList();
          for (const opCode of operatorList.fnArray) {
            if (IMAGE_OPERATOR_CODES.has(opCode)) {
              hasImages = true;
              hasVisualOps = true;
              break;
            }
            if (VISUAL_NON_TEXT_OPERATOR_CODES.has(opCode)) {
              hasVisualOps = true;
            }
          }
        } catch {
          hasImages = false;
          hasVisualOps = false;
        }
        const classificationResult = classifyPdfPage({
          text: pageText,
          hasImages,
          hasVisualOps,
          minNativeTextChars
        });
        pages.push({
          pageNumber,
          text: pageText,
          characterCount: pageText.length,
          meaningfulCharacterCount: classificationResult.meaningfulCharacterCount,
          classification: classificationResult.classification,
          requiresOcr: classificationResult.requiresOcr,
          hasImages
        });
        if (classificationResult.classification === "native_text") {
          nativeTextPages.push(pageNumber);
        } else if (classificationResult.requiresOcr) {
          ocrRequiredPages.push(pageNumber);
        } else {
          blankPages.push(pageNumber);
        }
      } finally {
        await Promise.resolve(page.cleanup()).catch(() => {
        });
      }
    }
    const status = summarizePdfExtractionStatus(pages);
    const fullText = pages.map((page) => page.text).filter((text) => text.length > 0).join("\n\n");
    return {
      pageCount,
      status,
      fullText,
      pages,
      nativeTextPages,
      ocrRequiredPages,
      blankPages,
      durationMs: Math.max(0, Date.now() - startedAt)
    };
  })();
  try {
    return await Promise.race([extractionWork, deadlinePromise]);
  } catch (err) {
    if (timeoutError) {
      throw timeoutError;
    }
    if (err instanceof PdfExtractionError) {
      throw err;
    }
    if (isEncryptedPdfException(err)) {
      throw new PdfExtractionError(
        "ENCRYPTED_PDF",
        "Encrypted or password-protected PDF files are not supported.",
        400
      );
    }
    if (isMalformedPdfException(err)) {
      throw new PdfExtractionError(
        "MALFORMED_PDF",
        "The PDF file is malformed, corrupted, or unsupported and cannot be processed.",
        400
      );
    }
    throw new PdfExtractionError(
      "INTERNAL_EXTRACTION_ERROR",
      "Unable to extract text from the PDF document due to an unexpected error.",
      500
    );
  } finally {
    if (timeoutTimer) {
      clearTimeout(timeoutTimer);
      timeoutTimer = null;
    }
    if (options.signal) {
      options.signal.removeEventListener("abort", onAbort);
    }
    await Promise.allSettled([extractionWork]);
    if (pdfDoc) {
      await Promise.resolve(pdfDoc.cleanup()).catch(
        () => {
        }
      );
    }
    await Promise.resolve(loadingTask.destroy()).catch(() => {
    });
  }
}

// server/pdfExtractionWorker.ts
if (!parentPort) {
  throw new Error("pdfExtractionWorker must run inside a Worker thread.");
}
var port = parentPort;
port.on("message", async (request) => {
  try {
    const result = await extractPdfText(request.bytes, request.options);
    const response = {
      id: request.id,
      ok: true,
      result
    };
    port.postMessage(response);
  } catch (err) {
    if (err instanceof PdfExtractionError) {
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
        code: "INTERNAL_EXTRACTION_ERROR",
        message: "Unable to extract text from the PDF document due to an unexpected error.",
        statusCode: 500
      }
    };
    port.postMessage(response);
  }
});
