/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import {useState} from 'react';
import {PageShell} from './components/layout/PageShell';
import {ErrorBoundary} from './components/ui/ErrorBoundary';
import {useNoticeExtraction} from './hooks/useNoticeExtraction';
import {useRouter} from './hooks/useRouter';
import {useWorkspace} from './hooks/useWorkspace';
import {AboutPage} from './pages/AboutPage';
import {AnalysisPage} from './pages/AnalysisPage';
import {ChecklistPage} from './pages/ChecklistPage';
import {HomePage} from './pages/HomePage';
import {NotFoundPage} from './pages/NotFoundPage';
import {UploadPage} from './pages/UploadPage';

export default function App() {
  const {currentPage, pathname, navigate} = useRouter();
  const {status, data, error, reload} = useWorkspace();
  const extraction = useNoticeExtraction();
  const [selectedNoticeId, setSelectedNoticeId] = useState<string | null>(null);

  return (
    <PageShell currentPage={currentPage} onNavigate={navigate}>
      <ErrorBoundary
        resetKey={currentPage}
        onReturnHome={() => navigate('home')}
      >
        {currentPage === 'home' && (
          <HomePage
            status={status}
            workspace={data}
            error={error}
            onRetry={reload}
            onNavigate={navigate}
            onSelectNotice={setSelectedNoticeId}
          />
        )}
        {currentPage === 'upload' && (
          <UploadPage onNavigate={navigate} extraction={extraction} />
        )}
        {currentPage === 'analysis' && (
          <AnalysisPage
            status={status}
            workspace={data}
            error={error}
            onRetry={reload}
            onNavigate={navigate}
            selectedNoticeId={selectedNoticeId}
            onSelectNotice={setSelectedNoticeId}
            extraction={extraction}
          />
        )}
        {currentPage === 'checklist' && (
          <ChecklistPage
            status={status}
            workspace={data}
            error={error}
            onRetry={reload}
            onNavigate={navigate}
          />
        )}
        {currentPage === 'about' && <AboutPage onNavigate={navigate} />}
        {currentPage === 'not-found' && (
          <NotFoundPage pathname={pathname} onNavigate={navigate} />
        )}
      </ErrorBoundary>
    </PageShell>
  );
}
