import {useCallback, useEffect, useState} from 'react';
import type {PageId} from '../types/notice';
import {getPageMeta, resolveRoute} from '../utils/navigation';

export function useRouter() {
  const [pathname, setPathname] = useState<string>(() =>
    typeof window !== 'undefined' ? window.location.pathname : '/',
  );
  const [currentPage, setCurrentPage] = useState<PageId>(() =>
    typeof window !== 'undefined' ? resolveRoute(window.location.pathname) : 'home',
  );

  useEffect(() => {
    const handlePopState = () => {
      const nextPath = window.location.pathname;
      setPathname(nextPath);
      setCurrentPage(resolveRoute(nextPath));
    };
    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, []);

  useEffect(() => {
    const meta = getPageMeta(currentPage);
    document.title =
      currentPage === 'home' ? 'NoticeLens AI' : `${meta.title} — NoticeLens AI`;
  }, [currentPage]);

  const navigate = useCallback((targetPage: PageId) => {
    const meta = getPageMeta(targetPage);
    if (typeof window !== 'undefined' && window.location.pathname !== meta.path) {
      window.history.pushState({page: targetPage}, '', meta.path);
    }
    setPathname(meta.path);
    setCurrentPage(targetPage);
    if (typeof window !== 'undefined') {
      window.scrollTo({top: 0, behavior: 'smooth'});
    }
  }, []);

  return {currentPage, pathname, navigate};
}
