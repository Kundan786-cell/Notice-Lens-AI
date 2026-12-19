import assert from 'node:assert/strict';
import test from 'node:test';
import {NOTICE_STATUS_META, resolveNoticeStatus} from './noticeStatus';

test('resolveNoticeStatus respects explicit status values', () => {
  assert.equal(
    resolveNoticeStatus({status: 'processed', actionCount: 0}),
    'processed',
  );
  assert.equal(
    resolveNoticeStatus({
      status: 'pending',
      actionCount: 3,
      summary: 'Has summary but still pending re-analysis',
    }),
    'pending',
  );
  assert.equal(
    resolveNoticeStatus({status: 'error', actionCount: 0}),
    'error',
  );
});

test('resolveNoticeStatus infers processed vs pending when status is omitted', () => {
  assert.equal(
    resolveNoticeStatus({actionCount: 0}),
    'pending',
  );
  assert.equal(
    resolveNoticeStatus({actionCount: 0, summary: '   '}),
    'pending',
  );
  assert.equal(
    resolveNoticeStatus({actionCount: 2}),
    'processed',
  );
  assert.equal(
    resolveNoticeStatus({actionCount: 0, summary: 'Field trip next Friday.'}),
    'processed',
  );
  assert.equal(
    resolveNoticeStatus({actionCount: 0, keyDates: ['2026-12-01']}),
    'processed',
  );
});

test('NOTICE_STATUS_META provides expected user-facing labels', () => {
  assert.equal(NOTICE_STATUS_META.processed.label, 'Processed');
  assert.equal(NOTICE_STATUS_META.pending.label, 'Pending');
  assert.equal(NOTICE_STATUS_META.error.label, 'Error');
});
