# Gmail OAuth 2.0 & API Integration (`googleapis`)

The campaign system sends emails and detects replies using the official **`googleapis`** Node.js client (`google.auth.OAuth2` + `google.gmail("v1")`) in [src/services/gmailService.ts](file:///D:/emailresponseplotter/src/services/gmailService.ts), completely separate from `.env` IMAP app passwords.

## Google Cloud Setup

1. Open [Google Cloud Console](https://console.cloud.google.com/) and enable the **Gmail API**.
2. Configure the **OAuth consent screen** and add your sending Gmail accounts under **Test users** while in Testing status.
3. Create **OAuth 2.0 Client ID** credentials (Web application) with Redirect URI:
   ```text
   http://localhost:3000/api/oauth/gmail/callback
   ```
4. Add credentials to `.env.job`:
   ```dotenv
   GOOGLE_CLIENT_ID=your-client-id.apps.googleusercontent.com
   GOOGLE_CLIENT_SECRET=your-client-secret
   GOOGLE_REDIRECT_URI=http://localhost:3000/api/oauth/gmail/callback
   TOKEN_ENCRYPTION_KEY=your-64-char-hex-key
   ```
5. Start the server, open **Sending Accounts**, and click **Connect Gmail Account**.

## Error Handling & Rate Limits

- **`401` / `invalid_grant`**: Classified as `AuthenticationError`; triggers one token refresh attempt, or marks the account `AUTH_ERROR` (`REVOKED` / `EXPIRED`) until reconnected.
- **`403` Quota & `429 Too Many Requests`**: Classified as `RateLimitError`; applies exponential backoff (`60s * 2^(attempt-1)`), sets `cooldown_until`, and pauses the account (`RATE_LIMITED`) after 3 consecutive failures.
- **Transient 5xx / Network Errors**: Classified as retryable `EmailSendError`, capped at `MAX_RETRY_ATTEMPTS = 3`.
- **Crash Recovery**: Stale `SENDING` jobs query `rfc822msgid:<rfcMessageId>` via `gmail.users.messages.list` before failing safely if acceptance cannot be confirmed.
