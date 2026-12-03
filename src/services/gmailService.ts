import crypto from "node:crypto";
import { OAuth2Client } from "google-auth-library";
import type { JobConfig } from "../config/jobEnv.js";
import type { IAccountRepository } from "../repositories/interfaces.js";
import type { CampaignAttachmentData, EmailAccountRecord } from "../types/domain.js";
import { decryptSecret, encryptSecret } from "../utils/crypto.js";
import {
  AuthenticationError,
  EmailSendError,
  NotFoundError,
  ProviderError,
  RateLimitError,
} from "../utils/errors.js";
import type { AppLogger } from "../utils/logger.js";

export const GMAIL_SCOPES = [
  "https://www.googleapis.com/auth/gmail.send",
  "https://www.googleapis.com/auth/gmail.readonly",
];

export interface StoredOAuthTokens {
  access_token: string;
  refresh_token: string;
  expiry_date: number;
  scope?: string;
  token_type?: string;
}

export interface GmailClientAdapter {
  generateAuthUrl(params: {
    state: string;
    loginHint?: string;
  }): string;
  exchangeCode(code: string): Promise<StoredOAuthTokens>;
  refreshTokens(refreshToken: string): Promise<StoredOAuthTokens>;
  getProfileEmail(accessToken: string): Promise<string>;
  sendMessage(
    tokens: StoredOAuthTokens,
    raw: string,
    onTokensRefreshed?: (next: StoredOAuthTokens) => Promise<void>,
  ): Promise<{ id: string; threadId: string }>;
  getThread(
    tokens: StoredOAuthTokens,
    threadId: string,
    onTokensRefreshed?: (next: StoredOAuthTokens) => Promise<void>,
  ): Promise<any>;
  listMessages(
    tokens: StoredOAuthTokens,
    query: string,
    maxResults: number,
    onTokensRefreshed?: (next: StoredOAuthTokens) => Promise<void>,
  ): Promise<any>;
}

export function encodeBase64Url(input: Buffer | string): string {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input), "utf8");
  return buf
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

export function sanitizeHeaderValue(value: unknown): string {
  return String(value ?? "").replace(/[\r\n]+/g, " ").trim();
}

function sanitizeAttachmentName(name: string): string {
  const cleaned = String(name || "resume.pdf")
    .replace(/[\r\n"/\\]+/g, "_")
    .trim();
  return cleaned || "resume.pdf";
}

function wrapBase64(buf: Buffer): string {
  const b64 = buf.toString("base64");
  const lines: string[] = [];
  for (let i = 0; i < b64.length; i += 76) {
    lines.push(b64.slice(i, i + 76));
  }
  return lines.join("\r\n");
}

function buildBodyMimeLines(textBody: string, htmlBody: string | null): string[] {
  if (htmlBody) {
    const altBoundary = `=_Alt_${crypto.randomBytes(12).toString("hex")}`;
    return [
      `Content-Type: multipart/alternative; boundary="${altBoundary}"`,
      "",
      `--${altBoundary}`,
      "Content-Type: text/plain; charset=UTF-8",
      "Content-Transfer-Encoding: base64",
      "",
      wrapBase64(Buffer.from(String(textBody || ""), "utf8")),
      "",
      `--${altBoundary}`,
      "Content-Type: text/html; charset=UTF-8",
      "Content-Transfer-Encoding: base64",
      "",
      wrapBase64(Buffer.from(String(htmlBody), "utf8")),
      "",
      `--${altBoundary}--`,
    ];
  }
  return [
    "Content-Type: text/plain; charset=UTF-8",
    "Content-Transfer-Encoding: base64",
    "",
    wrapBase64(Buffer.from(String(textBody || ""), "utf8")),
  ];
}

export function buildMimeMessage({
  from,
  to,
  subject,
  textBody,
  htmlBody = null,
  attachment = null,
  messageId = null,
}: {
  from: string;
  to: string;
  subject: string;
  textBody: string;
  htmlBody?: string | null;
  attachment?: CampaignAttachmentData | null;
  messageId?: string | null;
}) {
  const safeFrom = sanitizeHeaderValue(from);
  const safeTo = sanitizeHeaderValue(to);
  const safeSubject = sanitizeHeaderValue(subject);
  const encodedSubject = `=?UTF-8?B?${Buffer.from(safeSubject, "utf8").toString("base64")}?=`;
  const rfcMessageId =
    messageId ||
    `<${crypto.randomUUID()}@${(safeFrom.split("@")[1] || "gmail.com").replace(/[^a-zA-Z0-9.-]/g, "")}>`;

  const headers = [
    `From: ${safeFrom}`,
    `To: ${safeTo}`,
    `Subject: ${encodedSubject}`,
    `Message-ID: ${rfcMessageId}`,
    `MIME-Version: 1.0`,
  ];

  const bodyLines = buildBodyMimeLines(textBody, htmlBody);

  if (attachment && attachment.data && attachment.data.length > 0) {
    const mixedBoundary = `=_Mixed_${crypto.randomBytes(12).toString("hex")}`;
    const safeFilename = sanitizeAttachmentName(attachment.filename);
    const safeMime = sanitizeHeaderValue(
      attachment.contentType || "application/pdf",
    );
    const mime = [
      ...headers,
      `Content-Type: multipart/mixed; boundary="${mixedBoundary}"`,
      "",
      `--${mixedBoundary}`,
      ...bodyLines,
      "",
      `--${mixedBoundary}`,
      `Content-Type: ${safeMime}; name="${safeFilename}"`,
      `Content-Disposition: attachment; filename="${safeFilename}"`,
      "Content-Transfer-Encoding: base64",
      "",
      wrapBase64(attachment.data),
      "",
      `--${mixedBoundary}--`,
      "",
    ].join("\r\n");
    return { raw: encodeBase64Url(mime), rfcMessageId };
  }

  const mime = [...headers, ...bodyLines, ""].join("\r\n");
  return { raw: encodeBase64Url(mime), rfcMessageId };
}

function classifyGoogleApiError(err: any): ProviderError {
  const status = Number(err?.code || err?.status || err?.response?.status || 500);
  const data = err?.response?.data || err?.errors?.[0] || {};
  const reason =
    data?.error?.errors?.[0]?.reason ||
    data?.error?.status ||
    data?.error ||
    err?.message ||
    "";
  const msg =
    data?.error?.message ||
    data?.error_description ||
    err?.message ||
    `Gmail API error (${status})`;

  if (status === 401 || /invalid_grant/i.test(String(reason))) {
    return new AuthenticationError(msg, { status, reason });
  }
  if (status === 403) {
    const isQuota =
      /rateLimitExceeded|userRateLimitExceeded|dailyLimitExceeded|quotaExceeded/i.test(
        `${reason} ${msg}`,
      );
    if (isQuota) {
      return new RateLimitError(msg, { status, reason });
    }
    return new AuthenticationError(msg, { status, reason });
  }
  if (status === 429) {
    return new RateLimitError(msg, { status, reason });
  }
  if (status >= 500 || err?.code === "ECONNRESET" || err?.code === "ETIMEDOUT") {
    return new EmailSendError(msg, {
      statusCode: status >= 500 ? status : 503,
      code: "PROVIDER_TRANSIENT_ERROR",
      retryable: true,
    });
  }
  return new EmailSendError(msg, {
    statusCode: status || 400,
    code: "GMAIL_BAD_REQUEST",
    retryable: false,
  });
}

export function createGoogleApisAdapter(jobConfig: JobConfig): GmailClientAdapter {
  function createOAuthClient() {
    return new OAuth2Client(
      jobConfig.gmailClientId,
      jobConfig.gmailClientSecret,
      jobConfig.gmailRedirectUri,
    );
  }

  function makeAuthedClient(
    tokens: StoredOAuthTokens,
    onTokensRefreshed?: (next: StoredOAuthTokens) => Promise<void>,
  ) {
    const auth = createOAuthClient();
    auth.setCredentials({
      access_token: tokens.access_token,
      refresh_token: tokens.refresh_token,
      expiry_date: tokens.expiry_date,
    });
    if (onTokensRefreshed) {
      auth.on("tokens", (newTokens) => {
        if (newTokens.access_token) {
          onTokensRefreshed({
            access_token: newTokens.access_token,
            refresh_token: newTokens.refresh_token || tokens.refresh_token,
            expiry_date: newTokens.expiry_date || Date.now() + 3600_000,
            scope: newTokens.scope || tokens.scope,
          }).catch(() => {});
        }
      });
    }
    return auth;
  }

  return {
    generateAuthUrl({ state, loginHint }) {
      const auth = createOAuthClient();
      return auth.generateAuthUrl({
        access_type: "offline",
        prompt: "consent",
        include_granted_scopes: true,
        scope: GMAIL_SCOPES,
        state,
        ...(loginHint ? { login_hint: loginHint } : {}),
      });
    },

    async exchangeCode(code) {
      const auth = createOAuthClient();
      try {
        const { tokens } = await auth.getToken(code);
        return {
          access_token: tokens.access_token || "",
          refresh_token: tokens.refresh_token || "",
          expiry_date: tokens.expiry_date || Date.now() + 3600_000,
          scope: tokens.scope || GMAIL_SCOPES.join(" "),
          token_type: tokens.token_type || "Bearer",
        };
      } catch (err) {
        throw classifyGoogleApiError(err);
      }
    },

    async refreshTokens(refreshToken) {
      const auth = createOAuthClient();
      auth.setCredentials({ refresh_token: refreshToken });
      try {
        const { credentials } = await auth.refreshAccessToken();
        return {
          access_token: credentials.access_token || "",
          refresh_token: credentials.refresh_token || refreshToken,
          expiry_date: credentials.expiry_date || Date.now() + 3600_000,
          scope: credentials.scope || GMAIL_SCOPES.join(" "),
          token_type: credentials.token_type || "Bearer",
        };
      } catch (err) {
        throw classifyGoogleApiError(err);
      }
    },

    async getProfileEmail(accessToken) {
      const auth = createOAuthClient();
      auth.setCredentials({ access_token: accessToken });
      try {
        const res = await auth.request<{ emailAddress?: string }>({
          url: "https://gmail.googleapis.com/gmail/v1/users/me/profile",
          method: "GET",
        });
        return res.data.emailAddress || "";
      } catch (err) {
        throw classifyGoogleApiError(err);
      }
    },

    async sendMessage(tokens, raw, onTokensRefreshed) {
      const auth = makeAuthedClient(tokens, onTokensRefreshed);
      try {
        const res = await auth.request<{ id?: string; threadId?: string }>({
          url: "https://gmail.googleapis.com/gmail/v1/users/me/messages/send",
          method: "POST",
          data: { raw },
        });
        return {
          id: res.data.id || "",
          threadId: res.data.threadId || "",
        };
      } catch (err) {
        throw classifyGoogleApiError(err);
      }
    },

    async getThread(tokens, threadId, onTokensRefreshed) {
      const auth = makeAuthedClient(tokens, onTokensRefreshed);
      try {
        const url = new URL(
          `https://gmail.googleapis.com/gmail/v1/users/me/threads/${encodeURIComponent(threadId)}`,
        );
        url.searchParams.set("format", "metadata");
        for (const hdr of [
          "From",
          "Subject",
          "Date",
          "Message-ID",
          "In-Reply-To",
          "X-Failed-Recipients",
        ]) {
          url.searchParams.append("metadataHeaders", hdr);
        }
        const res = await auth.request({
          url: url.toString(),
          method: "GET",
        });
        return res.data;
      } catch (err) {
        throw classifyGoogleApiError(err);
      }
    },

    async listMessages(tokens, query, maxResults, onTokensRefreshed) {
      const auth = makeAuthedClient(tokens, onTokensRefreshed);
      try {
        const res = await auth.request({
          url: "https://gmail.googleapis.com/gmail/v1/users/me/messages",
          method: "GET",
          params: { q: query, maxResults },
        });
        return res.data;
      } catch (err) {
        throw classifyGoogleApiError(err);
      }
    },
  };
}

export function createGmailService({
  jobConfig,
  accountRepo,
  logger,
  adapter,
}: {
  jobConfig: JobConfig;
  accountRepo: IAccountRepository;
  logger?: AppLogger;
  adapter?: GmailClientAdapter;
}) {
  const client = adapter || createGoogleApisAdapter(jobConfig);

  function isOAuthConfigured(): boolean {
    return Boolean(
      jobConfig.gmailClientId &&
        jobConfig.gmailClientSecret &&
        !jobConfig.gmailClientId.startsWith("your-") &&
        !jobConfig.gmailClientSecret.startsWith("your-"),
    );
  }

  async function saveTokens(accountId: number, tokens: StoredOAuthTokens) {
    const encrypted = encryptSecret(tokens, jobConfig.tokenEncryptionKey);
    await accountRepo.updateCredentials(accountId, encrypted, "CONNECTED");
  }

  async function getTokensOrRefresh(
    accountId: number,
    forceRefresh = false,
  ): Promise<StoredOAuthTokens> {
    const account = await accountRepo.findById(accountId);
    if (!account) throw new NotFoundError("Email account not found");

    const creds = decryptSecret<StoredOAuthTokens>(
      account.encryptedCredentials,
      jobConfig.tokenEncryptionKey,
    );
    const expiresSoon =
      !creds.expiry_date || Date.now() >= creds.expiry_date - 60_000;
    if (forceRefresh || !creds.access_token || expiresSoon) {
      if (!creds.refresh_token) {
        await accountRepo.updateStatus(account.id, {
          status: "AUTH_ERROR",
          authStatus: "EXPIRED",
          lastError: "Missing OAuth refresh token",
        });
        throw new AuthenticationError(
          "No refresh token stored for account. Reconnect via OAuth.",
        );
      }
      try {
        const next = await client.refreshTokens(creds.refresh_token);
        await saveTokens(account.id, next);
        logger?.info("gmail", "Refreshed OAuth access token", {
          operation: "oauth_refresh",
          account_id: account.id,
        });
        return next;
      } catch (err) {
        if (err instanceof AuthenticationError) {
          await accountRepo.updateStatus(account.id, {
            status: "AUTH_ERROR",
            authStatus: "REVOKED",
            lastError: err.message,
          });
        }
        throw err;
      }
    }
    return creds;
  }

  async function withAuthRetry<T>(
    accountId: number,
    fn: (tokens: StoredOAuthTokens) => Promise<T>,
  ): Promise<T> {
    let tokens = await getTokensOrRefresh(accountId, false);
    try {
      return await fn(tokens);
    } catch (err) {
      if (err instanceof AuthenticationError) {
        tokens = await getTokensOrRefresh(accountId, true);
        return fn(tokens);
      }
      throw err;
    }
  }

  return {
    isOAuthConfigured,

    buildAuthUrl(stateToken: string, loginHint = "") {
      if (!isOAuthConfigured()) {
        throw new Error(
          "Gmail OAuth is not configured. Set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET in .env.job.",
        );
      }
      return client.generateAuthUrl({ state: stateToken, loginHint });
    },

    async exchangeCodeForTokens(code: string) {
      return client.exchangeCode(code);
    },

    async fetchProfileEmail(accessToken: string) {
      return client.getProfileEmail(accessToken);
    },

    async sendEmail({
      account,
      to,
      subject,
      textBody,
      htmlBody = null,
      attachment = null,
    }: {
      account: EmailAccountRecord;
      to: string;
      subject: string;
      textBody: string;
      htmlBody?: string | null;
      attachment?: CampaignAttachmentData | null;
    }) {
      const { raw, rfcMessageId } = buildMimeMessage({
        from: account.email,
        to,
        subject,
        textBody,
        htmlBody,
        attachment,
      });

      const res = await withAuthRetry(account.id, (tokens) =>
        client.sendMessage(tokens, raw, (next) => saveTokens(account.id, next)),
      );

      return {
        providerMessageId: res.id,
        providerThreadId: res.threadId,
        rfcMessageId,
      };
    },

    async getThread(accountId: number, threadId: string) {
      return withAuthRetry(accountId, (tokens) =>
        client.getThread(tokens, threadId, (next) =>
          saveTokens(accountId, next),
        ),
      );
    },

    async listRecentMessages(
      accountId: number,
      query = "",
      maxResults = 25,
    ) {
      return withAuthRetry(accountId, (tokens) =>
        client.listMessages(tokens, query, maxResults, (next) =>
          saveTokens(accountId, next),
        ),
      );
    },
  };
}

export type GmailService = ReturnType<typeof createGmailService>;
