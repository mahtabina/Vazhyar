import { computeNextSendSlot, validateScheduleSettings } from '../shared/schedule';
import { parseWordRow, type WordRow } from '../shared/words';
import { rowToSettings } from './scheduler';
import { checkRateLimit, rateLimitResponse } from './security';
import type { Env, SubscriptionRow } from './types';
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

async function getCallerDevice(
  request: Request,
  url: URL,
  env: Env,
): Promise<SubscriptionRow | null> {
  const token = readSessionToken(request, url);
  if (!token) return null;
  const tokenHash = await sha256Hex(token);
  return env.DB.prepare('SELECT * FROM subscriptions WHERE owner_token_hash = ?')
    .bind(tokenHash)
    .first<SubscriptionRow>();
}

function serializeDevice(row: SubscriptionRow) {
  const settings = rowToSettings(row);
  return {
    settings,
    onboardingDone: row.onboarding_done === 1,
    nextSendAt: row.next_send_at,
    nextSlotKey: row.next_slot_key,
    lastSentAt: row.last_sent_at,
    sentCount: row.sent_count ?? 0,
    failedCount: row.failed_count ?? 0,
    lastError: row.last_error,
  };
}

export async function handleGetDevice(request: Request, url: URL, env: Env): Promise<Response> {
  const row = await getCallerDevice(request, url, env);
  if (!row) {
    return jsonResponse({ ok: false, error: 'دستگاهی ثبت نشده است.' }, 404);
  }

  const rl = await checkRateLimit(env, 'device_read', row.owner_token_hash, 60, 60_000);
  if (!rl.allowed) return rateLimitResponse(rl.retryAfterSeconds);

  const { results: receivedRows } = await env.DB.prepare(
    `SELECT w.id, w.word, w.word_with_diacritics, w.level, w.meaning, w.instead_of, w.examples_json, w.synonyms_json, w.usage_note, w.verse_json, w.status, w.created_at, w.updated_at
     FROM sent_words sw
     INNER JOIN words w ON w.id = sw.word_id
     WHERE sw.subscription_id = ? AND w.status = 'approved'
     ORDER BY sw.sent_at DESC
     LIMIT 200`,
  )
    .bind(row.id)
    .all<WordRow>();

  return jsonResponse({
    ok: true,
    device: serializeDevice(row),
    receivedWords: receivedRows.map(parseWordRow),
  });
}

export async function handleUpdateDeviceSettings(
  request: Request,
  url: URL,
  env: Env,
): Promise<Response> {
  if (!isSameOriginPost(request, url)) {
    return jsonResponse({ ok: false, error: 'درخواست نامعتبر (Origin).' }, 403);
  }

  const row = await getCallerDevice(request, url, env);
  if (!row) {
    return jsonResponse({ ok: false, error: 'دستگاهی ثبت نشده است.' }, 404);
  }

  const rl = await checkRateLimit(env, 'device_settings', row.owner_token_hash, 30, 60_000);
  if (!rl.allowed) return rateLimitResponse(rl.retryAfterSeconds);

  let body: unknown;
  try {
    body = await readJsonBody(request);
  } catch {
    return jsonResponse({ ok: false, error: 'بدنه‌ی درخواست نامعتبر است.' }, 400);
  }

  const validated = validateScheduleSettings(body);
  if (!validated.ok || !validated.data) {
    return jsonResponse({ ok: false, error: validated.error ?? 'تنظیمات نامعتبر است.' }, 400);
  }

  const settings = validated.data;
  const now = Date.now();
  // Settings changes reschedule immediately.
  const nextSlot = computeNextSendSlot(now, settings);
  const onboardingDone =
    body && typeof body === 'object' && 'onboardingDone' in body
      ? (body as Record<string, unknown>).onboardingDone
        ? 1
        : 0
      : row.onboarding_done;

  await env.DB.prepare(
    `UPDATE subscriptions
     SET levels_json = ?,
         per_day = ?,
         start_hour = ?,
         end_hour = ?,
         timezone = ?,
         paused = ?,
         next_send_at = ?,
         next_slot_key = ?,
         retry_count = 0,
         onboarding_done = ?,
         updated_at = ?
     WHERE id = ?`,
  )
    .bind(
      JSON.stringify(settings.levels),
      settings.perDay,
      settings.startHour,
      settings.endHour,
      settings.timeZone,
      settings.paused ? 1 : 0,
      nextSlot?.nextSendAt ?? null,
      nextSlot?.slotKey ?? null,
      onboardingDone,
      now,
      row.id,
    )
    .run();

  const updated: SubscriptionRow = {
    ...row,
    levels_json: JSON.stringify(settings.levels),
    per_day: settings.perDay,
    start_hour: settings.startHour,
    end_hour: settings.endHour,
    timezone: settings.timeZone,
    paused: settings.paused ? 1 : 0,
    next_send_at: nextSlot?.nextSendAt ?? null,
    next_slot_key: nextSlot?.slotKey ?? null,
    retry_count: 0,
    onboarding_done: onboardingDone,
    updated_at: now,
  };

  return jsonResponse({
    ok: true,
    device: serializeDevice(updated),
  });
}

// Called on every app open to verify subscription existence & keys on the server.
export async function handleVerifyDevice(
  request: Request,
  url: URL,
  env: Env,
): Promise<Response> {
  if (!isSameOriginPost(request, url)) {
    return jsonResponse({ ok: false, error: 'درخواست نامعتبر (Origin).' }, 403);
  }

  let body: unknown;
  try {
    body = await readJsonBody(request);
  } catch {
    return jsonResponse({ ok: false, error: 'بدنه‌ی درخواست نامعتبر است.' }, 400);
  }

  const input = validateSubscriptionInput(body);
  if (!input) {
    return jsonResponse({ ok: false, needsResubscribe: true, error: 'اطلاعات اشتراک نامعتبر است.' }, 400);
  }

  const keysHash = await computeKeysHash(input.endpoint, input.keys.p256dh, input.keys.auth);
  const existingToken = readSessionToken(request, url);
  const existingTokenHash = existingToken ? await sha256Hex(existingToken) : null;

  const row = await env.DB.prepare('SELECT * FROM subscriptions WHERE endpoint = ?')
    .bind(input.endpoint)
    .first<SubscriptionRow>();

  if (!row) {
    return jsonResponse({ ok: false, needsResubscribe: true, error: 'اشتراک در سرور موجود نیست.' }, 404);
  }

  const ownsByCookie =
    existingTokenHash !== null && constantTimeEqual(row.owner_token_hash, existingTokenHash);
  const ownsByKeys = constantTimeEqual(row.keys_hash, keysHash);

  if (!ownsByCookie && !ownsByKeys) {
    return jsonResponse({ ok: false, needsResubscribe: true, error: 'عدم تطابق مالکیت اشتراک.' }, 403);
  }

  const rl = await checkRateLimit(env, 'device_verify', row.owner_token_hash, 30, 60_000);
  if (!rl.allowed) return rateLimitResponse(rl.retryAfterSeconds);

  let sessionToken = existingToken;
  let ownerTokenHash = row.owner_token_hash;
  let shouldSetCookie = false;

  if (!ownsByCookie || !sessionToken) {
    sessionToken = generateRandomToken();
    ownerTokenHash = await sha256Hex(sessionToken);
    shouldSetCookie = true;
  }

  const now = Date.now();
  const settings = rowToSettings(row);
  const nextSlot =
    row.next_send_at === null && !settings.paused ? computeNextSendSlot(now, settings) : null;

  await env.DB.prepare(
    `UPDATE subscriptions
     SET p256dh = ?,
         auth = ?,
         keys_hash = ?,
         owner_token_hash = ?,
         expiration_time = ?,
         next_send_at = COALESCE(?, next_send_at),
         next_slot_key = COALESCE(?, next_slot_key),
         updated_at = ?
     WHERE id = ?`,
  )
    .bind(
      input.keys.p256dh,
      input.keys.auth,
      keysHash,
      ownerTokenHash,
      input.expirationTime,
      nextSlot?.nextSendAt ?? null,
      nextSlot?.slotKey ?? null,
      now,
      row.id,
    )
    .run();

  const headers: Record<string, string> = {};
  if (shouldSetCookie && sessionToken) {
    headers['Set-Cookie'] = buildSessionCookieHeader(url, sessionToken);
  }

  return jsonResponse(
    {
      ok: true,
      verified: true,
      device: serializeDevice({
        ...row,
        next_send_at: nextSlot?.nextSendAt ?? row.next_send_at,
        next_slot_key: nextSlot?.slotKey ?? row.next_slot_key,
      }),
    },
    200,
    headers,
  );
}

export async function handleDeleteDevice(
  request: Request,
  url: URL,
  env: Env,
): Promise<Response> {
  if (!isSameOriginPost(request, url)) {
    return jsonResponse({ ok: false, error: 'درخواست نامعتبر (Origin).' }, 403);
  }

  const row = await getCallerDevice(request, url, env);
  if (!row) {
    return jsonResponse(
      { ok: true, deleted: false },
      200,
      { 'Set-Cookie': clearSessionCookieHeader(url) },
    );
  }

  const rl = await checkRateLimit(env, 'device_delete', row.owner_token_hash, 10, 60_000);
  if (!rl.allowed) return rateLimitResponse(rl.retryAfterSeconds);

  await env.DB.batch([
    env.DB.prepare('DELETE FROM sent_words WHERE subscription_id = ?').bind(row.id),
    env.DB.prepare('DELETE FROM delivery_log WHERE subscription_id = ?').bind(row.id),
    env.DB.prepare('DELETE FROM scheduled_notifications WHERE subscription_id = ?').bind(row.id),
    env.DB.prepare('DELETE FROM subscriptions WHERE id = ?').bind(row.id),
  ]);

  return jsonResponse(
    { ok: true, deleted: true },
    200,
    { 'Set-Cookie': clearSessionCookieHeader(url) },
  );
}
