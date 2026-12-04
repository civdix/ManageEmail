import type {
  IAccountRepository,
  IBlocklistRepository,
  ICampaignRepository,
  IContactRepository,
  IMessageRepository,
  ISystemRepository,
} from "../repositories/interfaces.js";
import {
  CAMPAIGN_STATUSES,
  EMAIL_JOB_STATUSES,
  type CampaignAttachmentData,
  type CampaignRecord,
  type SanitizedEmailAccount,
} from "../types/domain.js";
import { normalizePrimaryEmail } from "../utils/email.js";
import type { AppLogger } from "../utils/logger.js";
import { NotFoundError, ValidationError } from "../utils/errors.js";
import { renderEmailTemplate } from "./templateService.js";
import type { SchedulerService } from "./schedulerService.js";
import { isValidTimeZone, parseTimeHm } from "./schedulerService.js";

function parseStatusFilter<T extends string>(
  raw: string | undefined,
  allowed: readonly T[],
  label: string,
): T | undefined {
  if (!raw) return undefined;
  const normalized = raw.trim().toUpperCase();
  if (!normalized || normalized === "ALL") return undefined;
  if ((allowed as readonly string[]).includes(normalized)) {
    return normalized as T;
  }
  throw new ValidationError(`Invalid ${label} status: ${raw}`);
}

function resolvePagination(
  options: { limit?: number; offset?: number; page?: number } | undefined,
  defaultLimit: number,
  maxLimit: number,
) {
  const rawLimit = Number(options?.limit);
  const limit =
    Number.isFinite(rawLimit) && rawLimit > 0
      ? Math.min(maxLimit, Math.max(1, Math.floor(rawLimit)))
      : defaultLimit;
  const rawPage = Number(options?.page);
  const hasPage = options?.page !== undefined && Number.isFinite(rawPage) && rawPage > 0;
  const rawOffset = Number(options?.offset);
  const offset =
    options?.offset !== undefined && Number.isFinite(rawOffset)
      ? Math.max(0, Math.floor(rawOffset))
      : hasPage
        ? (Math.floor(rawPage) - 1) * limit
        : 0;
  const page = Math.floor(offset / limit) + 1;
  return { limit, offset, page };
}

function toClientCampaign(
  c: CampaignRecord,
  stats: Awaited<ReturnType<ICampaignRepository["getStats"]>>,
  accounts: SanitizedEmailAccount[],
) {
  return {
    id: c.id,
    name: c.name,
    description: c.description,
    subject_template: c.subjectTemplate,
    body_template: c.bodyTemplate,
    status: c.status,
    timezone: c.timezone,
    start_date: c.startDate,
    start_time: c.startTime,
    end_time: c.endTime,
    days_of_week: c.daysOfWeek,
    daily_limit: c.dailyLimit,
    min_interval_seconds: c.minIntervalSeconds,
    max_interval_seconds: c.maxIntervalSeconds,
    open_tracking_enabled: c.openTrackingEnabled,
    attachment_name: c.attachmentName,
    attachment_mime: c.attachmentMime,
    attachment_size: c.attachmentSize,
    last_error: c.lastError,
    created_at: c.createdAt.toISOString(),
    updated_at: c.updatedAt.toISOString(),
    stats,
    accounts,
  };
}

export function createCampaignService(
  repos: {
    campaigns: ICampaignRepository;
    contacts: IContactRepository;
    accounts: IAccountRepository;
    messages: IMessageRepository;
    blocklist: IBlocklistRepository;
    system: ISystemRepository;
  },
  schedulerService: SchedulerService,
  sanitizeAccount: (acc: any) => SanitizedEmailAccount,
  logger?: AppLogger,
) {
  const activeSchedulingCampaigns = new Set<number>();

  async function hydrateCampaign(c: CampaignRecord) {
    const [stats, accs] = await Promise.all([
      repos.campaigns.getStats(c.id),
      repos.campaigns.getAccounts(c.id),
    ]);
    return toClientCampaign(c, stats, accs.map(sanitizeAccount));
  }

  function scheduleRemainingInBackground(
    campaignId: number,
    allowedStatuses: Array<"RUNNING" | "SCHEDULED">,
    initialState: {
      now?: Date;
      afterId: number;
      cursorTime?: Date;
      countsByDate: Map<string, number>;
    },
  ) {
    if (activeSchedulingCampaigns.has(campaignId)) return;
    activeSchedulingCampaigns.add(campaignId);

    void (async () => {
      try {
        let afterId = initialState.afterId;
        let cursorTime = initialState.cursorTime;
        const countsByDate = new Map(initialState.countsByDate);

        while (true) {
          if (await repos.system.isKillSwitchActive()) break;
          const fresh = await repos.campaigns.findById(campaignId);
          if (!fresh || !allowedStatuses.includes(fresh.status as any)) break;

          const nextPass = await schedulerService.scheduleCampaign(campaignId, {
            now: initialState.now,
            batchSize: 250,
            maxBatches: 1,
            afterId,
            initialCursorTime: cursorTime,
            countsByDate,
          });
          afterId = nextPass.nextAfterId;
          cursorTime = nextPass.nextCursorTime;
          for (const [k, v] of nextPass.countsByDate.entries()) {
            countsByDate.set(k, v);
          }
          if (!nextPass.hasMore) break;
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
      } catch (err) {
        logger?.error("campaigns", "Background campaign scheduling failed", {
          operation: "schedule_campaign_bg",
          campaign_id: campaignId,
          error: err instanceof Error ? err.message : String(err),
        });
      } finally {
        activeSchedulingCampaigns.delete(campaignId);
      }
    })();
  }

  async function hydrateCampaignList(list: CampaignRecord[]) {
    if (list.length === 0) return [];
    const statsMap = await repos.campaigns.getStatsMap(list.map((c) => c.id));
    return Promise.all(
      list.map(async (c) => {
        const accs = await repos.campaigns.getAccounts(c.id);
        const stats = statsMap.get(c.id) || (await repos.campaigns.getStats(c.id));
        return toClientCampaign(c, stats, accs.map(sanitizeAccount));
      }),
    );
  }

  return {
    async listCampaigns() {
      const list = await repos.campaigns.findAll();
      return hydrateCampaignList(list);
    },

    async listCampaignsPaginated(options?: {
      status?: string;
      search?: string;
      limit?: number;
      offset?: number;
      page?: number;
    }) {
      const status = parseStatusFilter(options?.status, CAMPAIGN_STATUSES, "campaign");
      const search = options?.search?.trim() || undefined;
      const { limit, offset, page } = resolvePagination(options, 20, 200);
      const hasFilters = Boolean(status || search);

      const [rows, total, filteredCount] = await Promise.all([
        repos.campaigns.findAll({ status, search, limit, offset }),
        repos.campaigns.count(),
        hasFilters ? repos.campaigns.count({ status, search }) : Promise.resolve(-1),
      ]);
      const filteredTotal = hasFilters ? filteredCount : total;
      const campaigns = await hydrateCampaignList(rows);
      const totalPages = Math.max(1, Math.ceil(filteredTotal / limit));
      const hasMore = offset + campaigns.length < filteredTotal;

      return {
        campaigns,
        total,
        filteredTotal,
        limit,
        offset,
        page,
        totalPages,
        hasMore,
      };
    },

    async getCampaignById(campaignId: number) {
      const c = await repos.campaigns.findById(campaignId);
      if (!c) return null;
      return hydrateCampaign(c);
    },

    async createCampaign(input: {
      name: string;
      description?: string;
      subject_template?: string;
      body_template?: string;
      timezone?: string;
      start_date?: string | null;
      start_time?: string;
      end_time?: string;
      days_of_week?: number[];
      daily_limit?: number;
      min_interval_seconds?: number;
      max_interval_seconds?: number;
      open_tracking_enabled?: boolean;
      account_ids?: number[];
      contact_ids?: number[];
    }) {
      const created = await repos.campaigns.create({
        name: input.name,
        description: input.description ?? "",
        subjectTemplate: input.subject_template ?? "",
        bodyTemplate: input.body_template ?? "",
        timezone: input.timezone ?? "Asia/Kolkata",
        startDate: input.start_date ?? null,
        startTime: input.start_time ?? "09:00",
        endTime: input.end_time ?? "18:00",
        daysOfWeek: input.days_of_week ?? [1, 2, 3, 4, 5],
        dailyLimit: input.daily_limit ?? 50,
        minIntervalSeconds: input.min_interval_seconds ?? 480,
        maxIntervalSeconds: input.max_interval_seconds ?? 1020,
        openTrackingEnabled: Boolean(input.open_tracking_enabled),
        accountIds: input.account_ids,
        contactIds: input.contact_ids,
      });
      logger?.info("campaigns", "Created campaign", {
        operation: "create_campaign",
        campaign_id: created.id,
      });
      return hydrateCampaign(created);
    },

    async updateCampaign(
      campaignId: number,
      input: Partial<{
        name: string;
        description: string;
        subject_template: string;
        body_template: string;
        timezone: string;
        start_date: string | null;
        start_time: string;
        end_time: string;
        days_of_week: number[];
        daily_limit: number;
        min_interval_seconds: number;
        max_interval_seconds: number;
        open_tracking_enabled: boolean;
        account_ids: number[];
      }>,
    ) {
      const existing = await repos.campaigns.findById(campaignId);
      if (!existing) throw new NotFoundError("Campaign not found");
      if (existing.status === "RUNNING") {
        throw new ValidationError(
          "Pause the campaign before editing configuration",
        );
      }

      const nextTz = input.timezone ?? existing.timezone;
      if (!isValidTimeZone(nextTz)) {
        throw new ValidationError(`Invalid timezone: ${nextTz}`);
      }
      const nextStart = input.start_time ?? existing.startTime;
      const nextEnd = input.end_time ?? existing.endTime;
      const sHm = parseTimeHm(nextStart);
      const eHm = parseTimeHm(nextEnd);
      if (eHm.hour * 60 + eHm.minute <= sHm.hour * 60 + sHm.minute) {
        throw new ValidationError("End time must be later than start time");
      }

      const minI = input.min_interval_seconds ?? existing.minIntervalSeconds;
      const maxI = input.max_interval_seconds ?? existing.maxIntervalSeconds;
      if (maxI < minI) {
        throw new ValidationError(
          "max_interval_seconds must be >= min_interval_seconds",
        );
      }

      const updated = await repos.campaigns.update(campaignId, {
        name: input.name,
        description: input.description,
        subjectTemplate: input.subject_template,
        bodyTemplate: input.body_template,
        timezone: input.timezone,
        startDate: input.start_date,
        startTime: input.start_time,
        endTime: input.end_time,
        daysOfWeek: input.days_of_week,
        dailyLimit: input.daily_limit,
        minIntervalSeconds: input.min_interval_seconds,
        maxIntervalSeconds: input.max_interval_seconds,
        openTrackingEnabled: input.open_tracking_enabled,
        accountIds: input.account_ids,
      });

      logger?.info("campaigns", "Updated campaign", {
        operation: "update_campaign",
        campaign_id: updated.id,
      });
      return hydrateCampaign(updated);
    },

    async addContactsToCampaign(campaignId: number, contactIds: number[]) {
      const campaign = await repos.campaigns.findById(campaignId);
      if (!campaign) throw new NotFoundError("Campaign not found");
      const blockedEmails = await repos.blocklist.listBlockedEmails();
      let blockedSkipped = 0;
      const eligibleIds: number[] = [];
      for (const id of contactIds) {
        const contact = await repos.contacts.findById(id);
        if (!contact) continue;
        if (blockedEmails.has(normalizePrimaryEmail(contact.email))) {
          blockedSkipped += 1;
          continue;
        }
        eligibleIds.push(id);
      }
      const added = await repos.campaigns.addContacts(campaign.id, eligibleIds);
      logger?.info("campaigns", "Added contacts to campaign", {
        operation: "add_contacts",
        campaign_id: campaign.id,
        added,
        blockedSkipped,
      });
      return { added, blockedSkipped, campaign: await hydrateCampaign(campaign) };
    },

    async addMatchingContactsToCampaign(
      campaignId: number,
      filters: { search?: string; domain?: string },
    ) {
      const campaign = await repos.campaigns.findById(campaignId);
      if (!campaign) throw new NotFoundError("Campaign not found");
      const result = await repos.campaigns.addMatchingContacts(
        campaign.id,
        filters,
      );
      logger?.info("campaigns", "Added matching contacts to campaign", {
        operation: "add_matching_contacts",
        campaign_id: campaign.id,
        domain: filters.domain || null,
        search: filters.search || null,
        added: result.added,
        blockedSkipped: result.blockedSkipped,
      });
      return {
        added: result.added,
        blockedSkipped: result.blockedSkipped,
        campaign: await hydrateCampaign(campaign),
      };
    },

    async previewCampaignEmail(
      campaignId: number,
      contactId?: number,
      overrides: { subject_template?: string; body_template?: string } = {},
    ) {
      const campaign = await repos.campaigns.findById(campaignId);
      if (!campaign) throw new NotFoundError("Campaign not found");

      const contact = contactId
        ? await repos.contacts.findById(contactId)
        : await repos.campaigns.getFirstContact(campaign.id);
      if (!contact) {
        throw new ValidationError("No contact available to preview");
      }

      const rendered = renderEmailTemplate(
        overrides.subject_template ?? campaign.subjectTemplate,
        overrides.body_template ?? campaign.bodyTemplate,
        contact as unknown as Record<string, unknown>,
      );

      return { contact, ...rendered };
    },

    async startCampaign(
      campaignId: number,
      options: { scheduleOnly?: boolean; now?: Date } = {},
    ) {
      const campaign = await repos.campaigns.findById(campaignId);
      if (!campaign) throw new NotFoundError("Campaign not found");
      if (!["DRAFT", "SCHEDULED", "PAUSED"].includes(campaign.status)) {
        throw new ValidationError(
          `Cannot start campaign from status ${campaign.status}`,
        );
      }
      if (!campaign.subjectTemplate.trim() || !campaign.bodyTemplate.trim()) {
        throw new ValidationError(
          "Campaign subject and body templates are required",
        );
      }

      const contactCount = await repos.campaigns.getContactCount(campaign.id);
      if (contactCount === 0) {
        throw new ValidationError(
          "Add at least one contact before starting the campaign",
        );
      }

      const scheduleResult = await schedulerService.scheduleCampaign(
        campaign.id,
        { now: options.now, maxBatches: 1 },
      );
      const nextStatus = options.scheduleOnly ? "SCHEDULED" : "RUNNING";
      const updated = await repos.campaigns.setStatus(campaign.id, nextStatus);

      if (scheduleResult.hasMore) {
        scheduleRemainingInBackground(campaign.id, [nextStatus], {
          now: options.now,
          afterId: scheduleResult.nextAfterId,
          cursorTime: scheduleResult.nextCursorTime,
          countsByDate: scheduleResult.countsByDate,
        });
      }

      logger?.info("campaigns", `Campaign transitioned to ${nextStatus}`, {
        operation: "start_campaign",
        campaign_id: campaign.id,
        scheduledCount: scheduleResult.scheduledCount,
        failedValidationCount: scheduleResult.failedValidationCount,
        schedulingInBackground: scheduleResult.hasMore,
      });

      return {
        campaign: await hydrateCampaign(updated),
        scheduledCount: scheduleResult.scheduledCount,
        failedValidationCount: scheduleResult.failedValidationCount,
        schedulingInBackground: scheduleResult.hasMore,
      };
    },

    async pauseCampaign(campaignId: number) {
      const campaign = await repos.campaigns.findById(campaignId);
      if (!campaign) throw new NotFoundError("Campaign not found");
      if (!["RUNNING", "SCHEDULED"].includes(campaign.status)) {
        throw new ValidationError(
          `Cannot pause campaign in status ${campaign.status}`,
        );
      }
      const updated = await repos.campaigns.setStatus(campaign.id, "PAUSED");
      logger?.info("campaigns", "Campaign paused", {
        operation: "pause_campaign",
        campaign_id: campaign.id,
      });
      return hydrateCampaign(updated);
    },

    async resumeCampaign(campaignId: number, options: { now?: Date } = {}) {
      const campaign = await repos.campaigns.findById(campaignId);
      if (!campaign) throw new NotFoundError("Campaign not found");
      if (campaign.status !== "PAUSED") {
        throw new ValidationError(
          `Cannot resume campaign in status ${campaign.status}`,
        );
      }
      const scheduleResult = await schedulerService.scheduleCampaign(
        campaign.id,
        { now: options.now, maxBatches: 1 },
      );
      const updated = await repos.campaigns.setStatus(campaign.id, "RUNNING");
      if (scheduleResult.hasMore) {
        scheduleRemainingInBackground(campaign.id, ["RUNNING"], {
          now: options.now,
          afterId: scheduleResult.nextAfterId,
          cursorTime: scheduleResult.nextCursorTime,
          countsByDate: scheduleResult.countsByDate,
        });
      }
      logger?.info("campaigns", "Campaign resumed", {
        operation: "resume_campaign",
        campaign_id: campaign.id,
        scheduledCount: scheduleResult.scheduledCount,
        failedValidationCount: scheduleResult.failedValidationCount,
        schedulingInBackground: scheduleResult.hasMore,
      });
      return {
        campaign: await hydrateCampaign(updated),
        scheduledCount: scheduleResult.scheduledCount,
        failedValidationCount: scheduleResult.failedValidationCount,
        schedulingInBackground: scheduleResult.hasMore,
      };
    },

    async cancelCampaign(campaignId: number) {
      const campaign = await repos.campaigns.findById(campaignId);
      if (!campaign) throw new NotFoundError("Campaign not found");
      if (["COMPLETED", "CANCELLED"].includes(campaign.status)) {
        throw new ValidationError(`Campaign is already ${campaign.status}`);
      }
      await repos.campaigns.setStatus(campaign.id, "CANCELLED");
      await repos.campaigns.cancelPendingForCampaign(campaign.id);
      logger?.info("campaigns", "Campaign cancelled", {
        operation: "cancel_campaign",
        campaign_id: campaign.id,
      });
      return hydrateCampaign((await repos.campaigns.findById(campaign.id))!);
    },

    async cancelCampaignContact(campaignId: number, contactId: number) {
      await repos.campaigns.cancelContact(campaignId, contactId);
      return { cancelled: true };
    },

    async duplicateCampaign(campaignId: number) {
      const src = await repos.campaigns.findById(campaignId);
      if (!src) throw new NotFoundError("Campaign not found");
      const [accounts, contactIds, srcAttachment] = await Promise.all([
        repos.campaigns.getAccounts(src.id),
        repos.campaigns.getContactIds(src.id),
        repos.campaigns.getAttachment(src.id),
      ]);
      const duplicated = await this.createCampaign({
        name: `${src.name} (Copy)`,
        description: src.description,
        subject_template: src.subjectTemplate,
        body_template: src.bodyTemplate,
        timezone: src.timezone,
        start_date: src.startDate,
        start_time: src.startTime,
        end_time: src.endTime,
        days_of_week: src.daysOfWeek,
        daily_limit: src.dailyLimit,
        min_interval_seconds: src.minIntervalSeconds,
        max_interval_seconds: src.maxIntervalSeconds,
        open_tracking_enabled: src.openTrackingEnabled,
        account_ids: accounts.map((a) => a.id),
        contact_ids: contactIds,
      });
      if (srcAttachment) {
        await repos.campaigns.setAttachment(duplicated.id, srcAttachment);
        return (await this.getCampaignById(duplicated.id))!;
      }
      return duplicated;
    },

    async setCampaignAttachment(
      campaignId: number,
      attachment: CampaignAttachmentData,
    ) {
      const existing = await repos.campaigns.findById(campaignId);
      if (!existing) throw new NotFoundError("Campaign not found");
      const updated = await repos.campaigns.setAttachment(
        campaignId,
        attachment,
      );
      logger?.info("campaigns", "Attached PDF resume to campaign", {
        operation: "set_attachment",
        campaign_id: campaignId,
        filename: attachment.filename,
        size: attachment.data.length,
      });
      return hydrateCampaign(updated);
    },

    async removeCampaignAttachment(campaignId: number) {
      const existing = await repos.campaigns.findById(campaignId);
      if (!existing) throw new NotFoundError("Campaign not found");
      const updated = await repos.campaigns.clearAttachment(campaignId);
      logger?.info("campaigns", "Removed PDF resume from campaign", {
        operation: "remove_attachment",
        campaign_id: campaignId,
      });
      return hydrateCampaign(updated);
    },

    async getCampaignAttachment(campaignId: number) {
      const existing = await repos.campaigns.findById(campaignId);
      if (!existing) throw new NotFoundError("Campaign not found");
      return repos.campaigns.getAttachment(campaignId);
    },

    async deleteCampaign(campaignId: number) {
      const src = await repos.campaigns.findById(campaignId);
      if (!src) throw new NotFoundError("Campaign not found");
      if (src.status === "RUNNING") {
        throw new ValidationError(
          "Pause or cancel a running campaign before deleting it",
        );
      }
      await repos.campaigns.delete(src.id);
      logger?.info("campaigns", "Deleted campaign", {
        operation: "delete_campaign",
        campaign_id: src.id,
      });
      return { deleted: true };
    },

    async getCampaignContacts(
      campaignId: number,
      options?: {
        limit?: number;
        offset?: number;
        page?: number;
        search?: string;
        status?: string;
      },
    ) {
      const camp = await repos.campaigns.findById(campaignId);
      if (!camp) throw new NotFoundError("Campaign not found");
      const status = parseStatusFilter(options?.status, EMAIL_JOB_STATUSES, "contact");
      const statuses = status ? [status] : undefined;
      const search = options?.search?.trim() || undefined;
      const { limit, offset, page } = resolvePagination(options, 50, 500);

      const [contacts, contactsTotal] = await Promise.all([
        repos.campaigns.getContactsWithMessages(campaignId, {
          statuses,
          search,
          limit,
          offset,
        }),
        repos.campaigns.countContactsWithMessages(campaignId, {
          statuses,
          search,
        }),
      ]);
      const totalPages = Math.max(1, Math.ceil(contactsTotal / limit));
      const hasMore = offset + contacts.length < contactsTotal;

      return {
        contacts,
        contactsTotal,
        limit,
        offset,
        page,
        totalPages,
        hasMore,
      };
    },

    async getCampaignDetails(
      campaignId: number,
      options?: {
        limit?: number;
        offset?: number;
        page?: number;
        search?: string;
        status?: string;
      },
    ) {
      const campaign = await this.getCampaignById(campaignId);
      if (!campaign) return null;
      const status = parseStatusFilter(options?.status, EMAIL_JOB_STATUSES, "contact");
      const statuses = status ? [status] : undefined;
      const search = options?.search?.trim() || undefined;
      const hasFilters = Boolean(statuses || search);
      const { limit: pageLimit, offset: pageOffset, page } = resolvePagination(
        options,
        50,
        500,
      );

      const [contacts, filteredTotal, errors, replies, rawEvents] = await Promise.all([
        repos.campaigns.getContactsWithMessages(campaign.id, {
          statuses,
          search,
          limit: pageLimit,
          offset: pageOffset,
        }),
        hasFilters
          ? repos.campaigns.countContactsWithMessages(campaign.id, {
              statuses,
              search,
            })
          : Promise.resolve(campaign.stats.total_contacts),
        repos.campaigns.getContactsWithMessages(campaign.id, {
          statuses: ["FAILED", "BOUNCED"],
          limit: 200,
        }),
        repos.campaigns.getContactsWithMessages(campaign.id, {
          statuses: ["REPLIED"],
          limit: 200,
        }),
        repos.campaigns.getEvents(campaign.id, 200),
      ]);
      const events = rawEvents.map((e) => ({
        id: e.id,
        email_message_id: e.emailMessageId,
        campaign_id: e.campaignId,
        contact_id: e.contactId,
        email_account_id: e.emailAccountId,
        event_type: e.eventType,
        details: JSON.stringify(e.details),
        created_at: e.createdAt.toISOString(),
        contact_email: e.contact_email,
        contact_name: e.contact_name,
      }));
      const totalPages = Math.max(1, Math.ceil(filteredTotal / pageLimit));
      const hasMore = pageOffset + contacts.length < filteredTotal;

      return {
        campaign,
        contacts,
        contactsTotal: filteredTotal,
        limit: pageLimit,
        offset: pageOffset,
        page,
        totalPages,
        hasMore,
        events,
        errors,
        replies,
      };
    },

    async getCampaignMessages(campaignId: number) {
      const camp = await repos.campaigns.findById(campaignId);
      if (!camp) throw new NotFoundError("Campaign not found");
      return repos.messages.findByCampaign(campaignId);
    },

    async getCampaignEvents(campaignId: number) {
      const camp = await repos.campaigns.findById(campaignId);
      if (!camp) throw new NotFoundError("Campaign not found");
      return repos.campaigns.getEvents(campaignId, 500);
    },

    async getCampaignAnalytics(campaignId: number) {
      const camp = await repos.campaigns.findById(campaignId);
      if (!camp) throw new NotFoundError("Campaign not found");
      return repos.campaigns.getStats(campaignId);
    },

    async getDashboardOverview() {
      const campaigns = await this.listCampaigns();
      const totals = campaigns.reduce(
        (acc, c) => {
          acc.contacts += c.stats.total_contacts;
          acc.queued += c.stats.queued;
          acc.scheduled += c.stats.scheduled;
          acc.sent += c.stats.sent;
          acc.failed += c.stats.failed;
          acc.bounced += c.stats.bounced;
          acc.open_detected += c.stats.open_detected;
          acc.replies += c.stats.replies;
          return acc;
        },
        {
          contacts: 0,
          queued: 0,
          scheduled: 0,
          sent: 0,
          failed: 0,
          bounced: 0,
          open_detected: 0,
          replies: 0,
        },
      );
      const [uniqueContacts, allAccounts, killSwitchActive] = await Promise.all([
        repos.contacts.countContacts(),
        repos.accounts.findAll(),
        repos.system.isKillSwitchActive(),
      ]);
      return {
        totals,
        uniqueContacts,
        activeAccounts: allAccounts.filter((a) => a.status === "ACTIVE").length,
        killSwitchActive,
        campaigns,
      };
    },
  };
}

export type CampaignService = ReturnType<typeof createCampaignService>;
