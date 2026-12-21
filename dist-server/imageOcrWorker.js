// server/imageOcrWorker.ts
import { parentPort } from "node:worker_threads";

// server/validationErrors.ts
var MAX_IMAGE_WIDTH = 1e4;
var MAX_IMAGE_HEIGHT = 1e4;
var MAX_IMAGE_PIXELS = 25e6;
var StructuralValidationError = class extends Error {
  constructor(code, message, statusCode) {
    super(message);
    this.name = "StructuralValidationError";
    this.code = code;
    this.statusCode = statusCode;
  }
};

// server/imageOcrErrors.ts
var DEFAULT_OCR_TIMEOUT_MS = 25e3;
var DEFAULT_OCR_INIT_TIMEOUT_MS = 1e4;
var DEFAULT_OCR_MAX_DIMENSION_PX = 2e3;
var DEFAULT_MAX_OCR_OUTPUT_CHARS = 1e5;
var DEFAULT_MAX_ORIENTATION_CANDIDATES = 4;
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

// server/imageOcrExtractor.ts
import sharp2 from "sharp";
import { PSM } from "tesseract.js";

// server/pdfTextNormalization.ts
var CONTROL_CHARS_EXCEPT_LF_TAB = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;
var HORIZONTAL_WHITESPACE_RUN = /[ \t\f\v\u00A0]+/g;
function normalizePdfText(rawText) {
  if (!rawText) {
    return "";
  }
  const unifiedNewlines = rawText.replace(/\r\n?/g, "\n").replace(CONTROL_CHARS_EXCEPT_LF_TAB, "");
  const normalizedLines = unifiedNewlines.split("\n").map((line) => line.replace(HORIZONTAL_WHITESPACE_RUN, " ").trim());
  return normalizedLines.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

// server/imageOcrScoring.ts
var OCR_LANGUAGE_MODE = "eng+hin";
var DEFAULT_PROJECTION_AXIS_MIN_RATIO = 1.18;
var MIN_USABLE_OCR_MEANINGFUL_CHARS = 3;
var MIN_USABLE_OCR_CONFIDENCE = 20;
var RELIABLE_ORIENTATION_CONFIDENCE = 75;
var MIN_NON_BLANK_PROJECTION_STD = 0.1;
var MIN_COMPLETE_INK_COVERAGE_RATIO = 0.8;
var MIN_UNCAPTURED_INK_PIXELS_FOR_PARTIAL = 150;
var MIN_CONFIDENT_COMPLETE_OCR = 60;
var READABLE_CHAR_PATTERN = /[A-Za-z0-9\u0900-\u097F]/g;
var WEIRD_SYMBOL_PATTERN = /[^\sA-Za-z0-9\u0900-\u097F.,:;!?()\-/'"]/g;
var VALID_WORD_TOKEN_PATTERN = /[A-Za-z0-9\u0900-\u097F]{2,}/;
function computeStdDev(values) {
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
function isLikelyTextHeadlineBar(spans, maxUniformThickness) {
  if (spans.length === 0) {
    return false;
  }
  const sorted = [...spans].sort((a, b) => a - b);
  const p25 = sorted[Math.floor(sorted.length * 0.25)];
  if (p25 > maxUniformThickness) {
    return true;
  }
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
function extractNonLineInkMask(pixels, width, height) {
  if (width <= 0 || height <= 0 || pixels.length < width * height) {
    return {
      nonLineMask: new Uint8Array(0),
      isLinePixel: new Uint8Array(0),
      nonLineInkCount: 0,
      rawInkCount: 0,
      hasRulingLines: false,
      cutoff: 220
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
          const spans = new Array(runLen);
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
          const spans = new Array(runLen);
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
    cutoff
  };
}
function measureRecognizedInkCoverage(nonLineMask, width, height, totalNonLineInk, wordBoxes) {
  if (totalNonLineInk <= 0 || width <= 0 || height <= 0) {
    return {
      inkCoverageRatio: 1,
      uncapturedInkPixels: 0
    };
  }
  if (wordBoxes.length === 0) {
    return {
      inkCoverageRatio: 0,
      uncapturedInkPixels: totalNonLineInk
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
    uncapturedInkPixels: Math.max(0, totalNonLineInk - coveredInk)
  };
}
function hasAdjacentNonDotGlyph(dot, dotIds, components) {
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
    const horizPeer = gapX <= Math.max(6, Math.round(maxH * 0.6)) && Math.abs(otherCy - dotCy) <= Math.max(4, maxH * 0.45) && Math.min(dot.h, other.h) / Math.max(1, maxH) >= 0.6 && other.h >= 6;
    const vertPeer = gapY <= Math.max(6, Math.round(maxW * 0.6)) && Math.abs(otherCx - dotCx) <= Math.max(4, maxW * 0.45) && Math.min(dot.w, other.w) / Math.max(1, maxW) >= 0.6 && other.w >= 6;
    if (horizPeer || vertPeer) {
      return true;
    }
  }
  return false;
}
function excludeDecorativeDotPatterns(components, width, height) {
  const excludeDottedLine = (axis) => {
    const dimLimit = axis === "horizontal" ? width : height;
    const minSpan = dimLimit * 0.5;
    const isSmallDot = (c) => {
      const minDim = Math.min(c.w, c.h);
      const maxDim = Math.max(c.w, c.h);
      const fill = c.area / (c.w * c.h);
      return minDim >= 2 && maxDim <= 8 && maxDim / Math.max(1, minDim) <= 1.4 && fill >= 0.48;
    };
    for (const seed of components) {
      if (seed.excluded || !isSmallDot(seed)) continue;
      const seedCenter = axis === "horizontal" ? (seed.minY + seed.maxY) * 0.5 : (seed.minX + seed.maxX) * 0.5;
      const aligned = components.filter((c) => {
        if (c.excluded || !isSmallDot(c)) return false;
        const center = axis === "horizontal" ? (c.minY + c.maxY) * 0.5 : (c.minX + c.maxX) * 0.5;
        return Math.abs(center - seedCenter) <= 4 && Math.abs(c.w - seed.w) <= 1 && Math.abs(c.h - seed.h) <= 1;
      }).sort(
        (a, b) => axis === "horizontal" ? a.minX - b.minX : a.minY - b.minY
      );
      if (aligned.length < 8) continue;
      const spanStart = axis === "horizontal" ? aligned[0].minX : aligned[0].minY;
      const spanEnd = axis === "horizontal" ? aligned[aligned.length - 1].maxX : aligned[aligned.length - 1].maxY;
      if (spanEnd - spanStart + 1 < minSpan) continue;
      const gaps = [];
      for (let i = 1; i < aligned.length; i += 1) {
        const prev = aligned[i - 1];
        const curr = aligned[i];
        const gap = axis === "horizontal" ? curr.minX - prev.maxX - 1 : curr.minY - prev.maxY - 1;
        gaps.push(gap);
      }
      gaps.sort((a, b) => a - b);
      const minGap = gaps[0];
      const medianGap = gaps[Math.floor(gaps.length * 0.5)];
      const maxGap = gaps[gaps.length - 1];
      const seedMaxDim = Math.max(seed.w, seed.h);
      if (minGap < Math.max(3, Math.round(seedMaxDim * 0.75)) || maxGap > medianGap * 2.2 + 4) {
        continue;
      }
      const staggeredNeighbors = components.filter((c) => {
        if (c.excluded || !isSmallDot(c)) return false;
        const center = axis === "horizontal" ? (c.minY + c.maxY) * 0.5 : (c.minX + c.maxX) * 0.5;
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
  excludeDottedLine("horizontal");
  excludeDottedLine("vertical");
  const isCandidateBgDot = (c) => {
    if (c.excluded) return false;
    const minDim = Math.min(c.w, c.h);
    const maxDim = Math.max(c.w, c.h);
    if (minDim < 2 || maxDim > 14) return false;
    const aspect = maxDim / minDim;
    const fill = c.area / (c.w * c.h);
    return aspect <= 1.4 && fill >= 0.48;
  };
  const visitedSeeds = /* @__PURE__ */ new Set();
  for (const seed of components) {
    if (visitedSeeds.has(seed.id) || !isCandidateBgDot(seed)) {
      continue;
    }
    const matching = components.filter(
      (c) => isCandidateBgDot(c) && Math.abs(c.w - seed.w) <= 1 && Math.abs(c.h - seed.h) <= 1 && c.area >= seed.area * 0.55 && c.area <= seed.area * 1.8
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
    const rowBandSet = /* @__PURE__ */ new Set();
    const colBandSet = /* @__PURE__ */ new Set();
    const meanPxValues = [];
    const nnGaps = [];
    const bandH = Math.max(8, Math.round(seed.h * 1.5));
    const bandW = Math.max(8, Math.round(seed.w * 1.5));
    for (let i = 0; i < matching.length; i += 1) {
      const p = matching[i];
      if (p.minX < minX) minX = p.minX;
      if (p.maxX > maxX) maxX = p.maxX;
      if (p.minY < minY) minY = p.minY;
      if (p.maxY > maxY) maxY = p.maxY;
      rowBandSet.add(Math.floor((p.minY + p.maxY) * 0.5 / bandH));
      colBandSet.add(Math.floor((p.minX + p.maxX) * 0.5 / bandW));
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
    const fills = matching.map((m) => m.area / (m.w * m.h)).sort((a, b) => a - b);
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
    const isSmallBackgroundGrid = seedMaxDim <= 8 && seed.area <= 55 && (spanX >= width * 0.3 && spanY >= height * 0.25 || matching.length >= 12 && medianNnGap >= 6 && rowBandSet.size >= 3 && colBandSet.size >= 3);
    const isWideSparseDotField = seedMaxDim > 8 && seedMaxDim <= 14 && spanX >= width * 0.45 && spanY >= height * 0.4 && medianNnGap >= Math.max(18, seedMaxDim * 2);
    const isLocalizedCoarseDotGrid = seedMaxDim > 8 && seedMaxDim <= 14 && matching.length >= 12 && rowBandSet.size >= 3 && colBandSet.size >= 3 && medianFill >= 0.56 && p25NnGap >= Math.max(10, seedMaxDim) && medianNnGap >= Math.max(12, seedMaxDim) && medianNnGap <= Math.max(84, seedMaxDim * 7) && p75NnGap <= medianNnGap * 1.65 + 4;
    if (!isSmallBackgroundGrid && !isWideSparseDotField && !isLocalizedCoarseDotGrid) {
      continue;
    }
    const dotIds = new Set(matching.map((m) => m.id));
    for (const p of matching) {
      if (p.meanPx < medianMeanPx - 28) {
        continue;
      }
      if (hasAdjacentNonDotGlyph(p, dotIds, components)) {
        continue;
      }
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
          const tightHoriz = gapX <= tightGapLimit && gapY <= 2 && Math.abs(qCy - pCy) <= Math.max(3, Math.round(maxH * 0.35));
          const tightVert = gapY <= tightGapLimit && gapX <= 2 && Math.abs(qCx - pCx) <= Math.max(3, Math.round(maxW * 0.35));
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
function isTwoGlyphCodePair(a, b) {
  const minArea = Math.min(a.area, b.area);
  const maxArea = Math.max(a.area, b.area);
  const sumArea = a.area + b.area;
  const fillA = a.area / (a.w * a.h);
  const fillB = b.area / (b.w * b.h);
  const aspA = Math.max(a.w, a.h) / Math.max(1, Math.min(a.w, a.h));
  const aspB = Math.max(b.w, b.h) / Math.max(1, Math.min(b.w, b.h));
  const hasStandardAreas = minArea >= 12 && sumArea >= 28;
  const hasNarrowCompanion = minArea >= 8 && maxArea >= 14 && sumArea >= 24 && Math.max(aspA, aspB) >= 1.7;
  const hasTwinNarrowGlyphs = minArea >= 9 && sumArea >= 18 && aspA >= 1.7 && aspB >= 1.7 && Math.min(fillA, fillB) <= 0.78;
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
  const maxH = Math.max(a.h, b.h);
  const hRatio = Math.min(a.h, b.h) / Math.max(1, maxH);
  const gapX = Math.max(0, Math.max(a.minX - b.maxX, b.minX - a.maxX));
  const gapYHoriz = Math.max(0, Math.max(a.minY - b.maxY, b.minY - a.maxY));
  const centerYDiff = Math.abs(cyA - cyB);
  const centerXDiffHoriz = Math.abs(cxA - cxB);
  const spanW = Math.max(a.maxX, b.maxX) - Math.min(a.minX, b.minX) + 1;
  const isHorizontalCode = a.h >= 7 && a.h <= 65 && b.h >= 7 && b.h <= 65 && a.w >= 2 && b.w >= 2 && a.w <= 65 && b.w <= 65 && (Math.max(a.w, b.w) >= 4 || hasTwinNarrowGlyphs) && hRatio >= 0.65 && gapX <= Math.max(10, Math.round(maxH * 0.85)) && gapYHoriz <= Math.max(2, Math.round(maxH * 0.35)) && centerYDiff <= Math.max(3, maxH * 0.35) && (gapX >= 1 || centerXDiffHoriz >= 3) && spanW >= 8;
  if (isHorizontalCode) {
    return true;
  }
  const maxW = Math.max(a.w, b.w);
  const wRatio = Math.min(a.w, b.w) / Math.max(1, maxW);
  const gapY = Math.max(0, Math.max(a.minY - b.maxY, b.minY - a.maxY));
  const gapXVert = Math.max(0, Math.max(a.minX - b.maxX, b.minX - a.maxX));
  const centerXDiff = Math.abs(cxA - cxB);
  const centerYDiffVert = Math.abs(cyA - cyB);
  const spanH = Math.max(a.maxY, b.maxY) - Math.min(a.minY, b.minY) + 1;
  return a.w >= 7 && a.w <= 65 && b.w >= 7 && b.w <= 65 && a.h >= 2 && b.h >= 2 && a.h <= 65 && b.h <= 65 && (Math.max(a.h, b.h) >= 4 || hasTwinNarrowGlyphs) && wRatio >= 0.65 && gapY <= Math.max(10, Math.round(maxW * 0.85)) && gapXVert <= Math.max(2, Math.round(maxW * 0.35)) && centerXDiff <= Math.max(3, maxW * 0.35) && (gapY >= 1 || centerYDiffVert >= 3) && spanH >= 8;
}
function analyzeUncoveredTextRegions(pixels, width, height, maskInfo, wordBoxes) {
  const baseCoverage = measureRecognizedInkCoverage(
    maskInfo.nonLineMask,
    width,
    height,
    maskInfo.nonLineInkCount,
    wordBoxes
  );
  if (width <= 0 || height <= 0 || pixels.length < width * height) {
    return {
      ...baseCoverage,
      omittedTextRegionCount: 0,
      omittedTextInkPixels: 0,
      completenessUncertain: false
    };
  }
  if (wordBoxes.length === 0) {
    const hasSignificantInk = maskInfo.nonLineInkCount >= 30;
    return {
      ...baseCoverage,
      omittedTextRegionCount: hasSignificantInk ? 1 : 0,
      omittedTextInkPixels: hasSignificantInk ? maskInfo.nonLineInkCount : 0,
      completenessUncertain: hasSignificantInk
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
  const tileSize = 16;
  const bxCount = Math.ceil(width / tileSize);
  const byCount = Math.ceil(height / tileSize);
  const tileMax = new Uint8Array(bxCount * byCount);
  for (let y = 0; y < height; y += 1) {
    const by = y / tileSize | 0;
    const rowOff = y * width;
    const tileRowOff = by * bxCount;
    for (let x = 0; x < width; x += 1) {
      const idx = rowOff + x;
      const tIdx = tileRowOff + (x / tileSize | 0);
      if (pixels[idx] > tileMax[tIdx]) {
        tileMax[tIdx] = pixels[idx];
      }
    }
  }
  const uncoveredFg = new Uint8Array(totalPixels);
  const localContrastThreshold = 38;
  for (let y = 0; y < height; y += 1) {
    const by = y / tileSize | 0;
    const rowOff = y * width;
    const tileRowOff = by * bxCount;
    for (let x = 0; x < width; x += 1) {
      const idx = rowOff + x;
      if (covered[idx] === 1 || maskInfo.isLinePixel[idx] === 1) {
        continue;
      }
      const px = pixels[idx];
      const localBg = tileMax[tileRowOff + (x / tileSize | 0)];
      if (px < maskInfo.cutoff || localBg - px >= localContrastThreshold && px < 225) {
        uncoveredFg[idx] = 1;
      }
    }
  }
  const visited = new Uint8Array(totalPixels);
  const queue = new Int32Array(totalPixels);
  const components = [];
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
      const cy = curr / width | 0;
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
        excluded: false
      });
    }
  }
  if (components.length === 0) {
    return {
      ...baseCoverage,
      omittedTextRegionCount: 0,
      omittedTextInkPixels: 0,
      completenessUncertain: false
    };
  }
  const excludeDashedRules = (axis) => {
    const dimLimit = axis === "horizontal" ? width : height;
    const minSpan = dimLimit * 0.35;
    const isDashSegment = (c) => {
      const thickness = axis === "horizontal" ? c.h : c.w;
      const length = axis === "horizontal" ? c.w : c.h;
      return thickness <= 20 && length >= Math.max(10, thickness * 1.45);
    };
    for (const seed of components) {
      if (seed.excluded || !isDashSegment(seed)) continue;
      const seedCenter = axis === "horizontal" ? (seed.minY + seed.maxY) * 0.5 : (seed.minX + seed.maxX) * 0.5;
      const aligned = components.filter((c) => {
        if (c.excluded || !isDashSegment(c)) return false;
        const center = axis === "horizontal" ? (c.minY + c.maxY) * 0.5 : (c.minX + c.maxX) * 0.5;
        return Math.abs(center - seedCenter) <= 6;
      });
      if (aligned.length < 4) continue;
      let spanStart = Number.POSITIVE_INFINITY;
      let spanEnd = Number.NEGATIVE_INFINITY;
      let minThick = Number.POSITIVE_INFINITY;
      let maxThick = 0;
      for (const c of aligned) {
        const s0 = axis === "horizontal" ? c.minX : c.minY;
        const s1 = axis === "horizontal" ? c.maxX : c.maxY;
        const t = axis === "horizontal" ? c.h : c.w;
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
  excludeDashedRules("horizontal");
  excludeDashedRules("vertical");
  for (let i = 0; i < components.length; i += 1) {
    const outer = components[i];
    if (outer.excluded || outer.w < 32 || outer.h < 32) {
      continue;
    }
    let hasNestedChild = false;
    for (let j = 0; j < components.length; j += 1) {
      if (i === j) continue;
      const inner = components[j];
      if (inner.minX >= outer.minX && inner.maxX <= outer.maxX && inner.minY >= outer.minY && inner.maxY <= outer.maxY) {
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
    const isLargeShape = Math.max(c.w, c.h) >= 52 || c.area >= 450 && Math.min(c.w, c.h) >= 40;
    if (!isLargeShape) continue;
    let peerCount = 0;
    for (let j = 0; j < components.length; j += 1) {
      if (i === j) continue;
      const other = components[j];
      if (other.excluded) continue;
      const hRatio = other.h / Math.max(1, c.h);
      const wRatio = other.w / Math.max(1, c.w);
      const nearHoriz = Math.abs((other.minY + other.maxY) * 0.5 - (c.minY + c.maxY) * 0.5) <= c.h * 0.8 && Math.max(0, Math.max(other.minX - c.maxX, c.minX - other.maxX)) <= 60;
      const nearVert = Math.abs((other.minX + other.maxX) * 0.5 - (c.minX + c.maxX) * 0.5) <= c.w * 0.8 && Math.max(0, Math.max(other.minY - c.maxY, c.minY - other.maxY)) <= 60;
      if (nearHoriz && hRatio >= 0.4 && hRatio <= 2.5 || nearVert && wRatio >= 0.4 && wRatio <= 2.5) {
        peerCount += 1;
      }
    }
    if (peerCount < 2) {
      c.excluded = true;
    }
  }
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
      maskInfo.nonLineInkCount - baseCoverage.uncapturedInkPixels
    );
    effectiveUncapturedInk = Math.max(
      0,
      baseCoverage.uncapturedInkPixels - excludedBgDotInk
    );
    const effectiveTotalInk = Math.max(
      0,
      maskInfo.nonLineInkCount - excludedBgDotInk
    );
    effectiveCoverageRatio = effectiveTotalInk > 0 ? Math.min(1, Number((coveredInk / effectiveTotalInk).toFixed(3))) : 1;
  }
  const candidates = components.filter(
    (c) => !c.excluded && Math.min(c.w, c.h) >= 2 && Math.min(c.w, c.h) <= 75
  );
  const clustered = new Uint8Array(candidates.length);
  let omittedTextRegionCount = 0;
  let omittedTextInkPixels = 0;
  for (let i = 0; i < candidates.length; i += 1) {
    if (clustered[i] === 1) continue;
    clustered[i] = 1;
    const stack = [i];
    const cluster = [];
    let totalArea = 0;
    while (stack.length > 0) {
      const idx = stack.pop();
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
      const longMultiCharWord = (c.w >= 28 && c.h >= 8 && c.h <= 60 || c.h >= 28 && c.w >= 8 && c.w <= 60) && totalArea >= 70 && aspect >= 1.6;
      const compactMergedCode = (c.w >= 12 && c.h >= 7 && c.h <= 28 || c.h >= 12 && c.w >= 7 && c.w <= 28) && totalArea >= 35 && aspect >= 1.4 && fill <= 0.72;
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
    completenessUncertain: false
  };
}
function estimateTextAxisFromGrayscalePixels(pixels, width, height, minRatio = DEFAULT_PROJECTION_AXIS_MIN_RATIO) {
  if (width <= 0 || height <= 0 || pixels.length < width * height) {
    return {
      axis: "ambiguous",
      rowStd: 0,
      colStd: 0,
      ratio: 1,
      isLikelyBlank: true,
      hasRulingLines: false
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
  const isLikelyBlank = rawInkRatio < 5e-4 && rowStd < MIN_NON_BLANK_PROJECTION_STD && colStd < MIN_NON_BLANK_PROJECTION_STD;
  if (isLikelyBlank) {
    return {
      axis: "ambiguous",
      rowStd: Number(rowStd.toFixed(3)),
      colStd: Number(colStd.toFixed(3)),
      ratio: 1,
      isLikelyBlank: true,
      hasRulingLines: maskInfo.hasRulingLines
    };
  }
  if (maskInfo.nonLineInkCount < 30 || Math.max(rowStd, colStd) < MIN_NON_BLANK_PROJECTION_STD) {
    return {
      axis: "ambiguous",
      rowStd: Number(rowStd.toFixed(3)),
      colStd: Number(colStd.toFixed(3)),
      ratio: 1,
      isLikelyBlank: false,
      hasRulingLines: maskInfo.hasRulingLines
    };
  }
  const safeMinRatio = Math.max(1.01, minRatio);
  const inverseMinRatio = 1 / safeMinRatio;
  const ratio = colStd > 0 ? rowStd / colStd : rowStd > 0 ? safeMinRatio + 1 : 1;
  let axis = "ambiguous";
  if (ratio >= safeMinRatio) {
    axis = "horizontal";
  } else if (ratio <= inverseMinRatio) {
    axis = "vertical";
  }
  return {
    axis,
    rowStd: Number(rowStd.toFixed(3)),
    colStd: Number(colStd.toFixed(3)),
    ratio: Number(ratio.toFixed(2)),
    isLikelyBlank: false,
    hasRulingLines: maskInfo.hasRulingLines
  };
}
function selectOrientationCandidates(estimate, maxCandidates = 4) {
  const limit = Math.min(4, Math.max(1, Math.floor(maxCandidates)));
  if (estimate.isLikelyBlank) {
    return [0];
  }
  const base = estimate.axis === "horizontal" ? [0, 180] : estimate.axis === "vertical" ? [90, 270] : [0, 90, 180, 270];
  return base.slice(0, limit);
}
function scoreOcrCandidate(angle, rawText, rawConfidence, options = {}) {
  const normalizedText = normalizePdfText(rawText);
  const psmMode = options.psmMode ?? "single_block";
  const inkCoverageRatio = typeof options.inkCoverageRatio === "number" && Number.isFinite(options.inkCoverageRatio) ? Math.max(0, Math.min(1, Number(options.inkCoverageRatio.toFixed(3)))) : 1;
  const uncapturedInkPixels = Math.max(
    0,
    Math.floor(options.uncapturedInkPixels ?? 0)
  );
  const confidence = typeof rawConfidence === "number" && Number.isFinite(rawConfidence) ? Math.max(0, Math.min(100, Number(rawConfidence.toFixed(2)))) : 0;
  if (!normalizedText) {
    return {
      angle,
      psmMode,
      normalizedText: "",
      confidence,
      score: -1e3,
      readableChars: 0,
      wordCount: 0,
      weirdChars: 0,
      inkCoverageRatio: 0,
      uncapturedInkPixels,
      ...options.omittedTextRegionCount !== void 0 ? { omittedTextRegionCount: options.omittedTextRegionCount } : {},
      ...options.omittedTextInkPixels !== void 0 ? { omittedTextInkPixels: options.omittedTextInkPixels } : {},
      ...options.completenessUncertain !== void 0 ? { completenessUncertain: options.completenessUncertain } : {},
      isUsable: false
    };
  }
  const readableChars = normalizedText.match(READABLE_CHAR_PATTERN)?.length ?? 0;
  const weirdChars = normalizedText.match(WEIRD_SYMBOL_PATTERN)?.length ?? 0;
  const wordCount = normalizedText.split(/\s+/).filter((token) => VALID_WORD_TOKEN_PATTERN.test(token)).length;
  const coverageQualityFactor = Math.max(
    0,
    Math.min(1, (confidence - 40) / 40)
  );
  const score = Number(
    (confidence + Math.min(readableChars, 200) * 0.15 + wordCount * 0.5 + inkCoverageRatio * 20 * coverageQualityFactor - weirdChars * 2.5).toFixed(2)
  );
  const isUsable = readableChars >= MIN_USABLE_OCR_MEANINGFUL_CHARS && confidence >= MIN_USABLE_OCR_CONFIDENCE && (weirdChars === 0 || readableChars >= weirdChars);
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
    ...options.omittedTextRegionCount !== void 0 ? { omittedTextRegionCount: options.omittedTextRegionCount } : {},
    ...options.omittedTextInkPixels !== void 0 ? { omittedTextInkPixels: options.omittedTextInkPixels } : {},
    ...options.completenessUncertain !== void 0 ? { completenessUncertain: options.completenessUncertain } : {},
    isUsable
  };
}
function shouldNarrowRecoveryOrientation(candidate) {
  if (!candidate || !candidate.isUsable) {
    return false;
  }
  return candidate.confidence >= RELIABLE_ORIENTATION_CONFIDENCE && candidate.wordCount >= 2 && (candidate.weirdChars === 0 || candidate.readableChars >= candidate.weirdChars * 4);
}
function selectBestOcrCandidate(candidates) {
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
    return a.psmMode === b.psmMode ? 0 : a.psmMode === "single_block" ? -1 : 1;
  })[0];
}
function assessExtractionCompleteness(candidate) {
  if (candidate.completenessUncertain || typeof candidate.confidence === "number" && candidate.confidence < MIN_CONFIDENT_COMPLETE_OCR) {
    return {
      isComplete: false,
      inkCoverageRatio: candidate.inkCoverageRatio,
      uncapturedInkPixels: candidate.uncapturedInkPixels,
      omittedTextRegionCount: candidate.omittedTextRegionCount,
      omittedTextInkPixels: candidate.omittedTextInkPixels,
      completenessUncertain: true,
      warning: "Extraction completeness could not be reliably verified for parts of the image."
    };
  }
  if (typeof candidate.omittedTextRegionCount === "number") {
    const isPartial2 = candidate.omittedTextRegionCount > 0;
    return {
      isComplete: !isPartial2,
      inkCoverageRatio: candidate.inkCoverageRatio,
      uncapturedInkPixels: candidate.uncapturedInkPixels,
      omittedTextRegionCount: candidate.omittedTextRegionCount,
      omittedTextInkPixels: candidate.omittedTextInkPixels ?? 0,
      completenessUncertain: false,
      ...isPartial2 ? {
        warning: "Some dark text or table regions in the image could not be reliably extracted."
      } : {}
    };
  }
  const isPartial = candidate.inkCoverageRatio < MIN_COMPLETE_INK_COVERAGE_RATIO && candidate.uncapturedInkPixels >= MIN_UNCAPTURED_INK_PIXELS_FOR_PARTIAL;
  if (isPartial) {
    return {
      isComplete: false,
      inkCoverageRatio: candidate.inkCoverageRatio,
      uncapturedInkPixels: candidate.uncapturedInkPixels,
      warning: "Some dark text or table regions in the image could not be reliably extracted."
    };
  }
  return {
    isComplete: true,
    inkCoverageRatio: candidate.inkCoverageRatio,
    uncapturedInkPixels: candidate.uncapturedInkPixels
  };
}

// server/imageStructureValidator.ts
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

// server/tesseractOfflineLoader.ts
import fs from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { createWorker, OEM } from "tesseract.js";
var require2 = createRequire(import.meta.url);
var DEFAULT_WORKER_EXIT_TIMEOUT_MS = 5e3;
var DEFAULT_INIT_CLEANUP_GRACE_MS = 5e3;
var ERROR_HANDLER_CLEANUP_GRACE_MS = 50;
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
var pendingWorkerTerminations = /* @__PURE__ */ new WeakMap();
async function terminateTesseractWorkerDeterministically(tesseractWorker, exitTimeoutMs = DEFAULT_WORKER_EXIT_TIMEOUT_MS, unrefGuardTimer = false) {
  if (!tesseractWorker) {
    return;
  }
  const existing = pendingWorkerTerminations.get(tesseractWorker);
  if (existing) {
    return existing;
  }
  const boundedExitWaitMs = Math.max(
    10,
    Math.floor(exitTimeoutMs ?? DEFAULT_WORKER_EXIT_TIMEOUT_MS)
  );
  const terminationPromise = (async () => {
    const rawWorker = tesseractWorker.worker;
    let exitPromise = null;
    if (rawWorker && typeof rawWorker.once === "function" && (rawWorker.exitCode === void 0 || rawWorker.exitCode === null)) {
      exitPromise = new Promise((resolve) => {
        let done = false;
        const finish = () => {
          if (done) {
            return;
          }
          done = true;
          clearTimeout(guard);
          if (typeof rawWorker.off === "function") {
            rawWorker.off("exit", finish);
          }
          resolve();
        };
        const guard = setTimeout(finish, boundedExitWaitMs);
        if (unrefGuardTimer) {
          guard.unref();
        }
        rawWorker.once?.("exit", finish);
      });
    }
    await tesseractWorker.terminate().catch(() => {
    });
    if (exitPromise) {
      await exitPromise;
    }
  })();
  pendingWorkerTerminations.set(tesseractWorker, terminationPromise);
  return terminationPromise;
}
async function createOfflineTesseractWorker(options = {}) {
  if (options.signal?.aborted) {
    throw new ImageOcrError(
      "OCR_ABORTED",
      "Image OCR initialization was cancelled before starting.",
      400
    );
  }
  const initTimeoutMs = Math.max(
    10,
    Math.floor(options.initTimeoutMs ?? DEFAULT_OCR_INIT_TIMEOUT_MS)
  );
  const workerFactory = options.workerFactory ?? createWorker;
  let ownedHandle = null;
  let langPath;
  if (options.preparedLangPath) {
    try {
      await Promise.all([
        fs.access(path.join(options.preparedLangPath, "eng.traineddata.gz")),
        fs.access(path.join(options.preparedLangPath, "hin.traineddata.gz"))
      ]);
      langPath = options.preparedLangPath;
    } catch {
      throw new ImageOcrError(
        "OCR_LANGUAGE_DATA_ERROR",
        "Prepared offline OCR language directory is missing required traineddata.",
        500
      );
    }
  } else {
    ownedHandle = await prepareOfflineTrainedDataDir(options.trainedDataPaths);
    if (options.signal?.aborted) {
      await ownedHandle.cleanup().catch(() => {
      });
      throw new ImageOcrError(
        "OCR_ABORTED",
        "Image OCR initialization was cancelled before worker startup.",
        400
      );
    }
    langPath = ownedHandle.langPath;
  }
  let settled = false;
  let errorHandlerFired = false;
  let onErrorHandlerHook = null;
  let rejectInit;
  const failureRace = new Promise((_, reject) => {
    rejectInit = reject;
  });
  const settleFailureOnce = (err) => {
    if (settled) {
      return;
    }
    settled = true;
    rejectInit(err);
  };
  const onAbort = () => {
    settleFailureOnce(
      new ImageOcrError(
        "OCR_ABORTED",
        "Image OCR initialization was cancelled during setup.",
        400
      )
    );
  };
  if (options.signal) {
    options.signal.addEventListener("abort", onAbort, { once: true });
  }
  const timer = setTimeout(() => {
    settleFailureOnce(
      new ImageOcrError(
        "OCR_TIMEOUT",
        "OCR engine initialization exceeded time limits and was terminated.",
        413
      )
    );
  }, initTimeoutMs);
  let workerPromise = null;
  try {
    workerPromise = workerFactory(OCR_LANGUAGE_MODE, OEM.LSTM_ONLY, {
      langPath,
      cacheMethod: "none",
      gzip: true,
      workerBlobURL: false,
      errorHandler: () => {
        errorHandlerFired = true;
        onErrorHandlerHook?.();
        settleFailureOnce(
          new ImageOcrError(
            "OCR_LANGUAGE_DATA_ERROR",
            "Offline OCR engine failed to initialize local language models.",
            500
          )
        );
      }
    });
    const worker = await Promise.race([workerPromise, failureRace]);
    settled = true;
    clearTimeout(timer);
    if (options.signal) {
      options.signal.removeEventListener("abort", onAbort);
    }
    if (ownedHandle) {
      await ownedHandle.cleanup();
    }
    return worker;
  } catch (err) {
    settled = true;
    clearTimeout(timer);
    if (options.signal) {
      options.signal.removeEventListener("abort", onAbort);
    }
    if (workerPromise) {
      let resolvedLateWorker = null;
      let phase1TimedOut = false;
      const initOutcome = workerPromise.then(
        (lateWorker) => {
          resolvedLateWorker = lateWorker;
          return "resolved";
        },
        () => "rejected"
      );
      const ensureLateWorkerTerminated = initOutcome.then((status) => {
        if (status === "resolved" && resolvedLateWorker) {
          return terminateTesseractWorkerDeterministically(
            resolvedLateWorker,
            options.workerExitTimeoutMs,
            phase1TimedOut
          );
        }
        return void 0;
      });
      ensureLateWorkerTerminated.catch(() => {
      });
      const baseInitGraceMs = Math.max(
        10,
        Math.floor(options.initCleanupGraceMs ?? DEFAULT_INIT_CLEANUP_GRACE_MS)
      );
      const phase1Outcome = await new Promise((resolve) => {
        let phase1Done = false;
        let deadlineTimer = null;
        let errorGraceTimer = null;
        const finishPhase1 = (result) => {
          if (phase1Done) {
            return;
          }
          phase1Done = true;
          if (result === "deadline") {
            phase1TimedOut = true;
          }
          if (deadlineTimer) {
            clearTimeout(deadlineTimer);
            deadlineTimer = null;
          }
          if (errorGraceTimer) {
            clearTimeout(errorGraceTimer);
            errorGraceTimer = null;
          }
          resolve(result);
        };
        void initOutcome.then(() => finishPhase1("settled"));
        deadlineTimer = setTimeout(() => finishPhase1("deadline"), baseInitGraceMs);
        const scheduleErrorGrace = () => {
          if (!phase1Done && !errorGraceTimer) {
            errorGraceTimer = setTimeout(
              () => finishPhase1("deadline"),
              Math.min(baseInitGraceMs, ERROR_HANDLER_CLEANUP_GRACE_MS)
            );
          }
        };
        if (errorHandlerFired) {
          scheduleErrorGrace();
        } else {
          onErrorHandlerHook = scheduleErrorGrace;
        }
      });
      onErrorHandlerHook = null;
      if (phase1Outcome === "settled" && resolvedLateWorker) {
        await ensureLateWorkerTerminated;
      }
    }
    if (ownedHandle) {
      await ownedHandle.cleanup().catch(() => {
      });
    }
    if (err instanceof ImageOcrError) {
      throw err;
    }
    throw new ImageOcrError(
      "OCR_LANGUAGE_DATA_ERROR",
      "Unable to initialize the offline OCR engine.",
      500
    );
  }
}

// server/imageOcrExtractor.ts
var WORD_HAS_READABLE_GLYPH_PATTERN = /[A-Za-z0-9\u0900-\u097F]/;
function detectSupportedImageSignature(bytes) {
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
function mapStructuralValidationError(err) {
  if (err.code === "DIMENSION_LIMIT_EXCEEDED") {
    return new ImageOcrError("DIMENSION_LIMIT_EXCEEDED", err.message, 413);
  }
  if (err.code === "PIXEL_LIMIT_EXCEEDED") {
    return new ImageOcrError("PIXEL_LIMIT_EXCEEDED", err.message, 413);
  }
  return new ImageOcrError("MALFORMED_IMAGE", err.message, 400);
}
function collectRecognizedWordBoxes(blocks) {
  if (!Array.isArray(blocks)) {
    return [];
  }
  const boxes = [];
  for (const block of blocks) {
    for (const paragraph of block.paragraphs ?? []) {
      for (const line of paragraph.lines ?? []) {
        for (const word of line.words ?? []) {
          const text = word.text?.trim() ?? "";
          if (word.bbox && text.length > 0 && (word.confidence ?? 0) > 0 && WORD_HAS_READABLE_GLYPH_PATTERN.test(text)) {
            boxes.push(word.bbox);
          }
        }
      }
    }
  }
  return boxes;
}
async function extractImageText(bytes, options = {}) {
  const startedAt = Date.now();
  const timeoutMs = Math.max(
    10,
    Math.floor(options.timeoutMs ?? DEFAULT_OCR_TIMEOUT_MS)
  );
  const initTimeoutMs = Math.min(
    timeoutMs,
    Math.max(10, Math.floor(options.initTimeoutMs ?? DEFAULT_OCR_INIT_TIMEOUT_MS))
  );
  const maxDimensionPx = Math.max(
    64,
    Math.floor(options.maxDimensionPx ?? DEFAULT_OCR_MAX_DIMENSION_PX)
  );
  const maxOutputChars = Math.max(
    100,
    Math.floor(options.maxOutputChars ?? DEFAULT_MAX_OCR_OUTPUT_CHARS)
  );
  const maxCandidates = Math.min(
    4,
    Math.max(
      1,
      Math.floor(
        options.maxOrientationCandidates ?? DEFAULT_MAX_ORIENTATION_CANDIDATES
      )
    )
  );
  const requestedPsmMode = options.psmMode ?? "auto";
  if (options.signal?.aborted) {
    throw new ImageOcrError(
      "OCR_ABORTED",
      "Image OCR extraction was cancelled before starting.",
      400
    );
  }
  if (!bytes || bytes.byteLength === 0) {
    throw new ImageOcrError(
      "UNSUPPORTED_IMAGE_INPUT",
      "Image buffer is empty or missing.",
      400
    );
  }
  const detectedType = detectSupportedImageSignature(bytes);
  if (!detectedType) {
    throw new ImageOcrError(
      "UNSUPPORTED_IMAGE_INPUT",
      "Unsupported image input. Only valid JPEG, PNG, and WEBP images are supported.",
      400
    );
  }
  if (options.expectedType && options.expectedType !== detectedType) {
    throw new ImageOcrError(
      "UNSUPPORTED_IMAGE_INPUT",
      "Image binary signature does not match the expected image format.",
      400
    );
  }
  const maxWidth = options.maxWidth ?? OCR_MAX_IMAGE_WIDTH;
  const maxHeight = options.maxHeight ?? OCR_MAX_IMAGE_HEIGHT;
  const maxPixels = options.maxPixels ?? OCR_MAX_IMAGE_PIXELS;
  let structuralMeta;
  try {
    structuralMeta = await validateImageStructure(bytes, detectedType, {
      maxImageWidth: maxWidth,
      maxImageHeight: maxHeight,
      maxImagePixels: maxPixels
    });
  } catch (err) {
    if (err instanceof StructuralValidationError) {
      throw mapStructuralValidationError(err);
    }
    throw new ImageOcrError(
      "MALFORMED_IMAGE",
      "The image file could not be validated for OCR.",
      400
    );
  }
  sharp2.cache(false);
  sharp2.concurrency(1);
  const inputCopy = Buffer.from(bytes);
  const deadlineAt = startedAt + timeoutMs;
  const ensureNotAbortedOrTimedOut = () => {
    if (options.signal?.aborted) {
      throw new ImageOcrError(
        "OCR_ABORTED",
        "Image OCR extraction was cancelled during processing.",
        400
      );
    }
    if (Date.now() >= deadlineAt) {
      throw new ImageOcrError(
        "OCR_TIMEOUT",
        "Image OCR extraction exceeded processing time limits and was terminated.",
        413
      );
    }
  };
  let normalizedBasePng;
  let projectionView;
  let orientedWidth = structuralMeta.width ?? 0;
  let orientedHeight = structuralMeta.height ?? 0;
  try {
    const inputMeta = await sharp2(inputCopy, {
      limitInputPixels: maxPixels,
      failOn: "error"
    }).metadata();
    const rawW = structuralMeta.width ?? inputMeta.width ?? 0;
    const rawH = structuralMeta.height ?? inputMeta.height ?? 0;
    const swapsAxes = typeof inputMeta.orientation === "number" && inputMeta.orientation >= 5 && inputMeta.orientation <= 8;
    orientedWidth = swapsAxes ? rawH : rawW;
    orientedHeight = swapsAxes ? rawW : rawH;
    normalizedBasePng = await sharp2(inputCopy, {
      limitInputPixels: maxPixels,
      failOn: "error"
    }).rotate().resize({
      width: maxDimensionPx,
      height: maxDimensionPx,
      fit: "inside",
      withoutEnlargement: true
    }).png().toBuffer();
    ensureNotAbortedOrTimedOut();
    projectionView = await sharp2(normalizedBasePng).grayscale().normalize().resize({
      width: 600,
      height: 600,
      fit: "inside",
      withoutEnlargement: true
    }).raw().toBuffer({ resolveWithObject: true });
  } catch (err) {
    if (err instanceof ImageOcrError) {
      throw err;
    }
    throw new ImageOcrError(
      "MALFORMED_IMAGE",
      "Unable to decode or preprocess the uploaded image for OCR.",
      400
    );
  }
  const axisEstimate = estimateTextAxisFromGrayscalePixels(
    projectionView.data,
    projectionView.info.width,
    projectionView.info.height
  );
  const candidates = selectOrientationCandidates(axisEstimate, maxCandidates);
  ensureNotAbortedOrTimedOut();
  const remainingInitBudget = Math.max(50, deadlineAt - Date.now());
  const tesseractWorker = await createOfflineTesseractWorker({
    ...options.workerLoaderOptions,
    preparedLangPath: options.preparedLangPath,
    signal: options.signal,
    initTimeoutMs: Math.min(initTimeoutMs, remainingInitBudget)
  });
  let rejectAbort = null;
  const abortPromise = new Promise((_, reject) => {
    rejectAbort = reject;
  });
  const onAbort = () => {
    void terminateTesseractWorkerDeterministically(tesseractWorker);
    rejectAbort?.(
      new ImageOcrError(
        "OCR_ABORTED",
        "Image OCR extraction was cancelled during processing.",
        400
      )
    );
  };
  if (options.signal) {
    options.signal.addEventListener("abort", onAbort, { once: true });
  }
  let timeoutTimer = null;
  try {
    ensureNotAbortedOrTimedOut();
    const deadlinePromise = new Promise((_, reject) => {
      const remaining = Math.max(10, deadlineAt - Date.now());
      timeoutTimer = setTimeout(() => {
        void terminateTesseractWorkerDeterministically(tesseractWorker);
        reject(
          new ImageOcrError(
            "OCR_TIMEOUT",
            "Image OCR extraction exceeded processing time limits and was terminated.",
            413
          )
        );
      }, remaining);
      timeoutTimer.unref();
    });
    const recognizeCandidatesWork = (async () => {
      const preparedByAngle = /* @__PURE__ */ new Map();
      const evaluations2 = [];
      const prepareAngleImage = async (angle) => {
        const cached = preparedByAngle.get(angle);
        if (cached) {
          return cached;
        }
        let pipeline = sharp2(normalizedBasePng);
        if (angle !== 0) {
          pipeline = pipeline.rotate(angle);
        }
        const grayRaw = await pipeline.grayscale().normalize().raw().toBuffer({ resolveWithObject: true });
        const width = grayRaw.info.width;
        const height = grayRaw.info.height;
        const maskInfo = extractNonLineInkMask(grayRaw.data, width, height);
        const png = await sharp2(grayRaw.data, {
          raw: { width, height, channels: 1 }
        }).png().toBuffer();
        let lineSuppressedPng = null;
        if (maskInfo.hasRulingLines && maskInfo.nonLineInkCount >= 30) {
          const cleaned = Uint8Array.from(grayRaw.data);
          for (let i = 0; i < cleaned.length; i += 1) {
            if (cleaned[i] < maskInfo.cutoff && maskInfo.nonLineMask[i] === 0) {
              cleaned[i] = 255;
            }
          }
          lineSuppressedPng = await sharp2(cleaned, {
            raw: { width, height, channels: 1 }
          }).png().toBuffer();
        }
        const prepared = {
          png,
          lineSuppressedPng,
          grayData: grayRaw.data,
          width,
          height,
          maskInfo
        };
        preparedByAngle.set(angle, prepared);
        return prepared;
      };
      const runPass = async (angle, psmMode, useLineSuppressed = false) => {
        ensureNotAbortedOrTimedOut();
        const prepared = await prepareAngleImage(angle);
        ensureNotAbortedOrTimedOut();
        const targetImage = useLineSuppressed && prepared.lineSuppressedPng ? prepared.lineSuppressedPng : prepared.png;
        const ocrResult = await tesseractWorker.recognize(
          targetImage,
          {},
          { text: true, blocks: true }
        );
        let inkCoverageRatio = prepared.maskInfo.nonLineInkCount >= 30 ? 0 : 1;
        let uncapturedInkPixels = prepared.maskInfo.nonLineInkCount;
        let omittedTextRegionCount = prepared.maskInfo.nonLineInkCount >= 30 ? 1 : 0;
        let omittedTextInkPixels = prepared.maskInfo.nonLineInkCount;
        let completenessUncertain = prepared.maskInfo.nonLineInkCount >= 30;
        if (Array.isArray(ocrResult?.data?.blocks)) {
          const wordBoxes = collectRecognizedWordBoxes(ocrResult.data.blocks);
          const coverage = analyzeUncoveredTextRegions(
            prepared.grayData,
            prepared.width,
            prepared.height,
            prepared.maskInfo,
            wordBoxes
          );
          inkCoverageRatio = coverage.inkCoverageRatio;
          uncapturedInkPixels = coverage.uncapturedInkPixels;
          omittedTextRegionCount = coverage.omittedTextRegionCount ?? 0;
          omittedTextInkPixels = coverage.omittedTextInkPixels ?? 0;
          completenessUncertain = coverage.completenessUncertain ?? false;
        }
        return scoreOcrCandidate(
          angle,
          ocrResult?.data?.text ?? "",
          ocrResult?.data?.confidence ?? 0,
          {
            inkCoverageRatio,
            uncapturedInkPixels,
            omittedTextRegionCount,
            omittedTextInkPixels,
            completenessUncertain,
            psmMode
          }
        );
      };
      if (requestedPsmMode === "sparse_text") {
        await tesseractWorker.setParameters({
          tessedit_pageseg_mode: PSM.SPARSE_TEXT
        });
        for (const angle of candidates) {
          evaluations2.push(await runPass(angle, "sparse_text"));
        }
        return evaluations2;
      }
      for (const angle of candidates) {
        evaluations2.push(await runPass(angle, "single_block", false));
      }
      if (requestedPsmMode === "single_block") {
        return evaluations2;
      }
      const bestSingle = selectBestOcrCandidate(evaluations2);
      const bestSingleReliableOrientation = shouldNarrowRecoveryOrientation(bestSingle);
      const hasUncapturedText = !bestSingle || bestSingle.completenessUncertain === true || (bestSingle.omittedTextRegionCount ?? 0) > 0 || axisEstimate.hasRulingLines && bestSingle.uncapturedInkPixels >= MIN_UNCAPTURED_INK_PIXELS_FOR_PARTIAL;
      const needsRecovery = !bestSingle || !bestSingle.isUsable || !bestSingleReliableOrientation || hasUncapturedText;
      if (needsRecovery && Date.now() < deadlineAt - 150) {
        const recoveryAngles = bestSingle && bestSingleReliableOrientation ? [bestSingle.angle] : candidates;
        for (const angle of recoveryAngles) {
          const prepared = preparedByAngle.get(angle);
          if (prepared?.lineSuppressedPng) {
            evaluations2.push(await runPass(angle, "single_block", true));
          }
        }
        const bestAfterClean = selectBestOcrCandidate(evaluations2);
        const stillNeedsSparse = !bestAfterClean || !bestAfterClean.isUsable || !shouldNarrowRecoveryOrientation(bestAfterClean) || bestAfterClean.completenessUncertain === true || (bestAfterClean.omittedTextRegionCount ?? 0) > 0;
        if (stillNeedsSparse && Date.now() < deadlineAt - 150) {
          await tesseractWorker.setParameters({
            tessedit_pageseg_mode: PSM.SPARSE_TEXT
          });
          for (const angle of recoveryAngles) {
            evaluations2.push(await runPass(angle, "sparse_text", true));
          }
        }
      }
      return evaluations2;
    })();
    abortPromise.catch(() => {
    });
    deadlinePromise.catch(() => {
    });
    recognizeCandidatesWork.catch(() => {
    });
    const evaluations = await Promise.race([
      recognizeCandidatesWork,
      deadlinePromise,
      abortPromise
    ]);
    const best = selectBestOcrCandidate(evaluations);
    if (!best || !best.isUsable) {
      const anyNonEmpty = evaluations.some((item) => item.normalizedText.length > 0);
      if (!anyNonEmpty) {
        throw new ImageOcrError(
          "EMPTY_OCR_OUTPUT",
          "No readable text could be extracted from the uploaded image.",
          422
        );
      }
      throw new ImageOcrError(
        "UNUSABLE_OCR_OUTPUT",
        "Extracted image text had insufficient confidence or legibility.",
        422
      );
    }
    if (best.normalizedText.length > maxOutputChars) {
      throw new ImageOcrError(
        "OCR_OUTPUT_LIMIT_EXCEEDED",
        `Extracted OCR text exceeds the maximum allowed limit of ${maxOutputChars.toLocaleString("en-US")} characters.`,
        413
      );
    }
    const completeness = assessExtractionCompleteness(best);
    return {
      text: best.normalizedText,
      languageMode: OCR_LANGUAGE_MODE,
      confidence: best.confidence,
      selectedOrientation: best.angle,
      orientationFallbackUsed: axisEstimate.axis === "ambiguous" || best.angle !== 0,
      candidateAttempts: evaluations.length,
      durationMs: Math.max(0, Date.now() - startedAt),
      status: completeness.isComplete ? "extracted" : "partial",
      isComplete: completeness.isComplete,
      inkCoverageRatio: completeness.inkCoverageRatio,
      ...completeness.warning ? { completenessWarning: completeness.warning } : {},
      sourceType: detectedType,
      width: orientedWidth || projectionView.info.width,
      height: orientedHeight || projectionView.info.height
    };
  } catch (err) {
    if (err instanceof ImageOcrError) {
      throw err;
    }
    if (options.signal?.aborted) {
      throw new ImageOcrError(
        "OCR_ABORTED",
        "Image OCR extraction was cancelled during processing.",
        400
      );
    }
    throw new ImageOcrError(
      "INTERNAL_OCR_ERROR",
      "Unable to extract text from the uploaded image.",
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
    await terminateTesseractWorkerDeterministically(tesseractWorker);
  }
}

// server/imageOcrWorker.ts
if (!parentPort) {
  throw new Error("imageOcrWorker must run inside a Worker thread.");
}
var port = parentPort;
port.on("message", async (request) => {
  try {
    const result = await extractImageText(request.bytes, {
      ...request.options,
      ...request.preparedLangPath ? { preparedLangPath: request.preparedLangPath } : {}
    });
    const response = {
      id: request.id,
      ok: true,
      result
    };
    port.postMessage(response);
  } catch (err) {
    if (err instanceof ImageOcrError) {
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
        code: "INTERNAL_OCR_ERROR",
        message: "Unable to extract text from the uploaded image due to an unexpected error.",
        statusCode: 500
      }
    };
    port.postMessage(response);
  }
});
