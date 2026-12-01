# ManageEmail — Technology Stack & Architecture Plan (`prompt2.txt` Alignment)

## 1. Current Stack Audit

The repository currently runs on Node.js (`v22.14.0`, ESM `"type": "module"`) and Express `^5.2.1`:
- **Existing Legacy Inbox Layer** ([server.js](file:///D:/emailresponseplotter/server.js), [fetchEmails.js](file:///D:/emailresponseplotter/fetchEmails.js), [check-credentials.js](file:///D:/emailresponseplotter/check-credentials.js)):
  - Uses `imapflow`, `mailparser`, `multer`, `nodemailer`, and `dotenv` reading `.env` (`EMAIL_ACCOUNTS`).
  - Uses flat JSON files (`blocked-senders.json`, `blocked-domains.json`).
  - Frontend is vanilla HTML/CSS/JS (`public/index.html`, `public/app.js`, `public/style.css`, `public/campaigns.js`).
- **Initial Campaign Extension (JavaScript + `node:sqlite`)**:
  - Currently implemented in plain JavaScript under `src/` using `node:sqlite`, hand-rolled CSV parser, custom `fetch`-based Gmail REST client, `setInterval` worker polling, custom logger, `node:test`, and routes calling services directly.
- **Gaps vs. `prompt2.txt` Target Stack**:
  1. New backend modules are plain `.js` instead of **TypeScript** (`src/` -> compiled `dist/` with `typecheck` & `build`).
  2. Database is `node:sqlite` instead of **PostgreSQL + Prisma ORM** (`prisma/schema.prisma`, `db:migrate`, `db:seed`).
  3. Lacks `Route -> Controller -> Service -> Repository -> Database` separation.
  4. Lacks centralized **Email State Machine** enforcing valid transitions (`QUEUED`, `SCHEDULED`, `SENDING`, `SENT`, `FAILED`, `BOUNCED`, `OPENED`, `REPLIED`, `CANCELLED`).
  5. Uses custom validation, CSV parsing, `fetch`, `setInterval`, and logging instead of **Zod**, **csv-parse** (streaming), **googleapis**, **node-cron**, and **Pino**.
  6. Security middleware lacks **Helmet**, **express-rate-limit**, **bcrypt** password hashing, and centralized typed `AppError` handling.
  7. Testing uses `node:test` instead of **Vitest + Supertest**.
  8. Missing ESLint / GitHub Actions CI workflow.

---

## 2. Proposed Stack

- **Language / Runtime**: Node.js 22+ + **TypeScript** (`src/` new modules in TypeScript compiled to `dist/`; legacy `fetchEmails.js` and `check-credentials.js` preserved as JavaScript).
- **Web Framework**: Express `^5.2.1` with `Route -> Controller -> Service -> Repository -> Prisma/PostgreSQL`.
- **Frontend**: Existing vanilla HTML/CSS/JS (`public/`) preserved and wired to the upgraded REST APIs without rewriting to React.
- **Database & ORM**: **PostgreSQL** with **Prisma** (`@prisma/client`).
- **Validation**: **Zod** for `.env.job` config, API request payloads, campaign configs, and normalized CSV rows.
- **CSV Processing**: **csv-parse** streaming parser (`parse`) with Multer upload validation.
- **Email Provider**: **googleapis** (`google.auth.OAuth2` + `google.gmail('v1')`) for campaign sending & reply/thread detection; **Nodemailer** retained solely for legacy Inbox reply drawer (`fetchEmails.js`).
- **Scheduling & Queue**: **node-cron** + PostgreSQL-backed job claiming inside Prisma interactive transactions (`$transaction` + conditional `updateMany` / row locking).
- **Logging**: **Pino** structured JSON logger (request ID, campaign ID, job ID, account ID, operation, duration, error code; sensitive keys redacted).
- **Security**: **Helmet**, **express-rate-limit**, **bcrypt** (for local `APP_AUTH_PASSWORD` hash verification), HMAC-signed `HttpOnly` cookies, CSRF origin validation, AES-256-GCM OAuth token encryption at rest.
- **Testing & Quality**: **Vitest + Supertest** (with mocked Gmail API), ESLint + TypeScript (`npm run lint`, `npm run typecheck`, `npm run build`), GitHub Actions CI.

---

## 3. Dependency Changes

### Production Dependencies to Add
- `@prisma/client` — Type-safe PostgreSQL ORM client
- `zod` — Runtime schema validation for APIs, CSV records, campaign config, and `.env.job`
- `googleapis` — Official Google OAuth 2.0 + Gmail API v1 client
- `csv-parse` — Streaming RFC 4180 CSV parser
- `node-cron` — Cron-driven scheduler & reply-poller trigger
- `pino` — Structured JSON logger with redaction
- `helmet` — HTTP security headers
- `express-rate-limit` — API rate limiting for auth, CSV upload, OAuth, and campaign controls
- `bcrypt` — Password hashing for optional local dashboard auth

### Development Dependencies to Add
- `typescript`, `tsx`, `@types/node`, `@types/express`, `@types/multer`, `@types/bcrypt`, `@types/node-cron`
- `prisma` — Prisma CLI for schema generation, migrations, and seeding
- `vitest`, `supertest`, `@types/supertest` — Automated unit & HTTP integration tests
- `eslint`, `@eslint/js`, `typescript-eslint` — Linting

---

## 4. Architecture Diagram

```text
Browser UI (public/index.html, public/app.js, public/campaigns.js)
    │  REST JSON / Multipart CSV (Helmet + Rate Limiter + Auth + CSRF)
    ▼
Express Server (dist/app.js + server.js)
    ├── Legacy Inbox Routes ──────────► fetchEmails.js (ImapFlow + Nodemailer, .env)
    │
    └── Outreach Routes (src/routes/)
            │  Zod Validation Middleware
            ▼
        Controllers (src/controllers/)
            │
            ▼
        Services (src/services/)
        ├── ContactService & CsvService (csv-parse stream)
        ├── CampaignService & TemplateService
        ├── SchedulerService (timezone-aware deterministic slots)
        ├── GmailService (googleapis OAuth2 + Gmail v1)
        ├── AccountService (AES-256-GCM encrypted token management)
        ├── EmailStateMachine (centralized valid transitions)
        └── TrackingService & Logger (Pino)
            │
            ▼
        Repositories (src/repositories/) ◄── Workers (node-cron: SendWorker, ReplyWorker)
            │  Prisma Transactions ($transaction + atomic claim)
            ▼
        PostgreSQL Database (Prisma Client)
```

---

## 5. Database Diagram

```text
contacts 1 ────< campaign_contacts >──── 1 campaigns
   │                     │                     │
   │                     │ 1                   │
   │                     ▼                     │
   └──────────────< email_messages >───────────┘
                         │   ▲
                         │   └──── N campaign_accounts >──── 1 email_accounts
                         ▼
                   email_events

system_settings (global_kill_switch)
system_logs (structured trace logs: campaign_id, contact_id, email_message_id, account_id)
```

All entities reside in `prisma/schema.prisma` (`provider = "postgresql"`), with unique constraints on `(campaign_id, contact_id)` and `email_messages.send_key` (`campaign:<id>:contact:<id>`) to guarantee database-level duplicate-send prevention.

---

## 6. API Architecture

Consistent JSON envelope (`{ success, ... }` + centralized `AppError` handler) and Zod request validation:
- **Contacts**: `POST /api/contacts/import` (preview/commit + `/import/preview`, `/import/commit`, `/import/error-report`), `GET /api/contacts`, `GET /api/contacts/:id`, `POST /api/contacts`
- **Campaigns**: `POST /api/campaigns`, `GET /api/campaigns`, `GET /api/campaigns/:id`, `PATCH /api/campaigns/:id` (and `PUT` alias), `DELETE /api/campaigns/:id`, `POST /api/campaigns/:id/start`, `POST /api/campaigns/:id/pause`, `POST /api/campaigns/:id/resume`, `POST /api/campaigns/:id/cancel`, `POST /api/campaigns/:id/duplicate`, `POST /api/campaigns/:id/preview`, `POST /api/campaigns/:id/contacts`, `GET /api/campaigns/:id/messages`, `GET /api/campaigns/:id/events`, `GET /api/campaigns/:id/analytics`, `GET /api/campaigns/dashboard/overview`
- **Email Accounts & OAuth**: `POST /api/email-accounts`, `GET /api/email-accounts`, `POST /api/email-accounts/:id/connect`, `POST /api/email-accounts/:id/pause`, `POST /api/email-accounts/:id/resume`, `PATCH /api/email-accounts/:id`, `DELETE /api/email-accounts/:id` (plus `/api/outreach-accounts` compatibility alias and `/api/oauth/gmail/start`, `/api/oauth/gmail/callback`, `/api/oauth/gmail/status`)
- **Messages & System**: `GET /api/email-messages/:id`, `GET /api/email-messages/:id/thread`, `GET /api/system/status`, `POST /api/system/kill-switch`, `GET /api/system/logs`, `GET /t/o/:trackingId.gif`

---

## 7. Background Job Architecture

- **`node-cron`** schedules periodic execution of:
  - `SendWorker` (`*/5 * * * * *` / configurable interval) — recovers stale `SENDING` locks, queries PostgreSQL for due `SCHEDULED` jobs where `scheduled_at <= NOW()` and `campaign.status = 'RUNNING'`, claims atomically inside a Prisma `$transaction` (`UPDATE ... WHERE status = 'SCHEDULED' AND provider_message_id IS NULL`), validates rendered template & limits, sends via Gmail API (or logs `[DRY RUN]` when `DRY_RUN=true`), updates `SENT` + `provider_message_id` + `provider_thread_id`, and writes `email_events`.
  - `ReplyWorker` (every minute) — polls `provider_thread_id` via `googleapis` for sent non-dry-run messages, transitions `SENT`/`OPENED` -> `REPLIED` or `BOUNCED` using `EmailStateMachine` inside a transaction.
- All critical scheduling state lives in PostgreSQL (`scheduled_at`, `next_retry_at`, `lock_acquired_at`), ensuring deterministic recovery across Node.js restarts.

---

## 8. Gmail OAuth Architecture

- Uses `google.auth.OAuth2` from `googleapis` configured via `.env.job` (`GOOGLE_CLIENT_ID` / `GMAIL_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` / `GMAIL_CLIENT_SECRET`, `GOOGLE_REDIRECT_URI`).
- CSRF-protected `state` token on `/api/oauth/gmail/start` -> Google consent -> `/api/oauth/gmail/callback` exchanges authorization code for tokens, fetches Gmail profile address, encrypts tokens with AES-256-GCM (`TOKEN_ENCRYPTION_KEY`), and persists to `email_accounts`.
- Automatic refresh token rotation handling, `401`/`403`/`429` error classification (`AuthenticationError`, `RateLimitError`, `ProviderError`), exponential backoff, and automatic account pausing on repeated failures.

---

## 9. Migration Plan from Existing Code

1. Install required TypeScript, Prisma, Zod, googleapis, csv-parse, node-cron, Pino, Helmet, rate-limit, bcrypt, Vitest, Supertest, and ESLint packages.
2. Add `tsconfig.json`, `prisma/schema.prisma`, and `prisma/seed.ts`.
3. Implement TypeScript `src/` layers (`config`, `types`, `models`, `utils`, `middleware`, `repositories`, `services`, `controllers`, `routes`, `jobs`, `workers`).
4. Build TypeScript to `dist/` (`npm run build`) and update `server.js` to mount the compiled TypeScript outreach app (`dist/app.js`) alongside the existing preserved `fetchEmails.js` IMAP/SMTP routes (never touching `.env` `EMAIL_ACCOUNTS` for outreach).
5. Remove legacy `node:sqlite` runtime files (`src/db/database.js`, `src/db/schema.sql`, old `src/**/*.js` duplicates) so only one database abstraction (Prisma + PostgreSQL) remains.
6. Update `public/campaigns.js` if any endpoint payloads/routes change, keeping all existing UI features working.
7. Migrate tests to Vitest + Supertest (`tests/*.test.ts`) with mocked Gmail API and controlled repository/database test isolation.
8. Add GitHub Actions CI (`.github/workflows/ci.yml`) running `lint`, `typecheck`, `build`, and `test`.

---

## 10. Risks and Tradeoffs

- **Local PostgreSQL Availability**: PostgreSQL is not pre-installed in the local Windows environment (`psql` and `docker` are absent). Therefore:
  - Runtime requires a `DATABASE_URL` pointing to PostgreSQL (local PostgreSQL or Supabase free tier) in `.env.job` and running `npm run db:migrate`.
  - Automated Vitest + Supertest tests must run cleanly even without a running local Postgres daemon by using a clean Prisma-compatible in-memory repository test harness (or `TEST_DATABASE_URL` when a live test PostgreSQL instance is provided).
- **ESM + TypeScript Compatibility**: Because `package.json` uses `"type": "module"`, TypeScript compilation uses `"module": "NodeNext"` and `"moduleResolution": "NodeNext"`, with explicit `.js` relative import specifiers in `src/**/*.ts` so `dist/` runs natively under Node 22 ESM.
- **Single-ORM Discipline**: Removing the earlier `node:sqlite` layer avoids maintaining two competing database abstractions (`prompt2.txt` requirement).
