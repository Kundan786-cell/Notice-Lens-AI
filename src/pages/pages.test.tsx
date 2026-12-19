import assert from 'node:assert/strict';
import test from 'node:test';
import {renderToStaticMarkup} from 'react-dom/server';
import type {WorkspaceResponse} from '../types/notice';
import {AnalysisPage} from './AnalysisPage';
import {ChecklistPage} from './ChecklistPage';
import {HomePage} from './HomePage';
import {NotFoundPage} from './NotFoundPage';
import {UploadPage} from './UploadPage';

const EMPTY_WORKSPACE: WorkspaceResponse = {
  notices: [],
  actions: [],
  milestone: '1.1',
};

const FIXTURE_WORKSPACE: WorkspaceResponse = {
  milestone: '1.1',
  notices: [
    {
      id: 'fixture-notice-1',
      title: 'Sample Science Museum Trip',
      schoolName: 'Oakridge Elementary',
      receivedAt: '2026-11-20',
      audience: 'both',
      actionCount: 2,
      summary: 'Students in Grade 5 will visit the science museum next Thursday.',
      keyDates: ['2026-11-26 · Permission slip deadline', '2026-12-03 · Trip day'],
    },
  ],
  actions: [
    {
      id: 'fixture-action-1',
      noticeId: 'fixture-notice-1',
      title: 'Return signed permission form',
      dueDate: '2026-11-26',
      assignee: 'parent',
      completed: false,
    },
    {
      id: 'fixture-action-2',
      noticeId: 'fixture-notice-1',
      title: 'Pack refillable water bottle',
      assignee: 'student',
      completed: true,
    },
  ],
};

const noop = () => {};

test('HomePage renders empty state and populated notices state accurately', () => {
  const emptyHtml = renderToStaticMarkup(
    <HomePage
      status="ready"
      workspace={EMPTY_WORKSPACE}
      error={null}
      onRetry={noop}
      onNavigate={noop}
    />,
  );
  assert.match(emptyHtml, /No school notices analyzed yet/);

  const populatedHtml = renderToStaticMarkup(
    <HomePage
      status="ready"
      workspace={FIXTURE_WORKSPACE}
      error={null}
      onRetry={noop}
      onNavigate={noop}
    />,
  );
  assert.match(populatedHtml, /Sample Science Museum Trip/);
  assert.match(populatedHtml, /Oakridge Elementary/);
  assert.match(populatedHtml, /2 actions/);
  assert.match(populatedHtml, /data-notice-status="processed"/);
  assert.match(populatedHtml, /Analysis status:/);
  assert.match(populatedHtml, />Processed</);
  assert.doesNotMatch(populatedHtml, /No school notices analyzed yet/);
});

test('HomePage renders Processed, Pending, and Error status badges based on analysis progress', () => {
  const statusWorkspace: WorkspaceResponse = {
    milestone: '1.2',
    notices: [
      {
        id: 'notice-processed',
        title: 'Annual Sports Day Schedule',
        schoolName: 'Oakridge Elementary',
        receivedAt: '2026-11-21',
        audience: 'both',
        actionCount: 1,
        status: 'processed',
      },
      {
        id: 'notice-pending',
        title: 'Winter Concert Circular',
        schoolName: 'Oakridge Elementary',
        receivedAt: '2026-11-22',
        audience: 'parent',
        actionCount: 0,
        status: 'pending',
      },
      {
        id: 'notice-error',
        title: 'Unreadable Bus Route Scan',
        schoolName: 'Oakridge Elementary',
        receivedAt: '2026-11-23',
        audience: 'both',
        actionCount: 0,
        status: 'error',
        statusMessage: 'Could not extract readable text from this scan.',
      },
    ],
    actions: [],
  };

  const html = renderToStaticMarkup(
    <HomePage
      status="ready"
      workspace={statusWorkspace}
      error={null}
      onRetry={noop}
      onNavigate={noop}
    />,
  );

  assert.match(html, /data-notice-status="processed"/);
  assert.match(html, />Processed</);
  assert.match(html, /data-notice-status="pending"/);
  assert.match(html, />Pending</);
  assert.match(html, /data-notice-status="error"/);
  assert.match(html, />Error</);
  assert.match(html, /Could not extract readable text from this scan\./);
});

test('AnalysisPage renders empty state and populated notice analysis accurately', () => {
  const emptyHtml = renderToStaticMarkup(
    <AnalysisPage
      status="ready"
      workspace={EMPTY_WORKSPACE}
      error={null}
      onRetry={noop}
      onNavigate={noop}
    />,
  );
  assert.match(emptyHtml, /No notice analysis available yet/);

  const populatedHtml = renderToStaticMarkup(
    <AnalysisPage
      status="ready"
      workspace={FIXTURE_WORKSPACE}
      error={null}
      onRetry={noop}
      onNavigate={noop}
      selectedNoticeId="fixture-notice-1"
    />,
  );
  assert.match(populatedHtml, /Sample Science Museum Trip/);
  assert.match(populatedHtml, /Students in Grade 5 will visit the science museum/);
  assert.match(populatedHtml, /2026-11-26 · Permission slip deadline/);
});

test('ChecklistPage renders empty state and populated action items accurately', () => {
  const emptyHtml = renderToStaticMarkup(
    <ChecklistPage
      status="ready"
      workspace={EMPTY_WORKSPACE}
      error={null}
      onRetry={noop}
      onNavigate={noop}
    />,
  );
  assert.match(emptyHtml, /Your action checklist is empty/);

  const populatedHtml = renderToStaticMarkup(
    <ChecklistPage
      status="ready"
      workspace={FIXTURE_WORKSPACE}
      error={null}
      onRetry={noop}
      onNavigate={noop}
    />,
  );
  assert.match(populatedHtml, /Return signed permission form/);
  assert.match(populatedHtml, /Pack refillable water bottle/);
  assert.match(populatedHtml, /Upcoming/);
  assert.match(populatedHtml, /Completed/);
});

test('NotFoundPage renders requested invalid path safely', () => {
  const html = renderToStaticMarkup(
    <NotFoundPage pathname="/missing-section" onNavigate={noop} />,
  );
  assert.match(html, /We couldn&#x27;t find that page|We couldn't find that page/);
  assert.match(html, /\/missing-section/);
  assert.match(html, /Return to Dashboard/);
});

test('UploadPage renders drag-and-drop upload zone with accessible file input', () => {
  const html = renderToStaticMarkup(<UploadPage onNavigate={noop} />);
  assert.match(html, /data-testid="notice-dropzone"/);
  assert.match(html, /data-drag-active="false"/);
  assert.match(html, /Drag and drop a PDF or image here, or choose a file/);
  assert.match(html, /Select File/);
});
