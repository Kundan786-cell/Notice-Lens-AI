import {AlertTriangle, ArrowLeft, Upload} from 'lucide-react';
import {SurfaceCard} from '../components/ui/Card';
import type {PageId} from '../types/notice';

interface NotFoundPageProps {
  pathname?: string;
  onNavigate: (page: PageId) => void;
}

export function NotFoundPage({pathname, onNavigate}: NotFoundPageProps) {
  return (
    <SurfaceCard className="mx-auto max-w-2xl text-center">
      <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-xl bg-amber-50 text-amber-700">
        <AlertTriangle className="h-6 w-6" aria-hidden="true" />
      </div>
      <h2 className="mt-4 font-display text-xl font-bold tracking-tight text-slate-900">
        We couldn&apos;t find that page
      </h2>
      <p className="mx-auto mt-2 max-w-md text-sm leading-relaxed text-slate-600">
        {pathname ? (
          <>
            No page is registered at{' '}
            <code className="rounded bg-slate-100 px-1.5 py-0.5 font-mono text-xs text-slate-800">
              {pathname}
            </code>
            . Choose a section below to continue using NoticeLens AI.
          </>
        ) : (
          'The requested URL does not match any section of NoticeLens AI.'
        )}
      </p>
      <div className="mt-6 flex flex-col justify-center gap-3 sm:flex-row">
        <a
          href="/"
          onClick={(event) => {
            event.preventDefault();
            onNavigate('home');
          }}
          className="inline-flex min-h-[44px] items-center justify-center gap-2 rounded-lg bg-blue-700 px-5 py-2.5 text-sm font-semibold text-white transition-colors hover:bg-blue-800 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-700 whitespace-nowrap"
        >
          <ArrowLeft className="h-4 w-4" aria-hidden="true" />
          <span>Return to Dashboard</span>
        </a>
        <a
          href="/upload"
          onClick={(event) => {
            event.preventDefault();
            onNavigate('upload');
          }}
          className="inline-flex min-h-[44px] items-center justify-center gap-2 rounded-lg border border-slate-300 bg-white px-4 py-2.5 text-sm font-medium text-slate-800 transition-colors hover:bg-slate-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-700 whitespace-nowrap"
        >
          <Upload className="h-4 w-4" aria-hidden="true" />
          <span>Upload Notice</span>
        </a>
      </div>
    </SurfaceCard>
  );
}
