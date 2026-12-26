export type WordLevel = 1 | 2 | 3;
export type WordStatus = 'draft' | 'approved';

export const LEVEL_LABELS: Record<WordLevel, string> = {
  1: 'روان‌گو',
  2: 'سخنور',
  3: 'ادیب',
};

export interface WordVerse {
  text: string;
  poet: string;
  url: string;
}

export interface WordRecord {
  id: string;
  word: string;
  word_with_diacritics: string;
  level: WordLevel;
  meaning: string;
  instead_of: string;
  examples: [string, string];
  synonyms: string[];
  usage_note: string;
  verse: WordVerse | null;
  status: WordStatus;
}

export interface WordRow {
  id: string;
  word: string;
  word_with_diacritics: string;
  level: number;
  meaning: string;
  instead_of: string;
  examples_json: string;
  synonyms_json: string;
  usage_note: string;
  verse_json: string | null;
  status: string;
  created_at: number;
  updated_at: number;
}

export function isValidWordLevel(value: unknown): value is WordLevel {
  return value === 1 || value === 2 || value === 3;
}

export function isValidWordStatus(value: unknown): value is WordStatus {
  return value === 'draft' || value === 'approved';
}

export function isValidGanjoorUrl(raw: unknown): raw is string {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    return (
      parsed.protocol === 'https:' &&
      parsed.hostname === 'ganjoor.net' &&
      !parsed.username &&
      !parsed.password &&
      parsed.pathname.length > 1
    );
  } catch {
    return false;
  }
}

export function parseWordRow(row: WordRow): WordRecord {
  let examples: [string, string] = ['', ''];
  try {
    const parsed = JSON.parse(row.examples_json);
    if (Array.isArray(parsed) && parsed.length === 2) {
      examples = [String(parsed[0] ?? ''), String(parsed[1] ?? '')];
    }
  } catch {
    examples = ['', ''];
  }

  let synonyms: string[] = [];
  try {
    const parsed = JSON.parse(row.synonyms_json);
    if (Array.isArray(parsed)) {
      synonyms = parsed.map((item) => String(item).trim()).filter(Boolean);
    }
  } catch {
    synonyms = [];
  }

  let verse: WordVerse | null = null;
  if (row.verse_json) {
    try {
      const parsed = JSON.parse(row.verse_json);
      if (
        parsed &&
        typeof parsed === 'object' &&
        typeof parsed.text === 'string' &&
        typeof parsed.poet === 'string' &&
        isValidGanjoorUrl(parsed.url)
      ) {
        verse = {
          text: parsed.text.trim(),
          poet: parsed.poet.trim(),
          url: parsed.url.trim(),
        };
      }
    } catch {
      verse = null;
    }
  }

  const level: WordLevel = isValidWordLevel(row.level) ? row.level : 1;
  const status: WordStatus = isValidWordStatus(row.status) ? row.status : 'draft';

  return {
    id: row.id,
    word: row.word,
    word_with_diacritics: row.word_with_diacritics,
    level,
    meaning: row.meaning,
    instead_of: row.instead_of,
    examples,
    synonyms,
    usage_note: row.usage_note,
    verse,
    status,
  };
}

export interface WordPatchResult {
  ok: boolean;
  error?: string;
  data?: Omit<WordRecord, 'id'>;
}

export function validateWordPatch(raw: unknown): WordPatchResult {
  if (!raw || typeof raw !== 'object') {
    return { ok: false, error: 'بدنه‌ی درخواست نامعتبر است.' };
  }
  const obj = raw as Record<string, unknown>;

  const word = typeof obj.word === 'string' ? obj.word.trim() : '';
  const wordWithDiacritics =
    typeof obj.word_with_diacritics === 'string' ? obj.word_with_diacritics.trim() : '';
  const meaning = typeof obj.meaning === 'string' ? obj.meaning.trim() : '';
  const insteadOf = typeof obj.instead_of === 'string' ? obj.instead_of.trim() : '';
  const usageNote = typeof obj.usage_note === 'string' ? obj.usage_note.trim() : '';

  if (!word || word.length > 60) {
    return { ok: false, error: 'واژه باید غیرخالی و حداکثر ۶۰ نویسه باشد.' };
  }
  if (!wordWithDiacritics || wordWithDiacritics.length > 80) {
    return { ok: false, error: 'شکل با حرکت‌گذاری باید غیرخالی و حداکثر ۸۰ نویسه باشد.' };
  }
  if (!isValidWordLevel(obj.level)) {
    return { ok: false, error: 'سطح واژه باید ۱، ۲ یا ۳ باشد.' };
  }
  if (!meaning || meaning.length > 400) {
    return { ok: false, error: 'معنی باید غیرخالی و حداکثر ۴۰۰ نویسه باشد.' };
  }
  if (!insteadOf || insteadOf.length > 200) {
    return { ok: false, error: 'عبارت جایگزین روزمره باید غیرخالی و حداکثر ۲۰۰ نویسه باشد.' };
  }
  if (usageNote.length > 500) {
    return { ok: false, error: 'یادداشت کاربرد نباید بیش از ۵۰۰ نویسه باشد.' };
  }

  if (!Array.isArray(obj.examples) || obj.examples.length !== 2) {
    return { ok: false, error: 'دقیقاً ۲ مثال باید ثبت شود.' };
  }
  const ex1 = typeof obj.examples[0] === 'string' ? obj.examples[0].trim() : '';
  const ex2 = typeof obj.examples[1] === 'string' ? obj.examples[1].trim() : '';
  if (!ex1 || !ex2 || ex1.length > 400 || ex2.length > 400) {
    return { ok: false, error: 'هر دو مثال باید غیرخالی و حداکثر ۴۰۰ نویسه باشند.' };
  }

  if (!Array.isArray(obj.synonyms)) {
    return { ok: false, error: 'فهرست هم‌معنی‌ها باید آرایه باشد.' };
  }
  const synonyms = obj.synonyms
    .map((item) => (typeof item === 'string' ? item.trim() : ''))
    .filter(Boolean);
  if (synonyms.length > 10 || synonyms.some((s) => s.length > 60)) {
    return { ok: false, error: 'هم‌معنی‌ها حداکثر ۱۰ مورد و هر کدام ۶۰ نویسه است.' };
  }

  let verse: WordVerse | null = null;
  if (obj.verse !== null && obj.verse !== undefined) {
    if (typeof obj.verse !== 'object') {
      return { ok: false, error: 'ساختار بیت نامعتبر است.' };
    }
    const v = obj.verse as Record<string, unknown>;
    const text = typeof v.text === 'string' ? v.text.trim() : '';
    const poet = typeof v.poet === 'string' ? v.poet.trim() : '';
    const url = typeof v.url === 'string' ? v.url.trim() : '';

    if (!text || text.length > 600) {
      return { ok: false, error: 'متن بیت باید غیرخالی و حداکثر ۶۰۰ نویسه باشد.' };
    }
    if (!poet || poet.length > 100) {
      return { ok: false, error: 'نام شاعر باید غیرخالی و حداکثر ۱۰۰ نویسه باشد.' };
    }
    if (!isValidGanjoorUrl(url)) {
      return { ok: false, error: 'نشانی بیت باید یک لینک معتبر https://ganjoor.net/ باشد.' };
    }
    verse = { text, poet, url };
  }

  if (!isValidWordStatus(obj.status)) {
    return { ok: false, error: 'وضعیت باید draft یا approved باشد.' };
  }

  return {
    ok: true,
    data: {
      word,
      word_with_diacritics: wordWithDiacritics,
      level: obj.level,
      meaning,
      instead_of: insteadOf,
      examples: [ex1, ex2],
      synonyms,
      usage_note: usageNote,
      verse,
      status: obj.status,
    },
  };
}
