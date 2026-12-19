import type {PageId} from '../../types/notice';
import {PAGES} from '../../utils/navigation';

interface HeaderProps {
  currentPage: PageId;
  onNavigate: (page: PageId) => void;
}

export function Header({currentPage, onNavigate}: HeaderProps) {
  return (
    <header className="border-b border-slate-200 bg-white md:sticky md:top-0 md:z-30">
      <div className="mx-auto flex h-[56px] max-w-6xl items-center justify-between gap-8 px-4 sm:px-6 lg:px-8">
        <a
          href="/"
          onClick={(event) => {
            event.preventDefault();
            onNavigate('home');
          }}
          className="font-display text-lg font-bold tracking-tight text-slate-900 whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-700 rounded-sm"
        >
          NoticeLens AI
        </a>

        <nav
          aria-label="Primary navigation"
          className="hidden items-center gap-6 md:flex"
        >
          {PAGES.map((page) => {
            const isActive = currentPage === page.id;
            return (
              <a
                key={page.id}
                href={page.path}
                aria-current={isActive ? 'page' : undefined}
                onClick={(event) => {
                  event.preventDefault();
                  onNavigate(page.id);
                }}
                className={`relative py-1 text-sm font-medium transition-colors whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-blue-700 rounded-sm ${
                  isActive
                    ? 'text-blue-700 underline decoration-blue-700 decoration-2 underline-offset-8'
                    : 'text-slate-600 hover:text-slate-900 hover:underline hover:decoration-slate-300 hover:underline-offset-8'
                }`}
              >
                {page.label}
              </a>
            );
          })}
        </nav>

        <div className="hidden items-center shrink-0 md:flex">
          <a
            href="/upload"
            onClick={(event) => {
              event.preventDefault();
              onNavigate('upload');
            }}
            className="inline-flex min-h-[40px] items-center justify-center rounded-lg bg-blue-700 px-4 py-2 text-sm font-semibold text-white transition-colors hover:bg-blue-800 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-700 whitespace-nowrap shrink-0"
          >
            Upload Notice
          </a>
        </div>
      </div>
    </header>
  );
}
