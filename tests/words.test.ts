import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { isValidGanjoorUrl, validateWordPatch, type WordRecord, type WordRow } from '../src/shared/words';
import worker from '../src/worker/index';
import type { Env } from '../src/worker/types';

function loadSeed(): WordRecord[] {
  const seedPath = path.resolve('data/words.seed.json');
  return JSON.parse(fs.readFileSync(seedPath, 'utf8')) as WordRecord[];
}

function createFakeD1(initialRows: WordRow[]): D1Database {
  const rows = initialRows.map((r) => ({ ...r }));

  const makeStmt = (sql: string, binds: unknown[] = []) => ({
    bind: (...args: unknown[]) => makeStmt(sql, args),
    first: async <T = Record<string, unknown>>(): Promise<T | null> => {
      if (sql.includes('COUNT(*) AS total')) {
        return {
          total: rows.length,
          draft: rows.filter((r) => r.status === 'draft').length,
          approved: rows.filter((r) => r.status === 'approved').length,
        } as T;
      }
      return null;
    },
    all: async <T = Record<string, unknown>>() => {
      let filtered = [...rows];
      if (sql.includes("WHERE status = 'approved'")) {
        filtered = filtered.filter((r) => r.status === 'approved');
        if (sql.includes('AND level = ?')) {
          filtered = filtered.filter((r) => r.level === binds[0]);
        }
      } else if (sql.includes('WHERE ')) {
        let idx = 0;
        if (sql.includes('status = ?')) {
          const s = binds[idx++];
          filtered = filtered.filter((r) => r.status === s);
        }
        if (sql.includes('level = ?')) {
          const l = binds[idx++];
          filtered = filtered.filter((r) => r.level === l);
        }
      }
      filtered.sort((a, b) => a.level - b.level || a.id.localeCompare(b.id));
      return { results: filtered as T[], success: true, meta: {} };
    },
    run: async () => {
      if (sql.startsWith('UPDATE words SET status = ?')) {
        const [nextStatus, updatedAt, id] = binds;
        const target = rows.find((r) => r.id === id);
        if (!target) return { success: true, meta: { changes: 0 } };
        target.status = String(nextStatus);
        target.updated_at = Number(updatedAt);
        return { success: true, meta: { changes: 1 } };
      }
      if (sql.includes('UPDATE words') && sql.includes('SET word = ?')) {
        const [
          word,
          word_with_diacritics,
          level,
          meaning,
          instead_of,
          examples_json,
          synonyms_json,
          usage_note,
          verse_json,
          status,
          updated_at,
          id,
        ] = binds;
        const target = rows.find((r) => r.id === id);
        if (!target) return { success: true, meta: { changes: 0 } };
        Object.assign(target, {
          word,
          word_with_diacritics,
          level,
          meaning,
          instead_of,
          examples_json,
          synonyms_json,
          usage_note,
          verse_json,
          status,
          updated_at,
        });
        return { success: true, meta: { changes: 1 } };
      }
      return { success: true, meta: { changes: 0 } };
    },
  });

  return {
    prepare: (sql: string) => makeStmt(sql),
    batch: async () => [],
    exec: async () => ({ count: 0, duration: 0 }),
    dump: async () => new ArrayBuffer(0),
  } as unknown as D1Database;
}

function seedToRows(seed: WordRecord[]): WordRow[] {
  return seed.map((w) => ({
    id: w.id,
    word: w.word,
    word_with_diacritics: w.word_with_diacritics,
    level: w.level,
    meaning: w.meaning,
    instead_of: w.instead_of,
    examples_json: JSON.stringify(w.examples),
    synonyms_json: JSON.stringify(w.synonyms),
    usage_note: w.usage_note,
    verse_json: w.verse ? JSON.stringify(w.verse) : null,
    status: w.status,
    created_at: 1,
    updated_at: 1,
  }));
}

function makeEnv(rows: WordRow[], overrides: Partial<Env> = {}): Env {
  return {
    DB: createFakeD1(rows),
    ASSETS: {
      fetch: async () => new Response('asset', { status: 200 }),
    } as unknown as Fetcher,
    VAPID_PUBLIC_KEY: 'TEST_PUBLIC_KEY_PLACEHOLDER',
    REVIEW_SECRET: 'test-review-secret-12345',
    ...overrides,
  };
}

test('seed JSON has 60 unique draft words (20 per level) with valid Ganjoor verses or null', () => {
  const seed = loadSeed();
  assert.equal(seed.length, 60);

  const ids = new Set<string>();
  const words = new Set<string>();
  const levelCounts: Record<number, number> = { 1: 0, 2: 0, 3: 0 };

  for (const w of seed) {
    assert.ok(!ids.has(w.id), `duplicate id: ${w.id}`);
    assert.ok(!words.has(w.word), `duplicate word: ${w.word}`);
    ids.add(w.id);
    words.add(w.word);

    assert.ok([1, 2, 3].includes(w.level), `invalid level for ${w.id}`);
    levelCounts[w.level]++;

    assert.equal(w.status, 'draft', `seed word ${w.id} must start as draft`);
    assert.ok(w.word_with_diacritics.trim().length > 0);
    assert.ok(w.meaning.trim().length > 0);
    assert.ok(w.instead_of.trim().length > 0);
    assert.equal(w.examples.length, 2, `${w.id} must have 2 examples`);
    assert.ok(w.examples[0].trim().length > 0);
    assert.ok(w.examples[1].trim().length > 0);
    assert.ok(Array.isArray(w.synonyms) && w.synonyms.length > 0);
    assert.ok(w.usage_note.trim().length > 0);

    if (w.verse !== null) {
      assert.ok(w.verse.text.trim().length > 0, `empty verse text for ${w.id}`);
      assert.ok(w.verse.poet.trim().length > 0, `empty poet for ${w.id}`);
      assert.ok(isValidGanjoorUrl(w.verse.url), `invalid Ganjoor URL for ${w.id}: ${w.verse.url}`);
      // Ensure no invisible bidi override chars slipped in
      assert.ok(!/[\u202A-\u202E\u2066-\u2069]/.test(w.verse.text), `bidi char in ${w.id}`);
    }
  }

  assert.deepEqual(levelCounts, { 1: 20, 2: 20, 3: 20 });
});

test('validateWordPatch rejects non-Ganjoor URLs, wrong examples count, and bad levels', () => {
  const base = {
    word: 'آزرم',
    word_with_diacritics: 'آزَرم',
    level: 1,
    meaning: 'شرم محترمانه',
    instead_of: 'خجالت',
    examples: ['مثال اول', 'مثال دوم'],
    synonyms: ['حیا'],
    usage_note: 'یادداشت',
    verse: null,
    status: 'approved',
  };

  assert.equal(validateWordPatch(base).ok, true);
  assert.equal(validateWordPatch({ ...base, level: 4 }).ok, false);
  assert.equal(validateWordPatch({ ...base, examples: ['فقط یکی'] }).ok, false);
  assert.equal(
    validateWordPatch({
      ...base,
      verse: { text: 'بیت', poet: 'حافظ', url: 'https://evil.example/hafez' },
    }).ok,
    false,
  );
  assert.equal(
    validateWordPatch({
      ...base,
      verse: { text: 'بیت', poet: 'حافظ', url: 'https://ganjoor.net/hafez/ghazal/sh1' },
    }).ok,
    true,
  );
});

test('migrations/0003_seed_words.sql contains all 60 INSERT OR IGNORE rows', () => {
  const sql = fs.readFileSync(path.resolve('migrations/0003_seed_words.sql'), 'utf8');
  const inserts = sql.match(/^INSERT OR IGNORE INTO words /gm) ?? [];
  assert.equal(inserts.length, 60);
});

test('GET /api/words serves ONLY approved words, never drafts', async () => {
  const sample = seedToRows(loadSeed().slice(0, 3));
  sample[0].status = 'approved';
  const env = makeEnv(sample);

  const res = await worker.fetch(new Request('https://example.com/api/words'), env);
  assert.equal(res.status, 200);
  const data = (await res.json()) as { ok: boolean; words: WordRecord[] };
  assert.equal(data.ok, true);
  assert.equal(data.words.length, 1);
  assert.equal(data.words[0].id, sample[0].id);
  assert.equal(data.words[0].status, 'approved');
});

test('review API enforces REVIEW_SECRET and supports login cookie + edit + approve flow', async () => {
  const sample = seedToRows(loadSeed().slice(0, 2));
  const envNoSecret = makeEnv(sample, { REVIEW_SECRET: undefined });

  // Fails closed with 503 when secret is missing
  const noSecretRes = await worker.fetch(
    new Request('https://example.com/api/review/words'),
    envNoSecret,
  );
  assert.equal(noSecretRes.status, 503);

  const env = makeEnv(sample);

  // Unauthenticated request rejected with 401
  const unauthRes = await worker.fetch(new Request('https://example.com/api/review/words'), env);
  assert.equal(unauthRes.status, 401);

  // Wrong secret rejected with 401
  const badLogin = await worker.fetch(
    new Request('https://example.com/api/review/login', {
      method: 'POST',
      headers: {
        Origin: 'https://example.com',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ secret: 'wrong-secret' }),
    }),
    env,
  );
  assert.equal(badLogin.status, 401);

  // Valid login sets HttpOnly Secure __Host- cookie
  const goodLogin = await worker.fetch(
    new Request('https://example.com/api/review/login', {
      method: 'POST',
      headers: {
        Origin: 'https://example.com',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ secret: 'test-review-secret-12345' }),
    }),
    env,
  );
  assert.equal(goodLogin.status, 200);
  const setCookie = goodLogin.headers.get('Set-Cookie') ?? '';
  assert.ok(setCookie.startsWith('__Host-review_session='));
  assert.ok(setCookie.includes('HttpOnly'));
  assert.ok(setCookie.includes('Secure'));
  const cookiePair = setCookie.split(';')[0];

  // Cookie grants access to all drafts
  const listRes = await worker.fetch(
    new Request('https://example.com/api/review/words', {
      headers: { Cookie: cookiePair },
    }),
    env,
  );
  assert.equal(listRes.status, 200);
  const listData = (await listRes.json()) as {
    counts: { total: number; draft: number; approved: number };
    words: WordRecord[];
  };
  assert.equal(listData.counts.total, 2);
  assert.equal(listData.counts.draft, 2);
  assert.equal(listData.counts.approved, 0);

  // Edit and approve first word via PATCH
  const target = listData.words[0];
  const patchRes = await worker.fetch(
    new Request(`https://example.com/api/review/words/${target.id}`, {
      method: 'PATCH',
      headers: {
        Origin: 'https://example.com',
        Cookie: cookiePair,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        ...target,
        meaning: 'شرم و حیای توأم با ادب و احترام (بازبینی‌شده)',
        status: 'approved',
      }),
    }),
    env,
  );
  assert.equal(patchRes.status, 200);

  // Public endpoint now serves ONLY the approved word
  const publicRes = await worker.fetch(new Request('https://example.com/api/words'), env);
  const publicData = (await publicRes.json()) as { words: WordRecord[] };
  assert.equal(publicData.words.length, 1);
  assert.equal(publicData.words[0].id, target.id);
  assert.equal(publicData.words[0].meaning, 'شرم و حیای توأم با ادب و احترام (بازبینی‌شده)');

  // Existing push endpoint remains intact
  const vapidRes = await worker.fetch(
    new Request('https://example.com/api/vapid-public-key'),
    env,
  );
  assert.equal(vapidRes.status, 200);
});
