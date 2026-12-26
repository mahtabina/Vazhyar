// Service Worker for Persian Daily Vocabulary PWA (iOS 16.4+ Web Push + offline app shell).
// - Always calls showNotification() inside the push event (required by WebKit / Apple Push).
// - Navigates directly to the exact word URL (/?word=<id>) on notificationclick.
// - Caches app shell and self-hosted Vazirmatn fonts for offline reading.

const CACHE_NAME = 'word-daily-shell-v2';
const DEFAULT_TITLE = 'واژه‌ی امروز';
const DEFAULT_BODY = 'آزرم: شرم و حیا';
const DEFAULT_URL = '/';

const PRECACHE_URLS = [
  '/',
  '/index.html',
  '/manifest.webmanifest',
  '/icon.svg',
  '/icon-192.png',
  '/icon-512.png',
  '/apple-touch-icon.png',
  '/fonts/Vazirmatn-Regular.woff2',
  '/fonts/Vazirmatn-Medium.woff2',
  '/fonts/Vazirmatn-Bold.woff2',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE_NAME);
      await Promise.allSettled(PRECACHE_URLS.map((url) => cache.add(url)));
      await self.skipWaiting();
    })(),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)));
      await self.clients.claim();
    })(),
  );
});

function sanitizeSameOriginUrl(candidate) {
  if (typeof candidate !== 'string' || !candidate.trim()) {
    return DEFAULT_URL;
  }
  try {
    const resolved = new URL(candidate, self.location.origin);
    if (resolved.origin === self.location.origin) {
      return resolved.pathname + resolved.search + resolved.hash;
    }
  } catch {
    // Fall back to root if payload URL is malformed.
  }
  return DEFAULT_URL;
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  // Never cache API responses or the protected review page in SW cache.
  if (
    url.pathname.startsWith('/api/') ||
    url.pathname.startsWith('/review') ||
    url.pathname === '/sw.js'
  ) {
    return;
  }

  // Navigation requests (e.g., / or /?word=w01-azarm): network-first, fall back to cached shell.
  if (request.mode === 'navigate') {
    event.respondWith(
      (async () => {
        try {
          const response = await fetch(request);
          if (response.ok) {
            const cache = await caches.open(CACHE_NAME);
            cache.put('/index.html', response.clone());
          }
          return response;
        } catch {
          const cache = await caches.open(CACHE_NAME);
          return (
            (await cache.match('/index.html')) ||
            (await cache.match('/')) ||
            new Response('آفلاین هستید.', {
              status: 503,
              headers: { 'Content-Type': 'text/plain; charset=utf-8' },
            })
          );
        }
      })(),
    );
    return;
  }

  // Static assets (CSS/JS/fonts/icons): stale-while-revalidate.
  event.respondWith(
    (async () => {
      const cache = await caches.open(CACHE_NAME);
      const cached = await cache.match(request);
      const networkPromise = fetch(request)
        .then((response) => {
          if (response && response.ok && response.status === 200) {
            cache.put(request, response.clone());
          }
          return response;
        })
        .catch(() => cached);

      return cached || networkPromise;
    })(),
  );
});

self.addEventListener('push', (event) => {
  let title = DEFAULT_TITLE;
  let body = DEFAULT_BODY;
  let targetUrl = DEFAULT_URL;
  let tag = 'word-of-the-day';

  if (event.data) {
    try {
      const payload = event.data.json();
      if (payload && typeof payload === 'object') {
        if (typeof payload.title === 'string' && payload.title.trim()) {
          title = payload.title.trim();
        }
        if (typeof payload.body === 'string' && payload.body.trim()) {
          body = payload.body.trim();
        }
        if (typeof payload.tag === 'string' && payload.tag.trim()) {
          tag = payload.tag.trim();
        }
        targetUrl = sanitizeSameOriginUrl(payload.url);
      }
    } catch {
      const text = event.data.text();
      if (text && text.trim()) {
        body = text.trim();
      }
    }
  }

  event.waitUntil(
    self.registration.showNotification(title, {
      body,
      lang: 'fa',
      dir: 'rtl',
      icon: '/icon-192.png',
      badge: '/icon-192.png',
      tag,
      renotify: true,
      data: { url: targetUrl },
    }),
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const targetUrl = sanitizeSameOriginUrl(event.notification?.data?.url);
  const fullUrl = new URL(targetUrl, self.location.origin).href;

  event.waitUntil(
    (async () => {
      const windowClients = await self.clients.matchAll({
        type: 'window',
        includeUncontrolled: true,
      });

      for (const client of windowClients) {
        if (client.url.startsWith(self.location.origin) && 'focus' in client) {
          if ('navigate' in client && client.url !== fullUrl) {
            try {
              await client.navigate(fullUrl);
            } catch {
              // Ignore navigate failure and still focus the open window.
            }
          }
          await client.focus();
          return;
        }
      }

      if (self.clients.openWindow) {
        await self.clients.openWindow(fullUrl);
      }
    })(),
  );
});
