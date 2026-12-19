import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_TEMP_TTL_MS,
  TempDocumentStore,
  TempStoreCapacityError,
  TempStoreDisposedError,
} from './tempDocumentStore';

test('TempDocumentStore generates unpredictable IDs and expires entries after 15 minutes', () => {
  let currentTime = 1_000_000;
  const store = new TempDocumentStore({
    ttlMs: DEFAULT_TEMP_TTL_MS,
    cleanupIntervalMs: 0,
    now: () => currentTime,
  });

  const savedA = store.save({
    fileType: 'pdf',
    mimeType: 'application/pdf',
    buffer: Buffer.from('%PDF-1.7'),
  });
  const savedB = store.save({
    fileType: 'png',
    mimeType: 'image/png',
    buffer: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  });

  assert.notEqual(savedA.id, savedB.id);
  assert.ok(savedA.id.startsWith('doc_'));
  assert.equal(savedA.ttlSeconds, 900);
  assert.ok(store.getInternal(savedA.id));

  // Advance 14 minutes -> still available
  currentTime += 14 * 60 * 1000;
  assert.ok(store.getInternal(savedA.id));

  // Advance past 15 minutes -> automatically expired & purged
  currentTime += 2 * 60 * 1000;
  assert.equal(store.getInternal(savedA.id), null);
  assert.deepEqual(store.getStats(), {count: 0, totalBytes: 0});
  store.dispose();
});

test('TempDocumentStore enforces entry count and total memory limits', () => {
  let currentTime = 5_000;
  const store = new TempDocumentStore({
    ttlMs: 1_000,
    maxEntries: 2,
    maxTotalBytes: 20,
    cleanupIntervalMs: 0,
    now: () => currentTime,
  });

  store.save({
    fileType: 'pdf',
    mimeType: 'application/pdf',
    buffer: Buffer.alloc(10, 1),
  });
  store.save({
    fileType: 'pdf',
    mimeType: 'application/pdf',
    buffer: Buffer.alloc(10, 2),
  });

  assert.throws(
    () =>
      store.save({
        fileType: 'pdf',
        mimeType: 'application/pdf',
        buffer: Buffer.alloc(5, 3),
      }),
    TempStoreCapacityError,
  );

  // After TTL expires, capacity is freed automatically
  currentTime += 1_500;
  const third = store.save({
    fileType: 'pdf',
    mimeType: 'application/pdf',
    buffer: Buffer.alloc(15, 4),
  });
  assert.ok(store.getInternal(third.id));

  // Exceeding maxTotalBytes throws TempStoreCapacityError
  assert.throws(
    () =>
      store.save({
        fileType: 'pdf',
        mimeType: 'application/pdf',
        buffer: Buffer.alloc(10, 5),
      }),
    TempStoreCapacityError,
  );

  store.dispose();
});

test('TempDocumentStore avoids copying buffer when takeOwnership is true and freezes records', () => {
  const store = new TempDocumentStore({cleanupIntervalMs: 0});
  const ownedBuf = Buffer.from('%PDF-1.7\n');
  const copiedBuf = Buffer.from('%PDF-1.7\n');

  const owned = store.save({
    fileType: 'pdf',
    mimeType: 'application/pdf',
    buffer: ownedBuf,
    takeOwnership: true,
  });
  const copied = store.save({
    fileType: 'pdf',
    mimeType: 'application/pdf',
    buffer: copiedBuf,
  });

  const ownedRecord = store.getInternal(owned.id);
  const copiedRecord = store.getInternal(copied.id);
  assert.ok(ownedRecord && copiedRecord);
  assert.equal(ownedRecord.buffer, ownedBuf);
  assert.notEqual(copiedRecord.buffer, copiedBuf);
  assert.equal(Object.isFrozen(ownedRecord), true);

  store.dispose();
});

test('TempDocumentStore rejects saves after disposal, supports repeated dispose(), and leaves stats untouched', () => {
  const store = new TempDocumentStore({cleanupIntervalMs: 60_000});
  assert.equal(store.isDisposed(), false);

  const saved = store.save({
    fileType: 'pdf',
    mimeType: 'application/pdf',
    buffer: Buffer.from('%PDF-1.7\n'),
  });
  assert.ok(store.getInternal(saved.id));
  assert.equal(store.getStats().count, 1);

  // Dispose once, then repeat disposal safely (idempotent)
  store.dispose();
  assert.equal(store.isDisposed(), true);
  assert.doesNotThrow(() => store.dispose());
  assert.equal(store.isDisposed(), true);
  assert.deepEqual(store.getStats(), {count: 0, totalBytes: 0});
  assert.equal(store.getInternal(saved.id), null);

  // Subsequent save rejects immediately with TempStoreDisposedError without altering stats
  assert.throws(
    () =>
      store.save({
        fileType: 'pdf',
        mimeType: 'application/pdf',
        buffer: Buffer.from('%PDF-1.7\nmore'),
      }),
    TempStoreDisposedError,
  );
  assert.deepEqual(store.getStats(), {count: 0, totalBytes: 0});
});
