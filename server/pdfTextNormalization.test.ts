import assert from 'node:assert/strict';
import test from 'node:test';
import {
  assemblePageTextFromSpans,
  classifyPdfPage,
  countMeaningfulTextChars,
  normalizePdfText,
  summarizePdfExtractionStatus,
} from './pdfTextNormalization.ts';

test('normalizePdfText normalizes horizontal whitespace while preserving useful line breaks', () => {
  const input =
    '  NoticeLens\t  School   Circular \r\n' +
    '   Date:   25/11/2026\u00A0\u00A0\r\n' +
    '\r\n\r\n\r\n' +
    '  Please   submit   the\tform   by Friday.   ';

  const expected =
    'NoticeLens School Circular\n' +
    'Date: 25/11/2026\n\n' +
    'Please submit the form by Friday.';

  assert.equal(normalizePdfText(input), expected);
});

test('normalizePdfText preserves Hindi Devanagari Unicode and ZWJ/ZWNJ joiners', () => {
  const hindi =
    'विद्यालय  सूचना:\n' +
    'सभी  अभिभावकों  को   सूचित  किया  जाता  है।\n' +
    'क्\u200Dषत्रिय  एवं  र\u200D्य';

  const expected =
    'विद्यालय सूचना:\n' +
    'सभी अभिभावकों को सूचित किया जाता है।\n' +
    'क्\u200Dषत्रिय एवं र\u200D्य';

  assert.equal(normalizePdfText(hindi), expected);
});

test('assemblePageTextFromSpans reconstructs lines from hasEOL and vertical baseline jumps', () => {
  const text = assemblePageTextFromSpans([
    {str: 'School', x: 50, y: 720, width: 35, height: 12},
    {str: 'Notice', x: 90, y: 720, width: 35, height: 12, hasEOL: true},
    {str: 'Line Two', x: 50, y: 700, width: 50, height: 12},
    {str: 'Line Three', x: 50, y: 680, width: 60, height: 12},
  ]);

  assert.equal(text, 'School Notice\nLine Two\nLine Three');
});

test('countMeaningfulTextChars and classifyPdfPage handle English, Hindi, image-only, and blank pages', () => {
  assert.equal(countMeaningfulTextChars('विद्यालय'), 8);
  assert.equal(countMeaningfulTextChars('   ---   '), 0);

  const nativeEnglish = classifyPdfPage({
    text: 'Annual Science Exhibition on Friday',
    hasImages: false,
  });
  assert.equal(nativeEnglish.classification, 'native_text');
  assert.equal(nativeEnglish.requiresOcr, false);

  const nativeHindi = classifyPdfPage({
    text: 'विद्यालय बंद रहेगा',
    hasImages: false,
  });
  assert.equal(nativeHindi.classification, 'native_text');
  assert.equal(nativeHindi.requiresOcr, false);

  const imageOnly = classifyPdfPage({
    text: '',
    hasImages: true,
    hasVisualOps: true,
  });
  assert.equal(imageOnly.classification, 'requires_ocr');
  assert.equal(imageOnly.requiresOcr, true);

  const watermarkWithImage = classifyPdfPage({
    text: '1',
    hasImages: true,
    hasVisualOps: true,
  });
  assert.equal(watermarkWithImage.classification, 'requires_ocr');
  assert.equal(watermarkWithImage.requiresOcr, true);

  const blankPage = classifyPdfPage({
    text: '',
    hasImages: false,
    hasVisualOps: false,
  });
  assert.equal(blankPage.classification, 'blank');
  assert.equal(blankPage.requiresOcr, false);
});

test('summarizePdfExtractionStatus summarizes extracted, partial_ocr_required, ocr_required, and empty documents', () => {
  assert.equal(
    summarizePdfExtractionStatus([
      {classification: 'native_text', requiresOcr: false},
      {classification: 'blank', requiresOcr: false},
    ]),
    'extracted',
  );
  assert.equal(
    summarizePdfExtractionStatus([
      {classification: 'native_text', requiresOcr: false},
      {classification: 'requires_ocr', requiresOcr: true},
    ]),
    'partial_ocr_required',
  );
  assert.equal(
    summarizePdfExtractionStatus([
      {classification: 'requires_ocr', requiresOcr: true},
    ]),
    'ocr_required',
  );
  assert.equal(
    summarizePdfExtractionStatus([
      {classification: 'blank', requiresOcr: false},
    ]),
    'empty',
  );
});
