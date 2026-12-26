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
