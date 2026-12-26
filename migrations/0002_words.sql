-- Migration 0002: Words table for Phase 1 Persian daily vocabulary content.
-- Keep in sync with schema.sql.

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
