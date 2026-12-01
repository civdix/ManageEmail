# Referral Campaigns & Workflows

## 1. CSV Contact Import

1. Open **Contacts & CSV** in the sidebar.
2. Select a `.csv` file and click **Preview CSV**.
3. Verify or adjust the auto-inferred column mapping (`name`, `email`, `company`, `role`, `job_url`, `linkedin_url`). Column ordering does not matter.
4. Review counts: **Total**, **Valid**, **Invalid**, **Duplicate**, and **Missing Email**.
5. Optionally click **Download Error Report** to export a formula-safe CSV of rejected/duplicate rows.
6. Click **Import Valid Rows**. Importing contacts never triggers or sends campaign emails.

## 2. Creating & Previewing a Campaign

1. Open **Campaigns** -> **Create Campaign**.
2. Configure:
   - Name, timezone (e.g., `Asia/Kolkata`), optional start date, `[start_time, end_time]`, allowed days of week, `daily_limit`, `min_interval_seconds`, `max_interval_seconds`.
   - Select one or more authorized OAuth sending accounts.
   - Write subject/body templates using `{{name}}`, `{{company}}`, `{{role}}`, `{{job_url}}`, `{{linkedin_url}}`.
   - Leave **Open detected tracking** unchecked unless you explicitly want optional tracking pixels (note: pixel loads only indicate an image request, never proof that a human read the email).
3. Select a real contact under **Preview Contact** and click **Render Preview** to verify substitutions and catch missing variables.
4. Open the campaign's **Add Contacts** tab to assign imported contacts.

## 3. Lifecycle, Pause/Resume & Global Kill Switch

- **Start**: Schedules deterministic slots in `email_messages` / `campaign_contacts` and sets status to `RUNNING`. Contacts missing required template variables are marked `FAILED` without sending.
- **Pause / Resume**: Stops/resumes future sends immediately without losing progress or duplicating already-sent emails.
- **Cancel**: Cancels pending `QUEUED` / `SCHEDULED` jobs.
- **STOP ALL SENDING**: Top-bar red button activates `global_kill_switch`, immediately halting the worker and pausing all `RUNNING` and `SCHEDULED` campaigns.

## 4. Dry-Run Mode

Set `DRY_RUN=true` in `.env.job` to exercise CSV import, scheduling, template rendering, worker queue transitions, and database logging without making real Gmail send calls. Console output logs:

```text
[DRY RUN]
Account: user@gmail.com
To: example@example.com
Subject: Referral request
Scheduled: 2026-12-03, 10:42 IST
```

## 5. Reply Detection

`replyService` polls `provider_thread_id` for live sent messages (`is_dry_run = 0`). Replies from non-sender addresses on the exact campaign thread transition the contact/message to `REPLIED`; bounce notifications (`mailer-daemon@`, `postmaster@`, `X-Failed-Recipients`) transition to `BOUNCED`. Unrelated emails from the same contact on different threads are ignored.

## 6. Recovering from Failed Jobs

- Inspect failures on the campaign's **Errors** tab or **System Logs** page.
- Fix missing contact fields (re-import with **Update existing contacts** checked) or reconnect an expired OAuth account on **Sending Accounts**.
- For jobs marked `FAILED` due to an interrupted `SENDING` state, verify in Gmail Sent Mail whether the message was delivered before re-queuing or creating a follow-up campaign.
