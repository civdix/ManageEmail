# Architecture Overview

MailPlot extends the existing IMAP/SMTP email viewer (`server.js` + `fetchEmails.js`) with a TypeScript Referral Outreach & Email Campaign system configured via `.env.job` and backed by PostgreSQL + Prisma.

## System Layers

```text
Browser UI (public/index.html, public/app.js, public/campaigns.js, public/style.css)
    │  REST JSON / Multipart CSV (Helmet + Rate Limiter + Auth + CSRF)
    ▼
Express v5 Server (server.js + dist/app.js)
    ├── Existing Mailbox API (/api/accounts, /api/emails, /api/senders, /api/spam-*, /api/trash)
    │       └── fetchEmails.js (ImapFlow + MailParser + Nodemailer using .env EMAIL_ACCOUNTS)
    │
    └── Referral Outreach API (/api/contacts, /api/campaigns, /api/email-accounts, /api/oauth, /api/email-messages, /api/system, /t/o/:id.gif)
            ├── src/config/       (jobEnv.ts — Zod-validated .env.job loader)
            ├── src/middleware/   (security.ts — Helmet, rate limiting, CSRF, bcrypt session auth, Zod body validation, error handler)
            ├── src/controllers/  (contactsController, campaignsController, accountsController, messagesController, systemController)
            ├── src/services/     (contactService, csvService [csv-parse stream], campaignService, templateService, schedulerService, gmailService [googleapis], accountService, trackingService)
            ├── src/models/       (emailStateMachine.ts, validationSchemas.ts)
            ├── src/repositories/ (interfaces.ts, prismaRepository.ts, inMemoryRepository.ts)
            ├── src/workers/      (sendWorker.ts, replyWorker.ts)
            ├── src/jobs/         (cronScheduler.ts — node-cron)
            └── src/utils/        (errors.ts, crypto.ts, logger.ts [Pino])
```

## Key Architectural Decisions

1. **Strict `.env` vs `.env.job` Separation**:
   - `.env` (`EMAIL_ACCOUNTS`, `PORT`) remains exclusively for the original IMAP inbox viewer, reply drawer, spam rules, and sender analytics.
   - `.env.job` (`DATABASE_URL`, `DRY_RUN`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REDIRECT_URI`, `SESSION_SECRET`, `TOKEN_ENCRYPTION_KEY`, `WORKER_CRON`, `REPLY_CRON`, `DEFAULT_TIMEZONE`, `APP_AUTH_PASSWORD` / `APP_AUTH_PASSWORD_HASH`) drives all campaign, scheduling, OAuth, and sending tasks.
2. **PostgreSQL + Prisma Single ORM**:
   - All relational models, enums, constraints, and transactional job claims live in `prisma/schema.prisma` (`provider = "postgresql"`) and `src/repositories/prismaRepository.ts`.
3. **Centralized Email State Machine & Transactional Claiming**:
   - `src/models/emailStateMachine.ts` enforces valid transitions across `QUEUED`, `SCHEDULED`, `SENDING`, `SENT`, `FAILED`, `BOUNCED`, `OPENED`, `REPLIED`, and `CANCELLED`.
   - `node-cron` runs `sendWorker` and `replyWorker`; `claimForSending` uses Prisma interactive transactions (`$transaction` + conditional `updateMany` where `status = 'SCHEDULED'` and `providerMessageId IS NULL`) to prevent duplicate sends.
