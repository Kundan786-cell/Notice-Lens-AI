import assert from 'node:assert/strict';
import test from 'node:test';
import {
  PAGES,
  getBreadcrumb,
  getPageMeta,
  normalizePathname,
  resolveRoute,
} from './navigation';

test('PAGES includes all five required initial pages', () => {
  assert.equal(PAGES.length, 5);
  assert.deepEqual(
    PAGES.map((p) => p.id),
    ['home', 'upload', 'analysis', 'checklist', 'about'],
  );
});

test('normalizePathname handles trailing slashes and empty paths', () => {
  assert.equal(normalizePathname(''), '/');
  assert.equal(normalizePathname('/'), '/');
  assert.equal(normalizePathname('/upload/'), '/upload');
  assert.equal(normalizePathname('checklist/'), '/checklist');
});

test('resolveRoute maps known paths and returns not-found for unknown paths', () => {
  assert.equal(resolveRoute('/'), 'home');
  assert.equal(resolveRoute('/upload'), 'upload');
  assert.equal(resolveRoute('/upload/'), 'upload');
  assert.equal(resolveRoute('/analysis'), 'analysis');
  assert.equal(resolveRoute('/checklist'), 'checklist');
  assert.equal(resolveRoute('/about'), 'about');
  assert.equal(resolveRoute('/unknown-route'), 'not-found');
  assert.equal(resolveRoute('/nested/missing/path'), 'not-found');
});

test('getPageMeta and getBreadcrumb return accurate labels including not-found', () => {
  assert.equal(getPageMeta('analysis').title, 'Analysis Result');
  assert.equal(getPageMeta('not-found').title, 'Page Not Found');
  assert.deepEqual(getBreadcrumb('home'), ['NoticeLens AI', 'Dashboard']);
  assert.deepEqual(getBreadcrumb('checklist'), ['NoticeLens AI', 'Action Checklist']);
  assert.deepEqual(getBreadcrumb('not-found'), ['NoticeLens AI', 'Page Not Found']);
});
