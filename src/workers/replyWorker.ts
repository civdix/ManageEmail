import type { JobConfig } from "../config/jobEnv.js";
import type { IRepositoryBundle } from "../repositories/interfaces.js";
import type { GmailService } from "../services/gmailService.js";
import type { AppLogger } from "../utils/logger.js";

function extractHeader(headers: any[] = [], targetName: string): string {
  const lower = targetName.toLowerCase();
  const hit = headers.find((h) => String(h?.name || "").toLowerCase() === lower);
  return hit ? String(hit.value || "") : "";
}

function extractEmailAddress(headerValue: string): string {
  const match = /<([^>]+)>/.exec(headerValue);
  return (match ? match[1] : headerValue).trim().toLowerCase();
}

function isBounceMessage(
  fromAddr: string,
  subject: string,
  headers: any[],
): boolean {
  const lowerFrom = fromAddr.toLowerCase();
  const lowerSubj = String(subject || "").toLowerCase();
  if (extractHeader(headers, "X-Failed-Recipients")) return true;
  if (
    lowerFrom.includes("mailer-daemon@") ||
    lowerFrom.includes("postmaster@")
  ) {
    return true;
  }
  if (
    lowerSubj.includes("delivery status notification (failure)") ||
    lowerSubj.includes("undeliverable")
  ) {
    return true;
  }
  return false;
}

export function createReplyWorker({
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
  let running = false;

  async function pollReplies() {
    if (jobConfig.dryRun) {
      return {
        checkedThreads: 0,
        repliesDetected: 0,
        bouncesDetected: 0,
        dryRun: true,
      };
    }

    const candidates = await repos.messages.findThreadsToPollReplies(100);
    let checkedThreads = 0;
    let repliesDetected = 0;
    let bouncesDetected = 0;

    for (const item of candidates) {
      const msg = item.message;
      if (!msg.emailAccountId || !msg.providerThreadId) continue;

      try {
        const thread = await gmailService.getThread(
          msg.emailAccountId,
          msg.providerThreadId,
        );
        checkedThreads += 1;

        const threadMessages = Array.isArray(thread?.messages)
          ? thread.messages
          : [];
        const accountEmail = item.accountEmail.trim().toLowerCase();

        let matchedReply: {
          messageId: string;
          from: string;
          snippet: string;
          date: string;
        } | null = null;
        let matchedBounce: {
          messageId: string;
          snippet: string;
          date: string;
        } | null = null;

        for (const tm of threadMessages) {
          if (tm.id === msg.providerMessageId) continue;
          const headers = tm.payload?.headers || [];
          const fromEmail = extractEmailAddress(extractHeader(headers, "From"));
          if (!fromEmail || fromEmail === accountEmail) continue;

          const subject = extractHeader(headers, "Subject");
          if (isBounceMessage(fromEmail, subject, headers)) {
            matchedBounce = {
              messageId: tm.id,
              snippet: tm.snippet || "Delivery failure notification received",
              date: extractHeader(headers, "Date"),
            };
            break;
          }

          matchedReply = {
            messageId: tm.id,
            from: fromEmail,
            snippet: tm.snippet || "",
            date: extractHeader(headers, "Date"),
          };
          break;
        }

        const now = new Date();
        if (matchedBounce) {
          await repos.messages.markBounced({
            messageId: msg.id,
            campaignId: msg.campaignId,
            contactId: msg.contactId,
            campaignContactId: msg.campaignContactId,
            accountId: msg.emailAccountId,
            bouncedAt: now,
            errorMessage: matchedBounce.snippet,
            bounceMessageId: matchedBounce.messageId,
          });
          bouncesDetected += 1;
          logger?.warn("reply_detector", "Bounce detected on campaign thread", {
            operation: "bounce_detected",
            campaign_id: msg.campaignId,
            contact_id: msg.contactId,
            email_message_id: msg.id,
            account_id: msg.emailAccountId,
          });
        } else if (matchedReply) {
          const parsedDate = matchedReply.date
            ? new Date(matchedReply.date)
            : now;
          const repliedAt = Number.isNaN(parsedDate.getTime())
            ? now
            : parsedDate;
          await repos.messages.markReplied({
            messageId: msg.id,
            campaignId: msg.campaignId,
            contactId: msg.contactId,
            campaignContactId: msg.campaignContactId,
            accountId: msg.emailAccountId,
            repliedAt,
            replySnippet: matchedReply.snippet,
            replyMessageId: matchedReply.messageId,
            providerThreadId: msg.providerThreadId,
            from: matchedReply.from,
          });
          repliesDetected += 1;
          logger?.info("reply_detector", "Reply detected on campaign thread", {
            operation: "reply_detected",
            campaign_id: msg.campaignId,
            contact_id: msg.contactId,
            email_message_id: msg.id,
            account_id: msg.emailAccountId,
          });
        }

        await repos.accounts.updateStatus(msg.emailAccountId, {
          lastReplySyncAt: now,
        });
      } catch (err) {
        logger?.error(
          "reply_detector",
          "Failed checking Gmail thread for reply",
          {
            operation: "poll_replies",
            campaign_id: msg.campaignId,
            contact_id: msg.contactId,
            email_message_id: msg.id,
            account_id: msg.emailAccountId,
            error: err instanceof Error ? err.message : String(err),
          },
        );
      }
    }

    return { checkedThreads, repliesDetected, bouncesDetected };
  }

  async function tick() {
    if (running) return;
    running = true;
    try {
      await pollReplies();
    } finally {
      running = false;
    }
  }

  return { pollReplies, tick };
}

export type ReplyWorker = ReturnType<typeof createReplyWorker>;
