import {createRoot} from 'react-dom/client';
import App from './App.tsx';
import {ErrorBoundary} from './components/ui/ErrorBoundary.tsx';
import './index.css';

createRoot(document.getElementById('root')!).render(
  <ErrorBoundary
    fullPage
    fallbackTitle="Something went wrong loading NoticeLens AI"
    fallbackMessage="An unexpected error interrupted the application. Reload the page to continue."
  >
    <App />
  </ErrorBoundary>,
);
