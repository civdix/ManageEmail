# ManageEmail: Phase 0 Codebase & Architecture Audit

## 1. Current Architecture

The repository (`emailresponseplotter` / MailPlot) is a single-process Node.js ESM (`"type": "module"`) application built with Express v5 (`^5.2.1`) and a zero-build-step vanilla HTML/CSS/JavaScript frontend.

```text
Browser (public/index.html, public/app.js, public/style.css)
    │  fetch('/api/...')
    ▼
Express Server (server.js)
    ├── Static file serving (public/)
    ├── JSON persistence (blocked-senders.json, blocked-domains.json)
    ├── Multer memory uploads (10 MB reply attachment)
    └── Email operations (fetchEmails.js)
            ├── ImapFlow (IMAP over TLS on port 993)
            ├── MailParser (simpleParser for MIME/HTML/attachments)
            └── Nodemailer (Gmail SMTP using app password)
```

### Key Runtime Files
- [server.js](file:///D:/emailresponseplotter/server.js): Loads `.env`, parses `EMAIL_ACCOUNTS`, configures Express, manages blocked-sender enforcement (`setInterval` every 60s), defines all `/api/*` endpoints, and starts listening on `PORT` (default `3000`).
- [fetchEmails.js](file:///D:/emailresponseplotter/fetchEmails.js): Creates per-call `ImapFlow` clients and `Nodemailer` transporters using `process.env.EMAIL`, `process.env.APP_PASSWORD`, and `process.env.EMAILHOST`.
- [check-credentials.js](file:///D:/emailresponseplotter/check-credentials.js): CLI utility to test IMAP login credentials.
- [public/index.html](file:///D:/emailresponseplotter/public/index.html), [public/app.js](file:///D:/emailresponseplotter/public/app.js), [public/style.css](file:///D:/emailresponseplotter/public/style.css): Single-page dashboard with sidebar navigation (`Dashboard`, `Sender Analytics`), email table, infinite scroll, search, bulk actions, and slide-over email detail/reply drawer.

---

## 2. Current Data Flow

1. **Startup & Account Selection**:
   - `server.js` runs `dotenv.config({ override: true })` reading `.env`.
   - `parseConfiguredAccounts()` parses `EMAIL_ACCOUNTS` (JSON array of `[email, password, server?]`) and throws at module load time if missing or invalid.
   - `selectAccount()` sets `activeAccountId` and writes the selected account's credentials into `process.env.EMAIL`, `process.env.APP_PASSWORD`, and `process.env.EMAILHOST`.
2. **Inbox Reading & Search**:
   - Browser calls `GET /api/emails?folder=...&page=...&limit=...`.
   - `fetchEmails.js` connects to IMAP, opens the mailbox, fetches `uid` and `envelope` for the computed sequence range, logs out, and returns newest-first metadata.
   - Live search in `public/app.js` filters loaded emails in memory and triggers `loadAllEmailsForSearch()` to page through the rest of the mailbox in the background.
3. **Email Detail & Reply**:
   - Clicking a row calls `GET /api/emails/:uid?folder=...`; `simpleParser` extracts `html`, `text`, `textAsHtml`, `messageId`, `references`, and attachment metadata.
   - Submitting `#reply-form` posts `multipart/form-data` to `POST /api/emails/:uid/reply`, which loops `count` times calling `sendEmailReply()` via Nodemailer Gmail SMTP (`app password`).
4. **Spam Blocking Enforcement**:
   - `blocked-senders.json` and `blocked-domains.json` are loaded into memory at startup.
   - `enforceBlockedSenders()` runs on startup and every 60 seconds via `setInterval`, searching `INBOX` on the currently selected `process.env.EMAIL` account and moving matches to `[Gmail]/Spam`.

---

## 3. Existing Features

- **Multi-account IMAP/SMTP switching** (`GET /api/accounts`, `POST /api/accounts/select`) driven by `.env` `EMAIL_ACCOUNTS`.
- **Mailbox folder browsing** (`INBOX`, `[Gmail]/Sent Mail`, `[Gmail]/Drafts`, `[Gmail]/Spam`, `[Gmail]/Trash`, `[Gmail]/All Mail`).
- **Paginated email listing & infinite scroll** with configurable page sizes (`10`–`1000`), live client-side search across progressively fetched pages, and `?email=N` URL deep-linking.
- **Email detail drawer** with HTML/Plain Text tabs, attachment pills + inline download (`GET /api/emails/:uid/attachments/:index`).
- **Email reply/compose** (`POST /api/emails/:uid/reply`) with optional 10 MB attachment and `In-Reply-To`/`References` headers.
- **Bulk & single deletion** (`DELETE /api/emails/:uid`, `DELETE /api/emails/bulk`) and Trash emptying (`DELETE /api/trash`).
- **Sender & domain spam blocking** (`POST /api/spam-sender`, `POST /api/spam-domain`) with JSON file persistence and periodic enforcement.
- **Sender frequency analytics** (`GET /api/senders`) processing up to 10,000 messages per request with frontend batch aggregation.

---

## 4. Reusable Modules & Patterns

- **Express API conventions** (`server.js`): Consistent JSON envelope (`{ success: boolean, error?: string, ... }`), `Cache-Control: no-store` on `/api`, `multer.memoryStorage()` upload validation pattern.
- **UI design system** (`public/style.css`, `public/index.html`): CSS custom properties (`--bg-app`, `--bg-card`, `--bg-sidebar`, `--gradient-primary`, `--border-color`), `.content-card`, `.table-header`, `.table-wrapper`, `.detail-drawer`, `.btn-*`, `.badge`, and sidebar navigation switching.
- **Frontend utilities** (`public/app.js`): `escapeHtml()`, `formatDate()`, `formatBytes()`.
- **Environment separation pattern**: Existing `.env` (`EMAIL_ACCOUNTS`) stays strictly isolated for the original IMAP/SMTP inbox features, while the new campaign/outreach system will use `.env.job` exclusively so credentials and sending accounts never cross over.

---

## 5. Technical Debt

1. **Global Mutable Account State**: `selectAccount()` mutates `process.env.EMAIL`, `process.env.APP_PASSWORD`, and `process.env.EMAILHOST`. Concurrent requests or the 60-second `enforceBlockedSenders` timer can race if an account is switched mid-operation.
2. **Import-Time Side Effects in `server.js`**: `parseConfiguredAccounts()`, `loadBlockedSenders()`, `setInterval()`, and `app.listen(PORT)` execute immediately at top-level import time, preventing clean unit/integration testing without refactoring app startup vs. route registration.
3. **No Relational Database**: Only two flat JSON files exist (`blocked-senders.json`, `blocked-domains.json`), insufficient for transactional job locking, idempotency, relational contacts/campaigns, or event logs.
4. **Un-pooled Per-Request IMAP Connections**: Every API call connects and logs out, which is slow under heavy load (though resilient against idle socket drops).
5. **No Automated Test Suite**: `package.json` `test` script exits with `1`.
6. **Reply Loop (`count` 1–100)**: `POST /api/emails/:uid/reply` sends copies sequentially in an HTTP request handler with no timeout protection or idempotency.

---

## 6. Security Concerns

1. **Lack of Authentication / Host Binding**: `app.listen(PORT)` binds to all interfaces (`0.0.0.0`) with no authentication or session middleware. Any network client reaching the port can read/delete emails or trigger sends.
   - *Mitigation*: Default bind host to `127.0.0.1` (configurable via `HOST`), add optional password/token-based session authentication with `HttpOnly`, `SameSite=Lax` cookies (or session middleware), and enforce CSRF/Origin verification on state-changing routes.
2. **XSS via Unsandboxed Email HTML Iframe (`public/app.js:1034`)**: `writeToIframe()` uses `document.write()` into a same-origin `<iframe>` without `sandbox`. Any `<script>` or event handler in an incoming HTML email executes in the app's origin and can call `/api/*`.
   - *Mitigation*: Sandbox `#email-body-iframe` (e.g., `sandbox=""` with `srcdoc`, or remove scripts/restrict capabilities) so untrusted email HTML cannot access the parent DOM or make authenticated same-origin requests.
3. **XSS in Sender Analytics Loading Message (`public/app.js:1205`)**: `${folder}` is interpolated into `innerHTML` without `escapeHtml()`.
4. **Inline Attachment Content Execution (`server.js:240-245`)**: Serving untrusted attachments (`text/html`, `image/svg+xml`) with `Content-Disposition: inline` on the same origin allows script execution if opened directly.
   - *Mitigation*: Set `X-Content-Type-Options: nosniff` and force `attachment` disposition (plus `Content-Security-Policy: sandbox`) for active/scriptable content types.
5. **No CSRF Protection**: State-changing `POST`/`DELETE` routes lack Origin/Referer validation or CSRF tokens.
6. **CSV Formula Injection**: Imported or exported CSV cells starting with `=`, `+`, `-`, `@`, `\t`, or `\r` must be sanitized/neutralized in error reports and never executed.
7. **OAuth / Credential Leakage**: Plaintext OAuth refresh/access tokens must never be committed to Git, logged, or returned in API responses. Tokens stored in the database must be encrypted at rest (AES-256-GCM using a key from `.env.job`).
8. **Environment Credential Isolation**: Existing `.env` `EMAIL_ACCOUNTS` must NEVER be imported into or used by the campaign/outreach sending system; all campaign/job configuration and Gmail OAuth secrets live in `.env.job`.

---

## 7. Proposed Extension Architecture

The campaign & referral outreach extension integrates cleanly into the existing Express monolith while maintaining strict isolation from `.env` inbox accounts and keeping zero-cost local execution:

```text
Frontend (public/index.html, public/app.js + modular campaign UI scripts, public/style.css)
    │  REST JSON + Multipart CSV + SSE/Polling status
    ▼
Express App (server.js + routes/campaigns.js, routes/contacts.js, routes/accounts.js, routes/oauth.js, routes/tracking.js, routes/logs.js)
    │
    ▼
Domain Services (src/services/)
    ├── config/jobEnv.js          (.env.job loader — isolated from .env EMAIL_ACCOUNTS)
    ├── db/database.js            (node:sqlite embedded relational DB + schema/migrations; PostgreSQL-compatible SQL design)
    ├── security/crypto.js        (AES-256-GCM encryption for OAuth tokens at rest)
    ├── csv/csvService.js         (RFC 4180 parser, validation, normalization, deduplication, safe error CSV export)
    ├── templates/templateService.js (variable parsing, {{var}} rendering, missing-var validation)
    ├── gmail/gmailClient.js      (Google OAuth 2.0 + Gmail REST API v1 + 401/403/429 backoff + mockable transport)
    ├── scheduler/schedulerService.js (timezone-aware deterministic send-time calculation, daily & interval windows)
    ├── worker/sendWorker.js      (idempotent queue acquisition, kill switches, DRY_RUN mode, crash recovery)
    ├── replies/replyDetector.js  (Gmail thread polling, provider_thread_id matching, REPLIED status updates)
    ├── tracking/openTracker.js   (optional opt-in unique pixel tracker, "Open detected" semantics)
    └── logging/logger.js         (structured JSON & DB audit logs with campaign_id, contact_id, email_message_id, account_id)
```

### Database Strategy
- Because PostgreSQL is not installed in the local workspace environment and `prompt.txt` mandates zero-cost local runnability without heavy external infrastructure, we will use Node 22's built-in **`node:sqlite` (`DatabaseSync`)** in WAL mode with foreign keys enabled as the zero-dependency embedded relational database, alongside an explicit relational schema (`migrations/001_init.sql`) and PostgreSQL-ready documentation (`docs/DATABASE.md`).
- Normalized tables: `contacts`, `campaigns`, `campaign_accounts`, `campaign_contacts`, `email_accounts`, `email_messages`, `email_events`, `system_settings` (global kill switch), `system_logs`.

### Configuration Separation (`.env` vs `.env.job`)
- `.env` continues to hold `PORT` and `EMAIL_ACCOUNTS` strictly for the existing Inbox/IMAP/Reply/Sender-Analytics features.
- `.env.job` holds all job/campaign configuration: `JOB_DB_PATH`, `DRY_RUN`, `GMAIL_CLIENT_ID`, `GMAIL_CLIENT_SECRET`, `GMAIL_REDIRECT_URI`, `TOKEN_ENCRYPTION_KEY`, `APP_BASE_URL`, `WORKER_POLL_INTERVAL_MS`, `REPLY_POLL_INTERVAL_MS`, `APP_AUTH_PASSWORD` (optional), etc.
- Campaign services **never** read `EMAIL_ACCOUNTS`, `EMAIL`, or `APP_PASSWORD`.

---

## 8. Files to Modify and Create

### Files to Modify
- `server.js`: Refactor startup/app factory cleanly (`createApp()` / `startServer()`), add security middleware (headers, optional session auth, CSRF origin check), mount campaign/contact/OAuth/tracking/logs routers, initialize `.env.job`, DB, worker, and reply detector cleanly. Fix attachment response security headers.
- `public/index.html`: Add sidebar navigation items (`Outreach Dashboard`, `Campaigns`, `Contacts`, `Email Accounts`, `System Logs`), global `"STOP ALL SENDING"` kill switch control, and campaign views/modals while keeping existing `Dashboard` (Inbox) and `Sender Analytics` intact. Also add `sandbox` attribute to `#email-body-iframe`.
- `public/app.js`: Fix `writeToIframe` sandboxing and `fetchSenders` HTML escaping; integrate navigation & initialization for the outreach modules without altering existing inbox/analytics behavior.
- `public/style.css`: Extend existing dark theme with campaign cards, status badges, progress bars, modal/drawer styles, dense readable tables, and kill-switch banner.
- `package.json`: Add `"test": "node --test tests/**/*.test.js"` and syntax-check scripts.
- `.gitignore`: Allow `!.env.job.example` while keeping `.env.job` and `data/*.db*` ignored.
- `.env.example`: Update with clean placeholders and reference to `.env.job.example`.
- `README.md`: Document the Referral Outreach / Email Campaign system alongside existing features.

### Files to Create
- `.env.job.example`: Template for `.env.job` campaign/OAuth/worker environment variables.
- `src/config/jobEnv.js`: Isolated `.env.job` loader & validator.
- `src/db/database.js` & `src/db/schema.sql`: Relational database initialization, migrations, and transaction helpers.
- `src/security/crypto.js` & `src/security/middleware.js`: Token encryption, security headers, CSRF check, optional auth/session handling.
- `src/services/logger.js`: Structured logger writing both stdout JSON (redacting secrets) and `system_logs`.
- `src/services/csvService.js`: CSV parsing, validation, normalization, deduplication, safe error report generation.
- `src/services/templateService.js`: Template variable extraction, validation, and rendering.
- `src/services/gmailService.js`: Gmail OAuth 2.0 flow, token refresh, MIME email builder, Gmail REST API client, retry/backoff/error handling.
- `src/services/schedulerService.js`: Timezone-aware deterministic slot calculation and schedule recovery.
- `src/services/workerService.js`: Idempotent sending worker, kill switches, daily/account limits, `DRY_RUN` mode.
- `src/services/replyService.js`: Gmail thread-based reply detection and bounce detection.
- `src/services/trackingService.js`: Optional opt-in open tracking pixel endpoint and recording.
- `src/routes/campaigns.js`, `src/routes/contacts.js`, `src/routes/accounts.js`, `src/routes/oauth.js`, `src/routes/tracking.js`, `src/routes/logs.js`: Modular Express routers.
- `public/campaigns.js`: Modular frontend logic for Outreach Dashboard, CSV Import wizard, Campaign editor/detail, Contacts view, Email Accounts page, and System Logs.
- `docs/ARCHITECTURE.md`, `docs/DATABASE.md`, `docs/GMAIL.md`, `docs/CAMPAIGNS.md`, `docs/DEPLOYMENT.md`, `docs/SECURITY.md`: Required documentation.
- `tests/*.test.js`: Automated `node:test` test suite with mocked Gmail API covering all critical paths.
