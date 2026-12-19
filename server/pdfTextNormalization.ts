export const DEFAULT_MIN_NATIVE_TEXT_CHARS = 12;

export type PdfPageClassification = 'native_text' | 'requires_ocr' | 'blank';

export type PdfDocumentExtractionStatus =
  | 'extracted'
  | 'partial_ocr_required'
  | 'ocr_required'
  | 'empty';

export interface PdfTextSpan {
  str: string;
  hasEOL?: boolean;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
}

export interface ClassifyPdfPageInput {
  text: string;
  hasImages: boolean;
  hasVisualOps?: boolean;
  minNativeTextChars?: number;
}

export interface PdfPageClassificationResult {
  classification: PdfPageClassification;
  requiresOcr: boolean;
  meaningfulCharacterCount: number;
}

const CONTROL_CHARS_EXCEPT_LF_TAB =
  /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;
const HORIZONTAL_WHITESPACE_RUN = /[ \t\f\v\u00A0]+/g;
const MEANINGFUL_TEXT_CHAR_PATTERN = /[\p{L}\p{M}\p{N}]/gu;

/**
 * Normalizes extracted PDF text while preserving meaningful line breaks,
 * English punctuation, and Hindi Devanagari Unicode (including matras,
 * virama, anusvara, and ZWJ/ZWNJ joiners).
 */
export function normalizePdfText(rawText: string): string {
  if (!rawText) {
    return '';
  }

  const unifiedNewlines = rawText
    .replace(/\r\n?/g, '\n')
    .replace(CONTROL_CHARS_EXCEPT_LF_TAB, '');

  const normalizedLines = unifiedNewlines
    .split('\n')
    .map((line) => line.replace(HORIZONTAL_WHITESPACE_RUN, ' ').trim());

  return normalizedLines
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Reconstructs clean lines from PDF.js TextItem spans, respecting explicit
 * `hasEOL` markers as well as vertical baseline changes between blocks.
 */
export function assemblePageTextFromSpans(
  spans: readonly PdfTextSpan[],
): string {
  if (spans.length === 0) {
    return '';
  }

  const lines: string[] = [];
  let currentLine = '';
  let prevSpan: PdfTextSpan | null = null;

  const flushLine = () => {
    lines.push(currentLine);
    currentLine = '';
    prevSpan = null;
  };

  for (const span of spans) {
    const text = typeof span.str === 'string' ? span.str : '';

    if (prevSpan) {
      const hasCoords =
        typeof prevSpan.y === 'number' &&
        Number.isFinite(prevSpan.y) &&
        typeof span.y === 'number' &&
        Number.isFinite(span.y);
      const refHeight = Math.max(
        Math.abs(prevSpan.height ?? 0),
        Math.abs(span.height ?? 0),
        10,
      );

      if (hasCoords) {
        const dy = Math.abs((span.y as number) - (prevSpan.y as number));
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
          const hasHorizontalCoords =
            typeof prevSpan.x === 'number' &&
            Number.isFinite(prevSpan.x) &&
            typeof prevSpan.width === 'number' &&
            Number.isFinite(prevSpan.width) &&
            typeof span.x === 'number' &&
            Number.isFinite(span.x);

          if (hasHorizontalCoords) {
            const prevEnd = (prevSpan.x as number) + (prevSpan.width as number);
            const gap = (span.x as number) - prevEnd;
            const refHeight = Math.max(
              Math.abs(prevSpan.height ?? 0),
              Math.abs(span.height ?? 0),
              10,
            );
            if (gap > Math.max(1.5, refHeight * 0.16)) {
              currentLine += ' ';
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

  return normalizePdfText(lines.join('\n'));
}

export function countMeaningfulTextChars(text: string): number {
  if (!text) {
    return 0;
  }
  const matches = text.match(MEANINGFUL_TEXT_CHAR_PATTERN);
  return matches ? matches.length : 0;
}

export function classifyPdfPage(
  input: ClassifyPdfPageInput,
): PdfPageClassificationResult {
  const minChars = Math.max(
    1,
    Math.floor(input.minNativeTextChars ?? DEFAULT_MIN_NATIVE_TEXT_CHARS),
  );
  const meaningfulCharacterCount = countMeaningfulTextChars(input.text);

  if (meaningfulCharacterCount >= minChars) {
    return {
      classification: 'native_text',
      requiresOcr: false,
      meaningfulCharacterCount,
    };
  }

  if (
    input.hasImages ||
    Boolean(input.hasVisualOps) ||
    meaningfulCharacterCount > 0
  ) {
    return {
      classification: 'requires_ocr',
      requiresOcr: true,
      meaningfulCharacterCount,
    };
  }

  return {
    classification: 'blank',
    requiresOcr: false,
    meaningfulCharacterCount: 0,
  };
}

export function summarizePdfExtractionStatus(
  pages: ReadonlyArray<{
    classification: PdfPageClassification;
    requiresOcr: boolean;
  }>,
): PdfDocumentExtractionStatus {
  if (pages.length === 0) {
    return 'empty';
  }

  const hasNative = pages.some((page) => page.classification === 'native_text');
  const hasOcr = pages.some((page) => page.requiresOcr);

  if (hasNative && hasOcr) {
    return 'partial_ocr_required';
  }
  if (hasNative) {
    return 'extracted';
  }
  if (hasOcr) {
    return 'ocr_required';
  }
  return 'empty';
}
