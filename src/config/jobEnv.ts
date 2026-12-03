import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import dotenv from "dotenv";
import { z } from "zod";

const ALLOWED_JOB_KEYS = [
  "DATABASE_URL",
  "DRY_RUN",
  "APP_URL",
  "APP_BASE_URL",
  "GOOGLE_CLIENT_ID",
  "GOOGLE_CLIENT_SECRET",
  "GOOGLE_REDIRECT_URI",
  "GMAIL_CLIENT_ID",
  "GMAIL_CLIENT_SECRET",
  "GMAIL_REDIRECT_URI",
  "SESSION_SECRET",
  "TOKEN_ENCRYPTION_KEY",
  "WORKER_CRON",
  "REPLY_CRON",
  "WORKER_POLL_INTERVAL_MS",
  "REPLY_POLL_INTERVAL_MS",
  "DEFAULT_TIMEZONE",
  "APP_AUTH_PASSWORD",
  "APP_AUTH_PASSWORD_HASH",
  "HOST",
  "PORT",
  "NODE_ENV",
] as const;

const rawEnvSchema = z.object({
  DATABASE_URL: z.string().trim().optional().default(""),
  DRY_RUN: z.string().trim().optional().default("false"),
  APP_URL: z.string().trim().optional().default(""),
  APP_BASE_URL: z.string().trim().optional().default(""),
  GOOGLE_CLIENT_ID: z.string().trim().optional().default(""),
  GOOGLE_CLIENT_SECRET: z.string().trim().optional().default(""),
  GOOGLE_REDIRECT_URI: z.string().trim().optional().default(""),
  GMAIL_CLIENT_ID: z.string().trim().optional().default(""),
  GMAIL_CLIENT_SECRET: z.string().trim().optional().default(""),
  GMAIL_REDIRECT_URI: z.string().trim().optional().default(""),
  SESSION_SECRET: z.string().trim().optional().default(""),
  TOKEN_ENCRYPTION_KEY: z.string().trim().optional().default(""),
  WORKER_CRON: z.string().trim().optional().default("*/5 * * * * *"),
  REPLY_CRON: z.string().trim().optional().default("0 * * * * *"),
  WORKER_POLL_INTERVAL_MS: z.coerce.number().int().min(1000).optional().default(5000),
  REPLY_POLL_INTERVAL_MS: z.coerce.number().int().min(5000).optional().default(60000),
  DEFAULT_TIMEZONE: z.string().trim().min(1).optional().default("Asia/Kolkata"),
  APP_AUTH_PASSWORD: z.string().optional().default(""),
  APP_AUTH_PASSWORD_HASH: z.string().trim().optional().default(""),
  HOST: z.string().trim().min(1).optional(),
  PORT: z.coerce.number().int().min(1).max(65535).optional().default(3000),
  NODE_ENV: z.string().trim().optional().default("development"),
});

export interface JobConfig {
  jobEnvExists: boolean;
  jobEnvPath: string;
  nodeEnv: string;
  host: string;
  port: number;
  databaseUrl: string;
  appBaseUrl: string;
  dryRun: boolean;
  gmailClientId: string;
  gmailClientSecret: string;
  gmailRedirectUri: string;
  sessionSecret: string;
  tokenEncryptionKey: string;
  workerCron: string;
  replyCron: string;
  workerPollIntervalMs: number;
  replyPollIntervalMs: number;
  defaultTimezone: string;
  appAuthPassword: string;
  appAuthPasswordHash: string;
}

/**
 * Load campaign/job configuration strictly from `.env.job` (and explicit non-IMAP
 * job environment overrides). Never reads `.env`'s EMAIL_ACCOUNTS, EMAIL, or APP_PASSWORD.
 */
export function loadJobConfig(
  options: {
    cwd?: string;
    jobEnvPath?: string;
    overrides?: Record<string, unknown>;
  } = {},
): JobConfig {
  const cwd = options.cwd || process.cwd();
  const jobEnvPath = options.jobEnvPath || path.resolve(cwd, ".env.job");
  const envFileValues: Record<string, string> = {};
  let jobEnvExists = false;

  if (fs.existsSync(jobEnvPath)) {
    jobEnvExists = true;
    const raw = fs.readFileSync(jobEnvPath, "utf8");
    const parsed = dotenv.parse(raw);
    for (const key of ALLOWED_JOB_KEYS) {
      if (Object.hasOwn(parsed, key)) {
        envFileValues[key] = parsed[key];
      }
    }
  }

  const overrides = options.overrides || {};
  const merged: Record<string, unknown> = {};
  for (const key of ALLOWED_JOB_KEYS) {
    if (Object.hasOwn(overrides, key) && overrides[key] !== undefined) {
      merged[key] = String(overrides[key]);
    } else if (
      Object.hasOwn(envFileValues, key) &&
      envFileValues[key] !== undefined
    ) {
      merged[key] = envFileValues[key];
    } else if (
      Object.hasOwn(process.env, key) &&
      process.env[key] !== undefined
    ) {
      merged[key] = process.env[key];
    }
  }

  const validated = rawEnvSchema.parse(merged);
  const appBaseUrl = (
    validated.APP_URL ||
    validated.APP_BASE_URL ||
    `http://localhost:${validated.PORT}`
  ).replace(/\/+$/, "");

  const dryRunLower = validated.DRY_RUN.toLowerCase();
  const dryRun =
    dryRunLower === "true" || dryRunLower === "1" || dryRunLower === "yes";

  const gmailClientId = validated.GOOGLE_CLIENT_ID || validated.GMAIL_CLIENT_ID;
  const gmailClientSecret =
    validated.GOOGLE_CLIENT_SECRET || validated.GMAIL_CLIENT_SECRET;
  const gmailRedirectUri =
    validated.GOOGLE_REDIRECT_URI ||
    validated.GMAIL_REDIRECT_URI ||
    `${appBaseUrl}/api/oauth/gmail/callback`;

  let tokenEncryptionKey = validated.TOKEN_ENCRYPTION_KEY;
  if (!tokenEncryptionKey) {
    if (validated.NODE_ENV.toLowerCase() === "production") {
      throw new Error(
        "TOKEN_ENCRYPTION_KEY is required in .env.job when NODE_ENV=production",
      );
    }
    const dataDir = path.resolve(cwd, "data");
    const keyFile = path.join(dataDir, ".token.key");
    if (fs.existsSync(keyFile)) {
      tokenEncryptionKey = fs.readFileSync(keyFile, "utf8").trim();
    } else if (validated.NODE_ENV.toLowerCase() === "test") {
      tokenEncryptionKey = crypto.randomBytes(32).toString("hex");
    } else {
      fs.mkdirSync(dataDir, { recursive: true });
      tokenEncryptionKey = crypto.randomBytes(32).toString("hex");
      fs.writeFileSync(keyFile, `${tokenEncryptionKey}\n`, { mode: 0o600 });
    }
  }

  const sessionSecret =
    validated.SESSION_SECRET ||
    crypto
      .createHash("sha256")
      .update(`session:${tokenEncryptionKey}`)
      .digest("hex");

  const nodeEnv = validated.NODE_ENV.toLowerCase();
  const resolvedHost =
    validated.HOST || (nodeEnv === "production" ? "0.0.0.0" : "127.0.0.1");

  return {
    jobEnvExists,
    jobEnvPath,
    nodeEnv,
    host: resolvedHost,
    port: validated.PORT,
    databaseUrl: validated.DATABASE_URL,
    appBaseUrl,
    dryRun,
    gmailClientId,
    gmailClientSecret,
    gmailRedirectUri,
    sessionSecret,
    tokenEncryptionKey,
    workerCron: validated.WORKER_CRON,
    replyCron: validated.REPLY_CRON,
    workerPollIntervalMs: validated.WORKER_POLL_INTERVAL_MS,
    replyPollIntervalMs: validated.REPLY_POLL_INTERVAL_MS,
    defaultTimezone: validated.DEFAULT_TIMEZONE,
    appAuthPassword: validated.APP_AUTH_PASSWORD,
    appAuthPasswordHash: validated.APP_AUTH_PASSWORD_HASH,
  };
}
