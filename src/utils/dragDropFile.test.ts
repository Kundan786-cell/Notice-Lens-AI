import assert from 'node:assert/strict';
import test from 'node:test';
import {hasFileDragPayload, selectSingleDroppedFile} from './dragDropFile';

test('hasFileDragPayload detects file drags and ignores non-file drags', () => {
  assert.equal(hasFileDragPayload({types: ['Files']}), true);
  assert.equal(hasFileDragPayload({types: ['text/plain', 'Files']}), true);
  assert.equal(hasFileDragPayload({types: ['text/plain', 'text/uri-list']}), false);
  assert.equal(hasFileDragPayload({types: []}), false);
  assert.equal(hasFileDragPayload(null), false);
  assert.equal(hasFileDragPayload(undefined), false);
});

test('selectSingleDroppedFile accepts one file and rejects empty or multi-file drops', () => {
  const single = selectSingleDroppedFile([{name: 'notice.pdf'}]);
  assert.deepEqual(single, {ok: true, file: {name: 'notice.pdf'}});

  const empty = selectSingleDroppedFile([]);
  assert.equal(empty.ok, false);
  if (!empty.ok) {
    assert.match(empty.error, /No file was detected/i);
  }

  const multiple = selectSingleDroppedFile([
    {name: 'notice-1.pdf'},
    {name: 'notice-2.png'},
  ]);
  assert.equal(multiple.ok, false);
  if (!multiple.ok) {
    assert.match(multiple.error, /only one PDF or image file/i);
  }
});
