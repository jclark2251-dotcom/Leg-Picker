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

try {
  const rootEl = document.getElementById('root');
  if (rootEl) {
    createRoot(rootEl).render(
      <ErrorBoundary>
        <App />
      </ErrorBoundary>
    );
  }
} catch (err) {
  console.error('Fatal mount error in main.tsx:', err);
  const rootEl = document.getElementById('root');
  if (rootEl) {
    rootEl.innerHTML = `<div style="padding:24px;font-family:system-ui,-apple-system,sans-serif;text-align:center;color:#1e293b;background:#f8fafc;min-height:100vh;display:flex;flex-direction:column;align-items:center;justify-content:center;"><h2 style="font-size:18px;font-weight:700;margin-bottom:8px;">App Launch Error</h2><p style="font-size:13px;color:#ef4444;max-width:320px;word-break:break-word;margin-bottom:16px;">${err instanceof Error ? err.message : String(err)}</p><button onclick="window.location.reload(true)" style="padding:10px 20px;background:#ff5a1f;color:white;border:none;border-radius:12px;font-weight:600;font-size:14px;cursor:pointer;">Reload App</button></div>`;
  }
}
