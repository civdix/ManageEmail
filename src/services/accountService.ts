import type { JobConfig } from "../config/jobEnv.js";
import type { IAccountRepository } from "../repositories/interfaces.js";
import type { EmailAccountRecord, SanitizedEmailAccount } from "../types/domain.js";
import { encryptSecret } from "../utils/crypto.js";
import { ValidationError } from "../utils/errors.js";
import type { AppLogger } from "../utils/logger.js";
import { getZonedParts } from "./schedulerService.js";

export function createAccountService(
  accountRepo: IAccountRepository,
  jobConfig: JobConfig,
  logger?: AppLogger,
) {
  function sanitizeAccount(row: EmailAccountRecord): SanitizedEmailAccount {
    const todayKey = getZonedParts(
      new Date(),
      jobConfig.defaultTimezone || "Asia/Kolkata",
    ).dateKey;
    const effectiveSentToday =
      row.sentTodayDate === todayKey ? Number(row.sentToday || 0) : 0;
    const dailyLimit = Number(row.dailyLimit || 0);
    return {
      id: row.id,
      email: row.email,
      display_name: row.displayName,
      provider: row.provider,
      auth_type: row.authType,
      status: row.status,
      auth_status: row.authStatus,
      daily_limit: dailyLimit,
      sent_today: effectiveSentToday,
      remaining_capacity: Math.max(0, dailyLimit - effectiveSentToday),
      last_sent_at: row.lastSentAt?.toISOString() ?? null,
      consecutive_failures: row.consecutiveFailures,
      cooldown_until: row.cooldownUntil?.toISOString() ?? null,
      last_error: row.lastError,
      last_reply_sync_at: row.lastReplySyncAt?.toISOString() ?? null,
      created_at: row.createdAt.toISOString(),
      updated_at: row.updatedAt.toISOString(),
    };
  }

  return {
    sanitizeAccount,

    async listAccounts() {
      const rows = await accountRepo.findAll();
      return rows.map(sanitizeAccount);
    },

    async getAccountById(id: number) {
      const row = await accountRepo.findById(id);
      return row ? sanitizeAccount(row) : null;
    },

    async upsertOAuthAccount({
      email,
      displayName = "",
      tokens,
      dailyLimit = 75,
    }: {
      email: string;
      displayName?: string;
      tokens: unknown;
      dailyLimit?: number;
    }) {
      const normalizedEmail = String(email || "").trim().toLowerCase();
      if (!normalizedEmail) {
        throw new ValidationError("Account email address is required");
      }
      const todayKey = getZonedParts(
        new Date(),
        jobConfig.defaultTimezone || "Asia/Kolkata",
      ).dateKey;
      const encrypted = encryptSecret(tokens, jobConfig.tokenEncryptionKey);
      const { account, isNew } = await accountRepo.upsertOAuth({
        email: normalizedEmail,
        displayName,
        encryptedCredentials: encrypted,
        dailyLimit: Math.max(1, Number(dailyLimit) || 75),
        todayKey,
      });

      logger?.info(
        "accounts",
        isNew
          ? "Connected new Gmail OAuth account"
          : "Reconnected Gmail OAuth account",
        { operation: "upsert_oauth_account", account_id: account.id },
      );

      return sanitizeAccount(account);
    },

    async updateAccountSettings(
      accountId: number,
      data: { daily_limit?: number; display_name?: string },
    ) {
      const updated = await accountRepo.updateSettings(accountId, {
        dailyLimit: data.daily_limit,
        displayName: data.display_name,
      });
      return sanitizeAccount(updated);
    },

    async pauseAccount(accountId: number) {
      const updated = await accountRepo.updateStatus(accountId, {
        status: "PAUSED",
      });
      logger?.info("accounts", "Paused sending account", {
        operation: "pause_account",
        account_id: accountId,
      });
      return sanitizeAccount(updated);
    },

    async resumeAccount(accountId: number) {
      const existing = await accountRepo.findById(accountId);
      if (!existing) throw new ValidationError("Email account not found");
      if (existing.authStatus === "REVOKED") {
        throw new ValidationError(
          "Reconnect OAuth before resuming a revoked account",
        );
      }
      const updated = await accountRepo.updateStatus(accountId, {
        status: "ACTIVE",
        consecutiveFailures: 0,
        cooldownUntil: null,
        lastError: null,
      });
      logger?.info("accounts", "Resumed sending account", {
        operation: "resume_account",
        account_id: accountId,
      });
      return sanitizeAccount(updated);
    },

    async removeAccount(accountId: number) {
      await accountRepo.remove(accountId);
      logger?.info("accounts", "Removed sending account", {
        operation: "remove_account",
        account_id: accountId,
      });
      return { removed: true };
    },
  };
}

export type AccountService = ReturnType<typeof createAccountService>;
