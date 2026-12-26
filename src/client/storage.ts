import { DEFAULT_SCHEDULE_SETTINGS, isValidTimeZone, type ScheduleSettings } from '../shared/schedule';
import type { WordRecord } from '../shared/words';

const KEY_WORDS = 'vazheh.received_words.v1';
const KEY_SAVED = 'vazheh.saved_ids.v1';
const KEY_LEITNER = 'vazheh.leitner.v1';
const KEY_SETTINGS = 'vazheh.settings.v1';
const KEY_ONBOARDED = 'vazheh.onboarded.v1';
const KEY_ACTIVE_WORD = 'vazheh.active_word.v1';

export interface LeitnerCard {
  wordId: string;
  box: 1 | 2 | 3 | 4 | 5;
  dueAt: number; // UTC ms
  lastReviewedAt: number;
}

const DAY_MS = 24 * 60 * 60 * 1000;
export const LEITNER_INTERVAL_DAYS: Record<1 | 2 | 3 | 4 | 5, number> = {
  1: 1,
  2: 2,
  3: 4,
  4: 8,
  5: 16,
};

function readJson<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return fallback;
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function writeJson(key: string, value: unknown): void {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Ignore storage quota errors gracefully.
  }
}

export function loadCachedWords(): WordRecord[] {
  const list = readJson<WordRecord[]>(KEY_WORDS, []);
  return Array.isArray(list) ? list : [];
}

export function saveCachedWords(words: WordRecord[]): void {
  const deduped = new Map<string, WordRecord>();
  for (const w of words) {
    if (w && w.id && w.status === 'approved') {
      deduped.set(w.id, w);
    }
  }
  writeJson(KEY_WORDS, Array.from(deduped.values()));
}

export function mergeCachedWords(incoming: WordRecord[]): WordRecord[] {
  const map = new Map<string, WordRecord>();
  for (const w of incoming) {
    if (w && w.id && w.status === 'approved') map.set(w.id, w);
  }
  for (const w of loadCachedWords()) {
    if (w && w.id && !map.has(w.id)) map.set(w.id, w);
  }
  const merged = Array.from(map.values());
  writeJson(KEY_WORDS, merged);
  return merged;
}

export function loadSavedIds(): Set<string> {
  const ids = readJson<string[]>(KEY_SAVED, []);
  return new Set(Array.isArray(ids) ? ids : []);
}

export function saveSavedIds(ids: Set<string>): void {
  writeJson(KEY_SAVED, Array.from(ids));
}

export function loadLeitnerMap(): Record<string, LeitnerCard> {
  const map = readJson<Record<string, LeitnerCard>>(KEY_LEITNER, {});
  return map && typeof map === 'object' ? map : {};
}

export function saveLeitnerMap(map: Record<string, LeitnerCard>): void {
  writeJson(KEY_LEITNER, map);
}

export function addWordToLeitner(
  map: Record<string, LeitnerCard>,
  wordId: string,
  nowMs = Date.now(),
): Record<string, LeitnerCard> {
  if (map[wordId]) return map;
  const next = {
    ...map,
    [wordId]: {
      wordId,
      box: 1 as const,
      dueAt: nowMs, // Immediately available for first review
      lastReviewedAt: nowMs,
    },
  };
  saveLeitnerMap(next);
  return next;
}

export function gradeLeitnerCard(
  map: Record<string, LeitnerCard>,
  wordId: string,
  remembered: boolean,
  nowMs = Date.now(),
): Record<string, LeitnerCard> {
  const current = map[wordId];
  const currentBox = current ? current.box : 1;
  const nextBox = (remembered ? Math.min(5, currentBox + 1) : 1) as 1 | 2 | 3 | 4 | 5;
  const dueAt = nowMs + LEITNER_INTERVAL_DAYS[nextBox] * DAY_MS;

  const next = {
    ...map,
    [wordId]: {
      wordId,
      box: nextBox,
      dueAt,
      lastReviewedAt: nowMs,
    },
  };
  saveLeitnerMap(next);
  return next;
}

export function detectDeviceTimeZone(): string {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (isValidTimeZone(tz)) return tz;
  } catch {
    // Ignore
  }
  return DEFAULT_SCHEDULE_SETTINGS.timeZone;
}

export function loadLocalSettings(): ScheduleSettings {
  const fallback: ScheduleSettings = {
    ...DEFAULT_SCHEDULE_SETTINGS,
    timeZone: detectDeviceTimeZone(),
  };
  const saved = readJson<Partial<ScheduleSettings> | null>(KEY_SETTINGS, null);
  if (!saved || typeof saved !== 'object') return fallback;
  return {
    levels: Array.isArray(saved.levels) && saved.levels.length > 0 ? saved.levels : fallback.levels,
    perDay: typeof saved.perDay === 'number' ? saved.perDay : fallback.perDay,
    startHour: typeof saved.startHour === 'number' ? saved.startHour : fallback.startHour,
    endHour: typeof saved.endHour === 'number' ? saved.endHour : fallback.endHour,
    timeZone: isValidTimeZone(saved.timeZone) ? saved.timeZone : fallback.timeZone,
    paused: Boolean(saved.paused),
  };
}

export function saveLocalSettings(settings: ScheduleSettings): void {
  writeJson(KEY_SETTINGS, settings);
}

export function isOnboarded(): boolean {
  try {
    return localStorage.getItem(KEY_ONBOARDED) === '1';
  } catch {
    return false;
  }
}

export function setOnboarded(value: boolean): void {
  try {
    if (value) localStorage.setItem(KEY_ONBOARDED, '1');
    else localStorage.removeItem(KEY_ONBOARDED);
  } catch {
    // Ignore
  }
}

export function loadActiveWordId(): string | null {
  try {
    return localStorage.getItem(KEY_ACTIVE_WORD);
  } catch {
    return null;
  }
}

export function saveActiveWordId(wordId: string): void {
  try {
    localStorage.setItem(KEY_ACTIVE_WORD, wordId);
  } catch {
    // Ignore
  }
}

export function clearAllLocalData(): void {
  try {
    localStorage.removeItem(KEY_WORDS);
    localStorage.removeItem(KEY_SAVED);
    localStorage.removeItem(KEY_LEITNER);
    localStorage.removeItem(KEY_SETTINGS);
    localStorage.removeItem(KEY_ONBOARDED);
    localStorage.removeItem(KEY_ACTIVE_WORD);
  } catch {
    // Ignore
  }
}
