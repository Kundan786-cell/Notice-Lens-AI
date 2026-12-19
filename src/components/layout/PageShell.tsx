import type {ReactNode} from 'react';
import type {PageId} from '../../types/notice';
import {getBreadcrumb, getPageMeta} from '../../utils/navigation';
import {Header} from './Header';
import {MobileNav} from './MobileNav';

interface PageShellProps {
  currentPage: PageId;
  onNavigate: (page: PageId) => void;
  children: ReactNode;
}

export function PageShell({currentPage, onNavigate, children}: PageShellProps) {
  const meta = getPageMeta(currentPage);
  const breadcrumb = getBreadcrumb(currentPage);

  return (
    <div className="flex min-h-screen flex-col bg-slate-50 text-slate-900">
      <a
        href="#main-content"
        className="sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-4 focus:z-50 focus:rounded-lg focus:bg-blue-700 focus:px-4 focus:py-2 focus:text-sm focus:font-medium focus:text-white"
      >
        Skip to main content
      </a>

      <Header currentPage={currentPage} onNavigate={onNavigate} />

      <main
        id="main-content"
        className="mx-auto w-full max-w-6xl flex-1 px-4 pb-24 pt-6 sm:px-6 sm:pt-8 md:pb-14 lg:px-8"
      >
        <div className="mb-6 border-b border-slate-200 pb-5 sm:mb-8 sm:pb-6">
          <nav aria-label="Breadcrumb" className="mb-2 flex items-center gap-2 text-xs text-slate-500">
            {breadcrumb.map((crumb, index) => (
              <span key={crumb} className="inline-flex items-center gap-2">
                {index > 0 && <span aria-hidden="true">/</span>}
                <span className={index === breadcrumb.length - 1 ? 'font-medium text-slate-700' : ''}>
                  {crumb}
                </span>
              </span>
            ))}
          </nav>
          <h1 className="font-display text-2xl font-bold tracking-tight text-slate-900 [text-wrap:balance] sm:text-3xl">
            {meta.title}
          </h1>
          <p className="mt-1.5 max-w-2xl text-sm leading-relaxed text-slate-600 sm:text-base">
            {meta.description}
          </p>
        </div>

        {children}
      </main>

      <footer className="hidden border-t border-slate-200 bg-white md:block">
        <div className="mx-auto flex max-w-6xl items-center justify-between gap-6 px-6 py-5 text-xs text-slate-500 lg:px-8">
          <p>NoticeLens AI · Designed for students and parents</p>
          <div className="flex items-center gap-5">
            <a
              href="/"
              onClick={(event) => {
                event.preventDefault();
                onNavigate('home');
              }}
              className="hover:text-slate-800 whitespace-nowrap"
            >
              Dashboard
            </a>
            <a
              href="/upload"
              onClick={(event) => {
                event.preventDefault();
                onNavigate('upload');
              }}
              className="hover:text-slate-800 whitespace-nowrap"
            >
              Upload Notice
            </a>
            <a
              href="/about"
              onClick={(event) => {
                event.preventDefault();
                onNavigate('about');
              }}
              className="hover:text-slate-800 whitespace-nowrap"
            >
              About
            </a>
          </div>
        </div>
      </footer>

      <MobileNav currentPage={currentPage} onNavigate={onNavigate} />
    </div>
  );
}
