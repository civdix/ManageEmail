import { describe, expect, it } from "vitest";
import { loadJobConfig } from "../src/config/jobEnv.js";
import { createInMemoryRepositories } from "../src/repositories/inMemoryRepository.js";
import { createLogger } from "../src/utils/logger.js";
import { createAccountService } from "../src/services/accountService.js";
import { createContactService } from "../src/services/contactService.js";
import {
  computeSendSlots,
  createSchedulerService,
  getZonedParts,
} from "../src/services/schedulerService.js";
import { createCampaignService } from "../src/services/campaignService.js";
import {
  buildMimeMessage,
  createGmailService,
  type GmailClientAdapter,
} from "../src/services/gmailService.js";
import { createTrackingService } from "../src/services/trackingService.js";
import { createSendWorker } from "../src/workers/sendWorker.js";
import { createReplyWorker } from "../src/workers/replyWorker.js";
import {
  AuthenticationError,
  RateLimitError,
} from "../src/utils/errors.js";

function setupPipelineTest(options: {
  dryRun?: boolean;
  adapter?: Partial<GmailClientAdapter>;
} = {}) {
  const jobConfig = loadJobConfig({
    overrides: {
      NODE_ENV: "test",
      DRY_RUN: options.dryRun ? "true" : "false",
      GOOGLE_CLIENT_ID: "test-client-id",
      GOOGLE_CLIENT_SECRET: "test-client-secret",
      TOKEN_ENCRYPTION_KEY:
        "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
      DEFAULT_TIMEZONE: "Asia/Kolkata",
    },
  });
  const repos = createInMemoryRepositories();
  const logger = createLogger(repos.system, { quietConsole: true });
  const defaultAdapter: GmailClientAdapter = {
    generateAuthUrl: () => "https://accounts.google.com/o/oauth2/v2/auth",
    exchangeCode: async () => ({
      access_token: "acc",
      refresh_token: "ref",
      expiry_date: Date.now() + 3600_000,
    }),
    refreshTokens: async (ref) => ({
      access_token: "fresh-acc",
      refresh_token: ref,
      expiry_date: Date.now() + 3600_000,
    }),
    getProfileEmail: async () => "me@gmail.com",
    sendMessage: async () => {
      throw new Error("Mock sendMessage not configured");
    },
    getThread: async () => ({ messages: [] }),
    listMessages: async () => ({ messages: [] }),
    ...options.adapter,
  };

  const gmailService = createGmailService({
    jobConfig,
    accountRepo: repos.accounts,
    logger,
    adapter: defaultAdapter,
  });
  const accountService = createAccountService(repos.accounts, jobConfig, logger);
  const contactService = createContactService(repos.contacts, logger);
  const schedulerService = createSchedulerService(
    repos.campaigns,
    repos.messages,
    logger,
    repos.blocklist,
  );
  const campaignService = createCampaignService(
    repos,
    schedulerService,
    accountService.sanitizeAccount,
    logger,
  );
  const sendWorker = createSendWorker({ repos, jobConfig, gmailService, logger });
  const replyWorker = createReplyWorker({
    repos,
    jobConfig,
    gmailService,
    logger,
  });
  const trackingService = createTrackingService(repos.messages, logger);

  return {
    jobConfig,
    repos,
    gmailService,
    accountService,
    contactService,
    schedulerService,
    campaignService,
    sendWorker,
    replyWorker,
    trackingService,
  };
}

describe("Scheduler, Campaign Pipeline, Retries & Reply Detection", () => {
  it("computes deterministic timezone-aware slots respecting daily limits and weekdays", () => {
    const now = new Date("2026-12-04T03:00:00.000Z"); // Friday 08:30 IST
    const slots = computeSendSlots({
      campaign: {
        id: 10,
        timezone: "Asia/Kolkata",
        startDate: "2026-12-04",
        startTime: "09:00",
        endTime: "18:00",
        daysOfWeek: [1, 2, 3, 4, 5],
        dailyLimit: 2,
        minIntervalSeconds: 600,
        maxIntervalSeconds: 600,
      },
      contacts: [{ id: 1 }, { id: 2 }, { id: 3 }],
      now,
    });

    expect(slots).toHaveLength(3);
    expect(slots[0].dateKey).toBe("2026-12-04");
    expect(slots[1].dateKey).toBe("2026-12-04");
    expect(slots[2].dateKey).toBe("2026-12-07"); // skips weekend

    const p0 = getZonedParts(slots[0].scheduledAt, "Asia/Kolkata");
    const p1 = getZonedParts(slots[1].scheduledAt, "Asia/Kolkata");
    expect(p0.hour).toBe(9);
    expect(p0.minute).toBe(0);
    expect(p1.hour).toBe(9);
    expect(p1.minute).toBe(10);
  });

  it("enforces campaign lifecycle, pause/resume, duplicate prevention, and daily limits", async () => {
    let sendCalls = 0;
    const ctx = setupPipelineTest({
      dryRun: false,
      adapter: {
        sendMessage: async () => {
          sendCalls += 1;
          return {
            id: `gmail-msg-${sendCalls}`,
            threadId: `gmail-thread-${sendCalls}`,
          };
        },
      },
    });

    const acc = await ctx.accountService.upsertOAuthAccount({
      email: "sender1@gmail.com",
      tokens: {
        access_token: "valid-token",
        refresh_token: "ref-token",
        expiry_date: Date.now() + 3600_000,
      },
      dailyLimit: 5,
    });

    const c1 = await ctx.contactService.createOrUpdateContact({
      name: "A",
      email: "a@example.com",
      company: "CoA",
      role: "SDE",
      job_url: "",
      linkedin_url: "",
      source: "manual",
    });
    const c2 = await ctx.contactService.createOrUpdateContact({
      name: "B",
      email: "b@example.com",
      company: "CoB",
      role: "SDE",
      job_url: "",
      linkedin_url: "",
      source: "manual",
    });
    const c3 = await ctx.contactService.createOrUpdateContact({
      name: "C",
      email: "c@example.com",
      company: "CoC",
      role: "",
      job_url: "",
      linkedin_url: "",
      source: "manual",
    });

    const camp = await ctx.campaignService.createCampaign({
      name: "SDE Outreach",
      subject_template: "Referral at {{company}}",
      body_template: "Hi {{name}}, asking about {{role}}.",
      timezone: "Asia/Kolkata",
      start_time: "00:00",
      end_time: "23:59",
      days_of_week: [0, 1, 2, 3, 4, 5, 6],
      daily_limit: 1,
      min_interval_seconds: 0,
      max_interval_seconds: 0,
      account_ids: [acc.id],
      contact_ids: [c1.id, c2.id, c3.id],
    });

    const startRes = await ctx.campaignService.startCampaign(camp.id, {
      now: new Date("2026-12-01T05:00:00.000Z"),
    });
    expect(startRes.scheduledCount).toBe(2);
    expect(startRes.failedValidationCount).toBe(1);

    await ctx.campaignService.pauseCampaign(camp.id);
    const pausedStats = await ctx.sendWorker.processDueJobs({
      now: new Date("2026-12-01T06:00:00.000Z"),
    });
    expect(pausedStats.sent).toBe(0);
    expect(sendCalls).toBe(0);

    await ctx.campaignService.resumeCampaign(camp.id, {
      now: new Date("2026-12-01T05:00:00.000Z"),
    });
    const day1 = await ctx.sendWorker.processDueJobs({
      now: new Date("2026-12-01T06:00:00.000Z"),
    });
    expect(day1.sent).toBe(1);
    expect(sendCalls).toBe(1);

    const repeatSameDay = await ctx.sendWorker.processDueJobs({
      now: new Date("2026-12-01T07:00:00.000Z"),
    });
    expect(repeatSameDay.sent).toBe(0);
    expect(sendCalls).toBe(1);

    const day2 = await ctx.sendWorker.processDueJobs({
      now: new Date("2026-12-02T06:00:00.000Z"),
    });
    expect(day2.sent).toBe(1);
    expect(sendCalls).toBe(2);

    const finalCamp = await ctx.campaignService.getCampaignById(camp.id);
    expect(finalCamp?.status).toBe("COMPLETED");
    expect(finalCamp?.stats.sent).toBe(2);
    expect(finalCamp?.stats.failed).toBe(1);
  });

  it("handles 401 refresh, 429 exponential backoff, and crash recovery safely", async () => {
    let mode: "429" | "401-once" | "ok" = "429";
    let refreshes = 0;

    const ctx = setupPipelineTest({
      dryRun: false,
      adapter: {
        refreshTokens: async (ref) => {
          refreshes += 1;
          return {
            access_token: "fresh-access",
            refresh_token: ref,
            expiry_date: Date.now() + 3600_000,
          };
        },
        sendMessage: async () => {
          if (mode === "429") throw new RateLimitError("Rate Limit Exceeded");
          if (mode === "401-once") {
            mode = "ok";
            throw new AuthenticationError("Expired access token");
          }
          return { id: "msg-after-refresh", threadId: "thr-1" };
        },
        listMessages: async () => ({ messages: [] }),
      },
    });

    const acc = await ctx.accountService.upsertOAuthAccount({
      email: "sender2@gmail.com",
      tokens: {
        access_token: "old-token",
        refresh_token: "ref-token-2",
        expiry_date: Date.now() + 3600_000,
      },
    });
    const c1 = await ctx.contactService.createOrUpdateContact({
      name: "Dan",
      email: "dan@example.com",
      company: "",
      role: "",
      job_url: "",
      linkedin_url: "",
      source: "manual",
    });
    const camp = await ctx.campaignService.createCampaign({
      name: "Retry Test",
      subject_template: "Hello {{name}}",
      body_template: "Hi {{name}}",
      timezone: "UTC",
      start_time: "00:00",
      end_time: "23:59",
      days_of_week: [0, 1, 2, 3, 4, 5, 6],
      min_interval_seconds: 0,
      max_interval_seconds: 0,
      account_ids: [acc.id],
      contact_ids: [c1.id],
    });

    const t0 = new Date("2026-12-01T10:00:00.000Z");
    await ctx.campaignService.startCampaign(camp.id, { now: t0 });

    const r1 = await ctx.sendWorker.processDueJobs({ now: t0 });
    expect(r1.failed).toBe(1);
    const msgsAfter429 = await ctx.repos.messages.findByCampaign(camp.id);
    expect(msgsAfter429[0].status).toBe("SCHEDULED");
    expect(msgsAfter429[0].attemptCount).toBe(1);
    expect(msgsAfter429[0].nextRetryAt).toBeTruthy();

    const rEarly = await ctx.sendWorker.processDueJobs({
      now: new Date(t0.getTime() + 10_000),
    });
    expect(rEarly.processed).toBe(0);

    mode = "401-once";
    const r2 = await ctx.sendWorker.processDueJobs({
      now: new Date(t0.getTime() + 120_000),
    });
    expect(refreshes).toBe(1);
    expect(r2.sent).toBe(1);

    const msgsAfterOk = await ctx.repos.messages.findByCampaign(camp.id);
    expect(msgsAfterOk[0].status).toBe("SENT");
    expect(msgsAfterOk[0].providerMessageId).toBe("msg-after-refresh");

    // Simulate stuck SENDING job on crash recovery -> must fail safely without re-sending
    const c2 = await ctx.contactService.createOrUpdateContact({
      name: "Eve",
      email: "eve@example.com",
      company: "",
      role: "",
      job_url: "",
      linkedin_url: "",
      source: "manual",
    });
    await ctx.campaignService.addContactsToCampaign(camp.id, [c2.id]);
    const cc2 = Array.from(ctx.repos._state.campaignContacts.values()).find(
      (cc) => cc.contactId === c2.id,
    )!;
    const staleDate = new Date(Date.now() - 10 * 60_000);
    ctx.repos._state.messages.set(999, {
      id: 999,
      campaignId: camp.id,
      contactId: c2.id,
      campaignContactId: cc2.id,
      emailAccountId: acc.id,
      sendKey: `campaign:${camp.id}:contact:${c2.id}`,
      trackingId: null,
      providerMessageId: null,
      providerThreadId: null,
      rfcMessageId: "<stuck@gmail.com>",
      recipient: "eve@example.com",
      subject: "S",
      body: "B",
      status: "SENDING",
      attemptCount: 1,
      nextRetryAt: null,
      lockAcquiredAt: staleDate,
      isDryRun: false,
      scheduledAt: staleDate,
      sentAt: null,
      deliveredAt: null,
      openedAt: null,
      lastOpenedAt: null,
      openCount: 0,
      repliedAt: null,
      replySnippet: null,
      replyMessageId: null,
      bouncedAt: null,
      errorMessage: null,
      createdAt: staleDate,
      updatedAt: staleDate,
    });
    await ctx.sendWorker.recoverStuckSendingJobs(5);
    const stuckAfter = ctx.repos._state.messages.get(999)!;
    expect(stuckAfter.status).toBe("FAILED");
    expect(stuckAfter.errorMessage).toMatch(/prevent duplicate send/i);
  });

  it("associates replies strictly by provider_thread_id and tracks optional opens", async () => {
    const ctx = setupPipelineTest({
      dryRun: false,
      adapter: {
        sendMessage: async () => ({
          id: "sent-msg-1",
          threadId: "thread-xyz",
        }),
        getThread: async () => ({
          id: "thread-xyz",
          messages: [
            {
              id: "sent-msg-1",
              payload: { headers: [{ name: "From", value: "me@gmail.com" }] },
            },
            {
              id: "reply-msg-99",
              snippet: "Sure, happy to refer you!",
              payload: {
                headers: [
                  { name: "From", value: "Recruiter <recruiter@company.com>" },
                  { name: "Subject", value: "Re: Referral" },
                  { name: "Date", value: "Wed, 02 Dec 2026 10:00:00 GMT" },
                ],
              },
            },
          ],
        }),
      },
    });

    const acc = await ctx.accountService.upsertOAuthAccount({
      email: "me@gmail.com",
      tokens: {
        access_token: "tok",
        refresh_token: "ref",
        expiry_date: Date.now() + 3600_000,
      },
    });
    const c1 = await ctx.contactService.createOrUpdateContact({
      name: "Recruiter",
      email: "recruiter@company.com",
      company: "",
      role: "",
      job_url: "",
      linkedin_url: "",
      source: "manual",
    });
    const camp = await ctx.campaignService.createCampaign({
      name: "Open & Reply Test",
      subject_template: "Hi {{name}}",
      body_template: "Body",
      timezone: "UTC",
      start_time: "00:00",
      end_time: "23:59",
      days_of_week: [0, 1, 2, 3, 4, 5, 6],
      min_interval_seconds: 0,
      max_interval_seconds: 0,
      open_tracking_enabled: true,
      account_ids: [acc.id],
      contact_ids: [c1.id],
    });

    const t0 = new Date("2026-12-01T10:00:00.000Z");
    await ctx.campaignService.startCampaign(camp.id, { now: t0 });
    await ctx.sendWorker.processDueJobs({ now: t0 });

    const msgs = await ctx.repos.messages.findByCampaign(camp.id);
    expect(msgs[0].trackingId).toBeTruthy();

    await ctx.trackingService.recordOpenByTrackingId(msgs[0].trackingId!);
    await ctx.trackingService.recordOpenByTrackingId(msgs[0].trackingId!);
    const afterOpen = await ctx.repos.messages.findById(msgs[0].id);
    expect(afterOpen?.openCount).toBe(2);
    expect(afterOpen?.openedAt).toBeTruthy();

    const poll = await ctx.replyWorker.pollReplies();
    expect(poll.checkedThreads).toBe(1);
    expect(poll.repliesDetected).toBe(1);

    const det = await ctx.campaignService.getCampaignDetails(camp.id);
    expect(det?.contacts[0].campaign_status).toBe("REPLIED");
    expect(det?.contacts[0].reply_snippet).toBe("Sure, happy to refer you!");
  });

  it("attaches PDF resume as multipart/mixed MIME when configured on campaign", async () => {
    const sentRaws: string[] = [];
    const ctx = setupPipelineTest({
      dryRun: false,
      adapter: {
        sendMessage: async (_auth, rawBase64Url) => {
          const decoded = Buffer.from(rawBase64Url, "base64url").toString("utf8");
          sentRaws.push(decoded);
          return { id: "msg-pdf-1", threadId: "thr-pdf-1" };
        },
        listMessages: async () => ({ messages: [] }),
      },
    });

    const pdfBytes = Buffer.from("%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n", "utf8");
    const mimeObj = buildMimeMessage({
      from: "sender@gmail.com",
      to: "hiring@example.com",
      subject: "Resume attached",
      textBody: "Please find my resume attached.",
      attachment: {
        filename: "Shivam_Resume.pdf",
        contentType: "application/pdf",
        data: pdfBytes,
      },
    });
    const mimeStandalone = Buffer.from(mimeObj.raw, "base64url").toString("utf8");
    expect(mimeStandalone).toContain("Content-Type: multipart/mixed;");
    expect(mimeStandalone).toContain('filename="Shivam_Resume.pdf"');
    expect(mimeStandalone).toContain(pdfBytes.toString("base64"));

    const acc = await ctx.accountService.upsertOAuthAccount({
      email: "sender@gmail.com",
      tokens: {
        access_token: "tok",
        refresh_token: "ref",
        expiry_date: Date.now() + 3600_000,
      },
    });
    const c1 = await ctx.contactService.createOrUpdateContact({
      name: "Alice",
      email: "alice@example.com",
      company: "Acme",
      role: "SWE",
      job_url: "https://acme.test/job",
      linkedin_url: "",
      source: "manual",
    });
    const camp = await ctx.campaignService.createCampaign({
      name: "PDF Resume Campaign",
      subject_template: "Hi {{name}}",
      body_template: "Hello {{name}} at {{company}}",
      timezone: "UTC",
      start_time: "00:00",
      end_time: "23:59",
      days_of_week: [0, 1, 2, 3, 4, 5, 6],
      min_interval_seconds: 0,
      max_interval_seconds: 0,
      account_ids: [acc.id],
      contact_ids: [c1.id],
    });
    await ctx.campaignService.setCampaignAttachment(camp.id, {
      filename: "Candidate_Resume.pdf",
      contentType: "application/pdf",
      data: pdfBytes,
    });

    const t0 = new Date("2026-12-01T10:00:00.000Z");
    await ctx.campaignService.startCampaign(camp.id, { now: t0 });
    const res = await ctx.sendWorker.processDueJobs({ now: t0 });

    expect(res.sent).toBe(1);
    expect(sentRaws).toHaveLength(1);
    expect(sentRaws[0]).toContain("Content-Type: multipart/mixed;");
    expect(sentRaws[0]).toContain('filename="Candidate_Resume.pdf"');
    expect(sentRaws[0]).toContain("Content-Transfer-Encoding: base64");
    expect(sentRaws[0]).toContain(pdfBytes.toString("base64"));
  });

  it("blocks emails globally across campaign assignment, scheduling, and sendWorker (+tag included)", async () => {
    let sendsAttempted = 0;
    const ctx = setupPipelineTest({
      dryRun: false,
      adapter: {
        sendMessage: async () => {
          sendsAttempted += 1;
          return { id: "msg-should-not-send", threadId: "thr-nope" };
        },
        listMessages: async () => ({ messages: [] }),
      },
    });

    const acc = await ctx.accountService.upsertOAuthAccount({
      email: "sender@gmail.com",
      tokens: {
        access_token: "tok",
        refresh_token: "ref",
        expiry_date: Date.now() + 3600_000,
      },
    });
    const cBlockedBefore = await ctx.contactService.createOrUpdateContact({
      name: "Bob",
      email: "bob@company.com",
      company: "Co",
      role: "Eng",
      job_url: "",
      linkedin_url: "",
      source: "manual",
    });
    const cScheduledThenBlocked = await ctx.contactService.createOrUpdateContact({
      name: "Carol",
      email: "carol+ref@company.com",
      company: "Co",
      role: "Eng",
      job_url: "",
      linkedin_url: "",
      source: "manual",
    });

    // Block Bob before creating/assigning campaign
    await ctx.repos.blocklist.blockEmail("bob+alias@company.com", "Do not email");

    const camp = await ctx.campaignService.createCampaign({
      name: "Blocklist Guard Campaign",
      subject_template: "Hi {{name}}",
      body_template: "Hello {{name}}",
      timezone: "UTC",
      start_time: "00:00",
      end_time: "23:59",
      days_of_week: [0, 1, 2, 3, 4, 5, 6],
      min_interval_seconds: 0,
      max_interval_seconds: 0,
      account_ids: [acc.id],
      contact_ids: [cBlockedBefore.id, cScheduledThenBlocked.id],
    });

    // Only Carol should be added; Bob is filtered by primary email blocklist
    const addExtra = await ctx.campaignService.addContactsToCampaign(camp.id, [
      cBlockedBefore.id,
    ]);
    expect(addExtra.blockedSkipped).toBe(1);

    const t0 = new Date("2026-12-01T10:00:00.000Z");
    await ctx.campaignService.startCampaign(camp.id, { now: t0 });

    // Now block Carol (canonical carol@company.com) BEFORE sendWorker runs
    const blockedCarol = await ctx.repos.blocklist.blockEmail(
      "carol@company.com",
      "Opted out",
    );
    expect(blockedCarol.cancelledPendingCount).toBe(1);

    const run = await ctx.sendWorker.processDueJobs({ now: t0 });
    expect(run.processed).toBe(0);
    expect(sendsAttempted).toBe(0);

    const det = await ctx.campaignService.getCampaignDetails(camp.id);
    expect(det?.contacts).toHaveLength(1);
    expect(det?.contacts[0].campaign_status).toBe("CANCELLED");
  });

  it("schedules large campaigns (>500 contacts) in batches in the background without blocking", async () => {
    const ctx = setupPipelineTest({ dryRun: true });
    const acc = await ctx.accountService.upsertOAuthAccount({
      email: "bulk-sender@gmail.com",
      tokens: {
        access_token: "tok",
        refresh_token: "ref",
        expiry_date: Date.now() + 3600_000,
      },
    });
    const contactIds: number[] = [];
    for (let i = 1; i <= 620; i += 1) {
      const c = await ctx.contactService.createOrUpdateContact({
        name: `User ${i}`,
        email: `user${i}@example.com`,
        company: "Acme",
        role: "Eng",
        job_url: "",
        linkedin_url: "",
        source: "manual",
      });
      contactIds.push(c.id);
    }
    const camp = await ctx.campaignService.createCampaign({
      name: "Large Batched Schedule",
      subject_template: "Hi {{name}}",
      body_template: "Hello {{name}}",
      timezone: "UTC",
      start_time: "00:00",
      end_time: "23:59",
      days_of_week: [0, 1, 2, 3, 4, 5, 6],
      daily_limit: 500,
      min_interval_seconds: 10,
      max_interval_seconds: 10,
      account_ids: [acc.id],
      contact_ids: contactIds,
    });

    const t0 = new Date("2026-12-01T00:00:00.000Z");
    const startRes = await ctx.campaignService.startCampaign(camp.id, { now: t0 });
    expect(startRes.scheduledCount).toBe(500);
    expect(startRes.schedulingInBackground).toBe(true);

    // Wait briefly for the remaining 120-row background batch to complete
    for (let attempt = 0; attempt < 30; attempt += 1) {
      const stats = await ctx.repos.campaigns.getStats(camp.id);
      if (stats.scheduled === 620) break;
      await new Promise((r) => setTimeout(r, 20));
    }

    const finalStats = await ctx.repos.campaigns.getStats(camp.id);
    expect(finalStats.total_contacts).toBe(620);
    expect(finalStats.scheduled).toBe(620);
    expect(finalStats.queued).toBe(0);
  });
});
