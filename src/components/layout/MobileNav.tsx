import {
  CheckSquare,
  FileSearch,
  Home,
  Info,
  Upload,
} from 'lucide-react';
import type {ComponentType} from 'react';
import type {NavPageId, PageId} from '../../types/notice';
import {PAGES} from '../../utils/navigation';

interface MobileNavProps {
  currentPage: PageId;
  onNavigate: (page: PageId) => void;
}

const PAGE_ICONS: Record<
  NavPageId,
  ComponentType<{className?: string; 'aria-hidden'?: boolean}>
> = {
  home: Home,
  upload: Upload,
  analysis: FileSearch,
  checklist: CheckSquare,
  about: Info,
};

export function MobileNav({currentPage, onNavigate}: MobileNavProps) {
  return (
    <nav
      aria-label="Mobile navigation"
      className="fixed bottom-0 left-0 right-0 z-40 h-[60px] border-t border-slate-200 bg-white/95 backdrop-blur-md md:hidden"
    >
      <div className="grid h-full grid-cols-5 items-center">
        {PAGES.map((page) => {
          const Icon = PAGE_ICONS[page.id];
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
              className={`flex h-full min-h-[44px] flex-col items-center justify-center gap-1 px-1 transition-colors focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-blue-700 ${
                isActive
                  ? 'text-blue-700'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              <Icon className="h-5 w-5 shrink-0" aria-hidden={true} />
              <span className="text-[11px] font-medium leading-none tracking-tight whitespace-nowrap">
                {page.shortLabel}
              </span>
            </a>
          );
        })}
      </div>
    </nav>
  );
}
