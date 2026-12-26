import { SAMPLE_NOTIFICATION, readVapidKeys, sendWebPush } from './push';
import type { DueNotificationRow, Env, SubscriptionRow } from './types';
import {
  buildSessionCookieHeader,
  clearSessionCookieHeader,
  computeKeysHash,
  constantTimeEqual,
  generateRandomToken,
  isSameOriginPost,
  readJsonBody,
  readSessionToken,
  sha256Hex,
  validateSubscriptionInput,
} from './validation';

const ONE_MINUTE_MS = 60_000;
const CRON_BATCH_LIMIT = 50;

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
      ...extraHeaders,
    },
  });
}

async function getCallerSubscription(
  request: Request,
  url: URL,
  env: Env,
): Promise<SubscriptionRow | null> {
  const token = readSessionToken(request, url);
  if (!token) return null;

  const tokenHash = await sha256Hex(token);
  return env.DB.prepare(
    'SELECT id, endpoint, p256dh, auth, keys_hash, owner_token_hash, expiration_time, created_at, updated_at FROM subscriptions WHERE owner_token_hash = ?',
  )
    .bind(tokenHash)
    .first<SubscriptionRow>();
}

async function deleteSubscriptionAndPending(env: Env, subscriptionId: string): Promise<void> {
  await env.DB.batch([
    env.DB.prepare(
      "DELETE FROM scheduled_notifications WHERE subscription_id = ? AND status IN ('pending', 'sending')",
    ).bind(subscriptionId),
    env.DB.prepare('DELETE FROM subscriptions WHERE id = ?').bind(subscriptionId),
  ]);
}

async function checkBodyEndpointOwnership(
  request: Request,
  ownedEndpoint: string,
): Promise<boolean> {
  try {
    const body = await readJsonBody(request);
    if (!body || typeof body !== 'object') return true;
    const rawEndpoint = (body as Record<string, unknown>).endpoint;
    if (rawEndpoint === undefined || rawEndpoint === null || rawEndpoint === '') return true;
    if (typeof rawEndpoint !== 'string') return false;
    return constantTimeEqual(rawEndpoint.trim(), ownedEndpoint);
  } catch {
    return false;
  }
}

async function handleGetVapidPublicKey(env: Env): Promise<Response> {
  const publicKey = env.VAPID_PUBLIC_KEY?.trim();
  if (!publicKey || publicKey.startsWith('REPLACE_WITH_')) {
    return jsonResponse(
      { ok: false, error: 'کلید عمومی VAPID روی سرور تنظیم نشده است.' },
      503,
    );
  }
  return jsonResponse({ ok: true, publicKey });
}

async function handleSubscribe(request: Request, url: URL, env: Env): Promise<Response> {
  if (!isSameOriginPost(request, url)) {
    return jsonResponse({ ok: false, error: 'درخواست نامعتبر (Origin).' }, 403);
  }

  let parsedBody: unknown;
  try {
    parsedBody = await readJsonBody(request);
  } catch {
    return jsonResponse({ ok: false, error: 'بدنه درخواست JSON نامعتبر است.' }, 400);
  }

  const input = validateSubscriptionInput(parsedBody);
  if (!input) {
    return jsonResponse({ ok: false, error: 'اطلاعات اشتراک اعلان نامعتبر است.' }, 400);
  }

  const now = Date.now();
  const keysHash = await computeKeysHash(input.endpoint, input.keys.p256dh, input.keys.auth);

  const existingToken = readSessionToken(request, url);
  const existingTokenHash = existingToken ? await sha256Hex(existingToken) : null;

  const existingByEndpoint = await env.DB.prepare(
    'SELECT id, endpoint, keys_hash, owner_token_hash FROM subscriptions WHERE endpoint = ?',
  )
    .bind(input.endpoint)
    .first<Pick<SubscriptionRow, 'id' | 'endpoint' | 'keys_hash' | 'owner_token_hash'>>();

  // Issue a fresh random token unless the caller already owns this exact subscription row.
  let sessionToken: string;
  let ownerTokenHash: string;

  if (existingByEndpoint) {
    const ownsByCookie =
      existingTokenHash !== null &&
      constantTimeEqual(existingByEndpoint.owner_token_hash, existingTokenHash);
    // Knowing only the endpoint is not enough; matching p256dh + auth proves browser ownership.
    const ownsByKeys = constantTimeEqual(existingByEndpoint.keys_hash, keysHash);

    if (!ownsByCookie && !ownsByKeys) {
      return jsonResponse({ ok: false, error: 'اجازه‌ی به‌روزرسانی این اشتراک وجود ندارد.' }, 403);
    }

    if (ownsByCookie && existingToken) {
      sessionToken = existingToken;
      ownerTokenHash = existingByEndpoint.owner_token_hash;
    } else {
      sessionToken = generateRandomToken();
      ownerTokenHash = await sha256Hex(sessionToken);
    }

    await env.DB.prepare(
      `UPDATE subscriptions
       SET p256dh = ?, auth = ?, keys_hash = ?, owner_token_hash = ?, expiration_time = ?, updated_at = ?
       WHERE id = ?`,
    )
      .bind(
        input.keys.p256dh,
        input.keys.auth,
        keysHash,
        ownerTokenHash,
        input.expirationTime,
        now,
        existingByEndpoint.id,
      )
      .run();
  } else {
    // If this browser session already had an old subscription, replace its ownership binding.
    if (existingTokenHash) {
      await env.DB.prepare('DELETE FROM subscriptions WHERE owner_token_hash = ?')
        .bind(existingTokenHash)
        .run();
    }

    sessionToken = generateRandomToken();
    ownerTokenHash = await sha256Hex(sessionToken);
    const id = crypto.randomUUID();

    await env.DB.prepare(
      `INSERT INTO subscriptions (id, endpoint, p256dh, auth, keys_hash, owner_token_hash, expiration_time, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(
        id,
        input.endpoint,
        input.keys.p256dh,
        input.keys.auth,
        keysHash,
        ownerTokenHash,
        input.expirationTime,
        now,
        now,
      )
      .run();
  }

  return jsonResponse(
    { ok: true, subscribed: true },
    200,
    { 'Set-Cookie': buildSessionCookieHeader(url, sessionToken) },
  );
}

async function handleTest(request: Request, url: URL, env: Env): Promise<Response> {
  if (!isSameOriginPost(request, url)) {
    return jsonResponse({ ok: false, error: 'درخواست نامعتبر (Origin).' }, 403);
  }

  if (!readVapidKeys(env)) {
    return jsonResponse({ ok: false, error: 'کلیدهای VAPID در سرور تنظیم نشده‌اند.' }, 503);
  }

  const sub = await getCallerSubscription(request, url, env);
  if (!sub) {
    return jsonResponse(
      { ok: false, error: 'اشتراکی برای این دستگاه پیدا نشد. ابتدا یادآوری‌ها را روشن کنید.' },
      404,
    );
  }

  const ownsTarget = await checkBodyEndpointOwnership(request, sub.endpoint);
  if (!ownsTarget) {
    return jsonResponse(
      { ok: false, error: 'فقط می‌توانید برای اشتراک همین دستگاه اعلان بفرستید.' },
      403,
    );
  }

  try {
    const result = await sendWebPush(
      {
        endpoint: sub.endpoint,
        expirationTime: sub.expiration_time,
        keys: { p256dh: sub.p256dh, auth: sub.auth },
      },
      SAMPLE_NOTIFICATION,
      env,
    );

    if (result.expired) {
      await deleteSubscriptionAndPending(env, sub.id);
      return jsonResponse(
        { ok: false, expired: true, status: result.status, error: result.error },
        410,
        { 'Set-Cookie': clearSessionCookieHeader(url) },
      );
    }

    if (!result.ok) {
      return jsonResponse(
        { ok: false, status: result.status, error: result.error ?? 'ارسال اعلان ناموفق بود.' },
        502,
      );
    }

    return jsonResponse({ ok: true, status: result.status });
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'خطای نامشخص در ارسال اعلان';
    return jsonResponse({ ok: false, error: msg }, 500);
  }
}

async function handleSchedule(request: Request, url: URL, env: Env): Promise<Response> {
  if (!isSameOriginPost(request, url)) {
    return jsonResponse({ ok: false, error: 'درخواست نامعتبر (Origin).' }, 403);
  }

  const sub = await getCallerSubscription(request, url, env);
  if (!sub) {
    return jsonResponse(
      { ok: false, error: 'اشتراکی برای این دستگاه پیدا نشد. ابتدا یادآوری‌ها را روشن کنید.' },
      404,
    );
  }

  const ownsTarget = await checkBodyEndpointOwnership(request, sub.endpoint);
  if (!ownsTarget) {
    return jsonResponse(
      { ok: false, error: 'فقط می‌توانید برای اشتراک همین دستگاه اعلان زمان‌بندی کنید.' },
      403,
    );
  }

  const now = Date.now();
  const sendAt = now + ONE_MINUTE_MS;
  const id = crypto.randomUUID();

  await env.DB.prepare(
    `INSERT INTO scheduled_notifications (id, subscription_id, title, body, url, send_at, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
  )
    .bind(
      id,
      sub.id,
      SAMPLE_NOTIFICATION.title,
      SAMPLE_NOTIFICATION.body,
      SAMPLE_NOTIFICATION.url,
      sendAt,
      now,
      now,
    )
    .run();

  return jsonResponse({ ok: true, id, sendAt }, 201);
}

async function processDueNotifications(env: Env): Promise<void> {
  if (!readVapidKeys(env)) {
    console.warn('Skipping scheduled push run: VAPID keys are not configured.');
    return;
  }

  const now = Date.now();
  const { results } = await env.DB.prepare(
    `SELECT
       n.id,
       n.subscription_id,
       n.title,
       n.body,
       n.url,
       n.send_at,
       s.endpoint,
       s.p256dh,
       s.auth,
       s.expiration_time
     FROM scheduled_notifications n
     INNER JOIN subscriptions s ON s.id = n.subscription_id
     WHERE n.status = 'pending' AND n.send_at <= ?
     ORDER BY n.send_at ASC
     LIMIT ?`,
  )
    .bind(now, CRON_BATCH_LIMIT)
    .all<DueNotificationRow>();

  for (const row of results) {
    // Atomic claim prevents duplicate sends if two cron ticks overlap.
    const claim = await env.DB.prepare(
      "UPDATE scheduled_notifications SET status = 'sending', updated_at = ? WHERE id = ? AND status = 'pending'",
    )
      .bind(Date.now(), row.id)
      .run();

    if ((claim.meta?.changes ?? 0) !== 1) {
      continue;
    }

    try {
      const result = await sendWebPush(
        {
          endpoint: row.endpoint,
          expirationTime: row.expiration_time,
          keys: { p256dh: row.p256dh, auth: row.auth },
        },
        { title: row.title, body: row.body, url: row.url },
        env,
      );

      if (result.ok) {
        const sentAt = Date.now();
        await env.DB.prepare(
          "UPDATE scheduled_notifications SET status = 'sent', sent_at = ?, last_error = NULL, updated_at = ? WHERE id = ?",
        )
          .bind(sentAt, sentAt, row.id)
          .run();
      } else if (result.expired) {
        await env.DB.batch([
          env.DB.prepare(
            "UPDATE scheduled_notifications SET status = 'failed', last_error = ?, updated_at = ? WHERE id = ?",
          ).bind(result.error ?? `HTTP ${result.status}`, Date.now(), row.id),
          env.DB.prepare('DELETE FROM subscriptions WHERE id = ?').bind(row.subscription_id),
        ]);
      } else {
        await env.DB.prepare(
          "UPDATE scheduled_notifications SET status = 'failed', last_error = ?, updated_at = ? WHERE id = ?",
        )
          .bind(result.error ?? `HTTP ${result.status}`, Date.now(), row.id)
          .run();
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message.slice(0, 240) : 'Unknown push error';
      await env.DB.prepare(
        "UPDATE scheduled_notifications SET status = 'failed', last_error = ?, updated_at = ? WHERE id = ?",
      )
        .bind(msg, Date.now(), row.id)
        .run();
    }
  }
}

async function serveAssetWithHeaders(request: Request, url: URL, env: Env): Promise<Response> {
  const response = await env.ASSETS.fetch(request);
  const headers = new Headers(response.headers);
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('Referrer-Policy', 'strict-origin-when-cross-origin');

  if (url.pathname === '/sw.js') {
    headers.set('Cache-Control', 'no-cache');
    headers.set('Service-Worker-Allowed', '/');
  } else if (url.pathname === '/manifest.webmanifest') {
    headers.set('Content-Type', 'application/manifest+json; charset=utf-8');
    headers.set('Cache-Control', 'no-cache');
  }

  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === '/api/vapid-public-key' && request.method === 'GET') {
      return handleGetVapidPublicKey(env);
    }
    if (url.pathname === '/api/subscribe' && request.method === 'POST') {
      return handleSubscribe(request, url, env);
    }
    if (url.pathname === '/api/test' && request.method === 'POST') {
      return handleTest(request, url, env);
    }
    if (url.pathname === '/api/schedule' && request.method === 'POST') {
      return handleSchedule(request, url, env);
    }
    if (url.pathname.startsWith('/api/')) {
      return jsonResponse({ ok: false, error: 'مسیر یا متد پشتیبانی نمی‌شود.' }, 404);
    }

    return serveAssetWithHeaders(request, url, env);
  },

  async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(processDueNotifications(env));
  },
};
