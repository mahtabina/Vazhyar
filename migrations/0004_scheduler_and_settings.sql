-- Migration 0004: Scheduler settings, indexed next_send_at, sent_words tracking,
-- delivery_log with UNIQUE(subscription_id, slot_key), and rate_limits table.
-- Additive only — preserves all existing push subscriptions and Phase 1 words.

ALTER TABLE subscriptions ADD COLUMN levels_json TEXT NOT NULL DEFAULT '[1]';
ALTER TABLE subscriptions ADD COLUMN per_day INTEGER NOT NULL DEFAULT 1;
ALTER TABLE subscriptions ADD COLUMN start_hour INTEGER NOT NULL DEFAULT 9;
ALTER TABLE subscriptions ADD COLUMN end_hour INTEGER NOT NULL DEFAULT 21;
ALTER TABLE subscriptions ADD COLUMN timezone TEXT NOT NULL DEFAULT 'Asia/Tehran';
ALTER TABLE subscriptions ADD COLUMN paused INTEGER NOT NULL DEFAULT 0;
ALTER TABLE subscriptions ADD COLUMN next_send_at INTEGER;
ALTER TABLE subscriptions ADD COLUMN next_slot_key TEXT;
ALTER TABLE subscriptions ADD COLUMN retry_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE subscriptions ADD COLUMN last_sent_at INTEGER;
ALTER TABLE subscriptions ADD COLUMN sent_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE subscriptions ADD COLUMN failed_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE subscriptions ADD COLUMN last_error TEXT;
ALTER TABLE subscriptions ADD COLUMN onboarding_done INTEGER NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS idx_subscriptions_next_send
  ON subscriptions (paused, next_send_at);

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
