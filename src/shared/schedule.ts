import { isValidWordLevel, type WordLevel } from './words';

export const DEFAULT_TIME_ZONE = 'Asia/Tehran';
export const MAX_RETRY_ATTEMPTS = 4;
export const LATE_SLOT_DROP_MS = 2 * 60 * 60 * 1000; // Drop slots more than 2h late
export const MINUTE_MS = 60_000;
export const HOUR_MS = 60 * MINUTE_MS;

export interface ScheduleSettings {
  levels: WordLevel[];
  perDay: number; // 1..10
  startHour: number; // 0..23
  endHour: number; // 0..23 (may be < startHour when crossing midnight; === means 24h)
  timeZone: string;
  paused: boolean;
}

export const DEFAULT_SCHEDULE_SETTINGS: ScheduleSettings = {
  levels: [1],
  perDay: 1,
  startHour: 9,
  endHour: 21,
  timeZone: DEFAULT_TIME_ZONE,
  paused: false,
};

export interface LocalDateParts {
  year: number;
  month: number; // 1..12
  day: number; // 1..31
  hour: number; // 0..23
  minute: number; // 0..59
  second: number; // 0..59
}

export interface NextSlotResult {
  nextSendAt: number;
  slotKey: string; // e.g. "2026-12-26#0"
  localDateKey: string; // "2026-12-26"
  slotIndex: number;
}

export function isValidTimeZone(timeZone: unknown): timeZone is string {
  if (typeof timeZone !== 'string') return false;
  const trimmed = timeZone.trim();
  if (!trimmed || trimmed.length > 64) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: trimmed });
    return true;
  } catch {
    return false;
  }
}

export function validateScheduleSettings(raw: unknown): {
  ok: boolean;
  error?: string;
  data?: ScheduleSettings;
} {
  if (!raw || typeof raw !== 'object') {
    return { ok: false, error: 'تنظیمات نامعتبر است.' };
  }
  const obj = raw as Record<string, unknown>;

  if (!Array.isArray(obj.levels) || obj.levels.length === 0) {
    return { ok: false, error: 'حداقل یک سطح باید انتخاب شود.' };
  }
  const levels = Array.from(new Set(obj.levels.filter(isValidWordLevel))).sort() as WordLevel[];
  if (levels.length === 0 || levels.length !== new Set(obj.levels).size) {
    return { ok: false, error: 'سطح‌ها باید از میان ۱، ۲ و ۳ باشند.' };
  }

  const perDay = Number(obj.perDay);
  if (!Number.isInteger(perDay) || perDay < 1 || perDay > 10) {
    return { ok: false, error: 'تعداد اعلان در روز باید بین ۱ تا ۱۰ باشد.' };
  }

  const startHour = Number(obj.startHour);
  const endHour = Number(obj.endHour);
  if (
    !Number.isInteger(startHour) ||
    startHour < 0 ||
    startHour > 23 ||
    !Number.isInteger(endHour) ||
    endHour < 0 ||
    endHour > 23
  ) {
    return { ok: false, error: 'ساعت شروع و پایان باید بین ۰ تا ۲۳ باشند.' };
  }

  if (!isValidTimeZone(obj.timeZone)) {
    return { ok: false, error: 'منطقه‌ی زمانی نامعتبر است.' };
  }

  const paused = Boolean(obj.paused);

  return {
    ok: true,
    data: {
      levels,
      perDay,
      startHour,
      endHour,
      timeZone: obj.timeZone.trim(),
      paused,
    },
  };
}

export function getLocalParts(utcMs: number, timeZone: string): LocalDateParts {
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
  const parts = formatter.formatToParts(new Date(utcMs));
  const map: Record<string, number> = {};
  for (const p of parts) {
    if (p.type !== 'literal') {
      map[p.type] = Number(p.value);
    }
  }
  return {
    year: map.year,
    month: map.month,
    day: map.day,
    hour: map.hour === 24 ? 0 : map.hour,
    minute: map.minute,
    second: map.second,
  };
}

export function getTimeZoneOffsetMs(utcMs: number, timeZone: string): number {
  const p = getLocalParts(utcMs, timeZone);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  const truncatedUtc = Math.floor(utcMs / 1000) * 1000;
  return asUtc - truncatedUtc;
}

// Converts a local calendar wall-clock time to exact UTC epoch ms with 2-pass DST adjustment.
export function zonedLocalToUtcMs(
  local: { year: number; month: number; day: number; hour: number; minute?: number; second?: number },
  timeZone: string,
): number {
  const wallUtc = Date.UTC(
    local.year,
    local.month - 1,
    local.day,
    local.hour,
    local.minute ?? 0,
    local.second ?? 0,
  );
  const offset1 = getTimeZoneOffsetMs(wallUtc, timeZone);
  const guess1 = wallUtc - offset1;
  const offset2 = getTimeZoneOffsetMs(guess1, timeZone);
  return wallUtc - offset2;
}

export function addLocalDays(
  date: { year: number; month: number; day: number },
  deltaDays: number,
): { year: number; month: number; day: number } {
  const d = new Date(Date.UTC(date.year, date.month - 1, date.day + deltaDays));
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth() + 1,
    day: d.getUTCDate(),
  };
}

export function formatLocalDateKey(date: { year: number; month: number; day: number }): string {
  const y = String(date.year).padStart(4, '0');
  const m = String(date.month).padStart(2, '0');
  const d = String(date.day).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function computeWindowSlotsForLocalDate(
  startDate: { year: number; month: number; day: number },
  settings: Pick<ScheduleSettings, 'perDay' | 'startHour' | 'endHour' | 'timeZone'>,
): NextSlotResult[] {
  const crossesMidnight = settings.endHour <= settings.startHour;
  const endDate = crossesMidnight ? addLocalDays(startDate, 1) : startDate;

  const startUtc = zonedLocalToUtcMs(
    { ...startDate, hour: settings.startHour, minute: 0, second: 0 },
    settings.timeZone,
  );
  const endUtc = zonedLocalToUtcMs(
    { ...endDate, hour: settings.endHour, minute: 0, second: 0 },
    settings.timeZone,
  );

  // Guard against degenerate zero/negative DST transition edge cases
  const durationMs = Math.max(MINUTE_MS, endUtc - startUtc);
  const localDateKey = formatLocalDateKey(startDate);
  const slots: NextSlotResult[] = [];

  for (let i = 0; i < settings.perDay; i++) {
    // Spread evenly inside the window using midpoint spacing so notifications avoid harsh edges.
    const offset = Math.round(((i + 0.5) / settings.perDay) * durationMs);
    const roundedToMinute = Math.floor((startUtc + offset) / MINUTE_MS) * MINUTE_MS;
    slots.push({
      nextSendAt: roundedToMinute,
      slotIndex: i,
      localDateKey,
      slotKey: `${localDateKey}#${i}`,
    });
  }

  return slots;
}

export function computeNextSendSlot(
  nowMs: number,
  settings: ScheduleSettings,
): NextSlotResult | null {
  if (settings.paused) return null;

  const today = getLocalParts(nowMs, settings.timeZone);
  const baseDate = { year: today.year, month: today.month, day: today.day };

  // Check yesterday (handles overnight windows still active right after midnight),
  // today, and tomorrow (guarantees a slot is always found).
  const candidateDates = [
    addLocalDays(baseDate, -1),
    baseDate,
    addLocalDays(baseDate, 1),
    addLocalDays(baseDate, 2),
  ];

  // Must be at least the next minute boundary after nowMs to prevent immediate double-fire.
  const earliestMs = Math.floor(nowMs / MINUTE_MS) * MINUTE_MS + MINUTE_MS;

  for (const date of candidateDates) {
    const slots = computeWindowSlotsForLocalDate(date, settings);
    for (const slot of slots) {
      if (slot.nextSendAt >= earliestMs) {
        return slot;
      }
    }
  }

  return null;
}

export function isGoneStatus(status: number): boolean {
  return status === 404 || status === 410;
}

export function shouldRetryStatus(status: number): boolean {
  return status === 429 || (status >= 500 && status <= 599);
}

export function computeRetryBackoffMs(attempt: number): number {
  const schedule = [1 * MINUTE_MS, 3 * MINUTE_MS, 10 * MINUTE_MS, 30 * MINUTE_MS];
  const idx = Math.max(0, Math.min(schedule.length - 1, attempt - 1));
  return schedule[idx];
}

export function parseRetryAfterMs(headerValue: string | null | undefined, nowMs = Date.now()): number | null {
  if (!headerValue) return null;
  const trimmed = headerValue.trim();
  if (!trimmed) return null;

  const minMs = 15_000;
  const maxMs = 30 * MINUTE_MS;

  if (/^\d+$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (!Number.isFinite(seconds) || seconds < 0) return null;
    return Math.max(minMs, Math.min(maxMs, seconds * 1000));
  }

  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    const delta = dateMs - nowMs;
    if (delta <= 0) return minMs;
    return Math.max(minMs, Math.min(maxMs, delta));
  }

  return null;
}

export function isSlotTooLate(scheduledForMs: number, nowMs: number): boolean {
  return nowMs - scheduledForMs > LATE_SLOT_DROP_MS;
}

export function pickNextWordId<T extends { id: string }>(
  pool: T[],
  sentWordIds: ReadonlySet<string>,
  randomFn: () => number = Math.random,
): { word: T | null; cycleReset: boolean } {
  if (pool.length === 0) {
    return { word: null, cycleReset: false };
  }

  const unseen = pool.filter((w) => !sentWordIds.has(w.id));
  if (unseen.length > 0) {
    const idx = Math.min(unseen.length - 1, Math.floor(randomFn() * unseen.length));
    return { word: unseen[idx], cycleReset: false };
  }

  // Entire selected level pool has been sent -> start a fresh cycle.
  const idx = Math.min(pool.length - 1, Math.floor(randomFn() * pool.length));
  return { word: pool[idx], cycleReset: true };
}
