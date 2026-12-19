import assert from 'node:assert/strict';
import test from 'node:test';
import type {ActionItem} from '../types/notice';
import {
  filterChecklistItems,
  formatFileSize,
  validateUploadDraft,
} from './validation';

test('validateUploadDraft rejects empty title and missing audience', () => {
  const result = validateUploadDraft({title: '   ', audience: '', notes: ''});
  assert.equal(result.valid, false);
  assert.ok(result.errors.title);
  assert.ok(result.errors.audience);
});

test('validateUploadDraft rejects short titles', () => {
  const result = validateUploadDraft({title: 'Hi', audience: 'parent', notes: ''});
  assert.equal(result.valid, false);
  assert.match(result.errors.title ?? '', /at least 3 characters/i);
  assert.equal(result.errors.audience, undefined);
});

test('validateUploadDraft accepts valid input', () => {
  const result = validateUploadDraft({
    title: 'Field Trip Permission Form',
    audience: 'both',
    notes: 'Due Friday',
  });
  assert.equal(result.valid, true);
  assert.deepEqual(result.errors, {});
});

test('filterChecklistItems filters by status accurately', () => {
  const sample: ActionItem[] = [
    {id: '1', noticeId: 'n1', title: 'Sign form', assignee: 'parent', completed: false},
    {id: '2', noticeId: 'n1', title: 'Pack lunch', assignee: 'student', completed: true},
  ];
  assert.equal(filterChecklistItems(sample, 'all').length, 2);
  assert.deepEqual(
    filterChecklistItems(sample, 'upcoming').map((i) => i.id),
    ['1'],
  );
  assert.deepEqual(
    filterChecklistItems(sample, 'completed').map((i) => i.id),
    ['2'],
  );
});

test('formatFileSize formats bytes, kilobytes, and megabytes cleanly', () => {
  assert.equal(formatFileSize(-10), '0 B');
  assert.equal(formatFileSize(512), '512 B');
  assert.equal(formatFileSize(2048), '2.0 KB');
  assert.equal(formatFileSize(1572864), '1.5 MB');
});
