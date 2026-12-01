# Database Design (PostgreSQL + Prisma)

The campaign system uses **PostgreSQL** via **Prisma ORM** defined in [prisma/schema.prisma](file:///D:/emailresponseplotter/prisma/schema.prisma) and accessed exclusively through [src/repositories/prismaRepository.ts](file:///D:/emailresponseplotter/src/repositories/prismaRepository.ts).

## Migrations & Seeding

Configure `DATABASE_URL` in `.env.job`, then run:

```powershell
npm run db:generate
npm run db:migrate
npm run db:seed
```

`prisma/run-prisma.mjs` loads `DATABASE_URL` from `.env.job` automatically so `.env` remains isolated for the legacy IMAP inbox viewer.

## Models & Enums

- **Enums**: `CampaignStatus`, `EmailJobStatus`, `AccountStatus`, `AuthStatus`, `EmailEventType`, `LogLevel`.
- **`contacts`**: `id`, `name`, `email` (`@unique`), `company`, `role`, `job_url`, `linkedin_url`, `source`, `custom_fields` (`Json`), `created_at`, `updated_at`.
- **`email_accounts`**: `id`, `email` (`@unique`), `display_name`, `provider`, `auth_type`, `encrypted_credentials`, `daily_limit`, `sent_today`, `sent_today_date`, `last_sent_at`, `status`, `auth_status`, `consecutive_failures`, `cooldown_until`, `last_error`, `last_reply_sync_at`.
- **`campaigns`**: `id`, `name`, `description`, `subject_template`, `body_template`, `status`, `timezone`, `start_date`, `start_time`, `end_time`, `days_of_week` (`Int[]`), `daily_limit`, `min_interval_seconds`, `max_interval_seconds`, `open_tracking_enabled` (default `false`), `last_error`.
- **`campaign_accounts`**: `campaign_id`, `email_account_id` (`@@unique([campaignId, emailAccountId])`).
- **`campaign_contacts`**: `campaign_id`, `contact_id`, `status`, `scheduled_at`, `sent_at`, `failed_at`, `replied_at`, `error_message` (`@@unique([campaignId, contactId])`).
- **`email_messages`**: `send_key` (`@unique`), `tracking_id` (`@unique`), `provider_message_id`, `provider_thread_id`, `rfc_message_id`, `recipient`, `subject`, `body`, `status`, `attempt_count`, `next_retry_at`, `lock_acquired_at`, `is_dry_run`, `scheduled_at`, `sent_at`, `opened_at`, `last_opened_at`, `open_count`, `replied_at`, `reply_snippet`, `reply_message_id`, `bounced_at`, `error_message`.
- **`email_events`**: `email_message_id`, `campaign_id`, `contact_id`, `email_account_id`, `event_type`, `details` (`Json`), `created_at`.
- **`system_settings`**: `key` (`@id`), `value`, `updated_at`.
- **`system_logs`**: `level`, `component`, `message`, `request_id`, `campaign_id`, `contact_id`, `email_message_id`, `account_id`, `operation`, `duration_ms`, `error_code`, `context` (`Json`), `created_at`.
