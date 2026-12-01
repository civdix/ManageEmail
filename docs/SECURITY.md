# Security Posture & Hardening

1. **Environment & Credential Isolation**:
   - `.env` (`EMAIL_ACCOUNTS`) is used solely by the legacy IMAP/SMTP viewer (`fetchEmails.js`) and never by campaign services.
   - `.env.job` holds `DATABASE_URL`, Google OAuth client secrets, `SESSION_SECRET`, `TOKEN_ENCRYPTION_KEY`, and `APP_AUTH_PASSWORD` / `APP_AUTH_PASSWORD_HASH`, validated via Zod in [src/config/jobEnv.ts](file:///D:/emailresponseplotter/src/config/jobEnv.ts).
   - OAuth tokens are encrypted at rest with **AES-256-GCM** (`src/utils/crypto.ts`) and never returned in API responses or logged.
2. **HTTP Hardening & Rate Limiting**:
   - **Helmet** sets protective HTTP headers (`X-Content-Type-Options: nosniff`, `X-Frame-Options`, etc.).
   - **express-rate-limit** throttles `/api/auth/login` (30 req / 15 min) and API write operations (120 req / min).
   - Centralized error handler (`src/middleware/security.ts`) maps typed errors (`ValidationError`, `AuthenticationError`, `AuthorizationError`, `NotFoundError`, `RateLimitError`, `ProviderError`) and hides stack traces/details in production.
3. **Authentication, Cookies & CSRF**:
   - Local password auth supports `bcrypt` hashes (`APP_AUTH_PASSWORD_HASH`) or `APP_AUTH_PASSWORD` with `HttpOnly; SameSite=Lax` HMAC-SHA256 signed cookies.
   - State-changing `/api/*` requests verify `Origin` / `Referer` against host and `APP_URL`.
4. **Input, Upload & XSS Protection**:
   - All campaign/contact/account write endpoints validate request bodies via **Zod** schemas (`src/models/validationSchemas.ts`).
   - Multer CSV uploads restrict size (`5 MB`), extension (`.csv`/`.txt`), and MIME type, streamed through `csv-parse` and neutralized against CSV formula injection on export (`sanitizeCsvCell`).
   - Email HTML previews render inside `<iframe sandbox="" srcdoc="...">` (`public/app.js`), and email attachment downloads enforce `nosniff` + `Content-Security-Policy: sandbox` + `attachment` disposition for active MIME types.
5. **Pino Log Redaction**:
   - `src/utils/logger.ts` uses Pino redaction and recursive key scrubbing for passwords, secrets, tokens, cookies, and authorization headers.
