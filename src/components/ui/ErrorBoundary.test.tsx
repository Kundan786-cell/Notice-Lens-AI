import assert from 'node:assert/strict';
import test from 'node:test';
import {renderToStaticMarkup} from 'react-dom/server';
import {ErrorBoundary, type ErrorBoundaryProps} from './ErrorBoundary';

test('ErrorBoundary renders children normally when no error has occurred', () => {
  const html = renderToStaticMarkup(
    <ErrorBoundary>
      <div>Healthy Workspace Content</div>
    </ErrorBoundary>,
  );

  assert.match(html, /Healthy Workspace Content/);
  assert.doesNotMatch(html, /data-testid="error-boundary-fallback"/);
});

test('ErrorBoundary.getDerivedStateFromError sets hasError and renders safe fallback UI without leaking raw error text', () => {
  const nextState = ErrorBoundary.getDerivedStateFromError(
    new Error('Sensitive stack trace or internal token XYZ-123'),
  );
  assert.deepEqual(nextState, {hasError: true});

  let returnedHome = false;
  const boundary = new ErrorBoundary({
    children: <div>Healthy Workspace Content</div>,
    onReturnHome: () => {
      returnedHome = true;
    },
  });
  boundary.state = nextState;

  const fallbackHtml = renderToStaticMarkup(<>{boundary.render()}</>);

  assert.match(fallbackHtml, /role="alert"/);
  assert.match(fallbackHtml, /data-testid="error-boundary-fallback"/);
  assert.match(fallbackHtml, /Something went wrong displaying this view/);
  assert.match(fallbackHtml, /Try Again/);
  assert.match(fallbackHtml, /Return to Dashboard/);
  assert.doesNotMatch(fallbackHtml, /Sensitive stack trace/);
  assert.doesNotMatch(fallbackHtml, /XYZ-123/);

  boundary.setState = (updater) => {
    const patch = typeof updater === 'function' ? updater(boundary.state, boundary.props) : updater;
    boundary.state = {...boundary.state, ...patch};
  };
  boundary.handleReturnHome();
  assert.equal(returnedHome, true);
  assert.equal(boundary.state.hasError, false);
});

test('ErrorBoundary supports fullPage mode and resets via handleReset or resetKey changes', () => {
  let resetCalled = false;
  const boundary = new ErrorBoundary({
    children: <div>Recovered View</div>,
    fullPage: true,
    resetKey: 'upload',
    onReset: () => {
      resetCalled = true;
    },
  });
  boundary.state = {hasError: true};
  boundary.setState = (updater) => {
    const patch = typeof updater === 'function' ? updater(boundary.state, boundary.props) : updater;
    boundary.state = {...boundary.state, ...patch};
  };

  const fullPageHtml = renderToStaticMarkup(<>{boundary.render()}</>);
  assert.match(fullPageHtml, /min-h-screen/);
  assert.match(fullPageHtml, /Reload Page/);

  boundary.handleReset();
  assert.equal(resetCalled, true);
  assert.equal(boundary.state.hasError, false);

  boundary.state = {hasError: true};
  Object.defineProperty(boundary, 'props', {
    value: {...boundary.props, resetKey: 'home'} satisfies ErrorBoundaryProps,
    configurable: true,
  });
  boundary.componentDidUpdate({
    children: <div>Recovered View</div>,
    fullPage: true,
    resetKey: 'upload',
  });
  assert.equal(boundary.state.hasError, false);
});
