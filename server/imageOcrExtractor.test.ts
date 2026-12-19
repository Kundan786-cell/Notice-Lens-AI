import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import sharp from 'sharp';
import {ImageOcrError} from './imageOcrErrors.ts';
import {extractImageText} from './imageOcrExtractor.ts';
import {extractNonLineInkMask} from './imageOcrScoring.ts';
import {ImageOcrService} from './imageOcrService.ts';
import {TempDocumentStore} from './tempDocumentStore.ts';
import {
  createOfflineTesseractWorker,
  prepareOfflineTrainedDataDir,
} from './tesseractOfflineLoader.ts';

let previousTmpDir: string | undefined;
let suiteTmpDir: string;

test.before(() => {
  previousTmpDir = process.env.TMPDIR;
  suiteTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'noticelens-ocr-suite-'));
  process.env.TMPDIR = suiteTmpDir;
});

test.after(() => {
  if (previousTmpDir === undefined) {
    delete process.env.TMPDIR;
  } else {
    process.env.TMPDIR = previousTmpDir;
  }
  fs.rmSync(suiteTmpDir, {recursive: true, force: true});
});

async function renderSyntheticNoticePng(
  lines: readonly string[],
  opts: {
    width?: number;
    height?: number;
    fontFamily?: string;
    fontSize?: number;
    lineHeight?: number;
  } = {},
): Promise<Buffer> {
  const width = opts.width ?? 1100;
  const lineHeight = opts.lineHeight ?? 58;
  const fontSize = opts.fontSize ?? 34;
  const height = opts.height ?? Math.max(400, 120 + lines.length * lineHeight);
  const fontFamily =
    opts.fontFamily ?? 'Noto Sans, DejaVu Sans, Noto Sans Devanagari, sans-serif';

  const body = lines
    .map((line, index) => {
      const safe = line
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
      const weight = index === 0 ? 'bold' : 'normal';
      return `<text x="60" y="${90 + index * lineHeight}" font-family="${fontFamily}" font-size="${fontSize}" font-weight="${weight}" fill="#111111">${safe}</text>`;
    })
    .join('\n');

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
    <rect width="100%" height="100%" fill="#ffffff"/>
    ${body}
  </svg>`;

  return sharp(Buffer.from(svg)).png().toBuffer();
}

async function renderBorderedNoticePng(
  mode: 'thick_vertical_borders' | 'rectangular_frame' | 'sparse_uneven',
): Promise<Buffer> {
  if (mode === 'thick_vertical_borders') {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1000" height="440">
      <rect width="100%" height="100%" fill="#ffffff"/>
      <rect x="24" y="20" width="24" height="400" fill="#111111"/>
      <rect x="952" y="20" width="24" height="400" fill="#111111"/>
      <text x="110" y="130" font-family="Noto Sans, DejaVu Sans, sans-serif" font-size="38" font-weight="bold" fill="#111111">GATE 4 CLOSED</text>
      <text x="110" y="210" font-family="Noto Sans, DejaVu Sans, sans-serif" font-size="34" fill="#111111">Date: 19 Dec 2026</text>
      <text x="110" y="290" font-family="Noto Sans, DejaVu Sans, sans-serif" font-size="34" fill="#111111">Use East Gate Entry</text>
    </svg>`;
    return sharp(Buffer.from(svg)).png().toBuffer();
  }

  if (mode === 'rectangular_frame') {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="960" height="460">
      <rect width="100%" height="100%" fill="#ffffff"/>
      <rect x="28" y="24" width="904" height="412" fill="none" stroke="#111111" stroke-width="18"/>
      <text x="90" y="140" font-family="Noto Sans, DejaVu Sans, sans-serif" font-size="38" font-weight="bold" fill="#111111">LIBRARY NOTICE</text>
      <text x="90" y="220" font-family="Noto Sans, DejaVu Sans, sans-serif" font-size="34" fill="#111111">Return Books by 23 Dec 2026</text>
      <text x="90" y="300" font-family="Noto Sans, DejaVu Sans, sans-serif" font-size="34" fill="#111111">Counter No. 05</text>
    </svg>`;
    return sharp(Buffer.from(svg)).png().toBuffer();
  }

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1100" height="620">
    <rect width="100%" height="100%" fill="#ffffff"/>
    <text x="64" y="95" font-family="Noto Sans, DejaVu Sans, sans-serif" font-size="34" font-weight="bold" fill="#111111">SPORTS TRIALS 2026</text>
    <text x="620" y="320" font-family="Noto Sans, DejaVu Sans, sans-serif" font-size="32" fill="#111111">Track Field B</text>
    <text x="140" y="540" font-family="Noto Sans, DejaVu Sans, sans-serif" font-size="32" fill="#111111">Time: 04:00 PM</text>
  </svg>`;
  return sharp(Buffer.from(svg)).png().toBuffer();
}

async function renderExamScheduleTablePng(): Promise<Buffer> {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1000" height="500">
    <rect width="100%" height="100%" fill="#ffffff"/>
    <text x="60" y="80" font-family="Noto Sans, DejaVu Sans, sans-serif" font-size="38" font-weight="bold" fill="#111111">EXAM SCHEDULE 2026</text>
    <rect x="60" y="120" width="840" height="300" fill="none" stroke="#111111" stroke-width="5"/>
    <line x1="60" y1="220" x2="900" y2="220" stroke="#111111" stroke-width="4"/>
    <line x1="60" y1="320" x2="900" y2="320" stroke="#111111" stroke-width="4"/>
    <line x1="340" y1="120" x2="340" y2="420" stroke="#111111" stroke-width="4"/>
    <line x1="620" y1="120" x2="620" y2="420" stroke="#111111" stroke-width="4"/>
    <text x="90" y="182" font-family="Noto Sans, DejaVu Sans, sans-serif" font-size="32" font-weight="bold" fill="#111111">Subject</text>
    <text x="370" y="182" font-family="Noto Sans, DejaVu Sans, sans-serif" font-size="32" font-weight="bold" fill="#111111">Date</text>
    <text x="650" y="182" font-family="Noto Sans, DejaVu Sans, sans-serif" font-size="32" font-weight="bold" fill="#111111">Room</text>
    <text x="90" y="282" font-family="Noto Sans, DejaVu Sans, sans-serif" font-size="32" fill="#111111">Maths</text>
    <text x="370" y="282" font-family="Noto Sans, DejaVu Sans, sans-serif" font-size="32" fill="#111111">12 Dec</text>
    <text x="650" y="282" font-family="Noto Sans, DejaVu Sans, sans-serif" font-size="32" fill="#111111">104</text>
    <text x="90" y="382" font-family="Noto Sans, DejaVu Sans, sans-serif" font-size="32" fill="#111111">Hindi</text>
    <text x="370" y="382" font-family="Noto Sans, DejaVu Sans, sans-serif" font-size="32" fill="#111111">15 Dec</text>
    <text x="650" y="382" font-family="Noto Sans, DejaVu Sans, sans-serif" font-size="32" fill="#111111">208</text>
  </svg>`;
  return sharp(Buffer.from(svg)).png().toBuffer();
}

async function renderPartialUnreadableNoticePng(): Promise<Buffer> {
  // Crisp readable top header + dense unreadable low-contrast/tiny scribbled cluster at bottom
  const dots: string[] = [];
  for (let row = 0; row < 4; row += 1) {
    const y = 300 + row * 48;
    for (let x = 70; x < 760; x += 18) {
      dots.push(
        `<circle cx="${x}" cy="${y + ((x / 18) % 2) * 8}" r="5" fill="#7a7a7a"/>`,
      );
    }
  }
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="900" height="540">
    <rect width="100%" height="100%" fill="#ffffff"/>
    <text x="60" y="95" font-family="Noto Sans, DejaVu Sans, sans-serif" font-size="38" font-weight="bold" fill="#111111">NOTICE: LAB SCHEDULE</text>
    <text x="60" y="165" font-family="Noto Sans, DejaVu Sans, sans-serif" font-size="34" fill="#111111">Room 204 at 11:00 AM</text>
    ${dots.join('\n')}
  </svg>`;
  return sharp(Buffer.from(svg)).png().toBuffer();
}

async function renderSmudgedUprightTablePng(): Promise<Buffer> {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="920" height="440">
    <rect width="100%" height="100%" fill="#ffffff"/>
    <rect x="48" y="48" width="820" height="300" fill="none" stroke="#111111" stroke-width="4"/>
    <line x1="48" y1="140" x2="868" y2="140" stroke="#111111" stroke-width="3"/>
    <line x1="48" y1="240" x2="868" y2="240" stroke="#111111" stroke-width="3"/>
    <line x1="460" y1="48" x2="460" y2="348" stroke="#111111" stroke-width="3"/>
    <text x="80" y="108" font-family="Noto Sans, DejaVu Sans, sans-serif" font-size="34" font-weight="bold" fill="#111111">Event</text>
    <text x="490" y="108" font-family="Noto Sans, DejaVu Sans, sans-serif" font-size="34" font-weight="bold" fill="#111111">Room</text>
    <text x="80" y="205" font-family="Noto Sans, DejaVu Sans, sans-serif" font-size="32" fill="#111111">Debate Finals</text>
    <rect x="485" y="182" width="320" height="22" fill="#3a3a3a" opacity="0.55"/>
    <circle cx="515" cy="193" r="14" fill="#222222" opacity="0.65"/>
    <circle cx="585" cy="193" r="14" fill="#222222" opacity="0.65"/>
    <circle cx="655" cy="193" r="14" fill="#222222" opacity="0.65"/>
    <text x="80" y="305" font-family="Noto Sans, DejaVu Sans, sans-serif" font-size="32" fill="#111111">Quiz Bowl</text>
    <text x="490" y="305" font-family="Noto Sans, DejaVu Sans, sans-serif" font-size="32" fill="#111111">Hall 302</text>
  </svg>`;
  return sharp(Buffer.from(svg)).png().toBuffer();
}

async function renderDashedBorderNoticePng(): Promise<Buffer> {
  const dashes: string[] = [];
  for (let x = 40; x <= 740; x += 34) {
    dashes.push(`<rect x="${x}" y="30" width="20" height="7" fill="#111111"/>`);
    dashes.push(`<rect x="${x}" y="310" width="20" height="7" fill="#111111"/>`);
  }
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="820" height="350">
    <rect width="100%" height="100%" fill="#ffffff"/>
    ${dashes.join('\n')}
    <text x="140" y="195" font-family="Noto Sans, DejaVu Sans, sans-serif" font-size="48" font-weight="bold" fill="#111111">HOLIDAY TOMORROW</text>
  </svg>`;
  return sharp(Buffer.from(svg)).png().toBuffer();
}

async function renderHeadingWithFaintFootnotePng(): Promise<Buffer> {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1100" height="680">
    <rect width="100%" height="100%" fill="#ffffff"/>
    <text x="60" y="120" font-family="Noto Sans, DejaVu Sans, sans-serif" font-size="68" font-weight="bold" fill="#111111">ANNUAL NOTICE</text>
    <text x="60" y="210" font-family="Noto Sans, DejaVu Sans, sans-serif" font-size="56" font-weight="bold" fill="#111111">MAIN AUDITORIUM</text>
    <text x="12" y="655" font-family="Noto Sans, DejaVu Sans, sans-serif" font-size="11" fill="#8c8c8c">Deadline: submit consent slips before 12:30 PM at Counter 09</text>
  </svg>`;
  return sharp(Buffer.from(svg)).png().toBuffer();
}

async function renderDecorativeConcentricNoticePng(): Promise<Buffer> {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="900" height="500">
    <rect width="100%" height="100%" fill="#ffffff"/>
    <text x="110" y="130" font-family="Noto Sans, DejaVu Sans, sans-serif" font-size="46" font-weight="bold" fill="#111111">HOLIDAY TOMORROW</text>
    <circle cx="450" cy="330" r="88" fill="none" stroke="#111111" stroke-width="8"/>
    <circle cx="450" cy="330" r="52" fill="none" stroke="#111111" stroke-width="8"/>
    <circle cx="450" cy="330" r="16" fill="#111111"/>
  </svg>`;
  return sharp(Buffer.from(svg)).png().toBuffer();
}

async function renderFramedHindiTablePng(): Promise<Buffer> {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1040" height="520">
    <rect width="100%" height="100%" fill="#ffffff"/>
    <rect x="40" y="30" width="960" height="450" fill="none" stroke="#111111" stroke-width="6"/>
    <text x="80" y="102" font-family="Noto Sans Devanagari, sans-serif" font-size="40" font-weight="bold" fill="#111111">सूर्योदय विद्यालय परीक्षा सारणी</text>
    <line x1="40" y1="140" x2="1000" y2="140" stroke="#111111" stroke-width="4"/>
    <line x1="40" y1="245" x2="1000" y2="245" stroke="#111111" stroke-width="4"/>
    <line x1="40" y1="355" x2="1000" y2="355" stroke="#111111" stroke-width="4"/>
    <line x1="500" y1="140" x2="500" y2="480" stroke="#111111" stroke-width="4"/>
    <text x="80" y="205" font-family="Noto Sans Devanagari, sans-serif" font-size="34" font-weight="bold" fill="#111111">विषय</text>
    <text x="540" y="205" font-family="Noto Sans Devanagari, sans-serif" font-size="34" font-weight="bold" fill="#111111">दिनांक</text>
    <text x="80" y="315" font-family="Noto Sans Devanagari, sans-serif" font-size="34" fill="#111111">गणित</text>
    <text x="540" y="315" font-family="Noto Sans Devanagari, sans-serif" font-size="34" fill="#111111">12 दिसंबर</text>
    <text x="80" y="430" font-family="Noto Sans Devanagari, sans-serif" font-size="34" fill="#111111">विज्ञान</text>
    <text x="540" y="430" font-family="Noto Sans Devanagari, sans-serif" font-size="34" fill="#111111">15 दिसंबर</text>
  </svg>`;
  return sharp(Buffer.from(svg)).png().toBuffer();
}

function getTempOcrDirCount(rootDir = suiteTmpDir): number {
  return fs
    .readdirSync(rootDir)
    .filter((name) => name.startsWith('noticelens-ocr-lang-')).length;
}

function getActiveMessagePortCount(): number {
  const getResources = (
    process as unknown as {getActiveResourcesInfo?: () => string[]}
  ).getActiveResourcesInfo;
  if (typeof getResources !== 'function') {
    return 0;
  }
  return getResources().filter((item) => item === 'MessagePort').length;
}

test('ImageOcrService extracts English, Hindi, and bilingual notices offline while keeping buffers unchanged and cleaning temp dirs', async () => {
  const service = new ImageOcrService({timeoutMs: 25_000});
  const beforePorts = getActiveMessagePortCount();
  const tempStore = new TempDocumentStore({ttlMs: 60_000, cleanupIntervalMs: 0});

  try {
    // 1. Upright English notice + TempDocumentStore + buffer immutability
    const englishPng = await renderSyntheticNoticePng([
      'OAKRIDGE PUBLIC SCHOOL',
      'NOTICE: ANNUAL SCIENCE FAIR',
      'Date: 14 December 2026',
      'Submit consent form No. 402 by 10 Dec 2026.',
      'Reporting time: 08:30 AM in Hall B.',
    ]);
    const originalCopy = Buffer.from(englishPng);
    const storedEnglish = tempStore.save({
      fileType: 'png',
      mimeType: 'image/png',
      buffer: englishPng,
      takeOwnership: false,
    });

    const englishResult = await service.extractFromTempStore(
      tempStore,
      storedEnglish.id,
    );
    assert.equal(englishResult.status, 'extracted');
    assert.equal(englishResult.isComplete, true);
    assert.ok(englishResult.inkCoverageRatio >= 0.8);
    assert.equal(englishResult.languageMode, 'eng+hin');
    assert.equal(englishResult.sourceType, 'png');
    assert.equal(englishResult.selectedOrientation, 0);
    assert.equal(englishResult.orientationFallbackUsed, false);
    assert.ok(englishResult.confidence >= 70);
    assert.ok(englishResult.durationMs >= 0);
    for (const token of [
      'OAKRIDGE PUBLIC SCHOOL',
      'ANNUAL SCIENCE FAIR',
      '14 December 2026',
      '402',
      '10 Dec 2026',
      '08:30 AM',
      'Hall B',
    ]) {
      assert.ok(
        englishResult.text.includes(token),
        `Expected English token ${JSON.stringify(token)} in ${JSON.stringify(englishResult.text)}`,
      );
    }
    assert.equal(Buffer.compare(englishPng, originalCopy), 0);
    assert.equal(
      Buffer.compare(tempStore.getInternal(storedEnglish.id)!.buffer, originalCopy),
      0,
    );

    // 2. Hindi Devanagari notice
    const hindiPng = await renderSyntheticNoticePng(
      [
        'सूर्योदय विद्यालय सूचना',
        'दिनांक: 15 दिसंबर 2026',
        'कक्षा 5 के सभी छात्र कल सुबह',
        '08:30 बजे सभागार में उपस्थित हों।',
      ],
      {fontFamily: 'Noto Sans Devanagari, sans-serif'},
    );
    const hindiResult = await service.extractFromBuffer(hindiPng, {
      expectedType: 'png',
    });
    assert.equal(hindiResult.status, 'extracted');
    assert.equal(hindiResult.isComplete, true);
    assert.equal(hindiResult.languageMode, 'eng+hin');
    for (const token of ['सूर्योदय', 'विद्यालय', 'सूचना', '15', '2026', 'कक्षा', '08:30', 'सभागार']) {
      assert.ok(
        hindiResult.text.includes(token),
        `Expected Hindi token ${JSON.stringify(token)} in ${JSON.stringify(hindiResult.text)}`,
      );
    }

    // 3. Bilingual WEBP notice
    const bilingualWebp = await sharp(
      await renderSyntheticNoticePng(
        [
          'RIVERDALE ACADEMY NOTICE',
          'Date: 20 Dec 2026',
          'विद्यालय समय: सुबह 08:00 बजे',
          'Bring ID Card No. 108',
        ],
        {fontFamily: 'Noto Sans, Noto Sans Devanagari, sans-serif'},
      ),
    )
      .webp({quality: 90})
      .toBuffer();

    const bilingualResult = await service.extractFromBuffer(bilingualWebp, {
      expectedType: 'webp',
    });
    assert.equal(bilingualResult.status, 'extracted');
    assert.equal(bilingualResult.isComplete, true);
    assert.equal(bilingualResult.sourceType, 'webp');
    for (const token of ['RIVERDALE ACADEMY NOTICE', '20 Dec 2026', 'विद्यालय', '08:00', '108']) {
      assert.ok(
        bilingualResult.text.includes(token),
        `Expected bilingual token ${JSON.stringify(token)} in ${JSON.stringify(bilingualResult.text)}`,
      );
    }

    assert.equal(service.getStats().active, 0);
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(getActiveMessagePortCount(), beforePorts);
    assert.equal(getTempOcrDirCount(), 0);
    assert.equal(fs.existsSync(path.resolve(process.cwd(), 'eng.traineddata')), false);
    assert.equal(fs.existsSync(path.resolve(process.cwd(), 'hin.traineddata')), false);
  } finally {
    await service.dispose();
    tempStore.dispose();
  }
});

test('ImageOcrService handles EXIF-oriented (with post-EXIF dimensions), 90/180/270-rotated without EXIF, low-res, and large images', async () => {
  const service = new ImageOcrService({timeoutMs: 30_000});

  try {
    const baseNotice = await renderSyntheticNoticePng([
      'MAPLEWOOD SCHOOL CIRCULAR',
      'Parent Meeting: 19 Dec 2026',
      'Reporting Time: 10:30 AM in Room 12',
    ]);
    const baseMeta = await sharp(baseNotice).metadata();

    // EXIF-oriented JPEG (raw pixels rotated 270 deg + EXIF tag 6 = 90 deg CW -> upright)
    const raw270Png = await sharp(baseNotice).rotate(270).png().toBuffer();
    const exifOrientedJpeg = await sharp(raw270Png)
      .withMetadata({orientation: 6})
      .jpeg({quality: 90})
      .toBuffer();
    const exifMeta = await sharp(exifOrientedJpeg).metadata();
    assert.equal(exifMeta.orientation, 6);

    const exifResult = await service.extractFromBuffer(exifOrientedJpeg, {
      expectedType: 'jpeg',
    });
    assert.equal(exifResult.status, 'extracted');
    assert.equal(exifResult.selectedOrientation, 0);
    assert.equal(exifResult.width, baseMeta.width);
    assert.equal(exifResult.height, baseMeta.height);
    for (const token of ['MAPLEWOOD SCHOOL CIRCULAR', '19 Dec 2026', '10:30 AM', 'Room 12']) {
      assert.ok(exifResult.text.includes(token));
    }

    // 90, 180, 270 rotated images WITHOUT EXIF metadata
    for (const deg of [90, 180, 270] as const) {
      const rotatedNoExif = await sharp(baseNotice).rotate(deg).png().toBuffer();
      const meta = await sharp(rotatedNoExif).metadata();
      assert.equal(meta.orientation, undefined);
      assert.equal(meta.exif, undefined);

      const res = await service.extractFromBuffer(rotatedNoExif, {
        expectedType: 'png',
      });
      assert.equal(res.status, 'extracted');
      assert.equal(res.orientationFallbackUsed, true);
      assert.equal((deg + res.selectedOrientation) % 360, 0);
      for (const token of ['MAPLEWOOD SCHOOL CIRCULAR', '19 Dec 2026', '10:30 AM', 'Room 12']) {
        assert.ok(res.text.includes(token));
      }
    }

    // Low-resolution JPEG (520px wide)
    const lowResJpeg = await sharp(
      await renderSyntheticNoticePng(
        ['GREENWOOD HIGH NOTICE', 'Exam Fee Due: 18 Nov 2026', 'Amount: Rs. 750'],
        {width: 900, height: 320, fontSize: 32},
      ),
    )
      .resize({width: 520})
      .jpeg({quality: 85})
      .toBuffer();
    const lowResResult = await service.extractFromBuffer(lowResJpeg, {
      expectedType: 'jpeg',
    });
    assert.equal(lowResResult.status, 'extracted');
    for (const token of ['GREENWOOD', '18 Nov 2026', '750']) {
      assert.ok(lowResResult.text.includes(token));
    }

    // Large JPEG within limits (3200x2200 -> downscaled to <= 2000px)
    const largeJpeg = await sharp(
      await renderSyntheticNoticePng(
        [
          'CENTRAL CONVENT SCHOOL',
          'Annual Day Rehearsal: 22 Dec 2026',
          'Venue: Main Auditorium at 09:15 AM',
        ],
        {width: 3200, height: 2200, fontSize: 88, lineHeight: 150},
      ),
    )
      .jpeg({quality: 85})
      .toBuffer();
    const largeResult = await service.extractFromBuffer(largeJpeg, {
      expectedType: 'jpeg',
    });
    assert.equal(largeResult.status, 'extracted');
    assert.equal(largeResult.width, 3200);
    assert.equal(largeResult.height, 2200);
    for (const token of ['CENTRAL CONVENT SCHOOL', '22 Dec 2026', '09:15 AM']) {
      assert.ok(largeResult.text.includes(token));
    }
  } finally {
    await service.dispose();
  }
});

test('ImageOcrService handles thick vertical borders, rectangular frames, sparse text, and complete/partial tables accurately', async () => {
  const service = new ImageOcrService({timeoutMs: 30_000});

  try {
    // 1. Thick vertical border bars (0 deg and 180 deg without EXIF)
    const thickBorders = await renderBorderedNoticePng('thick_vertical_borders');
    for (const deg of [0, 180] as const) {
      const input = deg === 0 ? thickBorders : await sharp(thickBorders).rotate(deg).png().toBuffer();
      const res = await service.extractFromBuffer(input, {expectedType: 'png'});
      assert.equal(res.status, 'extracted');
      assert.equal((deg + res.selectedOrientation) % 360, 0);
      for (const token of ['GATE 4 CLOSED', '19 Dec 2026', 'East Gate']) {
        assert.ok(res.text.includes(token), `Missing ${token} in ${res.text}`);
      }
    }

    // 2. Rectangular border frame (180 deg and 90 deg without EXIF)
    const rectFrame = await renderBorderedNoticePng('rectangular_frame');
    for (const deg of [180, 90] as const) {
      const input = await sharp(rectFrame).rotate(deg).png().toBuffer();
      const res = await service.extractFromBuffer(input, {expectedType: 'png'});
      assert.equal(res.status, 'extracted');
      assert.equal((deg + res.selectedOrientation) % 360, 0);
      for (const token of ['LIBRARY NOTICE', '23 Dec 2026', '05']) {
        assert.ok(res.text.includes(token), `Missing ${token} in ${res.text}`);
      }
    }

    // 3. Sparse / uneven margins layout
    const sparseNotice = await renderBorderedNoticePng('sparse_uneven');
    const sparseRes = await service.extractFromBuffer(sparseNotice, {expectedType: 'png'});
    assert.equal(sparseRes.status, 'extracted');
    for (const token of ['SPORTS TRIALS 2026', 'Track Field B', '04:00 PM']) {
      assert.ok(sparseRes.text.includes(token), `Missing ${token} in ${sparseRes.text}`);
    }

    // 4. Bordered table regression fixture: ALL cells must be extracted (0 deg and 90 deg)
    const tablePng = await renderExamScheduleTablePng();
    for (const deg of [0, 90] as const) {
      const input = deg === 0 ? tablePng : await sharp(tablePng).rotate(deg).png().toBuffer();
      const tableRes = await service.extractFromBuffer(input, {expectedType: 'png'});
      assert.equal(tableRes.status, 'extracted');
      assert.equal(tableRes.isComplete, true);
      assert.ok(tableRes.inkCoverageRatio >= 0.8);
      for (const cellToken of [
        'EXAM SCHEDULE 2026',
        'Subject',
        'Date',
        'Room',
        'Maths',
        '12 Dec',
        '104',
        'Hindi',
        '15 Dec',
        '208',
      ]) {
        assert.ok(
          tableRes.text.includes(cellToken),
          `Table extraction missed ${JSON.stringify(cellToken)} in ${JSON.stringify(tableRes.text)}`,
        );
      }
    }

    // 5. High-confidence incomplete cell drop under single_block MUST report 'partial' (not 'extracted')
    const partialSingleBlock = await service.extractFromBuffer(tablePng, {
      expectedType: 'png',
      psmMode: 'single_block',
    });
    assert.equal(partialSingleBlock.status, 'partial');
    assert.equal(partialSingleBlock.isComplete, false);
    assert.ok(partialSingleBlock.inkCoverageRatio < 0.8);
    assert.ok(partialSingleBlock.completenessWarning);
    assert.equal(partialSingleBlock.text.includes('Maths'), false);

    // 6. Auto mode genuine partial extraction: crisp header + unreadable lower ink reports 'partial' without fabricating
    const partialNoticePng = await renderPartialUnreadableNoticePng();
    const partialAuto = await service.extractFromBuffer(partialNoticePng, {
      expectedType: 'png',
    });
    assert.equal(partialAuto.status, 'partial');
    assert.equal(partialAuto.isComplete, false);
    assert.ok(partialAuto.completenessWarning);
    assert.ok(partialAuto.text.includes('NOTICE: LAB SCHEDULE'));
    assert.ok(partialAuto.text.includes('Room 204'));
    assert.equal(getTempOcrDirCount(), 0);
  } finally {
    await service.dispose();
  }
});

test('ImageOcrService rejects blank, corrupted, unsupported, and oversized-output inputs cleanly and terminates worker', async () => {
  const service = new ImageOcrService({timeoutMs: 20_000});
  const beforePorts = getActiveMessagePortCount();

  try {
    // Blank image -> EMPTY_OCR_OUTPUT (422)
    const blankPng = await sharp({
      create: {
        width: 600,
        height: 400,
        channels: 3,
        background: {r: 255, g: 255, b: 255},
      },
    })
      .png()
      .toBuffer();

    await assert.rejects(
      () => service.extractFromBuffer(blankPng),
      (err: unknown) =>
        err instanceof ImageOcrError &&
        err.code === 'EMPTY_OCR_OUTPUT' &&
        err.statusCode === 422,
    );

    // Corrupted PNG (valid header + truncated garbage) -> MALFORMED_IMAGE (400)
    const corruptedPng = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.from('corrupted-png-chunks'),
    ]);
    await assert.rejects(
      () => service.extractFromBuffer(corruptedPng),
      (err: unknown) =>
        err instanceof ImageOcrError &&
        err.code === 'MALFORMED_IMAGE' &&
        err.statusCode === 400,
    );

    // Unsupported input (PDF header & empty buffer) -> UNSUPPORTED_IMAGE_INPUT (400)
    await assert.rejects(
      () => service.extractFromBuffer(Buffer.from('%PDF-1.7\n')),
      (err: unknown) =>
        err instanceof ImageOcrError &&
        err.code === 'UNSUPPORTED_IMAGE_INPUT' &&
        err.statusCode === 400,
    );
    await assert.rejects(
      () => service.extractFromBuffer(Buffer.alloc(0)),
      (err: unknown) =>
        err instanceof ImageOcrError &&
        err.code === 'UNSUPPORTED_IMAGE_INPUT' &&
        err.statusCode === 400,
    );

    // Output text length limit enforcement -> OCR_OUTPUT_LIMIT_EXCEEDED (413)
    const samplePng = await renderSyntheticNoticePng([
      'OAKRIDGE PUBLIC SCHOOL NOTICE LINE ONE',
      'OAKRIDGE PUBLIC SCHOOL NOTICE LINE TWO',
      'SUBMIT FORM BY FRIDAY 12 DEC 2026',
    ]);
    await assert.rejects(
      () => service.extractFromBuffer(samplePng, {maxOutputChars: 100}),
      (err: unknown) =>
        err instanceof ImageOcrError &&
        err.code === 'OCR_OUTPUT_LIMIT_EXCEEDED' &&
        err.statusCode === 413,
    );

    // Non-existent document in TempDocumentStore -> DOCUMENT_NOT_FOUND (404)
    const tempStore = new TempDocumentStore({ttlMs: 5_000, cleanupIntervalMs: 0});
    try {
      await assert.rejects(
        () => service.extractFromTempStore(tempStore, 'doc_missing'),
        (err: unknown) =>
          err instanceof ImageOcrError &&
          err.code === 'DOCUMENT_NOT_FOUND' &&
          err.statusCode === 404,
      );
    } finally {
      tempStore.dispose();
    }

    assert.equal(service.getStats().active, 0);
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(getActiveMessagePortCount(), beforePorts);
    assert.equal(getTempOcrDirCount(), 0);
  } finally {
    await service.dispose();
  }
});

test('ImageOcrService cleans parent-managed temp language directories on real Tesseract init timeout, abort, dispose, and worker crash', async () => {
  const beforePorts = getActiveMessagePortCount();
  const samplePng = await renderSyntheticNoticePng([
    'TEMP CLEANUP REGRESSION NOTICE',
    'Date: 09 Jan 2027',
  ]);

  // 1. Timeout interrupting REAL Tesseract initialization inside outer worker + recovery check
  const service = new ImageOcrService({timeoutMs: 25_000});
  try {
    await assert.rejects(
      () => service.extractFromBuffer(samplePng, {timeoutMs: 550}),
      (err: unknown) =>
        err instanceof ImageOcrError &&
        err.code === 'OCR_TIMEOUT' &&
        err.statusCode === 413,
    );
    assert.equal(service.getStats().active, 0);
    assert.equal(getTempOcrDirCount(), 0);

    // 2. AbortController abort during REAL Tesseract initialization
    const abortController = new AbortController();
    const abortTimer = setTimeout(() => abortController.abort(), 500);
    try {
      await assert.rejects(
        () =>
          service.extractFromBuffer(samplePng, {
            signal: abortController.signal,
            timeoutMs: 25_000,
          }),
        (err: unknown) =>
          err instanceof ImageOcrError &&
          err.code === 'OCR_ABORTED' &&
          err.statusCode === 400,
      );
    } finally {
      clearTimeout(abortTimer);
    }
    assert.equal(service.getStats().active, 0);
    assert.equal(getTempOcrDirCount(), 0);

    // 3. Concurrent calls issued synchronously in the same tick cannot race past maxConcurrentJobs=1
    const [firstOutcome, secondOutcome] = await Promise.allSettled([
      service.extractFromBuffer(samplePng, {timeoutMs: 25_000}),
      service.extractFromBuffer(samplePng, {timeoutMs: 25_000}),
    ]);
    assert.equal(firstOutcome.status, 'fulfilled');
    assert.equal(secondOutcome.status, 'rejected');
    if (secondOutcome.status === 'rejected') {
      assert.ok(secondOutcome.reason instanceof ImageOcrError);
      assert.equal(secondOutcome.reason.code, 'OCR_CAPACITY_UNAVAILABLE');
      assert.equal(secondOutcome.reason.statusCode, 503);
    }
    assert.equal(service.getStats().active, 0);
    assert.equal(getTempOcrDirCount(), 0);
  } finally {
    await service.dispose();
  }

  // 4. service.dispose() during REAL Tesseract initialization
  const disposableService = new ImageOcrService({timeoutMs: 25_000});
  const pendingJob = disposableService.extractFromBuffer(samplePng);
  await new Promise((r) => setTimeout(r, 450));
  const [, disposeResult] = await Promise.all([
    assert.rejects(
      () => pendingJob,
      (err: unknown) =>
        err instanceof ImageOcrError &&
        err.code === 'OCR_SERVICE_DISPOSED' &&
        err.statusCode === 503,
    ),
    disposableService.dispose(),
  ]);
  void disposeResult;
  assert.equal(disposableService.getStats().active, 0);
  assert.equal(getTempOcrDirCount(), 0);

  // 5. Outer worker sudden crash cleans parent-managed temp dir immediately
  const crashingWorkerUrl = new URL(
    `data:text/javascript,${encodeURIComponent(
      `import { parentPort } from 'node:worker_threads';
       parentPort.on('message', () => {
         process.exit(17);
       });`,
    )}`,
  );
  const crashService = new ImageOcrService({
    timeoutMs: 5_000,
    workerScriptUrl: crashingWorkerUrl,
  });
  try {
    await assert.rejects(
      () => crashService.extractFromBuffer(samplePng),
      (err: unknown) =>
        err instanceof ImageOcrError &&
        err.code === 'INTERNAL_OCR_ERROR' &&
        err.statusCode === 500,
    );
    assert.equal(crashService.getStats().active, 0);
    assert.equal(getTempOcrDirCount(), 0);
  } finally {
    await crashService.dispose();
  }

  // 6. Direct extractImageText() abort during init cleans temp dir and closes MessagePorts immediately (0ms sleep)
  const directAbort = new AbortController();
  const directTimer = setTimeout(() => directAbort.abort(), 200);
  try {
    await assert.rejects(
      () =>
        extractImageText(samplePng, {
          signal: directAbort.signal,
          timeoutMs: 20_000,
        }),
      (err: unknown) =>
        err instanceof ImageOcrError &&
        err.code === 'OCR_ABORTED' &&
        err.statusCode === 400,
    );
  } finally {
    clearTimeout(directTimer);
  }
  assert.equal(getTempOcrDirCount(), 0);
  assert.equal(getActiveMessagePortCount(), beforePorts);
});

test('ImageOcrService enforces concurrency=1, terminates stalled workers on timeout, and performs zero network requests', async () => {
  const beforePorts = getActiveMessagePortCount();

  // 1. Stalled worker timeout termination + concurrency=1 rejection
  const stalledWorkerUrl = new URL(
    `data:text/javascript,${encodeURIComponent(
      `import { parentPort } from 'node:worker_threads';
       parentPort.on('message', () => {
         while (true) {}
       });`,
    )}`,
  );

  const stalledService = new ImageOcrService({
    timeoutMs: 120,
    workerScriptUrl: stalledWorkerUrl,
  });

  try {
    const firstJob = stalledService.extractFromBuffer(
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]),
    );
    assert.equal(stalledService.getStats().active, 1);
    assert.equal(stalledService.getStats().maxConcurrent, 1);

    // Concurrent second call must fail immediately with 503 OCR_CAPACITY_UNAVAILABLE
    await assert.rejects(
      () =>
        stalledService.extractFromBuffer(
          Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]),
        ),
      (err: unknown) =>
        err instanceof ImageOcrError &&
        err.code === 'OCR_CAPACITY_UNAVAILABLE' &&
        err.statusCode === 503,
    );

    const startedAt = Date.now();
    await assert.rejects(
      () => firstJob,
      (err: unknown) =>
        err instanceof ImageOcrError &&
        err.code === 'OCR_TIMEOUT' &&
        err.statusCode === 413,
    );
    assert.ok(Date.now() - startedAt < 2_000);
    assert.equal(stalledService.getStats().active, 0);
    assert.equal(getTempOcrDirCount(), 0);
  } finally {
    await stalledService.dispose();
  }

  // 2. Temporary symlink cleanup on prepareOfflineTrainedDataDir failure & extractImageText with fetch blocked
  const origFetch = globalThis.fetch;
  globalThis.fetch = (() => {
    throw new Error('NETWORK_ACCESS_FORBIDDEN');
  }) as typeof fetch;

  try {
    const noticePng = await renderSyntheticNoticePng([
      'OFFLINE SCHOOL NOTICE',
      'Date: 09 Jan 2027',
    ]);
    const offlineResult = await extractImageText(noticePng, {
      expectedType: 'png',
      timeoutMs: 20_000,
    });
    assert.equal(offlineResult.status, 'extracted');
    assert.ok(offlineResult.text.includes('OFFLINE SCHOOL NOTICE'));
    assert.ok(offlineResult.text.includes('09 Jan 2027'));

    // Verify prepareOfflineTrainedDataDir rejects missing files cleanly without leaving temp dirs
    await assert.rejects(
      () =>
        prepareOfflineTrainedDataDir({
          engGzPath: '/nonexistent/eng.traineddata.gz',
          hinGzPath: '/nonexistent/hin.traineddata.gz',
        }),
      (err: unknown) =>
        err instanceof ImageOcrError && err.code === 'OCR_LANGUAGE_DATA_ERROR',
    );
  } finally {
    globalThis.fetch = origFetch;
  }

  await new Promise((r) => setTimeout(r, 50));
  assert.equal(getActiveMessagePortCount(), beforePorts);
  assert.equal(getTempOcrDirCount(), 0);
});

test('Task 1.4C.2D regressions: upright recovery lock-in, small/faint omitted text vs decorations, and Devanagari shirorekha preservation', async () => {
  const service = new ImageOcrService({timeoutMs: 30_000});

  try {
    // Fix A: Noisy/smudged upright table must NOT lock into a 180-degree hallucination
    const smudgedTablePng = await renderSmudgedUprightTablePng();
    const smudgedRes = await service.extractFromBuffer(smudgedTablePng, {
      expectedType: 'png',
    });
    assert.equal(smudgedRes.selectedOrientation, 0);
    for (const token of ['Event', 'Room', 'Debate Finals', 'Quiz Bowl', 'Hall 302']) {
      assert.ok(
        smudgedRes.text.includes(token),
        `Missing ${JSON.stringify(token)} in ${JSON.stringify(smudgedRes.text)}`,
      );
    }

    // Fix A + B: Dashed-border upright notice keeps 0 deg and treats elongated dashed border as non-text
    const dashedPng = await renderDashedBorderNoticePng();
    const dashedRes = await service.extractFromBuffer(dashedPng, {
      expectedType: 'png',
    });
    assert.equal(dashedRes.selectedOrientation, 0);
    assert.equal(dashedRes.status, 'extracted');
    assert.equal(dashedRes.isComplete, true);
    assert.ok(dashedRes.text.includes('HOLIDAY TOMORROW'));

    // Fix B: Large heading + small faint edge footnote -> 'partial' even with high overall ink ratio
    const faintFootnotePng = await renderHeadingWithFaintFootnotePng();
    const faintRes = await service.extractFromBuffer(faintFootnotePng, {
      expectedType: 'png',
    });
    assert.equal(faintRes.status, 'partial');
    assert.equal(faintRes.isComplete, false);
    assert.ok(faintRes.completenessWarning);
    assert.ok(faintRes.text.includes('ANNUAL NOTICE'));

    // Fix B: Decorative concentric circles alongside extracted text -> 'extracted'
    const concentricPng = await renderDecorativeConcentricNoticePng();
    const concentricRes = await service.extractFromBuffer(concentricPng, {
      expectedType: 'png',
    });
    assert.equal(concentricRes.status, 'extracted');
    assert.equal(concentricRes.isComplete, true);
    assert.equal(concentricRes.selectedOrientation, 0);
    assert.ok(concentricRes.text.includes('HOLIDAY TOMORROW'));

    // Fix B: Small readable text near page edge (x=4) stays 'extracted' when recognized
    const edgeTextSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="900" height="320">
      <rect width="100%" height="100%" fill="#ffffff"/>
      <text x="4" y="95" font-family="Noto Sans, DejaVu Sans, sans-serif" font-size="24" font-weight="bold" fill="#111111">URGENT CIRCULAR: GATE 2 OPEN</text>
      <text x="4" y="160" font-family="Noto Sans, DejaVu Sans, sans-serif" font-size="22" fill="#111111">Date: 19 Dec 2026</text>
    </svg>`;
    const edgePng = await sharp(Buffer.from(edgeTextSvg)).png().toBuffer();
    const edgeRes = await service.extractFromBuffer(edgePng, {expectedType: 'png'});
    assert.equal(edgeRes.status, 'extracted');
    assert.equal(edgeRes.isComplete, true);
    assert.ok(edgeRes.text.includes('URGENT CIRCULAR'));

    // Fix C: Borderless pure-Hindi notice with long shirorekha keeps 0 ruling-line clips
    const borderlessHindiPng = await renderSyntheticNoticePng(
      ['प्रधानाचार्यानुमोदितसूचना', 'महाविद्यालयवार्षिकोत्सव:'],
      {width: 1150, height: 340, fontFamily: 'Noto Sans Devanagari, sans-serif', fontSize: 42},
    );
    const hindiGray = await sharp(borderlessHindiPng)
      .grayscale()
      .normalize()
      .raw()
      .toBuffer({resolveWithObject: true});
    const hindiMask = extractNonLineInkMask(
      hindiGray.data,
      hindiGray.info.width,
      hindiGray.info.height,
    );
    assert.equal(hindiMask.hasRulingLines, false);
    assert.equal(hindiMask.nonLineInkCount, hindiMask.rawInkCount);

    const borderlessHindiRes = await service.extractFromBuffer(borderlessHindiPng, {
      expectedType: 'png',
    });
    assert.equal(borderlessHindiRes.status, 'extracted');
    assert.equal(borderlessHindiRes.isComplete, true);
    assert.ok(borderlessHindiRes.text.includes('प्रधानाचार्यानुमोदितसूचना'));
    assert.ok(borderlessHindiRes.text.includes('महाविद्यालयवार्षिकोत्सव'));

    // Fix C: Framed Hindi ruled table triggering recovery preserves exact Devanagari text
    const framedHindiTablePng = await renderFramedHindiTablePng();
    const framedHindiRes = await service.extractFromBuffer(framedHindiTablePng, {
      expectedType: 'png',
    });
    assert.equal(framedHindiRes.status, 'extracted');
    assert.equal(framedHindiRes.isComplete, true);
    assert.ok(framedHindiRes.candidateAttempts >= 3);
    for (const token of [
      'सूर्योदय',
      'विद्यालय',
      'परीक्षा',
      'गणित',
      '12 दिसंबर',
      'विज्ञान',
      '15 दिसंबर',
    ]) {
      assert.ok(
        framedHindiRes.text.includes(token),
        `Missing Hindi table token ${JSON.stringify(token)} in ${JSON.stringify(framedHindiRes.text)}`,
      );
    }
    assert.equal(getTempOcrDirCount(), 0);
  } finally {
    await service.dispose();
  }
});

test('Fix D: direct aborts and late worker initialization terminate deterministically with zero sleep and zero leaked ports', async () => {
  const beforePorts = getActiveMessagePortCount();
  const tablePng = await renderFramedHindiTablePng();

  // 1. Direct extractImageText() abort during recognition (1500ms) -> 0ms port delta check
  const recAbort = new AbortController();
  const recTimer = setTimeout(() => recAbort.abort(), 1_500);
  try {
    await assert.rejects(
      () =>
        extractImageText(tablePng, {
          expectedType: 'png',
          signal: recAbort.signal,
          timeoutMs: 25_000,
        }),
      (err: unknown) =>
        err instanceof ImageOcrError &&
        err.code === 'OCR_ABORTED' &&
        err.statusCode === 400,
    );
  } finally {
    clearTimeout(recTimer);
  }
  assert.equal(getTempOcrDirCount(), 0);
  assert.equal(getActiveMessagePortCount(), beforePorts);

  // 2. Synchronous 0ms service.dispose() during prepareOfflineTrainedDataDir() + concurrent capacity rejection
  const samplePng = await renderSyntheticNoticePng([
    'SYNC DISPOSE NOTICE',
    'Date: 09 Jan 2027',
  ]);
  const disposeService = new ImageOcrService({timeoutMs: 20_000});
  const pending = disposeService.extractFromBuffer(samplePng, {expectedType: 'png'});
  await assert.rejects(
    () => disposeService.extractFromBuffer(samplePng, {expectedType: 'png'}),
    (err: unknown) =>
      err instanceof ImageOcrError &&
      err.code === 'OCR_CAPACITY_UNAVAILABLE' &&
      err.statusCode === 503,
  );
  await Promise.all([
    assert.rejects(
      () => pending,
      (err: unknown) =>
        err instanceof ImageOcrError &&
        err.code === 'OCR_SERVICE_DISPOSED' &&
        err.statusCode === 503,
    ),
    disposeService.dispose(),
  ]);
  assert.equal(disposeService.getStats().active, 0);
  assert.equal(getTempOcrDirCount(), 0);
  assert.equal(getActiveMessagePortCount(), beforePorts);

  // 3. Mock late-resolving workerFactory after abort (with repeated abort calls) awaits terminate() + exit before rejecting
  let lateTerminateCalled = false;
  let lateExitEmitted = false;
  const abortController = new AbortController();
  const lateAbortPromise = createOfflineTesseractWorker({
    signal: abortController.signal,
    initTimeoutMs: 5_000,
    workerFactory: (() =>
      new Promise((resolve) => {
        setTimeout(() => {
          const fakeRawWorker = new EventEmitter() as EventEmitter & {
            exitCode: number | null;
          };
          fakeRawWorker.exitCode = null;
          resolve({
            worker: fakeRawWorker,
            terminate: async () => {
              lateTerminateCalled = true;
              setTimeout(() => {
                fakeRawWorker.exitCode = 0;
                lateExitEmitted = true;
                fakeRawWorker.emit('exit', 0);
              }, 20);
              return {jobId: 'mock', data: undefined};
            },
          } as unknown as Awaited<ReturnType<typeof createOfflineTesseractWorker>>);
        }, 40);
      })) as unknown as NonNullable<
      Parameters<typeof createOfflineTesseractWorker>[0]
    >['workerFactory'],
  });
  setTimeout(() => {
    abortController.abort();
    abortController.abort();
  }, 15);
  await assert.rejects(
    () => lateAbortPromise,
    (err: unknown) =>
      err instanceof ImageOcrError && err.code === 'OCR_ABORTED' && err.statusCode === 400,
  );
  assert.equal(lateTerminateCalled, true);
  assert.equal(lateExitEmitted, true);
  assert.equal(getTempOcrDirCount(), 0);

  // 4. Mock late-resolving workerFactory after timeout awaits terminate() + exit before rejecting
  let timeoutTerminateCalled = false;
  let timeoutExitEmitted = false;
  const lateTimeoutPromise = createOfflineTesseractWorker({
    initTimeoutMs: 20,
    workerFactory: (() =>
      new Promise((resolve) => {
        setTimeout(() => {
          const fakeRawWorker = new EventEmitter() as EventEmitter & {
            exitCode: number | null;
          };
          fakeRawWorker.exitCode = null;
          resolve({
            worker: fakeRawWorker,
            terminate: async () => {
              timeoutTerminateCalled = true;
              setTimeout(() => {
                fakeRawWorker.exitCode = 0;
                timeoutExitEmitted = true;
                fakeRawWorker.emit('exit', 0);
              }, 15);
              return {jobId: 'mock', data: undefined};
            },
          } as unknown as Awaited<ReturnType<typeof createOfflineTesseractWorker>>);
        }, 35);
      })) as unknown as NonNullable<
      Parameters<typeof createOfflineTesseractWorker>[0]
    >['workerFactory'],
  });
  await assert.rejects(
    () => lateTimeoutPromise,
    (err: unknown) =>
      err instanceof ImageOcrError && err.code === 'OCR_TIMEOUT' && err.statusCode === 413,
  );
  assert.equal(timeoutTerminateCalled, true);
  assert.equal(timeoutExitEmitted, true);
  assert.equal(getTempOcrDirCount(), 0);

  // 5. Never-resolving workerFactory with errorHandler settles via bounded guard without hanging
  const errorSettledStarted = Date.now();
  await assert.rejects(
    () =>
      createOfflineTesseractWorker({
        initTimeoutMs: 2_000,
        workerFactory: ((_langs, _oem, opts) => {
          setTimeout(() => opts?.errorHandler?.(new Error('INIT_BROKEN')), 15);
          return new Promise(() => {});
        }) as NonNullable<Parameters<typeof createOfflineTesseractWorker>[0]>['workerFactory'],
      }),
    (err: unknown) =>
      err instanceof ImageOcrError &&
      err.code === 'OCR_LANGUAGE_DATA_ERROR' &&
      err.statusCode === 500,
  );
  assert.ok(Date.now() - errorSettledStarted < 1_000);
  assert.equal(getTempOcrDirCount(), 0);
  assert.equal(getActiveMessagePortCount(), beforePorts);
});

test('Task 1.4C.2F lifecycle boundaries: late init termination awaits real exit past initCleanupGraceMs, bounds un-settled init, and synchronizes concurrent dispose()', async () => {
  const beforePorts = getActiveMessagePortCount();

  // Helper to simulate mock worker init + exit timing
  const createDelayedMockFactory = (initDelayMs: number, exitDelayMs: number) => {
    const state = {
      terminated: false,
      exited: false,
      exitAt: 0,
    };
    const factory = (() =>
      new Promise((resolve) => {
        const t = setTimeout(() => {
          const fakeRawWorker = new EventEmitter() as EventEmitter & {
            exitCode: number | null;
          };
          fakeRawWorker.exitCode = null;
          resolve({
            worker: fakeRawWorker,
            terminate: async () => {
              state.terminated = true;
              setTimeout(() => {
                fakeRawWorker.exitCode = 0;
                state.exited = true;
                state.exitAt = Date.now();
                fakeRawWorker.emit('exit', 0);
              }, exitDelayMs);
              return {jobId: 'mock', data: undefined};
            },
          } as unknown as Awaited<ReturnType<typeof createOfflineTesseractWorker>>);
        }, initDelayMs);
        void t;
      })) as unknown as NonNullable<
      Parameters<typeof createOfflineTesseractWorker>[0]
    >['workerFactory'];
    return {state, factory};
  };

  // 1. Exact audit boundary scenario: 40ms init + 10ms abort + 25ms exit with initCleanupGraceMs=50
  // Previously settled prematurely at 50ms with exited=false; must now await actual worker exit.
  {
    const {state, factory} = createDelayedMockFactory(40, 25);
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 10);
    await assert.rejects(
      () =>
        createOfflineTesseractWorker({
          signal: ac.signal,
          initTimeoutMs: 5_000,
          initCleanupGraceMs: 50,
          workerExitTimeoutMs: 500,
          workerFactory: factory,
        }),
      (err: unknown) =>
        err instanceof ImageOcrError && err.code === 'OCR_ABORTED',
    );
    assert.equal(state.terminated, true);
    assert.equal(state.exited, true);
    assert.equal(getTempOcrDirCount(), 0);
  }

  // 2. Init settles just BEFORE initCleanupGraceMs (55ms < 80ms) with slow CPU-contended exit (120ms)
  // Phase 2 must wait the full 120ms for 'exit' rather than cutting off at 80ms.
  {
    const {state, factory} = createDelayedMockFactory(55, 120);
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 15);
    await assert.rejects(
      () =>
        createOfflineTesseractWorker({
          signal: ac.signal,
          initTimeoutMs: 5_000,
          initCleanupGraceMs: 80,
          workerExitTimeoutMs: 1_000,
          workerFactory: factory,
        }),
      (err: unknown) =>
        err instanceof ImageOcrError && err.code === 'OCR_ABORTED',
    );
    assert.equal(state.terminated, true);
    assert.equal(state.exited, true);
    assert.equal(getTempOcrDirCount(), 0);
  }

  // 3. Init settles AFTER initCleanupGraceMs (90ms > 35ms): rejects boundedly at ~35ms, cleans temp dir,
  // and background continuation still terminates and awaits late worker exit.
  {
    const {state, factory} = createDelayedMockFactory(90, 20);
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 10);
    const started = Date.now();
    await assert.rejects(
      () =>
        createOfflineTesseractWorker({
          signal: ac.signal,
          initTimeoutMs: 5_000,
          initCleanupGraceMs: 35,
          workerExitTimeoutMs: 500,
          workerFactory: factory,
        }),
      (err: unknown) =>
        err instanceof ImageOcrError && err.code === 'OCR_ABORTED',
    );
    assert.ok(Date.now() - started < 85);
    assert.equal(getTempOcrDirCount(), 0);
    // Allow late worker factory resolution (90ms) + exit (20ms) to finish
    await new Promise((r) => setTimeout(r, 140));
    assert.equal(state.terminated, true);
    assert.equal(state.exited, true);
    assert.equal(getTempOcrDirCount(), 0);
  }

  // 4. Init timeout (20ms) with late worker (35ms) and delayed exit (45ms) awaits real exit
  {
    const {state, factory} = createDelayedMockFactory(35, 45);
    await assert.rejects(
      () =>
        createOfflineTesseractWorker({
          initTimeoutMs: 20,
          initCleanupGraceMs: 80,
          workerExitTimeoutMs: 500,
          workerFactory: factory,
        }),
      (err: unknown) =>
        err instanceof ImageOcrError && err.code === 'OCR_TIMEOUT',
    );
    assert.equal(state.terminated, true);
    assert.equal(state.exited, true);
    assert.equal(getTempOcrDirCount(), 0);
  }

  // 5. Concurrent ImageOcrService.dispose() calls during real Tesseract init await the same cleanup
  {
    const samplePng = await renderSyntheticNoticePng([
      'CONCURRENT DISPOSE CHECK',
      'Date: 20 Jan 2027',
    ]);
    const service = new ImageOcrService({timeoutMs: 25_000});
    const jobPromise = service.extractFromBuffer(samplePng, {expectedType: 'png'});
    await new Promise((r) => setTimeout(r, 350));
    const d1 = service.dispose();
    const d2 = service.dispose();
    assert.strictEqual(d1, d2);
    await Promise.all([
      assert.rejects(
        () => jobPromise,
        (err: unknown) =>
          err instanceof ImageOcrError && err.code === 'OCR_SERVICE_DISPOSED',
      ),
      d1,
      d2,
    ]);
    assert.equal(service.getStats().active, 0);
    assert.equal(getTempOcrDirCount(), 0);
    assert.equal(getActiveMessagePortCount(), beforePorts);
  }
});

test('Task 1.4C.2F completeness boundaries: isolated 2-char codes vs punctuation/logos/noise and dotted backgrounds vs text-over-dots', async () => {
  const service = new ImageOcrService({timeoutMs: 30_000});

  try {
    // 1. Notice with faint small 2-char corner code ("B2"): must NOT falsely report extracted if B2 is omitted
    const faintCornerCodeSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="960" height="520">
      <rect width="100%" height="100%" fill="#ffffff"/>
      <text x="60" y="110" font-family="Noto Sans, DejaVu Sans, sans-serif" font-size="48" font-weight="bold" fill="#111111">ANNUAL EXAM SCHEDULE</text>
      <text x="60" y="185" font-family="Noto Sans, DejaVu Sans, sans-serif" font-size="34" fill="#111111">Reporting Time: 09:00 AM</text>
      <text x="865" y="492" font-family="Noto Sans, DejaVu Sans, sans-serif" font-size="11" fill="#828282">B2</text>
    </svg>`;
    const faintCornerPng = await sharp(Buffer.from(faintCornerCodeSvg)).png().toBuffer();
    const faintCornerRes = await service.extractFromBuffer(faintCornerPng, {expectedType: 'png'});
    assert.ok(faintCornerRes.text.includes('ANNUAL EXAM SCHEDULE'));
    if (!faintCornerRes.text.includes('B2')) {
      assert.equal(faintCornerRes.status, 'partial');
      assert.equal(faintCornerRes.isComplete, false);
      assert.ok(faintCornerRes.completenessWarning);
    } else {
      assert.equal(faintCornerRes.status, 'extracted');
      assert.equal(faintCornerRes.isComplete, true);
    }

    // 2. Notice with clear 2-char & 3-char codes ("A1", "99B") + small table cell code
    const clearShortCodesSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="960" height="440">
      <rect width="100%" height="100%" fill="#ffffff"/>
      <text x="60" y="100" font-family="Noto Sans, DejaVu Sans, sans-serif" font-size="40" font-weight="bold" fill="#111111">HALL NOTICE A1</text>
      <text x="60" y="175" font-family="Noto Sans, DejaVu Sans, sans-serif" font-size="34" fill="#111111">Room Code: 99B</text>
      <text x="810" y="395" font-family="Noto Sans, DejaVu Sans, sans-serif" font-size="24" fill="#111111">R3</text>
    </svg>`;
    const clearShortPng = await sharp(Buffer.from(clearShortCodesSvg)).png().toBuffer();
    const clearShortRes = await service.extractFromBuffer(clearShortPng, {expectedType: 'png'});
    assert.ok(clearShortRes.text.includes('HALL NOTICE A1'));
    assert.ok(clearShortRes.text.includes('99B'));
    if (!clearShortRes.text.includes('R3')) {
      assert.equal(clearShortRes.status, 'partial');
      assert.equal(clearShortRes.isComplete, false);
    } else {
      assert.equal(clearShortRes.status, 'extracted');
      assert.equal(clearShortRes.isComplete, true);
    }

    // 3. Notice with isolated decorative logo, standalone punctuation (! ? : .), and tiny speckle noise -> extracted
    const decorAndPunctSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="920" height="440">
      <rect width="100%" height="100%" fill="#ffffff"/>
      <text x="60" y="120" font-family="Noto Sans, DejaVu Sans, sans-serif" font-size="42" font-weight="bold" fill="#111111">SCIENCE FAIR TODAY</text>
      <text x="60" y="195" font-family="Noto Sans, DejaVu Sans, sans-serif" font-size="32" fill="#111111">Venue: Hall C</text>
      <text x="80" y="345" font-family="Noto Sans, DejaVu Sans, sans-serif" font-size="14" fill="#222222">!</text>
      <text x="165" y="345" font-family="Noto Sans, DejaVu Sans, sans-serif" font-size="14" fill="#222222">?</text>
      <text x="245" y="345" font-family="Noto Sans, DejaVu Sans, sans-serif" font-size="14" fill="#222222">:</text>
      <text x="325" y="345" font-family="Noto Sans, DejaVu Sans, sans-serif" font-size="14" fill="#222222">.</text>
      <rect x="780" y="320" width="26" height="26" fill="#222222"/>
      <rect x="440" y="340" width="2" height="2" fill="#333333"/>
      <rect x="550" y="365" width="3" height="2" fill="#333333"/>
    </svg>`;
    const decorAndPunctPng = await sharp(Buffer.from(decorAndPunctSvg)).png().toBuffer();
    const decorAndPunctRes = await service.extractFromBuffer(decorAndPunctPng, {
      expectedType: 'png',
    });
    assert.equal(decorAndPunctRes.status, 'extracted');
    assert.equal(decorAndPunctRes.isComplete, true);
    assert.ok(decorAndPunctRes.text.includes('SCIENCE FAIR TODAY'));

    // 4. Dotted watermark backgrounds (sparse light & dense) -> extracted, not false partial
    const makeDottedWatermarkSvg = (stepX: number, stepY: number, r: number, fill: string) => {
      const dots: string[] = [];
      for (let y = 24; y < 450; y += stepY) {
        for (let x = 24; x < 920; x += stepX) {
          // Leave text band mostly legible while keeping dots across margins & corners
          if (y >= 75 && y <= 235 && x >= 55 && x <= 740) continue;
          dots.push(`<circle cx="${x}" cy="${y}" r="${r}" fill="${fill}"/>`);
        }
      }
      return `<svg xmlns="http://www.w3.org/2000/svg" width="940" height="470">
        <rect width="100%" height="100%" fill="#ffffff"/>
        ${dots.join('\n')}
        <text x="70" y="135" font-family="Noto Sans, DejaVu Sans, sans-serif" font-size="44" font-weight="bold" fill="#111111">WATERMARK NOTICE</text>
        <text x="70" y="205" font-family="Noto Sans, DejaVu Sans, sans-serif" font-size="34" fill="#111111">Submit Slip at Desk 04</text>
      </svg>`;
    };

    for (const cfg of [
      {stepX: 54, stepY: 48, r: 2, fill: '#b8b8b8'},
      {stepX: 28, stepY: 28, r: 2, fill: '#969696'},
    ]) {
      const dottedPng = await sharp(
        Buffer.from(makeDottedWatermarkSvg(cfg.stepX, cfg.stepY, cfg.r, cfg.fill)),
      )
        .png()
        .toBuffer();
      const dottedRes = await service.extractFromBuffer(dottedPng, {expectedType: 'png'});
      assert.equal(
        dottedRes.status,
        'extracted',
        `Expected dotted watermark ${JSON.stringify(cfg)} to extract completely (got ${dottedRes.status})`,
      );
      assert.equal(dottedRes.isComplete, true);
      assert.ok(dottedRes.text.includes('WATERMARK NOTICE'));
      assert.ok(dottedRes.text.includes('Desk 04'));
    }

    // 5. Dotted border rule + real text -> extracted
    const dottedBorder: string[] = [];
    for (let x = 36; x <= 860; x += 22) {
      dottedBorder.push(`<rect x="${x}" y="28" width="5" height="5" fill="#222222"/>`);
      dottedBorder.push(`<rect x="${x}" y="350" width="5" height="5" fill="#222222"/>`);
    }
    const dottedBorderSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="900" height="390">
      <rect width="100%" height="100%" fill="#ffffff"/>
      ${dottedBorder.join('\n')}
      <text x="110" y="165" font-family="Noto Sans, DejaVu Sans, sans-serif" font-size="44" font-weight="bold" fill="#111111">LIBRARY HOURS EXTENDED</text>
      <text x="110" y="240" font-family="Noto Sans, DejaVu Sans, sans-serif" font-size="32" fill="#111111">Open until 07:00 PM</text>
    </svg>`;
    const dottedBorderRes = await service.extractFromBuffer(
      await sharp(Buffer.from(dottedBorderSvg)).png().toBuffer(),
      {expectedType: 'png'},
    );
    assert.equal(dottedBorderRes.status, 'extracted');
    assert.equal(dottedBorderRes.isComplete, true);
    assert.ok(dottedBorderRes.text.includes('LIBRARY HOURS EXTENDED'));

    // 6. Small faint 2-char code OVER a dotted background: must detect omission if missed
    const dotsWithCode: string[] = [];
    for (let y = 24; y < 450; y += 38) {
      for (let x = 24; x < 920; x += 40) {
        if (y >= 75 && y <= 235 && x >= 55 && x <= 740) continue;
        if (x >= 800 && y >= 390) continue;
        dotsWithCode.push(`<circle cx="${x}" cy="${y}" r="2" fill="#b4b4b4"/>`);
      }
    }
    const textOverDotsSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="940" height="470">
      <rect width="100%" height="100%" fill="#ffffff"/>
      ${dotsWithCode.join('\n')}
      <text x="70" y="135" font-family="Noto Sans, DejaVu Sans, sans-serif" font-size="44" font-weight="bold" fill="#111111">HOSTEL GATE NOTICE</text>
      <text x="70" y="205" font-family="Noto Sans, DejaVu Sans, sans-serif" font-size="34" fill="#111111">Gate Closes 10:00 PM</text>
      <text x="835" y="432" font-family="Noto Sans, DejaVu Sans, sans-serif" font-size="11" fill="#7c7c7c">B2</text>
    </svg>`;
    const textOverDotsRes = await service.extractFromBuffer(
      await sharp(Buffer.from(textOverDotsSvg)).png().toBuffer(),
      {expectedType: 'png'},
    );
    assert.ok(textOverDotsRes.text.includes('HOSTEL GATE NOTICE'));
    if (!textOverDotsRes.text.includes('B2')) {
      assert.equal(textOverDotsRes.status, 'partial');
      assert.equal(textOverDotsRes.isComplete, false);
    } else {
      assert.equal(textOverDotsRes.status, 'extracted');
      assert.equal(textOverDotsRes.isComplete, true);
    }

    assert.equal(getTempOcrDirCount(), 0);
  } finally {
    await service.dispose();
  }
});

test('Task 1.4C.2H OCR regressions: faint narrow-glyph codes (A1, 12 horiz/vert, edge, table cell) and localized coarse dot grids vs unreadable regions', async () => {
  const service = new ImageOcrService({timeoutMs: 30_000});

  try {
    // 1. Horizontal & 90°-rotated vertical faint corner "A1" and "12" (11px #828282)
    // Whenever Tesseract omits the faint corner code, completeness MUST classify it as 'partial'.
    for (const code of ['A1', '12'] as const) {
      const cornerSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="960" height="520">
        <rect width="100%" height="100%" fill="#ffffff"/>
        <text x="60" y="110" font-family="Noto Sans, DejaVu Sans, sans-serif" font-size="48" font-weight="bold" fill="#111111">ANNUAL EXAM SCHEDULE</text>
        <text x="60" y="185" font-family="Noto Sans, DejaVu Sans, sans-serif" font-size="34" fill="#111111">Reporting Time: 09:00 AM</text>
        <text x="885" y="498" font-family="Noto Sans, DejaVu Sans, sans-serif" font-size="11" fill="#828282">${code}</text>
      </svg>`;
      const horizPng = await sharp(Buffer.from(cornerSvg)).png().toBuffer();
      const vertPng = await sharp(horizPng).rotate(90).png().toBuffer();

      for (const [label, buf] of [
        ['horizontal', horizPng],
        ['vertical-90deg', vertPng],
      ] as const) {
        const res = await service.extractFromBuffer(buf, {expectedType: 'png'});
        assert.ok(
          res.text.includes('ANNUAL EXAM SCHEDULE'),
          `Missing main heading for ${code} (${label})`,
        );
        if (!res.text.includes(code)) {
          assert.equal(
            res.status,
            'partial',
            `Expected omitted narrow code ${code} (${label}) to report partial`,
          );
          assert.equal(res.isComplete, false);
          assert.ok(res.completenessWarning);
        } else {
          assert.equal(res.status, 'extracted');
          assert.equal(res.isComplete, true);
        }
      }
    }

    // 2. Faint narrow "A1" inside a bordered table cell -> must report 'partial' if omitted
    const tableCodeSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="920" height="440">
      <rect width="100%" height="100%" fill="#ffffff"/>
      <text x="60" y="80" font-family="Noto Sans, DejaVu Sans, sans-serif" font-size="38" font-weight="bold" fill="#111111">SEATING PLAN 2026</text>
      <rect x="60" y="120" width="780" height="240" fill="none" stroke="#111111" stroke-width="4"/>
      <line x1="60" y1="220" x2="840" y2="220" stroke="#111111" stroke-width="3"/>
      <line x1="450" y1="120" x2="450" y2="360" stroke="#111111" stroke-width="3"/>
      <text x="90" y="182" font-family="Noto Sans, DejaVu Sans, sans-serif" font-size="32" font-weight="bold" fill="#111111">Section</text>
      <text x="480" y="182" font-family="Noto Sans, DejaVu Sans, sans-serif" font-size="32" font-weight="bold" fill="#111111">Code</text>
      <text x="90" y="302" font-family="Noto Sans, DejaVu Sans, sans-serif" font-size="32" fill="#111111">Science</text>
      <text x="580" y="302" font-family="Noto Sans, DejaVu Sans, sans-serif" font-size="11" fill="#828282">A1</text>
    </svg>`;
    const tableCodeRes = await service.extractFromBuffer(
      await sharp(Buffer.from(tableCodeSvg)).png().toBuffer(),
      {expectedType: 'png', psmMode: 'single_block'},
    );
    assert.ok(tableCodeRes.text.includes('SEATING PLAN 2026'));
    if (!tableCodeRes.text.includes('A1')) {
      assert.equal(tableCodeRes.status, 'partial');
      assert.equal(tableCodeRes.isComplete, false);
    }

    // 3. Localized 10x10 (~27% x 25%) and 12x12 coarse regular dot patches -> extracted cleanly
    for (const patchCfg of [
      {r: 5, stepX: 30, stepY: 30, xStart: 650, yStart: 315, xEnd: 880, yEnd: 430, fill: '#969696'},
      {r: 6, stepX: 34, stepY: 32, xStart: 640, yStart: 300, xEnd: 885, yEnd: 425, fill: '#a4a4a4'},
      {r: 5, stepX: 22, stepY: 22, xStart: 690, yStart: 335, xEnd: 830, yEnd: 435, fill: '#888888'},
    ]) {
      const dots: string[] = [];
      for (let y = patchCfg.yStart; y <= patchCfg.yEnd; y += patchCfg.stepY) {
        for (let x = patchCfg.xStart; x <= patchCfg.xEnd; x += patchCfg.stepX) {
          dots.push(`<circle cx="${x}" cy="${y}" r="${patchCfg.r}" fill="${patchCfg.fill}"/>`);
        }
      }
      const patchSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="940" height="470">
        <rect width="100%" height="100%" fill="#ffffff"/>
        ${dots.join('\n')}
        <text x="65" y="130" font-family="Noto Sans, DejaVu Sans, sans-serif" font-size="44" font-weight="bold" fill="#111111">WATERMARK PATCH NOTICE</text>
        <text x="65" y="205" font-family="Noto Sans, DejaVu Sans, sans-serif" font-size="34" fill="#111111">Counter 07 Open Daily</text>
      </svg>`;
      const patchRes = await service.extractFromBuffer(
        await sharp(Buffer.from(patchSvg)).png().toBuffer(),
        {expectedType: 'png'},
      );
      assert.equal(
        patchRes.status,
        'extracted',
        `Expected localized dot patch ${JSON.stringify(patchCfg)} to extract cleanly (got ${patchRes.status})`,
      );
      assert.equal(patchRes.isComplete, true);
      assert.ok(patchRes.text.includes('WATERMARK PATCH NOTICE'));
    }

    // 4. Short faint code adjacent to localized 10x10 dot patch -> still flagged partial if missed
    const patchPlusCodeDots: string[] = [];
    for (let y = 320; y <= 430; y += 30) {
      for (let x = 650; x <= 880; x += 30) {
        patchPlusCodeDots.push(`<circle cx="${x}" cy="${y}" r="5" fill="#969696"/>`);
      }
    }
    const patchPlusCodeSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="940" height="470">
      <rect width="100%" height="100%" fill="#ffffff"/>
      ${patchPlusCodeDots.join('\n')}
      <text x="65" y="130" font-family="Noto Sans, DejaVu Sans, sans-serif" font-size="44" font-weight="bold" fill="#111111">OFFICE TIMINGS 2026</text>
      <text x="65" y="205" font-family="Noto Sans, DejaVu Sans, sans-serif" font-size="34" fill="#111111">Monday to Friday</text>
      <text x="605" y="340" font-family="Noto Sans, DejaVu Sans, sans-serif" font-size="11" fill="#7a7a7a">A1</text>
    </svg>`;
    const patchPlusCodeRes = await service.extractFromBuffer(
      await sharp(Buffer.from(patchPlusCodeSvg)).png().toBuffer(),
      {expectedType: 'png'},
    );
    assert.ok(patchPlusCodeRes.text.includes('OFFICE TIMINGS 2026'));
    if (!patchPlusCodeRes.text.includes('A1')) {
      assert.equal(patchPlusCodeRes.status, 'partial');
      assert.equal(patchPlusCodeRes.isComplete, false);
    }

    // 5. Negative controls: decorative circle + diamond, punctuation (! : .), and speckles -> extracted
    const decNegSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="940" height="470">
      <rect width="100%" height="100%" fill="#ffffff"/>
      <text x="65" y="130" font-family="Noto Sans, DejaVu Sans, sans-serif" font-size="44" font-weight="bold" fill="#111111">CAMPUS CIRCULAR</text>
      <text x="65" y="205" font-family="Noto Sans, DejaVu Sans, sans-serif" font-size="34" fill="#111111">Assemble in Hall D</text>
      <text x="90" y="360" font-family="Noto Sans, DejaVu Sans, sans-serif" font-size="14" fill="#222222">!</text>
      <text x="170" y="360" font-family="Noto Sans, DejaVu Sans, sans-serif" font-size="14" fill="#222222">:</text>
      <text x="240" y="360" font-family="Noto Sans, DejaVu Sans, sans-serif" font-size="14" fill="#222222">.</text>
      <circle cx="710" cy="365" r="10" fill="#222222"/>
      <polygon points="780,350 794,365 780,380 766,365" fill="#222222"/>
      <rect x="420" y="355" width="3" height="2" fill="#333333"/>
    </svg>`;
    const decNegRes = await service.extractFromBuffer(
      await sharp(Buffer.from(decNegSvg)).png().toBuffer(),
      {expectedType: 'png'},
    );
    assert.equal(decNegRes.status, 'extracted');
    assert.equal(decNegRes.isComplete, true);
    assert.ok(decNegRes.text.includes('CAMPUS CIRCULAR'));

    // 6. Genuine unreadable lower region (renderPartialUnreadableNoticePng) MUST stay 'partial'
    const unreadablePartial = await service.extractFromBuffer(
      await renderPartialUnreadableNoticePng(),
      {expectedType: 'png'},
    );
    assert.equal(unreadablePartial.status, 'partial');
    assert.equal(unreadablePartial.isComplete, false);
    assert.equal(getTempOcrDirCount(), 0);
  } finally {
    await service.dispose();
  }
});

