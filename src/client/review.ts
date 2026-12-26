import {
  LEVEL_LABELS,
  isValidGanjoorUrl,
  type WordLevel,
  type WordRecord,
  type WordStatus,
} from '../shared/words';

interface ReviewCounts {
  total: number;
  draft: number;
  approved: number;
}

interface ReviewListResponse {
  ok?: boolean;
  counts?: ReviewCounts;
  words?: WordRecord[];
  word?: WordRecord;
  status?: WordStatus;
  error?: string;
}

const elAuthPanel = mustGet<HTMLElement>('auth-panel');
const elLoginForm = mustGet<HTMLFormElement>('login-form');
const elSecretInput = mustGet<HTMLInputElement>('secret-input');
const elLogoutBtn = mustGet<HTMLButtonElement>('btn-logout');
const elFeedback = mustGet<HTMLParagraphElement>('review-feedback');
const elWorkspace = mustGet<HTMLElement>('workspace');
const elCounts = mustGet<HTMLElement>('counts-line');
const elLevelFilter = mustGet<HTMLSelectElement>('level-filter');
const elWordList = mustGet<HTMLUListElement>('word-list');
const elEditorEmpty = mustGet<HTMLElement>('editor-empty');
const elEditorForm = mustGet<HTMLFormElement>('editor-form');
const elEditorMeta = mustGet<HTMLElement>('editor-meta');
const elEditorHeading = mustGet<HTMLElement>('editor-heading');
const elToggleStatusBtn = mustGet<HTMLButtonElement>('btn-toggle-status');
const elSaveApproveBtn = mustGet<HTMLButtonElement>('btn-save-approve');
const elClearVerseBtn = mustGet<HTMLButtonElement>('btn-clear-verse');
const elVerseLinkPreview = mustGet<HTMLAnchorElement>('verse-link-preview');

const fWord = mustGet<HTMLInputElement>('f-word');
const fDiacritics = mustGet<HTMLInputElement>('f-diacritics');
const fLevel = mustGet<HTMLSelectElement>('f-level');
const fStatus = mustGet<HTMLSelectElement>('f-status');
const fMeaning = mustGet<HTMLTextAreaElement>('f-meaning');
const fInsteadOf = mustGet<HTMLInputElement>('f-instead-of');
const fEx1 = mustGet<HTMLTextAreaElement>('f-ex1');
const fEx2 = mustGet<HTMLTextAreaElement>('f-ex2');
const fSynonyms = mustGet<HTMLInputElement>('f-synonyms');
const fUsageNote = mustGet<HTMLTextAreaElement>('f-usage-note');
const fVerseText = mustGet<HTMLTextAreaElement>('f-verse-text');
const fVersePoet = mustGet<HTMLInputElement>('f-verse-poet');
const fVerseUrl = mustGet<HTMLInputElement>('f-verse-url');

let words: WordRecord[] = [];
let counts: ReviewCounts = { total: 0, draft: 0, approved: 0 };
let statusFilter: 'all' | WordStatus = 'all';
let levelFilter: 'all' | '1' | '2' | '3' = 'all';
let selectedWordId: string | null = null;

function mustGet<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Missing #${id}`);
  return el as T;
}

function showFeedback(message: string, tone: 'neutral' | 'ok' | 'error' = 'neutral'): void {
  elFeedback.textContent = message;
  elFeedback.dataset.tone = tone;
  elFeedback.hidden = false;
}

function hideFeedback(): void {
  elFeedback.hidden = true;
}

function setAuthenticated(authenticated: boolean): void {
  elAuthPanel.hidden = authenticated;
  elWorkspace.hidden = !authenticated;
  elLogoutBtn.hidden = !authenticated;
}

function updateVersePreview(): void {
  const candidate = fVerseUrl.value.trim();
  if (isValidGanjoorUrl(candidate)) {
    elVerseLinkPreview.href = candidate;
    elVerseLinkPreview.hidden = false;
  } else {
    elVerseLinkPreview.removeAttribute('href');
    elVerseLinkPreview.hidden = true;
  }
}

function renderCounts(): void {
  elCounts.textContent = `کل: ${counts.total} · پیش‌نویس: ${counts.draft} · تأییدشده: ${counts.approved}`;
}

function renderWordList(): void {
  elWordList.textContent = '';

  if (words.length === 0) {
    const emptyLi = document.createElement('li');
    emptyLi.className = 'word-item';
    const msg = document.createElement('p');
    msg.className = 'panel-lead';
    msg.style.padding = '16px';
    msg.style.margin = '0';
    msg.textContent = 'واژه‌ای با این فیلتر پیدا نشد.';
    emptyLi.appendChild(msg);
    elWordList.appendChild(emptyLi);
    return;
  }

  for (const w of words) {
    const li = document.createElement('li');
    li.className = 'word-item';

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'word-item-btn';
    btn.setAttribute('aria-current', w.id === selectedWordId ? 'true' : 'false');
    btn.addEventListener('click', () => {
      selectedWordId = w.id;
      renderWordList();
      populateEditor(w);
    });

    const main = document.createElement('span');
    main.className = 'word-item-main';

    const title = document.createElement('span');
    title.className = 'word-item-title';
    title.textContent = w.word;

    const sub = document.createElement('span');
    sub.className = 'word-item-sub';
    sub.textContent = `سطح ${w.level} · ${LEVEL_LABELS[w.level]} · ${w.verse ? w.verse.poet : 'بی‌بیت'}`;

    main.append(title, sub);

    const statusSpan = document.createElement('span');
    statusSpan.className = 'word-item-status';
    statusSpan.dataset.status = w.status;
    statusSpan.textContent = w.status === 'approved' ? 'تأییدشده' : 'پیش‌نویس';

    btn.append(main, statusSpan);
    li.appendChild(btn);
    elWordList.appendChild(li);
  }
}

function populateEditor(w: WordRecord): void {
  elEditorEmpty.hidden = true;
  elEditorForm.hidden = false;

  elEditorMeta.textContent = `${w.id} · سطح ${w.level} (${LEVEL_LABELS[w.level]})`;
  elEditorHeading.textContent = w.word_with_diacritics;
  elToggleStatusBtn.textContent = w.status === 'approved' ? 'بازگشت به پیش‌نویس' : 'تأیید واژه';

  fWord.value = w.word;
  fDiacritics.value = w.word_with_diacritics;
  fLevel.value = String(w.level);
  fStatus.value = w.status;
  fMeaning.value = w.meaning;
  fInsteadOf.value = w.instead_of;
  fEx1.value = w.examples[0];
  fEx2.value = w.examples[1];
  fSynonyms.value = w.synonyms.join('، ');
  fUsageNote.value = w.usage_note;

  if (w.verse) {
    fVerseText.value = w.verse.text;
    fVersePoet.value = w.verse.poet;
    fVerseUrl.value = w.verse.url;
  } else {
    fVerseText.value = '';
    fVersePoet.value = '';
    fVerseUrl.value = '';
  }
  updateVersePreview();
}

function clearEditor(): void {
  elEditorEmpty.hidden = false;
  elEditorForm.hidden = true;
}

async function fetchJson(url: string, init?: RequestInit): Promise<{ res: Response; data: ReviewListResponse }> {
  const res = await fetch(url, {
    credentials: 'same-origin',
    cache: 'no-store',
    ...init,
  });
  let data: ReviewListResponse = {};
  try {
    data = (await res.json()) as ReviewListResponse;
  } catch {
    data = {};
  }
  return { res, data };
}

async function loadWords(): Promise<boolean> {
  const params = new URLSearchParams();
  if (statusFilter !== 'all') params.set('status', statusFilter);
  if (levelFilter !== 'all') params.set('level', levelFilter);

  const query = params.toString();
  const { res, data } = await fetchJson(`/api/review/words${query ? `?${query}` : ''}`);

  if (res.status === 401) {
    setAuthenticated(false);
    return false;
  }

  if (!res.ok || !data.ok) {
    showFeedback(data.error || `خطا در دریافت فهرست واژه‌ها (HTTP ${res.status}).`, 'error');
    if (res.status === 503) setAuthenticated(false);
    return false;
  }

  setAuthenticated(true);
  words = data.words ?? [];
  counts = data.counts ?? { total: 0, draft: 0, approved: 0 };
  renderCounts();

  const selected = words.find((w) => w.id === selectedWordId) ?? words[0] ?? null;
  selectedWordId = selected ? selected.id : null;
  renderWordList();

  if (selected) {
    populateEditor(selected);
  } else {
    clearEditor();
  }
  return true;
}

function buildPayloadFromForm(overrideStatus?: WordStatus): Record<string, unknown> {
  const verseText = fVerseText.value.trim();
  const versePoet = fVersePoet.value.trim();
  const verseUrl = fVerseUrl.value.trim();

  const synonyms = fSynonyms.value
    .split(/[،,]/)
    .map((s) => s.trim())
    .filter(Boolean);

  return {
    word: fWord.value.trim(),
    word_with_diacritics: fDiacritics.value.trim(),
    level: Number(fLevel.value) as WordLevel,
    meaning: fMeaning.value.trim(),
    instead_of: fInsteadOf.value.trim(),
    examples: [fEx1.value.trim(), fEx2.value.trim()],
    synonyms,
    usage_note: fUsageNote.value.trim(),
    verse:
      verseText || versePoet || verseUrl
        ? { text: verseText, poet: versePoet, url: verseUrl }
        : null,
    status: overrideStatus ?? (fStatus.value === 'approved' ? 'approved' : 'draft'),
  };
}

async function saveCurrentWord(overrideStatus?: WordStatus): Promise<void> {
  if (!selectedWordId) return;
  hideFeedback();

  const payload = buildPayloadFromForm(overrideStatus);
  const { res, data } = await fetchJson(`/api/review/words/${encodeURIComponent(selectedWordId)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });

  if (res.status === 401) {
    setAuthenticated(false);
    showFeedback('نشست بازبینی منقضی شد. دوباره وارد شوید.', 'error');
    return;
  }

  if (!res.ok || !data.ok) {
    showFeedback(data.error || `ذخیره‌ی تغییرات ناموفق بود (HTTP ${res.status}).`, 'error');
    return;
  }

  showFeedback(
    overrideStatus === 'approved' ? 'واژه ذخیره و تأیید شد.' : 'تغییرات با موفقیت ذخیره شد.',
    'ok',
  );
  await loadWords();
}

async function toggleSelectedStatus(): Promise<void> {
  const current = words.find((w) => w.id === selectedWordId);
  if (!current) return;
  const nextStatus: WordStatus = current.status === 'approved' ? 'draft' : 'approved';

  const { res, data } = await fetchJson(
    `/api/review/words/${encodeURIComponent(current.id)}/status`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: nextStatus }),
    },
  );

  if (!res.ok || !data.ok) {
    showFeedback(data.error || 'تغییر وضعیت ناموفق بود.', 'error');
    return;
  }

  showFeedback(
    nextStatus === 'approved' ? 'واژه تأیید شد.' : 'واژه به حالت پیش‌نویس برگشت.',
    'ok',
  );
  await loadWords();
}

elLoginForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  hideFeedback();
  const secret = elSecretInput.value.trim();
  if (!secret) return;

  const { res, data } = await fetchJson('/api/review/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ secret }),
  });

  if (!res.ok || !data.ok) {
    showFeedback(data.error || 'ورود ناموفق بود.', 'error');
    return;
  }

  elSecretInput.value = '';
  await loadWords();
});

elLogoutBtn.addEventListener('click', async () => {
  await fetchJson('/api/review/logout', { method: 'POST' });
  words = [];
  selectedWordId = null;
  setAuthenticated(false);
  showFeedback('از صفحه‌ی بازبینی خارج شدید.', 'neutral');
});

for (const btn of document.querySelectorAll<HTMLButtonElement>('.seg-btn')) {
  btn.addEventListener('click', () => {
    const next = btn.dataset.status as 'all' | WordStatus;
    statusFilter = next;
    for (const b of document.querySelectorAll<HTMLButtonElement>('.seg-btn')) {
      b.setAttribute('aria-pressed', b === btn ? 'true' : 'false');
    }
    void loadWords();
  });
}

elLevelFilter.addEventListener('change', () => {
  levelFilter = elLevelFilter.value as 'all' | '1' | '2' | '3';
  void loadWords();
});

elEditorForm.addEventListener('submit', (e) => {
  e.preventDefault();
  void saveCurrentWord();
});

elSaveApproveBtn.addEventListener('click', () => {
  void saveCurrentWord('approved');
});

elToggleStatusBtn.addEventListener('click', () => {
  void toggleSelectedStatus();
});

elClearVerseBtn.addEventListener('click', () => {
  fVerseText.value = '';
  fVersePoet.value = '';
  fVerseUrl.value = '';
  updateVersePreview();
});

fVerseUrl.addEventListener('input', updateVersePreview);

void loadWords();
