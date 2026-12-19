import {normalizePdfText} from './pdfTextNormalization.ts';

export type OcrOrientationAngle = 0 | 90 | 180 | 270;
export type TextAxisClass = 'horizontal' | 'vertical' | 'ambiguous';
export type OcrSegmentationMode = 'single_block' | 'sparse_text';

export const OCR_LANGUAGE_MODE = 'eng+hin' as const;
export const DEFAULT_PROJECTION_AXIS_MIN_RATIO = 1.18;
export const MIN_USABLE_OCR_MEANINGFUL_CHARS = 3;
export const MIN_USABLE_OCR_CONFIDENCE = 20;
export const RELIABLE_ORIENTATION_CONFIDENCE = 75;
export const MIN_NON_BLANK_PROJECTION_STD = 0.1;
export const SPARSE_FALLBACK_INK_COVERAGE_THRESHOLD = 0.85;
export const MIN_COMPLETE_INK_COVERAGE_RATIO = 0.8;
export const MIN_UNCAPTURED_INK_PIXELS_FOR_PARTIAL = 150;
export const MIN_CONFIDENT_COMPLETE_OCR = 60;

export interface InkBoundingBox {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

export interface NonLineInkMaskResult {
  nonLineMask: Uint8Array;
  isLinePixel: Uint8Array;
  nonLineInkCount: number;
  rawInkCount: number;
  hasRulingLines: boolean;
  cutoff: number;
}

export interface InkCoverageMetrics {
  inkCoverageRatio: number;
  uncapturedInkPixels: number;
  omittedTextRegionCount?: number;
  omittedTextInkPixels?: number;
  completenessUncertain?: boolean;
}

export interface TextAxisEstimate {
  axis: TextAxisClass;
  rowStd: number;
  colStd: number;
  ratio: number;
  isLikelyBlank: boolean;
  hasRulingLines: boolean;
}

export interface ScoreCandidateOptions {
  inkCoverageRatio?: number;
  uncapturedInkPixels?: number;
  omittedTextRegionCount?: number;
  omittedTextInkPixels?: number;
  completenessUncertain?: boolean;
  psmMode?: OcrSegmentationMode;
}

export interface OcrCandidateEvaluation {
  angle: OcrOrientationAngle;
  psmMode: OcrSegmentationMode;
  normalizedText: string;
  confidence: number;
  score: number;
  readableChars: number;
  wordCount: number;
  weirdChars: number;
  inkCoverageRatio: number;
  uncapturedInkPixels: number;
  omittedTextRegionCount?: number;
  omittedTextInkPixels?: number;
  completenessUncertain?: boolean;
  isUsable: boolean;
}

export interface ExtractionCompleteness {
  isComplete: boolean;
  inkCoverageRatio: number;
  uncapturedInkPixels: number;
  omittedTextRegionCount?: number;
  omittedTextInkPixels?: number;
  completenessUncertain?: boolean;
  warning?: string;
}

const READABLE_CHAR_PATTERN = /[A-Za-z0-9\u0900-\u097F]/g;
const WEIRD_SYMBOL_PATTERN = /[^\sA-Za-z0-9\u0900-\u097F.,:;!?()\-/'"]/g;
const VALID_WORD_TOKEN_PATTERN = /[A-Za-z0-9\u0900-\u097F]{2,}/;

function computeStdDev(values: Float64Array): number {
  if (values.length === 0) {
    return 0;
  }
  let sum = 0;
  for (let i = 0; i < values.length; i += 1) {
    sum += values[i];
  }
  const mean = sum / values.length;
  let sqDiff = 0;
  for (let i = 0; i < values.length; i += 1) {
    const diff = values[i] - mean;
    sqDiff += diff * diff;
  }
  return Math.sqrt(sqDiff / values.length);
}

function isLikelyTextHeadlineBar(
  spans: number[],
  maxUniformThickness: number,
): boolean {
  if (spans.length === 0) {
    return false;
  }
  const sorted = [...spans].sort((a, b) => a - b);
  const p25 = sorted[Math.floor(sorted.length * 0.25)];
  if (p25 > maxUniformThickness) {
    return true;
  }
  // Devanagari shirorekhas and connected script bars have dense hanging glyph stems
  // (many distinct transitions where local stroke depth jumps > p25 + 4), whereas
  // table rules/borders stay uniform across cells with only sparse grid crossings.
  const spikeThreshold = p25 + 4;
  let spikeCols = 0;
  let spikeClusters = 0;
  let inSpike = false;
  for (let i = 0; i < spans.length; i += 1) {
    if (spans[i] > spikeThreshold) {
      spikeCols += 1;
      if (!inSpike) {
        spikeClusters += 1;
        inSpike = true;
      }
    } else {
      inSpike = false;
    }
  }
  return spikeClusters >= 5 && spikeCols / spans.length >= 0.12;
}

/**
 * Extracts a binary dark-ink mask from a single-channel grayscale pixel buffer
 * while suppressing continuous horizontal/vertical border and table ruling lines.
 * Preserves Devanagari shirorekhas and connected script bars by checking for
 * uniform rule thickness without dense attached glyph stems.
 */
export function extractNonLineInkMask(
  pixels: Uint8Array,
  width: number,
  height: number,
): NonLineInkMaskResult {
  if (width <= 0 || height <= 0 || pixels.length < width * height) {
    return {
      nonLineMask: new Uint8Array(0),
      isLinePixel: new Uint8Array(0),
      nonLineInkCount: 0,
      rawInkCount: 0,
      hasRulingLines: false,
      cutoff: 220,
    };
  }

  const totalPixels = width * height;
  let sum = 0;
  for (let i = 0; i < totalPixels; i += 1) {
    sum += pixels[i];
  }
  const meanVal = sum / totalPixels;
  const cutoff = Math.min(220, meanVal * 0.88);

  const isInk = new Uint8Array(totalPixels);
  let rawInkCount = 0;
  for (let i = 0; i < totalPixels; i += 1) {
    if (pixels[i] < cutoff) {
      isInk[i] = 1;
      rawInkCount += 1;
    }
  }

  const minHorizLineRun = Math.max(36, Math.floor(width * 0.22));
  const minVertLineRun = Math.max(36, Math.floor(height * 0.22));
  const maxHorizRuleThickness = Math.max(28, Math.floor(height * 0.05));
  const maxVertRuleThickness = Math.max(28, Math.floor(width * 0.05));
  const isLinePixel = new Uint8Array(totalPixels);
  let horizLineRows = 0;
  let vertLineCols = 0;

  for (let y = 0; y < height; y += 1) {
    const rowOff = y * width;
    let runStart = -1;
    let rowHasLong = false;
    for (let x = 0; x <= width; x += 1) {
      const dark = x < width && isInk[rowOff + x] === 1;
      if (dark && runStart === -1) {
        runStart = x;
      } else if (!dark && runStart !== -1) {
        const runLen = x - runStart;
        if (runLen >= minHorizLineRun) {
          const spans: number[] = new Array(runLen);
          for (let i = 0; i < runLen; i += 1) {
            const cx = runStart + i;
            let up = 0;
            while (y - up >= 0 && up < 40 && isInk[(y - up) * width + cx] === 1) {
              up += 1;
            }
            let dn = 0;
            while (y + dn < height && dn < 40 && isInk[(y + dn) * width + cx] === 1) {
              dn += 1;
            }
            spans[i] = up + dn - 1;
          }
          if (!isLikelyTextHeadlineBar(spans, maxHorizRuleThickness)) {
            rowHasLong = true;
            for (let k = runStart; k < x; k += 1) {
              isLinePixel[rowOff + k] = 1;
            }
          }
        }
        runStart = -1;
      }
    }
    if (rowHasLong) {
      horizLineRows += 1;
    }
  }

  for (let x = 0; x < width; x += 1) {
    let runStart = -1;
    let colHasLong = false;
    for (let y = 0; y <= height; y += 1) {
      const dark = y < height && isInk[y * width + x] === 1;
      if (dark && runStart === -1) {
        runStart = y;
      } else if (!dark && runStart !== -1) {
        const runLen = y - runStart;
        if (runLen >= minVertLineRun) {
          const spans: number[] = new Array(runLen);
          for (let i = 0; i < runLen; i += 1) {
            const cy = runStart + i;
            let left = 0;
            while (x - left >= 0 && left < 40 && isInk[cy * width + (x - left)] === 1) {
              left += 1;
            }
            let right = 0;
            while (x + right < width && right < 40 && isInk[cy * width + (x + right)] === 1) {
              right += 1;
            }
            spans[i] = left + right - 1;
          }
          if (!isLikelyTextHeadlineBar(spans, maxVertRuleThickness)) {
            colHasLong = true;
            for (let k = runStart; k < y; k += 1) {
              isLinePixel[k * width + x] = 1;
            }
          }
        }
        runStart = -1;
      }
    }
    if (colHasLong) {
      vertLineCols += 1;
    }
  }

  const nonLineMask = new Uint8Array(totalPixels);
  let nonLineInkCount = 0;
  for (let i = 0; i < totalPixels; i += 1) {
    if (isInk[i] === 1 && isLinePixel[i] === 0) {
      nonLineMask[i] = 1;
      nonLineInkCount += 1;
    }
  }

  return {
    nonLineMask,
    isLinePixel,
    nonLineInkCount,
    rawInkCount,
    hasRulingLines: horizLineRows >= 2 || vertLineCols >= 2,
    cutoff,
  };
}

/**
 * Measures what fraction of non-line dark ink pixels fall inside recognized
 * OCR word bounding boxes (expanded slightly for glyph anti-aliasing).
 */
export function measureRecognizedInkCoverage(
  nonLineMask: Uint8Array,
  width: number,
  height: number,
  totalNonLineInk: number,
  wordBoxes: readonly InkBoundingBox[],
): InkCoverageMetrics {
  if (totalNonLineInk <= 0 || width <= 0 || height <= 0) {
    return {
      inkCoverageRatio: 1,
      uncapturedInkPixels: 0,
    };
  }

  if (wordBoxes.length === 0) {
    return {
      inkCoverageRatio: 0,
      uncapturedInkPixels: totalNonLineInk,
    };
  }

  const covered = new Uint8Array(width * height);
  const pad = 6;
  for (const box of wordBoxes) {
    const x0 = Math.max(0, Math.floor(box.x0 - pad));
    const y0 = Math.max(0, Math.floor(box.y0 - pad));
    const x1 = Math.min(width - 1, Math.ceil(box.x1 + pad));
    const y1 = Math.min(height - 1, Math.ceil(box.y1 + pad));
    for (let y = y0; y <= y1; y += 1) {
      const rowOff = y * width;
      for (let x = x0; x <= x1; x += 1) {
        covered[rowOff + x] = 1;
      }
    }
  }

  let coveredInk = 0;
  for (let i = 0; i < nonLineMask.length; i += 1) {
    if (nonLineMask[i] === 1 && covered[i] === 1) {
      coveredInk += 1;
    }
  }

  const ratio = Number((coveredInk / totalNonLineInk).toFixed(3));
  return {
    inkCoverageRatio: ratio,
    uncapturedInkPixels: Math.max(0, totalNonLineInk - coveredInk),
  };
}

interface UncoveredComponent {
  id: number;
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  w: number;
  h: number;
  area: number;
  sumPx: number;
  meanPx: number;
  excluded: boolean;
  excludedAsBackgroundDot?: boolean;
}

function hasAdjacentNonDotGlyph(
  dot: UncoveredComponent,
  dotIds: ReadonlySet<number>,
  components: readonly UncoveredComponent[],
): boolean {
  const dotCy = (dot.minY + dot.maxY) * 0.5;
  const dotCx = (dot.minX + dot.maxX) * 0.5;
  for (const other of components) {
    if (other.excluded || dotIds.has(other.id)) {
      continue;
    }
    const maxH = Math.max(dot.h, other.h);
    const maxW = Math.max(dot.w, other.w);
    const gapX = Math.max(0, Math.max(other.minX - dot.maxX, dot.minX - other.maxX));
    const gapY = Math.max(0, Math.max(other.minY - dot.maxY, dot.minY - other.maxY));
    const otherCy = (other.minY + other.maxY) * 0.5;
    const otherCx = (other.minX + other.maxX) * 0.5;

    const horizPeer =
      gapX <= Math.max(6, Math.round(maxH * 0.6)) &&
      Math.abs(otherCy - dotCy) <= Math.max(4, maxH * 0.45) &&
      Math.min(dot.h, other.h) / Math.max(1, maxH) >= 0.6 &&
      other.h >= 6;
    const vertPeer =
      gapY <= Math.max(6, Math.round(maxW * 0.6)) &&
      Math.abs(otherCx - dotCx) <= Math.max(4, maxW * 0.45) &&
      Math.min(dot.w, other.w) / Math.max(1, maxW) >= 0.6 &&
      other.w >= 6;

    if (horizPeer || vertPeer) {
      return true;
    }
  }
  return false;
}

function excludeDecorativeDotPatterns(
  components: UncoveredComponent[],
  width: number,
  height: number,
): void {
  // 1. Collinear dotted border lines (horizontal or vertical)
  const excludeDottedLine = (axis: 'horizontal' | 'vertical') => {
    const dimLimit = axis === 'horizontal' ? width : height;
    const minSpan = dimLimit * 0.5;
    const isSmallDot = (c: UncoveredComponent) => {
      const minDim = Math.min(c.w, c.h);
      const maxDim = Math.max(c.w, c.h);
      const fill = c.area / (c.w * c.h);
      return (
        minDim >= 2 &&
        maxDim <= 8 &&
        maxDim / Math.max(1, minDim) <= 1.4 &&
        fill >= 0.48
      );
    };

    for (const seed of components) {
      if (seed.excluded || !isSmallDot(seed)) continue;
      const seedCenter =
        axis === 'horizontal'
          ? (seed.minY + seed.maxY) * 0.5
          : (seed.minX + seed.maxX) * 0.5;
      const aligned = components
        .filter((c) => {
          if (c.excluded || !isSmallDot(c)) return false;
          const center =
            axis === 'horizontal'
              ? (c.minY + c.maxY) * 0.5
              : (c.minX + c.maxX) * 0.5;
          return (
            Math.abs(center - seedCenter) <= 4 &&
            Math.abs(c.w - seed.w) <= 1 &&
            Math.abs(c.h - seed.h) <= 1
          );
        })
        .sort((a, b) =>
          axis === 'horizontal' ? a.minX - b.minX : a.minY - b.minY,
        );
      if (aligned.length < 8) continue;

      const spanStart = axis === 'horizontal' ? aligned[0].minX : aligned[0].minY;
      const spanEnd =
        axis === 'horizontal'
          ? aligned[aligned.length - 1].maxX
          : aligned[aligned.length - 1].maxY;
      if (spanEnd - spanStart + 1 < minSpan) continue;

      const gaps: number[] = [];
      for (let i = 1; i < aligned.length; i += 1) {
        const prev = aligned[i - 1];
        const curr = aligned[i];
        const gap =
          axis === 'horizontal'
            ? curr.minX - prev.maxX - 1
            : curr.minY - prev.maxY - 1;
        gaps.push(gap);
      }
      gaps.sort((a, b) => a - b);
      const minGap = gaps[0];
      const medianGap = gaps[Math.floor(gaps.length * 0.5)];
      const maxGap = gaps[gaps.length - 1];
      const seedMaxDim = Math.max(seed.w, seed.h);
      if (
        minGap < Math.max(3, Math.round(seedMaxDim * 0.75)) ||
        maxGap > medianGap * 2.2 + 4
      ) {
        continue;
      }

      // Guard against tight staggered rows (e.g. unreadable multi-row dot/scribble band)
      const staggeredNeighbors = components.filter((c) => {
        if (c.excluded || !isSmallDot(c)) return false;
        const center =
          axis === 'horizontal'
            ? (c.minY + c.maxY) * 0.5
            : (c.minX + c.maxX) * 0.5;
        const offset = Math.abs(center - seedCenter);
        return offset > 4 && offset <= 14;
      });
      if (staggeredNeighbors.length >= 3) continue;

      const dotIds = new Set(aligned.map((c) => c.id));
      for (const c of aligned) {
        if (!hasAdjacentNonDotGlyph(c, dotIds, components)) {
          c.excluded = true;
          c.excludedAsBackgroundDot = true;
        }
      }
    }
  };
  excludeDottedLine('horizontal');
  excludeDottedLine('vertical');

  // 2. Repeating 2D decorative dot watermarks / grids (sparse, medium, or dense)
  const isCandidateBgDot = (c: UncoveredComponent): boolean => {
    if (c.excluded) return false;
    const minDim = Math.min(c.w, c.h);
    const maxDim = Math.max(c.w, c.h);
    if (minDim < 2 || maxDim > 14) return false;
    const aspect = maxDim / minDim;
    const fill = c.area / (c.w * c.h);
    return aspect <= 1.4 && fill >= 0.48;
  };

  const visitedSeeds = new Set<number>();
  for (const seed of components) {
    if (visitedSeeds.has(seed.id) || !isCandidateBgDot(seed)) {
      continue;
    }

    const matching = components.filter(
      (c) =>
        isCandidateBgDot(c) &&
        Math.abs(c.w - seed.w) <= 1 &&
        Math.abs(c.h - seed.h) <= 1 &&
        c.area >= seed.area * 0.55 &&
        c.area <= seed.area * 1.8,
    );
    for (const m of matching) {
      visitedSeeds.add(m.id);
    }

    if (matching.length < 8) {
      continue;
    }

    let minX = Number.POSITIVE_INFINITY;
    let maxX = Number.NEGATIVE_INFINITY;
    let minY = Number.POSITIVE_INFINITY;
    let maxY = Number.NEGATIVE_INFINITY;
    const rowBandSet = new Set<number>();
    const colBandSet = new Set<number>();
    const meanPxValues: number[] = [];
    const nnGaps: number[] = [];

    const bandH = Math.max(8, Math.round(seed.h * 1.5));
    const bandW = Math.max(8, Math.round(seed.w * 1.5));

    for (let i = 0; i < matching.length; i += 1) {
      const p = matching[i];
      if (p.minX < minX) minX = p.minX;
      if (p.maxX > maxX) maxX = p.maxX;
      if (p.minY < minY) minY = p.minY;
      if (p.maxY > maxY) maxY = p.maxY;
      rowBandSet.add(Math.floor(((p.minY + p.maxY) * 0.5) / bandH));
      colBandSet.add(Math.floor(((p.minX + p.maxX) * 0.5) / bandW));
      meanPxValues.push(p.meanPx);

      let nearest = Number.POSITIVE_INFINITY;
      for (let j = 0; j < matching.length; j += 1) {
        if (i === j) continue;
        const q = matching[j];
        const dx = Math.max(0, Math.max(q.minX - p.maxX, p.minX - q.maxX));
        const dy = Math.max(0, Math.max(q.minY - p.maxY, p.minY - q.maxY));
        const gap = Math.max(dx, dy);
        if (gap < nearest) {
          nearest = gap;
        }
      }
      nnGaps.push(nearest);
    }

    const fills = matching
      .map((m) => m.area / (m.w * m.h))
      .sort((a, b) => a - b);
    meanPxValues.sort((a, b) => a - b);
    nnGaps.sort((a, b) => a - b);
    const medianMeanPx = meanPxValues[Math.floor(meanPxValues.length * 0.5)];
    const medianFill = fills[Math.floor(fills.length * 0.5)];
    const p25NnGap = nnGaps[Math.floor(nnGaps.length * 0.25)];
    const medianNnGap = nnGaps[Math.floor(nnGaps.length * 0.5)];
    const p75NnGap = nnGaps[Math.floor(nnGaps.length * 0.75)];
    const spanX = maxX - minX + 1;
    const spanY = maxY - minY + 1;
    const seedMaxDim = Math.max(seed.w, seed.h);

    const isSmallBackgroundGrid =
      seedMaxDim <= 8 &&
      seed.area <= 55 &&
      ((spanX >= width * 0.3 && spanY >= height * 0.25) ||
        (matching.length >= 12 &&
          medianNnGap >= 6 &&
          rowBandSet.size >= 3 &&
          colBandSet.size >= 3));

    const isWideSparseDotField =
      seedMaxDim > 8 &&
      seedMaxDim <= 14 &&
      spanX >= width * 0.45 &&
      spanY >= height * 0.4 &&
      medianNnGap >= Math.max(18, seedMaxDim * 2);

    const isLocalizedCoarseDotGrid =
      seedMaxDim > 8 &&
      seedMaxDim <= 14 &&
      matching.length >= 12 &&
      rowBandSet.size >= 3 &&
      colBandSet.size >= 3 &&
      medianFill >= 0.56 &&
      p25NnGap >= Math.max(10, seedMaxDim) &&
      medianNnGap >= Math.max(12, seedMaxDim) &&
      medianNnGap <= Math.max(84, seedMaxDim * 7) &&
      p75NnGap <= medianNnGap * 1.65 + 4;

    if (!isSmallBackgroundGrid && !isWideSparseDotField && !isLocalizedCoarseDotGrid) {
      continue;
    }

    const dotIds = new Set(matching.map((m) => m.id));
    for (const p of matching) {
      // Preserve darker text glyphs overlapping a lighter dotted watermark or glyphs inside words.
      if (p.meanPx < medianMeanPx - 28) {
        continue;
      }
      if (hasAdjacentNonDotGlyph(p, dotIds, components)) {
        continue;
      }
      // Guard against tight same-size/same-contrast digit pairs (e.g. "08") near a wider dot grid.
      if (medianNnGap >= 10) {
        const pCy = (p.minY + p.maxY) * 0.5;
        const pCx = (p.minX + p.maxX) * 0.5;
        const tightGapLimit = Math.min(6, Math.floor(medianNnGap * 0.45));
        let hasTightMatchingPeer = false;
        for (const q of matching) {
          if (q.id === p.id) continue;
          const gapX = Math.max(0, Math.max(q.minX - p.maxX, p.minX - q.maxX));
          const gapY = Math.max(0, Math.max(q.minY - p.maxY, p.minY - q.maxY));
          const qCy = (q.minY + q.maxY) * 0.5;
          const qCx = (q.minX + q.maxX) * 0.5;
          const maxH = Math.max(p.h, q.h);
          const maxW = Math.max(p.w, q.w);
          const tightHoriz =
            gapX <= tightGapLimit &&
            gapY <= 2 &&
            Math.abs(qCy - pCy) <= Math.max(3, Math.round(maxH * 0.35));
          const tightVert =
            gapY <= tightGapLimit &&
            gapX <= 2 &&
            Math.abs(qCx - pCx) <= Math.max(3, Math.round(maxW * 0.35));
          if (tightHoriz || tightVert) {
            hasTightMatchingPeer = true;
            break;
          }
        }
        if (hasTightMatchingPeer) {
          continue;
        }
      }
      p.excluded = true;
      p.excludedAsBackgroundDot = true;
    }
  }
}

function isTwoGlyphCodePair(
  a: UncoveredComponent,
  b: UncoveredComponent,
): boolean {
  const minArea = Math.min(a.area, b.area);
  const maxArea = Math.max(a.area, b.area);
  const sumArea = a.area + b.area;

  const fillA = a.area / (a.w * a.h);
  const fillB = b.area / (b.w * b.h);
  const aspA = Math.max(a.w, a.h) / Math.max(1, Math.min(a.w, a.h));
  const aspB = Math.max(b.w, b.h) / Math.max(1, Math.min(b.w, b.h));

  // Accept narrow alphanumeric strokes (e.g. "1", "I", "l" at 10-12px -> 8..11 px area)
  // when paired either with a standard glyph (>= 14 px) or another shaped narrow stroke ("11").
  const hasStandardAreas = minArea >= 12 && sumArea >= 28;
  const hasNarrowCompanion =
    minArea >= 8 &&
    maxArea >= 14 &&
    sumArea >= 24 &&
    Math.max(aspA, aspB) >= 1.7;
  const hasTwinNarrowGlyphs =
    minArea >= 9 &&
    sumArea >= 18 &&
    aspA >= 1.7 &&
    aspB >= 1.7 &&
    Math.min(fillA, fillB) <= 0.78;

  if (!hasStandardAreas && !hasNarrowCompanion && !hasTwinNarrowGlyphs) {
    return false;
  }

  if (fillA >= 0.82 && fillB >= 0.82 && aspA <= 1.25 && aspB <= 1.25) {
    return false;
  }

  const cxA = (a.minX + a.maxX) * 0.5;
  const cyA = (a.minY + a.maxY) * 0.5;
  const cxB = (b.minX + b.maxX) * 0.5;
  const cyB = (b.minY + b.maxY) * 0.5;

  // Horizontal 2-character label (e.g. "B2", "A1", "12", "R3", "11")
  const maxH = Math.max(a.h, b.h);
  const hRatio = Math.min(a.h, b.h) / Math.max(1, maxH);
  const gapX = Math.max(0, Math.max(a.minX - b.maxX, b.minX - a.maxX));
  const gapYHoriz = Math.max(0, Math.max(a.minY - b.maxY, b.minY - a.maxY));
  const centerYDiff = Math.abs(cyA - cyB);
  const centerXDiffHoriz = Math.abs(cxA - cxB);
  const spanW = Math.max(a.maxX, b.maxX) - Math.min(a.minX, b.minX) + 1;
  const isHorizontalCode =
    a.h >= 7 &&
    a.h <= 65 &&
    b.h >= 7 &&
    b.h <= 65 &&
    a.w >= 2 &&
    b.w >= 2 &&
    a.w <= 65 &&
    b.w <= 65 &&
    (Math.max(a.w, b.w) >= 4 || hasTwinNarrowGlyphs) &&
    hRatio >= 0.65 &&
    gapX <= Math.max(10, Math.round(maxH * 0.85)) &&
    gapYHoriz <= Math.max(2, Math.round(maxH * 0.35)) &&
    centerYDiff <= Math.max(3, maxH * 0.35) &&
    (gapX >= 1 || centerXDiffHoriz >= 3) &&
    spanW >= 8;

  if (isHorizontalCode) {
    return true;
  }

  // Vertical 2-character label (rotated 90 / 270 deg)
  const maxW = Math.max(a.w, b.w);
  const wRatio = Math.min(a.w, b.w) / Math.max(1, maxW);
  const gapY = Math.max(0, Math.max(a.minY - b.maxY, b.minY - a.maxY));
  const gapXVert = Math.max(0, Math.max(a.minX - b.maxX, b.minX - a.maxX));
  const centerXDiff = Math.abs(cxA - cxB);
  const centerYDiffVert = Math.abs(cyA - cyB);
  const spanH = Math.max(a.maxY, b.maxY) - Math.min(a.minY, b.minY) + 1;
  return (
    a.w >= 7 &&
    a.w <= 65 &&
    b.w >= 7 &&
    b.w <= 65 &&
    a.h >= 2 &&
    b.h >= 2 &&
    a.h <= 65 &&
    b.h <= 65 &&
    (Math.max(a.h, b.h) >= 4 || hasTwinNarrowGlyphs) &&
    wRatio >= 0.65 &&
    gapY <= Math.max(10, Math.round(maxW * 0.85)) &&
    gapXVert <= Math.max(2, Math.round(maxW * 0.35)) &&
    centerXDiff <= Math.max(3, maxW * 0.35) &&
    (gapY >= 1 || centerYDiffVert >= 3) &&
    spanH >= 8
  );
}

/**
 * Region-level completeness analyzer that detects potentially omitted small/faint
 * text regions (including isolated short alphanumeric codes) outside OCR word
 * boxes while filtering out ruling lines, dashed/dotted borders, dotted
 * watermark grids, isolated decorative graphics, and concentric rings.
 */
export function analyzeUncoveredTextRegions(
  pixels: Uint8Array,
  width: number,
  height: number,
  maskInfo: Pick<NonLineInkMaskResult, 'nonLineMask' | 'isLinePixel' | 'nonLineInkCount' | 'cutoff'>,
  wordBoxes: readonly InkBoundingBox[],
): InkCoverageMetrics {
  const baseCoverage = measureRecognizedInkCoverage(
    maskInfo.nonLineMask,
    width,
    height,
    maskInfo.nonLineInkCount,
    wordBoxes,
  );

  if (width <= 0 || height <= 0 || pixels.length < width * height) {
    return {
      ...baseCoverage,
      omittedTextRegionCount: 0,
      omittedTextInkPixels: 0,
      completenessUncertain: false,
    };
  }

  if (wordBoxes.length === 0) {
    const hasSignificantInk = maskInfo.nonLineInkCount >= 30;
    return {
      ...baseCoverage,
      omittedTextRegionCount: hasSignificantInk ? 1 : 0,
      omittedTextInkPixels: hasSignificantInk ? maskInfo.nonLineInkCount : 0,
      completenessUncertain: hasSignificantInk,
    };
  }

  const totalPixels = width * height;
  const covered = new Uint8Array(totalPixels);
  const pad = 7;
  for (const box of wordBoxes) {
    const x0 = Math.max(0, Math.floor(box.x0 - pad));
    const y0 = Math.max(0, Math.floor(box.y0 - pad));
    const x1 = Math.min(width - 1, Math.ceil(box.x1 + pad));
    const y1 = Math.min(height - 1, Math.ceil(box.y1 + pad));
    for (let y = y0; y <= y1; y += 1) {
      const rowOff = y * width;
      for (let x = x0; x <= x1; x += 1) {
        covered[rowOff + x] = 1;
      }
    }
  }

  // Local 16x16 block max brightness helps detect faint low-contrast text (e.g. #8c8c8c
  // footnotes on bright paper alongside #111111 headings) without flagging flat paper.
  const tileSize = 16;
  const bxCount = Math.ceil(width / tileSize);
  const byCount = Math.ceil(height / tileSize);
  const tileMax = new Uint8Array(bxCount * byCount);
  for (let y = 0; y < height; y += 1) {
    const by = (y / tileSize) | 0;
    const rowOff = y * width;
    const tileRowOff = by * bxCount;
    for (let x = 0; x < width; x += 1) {
      const idx = rowOff + x;
      const tIdx = tileRowOff + ((x / tileSize) | 0);
      if (pixels[idx] > tileMax[tIdx]) {
        tileMax[tIdx] = pixels[idx];
      }
    }
  }

  const uncoveredFg = new Uint8Array(totalPixels);
  const localContrastThreshold = 38;
  for (let y = 0; y < height; y += 1) {
    const by = (y / tileSize) | 0;
    const rowOff = y * width;
    const tileRowOff = by * bxCount;
    for (let x = 0; x < width; x += 1) {
      const idx = rowOff + x;
      if (covered[idx] === 1 || maskInfo.isLinePixel[idx] === 1) {
        continue;
      }
      const px = pixels[idx];
      const localBg = tileMax[tileRowOff + ((x / tileSize) | 0)];
      if (px < maskInfo.cutoff || (localBg - px >= localContrastThreshold && px < 225)) {
        uncoveredFg[idx] = 1;
      }
    }
  }

  // Extract 8-connected components on uncoveredFg
  const visited = new Uint8Array(totalPixels);
  const queue = new Int32Array(totalPixels);
  const components: UncoveredComponent[] = [];
  let nextId = 1;

  for (let i = 0; i < totalPixels; i += 1) {
    if (uncoveredFg[i] === 0 || visited[i] === 1) {
      continue;
    }
    let head = 0;
    let tail = 0;
    queue[tail++] = i;
    visited[i] = 1;

    let minX = width;
    let maxX = 0;
    let minY = height;
    let maxY = 0;
    let area = 0;
    let sumPx = 0;

    while (head < tail) {
      const curr = queue[head++];
      const cy = (curr / width) | 0;
      const cx = curr - cy * width;
      area += 1;
      sumPx += pixels[curr];
      if (cx < minX) minX = cx;
      if (cx > maxX) maxX = cx;
      if (cy < minY) minY = cy;
      if (cy > maxY) maxY = cy;

      for (let dy = -1; dy <= 1; dy += 1) {
        const ny = cy + dy;
        if (ny < 0 || ny >= height) continue;
        const nRowOff = ny * width;
        for (let dx = -1; dx <= 1; dx += 1) {
          if (dx === 0 && dy === 0) continue;
          const nx = cx + dx;
          if (nx < 0 || nx >= width) continue;
          const nIdx = nRowOff + nx;
          if (uncoveredFg[nIdx] === 1 && visited[nIdx] === 0) {
            visited[nIdx] = 1;
            queue[tail++] = nIdx;
          }
        }
      }
    }

    if (area >= 5) {
      components.push({
        id: nextId++,
        minX,
        minY,
        maxX,
        maxY,
        w: maxX - minX + 1,
        h: maxY - minY + 1,
        area,
        sumPx,
        meanPx: Math.round(sumPx / area),
        excluded: false,
      });
    }
  }

  if (components.length === 0) {
    return {
      ...baseCoverage,
      omittedTextRegionCount: 0,
      omittedTextInkPixels: 0,
      completenessUncertain: false,
    };
  }

  // Filter out horizontal/vertical dashed border lines (collinear uniform-thickness elongated dashes)
  const excludeDashedRules = (axis: 'horizontal' | 'vertical') => {
    const dimLimit = axis === 'horizontal' ? width : height;
    const minSpan = dimLimit * 0.35;
    const isDashSegment = (c: UncoveredComponent) => {
      const thickness = axis === 'horizontal' ? c.h : c.w;
      const length = axis === 'horizontal' ? c.w : c.h;
      return thickness <= 20 && length >= Math.max(10, thickness * 1.45);
    };
    for (const seed of components) {
      if (seed.excluded || !isDashSegment(seed)) continue;
      const seedCenter =
        axis === 'horizontal'
          ? (seed.minY + seed.maxY) * 0.5
          : (seed.minX + seed.maxX) * 0.5;

      const aligned = components.filter((c) => {
        if (c.excluded || !isDashSegment(c)) return false;
        const center =
          axis === 'horizontal'
            ? (c.minY + c.maxY) * 0.5
            : (c.minX + c.maxX) * 0.5;
        return Math.abs(center - seedCenter) <= 6;
      });

      if (aligned.length < 4) continue;
      let spanStart = Number.POSITIVE_INFINITY;
      let spanEnd = Number.NEGATIVE_INFINITY;
      let minThick = Number.POSITIVE_INFINITY;
      let maxThick = 0;
      for (const c of aligned) {
        const s0 = axis === 'horizontal' ? c.minX : c.minY;
        const s1 = axis === 'horizontal' ? c.maxX : c.maxY;
        const t = axis === 'horizontal' ? c.h : c.w;
        if (s0 < spanStart) spanStart = s0;
        if (s1 > spanEnd) spanEnd = s1;
        if (t < minThick) minThick = t;
        if (t > maxThick) maxThick = t;
      }
      if (spanEnd - spanStart + 1 >= minSpan && maxThick - minThick <= 5) {
        for (const c of aligned) {
          c.excluded = true;
        }
      }
    }
  };
  excludeDashedRules('horizontal');
  excludeDashedRules('vertical');

  // Filter out concentric/nested decorative rings & isolated giant graphics
  for (let i = 0; i < components.length; i += 1) {
    const outer = components[i];
    if (outer.excluded || outer.w < 32 || outer.h < 32) {
      continue;
    }
    let hasNestedChild = false;
    for (let j = 0; j < components.length; j += 1) {
      if (i === j) continue;
      const inner = components[j];
      if (
        inner.minX >= outer.minX &&
        inner.maxX <= outer.maxX &&
        inner.minY >= outer.minY &&
        inner.maxY <= outer.maxY
      ) {
        inner.excluded = true;
        hasNestedChild = true;
      }
    }
    if (hasNestedChild) {
      outer.excluded = true;
    }
  }

  for (let i = 0; i < components.length; i += 1) {
    const c = components[i];
    if (c.excluded) continue;
    const isLargeShape = Math.max(c.w, c.h) >= 52 || (c.area >= 450 && Math.min(c.w, c.h) >= 40);
    if (!isLargeShape) continue;

    let peerCount = 0;
    for (let j = 0; j < components.length; j += 1) {
      if (i === j) continue;
      const other = components[j];
      if (other.excluded) continue;
      const hRatio = other.h / Math.max(1, c.h);
      const wRatio = other.w / Math.max(1, c.w);
      const nearHoriz =
        Math.abs((other.minY + other.maxY) * 0.5 - (c.minY + c.maxY) * 0.5) <= c.h * 0.8 &&
        Math.max(0, Math.max(other.minX - c.maxX, c.minX - other.maxX)) <= 60;
      const nearVert =
        Math.abs((other.minX + other.maxX) * 0.5 - (c.minX + c.maxX) * 0.5) <= c.w * 0.8 &&
        Math.max(0, Math.max(other.minY - c.maxY, c.minY - other.maxY)) <= 60;
      if ((nearHoriz && hRatio >= 0.4 && hRatio <= 2.5) || (nearVert && wRatio >= 0.4 && wRatio <= 2.5)) {
        peerCount += 1;
      }
    }
    if (peerCount < 2) {
      c.excluded = true;
    }
  }

  // Filter out dotted border rules and repeating decorative dot watermark grids
  excludeDecorativeDotPatterns(components, width, height);

  let excludedBgDotInk = 0;
  for (const c of components) {
    if (c.excludedAsBackgroundDot) {
      excludedBgDotInk += c.area;
    }
  }

  let effectiveCoverageRatio = baseCoverage.inkCoverageRatio;
  let effectiveUncapturedInk = baseCoverage.uncapturedInkPixels;
  if (excludedBgDotInk > 0 && maskInfo.nonLineInkCount > 0) {
    const coveredInk = Math.max(
      0,
      maskInfo.nonLineInkCount - baseCoverage.uncapturedInkPixels,
    );
    effectiveUncapturedInk = Math.max(
      0,
      baseCoverage.uncapturedInkPixels - excludedBgDotInk,
    );
    const effectiveTotalInk = Math.max(
      0,
      maskInfo.nonLineInkCount - excludedBgDotInk,
    );
    effectiveCoverageRatio =
      effectiveTotalInk > 0
        ? Math.min(1, Number((coveredInk / effectiveTotalInk).toFixed(3)))
        : 1;
  }

  // Cluster remaining glyph-sized components into horizontal/vertical text regions
  const candidates = components.filter(
    (c) => !c.excluded && Math.min(c.w, c.h) >= 2 && Math.min(c.w, c.h) <= 75,
  );
  const clustered = new Uint8Array(candidates.length);
  let omittedTextRegionCount = 0;
  let omittedTextInkPixels = 0;

  for (let i = 0; i < candidates.length; i += 1) {
    if (clustered[i] === 1) continue;
    clustered[i] = 1;
    const stack = [i];
    const cluster: UncoveredComponent[] = [];
    let totalArea = 0;

    while (stack.length > 0) {
      const idx = stack.pop()!;
      const curr = candidates[idx];
      cluster.push(curr);
      totalArea += curr.area;

      for (let j = 0; j < candidates.length; j += 1) {
        if (clustered[j] === 1) continue;
        const other = candidates[j];
        const gapX = Math.max(0, Math.max(other.minX - curr.maxX, curr.minX - other.maxX));
        const gapY = Math.max(0, Math.max(other.minY - curr.maxY, curr.minY - other.maxY));
        const sameHorizBand = gapX <= 42 && gapY <= 18;
        const sameVertBand = gapY <= 42 && gapX <= 18;
        if (sameHorizBand || sameVertBand) {
          clustered[j] = 1;
          stack.push(j);
        }
      }
    }

    let isMeaningfulOmitted = false;
    if (cluster.length >= 3 && totalArea >= 45) {
      let glyphSizedCount = 0;
      for (const c of cluster) {
        if (Math.max(c.w, c.h) >= 5 && c.area >= 9) {
          glyphSizedCount += 1;
        }
      }
      isMeaningfulOmitted = glyphSizedCount >= 2;
    } else if (cluster.length === 2) {
      isMeaningfulOmitted = isTwoGlyphCodePair(cluster[0], cluster[1]);
    } else if (cluster.length === 1) {
      const c = cluster[0];
      const aspect = Math.max(c.w, c.h) / Math.max(1, Math.min(c.w, c.h));
      const fill = c.area / (c.w * c.h);
      const longMultiCharWord =
        ((c.w >= 28 && c.h >= 8 && c.h <= 60) ||
          (c.h >= 28 && c.w >= 8 && c.w <= 60)) &&
        totalArea >= 70 &&
        aspect >= 1.6;
      const compactMergedCode =
        ((c.w >= 12 && c.h >= 7 && c.h <= 28) ||
          (c.h >= 12 && c.w >= 7 && c.w <= 28)) &&
        totalArea >= 35 &&
        aspect >= 1.4 &&
        fill <= 0.72;
      isMeaningfulOmitted = longMultiCharWord || compactMergedCode;
    }

    if (isMeaningfulOmitted) {
      omittedTextRegionCount += 1;
      omittedTextInkPixels += totalArea;
    }
  }

  return {
    inkCoverageRatio: effectiveCoverageRatio,
    uncapturedInkPixels: effectiveUncapturedInk,
    omittedTextRegionCount,
    omittedTextInkPixels,
    completenessUncertain: false,
  };
}

/**
 * Estimates whether text lines are predominantly horizontal (0/180 deg) or
 * vertical (90/270 deg) using line-suppressed row vs column ink-density
 * standard deviations on a single-channel grayscale pixel buffer.
 */
export function estimateTextAxisFromGrayscalePixels(
  pixels: Uint8Array,
  width: number,
  height: number,
  minRatio = DEFAULT_PROJECTION_AXIS_MIN_RATIO,
): TextAxisEstimate {
  if (width <= 0 || height <= 0 || pixels.length < width * height) {
    return {
      axis: 'ambiguous',
      rowStd: 0,
      colStd: 0,
      ratio: 1,
      isLikelyBlank: true,
      hasRulingLines: false,
    };
  }

  const totalPixels = width * height;
  const maskInfo = extractNonLineInkMask(pixels, width, height);
  const rowInk = new Float64Array(height);
  const colInk = new Float64Array(width);

  for (let y = 0; y < height; y += 1) {
    let rowSum = 0;
    const rowOffset = y * width;
    for (let x = 0; x < width; x += 1) {
      const idx = rowOffset + x;
      if (maskInfo.nonLineMask[idx] === 1) {
        const ink = maskInfo.cutoff - pixels[idx];
        rowSum += ink;
        colInk[x] += ink;
      }
    }
    rowInk[y] = rowSum / width;
  }

  for (let x = 0; x < width; x += 1) {
    colInk[x] /= height;
  }

  const rowStd = computeStdDev(rowInk);
  const colStd = computeStdDev(colInk);
  const rawInkRatio = maskInfo.rawInkCount / totalPixels;
  const isLikelyBlank =
    rawInkRatio < 0.0005 &&
    rowStd < MIN_NON_BLANK_PROJECTION_STD &&
    colStd < MIN_NON_BLANK_PROJECTION_STD;

  if (isLikelyBlank) {
    return {
      axis: 'ambiguous',
      rowStd: Number(rowStd.toFixed(3)),
      colStd: Number(colStd.toFixed(3)),
      ratio: 1,
      isLikelyBlank: true,
      hasRulingLines: maskInfo.hasRulingLines,
    };
  }

  // If line suppression removed almost all ink on a non-blank image, fall back
  // safely to ambiguous (all 4 orientations) rather than guessing confidently.
  if (
    maskInfo.nonLineInkCount < 30 ||
    Math.max(rowStd, colStd) < MIN_NON_BLANK_PROJECTION_STD
  ) {
    return {
      axis: 'ambiguous',
      rowStd: Number(rowStd.toFixed(3)),
      colStd: Number(colStd.toFixed(3)),
      ratio: 1,
      isLikelyBlank: false,
      hasRulingLines: maskInfo.hasRulingLines,
    };
  }

  const safeMinRatio = Math.max(1.01, minRatio);
  const inverseMinRatio = 1 / safeMinRatio;
  const ratio = colStd > 0 ? rowStd / colStd : rowStd > 0 ? safeMinRatio + 1 : 1;

  let axis: TextAxisClass = 'ambiguous';
  if (ratio >= safeMinRatio) {
    axis = 'horizontal';
  } else if (ratio <= inverseMinRatio) {
    axis = 'vertical';
  }

  return {
    axis,
    rowStd: Number(rowStd.toFixed(3)),
    colStd: Number(colStd.toFixed(3)),
    ratio: Number(ratio.toFixed(2)),
    isLikelyBlank: false,
    hasRulingLines: maskInfo.hasRulingLines,
  };
}

/**
 * Selects orientation candidates based on axis projection estimate:
 * - Reliable horizontal -> [0, 180]
 * - Reliable vertical -> [90, 270]
 * - Ambiguous -> [0, 90, 180, 270]
 */
export function selectOrientationCandidates(
  estimate: Pick<TextAxisEstimate, 'axis' | 'isLikelyBlank'>,
  maxCandidates = 4,
): OcrOrientationAngle[] {
  const limit = Math.min(4, Math.max(1, Math.floor(maxCandidates)));
  if (estimate.isLikelyBlank) {
    return [0];
  }
  const base: OcrOrientationAngle[] =
    estimate.axis === 'horizontal'
      ? [0, 180]
      : estimate.axis === 'vertical'
        ? [90, 270]
        : [0, 90, 180, 270];
  return base.slice(0, limit);
}

/**
 * Normalizes and scores a Tesseract OCR candidate combining confidence,
 * readable tokens, word count, noise penalty, and confidence-gated spatial coverage.
 */
export function scoreOcrCandidate(
  angle: OcrOrientationAngle,
  rawText: string,
  rawConfidence: number,
  options: ScoreCandidateOptions = {},
): OcrCandidateEvaluation {
  const normalizedText = normalizePdfText(rawText);
  const psmMode: OcrSegmentationMode = options.psmMode ?? 'single_block';
  const inkCoverageRatio =
    typeof options.inkCoverageRatio === 'number' &&
    Number.isFinite(options.inkCoverageRatio)
      ? Math.max(0, Math.min(1, Number(options.inkCoverageRatio.toFixed(3))))
      : 1;
  const uncapturedInkPixels = Math.max(
    0,
    Math.floor(options.uncapturedInkPixels ?? 0),
  );
  const confidence =
    typeof rawConfidence === 'number' && Number.isFinite(rawConfidence)
      ? Math.max(0, Math.min(100, Number(rawConfidence.toFixed(2))))
      : 0;

  if (!normalizedText) {
    return {
      angle,
      psmMode,
      normalizedText: '',
      confidence,
      score: -1000,
      readableChars: 0,
      wordCount: 0,
      weirdChars: 0,
      inkCoverageRatio: 0,
      uncapturedInkPixels,
      ...(options.omittedTextRegionCount !== undefined
        ? {omittedTextRegionCount: options.omittedTextRegionCount}
        : {}),
      ...(options.omittedTextInkPixels !== undefined
        ? {omittedTextInkPixels: options.omittedTextInkPixels}
        : {}),
      ...(options.completenessUncertain !== undefined
        ? {completenessUncertain: options.completenessUncertain}
        : {}),
      isUsable: false,
    };
  }

  const readableChars =
    normalizedText.match(READABLE_CHAR_PATTERN)?.length ?? 0;
  const weirdChars = normalizedText.match(WEIRD_SYMBOL_PATTERN)?.length ?? 0;
  const wordCount = normalizedText
    .split(/\s+/)
    .filter((token) => VALID_WORD_TOKEN_PATTERN.test(token)).length;

  // Low-confidence inverted hallucinations often span large bounding boxes; gate
  // the coverage bonus by confidence quality so coverage cannot override poor OCR.
  const coverageQualityFactor = Math.max(
    0,
    Math.min(1, (confidence - 40) / 40),
  );
  const score = Number(
    (
      confidence +
      Math.min(readableChars, 200) * 0.15 +
      wordCount * 0.5 +
      inkCoverageRatio * 20 * coverageQualityFactor -
      weirdChars * 2.5
    ).toFixed(2),
  );

  const isUsable =
    readableChars >= MIN_USABLE_OCR_MEANINGFUL_CHARS &&
    confidence >= MIN_USABLE_OCR_CONFIDENCE &&
    (weirdChars === 0 || readableChars >= weirdChars);

  return {
    angle,
    psmMode,
    normalizedText,
    confidence,
    score,
    readableChars,
    wordCount,
    weirdChars,
    inkCoverageRatio,
    uncapturedInkPixels,
    ...(options.omittedTextRegionCount !== undefined
      ? {omittedTextRegionCount: options.omittedTextRegionCount}
      : {}),
    ...(options.omittedTextInkPixels !== undefined
      ? {omittedTextInkPixels: options.omittedTextInkPixels}
      : {}),
    ...(options.completenessUncertain !== undefined
      ? {completenessUncertain: options.completenessUncertain}
      : {}),
    isUsable,
  };
}

/**
 * Only narrow recovery passes to a single orientation when the initial pass
 * produced genuinely confident, multi-word, low-noise text proving orientation.
 */
export function shouldNarrowRecoveryOrientation(
  candidate: OcrCandidateEvaluation | null | undefined,
): boolean {
  if (!candidate || !candidate.isUsable) {
    return false;
  }
  return (
    candidate.confidence >= RELIABLE_ORIENTATION_CONFIDENCE &&
    candidate.wordCount >= 2 &&
    (candidate.weirdChars === 0 ||
      candidate.readableChars >= candidate.weirdChars * 4)
  );
}

/**
 * Picks the highest-scoring usable candidate, breaking ties by coverage and
 * orientation index.
 */
export function selectBestOcrCandidate(
  candidates: readonly OcrCandidateEvaluation[],
): OcrCandidateEvaluation | null {
  if (candidates.length === 0) {
    return null;
  }

  return [...candidates].sort((a, b) => {
    if (a.isUsable !== b.isUsable) {
      return a.isUsable ? -1 : 1;
    }
    if (b.score !== a.score) {
      return b.score - a.score;
    }
    if (b.inkCoverageRatio !== a.inkCoverageRatio) {
      return b.inkCoverageRatio - a.inkCoverageRatio;
    }
    if (a.angle !== b.angle) {
      return a.angle - b.angle;
    }
    return a.psmMode === b.psmMode ? 0 : a.psmMode === 'single_block' ? -1 : 1;
  })[0];
}

export function assessExtractionCompleteness(
  candidate: Pick<
    OcrCandidateEvaluation,
    | 'inkCoverageRatio'
    | 'uncapturedInkPixels'
    | 'omittedTextRegionCount'
    | 'omittedTextInkPixels'
    | 'completenessUncertain'
  > & {confidence?: number},
): ExtractionCompleteness {
  if (
    candidate.completenessUncertain ||
    (typeof candidate.confidence === 'number' &&
      candidate.confidence < MIN_CONFIDENT_COMPLETE_OCR)
  ) {
    return {
      isComplete: false,
      inkCoverageRatio: candidate.inkCoverageRatio,
      uncapturedInkPixels: candidate.uncapturedInkPixels,
      omittedTextRegionCount: candidate.omittedTextRegionCount,
      omittedTextInkPixels: candidate.omittedTextInkPixels,
      completenessUncertain: true,
      warning:
        'Extraction completeness could not be reliably verified for parts of the image.',
    };
  }

  if (typeof candidate.omittedTextRegionCount === 'number') {
    const isPartial = candidate.omittedTextRegionCount > 0;
    return {
      isComplete: !isPartial,
      inkCoverageRatio: candidate.inkCoverageRatio,
      uncapturedInkPixels: candidate.uncapturedInkPixels,
      omittedTextRegionCount: candidate.omittedTextRegionCount,
      omittedTextInkPixels: candidate.omittedTextInkPixels ?? 0,
      completenessUncertain: false,
      ...(isPartial
        ? {
            warning:
              'Some dark text or table regions in the image could not be reliably extracted.',
          }
        : {}),
    };
  }

  const isPartial =
    candidate.inkCoverageRatio < MIN_COMPLETE_INK_COVERAGE_RATIO &&
    candidate.uncapturedInkPixels >= MIN_UNCAPTURED_INK_PIXELS_FOR_PARTIAL;

  if (isPartial) {
    return {
      isComplete: false,
      inkCoverageRatio: candidate.inkCoverageRatio,
      uncapturedInkPixels: candidate.uncapturedInkPixels,
      warning:
        'Some dark text or table regions in the image could not be reliably extracted.',
    };
  }

  return {
    isComplete: true,
    inkCoverageRatio: candidate.inkCoverageRatio,
    uncapturedInkPixels: candidate.uncapturedInkPixels,
  };
}
