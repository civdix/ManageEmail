import pino from "pino";
import type { LogLevel } from "../types/domain.js";
import type { ISystemRepository } from "../repositories/interfaces.js";

const SENSITIVE_KEY_PATTERN =
  /(password|secret|token|authorization|cookie|credential|refresh_token|access_token)/i;

export function redactSensitive(value: unknown): unknown {
  if (value === null || value === undefined) return value;
  if (Array.isArray(value)) return value.map(redactSensitive);
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_KEY_PATTERN.test(k)) {
        out[k] = "[REDACTED]";
      } else {
        out[k] = redactSensitive(v);
      }
    }
    return out;
  }
  if (typeof value === "string" && value.length > 500) {
    return `${value.slice(0, 500)}…`;
  }
  return value;
}

export interface LogMetadata {
  request_id?: string | null;
  campaign_id?: number | null;
  contact_id?: number | null;
  email_message_id?: number | null;
  account_id?: number | null;
  operation?: string | null;
  duration_ms?: number | null;
  error_code?: string | null;
  [key: string]: unknown;
}

export interface AppLogger {
  info(component: string, message: string, meta?: LogMetadata): void;
  warn(component: string, message: string, meta?: LogMetadata): void;
  error(component: string, message: string, meta?: LogMetadata): void;
}

export function createLogger(
  systemRepo?: ISystemRepository,
  options: { quietConsole?: boolean } = {},
): AppLogger {
  const pinoLogger = pino({
    level: options.quietConsole ? "silent" : "info",
    redact: {
      paths: [
        "*.password",
        "*.secret",
        "*.token",
        "*.access_token",
        "*.refresh_token",
        "*.authorization",
        "*.cookie",
      ],
      censor: "[REDACTED]",
    },
  });

  function write(
    level: LogLevel,
    component: string,
    message: string,
    meta: LogMetadata = {},
  ): void {
    const safeMeta = (redactSensitive(meta) || {}) as LogMetadata;
    const {
      request_id = null,
      campaign_id = null,
      contact_id = null,
      email_message_id = null,
      account_id = null,
      operation = null,
      duration_ms = null,
      error_code = null,
      ...rest
    } = safeMeta;

    if (systemRepo) {
      systemRepo
        .createLog({
          level,
          component: String(component),
          message: String(message),
          requestId: request_id ?? null,
          campaignId: campaign_id ?? null,
          contactId: contact_id ?? null,
          emailMessageId: email_message_id ?? null,
          accountId: account_id ?? null,
          operation: operation ?? null,
          durationMs: duration_ms ?? null,
          errorCode: error_code ?? null,
          context: rest,
        })
        .catch((err) => {
          if (!options.quietConsole) {
            pinoLogger.error({ err: err.message }, "Failed to persist system log");
          }
        });
    }

    if (!options.quietConsole) {
      const payload = {
        component,
        ...(request_id ? { request_id } : {}),
        ...(campaign_id !== null ? { campaign_id } : {}),
        ...(contact_id !== null ? { contact_id } : {}),
        ...(email_message_id !== null ? { email_message_id } : {}),
        ...(account_id !== null ? { account_id } : {}),
        ...(operation ? { operation } : {}),
        ...(duration_ms !== null ? { duration_ms } : {}),
        ...(error_code ? { error_code } : {}),
        ...(Object.keys(rest).length > 0 ? { context: rest } : {}),
      };
      pinoLogger[level](payload, message);
    }
  }

  return {
    info: (component, message, meta) => write("info", component, message, meta),
    warn: (component, message, meta) => write("warn", component, message, meta),
    error: (component, message, meta) => write("error", component, message, meta),
  };
}
