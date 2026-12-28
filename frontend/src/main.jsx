import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './index.css';
import './design-system.css';
import App from './App.jsx';

createRoot(document.getElementById('root')).render(
  <StrictMode>
    <App />
  </StrictMode>
);

// ── PWA Service Worker Registration & Auto-Update ────────────────────────────
if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker
      .register('/sw.js')
      .then((reg) => {
        // Auto-check for updates whenever page is loaded or focused
        reg.update();

        reg.onupdatefound = () => {
          const installingWorker = reg.installing;
          if (installingWorker) {
            installingWorker.onstatechange = () => {
              if (installingWorker.state === 'installed' && navigator.serviceWorker.controller) {
                console.log('[PWA] New version ready! Will activate on next visit.');
              }
            };
          }
        };
      })
      .catch((err) => {
        console.warn('[PWA] SW registration notice:', err);
      });
  });
}
