# واژه‌ی امروز — نمونه‌ی حداقلی Web Push برای آیفون (iOS 16.4+)

A minimal PWA prototype to verify **Web Push** on iPhone (iOS 16.4+) using:

- **One Cloudflare Worker (TypeScript)** serving both static assets (`./dist`) and `/api/*`
- **Cloudflare D1** for push subscriptions and scheduled notifications
- **Cron Trigger** (`* * * * *`) sending due notifications every minute
- **Plain HTML / CSS / TypeScript** front end (no framework)
- **WebCrypto Web Push** via [`@block65/webcrypto-web-push`](https://www.npmjs.com/package/@block65/webcrypto-web-push) (no Node `web-push` dependency at runtime)

Sample notification sent by both immediate and scheduled endpoints:
- Title: `واژه‌ی امروز`
- Body: `آزرم: شرم و حیا`

---

## Project layout

```text
index.html                    Persian RTL entry page
src/client/main.ts            Plain TypeScript front end
src/client/styles.css         Mobile-first, safe-area aware CSS (light & dark)
public/manifest.webmanifest   Standalone PWA manifest
public/sw.js                  Service worker (push + notificationclick)
public/apple-touch-icon.png   180×180 PNG for iOS Home Screen
public/icon-192.png           192×192 PNG manifest icon
public/icon-512.png           512×512 PNG manifest icon
public/icon-maskable-512.png  512×512 maskable PNG with safe padding
public/icon.svg               Vector favicon
src/worker/index.ts           Cloudflare Worker (fetch API + scheduled cron)
src/worker/push.ts            WebCrypto Web Push sender
src/worker/validation.ts      Input/URL validation, CSRF & session cookie helpers
src/worker/types.ts           Worker Env and D1 row types
schema.sql                    D1 schema (kept in sync with migrations)
migrations/0001_init.sql      Initial D1 migration
scripts/generate-vapid-keys.mjs  WebCrypto VAPID keypair generator
scripts/generate-icons.mjs    PNG icon generator (Node built-ins only)
wrangler.jsonc                Cloudflare Worker configuration
.dev.vars.example             Local secret template (never commit .dev.vars)
```

---

## API endpoints

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/api/vapid-public-key` | Returns `{ ok: true, publicKey }` |
| `POST` | `/api/subscribe` | Validates and stores the browser's `PushSubscription` in D1 and sets an `HttpOnly` session cookie |
| `POST` | `/api/test` | Immediately sends the sample push notification to the caller's own subscription |
| `POST` | `/api/schedule` | Inserts a scheduled notification for 1 minute from now targeting the caller's own subscription |

### Safeguards

- `VAPID_PRIVATE_KEY` is read strictly from a Worker secret / `.dev.vars`, never committed to the repo.
- `POST /api/test` and `POST /api/schedule` identify the target subscription exclusively via the SHA-256 hash of the caller's `HttpOnly` session cookie (`__Host-push_session` on HTTPS). Passing another user's `endpoint` is rejected with `403`.
- `POST /api/subscribe` validates `https:` endpoints, blocks loopback/private/link-local hosts, and requires matching `p256dh` + `auth` keys (or existing session cookie) to re-bind an existing endpoint.
- All D1 queries are parameterized.
- Push responses returning `404` or `410` immediately delete the subscription (and any pending scheduled rows) from D1.
- The Cron handler atomically claims each pending row (`UPDATE ... SET status = 'sending' WHERE id = ? AND status = 'pending'`) before sending and marks it `sent`, preventing duplicate sends.

---

## 1. Install dependencies

```bash
npm install
```

*(Optional)* Regenerate PNG icons at any time:

```bash
node scripts/generate-icons.mjs
```

---

## 2. Generate VAPID keys

```bash
node scripts/generate-vapid-keys.mjs
```

This prints:
```text
VAPID_PUBLIC_KEY=...
VAPID_PRIVATE_KEY=...
```

Put `VAPID_PUBLIC_KEY` and your `mailto:...` contact (`VAPID_SUBJECT`) into `wrangler.jsonc` under `vars`.  
**Never** put `VAPID_PRIVATE_KEY` in `wrangler.jsonc` or git.

---

## 3. Create the Cloudflare D1 database

```bash
npx wrangler d1 create word-push-db
```

Copy the returned `database_id` into `wrangler.jsonc`:

```jsonc
"d1_databases": [
  {
    "binding": "DB",
    "database_name": "word-push-db",
    "database_id": "PASTE_YOUR_DATABASE_ID_HERE",
    "migrations_dir": "migrations"
  }
]
```

Apply the migration to **local** D1:

```bash
npx wrangler d1 migrations apply word-push-db --local
```

Apply the migration to **remote** (production) D1:

```bash
npx wrangler d1 migrations apply word-push-db --remote
```

---

## 4. Set secrets

### Local development (`.dev.vars`)

```bash
cp .dev.vars.example .dev.vars
```

Edit `.dev.vars` and paste your generated `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, and `VAPID_SUBJECT`.

### Production (Cloudflare Worker Secret)

```bash
npx wrangler secret put VAPID_PRIVATE_KEY
```

Paste your `VAPID_PRIVATE_KEY` when prompted.

---

## 5. Run locally

1. Build the plain front end into `./dist`:

```bash
npm run build
```

2. Type-check both the client and Worker:

```bash
npm run lint
npx tsc -p tsconfig.worker.json --noEmit
```

3. Start the Cloudflare Worker with local D1 and cron testing enabled:

```bash
npx wrangler dev --test-scheduled
```

4. Open the local URL printed by Wrangler (typically `http://127.0.0.1:8787`).

5. To manually trigger the every-minute Cron handler during local testing:

```bash
curl "http://127.0.0.1:8787/__scheduled?cron=*+*+*+*+*"
```

> **Note on AI Studio preview:** The built-in Vite preview serves only the static front end (`npm run dev`), so `/api/*` endpoints return no Worker JSON there. Use `wrangler dev` locally or deploy to Cloudflare to test live Web Push and D1.

---

## 6. Deploy

```bash
npm run build
npx wrangler deploy
```

Wrangler prints your HTTPS Worker URL (`https://persian-word-push-prototype.<your-subdomain>.workers.dev`).

Verify deployed cron and D1 status:

```bash
npx wrangler d1 execute word-push-db --remote --command "SELECT id, status, send_at, sent_at, last_error FROM scheduled_notifications ORDER BY created_at DESC LIMIT 10;"
```

Tail live Worker logs while testing:

```bash
npx wrangler tail
```

---

## 7. Test on an iPhone (iOS 16.4+)

Apple only allows Web Push for web apps launched from the Home Screen over **HTTPS**.

1. Open your deployed `https://...workers.dev` URL in **Safari** on your iPhone.
2. Confirm the app displays the step-by-step **«نصب روی صفحه‌ی اصلی آیفون»** guide instead of the subscribe button.
3. Tap **Share** in Safari → scroll down → tap **Add to Home Screen** → tap **Add**.
4. Close Safari and open the **«واژه امروز»** icon from your Home Screen.
5. Check the status section:
   - `standalone`: **بله (نصب‌شده)**
   - `permission`: **default (در انتظار)**
   - `subscription`: **ثبت نشده**
6. Tap **«روشن کردن یادآوری‌ها»** and allow notifications when iOS prompts.
   - Verify `permission` becomes **granted (تأیید شده)** and `subscription` becomes **فعال**.
7. Tap **«اعلان آزمایشی»** and confirm you immediately receive:
   - Title: **واژه‌ی امروز**
   - Body: **آزرم: شرم و حیا**
8. Tap **«اعلان یک دقیقه بعد»**, then **swipe up to close the app completely** (and lock the screen if desired).
9. Wait up to ~2 minutes (1 minute delay + the next `* * * * *` cron tick) and confirm the notification arrives while the app is closed.
10. Tap the notification and verify it opens the app.

---

## Phase 1: Vocabulary Content, Ganjoor Verses & Review

### New files

- `migrations/0002_words.sql` — creates the `words` table (`draft` / `approved`, levels `1 روان‌گو`, `2 سخنور`, `3 ادیب`).
- `migrations/0003_seed_words.sql` — idempotent `INSERT OR IGNORE` seed for **60 draft words** (20 per level), generated from `data/words.seed.json`.
- `data/words.seed.json` — canonical seed content with original modern Persian meanings. **47 words** include exact paired couplets fetched from [`api.ganjoor.net`](https://api.ganjoor.net) with `https://ganjoor.net/...` links and poet attribution; **13 words** have `verse: null`.
- `scripts/fetch-ganjoor-verses.mjs` — fetches exact `<div class="b">` (`m1`/`m2`) couplets from `api.ganjoor.net` and regenerates `migrations/0003_seed_words.sql`. Never writes verses from memory.
- `review.html` + `src/client/review.ts` + `src/client/review.css` — secret-protected Persian RTL review UI at `/review`.
- `scripts/review-word.mjs` — CLI helper to list, approve, or revert words against `/api/review/*`.
- `src/worker/words.ts` + `src/shared/words.ts` — approved-only `GET /api/words` endpoint and secret-protected `/api/review/*` API.
- `tests/words.test.ts` — automated tests for seed integrity, validation, authorization, and push endpoint preservation.

### Ganjoor Attribution

All poetic couplets in `data/words.seed.json` and `migrations/0003_seed_words.sql` are retrieved directly from **[Ganjoor (گنجور)](https://ganjoor.net)** via `https://api.ganjoor.net`. Each stored verse keeps the exact original text, poet credit, and source `https://ganjoor.net/...` link.

### Commands for Phase 1

1. Apply the new D1 migrations (always back up remote D1 first with `wrangler d1 export`):

```bash
# Local
npx wrangler d1 migrations apply word-push-db --local

# Production (after backup)
npx wrangler d1 export word-push-db --remote --output backup-before-phase1.sql
npx wrangler d1 migrations apply word-push-db --remote
```

2. Set `REVIEW_SECRET` (never commit it):

```bash
# Local: add REVIEW_SECRET="..." to .dev.vars
# Production:
npx wrangler secret put REVIEW_SECRET
```

3. Re-fetch only missing verses from Ganjoor (optional):

```bash
node scripts/fetch-ganjoor-verses.mjs --only-missing
```

4. Run tests and typechecks:

```bash
npm test
npm run lint
npm run lint:worker
npm run build
```

5. Review & approve words:
   - Open `https://<your-worker-url>/review` (or `http://127.0.0.1:8787/review` locally), enter `REVIEW_SECRET`, edit fields or verses, and click **«ذخیره و تأیید»** or **«تأیید واژه»**.
   - Or use the CLI:

```bash
REVIEW_SECRET="your-secret" BASE_URL="http://127.0.0.1:8787" node scripts/review-word.mjs list
REVIEW_SECRET="your-secret" BASE_URL="http://127.0.0.1:8787" node scripts/review-word.mjs approve w01-azarm
REVIEW_SECRET="your-secret" BASE_URL="http://127.0.0.1:8787" node scripts/review-word.mjs draft w01-azarm
```

6. Verify production serves **only** approved words:

```bash
curl https://<your-worker-url>/api/words
```

Draft words are never returned by `GET /api/words`.

---

## Phase 2 & Phase 3: Editorial Persian App & Reliable Delivery

### What was added

- **Front end (Phase 2)** — calm, typography-led, warm neutral RTL interface with **self-hosted Vazirmatn** (`public/fonts/Vazirmatn-*.woff2`), dark/light mode, safe areas, zero gradients/glassmorphism/card-grids/emojis:
  - Short 4-step **onboarding**: install guide (iOS Add to Home Screen when not standalone), level selection, schedule, and permission **only on tap**.
  - **Today (`امروز`)**: word as hero with diacritics, meaning, `به‌جای`, examples, synonyms, usage note, Ganjoor verse + attribution link, save/bookmark, add to Leitner, and exact-word deep link (`/?word=<id>`).
  - **Archive (`بایگانی`)**: instant offline search + saved filter.
  - **Review (`مرور`)**: 5-box Leitner spaced repetition (1, 2, 4, 8, 16 days), stored locally and fully offline.
  - **Settings (`تنظیمات`)**: levels (1–3), 1–10 notifications/day, start/end hour (supports windows crossing midnight), timezone, delivery counts/last error, test notification, pause/resume, and **delete my data**.
  - **Offline support**: `public/sw.js` precaches the app shell and self-hosted fonts; received words, bookmarks, and Leitner progress persist in `localStorage`.
- **Reliable notifications (Phase 3)**:
  - `migrations/0004_scheduler_and_settings.sql` adds schedule columns, indexed `next_send_at`, `sent_words`, `delivery_log` with `UNIQUE (subscription_id, slot_key)`, and `rate_limits`.
  - `src/shared/schedule.ts` computes UTC `next_send_at` from local timezone & window (spreading sends evenly, handling midnight-crossing windows and DST transitions).
  - `src/worker/scheduler.ts` processes due rows in batches of `25` (respecting Workers limits), atomically claims slots before sending, drops slots > 2 hours late, retries `429`/`5xx` with exponential backoff honoring `Retry-After`, deletes `404`/`410` subscriptions, avoids repeating words until the selected level pool is exhausted, sets `TTL`/`Urgency`, and logs sent/failed counts & last error.
  - `src/worker/device.ts` adds `GET /api/device`, `PATCH /api/device/settings` (reschedules immediately), `POST /api/device/verify` (called on every app open), and `DELETE /api/device` (delete my data).
  - `src/worker/security.ts` adds D1-backed fixed-window rate limiting with SHA-256 hashed identities.

### Apply Phase 3 migration

```bash
# Local
npx wrangler d1 migrations apply word-push-db --local

# Production (back up first!)
npx wrangler d1 export word-push-db --remote --output backup-before-phase3.sql
npx wrangler d1 migrations apply word-push-db --remote
```

### Deploy & verify

```bash
npm test
npm run lint
npm run lint:worker
npm run build
npx wrangler deploy
```

Trigger the cron locally with:

```bash
curl "http://127.0.0.1:8787/__scheduled?cron=*+*+*+*+*"
```


