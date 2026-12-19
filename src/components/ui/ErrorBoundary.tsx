import {AlertCircle, Home, RefreshCw, RotateCcw} from 'lucide-react';
import {Component, type ErrorInfo, type ReactNode} from 'react';

export interface ErrorBoundaryProps {
  children: ReactNode;
  resetKey?: string | number;
  fallbackTitle?: string;
  fallbackMessage?: string;
  fullPage?: boolean;
  onReset?: () => void;
  onReturnHome?: () => void;
  onError?: (error: Error, errorInfo: ErrorInfo) => void;
}

export interface ErrorBoundaryState {
  hasError: boolean;
}

const DEFAULT_FALLBACK_TITLE = 'Something went wrong displaying this view';
const DEFAULT_FALLBACK_MESSAGE =
  'An unexpected display error occurred. Your session stays safe—try reloading this section or returning to the dashboard.';

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = {
    hasError: false,
  };

  static getDerivedStateFromError(_error: Error): ErrorBoundaryState {
    return {hasError: true};
  }

  componentDidUpdate(prevProps: Readonly<ErrorBoundaryProps>): void {
    if (this.state.hasError && prevProps.resetKey !== this.props.resetKey) {
      this.setState({hasError: false});
    }
  }

  componentDidCatch(error: Error, errorInfo: ErrorInfo): void {
    this.props.onError?.(error, errorInfo);
  }

  handleReset = (): void => {
    this.setState({hasError: false});
    this.props.onReset?.();
  };

  handleReturnHome = (): void => {
    this.setState({hasError: false});
    this.props.onReturnHome?.();
  };

  handleReloadPage = (): void => {
    if (typeof window !== 'undefined') {
      window.location.reload();
    }
  };

  render(): ReactNode {
    if (!this.state.hasError) {
      return this.props.children;
    }

    const {
      fallbackTitle = DEFAULT_FALLBACK_TITLE,
      fallbackMessage = DEFAULT_FALLBACK_MESSAGE,
      fullPage = false,
      onReturnHome,
    } = this.props;

    const card = (
      <div
        role="alert"
        data-testid="error-boundary-fallback"
        className="w-full rounded-xl border border-red-200 bg-white p-6 sm:p-8"
      >
        <div className="flex flex-col gap-5 sm:flex-row sm:items-start">
          <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-red-50 text-red-700">
            <AlertCircle className="h-5 w-5" aria-hidden="true" />
          </div>
          <div className="min-w-0 flex-1">
            <h2 className="font-display text-lg font-semibold tracking-tight text-slate-900 sm:text-xl">
              {fallbackTitle}
            </h2>
            <p className="mt-2 max-w-2xl text-sm leading-relaxed text-slate-600">
              {fallbackMessage}
            </p>
            <div className="mt-6 flex flex-wrap items-center gap-3">
              <button
                type="button"
                onClick={this.handleReset}
                className="inline-flex min-h-[44px] items-center justify-center gap-2 rounded-lg bg-blue-700 px-4 py-2.5 text-sm font-medium text-white transition-colors hover:bg-blue-800 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-700 whitespace-nowrap shrink-0"
              >
                <RefreshCw className="h-4 w-4" aria-hidden="true" />
                <span>Try Again</span>
              </button>

              {onReturnHome ? (
                <button
                  type="button"
                  onClick={this.handleReturnHome}
                  className="inline-flex min-h-[44px] items-center justify-center gap-2 rounded-lg border border-slate-300 bg-white px-4 py-2.5 text-sm font-medium text-slate-800 transition-colors hover:bg-slate-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-700 whitespace-nowrap shrink-0"
                >
                  <Home className="h-4 w-4" aria-hidden="true" />
                  <span>Return to Dashboard</span>
                </button>
              ) : (
                <button
                  type="button"
                  onClick={this.handleReloadPage}
                  className="inline-flex min-h-[44px] items-center justify-center gap-2 rounded-lg border border-slate-300 bg-white px-4 py-2.5 text-sm font-medium text-slate-800 transition-colors hover:bg-slate-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-700 whitespace-nowrap shrink-0"
                >
                  <RotateCcw className="h-4 w-4" aria-hidden="true" />
                  <span>Reload Page</span>
                </button>
              )}
            </div>
          </div>
        </div>
      </div>
    );

    if (fullPage) {
      return (
        <div className="flex min-h-screen items-center justify-center bg-slate-50 px-4 py-12 text-slate-900">
          <div className="w-full max-w-lg">{card}</div>
        </div>
      );
    }

    return card;
  }
}
