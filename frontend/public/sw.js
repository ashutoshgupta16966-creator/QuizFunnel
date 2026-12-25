/**
 * Quiz Funnel - PWA Service Worker
 * Strategy:
 * - Network-first with cache fallback for navigation, HTML, JS & CSS bundles (guarantees instant deployment updates)
 * - Stale-while-revalidate for static media assets (icons, SVGs, fonts, images)
 * - Bypass cache completely for all /api/ and websocket connections
 */

const CACHE_NAME = 'quizfunnel-v1.4';

const PRECACHE_ASSETS = [
  '/',
  '/index.html',
  '/manifest.json',
  '/favicon.svg',
  '/icon-192x192.png',
  '/icon-512x512.png',
  '/icon-maskable-192x192.png',
  '/icon-maskable-512x512.png',
];

// ── Install Event ─────────────────────────────────────────────────────────────
self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => {
      return cache.addAll(PRECACHE_ASSETS).catch((err) => {
        console.warn('[SW] Precache partial error:', err);
      });
    })
  );
  self.skipWaiting();
});

// ── Activate Event ───────────────────────────────────────────────────────────
self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) => {
      return Promise.all(
        keys.map((key) => {
          if (key !== CACHE_NAME) {
            console.log('[SW] Clearing outdated cache:', key);
            return caches.delete(key);
          }
        })
      );
    }).then(() => self.clients.claim())
  );
});

// ── Fetch Event ──────────────────────────────────────────────────────────────
self.addEventListener('fetch', (event) => {
  const { request } = event;
  const url = new URL(request.url);

  // 1. Only handle GET requests
  if (request.method !== 'GET') return;

  // 2. Never cache backend API calls, socket.io, or external analytics
  if (url.pathname.startsWith('/api/') || url.pathname.includes('/socket.io/') || url.origin !== self.location.origin) {
    return;
  }

  // 3. Navigation requests (HTML pages) and Code Assets (JS/CSS): Network-first ensuring fresh updates on deploy
  const isCodeAsset = url.pathname.endsWith('.js') || url.pathname.endsWith('.css') || url.pathname.includes('/assets/');
  const isNavigation = request.mode === 'navigate' || request.destination === 'document' || url.pathname === '/' || url.pathname === '/index.html';

  if (isNavigation || isCodeAsset) {
    event.respondWith(
      fetch(request)
        .then((networkResponse) => {
          if (networkResponse && networkResponse.status === 200) {
            const copy = networkResponse.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(request, copy));
          }
          return networkResponse;
        })
        .catch(async () => {
          // Fallback to cached version when offline
          const cached = await caches.match(request);
          if (cached) return cached;
          if (isNavigation) {
            return caches.match('/index.html') || caches.match('/');
          }
        })
    );
    return;
  }

  // 4. Static media assets (SVGs, PNGs, fonts): Stale-While-Revalidate
  event.respondWith(
    caches.match(request).then((cachedResponse) => {
      const fetchPromise = fetch(request)
        .then((networkResponse) => {
          if (networkResponse && networkResponse.status === 200) {
            const copy = networkResponse.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(request, copy));
          }
          return networkResponse;
        })
        .catch(() => cachedResponse);

      // Return cached immediately if found, else wait for network fetch
      return cachedResponse || fetchPromise;
    })
  );
});
