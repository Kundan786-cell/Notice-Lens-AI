import type {NavPageId, PageDefinition, PageId} from '../types/notice';

export const PAGES: readonly PageDefinition<NavPageId>[] = [
  {
    id: 'home',
    path: '/',
    label: 'Dashboard',
    shortLabel: 'Home',
    title: 'Home & Dashboard',
    description: 'Overview of your family notice workspace and upcoming workflow.',
  },
  {
    id: 'upload',
    path: '/upload',
    label: 'Upload',
    shortLabel: 'Upload',
    title: 'Upload Notice',
    description: 'Prepare a school notice for plain-language breakdown and task extraction.',
  },
  {
    id: 'analysis',
    path: '/analysis',
    label: 'Analysis',
    shortLabel: 'Analysis',
    title: 'Analysis Result',
    description: 'Structured summary, key dates, and plain-language notes from a school notice.',
  },
  {
    id: 'checklist',
    path: '/checklist',
    label: 'Checklist',
    shortLabel: 'Checklist',
    title: 'Action Checklist',
    description: 'Track forms, permissions, deadlines, and reminders for students and parents.',
  },
  {
    id: 'about',
    path: '/about',
    label: 'About',
    shortLabel: 'About',
    title: 'About NoticeLens AI',
    description: 'How NoticeLens AI helps families stay informed and organized.',
  },
] as const;

export const NOT_FOUND_PAGE: PageDefinition = {
  id: 'not-found',
  path: '/404',
  label: 'Not Found',
  shortLabel: '404',
  title: 'Page Not Found',
  description: 'The requested NoticeLens AI page could not be found.',
};

export function normalizePathname(pathname: string): string {
  const trimmed = pathname.trim();
  if (!trimmed || trimmed === '/') {
    return '/';
  }
  const withoutTrailing = trimmed.replace(/\/+$/, '');
  return withoutTrailing.startsWith('/') ? withoutTrailing : `/${withoutTrailing}`;
}

export function resolveRoute(pathname: string): PageId {
  const normalized = normalizePathname(pathname);
  const match = PAGES.find((page) => page.path === normalized);
  return match ? match.id : 'not-found';
}

export function getPageMeta(pageId: PageId): PageDefinition {
  if (pageId === 'not-found') {
    return NOT_FOUND_PAGE;
  }
  return PAGES.find((page) => page.id === pageId) ?? PAGES[0];
}

export function getBreadcrumb(pageId: PageId): string[] {
  if (pageId === 'home') {
    return ['NoticeLens AI', 'Dashboard'];
  }
  const meta = getPageMeta(pageId);
  return ['NoticeLens AI', meta.title];
}
