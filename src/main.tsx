import { createRoot } from 'react-dom/client';
import { registerSW } from 'virtual:pwa-register';
import App from './App.tsx';
import './index.css';

registerSW({
  immediate: true,
  onRegisterError() {
    // Ignore SW registration errors in restricted preview/iframe contexts
  },
});

createRoot(document.getElementById('root')!).render(<App />);
