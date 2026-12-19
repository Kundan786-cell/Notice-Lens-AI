import assert from 'node:assert/strict';
import test from 'node:test';
import {
  analyzeUncoveredTextRegions,
  assessExtractionCompleteness,
  estimateTextAxisFromGrayscalePixels,
  extractNonLineInkMask,
  measureRecognizedInkCoverage,
  scoreOcrCandidate,
  selectBestOcrCandidate,
  selectOrientationCandidates,
  shouldNarrowRecoveryOrientation,
} from './imageOcrScoring.ts';

function buildStripedPixels(
  width: number,
  height: number,
  orientation: 'horizontal' | 'vertical' | 'blank' | 'checker',
): Uint8Array {
  const pixels = new Uint8Array(width * height);
  pixels.fill(255);

  if (orientation === 'blank') {
    return pixels;
  }

  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      let dark = false;
      if (orientation === 'horizontal') {
        dark =
          y % 20 >= 6 &&
          y % 20 <= 12 &&
          x >= 10 &&
          x <= width - 10 &&
          (x - 10) % 12 < 8;
      } else if (orientation === 'vertical') {
        dark =
          x % 20 >= 6 &&
          x % 20 <= 12 &&
          y >= 10 &&
          y <= height - 10 &&
          (y - 10) % 12 < 8;
      } else {
        dark = (Math.floor(x / 16) + Math.floor(y / 16)) % 2 === 0;
      }
      if (dark) {
        pixels[y * width + x] = 20;
      }
    }
  }

  return pixels;
}

function drawRect(
  pixels: Uint8Array,
  width: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  value = 20,
): void {
  for (let y = Math.max(0, y0); y < y1; y += 1) {
    const rowOff = y * width;
    for (let x = Math.max(0, x0); x < Math.min(width, x1); x += 1) {
      pixels[rowOff + x] = value;
    }
  }
}

test('estimateTextAxisFromGrayscalePixels identifies horizontal, vertical, ambiguous, and blank projections', () => {
  const hPixels = buildStripedPixels(120, 120, 'horizontal');
  const hEst = estimateTextAxisFromGrayscalePixels(hPixels, 120, 120);
  assert.equal(hEst.axis, 'horizontal');
  assert.equal(hEst.isLikelyBlank, false);
  assert.ok(hEst.ratio >= 1.18);

  const vPixels = buildStripedPixels(120, 120, 'vertical');
  const vEst = estimateTextAxisFromGrayscalePixels(vPixels, 120, 120);
  assert.equal(vEst.axis, 'vertical');
  assert.equal(vEst.isLikelyBlank, false);
  assert.ok(vEst.ratio <= 1 / 1.18);

  const checkerPixels = buildStripedPixels(128, 128, 'checker');
  const checkerEst = estimateTextAxisFromGrayscalePixels(checkerPixels, 128, 128);
  assert.equal(checkerEst.axis, 'ambiguous');
  assert.equal(checkerEst.isLikelyBlank, false);

  const blankPixels = buildStripedPixels(100, 100, 'blank');
  const blankEst = estimateTextAxisFromGrayscalePixels(blankPixels, 100, 100);
  assert.equal(blankEst.isLikelyBlank, true);
  assert.equal(blankEst.axis, 'ambiguous');
});

test('estimateTextAxisFromGrayscalePixels suppresses thick vertical borders, rectangular frames, and pure line art', () => {
  // Horizontal text-like short strokes with thick vertical border bars on left & right
  const width = 240;
  const height = 160;
  const bordered = new Uint8Array(width * height).fill(255);
  drawRect(bordered, width, 12, 10, 22, 150);
  drawRect(bordered, width, 218, 10, 228, 150);
  for (const rowY of [40, 72, 104]) {
    for (let cx = 50; cx < 185; cx += 14) {
      drawRect(bordered, width, cx, rowY, cx + 8, rowY + 10);
    }
  }
  const borderedEst = estimateTextAxisFromGrayscalePixels(bordered, width, height);
  assert.equal(borderedEst.axis, 'horizontal');
  assert.equal(borderedEst.hasRulingLines, true);
  assert.equal(borderedEst.isLikelyBlank, false);

  // Full rectangular frame around short horizontal text strokes
  const framed = new Uint8Array(width * height).fill(255);
  drawRect(framed, width, 16, 16, 224, 22);
  drawRect(framed, width, 16, 138, 224, 144);
  drawRect(framed, width, 16, 16, 22, 144);
  drawRect(framed, width, 218, 16, 224, 144);
  for (const rowY of [48, 88]) {
    for (let cx = 44; cx < 190; cx += 16) {
      drawRect(framed, width, cx, rowY, cx + 10, rowY + 10);
    }
  }
  const framedEst = estimateTextAxisFromGrayscalePixels(framed, width, height);
  assert.equal(framedEst.axis, 'horizontal');
  assert.equal(framedEst.hasRulingLines, true);

  // Pure ruling lines with no remaining non-line ink -> safely ambiguous, not blank
  const linesOnly = new Uint8Array(width * height).fill(255);
  drawRect(linesOnly, width, 20, 40, 220, 44);
  drawRect(linesOnly, width, 20, 100, 220, 104);
  const linesOnlyEst = estimateTextAxisFromGrayscalePixels(linesOnly, width, height);
  assert.equal(linesOnlyEst.isLikelyBlank, false);
  assert.equal(linesOnlyEst.axis, 'ambiguous');
});

test('selectOrientationCandidates picks 2 candidates when reliable and 4 when ambiguous', () => {
  assert.deepEqual(
    selectOrientationCandidates({axis: 'horizontal', isLikelyBlank: false}),
    [0, 180],
  );
  assert.deepEqual(
    selectOrientationCandidates({axis: 'vertical', isLikelyBlank: false}),
    [90, 270],
  );
  assert.deepEqual(
    selectOrientationCandidates({axis: 'ambiguous', isLikelyBlank: false}),
    [0, 90, 180, 270],
  );
  assert.deepEqual(
    selectOrientationCandidates({axis: 'ambiguous', isLikelyBlank: false}, 2),
    [0, 90],
  );
  assert.deepEqual(
    selectOrientationCandidates({axis: 'ambiguous', isLikelyBlank: true}),
    [0],
  );
});

test('scoreOcrCandidate, measureRecognizedInkCoverage, and assessExtractionCompleteness distinguish partial vs complete results', () => {
  const emptyEval = scoreOcrCandidate(0, '   \n  ', 0);
  assert.equal(emptyEval.isUsable, false);
  assert.equal(emptyEval.normalizedText, '');

  const noisyEval = scoreOcrCandidate(180, '~~~ @@@ ### ^^^ ***', 35);
  assert.equal(noisyEval.isUsable, false);

  const lowConfEval = scoreOcrCandidate(90, 'ab c', 12);
  assert.equal(lowConfEval.isUsable, false);

  const validHindi = scoreOcrCandidate(
    270,
    'सूर्योदय विद्यालय सूचना\nदिनांक: 15 दिसंबर 2026',
    92,
  );
  assert.equal(validHindi.isUsable, true);
  assert.ok(validHindi.score > 92);

  const upsideDownNoise = scoreOcrCandidate(90, '112 Phe ~ 03:80', 41);
  const best = selectBestOcrCandidate([upsideDownNoise, validHindi]);
  assert.equal(best?.angle, 270);
  assert.equal(best?.isUsable, true);

  // Spatial coverage & completeness check
  const w = 200;
  const h = 120;
  const img = new Uint8Array(w * h).fill(255);
  // Top text ink (400 px) + bottom text ink (400 px)
  drawRect(img, w, 20, 20, 60, 30);
  drawRect(img, w, 20, 80, 60, 90);
  const mask = extractNonLineInkMask(img, w, h);
  assert.equal(mask.nonLineInkCount, 800);

  const partialCov = measureRecognizedInkCoverage(
    mask.nonLineMask,
    w,
    h,
    mask.nonLineInkCount,
    [{x0: 20, y0: 20, x1: 60, y1: 30}],
  );
  assert.equal(partialCov.inkCoverageRatio, 0.5);
  assert.equal(partialCov.uncapturedInkPixels, 400);

  const partialCandidate = scoreOcrCandidate(0, 'EXAM SCHEDULE 2026', 96, {
    inkCoverageRatio: partialCov.inkCoverageRatio,
    uncapturedInkPixels: partialCov.uncapturedInkPixels,
    psmMode: 'single_block',
  });
  const partialCheck = assessExtractionCompleteness(partialCandidate);
  assert.equal(partialCheck.isComplete, false);
  assert.ok(partialCheck.warning);

  const fullCov = measureRecognizedInkCoverage(
    mask.nonLineMask,
    w,
    h,
    mask.nonLineInkCount,
    [
      {x0: 20, y0: 20, x1: 60, y1: 30},
      {x0: 20, y0: 80, x1: 60, y1: 90},
    ],
  );
  assert.equal(fullCov.inkCoverageRatio, 1);
  assert.equal(fullCov.uncapturedInkPixels, 0);

  const fullCandidate = scoreOcrCandidate(
    0,
    'EXAM SCHEDULE 2026\nMaths 12 Dec 104',
    95,
    {
      inkCoverageRatio: fullCov.inkCoverageRatio,
      uncapturedInkPixels: fullCov.uncapturedInkPixels,
      psmMode: 'sparse_text',
    },
  );
  const chosen = selectBestOcrCandidate([partialCandidate, fullCandidate]);
  assert.equal(chosen?.psmMode, 'sparse_text');
  assert.equal(assessExtractionCompleteness(fullCandidate).isComplete, true);
});

test('extractNonLineInkMask preserves Devanagari shirorekha bars while still suppressing uniform ruling lines', () => {
  const width = 260;
  const height = 120;
  const shiro = new Uint8Array(width * height).fill(255);
  // Long horizontal headline bar (100 px >= 22% of 260 px) with 8 hanging character stems
  drawRect(shiro, width, 30, 32, 160, 36);
  for (let i = 0; i < 8; i += 1) {
    const sx = 34 + i * 16;
    drawRect(shiro, width, sx, 36, sx + 5, 58);
  }
  const mask = extractNonLineInkMask(shiro, width, height);
  assert.equal(mask.hasRulingLines, false);
  assert.equal(mask.nonLineInkCount, mask.rawInkCount);
});

test('analyzeUncoveredTextRegions detects small faint omitted text near edges and ignores decorative concentric rings and dashed rules', () => {
  // 1. Large heading (covered) + small faint footnote near bottom-left edge (uncovered)
  const w = 320;
  const h = 160;
  const img = new Uint8Array(w * h).fill(255);
  drawRect(img, w, 20, 20, 260, 56, 15);
  // Small faint #8c8c8c (140) glyph row near bottom-left edge (x=6..150, y=140..150)
  for (let i = 0; i < 10; i += 1) {
    drawRect(img, w, 6 + i * 14, 140, 14 + i * 14, 150, 140);
  }
  const mask = extractNonLineInkMask(img, w, h);
  const regionMetrics = analyzeUncoveredTextRegions(img, w, h, mask, [
    {x0: 20, y0: 20, x1: 260, y1: 56},
  ]);
  assert.ok(regionMetrics.inkCoverageRatio >= 0.85);
  assert.ok((regionMetrics.omittedTextRegionCount ?? 0) >= 1);

  const partialCheck = assessExtractionCompleteness(
    scoreOcrCandidate(0, 'BIG HEADING', 96, {
      ...regionMetrics,
      psmMode: 'single_block',
    }),
  );
  assert.equal(partialCheck.isComplete, false);
  assert.ok(partialCheck.warning);

  // 2. Covered text + decorative concentric rings & dashed border -> complete
  const decoW = 300;
  const decoH = 200;
  const deco = new Uint8Array(decoW * decoH).fill(255);
  drawRect(deco, decoW, 60, 40, 220, 62, 15);
  // Top & bottom elongated horizontal dashes (20x6)
  for (let x = 20; x < 270; x += 32) {
    drawRect(deco, decoW, x, 10, x + 20, 16, 20);
    drawRect(deco, decoW, x, 184, x + 20, 190, 20);
  }
  // Concentric hollow ring + inner dot (nested components)
  drawRect(deco, decoW, 110, 96, 180, 102, 20);
  drawRect(deco, decoW, 110, 156, 180, 162, 20);
  drawRect(deco, decoW, 110, 96, 116, 162, 20);
  drawRect(deco, decoW, 174, 96, 180, 162, 20);
  drawRect(deco, decoW, 138, 122, 152, 136, 20);

  const decoMask = extractNonLineInkMask(deco, decoW, decoH);
  const decoMetrics = analyzeUncoveredTextRegions(deco, decoW, decoH, decoMask, [
    {x0: 60, y0: 40, x1: 220, y1: 62},
  ]);
  assert.equal(decoMetrics.omittedTextRegionCount, 0);
  assert.equal(
    assessExtractionCompleteness(
      scoreOcrCandidate(0, 'HOLIDAY TOMORROW', 96, {
        ...decoMetrics,
        psmMode: 'single_block',
      }),
    ).isComplete,
    true,
  );

  // 3. Uncertain completeness when non-line ink exists without word boxes
  const uncertain = analyzeUncoveredTextRegions(img, w, h, mask, []);
  assert.equal(uncertain.completenessUncertain, true);
  assert.equal(
    assessExtractionCompleteness(
      scoreOcrCandidate(0, 'HEADING', 90, {...uncertain}),
    ).isComplete,
    false,
  );
});

test('scoreOcrCandidate and shouldNarrowRecoveryOrientation reject low-confidence hallucinations with high coverage', () => {
  const hallucination = scoreOcrCandidate(180, 'cog lleH Imog 20\nRR Sr', 42, {
    inkCoverageRatio: 0.9,
    uncapturedInkPixels: 50,
  });
  const partialClean = scoreOcrCandidate(0, 'Event Room Quiz Bowl', 85, {
    inkCoverageRatio: 0.55,
    uncapturedInkPixels: 200,
  });
  assert.ok(partialClean.score > hallucination.score);
  assert.equal(shouldNarrowRecoveryOrientation(hallucination), false);
  assert.equal(shouldNarrowRecoveryOrientation(partialClean), true);
});

function drawTwoGlyphHorizPair(
  img: Uint8Array,
  width: number,
  x: number,
  y: number,
): void {
  // Left hollow-ish glyph ("B"-like 6x9, ~32 px, fill ~0.59)
  drawRect(img, width, x, y, x + 2, y + 9, 30);
  drawRect(img, width, x, y, x + 5, y + 2, 30);
  drawRect(img, width, x, y + 4, x + 5, y + 5, 30);
  drawRect(img, width, x, y + 7, x + 5, y + 9, 30);
  drawRect(img, width, x + 4, y + 1, x + 6, y + 8, 30);
  // Right stepped glyph ("2"-like 6x9, ~24 px, fill ~0.44)
  const rx = x + 8;
  drawRect(img, width, rx, y, rx + 6, y + 2, 30);
  drawRect(img, width, rx + 4, y + 2, rx + 6, y + 4, 30);
  drawRect(img, width, rx + 1, y + 4, rx + 5, y + 6, 30);
  drawRect(img, width, rx, y + 6, rx + 2, y + 7, 30);
  drawRect(img, width, rx, y + 7, rx + 6, y + 9, 30);
}

test('analyzeUncoveredTextRegions detects isolated 2-char alphanumeric codes while ignoring punctuation, small logos, random noise, and guarding low confidence', () => {
  const w = 420;
  const h = 220;

  // 1. Horizontal & vertical isolated 2-character codes ("B2", "12" style pairs)
  const pairImg = new Uint8Array(w * h).fill(255);
  drawRect(pairImg, w, 24, 24, 220, 56, 15);
  drawTwoGlyphHorizPair(pairImg, w, 360, 185);
  const pairMask = extractNonLineInkMask(pairImg, w, h);
  const pairMetrics = analyzeUncoveredTextRegions(pairImg, w, h, pairMask, [
    {x0: 24, y0: 24, x1: 220, y1: 56},
  ]);
  assert.equal(pairMetrics.omittedTextRegionCount, 1);
  assert.equal(
    assessExtractionCompleteness(
      scoreOcrCandidate(0, 'EXAM HALL', 95, {...pairMetrics}),
    ).isComplete,
    false,
  );

  // Vertical (90-deg rotated) 2-glyph pair
  const vertImg = new Uint8Array(w * h).fill(255);
  drawRect(vertImg, w, 24, 24, 220, 56, 15);
  // Two 9x6 glyphs stacked vertically at x=360, y=140 and y=149
  drawRect(vertImg, w, 360, 140, 369, 142, 30);
  drawRect(vertImg, w, 360, 144, 369, 146, 30);
  drawRect(vertImg, w, 360, 140, 362, 146, 30);
  drawRect(vertImg, w, 360, 149, 369, 151, 30);
  drawRect(vertImg, w, 367, 151, 369, 155, 30);
  drawRect(vertImg, w, 360, 153, 366, 155, 30);
  const vertMask = extractNonLineInkMask(vertImg, w, h);
  const vertMetrics = analyzeUncoveredTextRegions(vertImg, w, h, vertMask, [
    {x0: 24, y0: 24, x1: 220, y1: 56},
  ]);
  assert.equal(vertMetrics.omittedTextRegionCount, 1);

  // 2. Merged 2-character compact code (18x10, aspect 1.8, hollow fill < 0.72)
  const mergedImg = new Uint8Array(w * h).fill(255);
  drawRect(mergedImg, w, 24, 24, 220, 56, 15);
  drawRect(mergedImg, w, 350, 180, 368, 182, 30);
  drawRect(mergedImg, w, 350, 182, 352, 190, 30);
  drawRect(mergedImg, w, 366, 182, 368, 190, 30);
  drawRect(mergedImg, w, 350, 188, 368, 190, 30);
  const mergedMask = extractNonLineInkMask(mergedImg, w, h);
  const mergedMetrics = analyzeUncoveredTextRegions(mergedImg, w, h, mergedMask, [
    {x0: 24, y0: 24, x1: 220, y1: 56},
  ]);
  assert.equal(mergedMetrics.omittedTextRegionCount, 1);

  // 3. Isolated punctuation marks (".", "!", ":", ";") -> must NOT trigger partial
  const punctImg = new Uint8Array(w * h).fill(255);
  drawRect(punctImg, w, 24, 24, 220, 56, 15);
  // Period 2x3
  drawRect(punctImg, w, 60, 170, 62, 173, 30);
  // Exclamation "!" 2x7 stem + 2x2 dot
  drawRect(punctImg, w, 150, 160, 152, 167, 30);
  drawRect(punctImg, w, 150, 170, 152, 172, 30);
  // Colon ":" 2x3 + 2x3
  drawRect(punctImg, w, 260, 162, 262, 165, 30);
  drawRect(punctImg, w, 260, 169, 262, 172, 30);
  const punctMask = extractNonLineInkMask(punctImg, w, h);
  const punctMetrics = analyzeUncoveredTextRegions(punctImg, w, h, punctMask, [
    {x0: 24, y0: 24, x1: 220, y1: 56},
  ]);
  assert.equal(punctMetrics.omittedTextRegionCount, 0);

  // 4. Small printed square logo (22x22 symmetric emblem) + random distant noise specks
  const logoNoiseImg = new Uint8Array(w * h).fill(255);
  drawRect(logoNoiseImg, w, 24, 24, 220, 56, 15);
  drawRect(logoNoiseImg, w, 340, 150, 362, 172, 25);
  drawRect(logoNoiseImg, w, 50, 160, 53, 163, 40);
  drawRect(logoNoiseImg, w, 82, 164, 85, 167, 40);
  const logoNoiseMask = extractNonLineInkMask(logoNoiseImg, w, h);
  const logoNoiseMetrics = analyzeUncoveredTextRegions(
    logoNoiseImg,
    w,
    h,
    logoNoiseMask,
    [{x0: 24, y0: 24, x1: 220, y1: 56}],
  );
  assert.equal(logoNoiseMetrics.omittedTextRegionCount, 0);

  // 5. Low confidence (< 60) prefers partial/uncertain even when omittedTextRegionCount === 0
  const lowConfCompleteness = assessExtractionCompleteness(
    scoreOcrCandidate(0, 'EXAM HALL NOTICE', 48, {
      inkCoverageRatio: 1,
      uncapturedInkPixels: 0,
      omittedTextRegionCount: 0,
    }),
  );
  assert.equal(lowConfCompleteness.isComplete, false);
  assert.equal(lowConfCompleteness.completenessUncertain, true);
});

test('analyzeUncoveredTextRegions distinguishes dotted backgrounds (sparse, dense, varied sizes/contrast) from small text over dots', () => {
  const w = 480;
  const h = 280;

  // 1. Sparse light dotted background (4x4, spacing 64x56, #c0c0c0)
  // 2. Dense darker dotted background (4x4, spacing 20x20, #707070)
  // 3. Wide larger sparse dots (10x10, spacing 84x76, #909090)
  for (const cfg of [
    {size: 4, stepX: 64, stepY: 56, px: 192},
    {size: 4, stepX: 20, stepY: 20, px: 112},
    {size: 10, stepX: 84, stepY: 76, px: 144},
  ]) {
    const img = new Uint8Array(w * h).fill(255);
    for (let y = 16; y < h - 16; y += cfg.stepY) {
      for (let x = 16; x < w - 16; x += cfg.stepX) {
        drawRect(img, w, x, y, x + cfg.size, y + cfg.size, cfg.px);
      }
    }
    drawRect(img, w, 40, 40, 320, 80, 15);
    const mask = extractNonLineInkMask(img, w, h);
    const metrics = analyzeUncoveredTextRegions(img, w, h, mask, [
      {x0: 40, y0: 40, x1: 320, y1: 80},
    ]);
    assert.equal(
      metrics.omittedTextRegionCount,
      0,
      `Expected dotted grid ${JSON.stringify(cfg)} to have 0 omitted regions`,
    );
    assert.ok(metrics.inkCoverageRatio >= 0.9);
  }

  // 4. Small omitted 2-char alphanumeric code overlapping a dotted watermark grid MUST still be flagged
  const textOverDots = new Uint8Array(w * h).fill(255);
  for (let y = 16; y < h - 16; y += 32) {
    for (let x = 16; x < w - 16; x += 36) {
      drawRect(textOverDots, w, x, y, x + 4, y + 4, 185);
    }
  }
  drawRect(textOverDots, w, 40, 40, 320, 80, 15);
  drawTwoGlyphHorizPair(textOverDots, w, 390, 225);
  const textOverDotsMask = extractNonLineInkMask(textOverDots, w, h);
  const textOverDotsMetrics = analyzeUncoveredTextRegions(
    textOverDots,
    w,
    h,
    textOverDotsMask,
    [{x0: 40, y0: 40, x1: 320, y1: 80}],
  );
  assert.equal(textOverDotsMetrics.omittedTextRegionCount, 1);
  assert.equal(
    assessExtractionCompleteness(
      scoreOcrCandidate(0, 'SCHOOL NOTICE', 95, {...textOverDotsMetrics}),
    ).isComplete,
    false,
  );
});

test('Task 1.4C.2H unit regressions: narrow-glyph 2-char codes (A1, 12, 11) and localized 9-14px dot grids vs negative controls', () => {
  const drawCircleApprox = (
    pixels: Uint8Array,
    width: number,
    cx: number,
    cy: number,
    r: number,
    value: number,
  ) => {
    const x0 = Math.floor(cx - r);
    const x1 = Math.ceil(cx + r);
    const y0 = Math.floor(cy - r);
    const y1 = Math.ceil(cy + r);
    for (let y = y0; y <= y1; y += 1) {
      if (y < 0) continue;
      for (let x = x0; x <= x1; x += 1) {
        if (x < 0 || x >= width) continue;
        const dx = x - cx;
        const dy = y - cy;
        if (dx * dx + dy * dy <= r * r + 0.25) {
          pixels[y * width + x] = value;
        }
      }
    }
  };

  // Helper drawing narrow "1" (3x8, area=11) + "A" (7x8, area=26) or "2" (5x8, area=22) horizontally
  const drawNarrowDigitOneHoriz = (
    pixels: Uint8Array,
    width: number,
    x: number,
    y: number,
    px: number,
  ) => {
    // Stem 2x8 (=16? Wait: 1x8 stem + 2x2 serif + 3x1 base -> exact 11 px in 3x8 box)
    drawRect(pixels, width, x + 1, y, x + 2, y + 8, px); // 8 px
    drawRect(pixels, width, x, y + 1, x + 1, y + 2, px); // +1 = 9 px
    drawRect(pixels, width, x, y + 7, x + 1, y + 8, px); // +1 = 10 px
    drawRect(pixels, width, x + 2, y + 7, x + 3, y + 8, px); // +1 = 11 px
  };

  const drawGlyphAHoriz = (
    pixels: Uint8Array,
    width: number,
    x: number,
    y: number,
    px: number,
  ) => {
    // 7x8 hollow A (~26 px)
    drawRect(pixels, width, x + 2, y, x + 5, y + 1, px); // 3
    drawRect(pixels, width, x + 1, y + 1, x + 3, y + 8, px); // 14 -> 17? trim to 26
    drawRect(pixels, width, x + 4, y + 1, x + 6, y + 8, px);
    drawRect(pixels, width, x + 2, y + 4, x + 5, y + 5, px);
    drawRect(pixels, width, x, y + 6, x + 1, y + 8, px);
    drawRect(pixels, width, x + 6, y + 6, x + 7, y + 8, px);
  };

  const drawGlyphTwoHoriz = (
    pixels: Uint8Array,
    width: number,
    x: number,
    y: number,
    px: number,
  ) => {
    // 5x8 stepped "2" (~22 px)
    drawRect(pixels, width, x, y, x + 5, y + 1, px);
    drawRect(pixels, width, x + 3, y + 1, x + 5, y + 4, px);
    drawRect(pixels, width, x + 1, y + 4, x + 4, y + 5, px);
    drawRect(pixels, width, x, y + 5, x + 2, y + 7, px);
    drawRect(pixels, width, x, y + 7, x + 5, y + 8, px);
  };

  const w = 480;
  const h = 240;

  // 1a. Faint "A1" at bottom-right page edge (3x8 area=11 "1") -> must trigger omission
  const faintA1 = new Uint8Array(w * h).fill(255);
  drawRect(faintA1, w, 30, 24, 240, 58, 15);
  drawGlyphAHoriz(faintA1, w, 444, 224, 130);
  drawNarrowDigitOneHoriz(faintA1, w, 453, 224, 130);
  const faintA1Mask = extractNonLineInkMask(faintA1, w, h);
  const faintA1Metrics = analyzeUncoveredTextRegions(faintA1, w, h, faintA1Mask, [
    {x0: 30, y0: 24, x1: 240, y1: 58},
  ]);
  assert.equal(faintA1Metrics.omittedTextRegionCount, 1);

  // 1b. Faint "12" horizontally inside a table cell (1px spacing, spanW=9, "1" area=11)
  const table12 = new Uint8Array(w * h).fill(255);
  drawRect(table12, w, 30, 24, 240, 58, 15);
  // Table box lines
  drawRect(table12, w, 30, 100, 420, 103, 20);
  drawRect(table12, w, 30, 180, 420, 183, 20);
  drawRect(table12, w, 30, 100, 33, 183, 20);
  drawRect(table12, w, 417, 100, 420, 183, 20);
  drawNarrowDigitOneHoriz(table12, w, 360, 136, 130);
  drawGlyphTwoHoriz(table12, w, 364, 136, 130);
  const table12Mask = extractNonLineInkMask(table12, w, h);
  const table12Metrics = analyzeUncoveredTextRegions(table12, w, h, table12Mask, [
    {x0: 30, y0: 24, x1: 240, y1: 58},
  ]);
  assert.equal(table12Metrics.omittedTextRegionCount, 1);

  // 1c. Faint "11" horizontally (two narrow glyphs, area=11+11=22)
  const faint11 = new Uint8Array(w * h).fill(255);
  drawRect(faint11, w, 30, 24, 240, 58, 15);
  drawNarrowDigitOneHoriz(faint11, w, 430, 222, 130);
  drawNarrowDigitOneHoriz(faint11, w, 435, 222, 130);
  const faint11Mask = extractNonLineInkMask(faint11, w, h);
  const faint11Metrics = analyzeUncoveredTextRegions(faint11, w, h, faint11Mask, [
    {x0: 30, y0: 24, x1: 240, y1: 58},
  ]);
  assert.equal(faint11Metrics.omittedTextRegionCount, 1);

  // 1d. Vertical (rotated 90 deg) "A1" & "12" with 8x3 (area=11) narrow "1"
  const drawNarrowOneVert = (
    pixels: Uint8Array,
    width: number,
    x: number,
    y: number,
    px: number,
  ) => {
    drawRect(pixels, width, x, y + 1, x + 8, y + 2, px);
    drawRect(pixels, width, x + 1, y, x + 2, y + 1, px);
    drawRect(pixels, width, x + 7, y, x + 8, y + 1, px);
    drawRect(pixels, width, x + 7, y + 2, x + 8, y + 3, px);
  };
  const vert12 = new Uint8Array(w * h).fill(255);
  drawRect(vert12, w, 30, 24, 64, 180, 15);
  drawNarrowOneVert(vert12, w, 412, 190, 130);
  // Vertical 8x5 "2"
  drawRect(vert12, w, 412, 195, 420, 197, 130);
  drawRect(vert12, w, 415, 197, 420, 198, 130);
  drawRect(vert12, w, 412, 198, 417, 200, 130);
  const vert12Mask = extractNonLineInkMask(vert12, w, h);
  const vert12Metrics = analyzeUncoveredTextRegions(vert12, w, h, vert12Mask, [
    {x0: 30, y0: 24, x1: 64, y1: 180},
  ]);
  assert.equal(vert12Metrics.omittedTextRegionCount, 1);

  // 1e. Negative controls: ".", "!", ":", twin solid bars "||", speckles, solid logo, decorative circle+diamond
  const negatives = new Uint8Array(w * h).fill(255);
  drawRect(negatives, w, 30, 24, 240, 58, 15);
  // "." (3x3)
  drawRect(negatives, w, 50, 180, 53, 183, 30);
  // "!" (3x10 + 3x3)
  drawRect(negatives, w, 120, 170, 123, 180, 30);
  drawRect(negatives, w, 120, 183, 123, 186, 30);
  // ":" (3x3 + 3x3)
  drawRect(negatives, w, 190, 173, 193, 176, 30);
  drawRect(negatives, w, 190, 180, 193, 183, 30);
  // Twin solid 2x8 border tick bars "||" (fill = 1.0)
  drawRect(negatives, w, 250, 172, 252, 180, 30);
  drawRect(negatives, w, 254, 172, 256, 180, 30);
  // Solid 24x24 logo
  drawRect(negatives, w, 320, 165, 344, 189, 25);
  // Decorative circle (r=10, 20x20) + separated diamond (22x22, gapX=36)
  drawCircleApprox(negatives, w, 400, 175, 10, 30);
  for (let dy = -11; dy <= 11; dy += 1) {
    const span = 11 - Math.abs(dy);
    drawRect(negatives, w, 456 - span, 175 + dy, 456 + span + 1, 176 + dy, 30);
  }
  const negMask = extractNonLineInkMask(negatives, w, h);
  const negMetrics = analyzeUncoveredTextRegions(negatives, w, h, negMask, [
    {x0: 30, y0: 24, x1: 240, y1: 58},
  ]);
  assert.equal(negMetrics.omittedTextRegionCount, 0);

  // 2a. Localized 10x10 dot grid patch (~27% x 25% of 940x470) across varied sizes/spacings/contrasts -> 0 omitted
  const pw = 940;
  const ph = 470;
  for (const cfg of [
    {r: 4.5, stepX: 28, stepY: 28, x0: 660, y0: 320, cols: 8, rows: 4, px: 150}, // 9x9 localized
    {r: 5, stepX: 30, stepY: 30, x0: 660, y0: 320, cols: 8, rows: 4, px: 150}, // ~27% x 25%, 11x11
    {r: 5, stepX: 22, stepY: 22, x0: 680, y0: 330, cols: 5, rows: 4, px: 130}, // dense 11x11 (gap=11)
    {r: 6, stepX: 34, stepY: 32, x0: 650, y0: 300, cols: 6, rows: 4, px: 165}, // 13x13 localized
    {r: 6.5, stepX: 36, stepY: 34, x0: 640, y0: 290, cols: 5, rows: 4, px: 140}, // 13-14px localized
  ]) {
    const patchImg = new Uint8Array(pw * ph).fill(255);
    drawRect(patchImg, pw, 60, 50, 480, 100, 15);
    for (let row = 0; row < cfg.rows; row += 1) {
      for (let col = 0; col < cfg.cols; col += 1) {
        drawCircleApprox(
          patchImg,
          pw,
          cfg.x0 + col * cfg.stepX,
          cfg.y0 + row * cfg.stepY,
          cfg.r,
          cfg.px,
        );
      }
    }
    const patchMask = extractNonLineInkMask(patchImg, pw, ph);
    const patchMetrics = analyzeUncoveredTextRegions(patchImg, pw, ph, patchMask, [
      {x0: 60, y0: 50, x1: 480, y1: 100},
    ]);
    assert.equal(
      patchMetrics.omittedTextRegionCount,
      0,
      `Expected localized dot patch ${JSON.stringify(cfg)} to be excluded`,
    );
  }

  // 2b. Omitted short code ("A1") ADJACENT to / OVERLAPPING a localized 10x10 dot grid MUST still flag partial
  const codeNearPatch = new Uint8Array(pw * ph).fill(255);
  drawRect(codeNearPatch, pw, 60, 50, 480, 100, 15);
  for (let row = 0; row < 4; row += 1) {
    for (let col = 0; col < 8; col += 1) {
      drawCircleApprox(codeNearPatch, pw, 660 + col * 30, 320 + row * 30, 5, 150);
    }
  }
  drawGlyphAHoriz(codeNearPatch, pw, 670, 290, 90);
  drawNarrowDigitOneHoriz(codeNearPatch, pw, 679, 290, 90);
  const codeNearPatchMask = extractNonLineInkMask(codeNearPatch, pw, ph);
  const codeNearPatchMetrics = analyzeUncoveredTextRegions(
    codeNearPatch,
    pw,
    ph,
    codeNearPatchMask,
    [{x0: 60, y0: 50, x1: 480, y1: 100}],
  );
  assert.equal(codeNearPatchMetrics.omittedTextRegionCount, 1);

  // 2c. Omitted tight 10x10 digit pair ("08"-style, same size & same #969696 color as grid dots) MUST be protected
  const sameColorDigitsNearPatch = new Uint8Array(pw * ph).fill(255);
  drawRect(sameColorDigitsNearPatch, pw, 60, 50, 480, 100, 15);
  for (let row = 0; row < 4; row += 1) {
    for (let col = 0; col < 8; col += 1) {
      drawCircleApprox(sameColorDigitsNearPatch, pw, 660 + col * 30, 320 + row * 30, 5, 150);
    }
  }
  // Two 10x10 hollow/rounded digits separated by only 3px horizontally at same brightness (150)
  drawRect(sameColorDigitsNearPatch, pw, 120, 320, 130, 322, 150);
  drawRect(sameColorDigitsNearPatch, pw, 120, 328, 130, 330, 150);
  drawRect(sameColorDigitsNearPatch, pw, 120, 322, 123, 328, 150);
  drawRect(sameColorDigitsNearPatch, pw, 127, 322, 130, 328, 150);
  drawRect(sameColorDigitsNearPatch, pw, 133, 320, 143, 322, 150);
  drawRect(sameColorDigitsNearPatch, pw, 133, 324, 143, 326, 150);
  drawRect(sameColorDigitsNearPatch, pw, 133, 328, 143, 330, 150);
  drawRect(sameColorDigitsNearPatch, pw, 133, 322, 136, 328, 150);
  drawRect(sameColorDigitsNearPatch, pw, 140, 322, 143, 328, 150);
  const sameColorMask = extractNonLineInkMask(sameColorDigitsNearPatch, pw, ph);
  const sameColorMetrics = analyzeUncoveredTextRegions(
    sameColorDigitsNearPatch,
    pw,
    ph,
    sameColorMask,
    [{x0: 60, y0: 50, x1: 480, y1: 100}],
  );
  assert.equal(sameColorMetrics.omittedTextRegionCount, 1);

  // 2d. Tight staggered 10x10 unreadable text-band simulation (dx=18, stagger +8, gap=8) MUST remain partial
  const staggeredBand = new Uint8Array(pw * ph).fill(255);
  drawRect(staggeredBand, pw, 60, 50, 480, 100, 15);
  for (let row = 0; row < 4; row += 1) {
    const baseY = 290 + row * 48;
    for (let x = 70, idx = 0; x < 760; x += 18, idx += 1) {
      drawCircleApprox(staggeredBand, pw, x, baseY + (idx % 2) * 8, 5, 122);
    }
  }
  const staggeredMask = extractNonLineInkMask(staggeredBand, pw, ph);
  const staggeredMetrics = analyzeUncoveredTextRegions(
    staggeredBand,
    pw,
    ph,
    staggeredMask,
    [{x0: 60, y0: 50, x1: 480, y1: 100}],
  );
  assert.ok((staggeredMetrics.omittedTextRegionCount ?? 0) >= 1);
});

