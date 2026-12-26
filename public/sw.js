// Minimal Service Worker for Web Push verification (iOS 16.4+ compatible).
// Always calls showNotification() inside the push handler as required by Apple Push / WebKit.

const DEFAULT_TITLE = 'واژه‌ی امروز';
const DEFAULT_BODY = 'آزرم: شرم و حیا';
const DEFAULT_URL = '/';

self.addEventListener('install', (event) => {
  event.waitUntil(self.skipWaiting());
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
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
    // Fall back to root if the payload URL is malformed.
  }
  return DEFAULT_URL;
}

self.addEventListener('push', (event) => {
  let title = DEFAULT_TITLE;
  let body = DEFAULT_BODY;
  let targetUrl = DEFAULT_URL;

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
      tag: 'word-of-the-day',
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
