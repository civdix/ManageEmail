import crypto from "node:crypto";
import type { JobConfig } from "../config/jobEnv.js";
import type { IRepositoryBundle } from "../repositories/interfaces.js";
import type { GmailService } from "../services/gmailService.js";
import { getZonedParts } from "../services/schedulerService.js";
import { renderEmailTemplate } from "../services/templateService.js";
import {
  AuthenticationError,
  NotFoundError,
  RateLimitError,
  ValidationError,
} from "../utils/errors.js";
import { normalizePrimaryEmail } from "../utils/email.js";
import type { AppLogger } from "../utils/logger.js";

const MAX_RETRY_ATTEMPTS = 3;

function escapeHtmlBody(text: string): string {
  return String(text || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/\r?\n/g, "<br>\n");
}

function formatScheduledLog(ts: Date | null, tz: string): string {
  if (!ts) return "immediate";
  try {
    return new Intl.DateTimeFormat("en-CA", {
      timeZone: tz || "Asia/Kolkata",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
      timeZoneName: "short",
    }).format(ts);
  } catch {
    return ts.toISOString();
  }
}

export function createSendWorker({
  repos,
  jobConfig,
  gmailService,
  logger,
}: {
  repos: IRepositoryBundle;
  jobConfig: JobConfig;
  gmailService: GmailService;
  logger?: AppLogger;
}) {
  let runningTick = false;
  const activeImmediateCampaigns = new Set<number>();

  async function pickEligibleAccount(campaignId: number, now: Date) {
    const tz = jobConfig.defaultTimezone || "Asia/Kolkata";
    const todayKey = getZonedParts(now, tz).dateKey;
    const candidates = await repos.accounts.findEligibleForCampaign(
      campaignId,
      now,
    );

    const ranked = candidates
      .map((acc) => ({
        acc,
        sentToday: acc.sentTodayDate === todayKey ? acc.sentToday : 0,
      }))
      .filter((x) => x.sentToday < x.acc.dailyLimit)
      .sort(
        (a, b) =>
          a.sentToday - b.sentToday ||
          (a.acc.lastSentAt?.getTime() || 0) -
            (b.acc.lastSentAt?.getTime() || 0) ||
          a.acc.id - b.acc.id,
      );

    if (ranked.length === 0) return null;
    return {
      account: ranked[0].acc,
      effectiveSentToday: ranked[0].sentToday,
      todayKey,
    };
  }

  async function getCampaignSentTodayCount(
    campaignId: number,
    timeZone: string,
    now: Date,
  ): Promise<number> {
    const todayKey = getZonedParts(now, timeZone || "Asia/Kolkata").dateKey;
    const timestamps = await repos.messages.countSentForCampaignSince(
      campaignId,
    );
    let count = 0;
    for (const ts of timestamps) {
      if (getZonedParts(ts, timeZone || "Asia/Kolkata").dateKey === todayKey) {
        count += 1;
      }
    }
    return count;
  }

  async function recoverStuckSendingJobs(staleMinutes = 5) {
    const cutoff = new Date(Date.now() - staleMinutes * 60_000);
    const stuck = await repos.messages.findStuckSending(cutoff);

    for (const msg of stuck) {
      let recovered = false;
      if (
        !jobConfig.dryRun &&
        msg.emailAccountId &&
        msg.rfcMessageId
      ) {
        try {
          const search = await gmailService.listRecentMessages(
            msg.emailAccountId,
            `rfc822msgid:${msg.rfcMessageId}`,
            1,
          );
          const found = search?.messages?.[0];
          if (found?.id) {
            await repos.messages.markSent({
              messageId: msg.id,
              campaignId: msg.campaignId,
              contactId: msg.contactId,
              campaignContactId: msg.campaignContactId,
              accountId: msg.emailAccountId,
              providerMessageId: found.id,
              providerThreadId: found.threadId || "",
              rfcMessageId: msg.rfcMessageId,
              isDryRun: false,
              sentAt: new Date(),
              sentToday: 0,
              sentTodayDate: "",
              recovered: true,
            });
            recovered = true;
            logger?.info("worker", "Recovered sent message after crash", {
              operation: "recover_stuck_job",
              campaign_id: msg.campaignId,
              contact_id: msg.contactId,
              email_message_id: msg.id,
              account_id: msg.emailAccountId,
            });
          }
        } catch (err) {
          logger?.warn(
            "worker",
            "Crash recovery lookup failed; failing safely",
            {
              operation: "recover_stuck_job",
              email_message_id: msg.id,
              error: err instanceof Error ? err.message : String(err),
            },
          );
        }
      }

      if (!recovered) {
        const reason =
          "Process interrupted while SENDING; stopped without retrying to prevent duplicate send";
        await repos.messages.markFailed({
          messageId: msg.id,
          campaignId: msg.campaignId,
          contactId: msg.contactId,
          campaignContactId: msg.campaignContactId,
          accountId: msg.emailAccountId,
          errorMessage: reason,
          details: { reason },
        });
      }
      await repos.campaigns.completeIfNoPending(msg.campaignId);
    }
  }

  async function handleSendFailure(
    candidate: NonNullable<
      Awaited<ReturnType<IRepositoryBundle["messages"]["findNextDueScheduled"]>>
    >,
    account: NonNullable<Awaited<ReturnType<typeof pickEligibleAccount>>>["account"],
    err: any,
    now: Date,
  ) {
    const freshMsg = await repos.messages.findById(candidate.message.id);
    const attemptCount = freshMsg?.attemptCount ?? 1;
    const isRetryable = Boolean(err?.retryable) && attemptCount < MAX_RETRY_ATTEMPTS;
    const nextFailures = account.consecutiveFailures + 1;
    const errMsg = err instanceof Error ? err.message : String(err);

    if (err instanceof AuthenticationError) {
      await repos.accounts.updateStatus(account.id, {
        status: "AUTH_ERROR",
        authStatus: "ERROR",
        consecutiveFailures: nextFailures,
        lastError: errMsg,
      });
    } else if (err instanceof RateLimitError) {
      const cooldownMs = Math.min(3600_000, 60_000 * 2 ** (nextFailures - 1));
      const cooldownUntil = new Date(now.getTime() + cooldownMs);
      await repos.accounts.updateStatus(account.id, {
        status: nextFailures >= 3 ? "RATE_LIMITED" : account.status,
        consecutiveFailures: nextFailures,
        cooldownUntil,
        lastError: errMsg,
      });
    } else {
      await repos.accounts.updateStatus(account.id, {
        consecutiveFailures: nextFailures,
        lastError: errMsg,
      });
    }

    if (isRetryable) {
      const backoffMs = 60_000 * 2 ** (attemptCount - 1);
      const nextRetryAt = new Date(now.getTime() + backoffMs);
      await repos.messages.markRetry({
        messageId: candidate.message.id,
        campaignId: candidate.campaign.id,
        contactId: candidate.contact.id,
        campaignContactId: candidate.campaignContact.id,
        accountId: account.id,
        attemptCount,
        nextRetryAt,
        errorMessage: errMsg,
      });
    } else {
      await repos.messages.markFailed({
        messageId: candidate.message.id,
        campaignId: candidate.campaign.id,
        contactId: candidate.contact.id,
        campaignContactId: candidate.campaignContact.id,
        accountId: account.id,
        errorMessage: errMsg,
        details: {
          attempt: attemptCount,
          error: errMsg,
          code: err?.code || "SEND_ERROR",
        },
      });
    }

    logger?.error(
      "worker",
      isRetryable
        ? "Send failed; scheduled retry"
        : "Send failed permanently",
      {
        operation: "send_email",
        campaign_id: candidate.campaign.id,
        contact_id: candidate.contact.id,
        email_message_id: candidate.message.id,
        account_id: account.id,
        error_code: err?.code || "SEND_ERROR",
        error: errMsg,
      },
    );
  }

  async function processDueJobs(
    options: { now?: Date; maxPerRun?: number } = {},
  ) {
    const now = options.now instanceof Date ? options.now : new Date();
    const maxPerRun = Math.max(1, Number(options.maxPerRun) || 10);
    const stats = {
      processed: 0,
      sent: 0,
      failed: 0,
      deferred: 0,
      dryRun: jobConfig.dryRun,
    };

    if (await repos.system.isKillSwitchActive()) {
      return stats;
    }

    for (let i = 0; i < maxPerRun; i += 1) {
      if (await repos.system.isKillSwitchActive()) break;

      const candidate = await repos.messages.findNextDueScheduled(now);
      if (!candidate) {
        const runningIds = await repos.campaigns.findRunningIds();
        for (const id of runningIds) {
          if (!activeImmediateCampaigns.has(id)) {
            await repos.campaigns.completeIfNoPending(id);
          }
        }
        break;
      }

      if (activeImmediateCampaigns.has(candidate.campaign.id)) {
        stats.deferred += 1;
        break;
      }

      const sentTodayCampaign = await getCampaignSentTodayCount(
        candidate.campaign.id,
        candidate.campaign.timezone,
        now,
      );
      if (sentTodayCampaign >= candidate.campaign.dailyLimit) {
        stats.deferred += 1;
        break;
      }

      const accountPick = await pickEligibleAccount(candidate.campaign.id, now);
      if (!accountPick) {
        stats.deferred += 1;
        break;
      }

      const rendered = renderEmailTemplate(
        candidate.campaign.subjectTemplate,
        candidate.campaign.bodyTemplate,
        candidate.contact as unknown as Record<string, unknown>,
      );
      if (!rendered.valid) {
        const reason = `Missing required template variables: ${rendered.missingVariables.join(", ")}`;
        await repos.messages.markFailed({
          messageId: candidate.message.id,
          campaignId: candidate.campaign.id,
          contactId: candidate.contact.id,
          campaignContactId: candidate.campaignContact.id,
          accountId: null,
          errorMessage: reason,
          details: { reason },
        });
        stats.processed += 1;
        stats.failed += 1;
        await repos.campaigns.completeIfNoPending(candidate.campaign.id);
        continue;
      }

      const primaryRecipient = normalizePrimaryEmail(
        candidate.message.recipient,
      );
      if (await repos.blocklist.isBlocked(primaryRecipient)) {
        await repos.campaigns
          .cancelContact(candidate.campaign.id, candidate.contact.id)
          .catch(() => {});
        await repos.campaigns.completeIfNoPending(candidate.campaign.id);
        continue;
      }

      const domainPart = (
        accountPick.account.email.split("@")[1] || "gmail.com"
      ).replace(/[^a-zA-Z0-9.-]/g, "");
      const rfcMessageId =
        candidate.message.rfcMessageId ||
        `<${crypto.randomUUID()}@${domainPart}>`;

      const claimed = await repos.messages.claimForSending({
        messageId: candidate.message.id,
        campaignId: candidate.campaign.id,
        campaignContactId: candidate.campaignContact.id,
        accountId: accountPick.account.id,
        rfcMessageId,
        subject: rendered.subject,
        body: rendered.body,
        now,
      });

      if (!claimed) continue;
      stats.processed += 1;
      const startedMs = Date.now();

      try {
        const attachment = await repos.campaigns.getAttachment(
          candidate.campaign.id,
        );
        let sendResult: {
          providerMessageId: string;
          providerThreadId: string;
          rfcMessageId: string;
          isDryRun: boolean;
        };

        if (jobConfig.dryRun) {
          console.log(
            [
              "[DRY RUN]",
              `Account: ${accountPick.account.email}`,
              `To: ${primaryRecipient}`,
              `Subject: ${rendered.subject}`,
              ...(attachment
                ? [`Attachment: ${attachment.filename} (${attachment.data.length} bytes)`]
                : []),
              `Scheduled: ${formatScheduledLog(candidate.message.scheduledAt, candidate.campaign.timezone)}`,
              "No email sent.",
            ].join("\n"),
          );
          sendResult = {
            providerMessageId: `dryrun-msg-${crypto.randomUUID()}`,
            providerThreadId: `dryrun-thread-${crypto.randomUUID()}`,
            rfcMessageId,
            isDryRun: true,
          };
        } else {
          let htmlBody: string | null = null;
          if (
            candidate.campaign.openTrackingEnabled &&
            candidate.message.trackingId
          ) {
            const pixelUrl = `${jobConfig.appBaseUrl}/t/o/${encodeURIComponent(candidate.message.trackingId)}.gif`;
            htmlBody = `<div style="font-family:sans-serif;white-space:pre-wrap;">${escapeHtmlBody(rendered.body)}</div><img src="${pixelUrl}" width="1" height="1" alt="" style="display:none;" />`;
          }
          const res = await gmailService.sendEmail({
            account: accountPick.account,
            to: primaryRecipient,
            subject: rendered.subject,
            textBody: rendered.body,
            htmlBody,
            attachment,
          });
          sendResult = { ...res, isDryRun: false };
        }

        await repos.messages.markSent({
          messageId: candidate.message.id,
          campaignId: candidate.campaign.id,
          contactId: candidate.contact.id,
          campaignContactId: candidate.campaignContact.id,
          accountId: accountPick.account.id,
          providerMessageId: sendResult.providerMessageId,
          providerThreadId: sendResult.providerThreadId,
          rfcMessageId: sendResult.rfcMessageId,
          isDryRun: sendResult.isDryRun,
          sentAt: now,
          sentToday: accountPick.effectiveSentToday + 1,
          sentTodayDate: accountPick.todayKey,
        });

        logger?.info(
          "worker",
          sendResult.isDryRun ? "Dry-run email recorded" : "Email sent",
          {
            operation: "send_email",
            campaign_id: candidate.campaign.id,
            contact_id: candidate.contact.id,
            email_message_id: candidate.message.id,
            account_id: accountPick.account.id,
            duration_ms: Date.now() - startedMs,
            dry_run: sendResult.isDryRun,
          },
        );
        stats.sent += 1;
      } catch (err) {
        await handleSendFailure(candidate, accountPick.account, err, now);
        stats.failed += 1;
      }

      await repos.campaigns.completeIfNoPending(candidate.campaign.id);
    }

    return stats;
  }

  async function tick() {
    if (runningTick) return;
    runningTick = true;
    try {
      await recoverStuckSendingJobs();
      await processDueJobs();
    } catch (err) {
      logger?.error("worker", "Worker tick error", {
        operation: "worker_tick",
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      runningTick = false;
    }
  }

  function sleep(ms: number): Promise<void> {
    if (ms <= 0) return Promise.resolve();
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  /**
   * Prepare and immediately send selected (or all unsent) campaign contacts
   * sequentially with a configurable delay (default 1000ms) between each email.
   */
  async function startImmediateSend({
    campaignId,
    contactIds,
    delayMs = 1000,
  }: {
    campaignId: number;
    contactIds?: number[];
    delayMs?: number;
  }) {
    if (await repos.system.isKillSwitchActive()) {
      throw new ValidationError(
        "Global kill switch is active. Re-enable sending before starting.",
      );
    }

    const campaign = await repos.campaigns.findById(campaignId);
    if (!campaign) throw new NotFoundError("Campaign not found");
    if (campaign.status === "CANCELLED") {
      throw new ValidationError("Cannot send a cancelled campaign");
    }
    if (!campaign.subjectTemplate.trim() || !campaign.bodyTemplate.trim()) {
      throw new ValidationError(
        "Campaign subject and body templates are required",
      );
    }

    const now = new Date();
    const eligibleAccounts = await repos.accounts.findEligibleForCampaign(
      campaign.id,
      now,
    );
    if (eligibleAccounts.length === 0) {
      throw new ValidationError(
        "Campaign requires at least one ACTIVE connected Gmail account",
      );
    }

    const hasExplicitIds = Array.isArray(contactIds) && contactIds.length > 0;
    const allContacts = await repos.campaigns.getContactsWithMessages(
      campaign.id,
      {
        statuses: ["QUEUED", "SCHEDULED", "FAILED"],
        ...(hasExplicitIds ? {} : { limit: 500 }),
      },
    );
    const idFilter = hasExplicitIds ? new Set(contactIds) : null;

    const blockedEmails = await repos.blocklist.listBlockedEmails();
    const unsentTargets = [];
    for (const row of allContacts) {
      if (idFilter && !idFilter.has(row.id)) continue;
      if (!["QUEUED", "SCHEDULED", "FAILED"].includes(row.campaign_status)) {
        continue;
      }
      if (blockedEmails.has(normalizePrimaryEmail(row.email))) {
        await repos.campaigns
          .cancelContact(campaign.id, row.id)
          .catch(() => {});
        continue;
      }
      unsentTargets.push(row);
    }

    if (unsentTargets.length === 0) {
      throw new ValidationError(
        "No eligible unsent contacts selected in this campaign",
      );
    }

    const validItems: Array<{
      campaignContactId: number;
      contactId: number;
      email: string;
      subject: string;
      body: string;
      scheduledAt: Date;
      trackingId: string | null;
    }> = [];
    const invalidItems: Array<{
      campaignContactId: number;
      contactId: number;
      reason: string;
    }> = [];

    for (const row of unsentTargets) {
      const rendered = renderEmailTemplate(
        campaign.subjectTemplate,
        campaign.bodyTemplate,
        row as unknown as Record<string, unknown>,
      );
      if (!rendered.valid) {
        invalidItems.push({
          campaignContactId: row.campaign_contact_id,
          contactId: row.id,
          reason:
            rendered.missingVariables.length > 0
              ? `Missing required template variables: ${rendered.missingVariables.join(", ")}`
              : "Rendered email subject and body cannot be empty",
        });
      } else {
        const slotIndex = validItems.length;
        validItems.push({
          campaignContactId: row.campaign_contact_id,
          contactId: row.id,
          email: row.email,
          subject: rendered.subject,
          body: rendered.body,
          scheduledAt: new Date(now.getTime() + slotIndex * delayMs),
          trackingId: campaign.openTrackingEnabled ? crypto.randomUUID() : null,
        });
      }
    }

    const scheduledRes = await repos.messages.applyScheduleResults({
      campaignId: campaign.id,
      invalid: invalidItems,
      valid: validItems,
    });

    if (scheduledRes.scheduledCount > 0) {
      await repos.campaigns.setStatus(campaign.id, "RUNNING");
    } else {
      await repos.campaigns.completeIfNoPending(campaign.id);
    }

    const targetContactIds = validItems.map((v) => v.contactId);
    activeImmediateCampaigns.add(campaign.id);

    const runPromise = (async () => {
      try {
      const stats = { sent: 0, failed: scheduledRes.failedValidationCount, stoppedEarly: false };
      const msgsToSend = await repos.messages.findScheduledByContactIds(
        campaign.id,
        targetContactIds,
      );
      const cachedAttachment = campaign.attachmentName
        ? await repos.campaigns.getAttachment(campaign.id)
        : null;

      for (let i = 0; i < msgsToSend.length; i += 1) {
        if (i > 0) {
          await sleep(delayMs);
        }

        if (await repos.system.isKillSwitchActive()) {
          stats.stoppedEarly = true;
          break;
        }
        const freshCamp = await repos.campaigns.findById(campaign.id);
        if (!freshCamp || freshCamp.status !== "RUNNING") {
          stats.stoppedEarly = true;
          break;
        }

        const msg = msgsToSend[i];
        const primaryRecipient = normalizePrimaryEmail(msg.recipient);
        if (await repos.blocklist.isBlocked(primaryRecipient)) {
          await repos.campaigns
            .cancelContact(campaign.id, msg.contactId)
            .catch(() => {});
          continue;
        }
        const sendNow = new Date();
        const accountPick = await pickEligibleAccount(campaign.id, sendNow);
        if (!accountPick) {
          stats.stoppedEarly = true;
          break;
        }

        const domainPart = (
          accountPick.account.email.split("@")[1] || "gmail.com"
        ).replace(/[^a-zA-Z0-9.-]/g, "");
        const rfcMessageId =
          msg.rfcMessageId || `<${crypto.randomUUID()}@${domainPart}>`;

        const claimed = await repos.messages.claimForSending({
          messageId: msg.id,
          campaignId: campaign.id,
          campaignContactId: msg.campaignContactId,
          accountId: accountPick.account.id,
          rfcMessageId,
          subject: msg.subject,
          body: msg.body,
          now: sendNow,
        });

        if (!claimed) continue;

        const startedMs = Date.now();
        try {
          const attachment = cachedAttachment;
          let sendResult: {
            providerMessageId: string;
            providerThreadId: string;
            rfcMessageId: string;
            isDryRun: boolean;
          };

          if (jobConfig.dryRun) {
            console.log(
              [
                "[DRY RUN - IMMEDIATE]",
                `Account: ${accountPick.account.email}`,
                `To: ${primaryRecipient}`,
                `Subject: ${msg.subject}`,
                ...(attachment
                  ? [`Attachment: ${attachment.filename} (${attachment.data.length} bytes)`]
                  : []),
                "No email sent.",
              ].join("\n"),
            );
            sendResult = {
              providerMessageId: `dryrun-msg-${crypto.randomUUID()}`,
              providerThreadId: `dryrun-thread-${crypto.randomUUID()}`,
              rfcMessageId,
              isDryRun: true,
            };
          } else {
            let htmlBody: string | null = null;
            if (freshCamp.openTrackingEnabled && msg.trackingId) {
              const pixelUrl = `${jobConfig.appBaseUrl}/t/o/${encodeURIComponent(msg.trackingId)}.gif`;
              htmlBody = `<div style="font-family:sans-serif;white-space:pre-wrap;">${escapeHtmlBody(msg.body)}</div><img src="${pixelUrl}" width="1" height="1" alt="" style="display:none;" />`;
            }
            const res = await gmailService.sendEmail({
              account: accountPick.account,
              to: primaryRecipient,
              subject: msg.subject,
              textBody: msg.body,
              htmlBody,
              attachment,
            });
            sendResult = { ...res, isDryRun: false };
          }

          await repos.messages.markSent({
            messageId: msg.id,
            campaignId: campaign.id,
            contactId: msg.contactId,
            campaignContactId: msg.campaignContactId,
            accountId: accountPick.account.id,
            providerMessageId: sendResult.providerMessageId,
            providerThreadId: sendResult.providerThreadId,
            rfcMessageId: sendResult.rfcMessageId,
            isDryRun: sendResult.isDryRun,
            sentAt: sendNow,
            sentToday: accountPick.effectiveSentToday + 1,
            sentTodayDate: accountPick.todayKey,
          });

          logger?.info("worker", "Immediate send completed for contact", {
            operation: "immediate_send",
            campaign_id: campaign.id,
            contact_id: msg.contactId,
            email_message_id: msg.id,
            account_id: accountPick.account.id,
            duration_ms: Date.now() - startedMs,
            dry_run: sendResult.isDryRun,
          });
          stats.sent += 1;
        } catch (err) {
          const contactRec = await repos.contacts.findById(msg.contactId);
          const ccRec = {
            id: msg.campaignContactId,
            campaignId: campaign.id,
            contactId: msg.contactId,
            status: "SENDING" as const,
            scheduledAt: msg.scheduledAt,
            sentAt: null,
            failedAt: null,
            repliedAt: null,
            errorMessage: null,
            createdAt: msg.createdAt,
            updatedAt: msg.updatedAt,
          };
          await handleSendFailure(
            {
              message: msg,
              campaign: freshCamp,
              contact: contactRec!,
              campaignContact: ccRec,
            },
            accountPick.account,
            err,
            sendNow,
          );
          stats.failed += 1;
        }
      }

      await repos.campaigns.completeIfNoPending(campaign.id);
      return stats;
      } finally {
        activeImmediateCampaigns.delete(campaign.id);
      }
    })();

    return {
      queuedCount: scheduledRes.scheduledCount,
      failedValidationCount: scheduledRes.failedValidationCount,
      delayMs,
      runPromise,
    };
  }

  return {
    tick,
    processDueJobs,
    recoverStuckSendingJobs,
    startImmediateSend,
  };
}

export type SendWorker = ReturnType<typeof createSendWorker>;
