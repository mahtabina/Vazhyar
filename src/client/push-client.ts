import type { ScheduleSettings } from '../shared/schedule';
import type { WordRecord } from '../shared/words';

interface NavigatorWithStandalone extends Navigator {
  standalone?: boolean;
}

export interface DeviceSnapshot {
  settings: ScheduleSettings;
  onboardingDone: boolean;
  nextSendAt: number | null;
  nextSlotKey: string | null;
  lastSentAt: number | null;
  sentCount: number;
  failedCount: number;
  lastError: string | null;
}

export function isIOSDevice(): boolean {
  const ua = navigator.userAgent;
  if (/iPhone|iPad|iPod/i.test(ua)) return true;
  return navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1;
}

export function isStandaloneMode(): boolean {
  const nav = navigator as NavigatorWithStandalone;
  return window.matchMedia('(display-mode: standalone)').matches || nav.standalone === true;
}

export function hasPushSupport(): boolean {
  return (
    'serviceWorker' in navigator &&
    'PushManager' in window &&
    typeof Notification !== 'undefined'
  );
}

export function getNotificationPermission(): string {
  if (typeof Notification === 'undefined') return 'unsupported';
  return Notification.permission;
}

function base64UrlToUint8Array(base64Url: string): Uint8Array<ArrayBuffer> {
  const padding = '='.repeat((4 - (base64Url.length % 4)) % 4);
  const base64 = (base64Url + padding).replaceAll('-', '+').replaceAll('_', '/');
  const raw = atob(base64);
  const buffer = new ArrayBuffer(raw.length);
  const output = new Uint8Array(buffer);
  for (let i = 0; i < raw.length; i++) {
    output[i] = raw.charCodeAt(i);
  }
  return output;
}

async function parseJson<T>(res: Response): Promise<T | null> {
  const ct = res.headers.get('content-type') || '';
  if (!ct.includes('application/json')) return null;
  try {
    return (await res.json()) as T;
  } catch {
    return null;
  }
}

let swRegPromise: Promise<ServiceWorkerRegistration> | null = null;

export function registerServiceWorker(): Promise<ServiceWorkerRegistration> {
  if (!('serviceWorker' in navigator)) {
    return Promise.reject(new Error('مرورگر از Service Worker پشتیبانی نمی‌کند.'));
  }
  if (!swRegPromise) {
    swRegPromise = navigator.serviceWorker
      .register('/sw.js', { scope: '/' })
      .then(() => navigator.serviceWorker.ready);
  }
  return swRegPromise;
}

async function fetchVapidPublicKey(): Promise<string> {
  const res = await fetch('/api/vapid-public-key', {
    method: 'GET',
    cache: 'no-store',
    credentials: 'same-origin',
  });
  const data = await parseJson<{ ok?: boolean; publicKey?: string; error?: string }>(res);
  if (!res.ok || !data?.publicKey) {
    throw new Error(data?.error || `دریافت کلید VAPID ناموفق بود (HTTP ${res.status}).`);
  }
  return data.publicKey;
}

export async function saveSubscription(sub: PushSubscription): Promise<void> {
  const json = sub.toJSON();
  const res = await fetch('/api/subscribe', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'same-origin',
    body: JSON.stringify({
      endpoint: json.endpoint,
      expirationTime: json.expirationTime ?? null,
      keys: {
        p256dh: json.keys?.p256dh,
        auth: json.keys?.auth,
      },
    }),
  });
  const data = await parseJson<{ ok?: boolean; error?: string }>(res);
  if (!res.ok || !data?.ok) {
    throw new Error(data?.error || `ذخیره‌ی اشتراک روی سرور ناموفق بود (HTTP ${res.status}).`);
  }
}

export async function enablePushOnTap(settings: ScheduleSettings): Promise<{
  subscription: PushSubscription;
  device: DeviceSnapshot | null;
}> {
  if (!hasPushSupport()) {
    throw new Error('این مرورگر از اعلان وب پشتیبانی نمی‌کند.');
  }

  // Permission is requested strictly inside a direct user tap handler.
  const permission = await Notification.requestPermission();
  if (permission !== 'granted') {
    throw new Error(
      permission === 'denied'
        ? 'مجوز اعلان مسدود شده است. از تنظیمات دستگاه آن را فعال کنید.'
        : 'مجوز اعلان تأیید نشد.',
    );
  }

  const reg = await registerServiceWorker();
  const publicKey = await fetchVapidPublicKey();

  let sub = await reg.pushManager.getSubscription();
  if (!sub) {
    sub = await reg.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: base64UrlToUint8Array(publicKey),
    });
  }

  await saveSubscription(sub);
  const saved = await updateDeviceSettings({ ...settings, onboardingDone: true });
  return { subscription: sub, device: saved };
}

// Verifies the active PushSubscription on every app open; re-saves or re-subscribes if missing.
export async function verifySubscriptionOnOpen(): Promise<{
  subscription: PushSubscription | null;
  device: DeviceSnapshot | null;
}> {
  if (!hasPushSupport()) return { subscription: null, device: null };

  const reg = await registerServiceWorker();
  let sub = await reg.pushManager.getSubscription();

  if (!sub) {
    if (Notification.permission === 'granted') {
      try {
        const publicKey = await fetchVapidPublicKey();
        sub = await reg.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: base64UrlToUint8Array(publicKey),
        });
        await saveSubscription(sub);
      } catch {
        return { subscription: null, device: null };
      }
    } else {
      return { subscription: null, device: null };
    }
  }

  const json = sub.toJSON();
  const res = await fetch('/api/device/verify', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'same-origin',
    body: JSON.stringify({
      endpoint: json.endpoint,
      expirationTime: json.expirationTime ?? null,
      keys: {
        p256dh: json.keys?.p256dh,
        auth: json.keys?.auth,
      },
    }),
  });

  const data = await parseJson<{
    ok?: boolean;
    needsResubscribe?: boolean;
    device?: DeviceSnapshot;
  }>(res);

  if (res.ok && data?.ok) {
    return { subscription: sub, device: data.device ?? null };
  }

  if (res.status === 404 || res.status === 403 || data?.needsResubscribe) {
    // Re-save current subscription on the server to recover lost/deleted rows cleanly.
    try {
      await saveSubscription(sub);
      const synced = await fetchDeviceSync();
      return { subscription: sub, device: synced?.device ?? null };
    } catch {
      return { subscription: sub, device: null };
    }
  }

  return { subscription: sub, device: null };
}

export async function fetchDeviceSync(): Promise<{
  device: DeviceSnapshot;
  receivedWords: WordRecord[];
} | null> {
  const res = await fetch('/api/device', {
    method: 'GET',
    cache: 'no-store',
    credentials: 'same-origin',
  });
  if (!res.ok) return null;
  const data = await parseJson<{
    ok?: boolean;
    device?: DeviceSnapshot;
    receivedWords?: WordRecord[];
  }>(res);
  if (!data?.ok || !data.device) return null;
  return {
    device: data.device,
    receivedWords: Array.isArray(data.receivedWords) ? data.receivedWords : [],
  };
}

export async function updateDeviceSettings(
  settings: ScheduleSettings & { onboardingDone?: boolean },
): Promise<DeviceSnapshot> {
  const res = await fetch('/api/device/settings', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'same-origin',
    body: JSON.stringify(settings),
  });
  const data = await parseJson<{ ok?: boolean; device?: DeviceSnapshot; error?: string }>(res);
  if (!res.ok || !data?.ok || !data.device) {
    throw new Error(data?.error || `ذخیره‌ی تنظیمات ناموفق بود (HTTP ${res.status}).`);
  }
  return data.device;
}

export async function sendTestNotification(endpoint?: string): Promise<void> {
  const res = await fetch('/api/test', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'same-origin',
    body: JSON.stringify(endpoint ? { endpoint } : {}),
  });
  const data = await parseJson<{ ok?: boolean; error?: string }>(res);
  if (!res.ok || !data?.ok) {
    throw new Error(data?.error || `ارسال اعلان آزمایشی ناموفق بود (HTTP ${res.status}).`);
  }
}

export async function deleteMyDeviceData(): Promise<void> {
  if ('serviceWorker' in navigator) {
    try {
      const reg = await navigator.serviceWorker.getRegistration('/');
      const sub = await reg?.pushManager.getSubscription();
      await sub?.unsubscribe();
    } catch {
      // Continue deleting server-side data even if local unsubscribe fails.
    }
  }
  const res = await fetch('/api/device', {
    method: 'DELETE',
    credentials: 'same-origin',
  });
  const data = await parseJson<{ ok?: boolean; error?: string }>(res);
  if (!res.ok || !data?.ok) {
    throw new Error(data?.error || `پاک کردن داده‌ها ناموفق بود (HTTP ${res.status}).`);
  }
}

export async function fetchApprovedWords(): Promise<WordRecord[]> {
  const res = await fetch('/api/words', {
    method: 'GET',
    cache: 'no-store',
    credentials: 'same-origin',
  });
  if (!res.ok) return [];
  const data = await parseJson<{ ok?: boolean; words?: WordRecord[] }>(res);
  return data?.ok && Array.isArray(data.words) ? data.words : [];
}

export async function fetchApprovedWordById(wordId: string): Promise<WordRecord | null> {
  const res = await fetch(`/api/words/${encodeURIComponent(wordId)}`, {
    method: 'GET',
    cache: 'no-store',
    credentials: 'same-origin',
  });
  if (!res.ok) return null;
  const data = await parseJson<{ ok?: boolean; word?: WordRecord }>(res);
  return data?.ok && data.word ? data.word : null;
}
