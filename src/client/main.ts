import { isValidTimeZone, type ScheduleSettings } from '../shared/schedule';
import { LEVEL_LABELS, isValidGanjoorUrl, type WordLevel, type WordRecord } from '../shared/words';
import {
  deleteMyDeviceData,
  enablePushOnTap,
  fetchApprovedWordById,
  fetchApprovedWords,
  fetchDeviceSync,
  getNotificationPermission,
  hasPushSupport,
  isIOSDevice,
  isStandaloneMode,
  registerServiceWorker,
  sendTestNotification,
  updateDeviceSettings,
  verifySubscriptionOnOpen,
  type DeviceSnapshot,
} from './push-client';
import {
  LEITNER_INTERVAL_DAYS,
  addWordToLeitner,
  clearAllLocalData,
  detectDeviceTimeZone,
  gradeLeitnerCard,
  isOnboarded,
  loadActiveWordId,
  loadCachedWords,
  loadLeitnerMap,
  loadLocalSettings,
  loadSavedIds,
  mergeCachedWords,
  saveActiveWordId,
  saveLeitnerMap,
  saveLocalSettings,
  saveSavedIds,
  setOnboarded,
  type LeitnerCard,
} from './storage';

type Tab = 'today' | 'archive' | 'review' | 'settings';

const TIME_ZONES = [
  { value: 'Asia/Tehran', label: 'تهران (Asia/Tehran)' },
  { value: 'Europe/London', label: 'لندن (Europe/London)' },
  { value: 'Europe/Berlin', label: 'برلین (Europe/Berlin)' },
  { value: 'Europe/Paris', label: 'پاریس (Europe/Paris)' },
  { value: 'Europe/Istanbul', label: 'استانبول (Europe/Istanbul)' },
  { value: 'Asia/Dubai', label: 'دبی (Asia/Dubai)' },
  { value: 'America/New_York', label: 'نیویورک (America/New_York)' },
  { value: 'America/Toronto', label: 'تورنتو (America/Toronto)' },
  { value: 'America/Los_Angeles', label: 'لس‌آنجلس (America/Los_Angeles)' },
  { value: 'Australia/Sydney', label: 'سیدنی (Australia/Sydney)' },
  { value: 'UTC', label: 'UTC' },
];

const elRoot = mustGet<HTMLElement>('app-root');
const elMain = mustGet<HTMLElement>('main-content');
const elTopMeta = mustGet<HTMLElement>('top-meta');
const elNav = mustGet<HTMLElement>('bottom-nav');

let currentTab: Tab = 'today';
let onboardingStep = 1;
let onboarded = isOnboarded();

let words: WordRecord[] = loadCachedWords();
let activeWordId: string | null = loadActiveWordId();
let savedIds: Set<string> = loadSavedIds();
let leitner: Record<string, LeitnerCard> = loadLeitnerMap();
let settings: ScheduleSettings = loadLocalSettings();

let subscription: PushSubscription | null = null;
let device: DeviceSnapshot | null = null;

let archiveQuery = '';
let archiveFilter: 'all' | 'saved' = 'all';
let reviewRevealed = false;
let reviewCurrentWordId: string | null = null;
let confirmDeleteOpen = false;
let feedbackMessage = '';
let feedbackTone: 'neutral' | 'ok' | 'error' = 'neutral';
let isBusy = false;

function mustGet<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Missing #${id}`);
  return el as T;
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function toPersianDigits(input: string | number): string {
  const map = ['۰', '۱', '۲', '۳', '۴', '۵', '۶', '۷', '۸', '۹'];
  return String(input).replace(/\d/g, (d) => map[Number(d)]);
}

function formatHour(hour: number): string {
  return `${toPersianDigits(String(hour).padStart(2, '0'))}:۰۰`;
}

function formatNextSend(utcMs: number | null, tz: string): string {
  if (!utcMs) return 'متوقف یا ثبت‌نشده';
  try {
    return new Intl.DateTimeFormat('fa-IR', {
      timeZone: isValidTimeZone(tz) ? tz : 'Asia/Tehran',
      weekday: 'short',
      hour: '2-digit',
      minute: '2-digit',
    }).format(new Date(utcMs));
  } catch {
    return new Date(utcMs).toLocaleString('fa-IR');
  }
}

function setFeedback(msg: string, tone: 'neutral' | 'ok' | 'error' = 'neutral'): void {
  feedbackMessage = msg;
  feedbackTone = tone;
}

function clearFeedback(): void {
  feedbackMessage = '';
}

function getAvailableTimeZones(): Array<{ value: string; label: string }> {
  const detected = detectDeviceTimeZone();
  if (TIME_ZONES.some((t) => t.value === detected)) return TIME_ZONES;
  return [{ value: detected, label: `دستگاه (${detected})` }, ...TIME_ZONES];
}

function getActiveWord(): WordRecord | null {
  if (words.length === 0) return null;
  if (activeWordId) {
    const found = words.find((w) => w.id === activeWordId);
    if (found) return found;
  }
  return words[0];
}

function updateChrome(): void {
  elRoot.classList.toggle('is-onboarding', !onboarded);
  elNav.hidden = !onboarded;

  const isOffline = typeof navigator !== 'undefined' && !navigator.onLine;
  elTopMeta.textContent = isOffline
    ? 'حالت آفلاین'
    : !onboarded
      ? 'راه‌اندازی'
      : currentTab === 'today'
        ? 'امروز'
        : currentTab === 'archive'
          ? 'بایگانی'
          : currentTab === 'review'
            ? 'مرور'
            : 'تنظیمات';

  for (const btn of elNav.querySelectorAll<HTMLButtonElement>('.nav-btn')) {
    const isCurrent = btn.dataset.tab === currentTab;
    if (isCurrent) btn.setAttribute('aria-current', 'page');
    else btn.removeAttribute('aria-current');
  }
}

function renderFeedbackNode(): HTMLElement | null {
  if (!feedbackMessage) return null;
  const p = el('p', 'inline-feedback', feedbackMessage);
  p.dataset.tone = feedbackTone;
  p.setAttribute('role', 'status');
  return p;
}

function createLevelCheckboxes(onChange: (next: WordLevel[]) => void): HTMLElement {
  const container = el('div', 'check-list');
  const allLevels: Array<{ level: WordLevel; desc: string }> = [
    { level: 1, desc: 'واژه‌های خوش‌آهنگ و کاربردی برای گفتار روزمره' },
    { level: 2, desc: 'واژه‌های ادبی‌تر برای نوشتار و بیان شیوا' },
    { level: 3, desc: 'واژه‌های کهن و برگزیده‌ی شعر و نثر کلاسیک' },
  ];

  for (const item of allLevels) {
    const label = el('label', 'check-row');
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = settings.levels.includes(item.level);
    cb.addEventListener('change', () => {
      const nextSet = new Set<WordLevel>(settings.levels);
      if (cb.checked) nextSet.add(item.level);
      else if (nextSet.size > 1) nextSet.delete(item.level);
      else {
        cb.checked = true;
        return;
      }
      onChange(Array.from(nextSet).sort() as WordLevel[]);
    });

    const textWrap = el('div');
    const title = el('div', undefined, `سطح ${toPersianDigits(item.level)} — ${LEVEL_LABELS[item.level]}`);
    title.style.fontWeight = '600';
    const desc = el('div', 'muted-note', item.desc);
    textWrap.append(title, desc);

    label.append(cb, textWrap);
    container.appendChild(label);
  }
  return container;
}

function createScheduleControls(onUpdate: () => void): HTMLElement {
  const wrap = el('div', 'settings-group');
  wrap.style.borderBottom = 'none';
  wrap.style.paddingBottom = '0';

  // Notifications per day stepper (1..10)
  const perDayField = el('div', 'field');
  perDayField.appendChild(el('span', 'field-label', 'تعداد اعلان در روز'));
  const stepper = el('div', 'stepper-row');
  const dec = el('button', 'stepper-btn', '−');
  dec.type = 'button';
  dec.setAttribute('aria-label', 'کاهش تعداد');
  const val = el('span', 'stepper-value', `${toPersianDigits(settings.perDay)} بار`);
  const inc = el('button', 'stepper-btn', '+');
  inc.type = 'button';
  inc.setAttribute('aria-label', 'افزایش تعداد');

  dec.addEventListener('click', () => {
    if (settings.perDay > 1) {
      settings.perDay -= 1;
      saveLocalSettings(settings);
      onUpdate();
    }
  });
  inc.addEventListener('click', () => {
    if (settings.perDay < 10) {
      settings.perDay += 1;
      saveLocalSettings(settings);
      onUpdate();
    }
  });
  stepper.append(dec, val, inc);
  perDayField.appendChild(stepper);

  // Start / End hour selects
  const hoursRow = el('div', 'field-row-2');
  const makeHourSelect = (id: string, labelText: string, value: number, onSelect: (h: number) => void) => {
    const f = el('div', 'field');
    const lbl = el('label', 'field-label', labelText);
    lbl.htmlFor = id;
    const sel = el('select', 'field-select');
    sel.id = id;
    for (let h = 0; h < 24; h++) {
      const opt = el('option', undefined, formatHour(h));
      opt.value = String(h);
      if (h === value) opt.selected = true;
      sel.appendChild(opt);
    }
    sel.addEventListener('change', () => {
      onSelect(Number(sel.value));
      saveLocalSettings(settings);
      onUpdate();
    });
    f.append(lbl, sel);
    return f;
  };

  hoursRow.append(
    makeHourSelect('start-hour', 'از ساعت', settings.startHour, (h) => {
      settings.startHour = h;
    }),
    makeHourSelect('end-hour', 'تا ساعت', settings.endHour, (h) => {
      settings.endHour = h;
    }),
  );

  // Timezone select
  const tzField = el('div', 'field');
  const tzLabel = el('label', 'field-label', 'منطقه‌ی زمانی');
  tzLabel.htmlFor = 'tz-select';
  const tzSelect = el('select', 'field-select');
  tzSelect.id = 'tz-select';
  for (const tz of getAvailableTimeZones()) {
    const opt = el('option', undefined, tz.label);
    opt.value = tz.value;
    if (tz.value === settings.timeZone) opt.selected = true;
    tzSelect.appendChild(opt);
  }
  tzSelect.addEventListener('change', () => {
    settings.timeZone = tzSelect.value;
    saveLocalSettings(settings);
    onUpdate();
  });
  tzField.append(tzLabel, tzSelect);

  const windowHint =
    settings.endHour <= settings.startHour
      ? 'این بازه از نیمه‌شب عبور می‌کند و اعلان‌ها تا صبح روز بعد پخش می‌شوند.'
      : 'اعلان‌ها به‌طور یکنواخت در این بازه پخش می‌شوند.';

  wrap.append(perDayField, hoursRow, el('p', 'muted-note', windowHint), tzField);
  return wrap;
}

function renderOnboarding(): void {
  const wrap = el('section', 'onboarding');
  wrap.appendChild(el('p', 'onboarding-step-line', `گام ${toPersianDigits(onboardingStep)} از ۴`));

  const iosNotStandalone = isIOSDevice() && !isStandaloneMode();

  if (onboardingStep === 1) {
    wrap.appendChild(el('h2', 'onboarding-title', 'هر روز یک واژه‌ی اصیل فارسی'));
    if (iosNotStandalone) {
      wrap.appendChild(
        el(
          'p',
          'muted-note',
          'برای دریافت اعلان روی آیفون، ابتدا این برنامه را از Safari به صفحه‌ی اصلی اضافه کنید.',
        ),
      );
      const ol = el('ol', 'install-steps');
      const items = [
        'دکمه‌ی اشتراک‌گذاری (Share) را در پایین Safari لمس کنید.',
        'گزینه‌ی Add to Home Screen را انتخاب کنید.',
        'برنامه را از آیکون روی صفحه‌ی اصلی باز کنید.',
      ];
      items.forEach((txt, idx) => {
        const li = el('li', 'install-step');
        li.append(el('span', 'install-step-num', toPersianDigits(idx + 1)), el('span', undefined, txt));
        ol.appendChild(li);
      });
      wrap.appendChild(ol);
    } else {
      wrap.appendChild(
        el(
          'p',
          'muted-note',
          'واژه‌های کوتاه، دقیق و ادبی در کنار شاهد شعری از گنجور؛ بدون شلوغی و قابل استفاده در حالت آفلاین.',
        ),
      );
    }

    const footer = el('div', 'onboarding-footer');
    const next = el('button', 'btn btn-primary', 'ادامه');
    next.type = 'button';
    next.addEventListener('click', () => {
      onboardingStep = 2;
      render();
    });
    footer.appendChild(next);
    wrap.appendChild(footer);
  } else if (onboardingStep === 2) {
    wrap.appendChild(el('h2', 'onboarding-title', 'انتخاب سطح واژه‌ها'));
    wrap.appendChild(el('p', 'muted-note', 'می‌توانید یکی یا چند سطح را هم‌زمان انتخاب کنید.'));
    wrap.appendChild(
      createLevelCheckboxes((nextLevels) => {
        settings.levels = nextLevels;
        saveLocalSettings(settings);
      }),
    );

    const footer = el('div', 'onboarding-footer');
    const next = el('button', 'btn btn-primary', 'ادامه');
    next.type = 'button';
    next.addEventListener('click', () => {
      onboardingStep = 3;
      render();
    });
    const back = el('button', 'btn btn-text', 'بازگشت');
    back.type = 'button';
    back.addEventListener('click', () => {
      onboardingStep = 1;
      render();
    });
    footer.append(next, back);
    wrap.appendChild(footer);
  } else if (onboardingStep === 3) {
    wrap.appendChild(el('h2', 'onboarding-title', 'زمان‌بندی یادآوری‌ها'));
    wrap.appendChild(el('p', 'muted-note', 'مشخص کنید روزانه چند واژه و در چه ساعتی ارسال شود.'));
    wrap.appendChild(createScheduleControls(() => render()));

    const footer = el('div', 'onboarding-footer');
    const next = el('button', 'btn btn-primary', 'ادامه');
    next.type = 'button';
    next.addEventListener('click', () => {
      onboardingStep = 4;
      render();
    });
    const back = el('button', 'btn btn-text', 'بازگشت');
    back.type = 'button';
    back.addEventListener('click', () => {
      onboardingStep = 2;
      render();
    });
    footer.append(next, back);
    wrap.appendChild(footer);
  } else {
    wrap.appendChild(el('h2', 'onboarding-title', 'دریافت اعلان روزانه'));
    wrap.appendChild(
      el(
        'p',
        'muted-note',
        iosNotStandalone
          ? 'اعلان روی آیفون فقط پس از افزودن برنامه به صفحه‌ی اصلی فعال می‌شود. فعلاً می‌توانید بدون اعلان ادامه دهید.'
          : 'فقط با لمس دکمه‌ی زیر مجوز اعلان درخواست می‌شود و تنظیمات شما روی سرور ثبت می‌گردد.',
      ),
    );

    const fb = renderFeedbackNode();
    if (fb) wrap.appendChild(fb);

    const footer = el('div', 'onboarding-footer');
    if (!iosNotStandalone && hasPushSupport()) {
      const enable = el('button', 'btn btn-primary', isBusy ? 'در حال فعال‌سازی…' : 'روشن کردن یادآوری‌ها');
      enable.type = 'button';
      enable.disabled = isBusy;
      enable.addEventListener('click', async () => {
        isBusy = true;
        clearFeedback();
        render();
        try {
          const result = await enablePushOnTap(settings);
          subscription = result.subscription;
          device = result.device;
          onboarded = true;
          setOnboarded(true);
          setFeedback('یادآوری‌ها فعال شد.', 'ok');
          currentTab = 'today';
        } catch (err) {
          setFeedback(err instanceof Error ? err.message : 'فعال‌سازی اعلان ناموفق بود.', 'error');
        } finally {
          isBusy = false;
          render();
        }
      });
      footer.appendChild(enable);
    }

    const skip = el('button', 'btn btn-text', 'فعلاً بدون اعلان ادامه بده');
    skip.type = 'button';
    skip.addEventListener('click', () => {
      onboarded = true;
      setOnboarded(true);
      clearFeedback();
      currentTab = 'today';
      render();
    });
    const back = el('button', 'btn btn-text', 'بازگشت');
    back.type = 'button';
    back.addEventListener('click', () => {
      onboardingStep = 3;
      clearFeedback();
      render();
    });
    footer.append(skip, back);
    wrap.appendChild(footer);
  }

  elMain.appendChild(wrap);
}

function renderToday(): void {
  const wrap = el('section', 'screen');
  const fb = renderFeedbackNode();
  if (fb) wrap.appendChild(fb);

  const word = getActiveWord();
  if (!word) {
    const empty = el('div', 'hero-block');
    empty.append(
      el('p', 'kicker', 'در انتظار واژه'),
      el('h2', 'onboarding-title', 'هنوز واژه‌ای دریافت نشده است'),
      el(
        'p',
        'muted-note',
        'پس از تأیید واژه‌ها در صفحه‌ی بازبینی یا رسیدن نخستین اعلان، واژه‌ها این‌جا نمایش داده می‌شوند و آفلاین در دسترس می‌مانند.',
      ),
    );
    wrap.appendChild(empty);
    elMain.appendChild(wrap);
    return;
  }

  activeWordId = word.id;
  saveActiveWordId(word.id);

  // Word hero
  const hero = el('article', 'hero-block');
  hero.append(
    el('p', 'kicker', `سطح ${toPersianDigits(word.level)} · ${LEVEL_LABELS[word.level]}`),
    el('h2', 'hero-word', word.word_with_diacritics),
    el('p', 'hero-meaning', word.meaning),
  );
  const instead = el('p', 'hero-instead');
  instead.append('به‌جای ', el('strong', undefined, word.instead_of));
  hero.appendChild(instead);
  wrap.appendChild(hero);

  // Examples
  const examplesGroup = el('div', 'word-detail-group');
  examplesGroup.appendChild(el('p', 'detail-label', 'نمونه‌ی کاربرد'));
  for (const ex of word.examples) {
    examplesGroup.appendChild(el('p', 'example-line', ex));
  }
  wrap.appendChild(examplesGroup);

  // Synonyms & usage note
  const metaGroup = el('div', 'word-detail-group');
  if (word.synonyms.length > 0) {
    metaGroup.appendChild(el('p', 'detail-label', 'هم‌معنی'));
    metaGroup.appendChild(el('p', 'inline-synonyms', word.synonyms.join(' · ')));
  }
  if (word.usage_note) {
    metaGroup.appendChild(el('p', 'detail-label', 'نکته‌ی کاربرد'));
    metaGroup.appendChild(el('p', 'muted-note', word.usage_note));
  }
  wrap.appendChild(metaGroup);

  // Verse (if fetched from Ganjoor)
  if (word.verse) {
    const verseGroup = el('div', 'word-detail-group');
    const bq = el('blockquote', 'verse-block');
    bq.appendChild(el('p', 'verse-text', word.verse.text));
    const credit = el('p', 'verse-credit');
    credit.append(`${word.verse.poet} · `);
    if (isValidGanjoorUrl(word.verse.url)) {
      const link = document.createElement('a');
      link.href = word.verse.url;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.textContent = 'منبع شعر: گنجور';
      credit.appendChild(link);
    } else {
      credit.append('منبع شعر: گنجور');
    }
    bq.appendChild(credit);
    verseGroup.appendChild(bq);
    wrap.appendChild(verseGroup);
  }

  // Save & Leitner actions
  const actions = el('div', 'word-actions');
  const isSaved = savedIds.has(word.id);
  const saveBtn = el('button', 'btn btn-outline', isSaved ? 'نشان‌شده' : 'نشان کردن');
  saveBtn.type = 'button';
  saveBtn.setAttribute('aria-pressed', isSaved ? 'true' : 'false');
  saveBtn.addEventListener('click', () => {
    if (savedIds.has(word.id)) savedIds.delete(word.id);
    else savedIds.add(word.id);
    saveSavedIds(savedIds);
    render();
  });

  const inLeitner = Boolean(leitner[word.id]);
  const leitnerBtn = el('button', 'btn btn-outline', inLeitner ? 'در مرور لایتنر' : 'افزودن به مرور');
  leitnerBtn.type = 'button';
  leitnerBtn.setAttribute('aria-pressed', inLeitner ? 'true' : 'false');
  leitnerBtn.addEventListener('click', () => {
    if (inLeitner) {
      currentTab = 'review';
    } else {
      leitner = addWordToLeitner(leitner, word.id);
      setFeedback('واژه به خانه‌ی ۱ مرور لایتنر افزوده شد.', 'ok');
    }
    render();
  });
  actions.append(saveBtn, leitnerBtn);
  wrap.appendChild(actions);

  // Prev / Next pager when multiple words are cached
  if (words.length > 1) {
    const idx = Math.max(0, words.findIndex((w) => w.id === word.id));
    const pager = el('div', 'word-pager');
    const prev = el('button', 'btn btn-text', 'واژه‌ی قبلی');
    prev.type = 'button';
    prev.disabled = idx <= 0;
    prev.addEventListener('click', () => {
      activeWordId = words[idx - 1].id;
      clearFeedback();
      render();
      window.scrollTo({ top: 0, behavior: 'auto' });
    });

    const count = el(
      'span',
      'pager-count',
      `${toPersianDigits(idx + 1)} از ${toPersianDigits(words.length)}`,
    );

    const next = el('button', 'btn btn-text', 'واژه‌ی بعدی');
    next.type = 'button';
    next.disabled = idx >= words.length - 1;
    next.addEventListener('click', () => {
      activeWordId = words[idx + 1].id;
      clearFeedback();
      render();
      window.scrollTo({ top: 0, behavior: 'auto' });
    });

    pager.append(prev, count, next);
    wrap.appendChild(pager);
  }

  elMain.appendChild(wrap);
}

function renderArchive(): void {
  const wrap = el('section', 'screen');

  const search = document.createElement('input');
  search.type = 'search';
  search.className = 'search-input';
  search.placeholder = 'جست‌وجو در واژه، معنی یا هم‌معنی…';
  search.value = archiveQuery;
  search.setAttribute('aria-label', 'جست‌وجوی واژه‌ها');

  const strip = el('div', 'tab-strip');
  const allBtn = el('button', 'strip-btn', `همه (${toPersianDigits(words.length)})`);
  allBtn.type = 'button';
  allBtn.setAttribute('aria-pressed', archiveFilter === 'all' ? 'true' : 'false');
  allBtn.addEventListener('click', () => {
    archiveFilter = 'all';
    render();
  });

  const savedCount = words.filter((w) => savedIds.has(w.id)).length;
  const savedBtn = el('button', 'strip-btn', `نشان‌شده‌ها (${toPersianDigits(savedCount)})`);
  savedBtn.type = 'button';
  savedBtn.setAttribute('aria-pressed', archiveFilter === 'saved' ? 'true' : 'false');
  savedBtn.addEventListener('click', () => {
    archiveFilter = 'saved';
    render();
  });
  strip.append(allBtn, savedBtn);

  const listEl = el('ul', 'archive-list');

  const populateList = () => {
    listEl.textContent = '';
    const q = archiveQuery.trim();
    const filtered = words.filter((w) => {
      if (archiveFilter === 'saved' && !savedIds.has(w.id)) return false;
      if (!q) return true;
      return (
        w.word.includes(q) ||
        w.word_with_diacritics.includes(q) ||
        w.meaning.includes(q) ||
        w.instead_of.includes(q) ||
        w.synonyms.some((s) => s.includes(q))
      );
    });

    if (filtered.length === 0) {
      const li = el('li', 'archive-row');
      const p = el(
        'p',
        'muted-note',
        archiveFilter === 'saved'
          ? 'هنوز واژه‌ای نشان نکرده‌اید.'
          : words.length === 0
            ? 'هنوز واژه‌ای در بایگانی این دستگاه ذخیره نشده است.'
            : 'واژه‌ای مطابق جست‌وجو پیدا نشد.',
      );
      p.style.paddingBlock = '24px';
      li.appendChild(p);
      listEl.appendChild(li);
      return;
    }

    for (const w of filtered) {
      const li = el('li', 'archive-row');
      const btn = el('button', 'archive-btn');
      btn.type = 'button';
      btn.addEventListener('click', () => {
        activeWordId = w.id;
        saveActiveWordId(w.id);
        currentTab = 'today';
        clearFeedback();
        render();
        window.scrollTo({ top: 0, behavior: 'auto' });
      });

      const left = el('span');
      left.append(el('span', 'archive-word', w.word), el('span', 'archive-meaning', w.meaning));
      const right = el('span', 'archive-level', LEVEL_LABELS[w.level]);
      btn.append(left, right);
      li.appendChild(btn);
      listEl.appendChild(li);
    }
  };

  search.addEventListener('input', () => {
    archiveQuery = search.value;
    populateList();
  });

  populateList();
  wrap.append(search, strip, listEl);
  elMain.appendChild(wrap);
}

function renderReview(): void {
  const wrap = el('section', 'screen');
  const now = Date.now();

  // Seed any saved words missing from Leitner? Keep explicit so user controls their deck.
  const wordById = new Map(words.map((w) => [w.id, w]));
  const boxCounts: Record<1 | 2 | 3 | 4 | 5, number> = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
  const dueCards: LeitnerCard[] = [];

  for (const card of Object.values(leitner)) {
    if (!wordById.has(card.wordId)) continue;
    boxCounts[card.box] = (boxCounts[card.box] ?? 0) + 1;
    if (card.dueAt <= now) dueCards.push(card);
  }
  dueCards.sort((a, b) => a.dueAt - b.dueAt);

  // 5-box Leitner strip
  const strip = el('div', 'leitner-strip');
  ([1, 2, 3, 4, 5] as const).forEach((box) => {
    const cell = el('div', 'leitner-cell');
    cell.append(
      el('span', 'leitner-num', toPersianDigits(boxCounts[box])),
      el('span', 'leitner-label', `خانه ${toPersianDigits(box)}`),
    );
    strip.appendChild(cell);
  });
  wrap.appendChild(strip);

  const dueWord =
    dueCards.find((c) => c.wordId === reviewCurrentWordId) ?? dueCards[0] ?? null;
  reviewCurrentWordId = dueWord ? dueWord.wordId : null;

  if (!dueWord) {
    const totalCards = Object.keys(leitner).filter((id) => wordById.has(id)).length;
    const empty = el('div', 'review-card');
    empty.append(
      el(
        'h2',
        'section-heading',
        totalCards === 0 ? 'صف مرور خالی است' : 'مرور امروز تمام شد',
      ),
      el(
        'p',
        'muted-note',
        totalCards === 0
          ? 'از صفحه‌ی امروز، واژه‌ها را با دکمه‌ی «افزودن به مرور» وارد جعبه‌ی لایتنر کنید.'
          : 'همه‌ی کارت‌های سررسیدشده مرور شدند. کارت‌های بعدی بر اساس فاصله‌ی ۱، ۲، ۴، ۸ و ۱۶ روزه برمی‌گردند.',
      ),
    );
    wrap.appendChild(empty);
    elMain.appendChild(wrap);
    return;
  }

  const word = wordById.get(dueWord.wordId)!;
  const card = el('article', 'review-card');
  card.append(
    el(
      'p',
      'kicker',
      `خانه ${toPersianDigits(dueWord.box)} از ۵ · ${toPersianDigits(dueCards.length)} کارت آماده`,
    ),
    el('h2', 'hero-word', word.word_with_diacritics),
  );

  if (!reviewRevealed) {
    const revealBtn = el('button', 'btn btn-primary', 'نمایش معنی');
    revealBtn.type = 'button';
    revealBtn.addEventListener('click', () => {
      reviewRevealed = true;
      render();
    });
    card.appendChild(revealBtn);
  } else {
    const ans = el('div', 'review-answer');
    ans.append(
      el('p', 'hero-meaning', word.meaning),
      el('p', 'muted-note', `به‌جای: ${word.instead_of}`),
      el('p', 'example-line', word.examples[0]),
    );
    card.appendChild(ans);

    const gradeRow = el('div', 'review-grade-row');
    const forgotBtn = el('button', 'btn btn-outline', 'فراموش کردم');
    forgotBtn.type = 'button';
    forgotBtn.addEventListener('click', () => {
      leitner = gradeLeitnerCard(leitner, word.id, false);
      reviewRevealed = false;
      reviewCurrentWordId = null;
      render();
    });

    const nextBox = Math.min(5, dueWord.box + 1) as 1 | 2 | 3 | 4 | 5;
    const knewBtn = el(
      'button',
      'btn btn-primary',
      `بلدم (${toPersianDigits(LEITNER_INTERVAL_DAYS[nextBox])} روز)`,
    );
    knewBtn.type = 'button';
    knewBtn.addEventListener('click', () => {
      leitner = gradeLeitnerCard(leitner, word.id, true);
      reviewRevealed = false;
      reviewCurrentWordId = null;
      render();
    });

    gradeRow.append(forgotBtn, knewBtn);
    card.appendChild(gradeRow);
  }

  wrap.appendChild(card);
  elMain.appendChild(wrap);
}

async function persistSettingsIfSubscribed(): Promise<void> {
  if (!subscription) return;
  try {
    device = await updateDeviceSettings({ ...settings, onboardingDone: true });
    setFeedback('تنظیمات ذخیره شد و زمان‌بندی به‌روزرسانی گردید.', 'ok');
  } catch (err) {
    setFeedback(err instanceof Error ? err.message : 'ذخیره‌ی تنظیمات روی سرور ناموفق بود.', 'error');
  }
}

function renderSettings(): void {
  const wrap = el('section', 'screen');
  const fb = renderFeedbackNode();
  if (fb) wrap.appendChild(fb);

  // Levels group
  const levelsGroup = el('div', 'settings-group');
  levelsGroup.appendChild(el('h2', 'section-heading', 'سطح واژه‌ها'));
  levelsGroup.appendChild(
    createLevelCheckboxes(async (nextLevels) => {
      settings.levels = nextLevels;
      saveLocalSettings(settings);
      await persistSettingsIfSubscribed();
      render();
    }),
  );
  wrap.appendChild(levelsGroup);

  // Schedule group
  const schedGroup = el('div', 'settings-group');
  schedGroup.appendChild(el('h2', 'section-heading', 'زمان‌بندی ارسال'));
  schedGroup.appendChild(
    createScheduleControls(async () => {
      await persistSettingsIfSubscribed();
      render();
    }),
  );
  wrap.appendChild(schedGroup);

  // Push status & actions
  const pushGroup = el('div', 'settings-group');
  pushGroup.appendChild(el('h2', 'section-heading', 'اعلان‌ها'));

  const dl = el('dl', 'status-rows');
  const addRow = (dt: string, dd: string) => {
    const row = el('div', 'status-row');
    row.append(el('dt', undefined, dt), el('dd', undefined, dd));
    dl.appendChild(row);
  };

  const perm = getNotificationPermission();
  addRow(
    'وضعیت اشتراک',
    subscription ? (settings.paused ? 'متوقف موقت' : 'فعال') : 'غیرفعال',
  );
  addRow('مجوز مرورگر', perm);
  addRow('ارسال بعدی', settings.paused ? 'متوقف' : formatNextSend(device?.nextSendAt ?? null, settings.timeZone));
  addRow(
    'ارسال / خطا',
    `${toPersianDigits(device?.sentCount ?? 0)} موفق · ${toPersianDigits(device?.failedCount ?? 0)} ناموفق`,
  );
  if (device?.lastError) {
    addRow('آخرین خطا', device.lastError);
  }
  pushGroup.appendChild(dl);

  const iosNotStandalone = isIOSDevice() && !isStandaloneMode();
  if (!subscription) {
    if (iosNotStandalone) {
      pushGroup.appendChild(
        el('p', 'muted-note', 'در آیفون، برنامه را از Safari به صفحه‌ی اصلی اضافه کنید تا اعلان فعال شود.'),
      );
    } else if (hasPushSupport()) {
      const enableBtn = el('button', 'btn btn-primary', 'روشن کردن یادآوری‌ها');
      enableBtn.type = 'button';
      enableBtn.disabled = isBusy;
      enableBtn.addEventListener('click', async () => {
        isBusy = true;
        render();
        try {
          const res = await enablePushOnTap(settings);
          subscription = res.subscription;
          device = res.device;
          setFeedback('یادآوری‌ها فعال شد.', 'ok');
        } catch (err) {
          setFeedback(err instanceof Error ? err.message : 'خطا در فعال‌سازی اعلان.', 'error');
        } finally {
          isBusy = false;
          render();
        }
      });
      pushGroup.appendChild(enableBtn);
    }
  } else {
    const testBtn = el('button', 'btn btn-outline', 'اعلان آزمایشی');
    testBtn.type = 'button';
    testBtn.disabled = isBusy;
    testBtn.addEventListener('click', async () => {
      isBusy = true;
      render();
      try {
        await sendTestNotification(subscription?.endpoint);
        const synced = await fetchDeviceSync();
        if (synced) device = synced.device;
        setFeedback('اعلان آزمایشی ارسال شد.', 'ok');
      } catch (err) {
        setFeedback(err instanceof Error ? err.message : 'ارسال اعلان آزمایشی ناموفق بود.', 'error');
      } finally {
        isBusy = false;
        render();
      }
    });

    const pauseBtn = el(
      'button',
      'btn btn-outline',
      settings.paused ? 'ادامه‌ی یادآوری‌ها' : 'توقف موقت یادآوری‌ها',
    );
    pauseBtn.type = 'button';
    pauseBtn.disabled = isBusy;
    pauseBtn.addEventListener('click', async () => {
      settings.paused = !settings.paused;
      saveLocalSettings(settings);
      await persistSettingsIfSubscribed();
      render();
    });

    pushGroup.append(testBtn, pauseBtn);
  }
  wrap.appendChild(pushGroup);

  // Privacy / Delete my data
  const dataGroup = el('div', 'settings-group');
  dataGroup.style.borderBottom = 'none';
  dataGroup.append(
    el('h2', 'section-heading', 'حریم خصوصی و داده‌ها'),
    el('p', 'muted-note', 'با حذف داده‌ها، اشتراک اعلان، تاریخچه و تنظیمات این دستگاه به‌طور کامل پاک می‌شوند.'),
  );

  if (!confirmDeleteOpen) {
    const delBtn = el('button', 'btn btn-danger', 'پاک کردن داده‌های من');
    delBtn.type = 'button';
    delBtn.addEventListener('click', () => {
      confirmDeleteOpen = true;
      render();
    });
    dataGroup.appendChild(delBtn);
  } else {
    const confirmBox = el('div', 'confirm-box');
    confirmBox.appendChild(el('p', 'muted-note', 'آیا از پاک کردن دائمی همه‌ی داده‌های این دستگاه مطمئن هستید؟'));
    const row = el('div', 'field-row-2');
    const confirmBtn = el('button', 'btn btn-danger', 'بله، پاک شود');
    confirmBtn.type = 'button';
    confirmBtn.disabled = isBusy;
    confirmBtn.addEventListener('click', async () => {
      isBusy = true;
      render();
      try {
        await deleteMyDeviceData();
      } catch {
        // Proceed clearing local state even when offline.
      }
      clearAllLocalData();
      subscription = null;
      device = null;
      words = [];
      savedIds = new Set();
      leitner = {};
      saveLeitnerMap(leitner);
      activeWordId = null;
      settings = loadLocalSettings();
      onboarded = false;
      onboardingStep = 1;
      confirmDeleteOpen = false;
      isBusy = false;
      setFeedback('همه‌ی داده‌های این دستگاه پاک شدند.', 'ok');
      render();
    });
    const cancelBtn = el('button', 'btn btn-outline', 'انصراف');
    cancelBtn.type = 'button';
    cancelBtn.addEventListener('click', () => {
      confirmDeleteOpen = false;
      render();
    });
    row.append(confirmBtn, cancelBtn);
    confirmBox.appendChild(row);
    dataGroup.appendChild(confirmBox);
  }

  wrap.appendChild(dataGroup);
  elMain.appendChild(wrap);
}

function render(): void {
  updateChrome();
  elMain.textContent = '';

  if (!onboarded) {
    renderOnboarding();
    return;
  }

  if (currentTab === 'today') renderToday();
  else if (currentTab === 'archive') renderArchive();
  else if (currentTab === 'review') renderReview();
  else renderSettings();
}

async function syncOnlineState(): Promise<void> {
  // 1. Register service worker for offline shell + push
  if ('serviceWorker' in navigator) {
    void registerServiceWorker().catch(() => {});
  }

  // 2. Verify active push subscription on every app open
  try {
    const verified = await verifySubscriptionOnOpen();
    subscription = verified.subscription;
    if (verified.device) {
      device = verified.device;
      settings = verified.device.settings;
      saveLocalSettings(settings);
      if (verified.device.onboardingDone && !onboarded) {
        onboarded = true;
        setOnboarded(true);
      }
    }
  } catch {
    // Keep working offline with cached state.
  }

  // 3. Sync approved words + words already received by this device
  try {
    const [approved, synced] = await Promise.all([
      fetchApprovedWords(),
      subscription ? fetchDeviceSync() : Promise.resolve(null),
    ]);
    if (synced) {
      device = synced.device;
      settings = synced.device.settings;
      saveLocalSettings(settings);
      words = mergeCachedWords([...synced.receivedWords, ...approved]);
    } else if (approved.length > 0) {
      words = mergeCachedWords(approved);
    }
  } catch {
    // Offline: cached words remain intact.
  }

  // 4. Notification deep link: open exact word from /?word=<id>
  const params = new URLSearchParams(window.location.search);
  const targetWordId = params.get('word');
  if (targetWordId) {
    let found = words.find((w) => w.id === targetWordId) ?? null;
    if (!found) {
      const fetched = await fetchApprovedWordById(targetWordId).catch(() => null);
      if (fetched) {
        words = mergeCachedWords([fetched, ...words]);
        found = fetched;
      }
    }
    if (found) {
      activeWordId = found.id;
      saveActiveWordId(found.id);
      currentTab = 'today';
      onboarded = true;
      setOnboarded(true);
    }
  }

  render();
}

for (const btn of elNav.querySelectorAll<HTMLButtonElement>('.nav-btn')) {
  btn.addEventListener('click', () => {
    const tab = btn.dataset.tab as Tab;
    if (!tab || tab === currentTab) return;
    currentTab = tab;
    confirmDeleteOpen = false;
    clearFeedback();
    render();
    window.scrollTo({ top: 0, behavior: 'auto' });
  });
}

window.addEventListener('online', () => {
  void syncOnlineState();
});
window.addEventListener('offline', () => {
  updateChrome();
});
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') {
    void verifySubscriptionOnOpen()
      .then((verified) => {
        if (verified.subscription) subscription = verified.subscription;
        if (verified.device) device = verified.device;
        updateChrome();
      })
      .catch(() => {});
  }
});

// Check initial ?word=<id> synchronously so cached word opens instantly even offline.
const initialWordParam = new URLSearchParams(window.location.search).get('word');
if (initialWordParam) {
  activeWordId = initialWordParam;
  currentTab = 'today';
  onboarded = true;
}

render();
void syncOnlineState();
