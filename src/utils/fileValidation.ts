import type {SupportedNoticeFileType} from '../types/notice';

export const MAX_NOTICE_FILE_BYTES = 10 * 1024 * 1024; // 10 MB

export const SUPPORTED_FILE_EXTENSIONS: readonly string[] = [
  '.pdf',
  '.jpg',
  '.jpeg',
  '.png',
  '.webp',
];

export const SUPPORTED_MIME_TYPES: readonly string[] = [
  'application/pdf',
  'image/jpeg',
  'image/png',
  'image/webp',
];

const EXTENSION_TO_TYPE: Record<string, SupportedNoticeFileType> = {
  '.pdf': 'pdf',
  '.jpg': 'jpeg',
  '.jpeg': 'jpeg',
  '.png': 'png',
  '.webp': 'webp',
};

const MIME_TO_TYPE: Record<string, SupportedNoticeFileType> = {
  'application/pdf': 'pdf',
  'image/jpeg': 'jpeg',
  'image/png': 'png',
  'image/webp': 'webp',
};

const TYPE_TO_LABEL: Record<SupportedNoticeFileType, string> = {
  pdf: 'PDF',
  jpeg: 'JPEG',
  png: 'PNG',
  webp: 'WEBP',
};

export const TYPE_TO_CANONICAL_MIME: Record<SupportedNoticeFileType, string> = {
  pdf: 'application/pdf',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
};

export function getCanonicalMimeType(
  fileType: SupportedNoticeFileType,
): string {
  return TYPE_TO_CANONICAL_MIME[fileType];
}

export interface FileValidationInput {
  name: string;
  size: number;
  mimeType: string;
}

export interface FileBytesValidationInput extends FileValidationInput {
  bytes: Uint8Array;
}

export interface FileValidationOptions {
  /**
   * Allows empty browser File.type only as a preliminary extension hint.
   * Callers using this option MUST still run validateNoticeFileBytes so a file
   * is never accepted without matching magic-byte signature verification.
   */
  allowEmptyMime?: boolean;
}

export interface FileValidationResult {
  valid: boolean;
  fileType?: SupportedNoticeFileType;
  mimeType?: string;
  error?: string;
}

export function getFileExtension(filename: string): string {
  const trimmed = filename.trim();
  const lastSlash = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'));
  const baseName = lastSlash >= 0 ? trimmed.slice(lastSlash + 1) : trimmed;
  const dotIndex = baseName.lastIndexOf('.');
  if (dotIndex <= 0 || dotIndex === baseName.length - 1) {
    return '';
  }
  return baseName.slice(dotIndex).toLowerCase();
}

/**
 * Leading magic-byte signature check.
 * Note for Task 1.3 structural validation: header magic bytes alone do not
 * verify document integrity; Task 1.3 OCR processing must add full PDF parsing,
 * real image decoding, complexity/timeout bounds, and no script execution.
 */
export function detectFileSignature(
  bytes: Uint8Array,
): SupportedNoticeFileType | null {
  if (bytes.length === 0) {
    return null;
  }

  // PDF: "%PDF-" (0x25 0x50 0x44 0x46 0x2D)
  if (
    bytes.length >= 5 &&
    bytes[0] === 0x25 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x44 &&
    bytes[3] === 0x46 &&
    bytes[4] === 0x2d
  ) {
    return 'pdf';
  }

  // PNG: 89 50 4E 47 0D 0A 1A 0A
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

  // JPEG: FF D8 FF (+ at least 1 more byte)
  if (
    bytes.length >= 4 &&
    bytes[0] === 0xff &&
    bytes[1] === 0xd8 &&
    bytes[2] === 0xff
  ) {
    return 'jpeg';
  }

  // WEBP: "RIFF" at 0..3 and "WEBP" at 8..11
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

export function validateNoticeFileMetadata(
  input: FileValidationInput,
  options: FileValidationOptions = {},
): FileValidationResult {
  if (!Number.isFinite(input.size) || input.size <= 0) {
    return {
      valid: false,
      error: 'The selected file is empty. Please choose a valid notice file.',
    };
  }

  if (input.size > MAX_NOTICE_FILE_BYTES) {
    return {
      valid: false,
      error: 'File exceeds the 10 MB maximum size limit.',
    };
  }

  const ext = getFileExtension(input.name);
  const extType = EXTENSION_TO_TYPE[ext];
  if (!extType) {
    return {
      valid: false,
      error:
        'Unsupported file type. Please choose a PDF, JPEG, PNG, or WEBP file.',
    };
  }

  const normalizedMime = input.mimeType.trim().toLowerCase();
  if (!normalizedMime) {
    if (options.allowEmptyMime) {
      return {
        valid: true,
        fileType: extType,
        mimeType: TYPE_TO_CANONICAL_MIME[extType],
      };
    }
    return {
      valid: false,
      error:
        'Unsupported or missing file MIME type. Allowed formats are PDF, JPEG, PNG, and WEBP.',
    };
  }

  const mimeTypeMatch = MIME_TO_TYPE[normalizedMime];
  if (!mimeTypeMatch) {
    return {
      valid: false,
      error:
        'Unsupported or missing file MIME type. Allowed formats are PDF, JPEG, PNG, and WEBP.',
    };
  }

  if (extType !== mimeTypeMatch) {
    return {
      valid: false,
      error: `File MIME type (${normalizedMime}) does not match the ${TYPE_TO_LABEL[extType]} file extension.`,
    };
  }

  return {
    valid: true,
    fileType: extType,
    mimeType: TYPE_TO_CANONICAL_MIME[extType],
  };
}

export function validateNoticeFileBytes(
  input: FileBytesValidationInput,
  options: FileValidationOptions = {},
): FileValidationResult {
  const metaCheck = validateNoticeFileMetadata(input, options);
  if (!metaCheck.valid || !metaCheck.fileType) {
    return metaCheck;
  }

  if (input.bytes.length === 0) {
    return {
      valid: false,
      error: 'The selected file is empty. Please choose a valid notice file.',
    };
  }

  if (input.bytes.length > MAX_NOTICE_FILE_BYTES) {
    return {
      valid: false,
      error: 'File exceeds the 10 MB maximum size limit.',
    };
  }

  const detected = detectFileSignature(input.bytes);
  if (!detected) {
    return {
      valid: false,
      error:
        'Invalid file signature. The file does not appear to be a valid PDF, JPEG, PNG, or WEBP document.',
    };
  }

  if (detected !== metaCheck.fileType) {
    return {
      valid: false,
      error: `File content (${TYPE_TO_LABEL[detected]}) does not match the claimed ${TYPE_TO_LABEL[metaCheck.fileType]} file format.`,
    };
  }

  return {
    valid: true,
    fileType: detected,
    mimeType: TYPE_TO_CANONICAL_MIME[detected],
  };
}
