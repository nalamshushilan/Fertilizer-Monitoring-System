// Service Worker for Offline Caching & PWA Support
// Cache version is automatically stamped on build by vite.config.js
const CACHE_NAME = /* __CACHE_NAME__ */ 'fms-offline-dev-v1' /* __CACHE_NAME_END__ */;
const RUNTIME_CACHE = 'fms-runtime-v1';

// Built assets injected at build time (valid fallback array in dev mode)
const PRECACHE_ASSETS = /* __PRECACHE_START__ */ [
  '/',
  '/index.html',
  '/manifest.webmanifest',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/icon.svg'
] /* __PRECACHE_END__ */;

const EXTERNAL_CACHE_ORIGINS = [
  'https://cdn.jsdelivr.net',
  'https://fonts.googleapis.com',
  'https://fonts.gstatic.com'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE_NAME);
      const uniqueAssets = Array.from(new Set(['/', '/index.html', '/manifest.webmanifest', ...PRECACHE_ASSETS]));
      await Promise.allSettled(
        uniqueAssets.map(async (url) => {
          try {
            const response = await fetch(new Request(url, { cache: 'reload' }));
            if (response && response.ok) {
              await cache.put(url, response);
            }
          } catch (err) {
            // Skip unreachable URLs during install so installation never fails
          }
        })
      );
      await self.skipWaiting();
    })()
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(
        keys.map((key) => {
          if (key !== CACHE_NAME && key !== RUNTIME_CACHE) {
            return caches.delete(key);
          }
          return null;
        })
      );
      await self.clients.claim();
    })()
  );
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);

  // Never intercept Supabase API calls — IndexedDB & Sync Engine manage offline data
  if (url.hostname.endsWith('supabase.co') || url.pathname.startsWith('/rest/v1')) {
    return;
  }

  // 1. HTML Navigation: Network-first, fall back to cached app shell when offline
  if (request.mode === 'navigate') {
    event.respondWith(
      (async () => {
        try {
          const networkResponse = await fetch(request);
          if (networkResponse && networkResponse.ok) {
            const cache = await caches.open(CACHE_NAME);
            cache.put('/index.html', networkResponse.clone());
          }
          return networkResponse;
        } catch {
          const cache = await caches.open(CACHE_NAME);
          return (
            (await cache.match('/index.html')) ||
            (await cache.match('/')) ||
            Response.error()
          );
        }
      })()
    );
    return;
  }

  // 2. External CDN Libraries (jsPDF, XLSX, Google Fonts): Cache-first with background refresh
  if (EXTERNAL_CACHE_ORIGINS.some((origin) => url.origin === origin)) {
    event.respondWith(
      (async () => {
        const cache = await caches.open(RUNTIME_CACHE);
        const cached = await cache.match(request);
        const networkPromise = fetch(request)
          .then((res) => {
            if (res && (res.ok || res.type === 'opaque')) {
              cache.put(request, res.clone());
            }
            return res;
          })
          .catch(() => null);

        return cached || (await networkPromise) || Response.error();
      })()
    );
    return;
  }

  // 3. Same-Origin Assets (JS, CSS, Icons, Manifest): Cache-first, revalidate in background
  if (url.origin === self.location.origin) {
    event.respondWith(
      (async () => {
        const cache = await caches.open(CACHE_NAME);
        const cached = await cache.match(request);
        if (cached) {
          // Background refresh for non-hashed files (manifest, icons)
          if (!url.pathname.startsWith('/assets/')) {
            fetch(request)
              .then((res) => {
                if (res && res.ok) cache.put(request, res.clone());
              })
              .catch(() => {});
          }
          return cached;
        }

        try {
          const networkRes = await fetch(request);
          if (networkRes && networkRes.ok) {
            cache.put(request, networkRes.clone());
          }
          return networkRes;
        } catch {
          const runtime = await caches.open(RUNTIME_CACHE);
          return (await runtime.match(request)) || Response.error();
        }
      })()
    );
  }
});
