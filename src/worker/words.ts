import {
  isValidWordLevel,
  isValidWordStatus,
  parseWordRow,
  validateWordPatch,
  type WordRow,
} from '../shared/words';
import type { Env } from './types';
import {
  bytesToBase64Url,
  constantTimeEqual,
  isLocalHttpRequest,
  isSameOriginPost,
  readJsonBody,
  sha256Hex,
} from './validation';

const REVIEW_COOKIE_HTTPS = '__Host-review_session';
const REVIEW_COOKIE_LOCAL = 'review_session';
const REVIEW_SESSION_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const REVIEW_SESSION_MAX_AGE = 24 * 60 * 60;

function jsonResponse(
  body: Record<string, unknown>,
  status = 200,
  extraHeaders?: Record<string, string>,
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'X-Robots-Tag': 'noindex, nofollow',
      ...extraHeaders,
    },
  });
}

function getConfiguredReviewSecret(env: Env): string | null {
  const secret = env.REVIEW_SECRET?.trim();
  if (!secret || secret.length < 8 || secret.startsWith('REPLACE_WITH_')) {
    return null;
  }
  return secret;
}

function getReviewCookieName(url: URL): string {
  return isLocalHttpRequest(url) ? REVIEW_COOKIE_LOCAL : REVIEW_COOKIE_HTTPS;
}

function buildReviewCookie(url: URL, token: string): string {
  const name = getReviewCookieName(url);
  const secureFlag = isLocalHttpRequest(url) ? '' : '; Secure';
  return `${name}=${token}; HttpOnly${secureFlag}; SameSite=Lax; Path=/; Max-Age=${REVIEW_SESSION_MAX_AGE}`;
}

function clearReviewCookie(url: URL): string {
  const name = getReviewCookieName(url);
  const secureFlag = isLocalHttpRequest(url) ? '' : '; Secure';
  return `${name}=; HttpOnly${secureFlag}; SameSite=Lax; Path=/; Max-Age=0`;
}

function readCookieValue(request: Request, targetName: string): string | null {
  const cookieHeader = request.headers.get('Cookie');
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    if (part.slice(0, idx).trim() === targetName) {
      return part.slice(idx + 1).trim() || null;
    }
  }
  return null;
}

async function importHmacKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(`word-review-session-v1:${secret}`),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
}

async function signReviewSession(secret: string, now = Date.now()): Promise<string> {
  const expiresAt = now + REVIEW_SESSION_TTL_MS;
  const nonceBytes = new Uint8Array(16);
  crypto.getRandomValues(nonceBytes);
  const nonce = bytesToBase64Url(nonceBytes);
  const payload = `${expiresAt}.${nonce}`;
  const key = await importHmacKey(secret);
  const sig = new Uint8Array(
    await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(payload)),
  );
  return `${payload}.${bytesToBase64Url(sig)}`;
}

async function verifyReviewSession(token: string, secret: string): Promise<boolean> {
  const parts = token.split('.');
  if (parts.length !== 3) return false;
  const [expRaw, nonce, providedSig] = parts;
  const exp = Number(expRaw);
  if (!Number.isFinite(exp) || exp <= Date.now() || !nonce || !providedSig) {
    return false;
  }
  const payload = `${expRaw}.${nonce}`;
  const key = await importHmacKey(secret);
  const expectedSigBytes = new Uint8Array(
    await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(payload)),
  );
  const expectedSig = bytesToBase64Url(expectedSigBytes);
  return constantTimeEqual(providedSig, expectedSig);
}

async function isReviewAuthorized(request: Request, url: URL, env: Env): Promise<Response | null> {
  const secret = getConfiguredReviewSecret(env);
  if (!secret) {
    return jsonResponse(
      { ok: false, error: 'رمز صفحه‌ی بازبینی (REVIEW_SECRET) روی سرور تنظیم نشده است.' },
      503,
    );
  }

  // Option 1: Authorization: Bearer <REVIEW_SECRET> (for scripts/review-word.mjs)
  const authHeader = request.headers.get('Authorization');
  if (authHeader?.startsWith('Bearer ')) {
    const provided = authHeader.slice('Bearer '.length).trim();
    const [providedHash, expectedHash] = await Promise.all([
      sha256Hex(provided),
      sha256Hex(secret),
    ]);
    if (constantTimeEqual(providedHash, expectedHash)) {
      return null;
    }
    return jsonResponse({ ok: false, error: 'رمز بازبینی نادرست است.' }, 401);
  }

  // Option 2: Signed HttpOnly session cookie (for /review web UI)
  const cookieToken = readCookieValue(request, getReviewCookieName(url));
  if (cookieToken && (await verifyReviewSession(cookieToken, secret))) {
    return null;
  }

  return jsonResponse({ ok: false, error: 'برای دسترسی باید رمز بازبینی را وارد کنید.' }, 401);
}

// Public production endpoint: serves ONLY approved words.
export async function handlePublicGetWords(url: URL, env: Env): Promise<Response> {
  const levelParam = url.searchParams.get('level');
  let query =
    "SELECT id, word, word_with_diacritics, level, meaning, instead_of, examples_json, synonyms_json, usage_note, verse_json, status, created_at, updated_at FROM words WHERE status = 'approved'";
  const binds: unknown[] = [];

  if (levelParam !== null && levelParam !== '') {
    const parsedLevel = Number(levelParam);
    if (!isValidWordLevel(parsedLevel)) {
      return jsonResponse({ ok: false, error: 'سطح باید ۱، ۲ یا ۳ باشد.' }, 400);
    }
    query += ' AND level = ?';
    binds.push(parsedLevel);
  }

  query += ' ORDER BY level ASC, id ASC';
  const stmt = binds.length > 0 ? env.DB.prepare(query).bind(...binds) : env.DB.prepare(query);
  const { results } = await stmt.all<WordRow>();

  return jsonResponse({
    ok: true,
    words: results.map(parseWordRow),
  });
}

export async function handlePublicGetWordById(wordId: string, env: Env): Promise<Response> {
  if (!wordId || wordId.length > 80 || !/^[a-zA-Z0-9_-]+$/.test(wordId)) {
    return jsonResponse({ ok: false, error: 'شناسه‌ی واژه نامعتبر است.' }, 400);
  }
  const row = await env.DB.prepare(
    "SELECT id, word, word_with_diacritics, level, meaning, instead_of, examples_json, synonyms_json, usage_note, verse_json, status, created_at, updated_at FROM words WHERE id = ? AND status = 'approved'",
  )
    .bind(wordId)
    .first<WordRow>();

  if (!row) {
    return jsonResponse({ ok: false, error: 'واژه‌ی تأییدشده پیدا نشد.' }, 404);
  }

  return jsonResponse({
    ok: true,
    word: parseWordRow(row),
  });
}

export async function handleReviewLogin(request: Request, url: URL, env: Env): Promise<Response> {
  if (!isSameOriginPost(request, url)) {
    return jsonResponse({ ok: false, error: 'درخواست نامعتبر (Origin).' }, 403);
  }

  const secret = getConfiguredReviewSecret(env);
  if (!secret) {
    return jsonResponse(
      { ok: false, error: 'رمز صفحه‌ی بازبینی (REVIEW_SECRET) روی سرور تنظیم نشده است.' },
      503,
    );
  }

  const { checkRateLimit, getClientIpKey, rateLimitResponse } = await import('./security');
  const rl = await checkRateLimit(env, 'review_login', getClientIpKey(request), 10, 5 * 60_000);
  if (!rl.allowed) return rateLimitResponse(rl.retryAfterSeconds);

  let body: unknown;
  try {
    body = await readJsonBody(request);
  } catch {
    return jsonResponse({ ok: false, error: 'بدنه‌ی درخواست نامعتبر است.' }, 400);
  }

  const provided =
    body && typeof body === 'object' && typeof (body as Record<string, unknown>).secret === 'string'
      ? ((body as Record<string, unknown>).secret as string).trim()
      : '';

  const [providedHash, expectedHash] = await Promise.all([
    sha256Hex(provided),
    sha256Hex(secret),
  ]);

  if (!provided || !constantTimeEqual(providedHash, expectedHash)) {
    return jsonResponse({ ok: false, error: 'رمز بازبینی نادرست است.' }, 401);
  }

  const token = await signReviewSession(secret);
  return jsonResponse({ ok: true }, 200, { 'Set-Cookie': buildReviewCookie(url, token) });
}

export async function handleReviewLogout(request: Request, url: URL): Promise<Response> {
  if (!isSameOriginPost(request, url)) {
    return jsonResponse({ ok: false, error: 'درخواست نامعتبر (Origin).' }, 403);
  }
  return jsonResponse({ ok: true }, 200, { 'Set-Cookie': clearReviewCookie(url) });
}

export async function handleReviewListWords(request: Request, url: URL, env: Env): Promise<Response> {
  const denied = await isReviewAuthorized(request, url, env);
  if (denied) return denied;

  const statusParam = url.searchParams.get('status');
  const levelParam = url.searchParams.get('level');

  const conditions: string[] = [];
  const binds: unknown[] = [];

  if (statusParam !== null && statusParam !== '' && statusParam !== 'all') {
    if (!isValidWordStatus(statusParam)) {
      return jsonResponse({ ok: false, error: 'فیلتر وضعیت نامعتبر است.' }, 400);
    }
    conditions.push('status = ?');
    binds.push(statusParam);
  }

  if (levelParam !== null && levelParam !== '' && levelParam !== 'all') {
    const parsedLevel = Number(levelParam);
    if (!isValidWordLevel(parsedLevel)) {
      return jsonResponse({ ok: false, error: 'فیلتر سطح نامعتبر است.' }, 400);
    }
    conditions.push('level = ?');
    binds.push(parsedLevel);
  }

  let query =
    'SELECT id, word, word_with_diacritics, level, meaning, instead_of, examples_json, synonyms_json, usage_note, verse_json, status, created_at, updated_at FROM words';
  if (conditions.length > 0) {
    query += ` WHERE ${conditions.join(' AND ')}`;
  }
  query += ' ORDER BY level ASC, id ASC';

  const stmt = binds.length > 0 ? env.DB.prepare(query).bind(...binds) : env.DB.prepare(query);
  const [{ results }, counts] = await Promise.all([
    stmt.all<WordRow>(),
    env.DB.prepare(
      `SELECT
         COUNT(*) AS total,
         SUM(CASE WHEN status = 'draft' THEN 1 ELSE 0 END) AS draft,
         SUM(CASE WHEN status = 'approved' THEN 1 ELSE 0 END) AS approved
       FROM words`,
    ).first<{ total: number; draft: number | null; approved: number | null }>(),
  ]);

  return jsonResponse({
    ok: true,
    counts: {
      total: counts?.total ?? 0,
      draft: counts?.draft ?? 0,
      approved: counts?.approved ?? 0,
    },
    words: results.map(parseWordRow),
  });
}

export async function handleReviewUpdateWord(
  request: Request,
  url: URL,
  env: Env,
  wordId: string,
): Promise<Response> {
  if (!isSameOriginPost(request, url)) {
    return jsonResponse({ ok: false, error: 'درخواست نامعتبر (Origin).' }, 403);
  }

  const denied = await isReviewAuthorized(request, url, env);
  if (denied) return denied;

  if (!wordId || wordId.length > 80 || !/^[a-zA-Z0-9_-]+$/.test(wordId)) {
    return jsonResponse({ ok: false, error: 'شناسه‌ی واژه نامعتبر است.' }, 400);
  }

  let body: unknown;
  try {
    body = await readJsonBody(request);
  } catch {
    return jsonResponse({ ok: false, error: 'بدنه‌ی درخواست نامعتبر است.' }, 400);
  }

  const validated = validateWordPatch(body);
  if (!validated.ok || !validated.data) {
    return jsonResponse({ ok: false, error: validated.error ?? 'اطلاعات نامعتبر است.' }, 400);
  }

  const d = validated.data;
  const now = Date.now();
  const updateResult = await env.DB.prepare(
    `UPDATE words
     SET word = ?,
         word_with_diacritics = ?,
         level = ?,
         meaning = ?,
         instead_of = ?,
         examples_json = ?,
         synonyms_json = ?,
         usage_note = ?,
         verse_json = ?,
         status = ?,
         updated_at = ?
     WHERE id = ?`,
  )
    .bind(
      d.word,
      d.word_with_diacritics,
      d.level,
      d.meaning,
      d.instead_of,
      JSON.stringify(d.examples),
      JSON.stringify(d.synonyms),
      d.usage_note,
      d.verse ? JSON.stringify(d.verse) : null,
      d.status,
      now,
      wordId,
    )
    .run();

  if ((updateResult.meta?.changes ?? 0) === 0) {
    return jsonResponse({ ok: false, error: 'واژه پیدا نشد.' }, 404);
  }

  return jsonResponse({
    ok: true,
    word: { id: wordId, ...d },
  });
}

export async function handleReviewSetStatus(
  request: Request,
  url: URL,
  env: Env,
  wordId: string,
): Promise<Response> {
  if (!isSameOriginPost(request, url)) {
    return jsonResponse({ ok: false, error: 'درخواست نامعتبر (Origin).' }, 403);
  }

  const denied = await isReviewAuthorized(request, url, env);
  if (denied) return denied;

  if (!wordId || wordId.length > 80 || !/^[a-zA-Z0-9_-]+$/.test(wordId)) {
    return jsonResponse({ ok: false, error: 'شناسه‌ی واژه نامعتبر است.' }, 400);
  }

  let body: unknown;
  try {
    body = await readJsonBody(request);
  } catch {
    return jsonResponse({ ok: false, error: 'بدنه‌ی درخواست نامعتبر است.' }, 400);
  }

  const nextStatus =
    body && typeof body === 'object' ? (body as Record<string, unknown>).status : null;
  if (!isValidWordStatus(nextStatus)) {
    return jsonResponse({ ok: false, error: 'وضعیت باید draft یا approved باشد.' }, 400);
  }

  const res = await env.DB.prepare('UPDATE words SET status = ?, updated_at = ? WHERE id = ?')
    .bind(nextStatus, Date.now(), wordId)
    .run();

  if ((res.meta?.changes ?? 0) === 0) {
    return jsonResponse({ ok: false, error: 'واژه پیدا نشد.' }, 404);
  }

  return jsonResponse({ ok: true, id: wordId, status: nextStatus });
}
