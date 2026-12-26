-- D1 SQLite schema for Web Push subscriptions, scheduled notifications, vocabulary words,
-- per-device scheduling, non-repeating history, delivery deduplication, and rate limiting.
-- Keep in sync with migrations/0001_init.sql .. 0004_scheduler_and_settings.sql.

CREATE TABLE IF NOT EXISTS subscriptions (
  id TEXT PRIMARY KEY,
  endpoint TEXT NOT NULL UNIQUE,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  keys_hash TEXT NOT NULL,
  owner_token_hash TEXT NOT NULL UNIQUE,
  expiration_time INTEGER,
  levels_json TEXT NOT NULL DEFAULT '[1]',
  per_day INTEGER NOT NULL DEFAULT 1,
  start_hour INTEGER NOT NULL DEFAULT 9,
  end_hour INTEGER NOT NULL DEFAULT 21,
  timezone TEXT NOT NULL DEFAULT 'Asia/Tehran',
  paused INTEGER NOT NULL DEFAULT 0,
  next_send_at INTEGER,
  next_slot_key TEXT,
  retry_count INTEGER NOT NULL DEFAULT 0,
  last_sent_at INTEGER,
  sent_count INTEGER NOT NULL DEFAULT 0,
  failed_count INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  onboarding_done INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_subscriptions_next_send
  ON subscriptions (paused, next_send_at);

CREATE TABLE IF NOT EXISTS scheduled_notifications (
  id TEXT PRIMARY KEY,
  subscription_id TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  url TEXT NOT NULL,
  send_at INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sending', 'sent', 'failed')),
  sent_at INTEGER,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  FOREIGN KEY (subscription_id) REFERENCES subscriptions(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_scheduled_due
  ON scheduled_notifications (status, send_at);

CREATE INDEX IF NOT EXISTS idx_scheduled_subscription
  ON scheduled_notifications (subscription_id);

CREATE TABLE IF NOT EXISTS words (
  id TEXT PRIMARY KEY,
  word TEXT NOT NULL UNIQUE,
  word_with_diacritics TEXT NOT NULL,
  level INTEGER NOT NULL CHECK (level IN (1, 2, 3)),
  meaning TEXT NOT NULL,
  instead_of TEXT NOT NULL,
  examples_json TEXT NOT NULL,
  synonyms_json TEXT NOT NULL,
  usage_note TEXT NOT NULL,
  verse_json TEXT,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'approved')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_words_status_level
  ON words (status, level);

CREATE TABLE IF NOT EXISTS sent_words (
  subscription_id TEXT NOT NULL,
  word_id TEXT NOT NULL,
  sent_at INTEGER NOT NULL,
  PRIMARY KEY (subscription_id, word_id),
  FOREIGN KEY (subscription_id) REFERENCES subscriptions(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS delivery_log (
  id TEXT PRIMARY KEY,
  subscription_id TEXT NOT NULL,
  slot_key TEXT NOT NULL,
  word_id TEXT,
  status TEXT NOT NULL CHECK (status IN ('claimed', 'sent', 'failed', 'retry', 'dropped')),
  attempts INTEGER NOT NULL DEFAULT 1,
  http_status INTEGER,
  error TEXT,
  scheduled_for INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (subscription_id, slot_key),
  FOREIGN KEY (subscription_id) REFERENCES subscriptions(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_delivery_log_sub_created
  ON delivery_log (subscription_id, created_at DESC);

CREATE TABLE IF NOT EXISTS rate_limits (
  bucket_key TEXT PRIMARY KEY,
  count INTEGER NOT NULL,
  reset_at INTEGER NOT NULL
);
