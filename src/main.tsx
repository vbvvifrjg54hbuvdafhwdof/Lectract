import { createRoot } from 'react-dom/client';
import { registerSW } from 'virtual:pwa-register';
import App from './App.tsx';
import { initPWAListeners } from './hooks/usePWA';
import { initSafeAreaHandling } from './utils/safeArea';
import './index.css';

initSafeAreaHandling();
initPWAListeners();

if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  registerSW({
    immediate: true,
    onOfflineReady() {
      window.dispatchEvent(new CustomEvent('lextract:sw-offline-ready'));
    },
    onNeedRefresh() {
      window.dispatchEvent(new CustomEvent('lextract:sw-need-refresh'));
    },
  });
}

createRoot(document.getElementById('root')!).render(<App />);
