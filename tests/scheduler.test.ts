import assert from 'node:assert/strict';
import test from 'node:test';
import {
  LATE_SLOT_DROP_MS,
  MINUTE_MS,
  computeNextSendSlot,
  computeRetryBackoffMs,
  computeWindowSlotsForLocalDate,
  getLocalParts,
  isSlotTooLate,
  parseRetryAfterMs,
  pickNextWordId,
  validateScheduleSettings,
  zonedLocalToUtcMs,
} from '../src/shared/schedule';
import { processDueScheduledWords, type PushSenderFn } from '../src/worker/scheduler';
import type { Env, SubscriptionRow } from '../src/worker/types';
import type { WordRow } from '../src/shared/words';

test('computeWindowSlotsForLocalDate spreads sends evenly inside daytime window', () => {
  const slots = computeWindowSlotsForLocalDate(
    { year: 2026, month: 6, day: 15 },
    { perDay: 2, startHour: 9, endHour: 21, timeZone: 'Asia/Tehran' },
  );
  assert.equal(slots.length, 2);
  const p0 = getLocalParts(slots[0].nextSendAt, 'Asia/Tehran');
  const p1 = getLocalParts(slots[1].nextSendAt, 'Asia/Tehran');
  assert.equal(p0.hour, 12);
  assert.equal(p0.minute, 0);
  assert.equal(p1.hour, 18);
  assert.equal(p1.minute, 0);
  assert.equal(slots[0].slotKey, '2026-06-15#0');
  assert.equal(slots[1].slotKey, '2026-06-15#1');
});

test('midnight-crossing window spreads across midnight and picks active overnight slot', () => {
  const settings = {
    levels: [1] as (1 | 2 | 3)[],
    perDay: 4,
    startHour: 22,
    endHour: 6,
    timeZone: 'Asia/Tehran',
    paused: false,
  };
  const slots = computeWindowSlotsForLocalDate({ year: 2026, month: 12, day: 25 }, settings);
  const localHours = slots.map((s) => getLocalParts(s.nextSendAt, 'Asia/Tehran').hour);
  assert.deepEqual(localHours, [23, 1, 3, 5]);

  // At 00:30 local on Dec 26, next slot should be 01:00 from Dec 25's overnight window!
  const nowUtc = zonedLocalToUtcMs(
    { year: 2026, month: 12, day: 26, hour: 0, minute: 30 },
    'Asia/Tehran',
  );
  const next = computeNextSendSlot(nowUtc, settings);
  assert.ok(next);
  const nextLocal = getLocalParts(next.nextSendAt, 'Asia/Tehran');
  assert.equal(nextLocal.day, 26);
  assert.equal(nextLocal.hour, 1);
  assert.equal(nextLocal.minute, 0);
  assert.equal(next.slotKey, '2026-12-25#1');
});

test('DST transitions in America/New_York resolve accurate local wall-clock hours', () => {
  // Spring forward day (2026-03-08: 2:00 AM jumps to 3:00 AM; 23-hour day)
  const springUtc = zonedLocalToUtcMs(
    { year: 2026, month: 3, day: 8, hour: 12, minute: 0 },
    'America/New_York',
  );
  const springLocal = getLocalParts(springUtc, 'America/New_York');
  assert.equal(springLocal.hour, 12);
  assert.equal(springLocal.minute, 0);

  // Fall back day (2026-11-01: 2:00 AM repeats; 25-hour day)
  const fallUtc = zonedLocalToUtcMs(
    { year: 2026, month: 11, day: 1, hour: 18, minute: 0 },
    'America/New_York',
  );
  const fallLocal = getLocalParts(fallUtc, 'America/New_York');
  assert.equal(fallLocal.hour, 18);
  assert.equal(fallLocal.minute, 0);

  // Overnight window across DST spring-forward stays strictly ordered and valid
  const springSlots = computeWindowSlotsForLocalDate(
    { year: 2026, month: 3, day: 7 },
    { perDay: 2, startHour: 22, endHour: 6, timeZone: 'America/New_York' },
  );
  assert.ok(springSlots[1].nextSendAt > springSlots[0].nextSendAt);
});

test('paused schedule returns null and settings validation enforces bounds', () => {
  const paused = computeNextSendSlot(Date.now(), {
    levels: [1],
    perDay: 3,
    startHour: 9,
    endHour: 21,
    timeZone: 'UTC',
    paused: true,
  });
  assert.equal(paused, null);

  assert.equal(
    validateScheduleSettings({
      levels: [1, 2],
      perDay: 11,
      startHour: 9,
      endHour: 21,
      timeZone: 'UTC',
      paused: false,
    }).ok,
    false,
  );
  assert.equal(
    validateScheduleSettings({
      levels: [],
      perDay: 1,
      startHour: 9,
      endHour: 21,
      timeZone: 'UTC',
      paused: false,
    }).ok,
    false,
  );
  assert.equal(
    validateScheduleSettings({
      levels: [1],
      perDay: 1,
      startHour: 9,
      endHour: 21,
      timeZone: 'Not/A_Zone',
      paused: false,
    }).ok,
    false,
  );
});

test('parseRetryAfterMs, backoff, and late-slot drop helpers work accurately', () => {
  const now = Date.UTC(2026, 5, 1, 12, 0, 0);
  assert.equal(parseRetryAfterMs('120', now), 120_000);
  assert.equal(parseRetryAfterMs('5', now), 15_000); // clamped min 15s
  assert.equal(parseRetryAfterMs('99999', now), 30 * MINUTE_MS); // clamped max 30m
  assert.equal(
    parseRetryAfterMs(new Date(now + 90_000).toUTCString(), now),
    90_000,
  );
  assert.ok(computeRetryBackoffMs(1) < computeRetryBackoffMs(2));
  assert.ok(computeRetryBackoffMs(2) < computeRetryBackoffMs(3));
  assert.equal(isSlotTooLate(now - LATE_SLOT_DROP_MS - 1, now), true);
  assert.equal(isSlotTooLate(now - LATE_SLOT_DROP_MS + 1000, now), false);
});

test('pickNextWordId never repeats until entire level pool is exhausted', () => {
  const pool = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
  const sent = new Set<string>();

  for (let i = 0; i < 3; i++) {
    const res = pickNextWordId(pool, sent, () => 0);
    assert.ok(res.word);
    assert.equal(res.cycleReset, false);
    assert.ok(!sent.has(res.word.id));
    sent.add(res.word.id);
  }

  // Now pool is exhausted -> resets cycle cleanly
  const next = pickNextWordId(pool, sent, () => 0);
  assert.ok(next.word);
  assert.equal(next.cycleReset, true);
});

// In-memory stateful D1 mock supporting delivery_log UNIQUE(subscription_id, slot_key),
// sent_words, words, and subscriptions for testing cron atomicity, retries, and 410 cleanup.
function createSchedulerD1(
  initialSubs: SubscriptionRow[],
  initialWords: WordRow[],
) {
  const subs = new Map(initialSubs.map((s) => [s.id, { ...s }]));
  const words = new Map(initialWords.map((w) => [w.id, { ...w }]));
  const sentWords = new Set<string>(); // `${subId}::${wordId}`
  const logs = new Map<
    string,
    {
      id: string;
      subscription_id: string;
      slot_key: string;
      word_id: string | null;
      status: string;
      attempts: number;
      http_status: number | null;
      error: string | null;
      scheduled_for: number;
      created_at: number;
      updated_at: number;
    }
  >();

  const makeStmt = (sql: string, binds: unknown[] = []) => ({
    bind: (...args: unknown[]) => makeStmt(sql, args),
    first: async <T = Record<string, unknown>>(): Promise<T | null> => {
      if (sql.includes('SELECT attempts FROM delivery_log')) {
        const [subId, slotKey] = binds;
        const row = logs.get(`${subId}::${slotKey}`);
        return row ? ({ attempts: row.attempts } as T) : null;
      }
      return null;
    },
    all: async <T = Record<string, unknown>>() => {
      if (sql.includes('FROM subscriptions') && sql.includes('next_send_at <=')) {
        const [nowMs, limit] = binds as [number, number];
        const due = Array.from(subs.values())
          .filter((s) => s.paused === 0 && s.next_send_at !== null && s.next_send_at <= nowMs)
          .sort((a, b) => (a.next_send_at ?? 0) - (b.next_send_at ?? 0))
          .slice(0, limit);
        return { results: due as T[], success: true, meta: {} };
      }
      if (sql.includes('FROM words') && sql.includes("status = 'approved'")) {
        const allowedLevels = new Set(binds as number[]);
        const pool = Array.from(words.values()).filter(
          (w) => w.status === 'approved' && allowedLevels.has(w.level),
        );
        return { results: pool as T[], success: true, meta: {} };
      }
      if (sql.includes('SELECT word_id FROM sent_words')) {
        const subId = String(binds[0]);
        const list = Array.from(sentWords)
          .filter((k) => k.startsWith(`${subId}::`))
          .map((k) => ({ word_id: k.split('::')[1] }));
        return { results: list as T[], success: true, meta: {} };
      }
      return { results: [] as T[], success: true, meta: {} };
    },
    run: async () => {
      if (sql.includes('INSERT OR IGNORE INTO delivery_log')) {
        const isDropped = sql.includes("'dropped'");
        const [id, subId, slotKey, scheduledFor, createdAt, updatedAt] = binds as [
          string,
          string,
          string,
          number,
          number,
          number,
        ];
        const key = `${subId}::${slotKey}`;
        if (logs.has(key)) return { success: true, meta: { changes: 0 } };
        logs.set(key, {
          id,
          subscription_id: subId,
          slot_key: slotKey,
          word_id: null,
          status: isDropped ? 'dropped' : 'claimed',
          attempts: isDropped ? 0 : 1,
          http_status: null,
          error: isDropped ? 'slot_too_late' : null,
          scheduled_for: scheduledFor,
          created_at: createdAt,
          updated_at: updatedAt,
        });
        return { success: true, meta: { changes: 1 } };
      }
      if (sql.includes("UPDATE delivery_log") && sql.includes("status = 'claimed'") && sql.includes("status = 'retry'")) {
        const [updatedAt, subId, slotKey] = binds as [number, string, string];
        const row = logs.get(`${subId}::${slotKey}`);
        if (!row || row.status !== 'retry') return { success: true, meta: { changes: 0 } };
        row.status = 'claimed';
        row.attempts += 1;
        row.updated_at = updatedAt;
        return { success: true, meta: { changes: 1 } };
      }
      if (sql.includes("UPDATE delivery_log") && sql.includes("status = 'sent'")) {
        const [wordId, httpStatus, updatedAt, subId, slotKey] = binds as [string, number, number, string, string];
        const row = logs.get(`${subId}::${slotKey}`);
        if (row) {
          row.status = 'sent';
          row.word_id = wordId;
          row.http_status = httpStatus;
          row.error = null;
          row.updated_at = updatedAt;
        }
        return { success: true, meta: { changes: row ? 1 : 0 } };
      }
      if (sql.includes("UPDATE delivery_log") && sql.includes("status = 'retry'")) {
        const [wordId, httpStatus, error, updatedAt, subId, slotKey] = binds as [
          string,
          number,
          string,
          number,
          string,
          string,
        ];
        const row = logs.get(`${subId}::${slotKey}`);
        if (row) {
          row.status = 'retry';
          row.word_id = wordId;
          row.http_status = httpStatus;
          row.error = error;
          row.updated_at = updatedAt;
        }
        return { success: true, meta: { changes: row ? 1 : 0 } };
      }
      if (sql.includes("UPDATE delivery_log") && sql.includes("status = 'failed'")) {
        const [wordId, httpStatus, error, updatedAt, subId, slotKey] = binds as [
          string,
          number,
          string,
          number,
          string,
          string,
        ];
        const row = logs.get(`${subId}::${slotKey}`);
        if (row) {
          row.status = 'failed';
          row.word_id = wordId;
          row.http_status = httpStatus;
          row.error = error;
          row.updated_at = updatedAt;
        }
        return { success: true, meta: { changes: row ? 1 : 0 } };
      }
      if (sql.includes('INSERT OR REPLACE INTO sent_words')) {
        const [subId, wordId] = binds as [string, string];
        sentWords.add(`${subId}::${wordId}`);
        return { success: true, meta: { changes: 1 } };
      }
      if (sql.includes('DELETE FROM subscriptions WHERE id = ?')) {
        const id = String(binds[0]);
        const existed = subs.delete(id);
        return { success: true, meta: { changes: existed ? 1 : 0 } };
      }
      if (sql.includes('UPDATE subscriptions') && sql.includes('retry_count = ?')) {
        const [nextSendAt, retryCount, lastError, updatedAt, id] = binds as [
          number,
          number,
          string,
          number,
          string,
        ];
        const s = subs.get(id);
        if (s) {
          s.next_send_at = nextSendAt;
          s.retry_count = retryCount;
          s.failed_count += 1;
          s.last_error = lastError;
          s.updated_at = updatedAt;
        }
        return { success: true, meta: { changes: s ? 1 : 0 } };
      }
      if (sql.includes('UPDATE subscriptions') && sql.includes('sent_count = sent_count + ?')) {
        const [
          nextSendAt,
          nextSlotKey,
          sentDelta,
          failedDelta,
          lastSentAt,
          lastError,
          updatedAt,
          id,
        ] = binds as [number | null, string | null, number, number, number | null, string | null, number, string];
        const s = subs.get(id);
        if (s) {
          s.next_send_at = nextSendAt;
          s.next_slot_key = nextSlotKey;
          s.retry_count = 0;
          s.sent_count += sentDelta;
          s.failed_count += failedDelta;
          if (lastSentAt !== null) s.last_sent_at = lastSentAt;
          s.last_error = lastError;
          s.updated_at = updatedAt;
        }
        return { success: true, meta: { changes: s ? 1 : 0 } };
      }
      return { success: true, meta: { changes: 0 } };
    },
  });

  const db = {
    prepare: (sql: string) => makeStmt(sql),
    batch: async (stmts: Array<{ run: () => Promise<unknown> }>) => {
      const out = [];
      for (const st of stmts) out.push(await st.run());
      return out;
    },
    exec: async () => ({ count: 0, duration: 0 }),
    dump: async () => new ArrayBuffer(0),
  } as unknown as D1Database;

  return { db, subs, logs, sentWords };
}

function makeSub(id: string, nextSendAt: number, slotKey: string): SubscriptionRow {
  return {
    id,
    endpoint: `https://push.example/${id}`,
    p256dh: 'p'.repeat(80),
    auth: 'a'.repeat(24),
    keys_hash: 'h',
    owner_token_hash: `tok-${id}`,
    expiration_time: null,
    levels_json: '[1]',
    per_day: 1,
    start_hour: 9,
    end_hour: 21,
    timezone: 'UTC',
    paused: 0,
    next_send_at: nextSendAt,
    next_slot_key: slotKey,
    retry_count: 0,
    last_sent_at: null,
    sent_count: 0,
    failed_count: 0,
    last_error: null,
    onboarding_done: 1,
    created_at: 1,
    updated_at: 1,
  };
}

function makeWord(id: string): WordRow {
  return {
    id,
    word: 'آزرم',
    word_with_diacritics: 'آزَرم',
    level: 1,
    meaning: 'شرم و حیای محترمانه',
    instead_of: 'خجالت',
    examples_json: '["a","b"]',
    synonyms_json: '["حیا"]',
    usage_note: 'یادداشت',
    verse_json: null,
    status: 'approved',
    created_at: 1,
    updated_at: 1,
  };
}

test('cron prevents duplicate sends on overlapping runs, retries 429 with Retry-After, drops very late slots, and deletes 410', async () => {
  const now = Date.UTC(2026, 11, 26, 12, 0, 0);

  // 1. Overlapping run deduplication
  const d1Dup = createSchedulerD1(
    [makeSub('s1', now - 1000, '2026-12-26#0')],
    [makeWord('w1')],
  );
  let sendCount = 0;
  const senderOk: PushSenderFn = async () => {
    sendCount++;
    return { ok: true, status: 201, expired: false, retryable: false, retryAfterMs: null };
  };
  const envDup = { DB: d1Dup.db } as Env;
  await processDueScheduledWords(envDup, now, senderOk);
  // Force same slot back to due to simulate an overlapping cron run trying to re-send the exact same slotKey
  d1Dup.subs.get('s1')!.next_send_at = now - 1000;
  d1Dup.subs.get('s1')!.next_slot_key = '2026-12-26#0';
  const second = await processDueScheduledWords(envDup, now, senderOk);
  assert.equal(sendCount, 1);
  assert.equal(second.skipped, 1);
  assert.equal(d1Dup.subs.get('s1')!.sent_count, 1);

  // 2. Retry 429 honoring Retry-After
  const d1Retry = createSchedulerD1(
    [makeSub('s2', now - 1000, '2026-12-26#0')],
    [makeWord('w1')],
  );
  const envRetry = { DB: d1Retry.db } as Env;
  const sender429: PushSenderFn = async () => ({
    ok: false,
    status: 429,
    expired: false,
    retryable: true,
    retryAfterMs: 120_000,
    error: 'HTTP 429: rate limited',
  });
  const r1 = await processDueScheduledWords(envRetry, now, sender429);
  assert.equal(r1.retried, 1);
  assert.equal(d1Retry.subs.get('s2')!.next_send_at, now + 120_000);
  assert.equal(d1Retry.subs.get('s2')!.failed_count, 1);
  assert.equal(d1Retry.logs.get('s2::2026-12-26#0')?.status, 'retry');
  // Next tick after Retry-After succeeds
  const r2 = await processDueScheduledWords(envRetry, now + 120_000, senderOk);
  assert.equal(r2.sent, 1);
  assert.equal(d1Retry.logs.get('s2::2026-12-26#0')?.status, 'sent');

  // 3. Late slot (> 2h) dropped without sending
  const d1Late = createSchedulerD1(
    [makeSub('s3', now - LATE_SLOT_DROP_MS - 60_000, '2026-12-26#0')],
    [makeWord('w1')],
  );
  const envLate = { DB: d1Late.db } as Env;
  const before = sendCount;
  const lateRes = await processDueScheduledWords(envLate, now, senderOk);
  assert.equal(lateRes.dropped, 1);
  assert.equal(sendCount, before);
  assert.ok((d1Late.subs.get('s3')!.next_send_at ?? 0) > now);

  // 4. 410 Gone deletes subscription immediately
  const d1Gone = createSchedulerD1(
    [makeSub('s4', now - 1000, '2026-12-26#0')],
    [makeWord('w1')],
  );
  const envGone = { DB: d1Gone.db } as Env;
  const sender410: PushSenderFn = async () => ({
    ok: false,
    status: 410,
    expired: true,
    retryable: false,
    retryAfterMs: null,
    error: 'HTTP 410',
  });
  const goneRes = await processDueScheduledWords(envGone, now, sender410);
  assert.equal(goneRes.deleted, 1);
  assert.equal(d1Gone.subs.has('s4'), false);
});
