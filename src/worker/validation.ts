import type { ValidatedSubscriptionInput } from './types';

const MAX_JSON_BYTES = 8192;
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;
const SESSION_COOKIE_HTTPS = '__Host-push_session';
const SESSION_COOKIE_LOCAL = 'push_session';
const SESSION_MAX_AGE_SECONDS = 60 * 60 * 24 * 365; // 1 year

function isPrivateOrLocalHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host === '0.0.0.0' ||
    host === '::1' ||
    host === '127.0.0.1' ||
    host === '169.254.169.254'
  ) {
    return true;
  }

  // Block IPv4 literals in loopback, link-local, or RFC1918 ranges
  const ipv4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4) {
    const [a, b] = [Number(ipv4[1]), Number(ipv4[2])];
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
  }

  // Block private/link-local IPv6 literals
  if (host.includes(':')) {
    if (host.startsWith('fc') || host.startsWith('fd') || host.startsWith('fe80:')) {
      return true;
    }
  }

  return false;
}

export function isLocalHttpRequest(url: URL): boolean {
  return (
    url.protocol === 'http:' &&
    (url.hostname === 'localhost' || url.hostname === '127.0.0.1')
  );
}

export function getSessionCookieName(url: URL): string {
  return isLocalHttpRequest(url) ? SESSION_COOKIE_LOCAL : SESSION_COOKIE_HTTPS;
}

export function readSessionToken(request: Request, url: URL): string | null {
  const cookieHeader = request.headers.get('Cookie');
  if (!cookieHeader) return null;

  const targetName = getSessionCookieName(url);
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const name = part.slice(0, idx).trim();
    if (name !== targetName) continue;
    const value = part.slice(idx + 1).trim();
    if (value.length >= 32 && value.length <= 128 && BASE64URL_RE.test(value)) {
      return value;
    }
  }
  return null;
}

export function buildSessionCookieHeader(url: URL, token: string): string {
  const name = getSessionCookieName(url);
  const secureFlag = isLocalHttpRequest(url) ? '' : '; Secure';
  return `${name}=${token}; HttpOnly${secureFlag}; SameSite=Lax; Path=/; Max-Age=${SESSION_MAX_AGE_SECONDS}`;
}

export function clearSessionCookieHeader(url: URL): string {
  const name = getSessionCookieName(url);
  const secureFlag = isLocalHttpRequest(url) ? '' : '; Secure';
  return `${name}=; HttpOnly${secureFlag}; SameSite=Lax; Path=/; Max-Age=0`;
}

export function isSameOriginPost(request: Request, url: URL): boolean {
  const origin = request.headers.get('Origin');
  if (origin === null) {
    // Reject missing Origin on browser cross-site attempts if Sec-Fetch-Site says cross-site
    const fetchSite = request.headers.get('Sec-Fetch-Site');
    return fetchSite === null || fetchSite === 'same-origin';
  }
  return origin === url.origin;
}

export async function readJsonBody(request: Request): Promise<unknown> {
  const contentLength = request.headers.get('Content-Length');
  if (contentLength && Number(contentLength) > MAX_JSON_BYTES) {
    throw new Error('حجم درخواست بیش از حد مجاز است.');
  }

  const text = await request.text();
  if (!text) return null;
  if (text.length > MAX_JSON_BYTES) {
    throw new Error('حجم درخواست بیش از حد مجاز است.');
  }

  return JSON.parse(text);
}

export function validatePushEndpoint(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed.length < 16 || trimmed.length > 2048) return null;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  if (parsed.protocol !== 'https:') return null;
  if (parsed.username || parsed.password) return null;
  if (isPrivateOrLocalHost(parsed.hostname)) return null;

  return parsed.href;
}

export function validateSubscriptionInput(raw: unknown): ValidatedSubscriptionInput | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;

  const endpoint = validatePushEndpoint(obj.endpoint);
  if (!endpoint) return null;

  if (!obj.keys || typeof obj.keys !== 'object') return null;
  const keys = obj.keys as Record<string, unknown>;
  const p256dh = typeof keys.p256dh === 'string' ? keys.p256dh.trim() : '';
  const auth = typeof keys.auth === 'string' ? keys.auth.trim() : '';

  if (p256dh.length < 60 || p256dh.length > 120 || !BASE64URL_RE.test(p256dh)) {
    return null;
  }
  if (auth.length < 16 || auth.length > 48 || !BASE64URL_RE.test(auth)) {
    return null;
  }

  let expirationTime: number | null = null;
  if (typeof obj.expirationTime === 'number' && Number.isFinite(obj.expirationTime)) {
    expirationTime = Math.floor(obj.expirationTime);
  }

  return {
    endpoint,
    expirationTime,
    keys: { p256dh, auth },
  };
}

export function generateRandomToken(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return bytesToBase64Url(bytes);
}

export function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
}

export async function sha256Hex(value: string): Promise<string> {
  const encoded = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest('SHA-256', encoded);
  const bytes = new Uint8Array(digest);
  let hex = '';
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  return hex;
}

export async function computeKeysHash(endpoint: string, p256dh: string, auth: string): Promise<string> {
  return sha256Hex(`${endpoint}\n${p256dh}\n${auth}`);
}

export function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}
