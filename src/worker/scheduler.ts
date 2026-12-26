import {
  DEFAULT_SCHEDULE_SETTINGS,
  DEFAULT_TIME_ZONE,
  MAX_RETRY_ATTEMPTS,
  computeNextSendSlot,
  computeRetryBackoffMs,
  isSlotTooLate,
  isValidTimeZone,
  pickNextWordId,
  type ScheduleSettings,
} from '../shared/schedule';
import { isValidWordLevel, type WordLevel, type WordRow } from '../shared/words';
import { readVapidKeys, sendWebPush, type SendPushResult } from './push';
import type { Env, SubscriptionRow } from './types';

export const CRON_BATCH_LIMIT = 25;

export function rowToSettings(row: SubscriptionRow): ScheduleSettings {
  let levels: WordLevel[] = DEFAULT_SCHEDULE_SETTINGS.levels;
  try {
    const parsed = JSON.parse(row.levels_json);
    if (Array.isArray(parsed)) {
      const valid = Array.from(new Set(parsed.filter(isValidWordLevel))).sort() as WordLevel[];
      if (valid.length > 0) levels = valid;
    }
  } catch {
    levels = DEFAULT_SCHEDULE_SETTINGS.levels;
  }

  const perDay =
    Number.isInteger(row.per_day) && row.per_day >= 1 && row.per_day <= 10
      ? row.per_day
      : DEFAULT_SCHEDULE_SETTINGS.perDay;
  const startHour =
    Number.isInteger(row.start_hour) && row.start_hour >= 0 && row.start_hour <= 23
      ? row.start_hour
      : DEFAULT_SCHEDULE_SETTINGS.startHour;
  const endHour =
    Number.isInteger(row.end_hour) && row.end_hour >= 0 && row.end_hour <= 23
      ? row.end_hour
      : DEFAULT_SCHEDULE_SETTINGS.endHour;
  const timeZone = isValidTimeZone(row.timezone) ? row.timezone : DEFAULT_TIME_ZONE;

  return {
    levels,
    perDay,
    startHour,
    endHour,
    timeZone,
    paused: row.paused === 1,
  };
}

function conciseMeaning(meaning: string): string {
  const clean = meaning.replace(/\s+/g, ' ').trim();
  return clean.length > 110 ? `${clean.slice(0, 107).trimEnd()}…` : clean;
}

async function claimSlot(
  env: Env,
  subscriptionId: string,
  slotKey: string,
  scheduledFor: number,
  nowMs: number,
): Promise<{ claimed: boolean; attempts: number }> {
  const logId = crypto.randomUUID();
  const insertRes = await env.DB.prepare(
    `INSERT OR IGNORE INTO delivery_log (id, subscription_id, slot_key, word_id, status, attempts, scheduled_for, created_at, updated_at)
     VALUES (?, ?, ?, NULL, 'claimed', 1, ?, ?, ?)`,
  )
    .bind(logId, subscriptionId, slotKey, scheduledFor, nowMs, nowMs)
    .run();

  if ((insertRes.meta?.changes ?? 0) === 1) {
    return { claimed: true, attempts: 1 };
  }

  // Allow reclaiming ONLY rows explicitly scheduled for retry.
  const retryClaim = await env.DB.prepare(
    `UPDATE delivery_log
     SET status = 'claimed', attempts = attempts + 1, updated_at = ?
     WHERE subscription_id = ? AND slot_key = ? AND status = 'retry'`,
  )
    .bind(nowMs, subscriptionId, slotKey)
    .run();

  if ((retryClaim.meta?.changes ?? 0) === 1) {
    const row = await env.DB.prepare(
      'SELECT attempts FROM delivery_log WHERE subscription_id = ? AND slot_key = ?',
    )
      .bind(subscriptionId, slotKey)
      .first<{ attempts: number }>();
    return { claimed: true, attempts: row?.attempts ?? 2 };
  }

  return { claimed: false, attempts: 0 };
}

async function selectWordForSubscription(
  env: Env,
  subscriptionId: string,
  levels: WordLevel[],
  nowMs: number,
): Promise<{ word: WordRow | null }> {
  const placeholders = levels.map(() => '?').join(', ');
  const { results: pool } = await env.DB.prepare(
    `SELECT id, word, word_with_diacritics, level, meaning, instead_of, examples_json, synonyms_json, usage_note, verse_json, status, created_at, updated_at
     FROM words
     WHERE status = 'approved' AND level IN (${placeholders})
     ORDER BY level ASC, id ASC`,
  )
    .bind(...levels)
    .all<WordRow>();

  if (pool.length === 0) return { word: null };

  const { results: sentRows } = await env.DB.prepare(
    'SELECT word_id FROM sent_words WHERE subscription_id = ?',
  )
    .bind(subscriptionId)
    .all<{ word_id: string }>();

  const sentSet = new Set(sentRows.map((r) => r.word_id));
  const { word, cycleReset } = pickNextWordId(pool, sentSet);
  if (!word) return { word: null };

  if (cycleReset) {
    // Only clear sent records belonging to this level pool so switching levels stays clean.
    const poolIds = pool.map((w) => w.id);
    const idPlaceholders = poolIds.map(() => '?').join(', ');
    await env.DB.prepare(
      `DELETE FROM sent_words WHERE subscription_id = ? AND word_id IN (${idPlaceholders})`,
    )
      .bind(subscriptionId, ...poolIds)
      .run();
  }

  // Remember the word only after sending succeeds (handled by caller).
  void nowMs;
  return { word };
}

async function advanceSubscriptionToNextSlot(
  env: Env,
  row: SubscriptionRow,
  settings: ScheduleSettings,
  nowMs: number,
  extra: { sentDelta?: number; failedDelta?: number; lastError?: string | null; lastSentAt?: number } = {},
): Promise<void> {
  const nextSlot = computeNextSendSlot(nowMs, settings);
  await env.DB.prepare(
    `UPDATE subscriptions
     SET next_send_at = ?,
         next_slot_key = ?,
         retry_count = 0,
         sent_count = sent_count + ?,
         failed_count = failed_count + ?,
         last_sent_at = COALESCE(?, last_sent_at),
         last_error = ?,
         updated_at = ?
     WHERE id = ?`,
  )
    .bind(
      nextSlot?.nextSendAt ?? null,
      nextSlot?.slotKey ?? null,
      extra.sentDelta ?? 0,
      extra.failedDelta ?? 0,
      extra.lastSentAt ?? null,
      extra.lastError === undefined ? null : extra.lastError,
      nowMs,
      row.id,
    )
    .run();
}

export interface BatchSummary {
  processed: number;
  sent: number;
  failed: number;
  retried: number;
  dropped: number;
  deleted: number;
  skipped: number;
}

export type PushSenderFn = (
  subscription: {
    endpoint: string;
    expirationTime: number | null;
    keys: { p256dh: string; auth: string };
  },
  content: { title: string; body: string; url: string; tag?: string },
  env: Env,
  options?: { ttl?: number; urgency?: 'low' | 'normal' | 'high' },
) => Promise<SendPushResult>;

export async function processDueScheduledWords(
  env: Env,
  nowMs = Date.now(),
  sender: PushSenderFn = sendWebPush,
): Promise<BatchSummary> {
  const summary: BatchSummary = {
    processed: 0,
    sent: 0,
    failed: 0,
    retried: 0,
    dropped: 0,
    deleted: 0,
    skipped: 0,
  };

  if (sender === sendWebPush && !readVapidKeys(env)) {
    console.warn('Skipping daily word cron: VAPID keys are not configured.');
    return summary;
  }

  const { results } = await env.DB.prepare(
    `SELECT * FROM subscriptions
     WHERE paused = 0 AND next_send_at IS NOT NULL AND next_send_at <= ?
     ORDER BY next_send_at ASC
     LIMIT ?`,
  )
    .bind(nowMs, CRON_BATCH_LIMIT)
    .all<SubscriptionRow>();

  for (const row of results) {
    summary.processed++;
    const settings = rowToSettings(row);
    const scheduledFor = row.next_send_at ?? nowMs;
    const slotKey = row.next_slot_key ?? `${Math.floor(scheduledFor / 60_000)}`;

    // Drop very late slots instead of bursting stale notifications.
    if (isSlotTooLate(scheduledFor, nowMs)) {
      await env.DB.prepare(
        `INSERT OR IGNORE INTO delivery_log (id, subscription_id, slot_key, word_id, status, attempts, error, scheduled_for, created_at, updated_at)
         VALUES (?, ?, ?, NULL, 'dropped', 0, 'slot_too_late', ?, ?, ?)`,
      )
        .bind(crypto.randomUUID(), row.id, slotKey, scheduledFor, nowMs, nowMs)
        .run();
      await advanceSubscriptionToNextSlot(env, row, settings, nowMs, {
        lastError: 'نوبت دیرتر از حد مجاز رد شد.',
      });
      summary.dropped++;
      continue;
    }

    // Atomic claim keyed by UNIQUE(subscription_id, slot_key).
    const claim = await claimSlot(env, row.id, slotKey, scheduledFor, nowMs);
    if (!claim.claimed) {
      summary.skipped++;
      continue;
    }

    const { word } = await selectWordForSubscription(env, row.id, settings.levels, nowMs);
    if (!word) {
      await env.DB.prepare(
        "UPDATE delivery_log SET status = 'dropped', error = 'no_approved_words', updated_at = ? WHERE subscription_id = ? AND slot_key = ?",
      )
        .bind(nowMs, row.id, slotKey)
        .run();
      await advanceSubscriptionToNextSlot(env, row, settings, nowMs, {
        lastError: 'واژه‌ی تأییدشده‌ای برای سطح انتخاب‌شده وجود ندارد.',
      });
      summary.dropped++;
      continue;
    }

    let result: SendPushResult;
    try {
      result = await sender(
        {
          endpoint: row.endpoint,
          expirationTime: row.expiration_time,
          keys: { p256dh: row.p256dh, auth: row.auth },
        },
        {
          title: `واژه‌ی امروز: ${word.word}`,
          body: conciseMeaning(word.meaning),
          url: `/?word=${encodeURIComponent(word.id)}`,
          tag: `word-${word.id}`,
        },
        env,
        { ttl: 3600, urgency: 'normal' },
      );
    } catch (err) {
      result = {
        ok: false,
        status: 500,
        expired: false,
        retryable: true,
        retryAfterMs: null,
        error: err instanceof Error ? err.message.slice(0, 200) : 'Network error',
      };
    }

    if (result.ok) {
      const sentAt = Date.now();
      await env.DB.batch([
        env.DB.prepare(
          "UPDATE delivery_log SET status = 'sent', word_id = ?, http_status = ?, error = NULL, updated_at = ? WHERE subscription_id = ? AND slot_key = ?",
        ).bind(word.id, result.status, sentAt, row.id, slotKey),
        env.DB.prepare(
          'INSERT OR REPLACE INTO sent_words (subscription_id, word_id, sent_at) VALUES (?, ?, ?)',
        ).bind(row.id, word.id, sentAt),
      ]);
      await advanceSubscriptionToNextSlot(env, row, settings, sentAt, {
        sentDelta: 1,
        lastSentAt: sentAt,
        lastError: null,
      });
      summary.sent++;
      continue;
    }

    if (result.expired) {
      await env.DB.batch([
        env.DB.prepare(
          "UPDATE delivery_log SET status = 'failed', word_id = ?, http_status = ?, error = ?, updated_at = ? WHERE subscription_id = ? AND slot_key = ?",
        ).bind(word.id, result.status, result.error ?? `HTTP ${result.status}`, nowMs, row.id, slotKey),
        env.DB.prepare('DELETE FROM subscriptions WHERE id = ?').bind(row.id),
      ]);
      summary.deleted++;
      summary.failed++;
      continue;
    }

    if (result.retryable && claim.attempts < MAX_RETRY_ATTEMPTS) {
      const delayMs = result.retryAfterMs ?? computeRetryBackoffMs(claim.attempts);
      const retryAt = nowMs + delayMs;
      await env.DB.batch([
        env.DB.prepare(
          "UPDATE delivery_log SET status = 'retry', word_id = ?, http_status = ?, error = ?, updated_at = ? WHERE subscription_id = ? AND slot_key = ?",
        ).bind(word.id, result.status, result.error ?? `HTTP ${result.status}`, nowMs, row.id, slotKey),
        env.DB.prepare(
          `UPDATE subscriptions
           SET next_send_at = ?,
               retry_count = ?,
               failed_count = failed_count + 1,
               last_error = ?,
               updated_at = ?
           WHERE id = ?`,
        ).bind(retryAt, claim.attempts, result.error ?? `HTTP ${result.status}`, nowMs, row.id),
      ]);
      summary.retried++;
      continue;
    }

    // Permanent failure or retry limit reached -> mark failed and advance to next fresh slot.
    await env.DB.prepare(
      "UPDATE delivery_log SET status = 'failed', word_id = ?, http_status = ?, error = ?, updated_at = ? WHERE subscription_id = ? AND slot_key = ?",
    )
      .bind(word.id, result.status, result.error ?? `HTTP ${result.status}`, nowMs, row.id, slotKey)
      .run();
    await advanceSubscriptionToNextSlot(env, row, settings, nowMs, {
      failedDelta: 1,
      lastError: result.error ?? `HTTP ${result.status}`,
    });
    summary.failed++;
  }

  return summary;
}
