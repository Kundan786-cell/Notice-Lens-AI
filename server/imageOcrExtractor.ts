import sharp from 'sharp';
import {PSM} from 'tesseract.js';
import {
  DEFAULT_MAX_OCR_OUTPUT_CHARS,
  DEFAULT_MAX_ORIENTATION_CANDIDATES,
  DEFAULT_OCR_INIT_TIMEOUT_MS,
  DEFAULT_OCR_MAX_DIMENSION_PX,
  DEFAULT_OCR_TIMEOUT_MS,
  ImageOcrError,
  OCR_MAX_IMAGE_HEIGHT,
  OCR_MAX_IMAGE_PIXELS,
  OCR_MAX_IMAGE_WIDTH,
} from './imageOcrErrors.ts';
import {
  analyzeUncoveredTextRegions,
  assessExtractionCompleteness,
  estimateTextAxisFromGrayscalePixels,
  extractNonLineInkMask,
  MIN_UNCAPTURED_INK_PIXELS_FOR_PARTIAL,
  OCR_LANGUAGE_MODE,
  scoreOcrCandidate,
  selectBestOcrCandidate,
  selectOrientationCandidates,
  shouldNarrowRecoveryOrientation,
  type InkBoundingBox,
  type NonLineInkMaskResult,
  type OcrCandidateEvaluation,
  type OcrOrientationAngle,
  type OcrSegmentationMode,
} from './imageOcrScoring.ts';
import {
  validateImageStructure,
  type SupportedImageFileType,
} from './imageStructureValidator.ts';
import {
  createOfflineTesseractWorker,
  terminateTesseractWorkerDeterministically,
  type CreateOfflineWorkerOptions,
} from './tesseractOfflineLoader.ts';
import {StructuralValidationError} from './validationErrors.ts';

export type ImageOcrStatus = 'extracted' | 'partial';

export interface ExtractImageTextOptions {
  expectedType?: SupportedImageFileType;
  maxWidth?: number;
  maxHeight?: number;
  maxPixels?: number;
  maxDimensionPx?: number;
  maxOutputChars?: number;
  maxOrientationCandidates?: number;
  timeoutMs?: number;
  initTimeoutMs?: number;
  signal?: AbortSignal;
  preparedLangPath?: string;
  psmMode?: 'auto' | OcrSegmentationMode;
  workerLoaderOptions?: CreateOfflineWorkerOptions;
}

export interface ImageOcrResult {
  text: string;
  languageMode: typeof OCR_LANGUAGE_MODE;
  confidence: number;
  selectedOrientation: OcrOrientationAngle;
  orientationFallbackUsed: boolean;
  candidateAttempts: number;
  durationMs: number;
  status: ImageOcrStatus;
  isComplete: boolean;
  inkCoverageRatio: number;
  completenessWarning?: string;
  sourceType: SupportedImageFileType;
  width: number;
  height: number;
}

interface PreparedCandidateImage {
  png: Buffer;
  lineSuppressedPng: Buffer | null;
  grayData: Uint8Array;
  width: number;
  height: number;
  maskInfo: NonLineInkMaskResult;
}

const WORD_HAS_READABLE_GLYPH_PATTERN = /[A-Za-z0-9\u0900-\u097F]/;

function detectSupportedImageSignature(
  bytes: Uint8Array,
): SupportedImageFileType | null {
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return 'png';
  }

  if (
    bytes.length >= 4 &&
    bytes[0] === 0xff &&
    bytes[1] === 0xd8 &&
    bytes[2] === 0xff
  ) {
    return 'jpeg';
  }

  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return 'webp';
  }

  return null;
}

function mapStructuralValidationError(err: StructuralValidationError): ImageOcrError {
  if (err.code === 'DIMENSION_LIMIT_EXCEEDED') {
    return new ImageOcrError('DIMENSION_LIMIT_EXCEEDED', err.message, 413);
  }
  if (err.code === 'PIXEL_LIMIT_EXCEEDED') {
    return new ImageOcrError('PIXEL_LIMIT_EXCEEDED', err.message, 413);
  }
  return new ImageOcrError('MALFORMED_IMAGE', err.message, 400);
}

function collectRecognizedWordBoxes(
  blocks:
    | Array<{
        paragraphs?: Array<{
          lines?: Array<{
            words?: Array<{
              text?: string;
              confidence?: number;
              bbox?: InkBoundingBox;
            }>;
          }>;
        }>;
      }>
    | null
    | undefined,
): InkBoundingBox[] {
  if (!Array.isArray(blocks)) {
    return [];
  }
  const boxes: InkBoundingBox[] = [];
  for (const block of blocks) {
    for (const paragraph of block.paragraphs ?? []) {
      for (const line of paragraph.lines ?? []) {
        for (const word of line.words ?? []) {
          const text = word.text?.trim() ?? '';
          if (
            word.bbox &&
            text.length > 0 &&
            (word.confidence ?? 0) > 0 &&
            WORD_HAS_READABLE_GLYPH_PATTERN.test(text)
          ) {
            boxes.push(word.bbox);
          }
        }
      }
    }
  }
  return boxes;
}

/**
 * Extracts English + Hindi text offline from an in-memory image buffer
 * (JPEG, PNG, or WEBP) using Sharp preprocessing, line-suppressed ink-projection
 * orientation estimation, completeness checking, and a single bounded Tesseract.js worker.
 *
 * Caller buffers are never modified or written to disk.
 */
export async function extractImageText(
  bytes: Uint8Array | Buffer,
  options: ExtractImageTextOptions = {},
): Promise<ImageOcrResult> {
  const startedAt = Date.now();
  const timeoutMs = Math.max(
    10,
    Math.floor(options.timeoutMs ?? DEFAULT_OCR_TIMEOUT_MS),
  );
  const initTimeoutMs = Math.min(
    timeoutMs,
    Math.max(10, Math.floor(options.initTimeoutMs ?? DEFAULT_OCR_INIT_TIMEOUT_MS)),
  );
  const maxDimensionPx = Math.max(
    64,
    Math.floor(options.maxDimensionPx ?? DEFAULT_OCR_MAX_DIMENSION_PX),
  );
  const maxOutputChars = Math.max(
    100,
    Math.floor(options.maxOutputChars ?? DEFAULT_MAX_OCR_OUTPUT_CHARS),
  );
  const maxCandidates = Math.min(
    4,
    Math.max(
      1,
      Math.floor(
        options.maxOrientationCandidates ?? DEFAULT_MAX_ORIENTATION_CANDIDATES,
      ),
    ),
  );
  const requestedPsmMode = options.psmMode ?? 'auto';

  if (options.signal?.aborted) {
    throw new ImageOcrError(
      'OCR_ABORTED',
      'Image OCR extraction was cancelled before starting.',
      400,
    );
  }

  if (!bytes || bytes.byteLength === 0) {
    throw new ImageOcrError(
      'UNSUPPORTED_IMAGE_INPUT',
      'Image buffer is empty or missing.',
      400,
    );
  }

  const detectedType = detectSupportedImageSignature(bytes);
  if (!detectedType) {
    throw new ImageOcrError(
      'UNSUPPORTED_IMAGE_INPUT',
      'Unsupported image input. Only valid JPEG, PNG, and WEBP images are supported.',
      400,
    );
  }

  if (options.expectedType && options.expectedType !== detectedType) {
    throw new ImageOcrError(
      'UNSUPPORTED_IMAGE_INPUT',
      'Image binary signature does not match the expected image format.',
      400,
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
      maxImagePixels: maxPixels,
    });
  } catch (err) {
    if (err instanceof StructuralValidationError) {
      throw mapStructuralValidationError(err);
    }
    throw new ImageOcrError(
      'MALFORMED_IMAGE',
      'The image file could not be validated for OCR.',
      400,
    );
  }

  sharp.cache(false);
  sharp.concurrency(1);

  const inputCopy = Buffer.from(bytes);
  const deadlineAt = startedAt + timeoutMs;

  const ensureNotAbortedOrTimedOut = () => {
    if (options.signal?.aborted) {
      throw new ImageOcrError(
        'OCR_ABORTED',
        'Image OCR extraction was cancelled during processing.',
        400,
      );
    }
    if (Date.now() >= deadlineAt) {
      throw new ImageOcrError(
        'OCR_TIMEOUT',
        'Image OCR extraction exceeded processing time limits and was terminated.',
        413,
      );
    }
  };

  let normalizedBasePng: Buffer;
  let projectionView: {
    data: Buffer;
    info: {width: number; height: number; channels: number};
  };
  let orientedWidth = structuralMeta.width ?? 0;
  let orientedHeight = structuralMeta.height ?? 0;

  try {
    const inputMeta = await sharp(inputCopy, {
      limitInputPixels: maxPixels,
      failOn: 'error',
    }).metadata();

    const rawW = structuralMeta.width ?? inputMeta.width ?? 0;
    const rawH = structuralMeta.height ?? inputMeta.height ?? 0;
    const swapsAxes =
      typeof inputMeta.orientation === 'number' &&
      inputMeta.orientation >= 5 &&
      inputMeta.orientation <= 8;
    orientedWidth = swapsAxes ? rawH : rawW;
    orientedHeight = swapsAxes ? rawW : rawH;

    // Apply EXIF auto-orientation and downscale safely (no enlargement).
    normalizedBasePng = await sharp(inputCopy, {
      limitInputPixels: maxPixels,
      failOn: 'error',
    })
      .rotate()
      .resize({
        width: maxDimensionPx,
        height: maxDimensionPx,
        fit: 'inside',
        withoutEnlargement: true,
      })
      .png()
      .toBuffer();

    ensureNotAbortedOrTimedOut();

    // Normalized ink-projection estimate on a bounded 600px single-channel grayscale view.
    projectionView = await sharp(normalizedBasePng)
      .grayscale()
      .normalize()
      .resize({
        width: 600,
        height: 600,
        fit: 'inside',
        withoutEnlargement: true,
      })
      .raw()
      .toBuffer({resolveWithObject: true});
  } catch (err) {
    if (err instanceof ImageOcrError) {
      throw err;
    }
    throw new ImageOcrError(
      'MALFORMED_IMAGE',
      'Unable to decode or preprocess the uploaded image for OCR.',
      400,
    );
  }

  const axisEstimate = estimateTextAxisFromGrayscalePixels(
    projectionView.data,
    projectionView.info.width,
    projectionView.info.height,
  );
  const candidates = selectOrientationCandidates(axisEstimate, maxCandidates);

  ensureNotAbortedOrTimedOut();

  const remainingInitBudget = Math.max(50, deadlineAt - Date.now());
  const tesseractWorker = await createOfflineTesseractWorker({
    ...options.workerLoaderOptions,
    preparedLangPath: options.preparedLangPath,
    signal: options.signal,
    initTimeoutMs: Math.min(initTimeoutMs, remainingInitBudget),
  });

  let rejectAbort: ((err: Error) => void) | null = null;
  const abortPromise = new Promise<never>((_, reject) => {
    rejectAbort = reject;
  });

  const onAbort = () => {
    void terminateTesseractWorkerDeterministically(tesseractWorker);
    rejectAbort?.(
      new ImageOcrError(
        'OCR_ABORTED',
        'Image OCR extraction was cancelled during processing.',
        400,
      ),
    );
  };
  if (options.signal) {
    options.signal.addEventListener('abort', onAbort, {once: true});
  }

  let timeoutTimer: ReturnType<typeof setTimeout> | null = null;

  try {
    ensureNotAbortedOrTimedOut();

    const deadlinePromise = new Promise<never>((_, reject) => {
      const remaining = Math.max(10, deadlineAt - Date.now());
      timeoutTimer = setTimeout(() => {
        void terminateTesseractWorkerDeterministically(tesseractWorker);
        reject(
          new ImageOcrError(
            'OCR_TIMEOUT',
            'Image OCR extraction exceeded processing time limits and was terminated.',
            413,
          ),
        );
      }, remaining);
      timeoutTimer.unref();
    });

    const recognizeCandidatesWork = (async (): Promise<OcrCandidateEvaluation[]> => {
      const preparedByAngle = new Map<
        OcrOrientationAngle,
        PreparedCandidateImage
      >();
      const evaluations: OcrCandidateEvaluation[] = [];

      const prepareAngleImage = async (
        angle: OcrOrientationAngle,
      ): Promise<PreparedCandidateImage> => {
        const cached = preparedByAngle.get(angle);
        if (cached) {
          return cached;
        }
        let pipeline = sharp(normalizedBasePng);
        if (angle !== 0) {
          pipeline = pipeline.rotate(angle);
        }
        const grayRaw = await pipeline
          .grayscale()
          .normalize()
          .raw()
          .toBuffer({resolveWithObject: true});
        const width = grayRaw.info.width;
        const height = grayRaw.info.height;
        const maskInfo = extractNonLineInkMask(grayRaw.data, width, height);
        const png = await sharp(grayRaw.data, {
          raw: {width, height, channels: 1},
        })
          .png()
          .toBuffer();

        let lineSuppressedPng: Buffer | null = null;
        if (maskInfo.hasRulingLines && maskInfo.nonLineInkCount >= 30) {
          const cleaned = Uint8Array.from(grayRaw.data);
          for (let i = 0; i < cleaned.length; i += 1) {
            if (cleaned[i] < maskInfo.cutoff && maskInfo.nonLineMask[i] === 0) {
              cleaned[i] = 255;
            }
          }
          lineSuppressedPng = await sharp(cleaned, {
            raw: {width, height, channels: 1},
          })
            .png()
            .toBuffer();
        }

        const prepared: PreparedCandidateImage = {
          png,
          lineSuppressedPng,
          grayData: grayRaw.data,
          width,
          height,
          maskInfo,
        };
        preparedByAngle.set(angle, prepared);
        return prepared;
      };

      const runPass = async (
        angle: OcrOrientationAngle,
        psmMode: OcrSegmentationMode,
        useLineSuppressed = false,
      ): Promise<OcrCandidateEvaluation> => {
        ensureNotAbortedOrTimedOut();
        const prepared = await prepareAngleImage(angle);
        ensureNotAbortedOrTimedOut();

        const targetImage =
          useLineSuppressed && prepared.lineSuppressedPng
            ? prepared.lineSuppressedPng
            : prepared.png;

        const ocrResult = await tesseractWorker.recognize(
          targetImage,
          {},
          {text: true, blocks: true},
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
            wordBoxes,
          );
          inkCoverageRatio = coverage.inkCoverageRatio;
          uncapturedInkPixels = coverage.uncapturedInkPixels;
          omittedTextRegionCount = coverage.omittedTextRegionCount ?? 0;
          omittedTextInkPixels = coverage.omittedTextInkPixels ?? 0;
          completenessUncertain = coverage.completenessUncertain ?? false;
        }

        return scoreOcrCandidate(
          angle,
          ocrResult?.data?.text ?? '',
          ocrResult?.data?.confidence ?? 0,
          {
            inkCoverageRatio,
            uncapturedInkPixels,
            omittedTextRegionCount,
            omittedTextInkPixels,
            completenessUncertain,
            psmMode,
          },
        );
      };

      if (requestedPsmMode === 'sparse_text') {
        await tesseractWorker.setParameters({
          tessedit_pageseg_mode: PSM.SPARSE_TEXT,
        });
        for (const angle of candidates) {
          evaluations.push(await runPass(angle, 'sparse_text'));
        }
        return evaluations;
      }

      // Primary pass: SINGLE_BLOCK (PSM 6)
      for (const angle of candidates) {
        evaluations.push(await runPass(angle, 'single_block', false));
      }

      if (requestedPsmMode === 'single_block') {
        return evaluations;
      }

      const bestSingle = selectBestOcrCandidate(evaluations);
      const bestSingleReliableOrientation = shouldNarrowRecoveryOrientation(bestSingle);
      const hasUncapturedText =
        !bestSingle ||
        bestSingle.completenessUncertain === true ||
        (bestSingle.omittedTextRegionCount ?? 0) > 0 ||
        (axisEstimate.hasRulingLines &&
          bestSingle.uncapturedInkPixels >= MIN_UNCAPTURED_INK_PIXELS_FOR_PARTIAL);
      const needsRecovery =
        !bestSingle ||
        !bestSingle.isUsable ||
        !bestSingleReliableOrientation ||
        hasUncapturedText;

      if (needsRecovery && Date.now() < deadlineAt - 150) {
        const recoveryAngles: OcrOrientationAngle[] =
          bestSingle && bestSingleReliableOrientation
            ? [bestSingle.angle]
            : candidates;

        // First try line-suppressed SINGLE_BLOCK if ruling lines interfered with table/box cells
        for (const angle of recoveryAngles) {
          const prepared = preparedByAngle.get(angle);
          if (prepared?.lineSuppressedPng) {
            evaluations.push(await runPass(angle, 'single_block', true));
          }
        }

        const bestAfterClean = selectBestOcrCandidate(evaluations);
        const stillNeedsSparse =
          !bestAfterClean ||
          !bestAfterClean.isUsable ||
          !shouldNarrowRecoveryOrientation(bestAfterClean) ||
          bestAfterClean.completenessUncertain === true ||
          (bestAfterClean.omittedTextRegionCount ?? 0) > 0;

        if (stillNeedsSparse && Date.now() < deadlineAt - 150) {
          await tesseractWorker.setParameters({
            tessedit_pageseg_mode: PSM.SPARSE_TEXT,
          });
          for (const angle of recoveryAngles) {
            evaluations.push(await runPass(angle, 'sparse_text', true));
          }
        }
      }

      return evaluations;
    })();

    abortPromise.catch(() => {});
    deadlinePromise.catch(() => {});
    recognizeCandidatesWork.catch(() => {});

    const evaluations = await Promise.race([
      recognizeCandidatesWork,
      deadlinePromise,
      abortPromise,
    ]);

    const best = selectBestOcrCandidate(evaluations);
    if (!best || !best.isUsable) {
      const anyNonEmpty = evaluations.some((item) => item.normalizedText.length > 0);
      if (!anyNonEmpty) {
        throw new ImageOcrError(
          'EMPTY_OCR_OUTPUT',
          'No readable text could be extracted from the uploaded image.',
          422,
        );
      }
      throw new ImageOcrError(
        'UNUSABLE_OCR_OUTPUT',
        'Extracted image text had insufficient confidence or legibility.',
        422,
      );
    }

    if (best.normalizedText.length > maxOutputChars) {
      throw new ImageOcrError(
        'OCR_OUTPUT_LIMIT_EXCEEDED',
        `Extracted OCR text exceeds the maximum allowed limit of ${maxOutputChars.toLocaleString('en-US')} characters.`,
        413,
      );
    }

    const completeness = assessExtractionCompleteness(best);

    return {
      text: best.normalizedText,
      languageMode: OCR_LANGUAGE_MODE,
      confidence: best.confidence,
      selectedOrientation: best.angle,
      orientationFallbackUsed:
        axisEstimate.axis === 'ambiguous' || best.angle !== 0,
      candidateAttempts: evaluations.length,
      durationMs: Math.max(0, Date.now() - startedAt),
      status: completeness.isComplete ? 'extracted' : 'partial',
      isComplete: completeness.isComplete,
      inkCoverageRatio: completeness.inkCoverageRatio,
      ...(completeness.warning
        ? {completenessWarning: completeness.warning}
        : {}),
      sourceType: detectedType,
      width: orientedWidth || projectionView.info.width,
      height: orientedHeight || projectionView.info.height,
    };
  } catch (err) {
    if (err instanceof ImageOcrError) {
      throw err;
    }
    if (options.signal?.aborted) {
      throw new ImageOcrError(
        'OCR_ABORTED',
        'Image OCR extraction was cancelled during processing.',
        400,
      );
    }
    throw new ImageOcrError(
      'INTERNAL_OCR_ERROR',
      'Unable to extract text from the uploaded image.',
      500,
    );
  } finally {
    if (timeoutTimer) {
      clearTimeout(timeoutTimer);
      timeoutTimer = null;
    }
    if (options.signal) {
      options.signal.removeEventListener('abort', onAbort);
    }
    await terminateTesseractWorkerDeterministically(tesseractWorker);
  }
}
