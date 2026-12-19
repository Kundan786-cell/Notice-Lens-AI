import assert from 'node:assert/strict';
import test from 'node:test';
import {
  MAX_NOTICE_FILE_BYTES,
  detectFileSignature,
  getFileExtension,
  validateNoticeFileBytes,
  validateNoticeFileMetadata,
} from './fileValidation';

const PDF_BYTES = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37]);
const JPEG_BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
const PNG_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00,
]);
const WEBP_BYTES = new Uint8Array([
  0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50,
]);

test('getFileExtension extracts lowercase extensions safely', () => {
  assert.equal(getFileExtension('notice.PDF'), '.pdf');
  assert.equal(getFileExtension('C:\\fakepath\\trip.JPG'), '.jpg');
  assert.equal(getFileExtension('noext'), '');
  assert.equal(getFileExtension('.hidden'), '');
});

test('detectFileSignature identifies PDF, JPEG, PNG, and WEBP magic bytes', () => {
  assert.equal(detectFileSignature(PDF_BYTES), 'pdf');
  assert.equal(detectFileSignature(JPEG_BYTES), 'jpeg');
  assert.equal(detectFileSignature(PNG_BYTES), 'png');
  assert.equal(detectFileSignature(WEBP_BYTES), 'webp');
  assert.equal(detectFileSignature(new Uint8Array([0x47, 0x49, 0x46, 0x38])), null);
  assert.equal(detectFileSignature(new Uint8Array([])), null);
});

test('validateNoticeFileBytes accepts valid PDF, JPEG, PNG, and WEBP files', () => {
  assert.equal(
    validateNoticeFileBytes({
      name: 'circular.pdf',
      size: PDF_BYTES.length,
      mimeType: 'application/pdf',
      bytes: PDF_BYTES,
    }).valid,
    true,
  );
  assert.equal(
    validateNoticeFileBytes({
      name: 'photo.jpeg',
      size: JPEG_BYTES.length,
      mimeType: 'image/jpeg',
      bytes: JPEG_BYTES,
    }).valid,
    true,
  );
  assert.equal(
    validateNoticeFileBytes({
      name: 'scan.png',
      size: PNG_BYTES.length,
      mimeType: 'image/png',
      bytes: PNG_BYTES,
    }).valid,
    true,
  );
  assert.equal(
    validateNoticeFileBytes({
      name: 'handout.webp',
      size: WEBP_BYTES.length,
      mimeType: 'image/webp',
      bytes: WEBP_BYTES,
    }).valid,
    true,
  );
});

test('rejects unsupported extensions, empty files, and >10MB files', () => {
  assert.equal(
    validateNoticeFileMetadata({
      name: 'notes.txt',
      size: 128,
      mimeType: 'text/plain',
    }).valid,
    false,
  );
  assert.equal(
    validateNoticeFileMetadata({
      name: 'empty.pdf',
      size: 0,
      mimeType: 'application/pdf',
    }).valid,
    false,
  );
  assert.equal(
    validateNoticeFileMetadata({
      name: 'huge.pdf',
      size: MAX_NOTICE_FILE_BYTES + 1,
      mimeType: 'application/pdf',
    }).valid,
    false,
  );
});

test('rejects spoofed MIME types and invalid file signatures', () => {
  // PNG bytes claiming to be JPEG
  const spoofed = validateNoticeFileBytes({
    name: 'fake.jpg',
    size: PNG_BYTES.length,
    mimeType: 'image/jpeg',
    bytes: PNG_BYTES,
  });
  assert.equal(spoofed.valid, false);
  assert.match(spoofed.error ?? '', /does not match/i);

  // Arbitrary bytes claiming to be PDF
  const badSig = validateNoticeFileBytes({
    name: 'script.pdf',
    size: 16,
    mimeType: 'application/pdf',
    bytes: new Uint8Array([0x3c, 0x73, 0x63, 0x72, 0x69, 0x70, 0x74, 0x3e]),
  });
  assert.equal(badSig.valid, false);
  assert.match(badSig.error ?? '', /signature/i);
});

test('empty browser MIME uses extension hint only when verified by magic-byte signature', () => {
  // Backend default (allowEmptyMime=false) rejects empty MIME
  const strictEmpty = validateNoticeFileBytes({
    name: 'scan.webp',
    size: WEBP_BYTES.length,
    mimeType: '',
    bytes: WEBP_BYTES,
  });
  assert.equal(strictEmpty.valid, false);

  // Frontend hint mode (allowEmptyMime=true) accepts valid WEBP and derives canonical MIME
  const allowedEmpty = validateNoticeFileBytes(
    {
      name: 'scan.webp',
      size: WEBP_BYTES.length,
      mimeType: '',
      bytes: WEBP_BYTES,
    },
    {allowEmptyMime: true},
  );
  assert.equal(allowedEmpty.valid, true);
  assert.equal(allowedEmpty.fileType, 'webp');
  assert.equal(allowedEmpty.mimeType, 'image/webp');

  // Empty MIME NEVER accepts invalid signature based only on extension
  const invalidSigEmptyMime = validateNoticeFileBytes(
    {
      name: 'fake.pdf',
      size: 10,
      mimeType: '',
      bytes: new Uint8Array([0x3c, 0x68, 0x74, 0x6d, 0x6c, 0x3e]),
    },
    {allowEmptyMime: true},
  );
  assert.equal(invalidSigEmptyMime.valid, false);

  // Empty MIME still rejects signature mismatch (PNG bytes in .jpg)
  const mismatchEmptyMime = validateNoticeFileBytes(
    {
      name: 'spoof.jpg',
      size: PNG_BYTES.length,
      mimeType: '',
      bytes: PNG_BYTES,
    },
    {allowEmptyMime: true},
  );
  assert.equal(mismatchEmptyMime.valid, false);
});
