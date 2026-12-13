import { createRoot } from 'react-dom/client';
import { registerSW } from 'virtual:pwa-register';
import App from './App.tsx';
import { ErrorBoundary } from './components/ErrorBoundary.tsx';
import './index.css';

registerSW({
  immediate: true,
  onRegisteredSW(_swUrl, registration) {
    if (registration && typeof window !== 'undefined') {
      window.setTimeout(() => {
        void registration.update().catch(() => {});
      }, 2500);
    }
  },
  onRegisterError() {
    // Ignore SW registration errors in restricted preview/iframe contexts
  },
});

createRoot(document.getElementById('root')!).render(
  <ErrorBoundary>
    <App />
  </ErrorBoundary>
);
