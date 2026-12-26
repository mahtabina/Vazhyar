// Fetches exact classic Persian couplets from https://api.ganjoor.net for data/words.seed.json
// Never writes verses from memory. Leaves verse as null if no clean exact match is found.
// Also writes idempotent migrations/0003_seed_words.sql so D1 stays in sync with data/words.seed.json.
//
// Usage:
//   node scripts/fetch-ganjoor-verses.mjs
//   node scripts/fetch-ganjoor-verses.mjs --only-missing
//   node scripts/fetch-ganjoor-verses.mjs --sql-only

import fs from 'node:fs';
import path from 'node:path';

const SEED_PATH = path.resolve('data/words.seed.json');
const SQL_PATH = path.resolve('migrations/0003_seed_words.sql');
const API_BASE = 'https://api.ganjoor.net/api/ganjoor/poems/search';
const DELAY_MS = 180;

const PREFERRED_POETS = [
  'حافظ',
  'سعدی',
  'مولوی',
  'فردوسی',
  'خیام',
  'نظامی',
  'رودکی',
  'عطار',
  'صائب',
  'ناصرخسرو',
  'ناصر خسرو',
  'پروین اعتصامی',
  'بیدل',
  'جامی',
  'سنایی',
  'انوری',
  'مسعود سعد',
  'خاقانی',
  'وحشی',
  'شهریار',
  'اقبال',
  'باباطاهر',
  'منوچهری',
  'فرخی',
];

const args = new Set(process.argv.slice(2));
const onlyMissing = args.has('--only-missing');
const sqlOnly = args.has('--sql-only');
const rangeArg = [...args].find((a) => a.startsWith('--range='));
let rangeStart = 0;
let rangeEnd = Infinity;
if (rangeArg) {
  const [s, e] = rangeArg.slice('--range='.length).split(',').map(Number);
  if (Number.isInteger(s) && s >= 0) rangeStart = s;
  if (Number.isInteger(e) && e > rangeStart) rangeEnd = e;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Normalization used ONLY for matching; stored verse text stays untouched from Ganjoor.
function normalizeForMatch(text) {
  return text
    .replace(/[\u064B-\u065F\u0670\u06D6-\u06ED]/g, '') // Arabic/Persian diacritics
    .replace(/\u200c/g, '') // ZWNJ
    .replace(/ي/g, 'ی')
    .replace(/ك/g, 'ک')
    .replace(/آ/g, 'ا')
    .replace(/أ|إ/g, 'ا')
    .replace(/ة/g, 'ه');
}

function buildTokenRegex(word) {
  const normWord = normalizeForMatch(word);
  const escaped = normWord.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // Persian/Arabic letter boundary check
  return new RegExp(`(?<![\\u0600-\\u06FF])${escaped}(?![\\u0600-\\u06FF])`);
}

function extractPoetName(poem) {
  const nick = poem?.category?.poet?.nickname?.trim();
  if (nick) return nick;
  const fullName = poem?.category?.poet?.name?.trim();
  if (fullName) return fullName;
  const fullTitle = typeof poem?.fullTitle === 'string' ? poem.fullTitle : '';
  const first = fullTitle.split('»')[0]?.trim();
  return first || 'نامشخص';
}

function poetScore(poetName) {
  const idx = PREFERRED_POETS.findIndex((p) => poetName.includes(p));
  return idx === -1 ? 100 : idx;
}

function isValidGanjoorPoemUrl(fullUrl) {
  if (typeof fullUrl !== 'string' || !fullUrl.startsWith('/')) return false;
  try {
    const u = new URL(`https://ganjoor.net${fullUrl}`);
    return u.protocol === 'https:' && u.hostname === 'ganjoor.net';
  } catch {
    return false;
  }
}

function stripHtmlToPlain(html) {
  return html
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&laquo;/g, '«')
    .replace(/&raquo;/g, '»')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/[\u202A-\u202E\u2066-\u2069]/g, '') // strip invisible bidi override chars
    .replace(/\s+/g, ' ')
    .trim();
}

function extractCouplets(poem) {
  if (typeof poem.htmlText === 'string' && poem.htmlText.includes('class="m1"')) {
    const blocks = poem.htmlText.split(/<div class="b"(?:\s+id="[^"]*")?>/i).slice(1);
    const couplets = [];
    for (const block of blocks) {
      const m1Match = block.match(/<div class="m1">\s*<p>([\s\S]*?)<\/p>\s*<\/div>/i);
      const m2Match = block.match(/<div class="m2">\s*<p>([\s\S]*?)<\/p>\s*<\/div>/i);
      if (m1Match && m2Match) {
        const m1 = stripHtmlToPlain(m1Match[1]);
        const m2 = stripHtmlToPlain(m2Match[1]);
        if (m1 && m2) couplets.push([m1, m2]);
      }
    }
    if (couplets.length > 0) return couplets;
  }
  return [];
}

function pickBestCouplet(poems, targetWord) {
  if (!Array.isArray(poems)) return null;
  const exactRegex = buildTokenRegex(targetWord);

  let best = null;
  let bestRank = Infinity;

  for (const poem of poems) {
    if (!poem || !isValidGanjoorPoemUrl(poem.fullUrl)) {
      continue;
    }
    // Skip bilingual Azerbaijani poem collections
    if (poem.fullUrl.includes('/heydarbaba') || poem.fullUrl.includes('/turk')) {
      continue;
    }
    // Prefer Persian-language poems when field is provided
    if (poem.language && poem.language !== 'fa') {
      continue;
    }

    const couplets = extractCouplets(poem);
    if (couplets.length === 0) continue;

    const poet = extractPoetName(poem);
    const pRank = poetScore(poet);
    const url = `https://ganjoor.net${poem.fullUrl}`;

    for (const [m1, m2] of couplets) {
      const couplet = `${m1}\n${m2}`;

      // Skip overly short/long lines or prose-like chunks
      if (m1.length < 10 || m2.length < 10 || couplet.length > 160) continue;

      const normCouplet = normalizeForMatch(couplet);
      if (!exactRegex.test(normCouplet)) continue;

      // Prefer exact un-normalized match (with ZWNJ preserved), then poet rank, then concise couplet
      const exactRawHit = couplet.includes(targetWord) ? 0 : 2;
      const rank = pRank * 10 + exactRawHit + couplet.length / 200;

      if (rank < bestRank) {
        bestRank = rank;
        best = {
          text: couplet,
          poet,
          url,
        };
      }
      break;
    }
  }

  return best;
}

async function searchGanjoor(word) {
  const params = new URLSearchParams({
    term: word,
    PageNumber: '1',
    PageSize: '12',
  });
  const res = await fetch(`${API_BASE}?${params.toString()}`, {
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(12_000),
  });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}`);
  }
  return res.json();
}

function sqlString(value) {
  if (value === null || value === undefined) return 'NULL';
  return `'${String(value).replaceAll("'", "''")}'`;
}

function writeSeedSql(words) {
  const timestamp = Date.now();
  const lines = [
    '-- Migration 0003: Seed 60 draft Persian vocabulary words (20 per level).',
    '-- Generated by scripts/fetch-ganjoor-verses.mjs from data/words.seed.json.',
    '-- All verses are fetched from api.ganjoor.net with Ganjoor attribution, or NULL if none matched.',
    '-- Safe & idempotent: INSERT OR IGNORE preserves any words already edited/approved in review.',
    '',
  ];

  for (const w of words) {
    const verseJson = w.verse ? JSON.stringify(w.verse) : null;
    lines.push(
      `INSERT OR IGNORE INTO words (id, word, word_with_diacritics, level, meaning, instead_of, examples_json, synonyms_json, usage_note, verse_json, status, created_at, updated_at) VALUES (${[
        sqlString(w.id),
        sqlString(w.word),
        sqlString(w.word_with_diacritics),
        String(w.level),
        sqlString(w.meaning),
        sqlString(w.instead_of),
        sqlString(JSON.stringify(w.examples)),
        sqlString(JSON.stringify(w.synonyms)),
        sqlString(w.usage_note),
        sqlString(verseJson),
        sqlString(w.status),
        String(timestamp),
        String(timestamp),
      ].join(', ')});`,
    );
  }

  lines.push('');
  fs.mkdirSync(path.dirname(SQL_PATH), { recursive: true });
  fs.writeFileSync(SQL_PATH, lines.join('\n'), 'utf8');
}

const words = JSON.parse(fs.readFileSync(SEED_PATH, 'utf8'));

if (!sqlOnly) {
  let matched = 0;
  let missed = 0;

  const end = Math.min(rangeEnd, words.length);
  for (let i = rangeStart; i < end; i++) {
    const entry = words[i];
    if (onlyMissing && entry.verse !== null) {
      matched++;
      continue;
    }

    try {
      const poems = await searchGanjoor(entry.word);
      const couplet = pickBestCouplet(poems, entry.word);
      entry.verse = couplet;
      if (couplet) {
        matched++;
        console.log(`[${i + 1}/${words.length}] ✓ ${entry.word} — ${couplet.poet} (${couplet.url})`);
      } else {
        missed++;
        console.log(`[${i + 1}/${words.length}] · ${entry.word} — no exact couplet found (null)`);
      }
    } catch (err) {
      entry.verse = null;
      missed++;
      console.warn(`[${i + 1}/${words.length}] ! ${entry.word} — fetch error: ${err.message} (set null)`);
    }

    if (i + 1 < words.length) {
      await sleep(DELAY_MS);
    }
  }

  fs.writeFileSync(SEED_PATH, JSON.stringify(words, null, 2) + '\n', 'utf8');
  console.log(`\nDone. Matched: ${matched}, Null: ${missed}`);
}

writeSeedSql(words);
console.log(`Wrote ${SQL_PATH} (${words.length} rows).`);
