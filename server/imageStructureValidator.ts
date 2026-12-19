import sharp, {type Metadata, type SharpOptions} from 'sharp';
import type {SupportedNoticeFileType} from '../src/types/notice.ts';
import {
  MAX_IMAGE_HEIGHT,
  MAX_IMAGE_PIXELS,
  MAX_IMAGE_WIDTH,
  StructuralValidationError,
  type StructuralLimits,
  type StructuralValidationMetadata,
} from './validationErrors.ts';

export type SupportedImageFileType = Exclude<SupportedNoticeFileType, 'pdf'>;

function isPixelLimitError(err: unknown): boolean {
  return (
    err instanceof Error &&
    /exceeds pixel limit/i.test(err.message)
  );
}

/**
 * Validates image structural integrity and complexity using libvips/sharp.
 * Disables libvips caching and verifies full pixel decodability via .stats()
 * without returning large decoded pixel buffers to JavaScript memory.
 */
export async function validateImageStructure(
  bytes: Uint8Array,
  expectedType: SupportedImageFileType,
  limits: StructuralLimits = {},
): Promise<StructuralValidationMetadata> {
  const maxWidth = limits.maxImageWidth ?? MAX_IMAGE_WIDTH;
  const maxHeight = limits.maxImageHeight ?? MAX_IMAGE_HEIGHT;
  const maxPixels = limits.maxImagePixels ?? MAX_IMAGE_PIXELS;

  sharp.cache(false);
  sharp.concurrency(1);

  const input = Buffer.isBuffer(bytes)
    ? bytes
    : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  let metadata: Metadata;
  try {
    metadata = await sharp(input, {
      limitInputPixels: maxPixels,
      failOn: 'error',
    }).metadata();
  } catch (err) {
    if (isPixelLimitError(err)) {
      throw new StructuralValidationError(
        'PIXEL_LIMIT_EXCEEDED',
        `Image exceeds the maximum allowed limit of ${Math.round(maxPixels / 1_000_000)} megapixels.`,
        413,
      );
    }
    throw new StructuralValidationError(
      'MALFORMED_IMAGE',
      'The image file is corrupted, truncated, or cannot be decoded.',
      400,
    );
  }

  if (metadata.format !== expectedType) {
    throw new StructuralValidationError(
      'MALFORMED_IMAGE',
      'The image content format does not match a valid JPEG, PNG, or WEBP image.',
      400,
    );
  }

  const width = metadata.width;
  const height = metadata.height;
  if (
    typeof width !== 'number' ||
    typeof height !== 'number' ||
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width <= 0 ||
    height <= 0
  ) {
    throw new StructuralValidationError(
      'MALFORMED_IMAGE',
      'The image header contains invalid dimensions.',
      400,
    );
  }

  if (width > maxWidth || height > maxHeight) {
    throw new StructuralValidationError(
      'DIMENSION_LIMIT_EXCEEDED',
      `Image dimensions exceed the maximum allowed limit of ${maxWidth.toLocaleString('en-US')} × ${maxHeight.toLocaleString('en-US')} pixels.`,
      413,
    );
  }

  const frameCount =
    typeof metadata.pages === 'number' && Number.isInteger(metadata.pages) && metadata.pages > 1
      ? metadata.pages
      : 1;
  const totalPixels = width * height * frameCount;
  if (!Number.isFinite(totalPixels) || totalPixels > maxPixels) {
    throw new StructuralValidationError(
      'PIXEL_LIMIT_EXCEEDED',
      `Image exceeds the maximum allowed limit of ${Math.round(maxPixels / 1_000_000)} megapixels.`,
      413,
    );
  }

  try {
    const decodeOptions: SharpOptions = {
      limitInputPixels: maxPixels,
      failOn: 'error',
      ...(frameCount > 1 ? {pages: frameCount} : {}),
    };
    await sharp(input, decodeOptions).stats();
  } catch (err) {
    if (isPixelLimitError(err)) {
      throw new StructuralValidationError(
        'PIXEL_LIMIT_EXCEEDED',
        `Image exceeds the maximum allowed limit of ${Math.round(maxPixels / 1_000_000)} megapixels.`,
        413,
      );
    }
    throw new StructuralValidationError(
      'MALFORMED_IMAGE',
      'The image data is corrupted or truncated and cannot be decoded.',
      400,
    );
  }

  return {
    valid: true,
    fileType: expectedType,
    width,
    height,
  };
}
