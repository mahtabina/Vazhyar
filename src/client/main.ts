// Plain TypeScript front end (no framework) for iPhone Web Push verification.

interface NavigatorWithStandalone extends Navigator {
  standalone?: boolean;
}

interface ApiResponse {
  ok?: boolean;
  publicKey?: string;
  subscribed?: boolean;
  sendAt?: number;
  status?: number;
  expired?: boolean;
  error?: string;
}

const elIosGuide = mustGetElement<HTMLElement>('ios-install-guide');
const elEnableBtn = mustGetElement<HTMLButtonElement>('btn-enable');
const elTestBtn = mustGetElement<HTMLButtonElement>('btn-test');
const elScheduleBtn = mustGetElement<HTMLButtonElement>('btn-schedule');
const elFeedback = mustGetElement<HTMLParagraphElement>('feedback');

const elStatusStandalone = mustGetElement<HTMLElement>('status-standalone');
const elStatusPermission = mustGetElement<HTMLElement>('status-permission');
const elStatusSubscription = mustGetElement<HTMLElement>('status-subscription');
const elStatusError = mustGetElement<HTMLElement>('status-error');

let currentSubscription: PushSubscription | null = null;
let swRegistration: ServiceWorkerRegistration | null = null;
let lastError = '';
let isBusy = false;

function mustGetElement<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) {
    throw new Error(`Missing required element: #${id}`);
  }
  return el as T;
}

function isIOSDevice(): boolean {
  const ua = navigator.userAgent;
  if (/iPhone|iPad|iPod/i.test(ua)) return true;
  // iPadOS 13+ reports Macintosh in userAgent
  return navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1;
}

function isStandaloneMode(): boolean {
  const nav = navigator as NavigatorWithStandalone;
  return (
    window.matchMedia('(display-mode: standalone)').matches ||
    nav.standalone === true
  );
}

function getPermissionState(): string {
  if (typeof Notification === 'undefined') return 'unsupported';
  return Notification.permission;
}

function hasPushSupport(): boolean {
  return (
    'serviceWorker' in navigator &&
    'PushManager' in window &&
    typeof Notification !== 'undefined'
  );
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

function showFeedback(message: string, tone: 'neutral' | 'ok' | 'error' = 'neutral'): void {
  elFeedback.textContent = message;
  elFeedback.dataset.tone = tone;
  elFeedback.hidden = false;
}

function setLastError(message: string): void {
  lastError = message.trim();
  renderStatus();
}

function setBusy(next: boolean): void {
  isBusy = next;
  renderStatus();
}

function permissionLabel(state: string): { text: string; tone: 'ok' | 'warn' | 'error' | '' } {
  switch (state) {
    case 'granted':
      return { text: 'granted (تأیید شده)', tone: 'ok' };
    case 'denied':
      return { text: 'denied (مسدود)', tone: 'error' };
    case 'default':
      return { text: 'default (در انتظار)', tone: 'warn' };
    default:
      return { text: 'unsupported (پشتیبانی نمی‌شود)', tone: 'error' };
  }
}

function renderStatus(): void {
  const ios = isIOSDevice();
  const standalone = isStandaloneMode();
  const permission = getPermissionState();
  const pushSupported = hasPushSupport();

  // iOS non-standalone: show Add to Home Screen steps INSTEAD of the subscribe button.
  const showIosInstallOnly = ios && !standalone;
  elIosGuide.hidden = !showIosInstallOnly;
  elEnableBtn.hidden = showIosInstallOnly;

  elStatusStandalone.textContent = standalone ? 'بله (نصب‌شده)' : ios ? 'خیر (Safari)' : 'خیر (مرورگر)';
  elStatusStandalone.dataset.state = standalone ? 'ok' : ios ? 'warn' : '';

  const perm = permissionLabel(permission);
  elStatusPermission.textContent = perm.text;
  elStatusPermission.dataset.state = perm.tone;

  if (currentSubscription) {
    elStatusSubscription.textContent = 'فعال';
    elStatusSubscription.dataset.state = 'ok';
  } else if (!pushSupported) {
    elStatusSubscription.textContent = 'پشتیبانی نمی‌شود';
    elStatusSubscription.dataset.state = 'error';
  } else {
    elStatusSubscription.textContent = 'ثبت نشده';
    elStatusSubscription.dataset.state = 'warn';
  }

  elStatusError.textContent = lastError || 'ندارد';
  elStatusError.dataset.state = lastError ? 'error' : '';

  elEnableBtn.disabled = isBusy || !pushSupported || permission === 'denied';
  elEnableBtn.textContent = currentSubscription
    ? 'به‌روزرسانی اشتراک یادآوری'
    : 'روشن کردن یادآوری‌ها';

  const canSend = !isBusy && currentSubscription !== null && permission === 'granted';
  elTestBtn.disabled = !canSend;
  elScheduleBtn.disabled = !canSend;
}

async function parseJsonSafe(response: Response): Promise<ApiResponse> {
  const contentType = response.headers.get('content-type') || '';
  if (!contentType.includes('application/json')) {
    return {};
  }
  try {
    return (await response.json()) as ApiResponse;
  } catch {
    return {};
  }
}

async function ensureServiceWorker(): Promise<ServiceWorkerRegistration> {
  if (!('serviceWorker' in navigator)) {
    throw new Error('مرورگر از Service Worker پشتیبانی نمی‌کند.');
  }
  if (!swRegistration) {
    swRegistration = await navigator.serviceWorker.register('/sw.js', { scope: '/' });
  }
  await navigator.serviceWorker.ready;
  return swRegistration;
}

async function fetchVapidPublicKey(): Promise<string> {
  const response = await fetch('/api/vapid-public-key', {
    method: 'GET',
    cache: 'no-store',
    credentials: 'same-origin',
  });
  const data = await parseJsonSafe(response);
  if (!response.ok || !data.publicKey) {
    throw new Error(
      data.error ||
        `دریافت کلید VAPID ناموفق بود (HTTP ${response.status}). اگر در محیط پیش‌نمایش هستید، با wrangler dev اجرا کنید.`,
    );
  }
  return data.publicKey;
}

async function saveSubscriptionOnServer(subscription: PushSubscription): Promise<void> {
  const json = subscription.toJSON();
  const response = await fetch('/api/subscribe', {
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
  const data = await parseJsonSafe(response);
  if (!response.ok || !data.ok) {
    throw new Error(data.error || `ذخیره‌ی اشتراک روی سرور ناموفق بود (HTTP ${response.status}).`);
  }
}

async function handleEnableReminders(): Promise<void> {
  if (!hasPushSupport()) {
    const msg = 'این مرورگر از Web Push پشتیبانی نمی‌کند.';
    setLastError(msg);
    showFeedback(msg, 'error');
    return;
  }

  setBusy(true);
  setLastError('');
  showFeedback('در حال فعال‌سازی یادآوری‌ها…', 'neutral');

  try {
    // Request notification permission strictly in response to user tap.
    const permission = await Notification.requestPermission();
    renderStatus();

    if (permission !== 'granted') {
      const msg =
        permission === 'denied'
          ? 'مجوز اعلان رد شده است. از تنظیمات دستگاه آن را فعال کنید.'
          : 'مجوز اعلان صادر نشد.';
      setLastError(msg);
      showFeedback(msg, 'error');
      return;
    }

    const registration = await ensureServiceWorker();
    const publicKey = await fetchVapidPublicKey();

    let subscription = await registration.pushManager.getSubscription();
    if (!subscription) {
      subscription = await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: base64UrlToUint8Array(publicKey),
      });
    }

    await saveSubscriptionOnServer(subscription);
    currentSubscription = subscription;
    setLastError('');
    showFeedback('یادآوری‌ها فعال شد و اشتراک روی سرور ذخیره گردید.', 'ok');
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'خطای نامشخص در فعال‌سازی یادآوری‌ها.';
    setLastError(msg);
    showFeedback(msg, 'error');
  } finally {
    setBusy(false);
  }
}

async function handleSendTest(): Promise<void> {
  if (!currentSubscription) return;

  setBusy(true);
  setLastError('');
  showFeedback('در حال ارسال اعلان آزمایشی…', 'neutral');

  try {
    const response = await fetch('/api/test', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify({ endpoint: currentSubscription.endpoint }),
    });
    const data = await parseJsonSafe(response);

    if (response.status === 410 || response.status === 404) {
      if (data.expired) {
        await currentSubscription.unsubscribe().catch(() => {});
        currentSubscription = null;
      }
      const msg =
        data.error || 'اشتراک روی سرور پیدا نشد یا منقضی شده است. دوباره روی «روشن کردن یادآوری‌ها» بزنید.';
      setLastError(msg);
      showFeedback(msg, 'error');
      return;
    }

    if (!response.ok || !data.ok) {
      throw new Error(data.error || `ارسال اعلان آزمایشی ناموفق بود (HTTP ${response.status}).`);
    }

    setLastError('');
    showFeedback('اعلان آزمایشی ارسال شد.', 'ok');
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'خطای نامشخص در ارسال اعلان.';
    setLastError(msg);
    showFeedback(msg, 'error');
  } finally {
    setBusy(false);
  }
}

async function handleScheduleOneMinute(): Promise<void> {
  if (!currentSubscription) return;

  setBusy(true);
  setLastError('');
  showFeedback('در حال زمان‌بندی اعلان برای یک دقیقه بعد…', 'neutral');

  try {
    const response = await fetch('/api/schedule', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify({ endpoint: currentSubscription.endpoint }),
    });
    const data = await parseJsonSafe(response);

    if (response.status === 404 || response.status === 410) {
      const msg =
        data.error || 'اشتراک روی سرور پیدا نشد. دوباره روی «روشن کردن یادآوری‌ها» بزنید.';
      setLastError(msg);
      showFeedback(msg, 'error');
      return;
    }

    if (!response.ok || !data.ok) {
      throw new Error(data.error || `زمان‌بندی اعلان ناموفق بود (HTTP ${response.status}).`);
    }

    const sendTime =
      typeof data.sendAt === 'number'
        ? new Date(data.sendAt).toLocaleTimeString('fa-IR', {
            hour: '2-digit',
            minute: '2-digit',
            second: '2-digit',
          })
        : 'یک دقیقه بعد';

    setLastError('');
    showFeedback(
      `اعلان برای ساعت ${sendTime} ثبت شد. می‌توانید برنامه را ببندید تا رسیدن آن را آزمایش کنید.`,
      'ok',
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'خطای نامشخص در زمان‌بندی اعلان.';
    setLastError(msg);
    showFeedback(msg, 'error');
  } finally {
    setBusy(false);
  }
}

async function initialize(): Promise<void> {
  renderStatus();

  if (!hasPushSupport()) {
    if (isIOSDevice() && !isStandaloneMode()) {
      // Expected on iOS Safari outside standalone mode; guide is already displayed.
      return;
    }
    return;
  }

  try {
    const registration = await ensureServiceWorker();
    const existing = await registration.pushManager.getSubscription();
    currentSubscription = existing;
    renderStatus();
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'خطا در راه‌اندازی Service Worker.';
    setLastError(msg);
  }
}

elEnableBtn.addEventListener('click', () => {
  void handleEnableReminders();
});
elTestBtn.addEventListener('click', () => {
  void handleSendTest();
});
elScheduleBtn.addEventListener('click', () => {
  void handleScheduleOneMinute();
});

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') {
    renderStatus();
  }
});

const standaloneMedia = window.matchMedia('(display-mode: standalone)');
if (typeof standaloneMedia.addEventListener === 'function') {
  standaloneMedia.addEventListener('change', renderStatus);
}

void initialize();
