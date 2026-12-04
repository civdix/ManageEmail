import type {
  BlockedContactRecord,
  CampaignAttachmentData,
  CampaignContactRecord,
  CampaignRecord,
  ContactRecord,
  EmailAccountRecord,
  EmailEventRecord,
  EmailJobStatus,
  EmailMessageRecord,
  SystemLogRecord,
} from "../types/domain.js";
import { assertEmailTransition } from "../models/emailStateMachine.js";
import {
  extractEmailDomain,
  normalizeDomainFilter,
  normalizePrimaryEmail,
} from "../utils/email.js";
import { NotFoundError } from "../utils/errors.js";
import type {
  CampaignContactDetailRow,
  CampaignContactFilters,
  CampaignListFilters,
  CampaignStats,
  ContactListRow,
  DueJobCandidate,
  IAccountRepository,
  IBlocklistRepository,
  ICampaignRepository,
  IContactRepository,
  IMessageRepository,
  IRepositoryBundle,
  ISystemRepository,
  ReplyPollCandidate,
} from "./interfaces.js";

/**
 * In-memory implementation of IRepositoryBundle enforcing the exact same state machine,
 * unique constraints, and transactional invariants as PrismaRepository for Vitest tests
 * when a live PostgreSQL server is not available.
 */
export function createInMemoryRepositories(): IRepositoryBundle & {
  _state: {
    contacts: Map<number, ContactRecord>;
    accounts: Map<number, EmailAccountRecord>;
    campaigns: Map<number, CampaignRecord>;
    campaignAttachments: Map<number, CampaignAttachmentData>;
    campaignAccounts: Array<{ campaignId: number; emailAccountId: number }>;
    campaignContacts: Map<number, CampaignContactRecord>;
    messages: Map<number, EmailMessageRecord>;
    events: EmailEventRecord[];
    blocklist: Map<number, BlockedContactRecord>;
    settings: Map<string, string>;
    logs: SystemLogRecord[];
  };
} {
  let seq = 1;
  const nextId = () => seq++;

  const state = {
    contacts: new Map<number, ContactRecord>(),
    accounts: new Map<number, EmailAccountRecord>(),
    campaigns: new Map<number, CampaignRecord>(),
    campaignAttachments: new Map<number, CampaignAttachmentData>(),
    campaignAccounts: [] as Array<{ campaignId: number; emailAccountId: number }>,
    campaignContacts: new Map<number, CampaignContactRecord>(),
    messages: new Map<number, EmailMessageRecord>(),
    events: [] as EmailEventRecord[],
    blocklist: new Map<number, BlockedContactRecord>(),
    settings: new Map<string, string>([["global_kill_switch", "false"]]),
    logs: [] as SystemLogRecord[],
  };

  function matchesContactBase(
    c: ContactRecord,
    filters?: { search?: string; domain?: string; excludeCampaignId?: number },
  ): boolean {
    const q = (filters?.search || "").trim().toLowerCase();
    if (
      q &&
      !c.name.toLowerCase().includes(q) &&
      !c.email.toLowerCase().includes(q) &&
      !c.company.toLowerCase().includes(q) &&
      !c.role.toLowerCase().includes(q)
    ) {
      return false;
    }
    const domainClean = normalizeDomainFilter(filters?.domain);
    if (domainClean && extractEmailDomain(c.email) !== domainClean) {
      return false;
    }
    if (filters?.excludeCampaignId) {
      const inCamp = Array.from(state.campaignContacts.values()).some(
        (cc) =>
          cc.campaignId === filters.excludeCampaignId && cc.contactId === c.id,
      );
      if (inCamp) return false;
    }
    return true;
  }

  const contacts: IContactRepository = {
    async findAll(filters) {
      const out: ContactListRow[] = [];
      for (const c of state.contacts.values()) {
        if (!matchesContactBase(c, filters)) continue;
        const ccs = Array.from(state.campaignContacts.values()).filter((cc) => {
          if (cc.contactId !== c.id) return false;
          if (filters.campaignId && cc.campaignId !== filters.campaignId)
            return false;
          if (
            filters.status &&
            filters.status !== "ALL" &&
            cc.status !== filters.status.toUpperCase()
          )
            return false;
          return true;
        });
        if (ccs.length === 0) {
          if (filters.campaignId || (filters.status && filters.status !== "ALL"))
            continue;
          out.push({
            ...c,
            campaign_contact_id: null,
            campaign_id: null,
            campaign_name: null,
            campaign_status: null,
            scheduled_at: null,
            sent_at: null,
            replied_at: null,
            failed_at: null,
            error_message: null,
            email_message_id: null,
            opened_at: null,
            last_opened_at: null,
            open_count: 0,
            bounced_at: null,
            provider_thread_id: null,
            provider_message_id: null,
            reply_snippet: null,
          });
        } else {
          for (const cc of ccs) {
            const camp = state.campaigns.get(cc.campaignId);
            const em = Array.from(state.messages.values()).find(
              (m) => m.campaignContactId === cc.id,
            );
            out.push({
              ...c,
              campaign_contact_id: cc.id,
              campaign_id: cc.campaignId,
              campaign_name: camp?.name || null,
              campaign_status: cc.status,
              scheduled_at: cc.scheduledAt?.toISOString() ?? null,
              sent_at: cc.sentAt?.toISOString() ?? null,
              replied_at: cc.repliedAt?.toISOString() ?? null,
              failed_at: cc.failedAt?.toISOString() ?? null,
              error_message: cc.errorMessage,
              email_message_id: em?.id ?? null,
              opened_at: em?.openedAt?.toISOString() ?? null,
              last_opened_at: em?.lastOpenedAt?.toISOString() ?? null,
              open_count: em?.openCount ?? 0,
              bounced_at: em?.bouncedAt?.toISOString() ?? null,
              provider_thread_id: em?.providerThreadId ?? null,
              provider_message_id: em?.providerMessageId ?? null,
              reply_snippet: em?.replySnippet ?? null,
            });
          }
        }
      }
      return out.slice(filters.offset || 0, (filters.offset || 0) + (filters.limit || 200));
    },

    async findUnique(searchOrFilters = "") {
      const filters =
        typeof searchOrFilters === "string"
          ? { search: searchOrFilters }
          : searchOrFilters || {};
      const limit = Math.min(2000, Math.max(1, Number(filters.limit) || 500));
      const offset = Math.max(0, Number(filters.offset) || 0);
      return Array.from(state.contacts.values())
        .filter((c) => matchesContactBase(c, filters))
        .sort((a, b) => b.id - a.id)
        .slice(offset, offset + limit);
    },

    async countContacts(filters) {
      let total = 0;
      for (const c of state.contacts.values()) {
        if (!matchesContactBase(c, filters)) continue;
        if (
          filters?.campaignId ||
          (filters?.status && filters.status !== "ALL")
        ) {
          const hasMatchingCc = Array.from(state.campaignContacts.values()).some(
            (cc) =>
              cc.contactId === c.id &&
              (!filters.campaignId || cc.campaignId === filters.campaignId) &&
              (!filters.status ||
                filters.status === "ALL" ||
                cc.status === filters.status.toUpperCase()),
          );
          if (!hasMatchingCc) continue;
        }
        total += 1;
      }
      return total;
    },

    async listDomainStats() {
      const counts = new Map<string, number>();
      for (const c of state.contacts.values()) {
        const domain = extractEmailDomain(c.email);
        if (!domain) continue;
        counts.set(domain, (counts.get(domain) || 0) + 1);
      }
      return Array.from(counts.entries())
        .map(([domain, count]) => ({ domain, count }))
        .sort((a, b) => b.count - a.count || a.domain.localeCompare(b.domain))
        .slice(0, 300);
    },

    async findById(id) {
      return state.contacts.get(id) || null;
    },

    async listAllEmails() {
      return Array.from(state.contacts.values()).map((c) => c.email);
    },

    async createOrUpdate(input) {
      const now = new Date();
      const existing = Array.from(state.contacts.values()).find(
        (c) => c.email === input.email,
      );
      if (existing) {
        const updated: ContactRecord = {
          ...existing,
          name: input.name,
          company: input.company,
          role: input.role,
          jobUrl: input.jobUrl,
          linkedinUrl: input.linkedinUrl,
          updatedAt: now,
        };
        state.contacts.set(existing.id, updated);
        return updated;
      }
      const created: ContactRecord = {
        id: nextId(),
        name: input.name,
        email: input.email,
        company: input.company,
        role: input.role,
        jobUrl: input.jobUrl,
        linkedinUrl: input.linkedinUrl,
        source: input.source,
        customFields: input.customFields || {},
        createdAt: now,
        updatedAt: now,
      };
      state.contacts.set(created.id, created);
      return created;
    },

    async upsertManyFromCsv(items) {
      let inserted = 0;
      let updated = 0;
      const importedContactIds: number[] = [];
      for (const item of items) {
        const prev = Array.from(state.contacts.values()).find(
          (c) => c.email === item.email,
        );
        const rec = await contacts.createOrUpdate({
          name: item.name,
          email: item.email,
          company: item.company,
          role: item.role,
          jobUrl: item.job_url,
          linkedinUrl: item.linkedin_url,
          source: "csv",
          customFields: item.raw,
        });
        importedContactIds.push(rec.id);
        if (prev) updated += 1;
        else inserted += 1;
      }
      return { inserted, updated, importedContactIds };
    },
  };

  const accounts: IAccountRepository = {
    async findAll() {
      return Array.from(state.accounts.values()).sort((a, b) => a.id - b.id);
    },
    async findById(id) {
      return state.accounts.get(id) || null;
    },
    async findEligibleForCampaign(campaignId, now) {
      const ids = new Set(
        state.campaignAccounts
          .filter((ca) => ca.campaignId === campaignId)
          .map((ca) => ca.emailAccountId),
      );
      return Array.from(state.accounts.values()).filter(
        (a) =>
          ids.has(a.id) &&
          a.status === "ACTIVE" &&
          (!a.cooldownUntil || a.cooldownUntil.getTime() <= now.getTime()),
      );
    },
    async upsertOAuth(input) {
      const now = new Date();
      const existing = Array.from(state.accounts.values()).find(
        (a) => a.email === input.email,
      );
      if (existing) {
        const updated: EmailAccountRecord = {
          ...existing,
          displayName: input.displayName || existing.displayName,
          encryptedCredentials: input.encryptedCredentials,
          status: "ACTIVE",
          authStatus: "CONNECTED",
          consecutiveFailures: 0,
          cooldownUntil: null,
          lastError: null,
          updatedAt: now,
        };
        state.accounts.set(existing.id, updated);
        return { account: updated, isNew: false };
      }
      const created: EmailAccountRecord = {
        id: nextId(),
        email: input.email,
        displayName: input.displayName,
        provider: "gmail",
        authType: "oauth2",
        encryptedCredentials: input.encryptedCredentials,
        dailyLimit: input.dailyLimit,
        sentToday: 0,
        sentTodayDate: input.todayKey,
        lastSentAt: null,
        status: "ACTIVE",
        authStatus: "CONNECTED",
        consecutiveFailures: 0,
        cooldownUntil: null,
        lastError: null,
        lastReplySyncAt: null,
        createdAt: now,
        updatedAt: now,
      };
      state.accounts.set(created.id, created);
      return { account: created, isNew: true };
    },
    async updateSettings(id, data) {
      const existing = state.accounts.get(id);
      if (!existing) throw new NotFoundError("Email account not found");
      const updated: EmailAccountRecord = {
        ...existing,
        ...(data.dailyLimit !== undefined ? { dailyLimit: data.dailyLimit } : {}),
        ...(data.displayName !== undefined
          ? { displayName: data.displayName }
          : {}),
        updatedAt: new Date(),
      };
      state.accounts.set(id, updated);
      return updated;
    },
    async updateCredentials(id, encryptedCredentials, authStatus) {
      const existing = state.accounts.get(id);
      if (!existing) return;
      state.accounts.set(id, {
        ...existing,
        encryptedCredentials,
        authStatus,
        updatedAt: new Date(),
      });
    },
    async updateStatus(id, data) {
      const existing = state.accounts.get(id);
      if (!existing) throw new NotFoundError("Email account not found");
      const definedPatch = Object.fromEntries(
        Object.entries(data).filter(([, v]) => v !== undefined),
      );
      const updated: EmailAccountRecord = {
        ...existing,
        ...definedPatch,
        updatedAt: new Date(),
      };
      state.accounts.set(id, updated);
      return updated;
    },
    async recordSent(id, sentToday, sentTodayDate, sentAt) {
      const existing = state.accounts.get(id);
      if (!existing) return;
      state.accounts.set(id, {
        ...existing,
        sentToday,
        sentTodayDate,
        lastSentAt: sentAt,
        consecutiveFailures: 0,
        cooldownUntil: null,
        lastError: null,
        updatedAt: new Date(),
      });
    },
    async remove(id) {
      if (!state.accounts.delete(id)) {
        throw new NotFoundError("Email account not found");
      }
      state.campaignAccounts = state.campaignAccounts.filter(
        (ca) => ca.emailAccountId !== id,
      );
    },
  };

  function filterCampaigns(
    options?: Omit<CampaignListFilters, "limit" | "offset">,
  ): CampaignRecord[] {
    const q = options?.search?.trim().toLowerCase() || "";
    return Array.from(state.campaigns.values())
      .filter((c) => {
        if (options?.status && c.status !== options.status) return false;
        if (
          q &&
          !c.name.toLowerCase().includes(q) &&
          !c.description.toLowerCase().includes(q)
        ) {
          return false;
        }
        return true;
      })
      .sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime() || b.id - a.id);
  }

  function filterCampaignContacts(
    campaignId: number,
    options?: Omit<CampaignContactFilters, "limit" | "offset">,
  ): CampaignContactRecord[] {
    const searchLower = options?.search?.trim().toLowerCase() || "";
    return Array.from(state.campaignContacts.values()).filter((cc) => {
      if (cc.campaignId !== campaignId) return false;
      if (options?.statuses?.length && !options.statuses.includes(cc.status)) {
        return false;
      }
      if (searchLower) {
        const c = state.contacts.get(cc.contactId);
        if (
          !c ||
          (!c.name.toLowerCase().includes(searchLower) &&
            !c.email.toLowerCase().includes(searchLower) &&
            !c.company.toLowerCase().includes(searchLower) &&
            !c.role.toLowerCase().includes(searchLower))
        ) {
          return false;
        }
      }
      return true;
    });
  }

  const campaigns: ICampaignRepository = {
    async findAll(options) {
      const rows = filterCampaigns(options);
      const offset = Math.max(0, options?.offset ?? 0);
      if (options?.limit !== undefined) {
        return rows.slice(offset, offset + Math.max(0, options.limit));
      }
      return offset > 0 ? rows.slice(offset) : rows;
    },
    async count(options) {
      return filterCampaigns(options).length;
    },
    async findById(id) {
      return state.campaigns.get(id) || null;
    },
    async findRunningIds() {
      return Array.from(state.campaigns.values())
        .filter((c) => c.status === "RUNNING")
        .map((c) => c.id);
    },
    async create(input) {
      const now = new Date();
      const created: CampaignRecord = {
        id: nextId(),
        name: input.name,
        description: input.description,
        subjectTemplate: input.subjectTemplate,
        bodyTemplate: input.bodyTemplate,
        status: "DRAFT",
        timezone: input.timezone,
        startDate: input.startDate,
        startTime: input.startTime,
        endTime: input.endTime,
        daysOfWeek: input.daysOfWeek,
        dailyLimit: input.dailyLimit,
        minIntervalSeconds: input.minIntervalSeconds,
        maxIntervalSeconds: input.maxIntervalSeconds,
        openTrackingEnabled: input.openTrackingEnabled,
        attachmentName: null,
        attachmentMime: null,
        attachmentSize: 0,
        lastError: null,
        createdAt: now,
        updatedAt: now,
      };
      state.campaigns.set(created.id, created);
      for (const accId of input.accountIds || []) {
        if (state.accounts.has(accId)) {
          state.campaignAccounts.push({
            campaignId: created.id,
            emailAccountId: accId,
          });
        }
      }
      if (input.contactIds?.length) {
        await campaigns.addContacts(created.id, input.contactIds);
      }
      return created;
    },
    async update(id, input) {
      const existing = state.campaigns.get(id);
      if (!existing) throw new NotFoundError("Campaign not found");
      const definedPatch = Object.fromEntries(
        Object.entries(input).filter(([, v]) => v !== undefined),
      );
      const updated: CampaignRecord = {
        ...existing,
        ...definedPatch,
        updatedAt: new Date(),
      };
      state.campaigns.set(id, updated);
      if (input.accountIds !== undefined) {
        state.campaignAccounts = state.campaignAccounts.filter(
          (ca) => ca.campaignId !== id,
        );
        for (const accId of input.accountIds) {
          if (state.accounts.has(accId)) {
            state.campaignAccounts.push({
              campaignId: id,
              emailAccountId: accId,
            });
          }
        }
      }
      return updated;
    },
    async delete(id) {
      state.campaigns.delete(id);
      for (const [k, v] of state.campaignContacts.entries()) {
        if (v.campaignId === id) state.campaignContacts.delete(k);
      }
      for (const [k, v] of state.messages.entries()) {
        if (v.campaignId === id) state.messages.delete(k);
      }
    },
    async getAccounts(campaignId) {
      const ids = new Set(
        state.campaignAccounts
          .filter((ca) => ca.campaignId === campaignId)
          .map((ca) => ca.emailAccountId),
      );
      return Array.from(state.accounts.values()).filter((a) => ids.has(a.id));
    },
    async getStats(campaignId): Promise<CampaignStats> {
      const rows = Array.from(state.campaignContacts.values()).filter(
        (cc) => cc.campaignId === campaignId,
      );
      let queued = 0;
      let scheduled = 0;
      let sending = 0;
      let sent = 0;
      let failed = 0;
      let bounced = 0;
      let cancelled = 0;
      let replies = 0;
      let openDetected = 0;
      for (const r of rows) {
        if (r.status === "QUEUED") queued += 1;
        else if (r.status === "SCHEDULED") scheduled += 1;
        else if (r.status === "SENDING") sending += 1;
        else if (["SENT", "OPENED", "REPLIED"].includes(r.status)) sent += 1;
        else if (r.status === "FAILED") failed += 1;
        else if (r.status === "BOUNCED") bounced += 1;
        else if (r.status === "CANCELLED") cancelled += 1;
        if (r.status === "REPLIED") replies += 1;
        const msg = Array.from(state.messages.values()).find(
          (m) => m.campaignContactId === r.id,
        );
        if (msg?.openedAt) openDetected += 1;
      }
      const total = rows.length;
      const remaining = Math.max(0, total - sent - failed - bounced - cancelled);
      return {
        total_contacts: total,
        queued,
        scheduled,
        sending,
        sent,
        remaining,
        failed,
        bounced,
        cancelled,
        open_detected: openDetected,
        replies,
      };
    },
    async getStatsMap(campaignIds): Promise<Map<number, CampaignStats>> {
      const map = new Map<number, CampaignStats>();
      for (const id of campaignIds) {
        map.set(id, await campaigns.getStats(id));
      }
      return map;
    },
    async getContactCount(campaignId) {
      return Array.from(state.campaignContacts.values()).filter(
        (cc) => cc.campaignId === campaignId,
      ).length;
    },
    async getFirstContact(campaignId) {
      const cc = Array.from(state.campaignContacts.values()).find(
        (x) => x.campaignId === campaignId,
      );
      return cc ? state.contacts.get(cc.contactId) || null : null;
    },
    async getPendingContactsForScheduling(campaignId, options) {
      const rows = Array.from(state.campaignContacts.values())
        .filter(
          (cc) =>
            cc.campaignId === campaignId &&
            ["QUEUED", "SCHEDULED"].includes(cc.status) &&
            (!options?.afterId || cc.id > options.afterId),
        )
        .sort((a, b) => a.id - b.id);
      const sliced =
        options?.limit !== undefined ? rows.slice(0, options.limit) : rows;
      return sliced.map((cc) => ({
        campaignContact: cc,
        contact: state.contacts.get(cc.contactId)!,
      }));
    },
    async getScheduledOrSentTimestamps(campaignId) {
      return Array.from(state.campaignContacts.values())
        .filter(
          (cc) =>
            cc.campaignId === campaignId &&
            ["SENT", "OPENED", "REPLIED", "SENDING"].includes(cc.status),
        )
        .map((cc) => cc.sentAt || cc.scheduledAt)
        .filter((d): d is Date => Boolean(d));
    },
    async addContacts(campaignId, contactIds) {
      let added = 0;
      const now = new Date();
      const blockedEmails = await blocklist.listBlockedEmails();
      for (const contactId of contactIds) {
        const c = state.contacts.get(contactId);
        if (!c) continue;
        if (blockedEmails.has(normalizePrimaryEmail(c.email))) continue;
        const dup = Array.from(state.campaignContacts.values()).find(
          (cc) => cc.campaignId === campaignId && cc.contactId === contactId,
        );
        if (dup) continue;
        const cc: CampaignContactRecord = {
          id: nextId(),
          campaignId,
          contactId,
          status: "QUEUED",
          scheduledAt: null,
          sentAt: null,
          failedAt: null,
          repliedAt: null,
          errorMessage: null,
          createdAt: now,
          updatedAt: now,
        };
        state.campaignContacts.set(cc.id, cc);
        state.events.push({
          id: nextId(),
          emailMessageId: null,
          campaignId,
          contactId,
          emailAccountId: null,
          eventType: "queued",
          details: {},
          createdAt: now,
        });
        added += 1;
      }
      return added;
    },
    async addMatchingContacts(campaignId, filters) {
      const blockedEmails = await blocklist.listBlockedEmails();
      let blockedSkipped = 0;
      const eligibleIds: number[] = [];
      for (const c of state.contacts.values()) {
        if (!matchesContactBase(c, filters)) continue;
        if (blockedEmails.has(normalizePrimaryEmail(c.email))) {
          blockedSkipped += 1;
          continue;
        }
        eligibleIds.push(c.id);
      }
      const added = await campaigns.addContacts(campaignId, eligibleIds);
      return { added, blockedSkipped };
    },
    async getContactsWithMessages(campaignId, options) {
      const rows = filterCampaignContacts(campaignId, options).map(
        (cc): CampaignContactDetailRow => {
          const contact = state.contacts.get(cc.contactId)!;
          const em = Array.from(state.messages.values()).find(
            (m) => m.campaignContactId === cc.id,
          );
          const acc = em?.emailAccountId
            ? state.accounts.get(em.emailAccountId)
            : null;
          return {
            ...contact,
            campaign_contact_id: cc.id,
            campaign_status: cc.status,
            scheduled_at: cc.scheduledAt?.toISOString() ?? null,
            sent_at: cc.sentAt?.toISOString() ?? null,
            failed_at: cc.failedAt?.toISOString() ?? null,
            replied_at: cc.repliedAt?.toISOString() ?? null,
            error_message: cc.errorMessage,
            email_message_id: em?.id ?? null,
            rendered_subject: em?.subject ?? null,
            rendered_body: em?.body ?? null,
            provider_message_id: em?.providerMessageId ?? null,
            provider_thread_id: em?.providerThreadId ?? null,
            opened_at: em?.openedAt?.toISOString() ?? null,
            last_opened_at: em?.lastOpenedAt?.toISOString() ?? null,
            open_count: em?.openCount ?? 0,
            bounced_at: em?.bouncedAt?.toISOString() ?? null,
            reply_snippet: em?.replySnippet ?? null,
            is_dry_run: em?.isDryRun ? 1 : 0,
            sent_from_email: acc?.email ?? null,
          };
        },
      );
      const offset = Math.max(0, options?.offset ?? 0);
      if (options?.limit !== undefined) {
        return rows.slice(offset, offset + Math.max(0, options.limit));
      }
      return offset > 0 ? rows.slice(offset) : rows;
    },
    async countContactsWithMessages(campaignId, options) {
      return filterCampaignContacts(campaignId, options).length;
    },
    async getContactIds(campaignId) {
      return Array.from(state.campaignContacts.values())
        .filter((cc) => cc.campaignId === campaignId)
        .map((cc) => cc.contactId);
    },
    async getEvents(campaignId, limit = 200) {
      return state.events
        .filter((e) => e.campaignId === campaignId)
        .sort((a, b) => b.id - a.id)
        .slice(0, limit)
        .map((e) => {
          const c = e.contactId ? state.contacts.get(e.contactId) : null;
          return {
            ...e,
            contact_email: c?.email || null,
            contact_name: c?.name || null,
          };
        });
    },
    async setStatus(campaignId, status) {
      const existing = state.campaigns.get(campaignId);
      if (!existing) throw new NotFoundError("Campaign not found");
      const updated = { ...existing, status, updatedAt: new Date() };
      state.campaigns.set(campaignId, updated);
      return updated;
    },
    async pauseAllActive() {
      let count = 0;
      for (const [id, c] of state.campaigns.entries()) {
        if (["RUNNING", "SCHEDULED"].includes(c.status)) {
          state.campaigns.set(id, { ...c, status: "PAUSED", updatedAt: new Date() });
          count += 1;
        }
      }
      return count;
    },
    async cancelPendingForCampaign(campaignId) {
      let count = 0;
      const now = new Date();
      for (const [id, cc] of state.campaignContacts.entries()) {
        if (cc.campaignId === campaignId && ["QUEUED", "SCHEDULED"].includes(cc.status)) {
          state.campaignContacts.set(id, { ...cc, status: "CANCELLED", updatedAt: now });
        }
      }
      for (const [id, m] of state.messages.entries()) {
        if (m.campaignId === campaignId && ["QUEUED", "SCHEDULED"].includes(m.status)) {
          state.messages.set(id, { ...m, status: "CANCELLED", updatedAt: now });
          state.events.push({
            id: nextId(),
            emailMessageId: m.id,
            campaignId,
            contactId: m.contactId,
            emailAccountId: null,
            eventType: "cancelled",
            details: { reason: "campaign_cancelled" },
            createdAt: now,
          });
          count += 1;
        }
      }
      return count;
    },
    async cancelContact(campaignId, contactId) {
      const cc = Array.from(state.campaignContacts.values()).find(
        (x) => x.campaignId === campaignId && x.contactId === contactId,
      );
      if (!cc) throw new NotFoundError("Campaign contact not found");
      assertEmailTransition(cc.status, "CANCELLED");
      const now = new Date();
      state.campaignContacts.set(cc.id, { ...cc, status: "CANCELLED", updatedAt: now });
      const msg = Array.from(state.messages.values()).find(
        (m) => m.campaignContactId === cc.id,
      );
      if (msg) {
        assertEmailTransition(msg.status, "CANCELLED");
        state.messages.set(msg.id, { ...msg, status: "CANCELLED", updatedAt: now });
      }
      state.events.push({
        id: nextId(),
        emailMessageId: msg?.id ?? null,
        campaignId,
        contactId,
        emailAccountId: null,
        eventType: "cancelled",
        details: { reason: "contact_cancelled" },
        createdAt: now,
      });
    },
    async completeIfNoPending(campaignId) {
      const pending = Array.from(state.campaignContacts.values()).filter(
        (cc) =>
          cc.campaignId === campaignId &&
          ["QUEUED", "SCHEDULED", "SENDING"].includes(cc.status),
      ).length;
      if (pending === 0) {
        const c = state.campaigns.get(campaignId);
        if (c && c.status === "RUNNING") {
          state.campaigns.set(campaignId, {
            ...c,
            status: "COMPLETED",
            updatedAt: new Date(),
          });
          return true;
        }
      }
      return false;
    },
    async setAttachment(campaignId, attachment) {
      const existing = state.campaigns.get(campaignId);
      if (!existing) throw new NotFoundError("Campaign not found");
      state.campaignAttachments.set(campaignId, attachment);
      const updated: CampaignRecord = {
        ...existing,
        attachmentName: attachment.filename,
        attachmentMime: attachment.contentType,
        attachmentSize: attachment.data.length,
        updatedAt: new Date(),
      };
      state.campaigns.set(campaignId, updated);
      return updated;
    },
    async clearAttachment(campaignId) {
      const existing = state.campaigns.get(campaignId);
      if (!existing) throw new NotFoundError("Campaign not found");
      state.campaignAttachments.delete(campaignId);
      const updated: CampaignRecord = {
        ...existing,
        attachmentName: null,
        attachmentMime: null,
        attachmentSize: 0,
        updatedAt: new Date(),
      };
      state.campaigns.set(campaignId, updated);
      return updated;
    },
    async getAttachment(campaignId) {
      return state.campaignAttachments.get(campaignId) || null;
    },
  };

  const messages: IMessageRepository = {
    async findById(id) {
      return state.messages.get(id) || null;
    },
    async findByCampaign(campaignId) {
      return Array.from(state.messages.values())
        .filter((m) => m.campaignId === campaignId)
        .sort((a, b) => a.id - b.id);
    },
    async findScheduledByContactIds(campaignId, contactIds) {
      const idSet = new Set(contactIds);
      return Array.from(state.messages.values())
        .filter(
          (m) =>
            m.campaignId === campaignId &&
            idSet.has(m.contactId) &&
            m.status === "SCHEDULED" &&
            !m.providerMessageId,
        )
        .sort((a, b) => a.id - b.id);
    },
    async findNextDueScheduled(now): Promise<DueJobCandidate | null> {
      const due = Array.from(state.messages.values())
        .filter((m) => {
          if (m.status !== "SCHEDULED" || m.providerMessageId) return false;
          if (!m.scheduledAt || m.scheduledAt.getTime() > now.getTime()) return false;
          if (m.nextRetryAt && m.nextRetryAt.getTime() > now.getTime()) return false;
          const camp = state.campaigns.get(m.campaignId);
          const cc = state.campaignContacts.get(m.campaignContactId);
          return camp?.status === "RUNNING" && cc?.status === "SCHEDULED";
        })
        .sort(
          (a, b) =>
            (a.scheduledAt?.getTime() || 0) - (b.scheduledAt?.getTime() || 0) ||
            a.id - b.id,
        )[0];

      if (!due) return null;
      return {
        message: due,
        contact: state.contacts.get(due.contactId)!,
        campaign: state.campaigns.get(due.campaignId)!,
        campaignContact: state.campaignContacts.get(due.campaignContactId)!,
      };
    },
    async findStuckSending(cutoff) {
      return Array.from(state.messages.values()).filter(
        (m) => m.status === "SENDING" && m.updatedAt.getTime() <= cutoff.getTime(),
      );
    },
    async findThreadsToPollReplies(limit): Promise<ReplyPollCandidate[]> {
      return Array.from(state.messages.values())
        .filter((m) => {
          if (m.isDryRun || !m.providerThreadId) return false;
          if (!["SENT", "OPENED"].includes(m.status)) return false;
          const acc = m.emailAccountId ? state.accounts.get(m.emailAccountId) : null;
          return acc && ["ACTIVE", "PAUSED", "RATE_LIMITED"].includes(acc.status);
        })
        .slice(0, limit)
        .map((m) => {
          const acc = state.accounts.get(m.emailAccountId!)!;
          return {
            message: m,
            accountEmail: acc.email,
            accountStatus: acc.status,
          };
        });
    },
    async countSentForCampaignSince(campaignId) {
      return Array.from(state.messages.values())
        .filter(
          (m) =>
            m.campaignId === campaignId &&
            ["SENT", "OPENED", "REPLIED", "BOUNCED"].includes(m.status) &&
            m.sentAt !== null,
        )
        .map((m) => m.sentAt!);
    },
    async applyScheduleResults(input) {
      let scheduledCount = 0;
      let failedValidationCount = 0;
      const now = new Date();
      for (const item of input.invalid) {
        const cc = state.campaignContacts.get(item.campaignContactId);
        if (cc) {
          state.campaignContacts.set(cc.id, {
            ...cc,
            status: "FAILED",
            failedAt: now,
            errorMessage: item.reason,
            updatedAt: now,
          });
        }
        state.events.push({
          id: nextId(),
          emailMessageId: null,
          campaignId: input.campaignId,
          contactId: item.contactId,
          emailAccountId: null,
          eventType: "failed",
          details: { reason: item.reason },
          createdAt: now,
        });
        failedValidationCount += 1;
      }
      for (const item of input.valid) {
        const sendKey = `campaign:${input.campaignId}:contact:${item.contactId}`;
        const existing = Array.from(state.messages.values()).find(
          (m) => m.sendKey === sendKey,
        );
        if (
          existing &&
          ["SENDING", "SENT", "OPENED", "BOUNCED", "REPLIED"].includes(
            existing.status,
          )
        ) {
          continue;
        }
        const cc = state.campaignContacts.get(item.campaignContactId)!;
        state.campaignContacts.set(cc.id, {
          ...cc,
          status: "SCHEDULED",
          scheduledAt: item.scheduledAt,
          errorMessage: null,
          updatedAt: now,
        });
        let msg: EmailMessageRecord;
        if (existing) {
          msg = {
            ...existing,
            subject: item.subject,
            body: item.body,
            scheduledAt: item.scheduledAt,
            status: "SCHEDULED",
            trackingId: existing.trackingId || item.trackingId,
            updatedAt: now,
          };
          state.messages.set(msg.id, msg);
        } else {
          msg = {
            id: nextId(),
            campaignId: input.campaignId,
            contactId: item.contactId,
            campaignContactId: item.campaignContactId,
            emailAccountId: null,
            sendKey,
            trackingId: item.trackingId,
            providerMessageId: null,
            providerThreadId: null,
            rfcMessageId: null,
            recipient: item.email,
            subject: item.subject,
            body: item.body,
            status: "SCHEDULED",
            attemptCount: 0,
            nextRetryAt: null,
            lockAcquiredAt: null,
            isDryRun: false,
            scheduledAt: item.scheduledAt,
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
            createdAt: now,
            updatedAt: now,
          };
          state.messages.set(msg.id, msg);
        }
        state.events.push({
          id: nextId(),
          emailMessageId: msg.id,
          campaignId: input.campaignId,
          contactId: item.contactId,
          emailAccountId: null,
          eventType: "scheduled",
          details: { scheduled_at: item.scheduledAt.toISOString() },
          createdAt: now,
        });
        scheduledCount += 1;
      }
      return { scheduledCount, failedValidationCount };
    },
    async claimForSending(input) {
      const camp = state.campaigns.get(input.campaignId);
      if (
        !camp ||
        camp.status !== "RUNNING" ||
        state.settings.get("global_kill_switch") === "true"
      ) {
        return false;
      }
      const msg = state.messages.get(input.messageId);
      if (!msg || msg.status !== "SCHEDULED" || msg.providerMessageId) {
        return false;
      }
      assertEmailTransition(msg.status, "SENDING");
      state.messages.set(msg.id, {
        ...msg,
        status: "SENDING",
        emailAccountId: input.accountId,
        rfcMessageId: input.rfcMessageId,
        subject: input.subject,
        body: input.body,
        attemptCount: msg.attemptCount + 1,
        lockAcquiredAt: input.now,
        updatedAt: input.now,
      });
      const cc = state.campaignContacts.get(input.campaignContactId)!;
      state.campaignContacts.set(cc.id, {
        ...cc,
        status: "SENDING",
        updatedAt: input.now,
      });
      state.events.push({
        id: nextId(),
        emailMessageId: msg.id,
        campaignId: input.campaignId,
        contactId: msg.contactId,
        emailAccountId: input.accountId,
        eventType: "sending",
        details: {},
        createdAt: input.now,
      });
      return true;
    },
    async markSent(input) {
      const msg = state.messages.get(input.messageId);
      if (!msg) return;
      assertEmailTransition(msg.status, "SENT");
      state.messages.set(msg.id, {
        ...msg,
        status: "SENT",
        providerMessageId: input.providerMessageId,
        providerThreadId: input.providerThreadId,
        rfcMessageId: input.rfcMessageId,
        isDryRun: input.isDryRun,
        sentAt: input.sentAt,
        lockAcquiredAt: null,
        errorMessage: null,
        updatedAt: input.sentAt,
      });
      const cc = state.campaignContacts.get(input.campaignContactId)!;
      state.campaignContacts.set(cc.id, {
        ...cc,
        status: "SENT",
        sentAt: input.sentAt,
        errorMessage: null,
        updatedAt: input.sentAt,
      });
      if (!input.recovered) {
        await accounts.recordSent(
          input.accountId,
          input.sentToday,
          input.sentTodayDate,
          input.sentAt,
        );
      }
      state.events.push({
        id: nextId(),
        emailMessageId: msg.id,
        campaignId: input.campaignId,
        contactId: input.contactId,
        emailAccountId: input.accountId,
        eventType: "sent",
        details: {
          provider_message_id: input.providerMessageId,
          provider_thread_id: input.providerThreadId,
          dry_run: input.isDryRun,
          ...(input.recovered ? { recovered: true } : {}),
        },
        createdAt: input.sentAt,
      });
    },
    async markRetry(input) {
      const now = new Date();
      const msg = state.messages.get(input.messageId)!;
      assertEmailTransition(msg.status, "SCHEDULED");
      state.messages.set(msg.id, {
        ...msg,
        status: "SCHEDULED",
        nextRetryAt: input.nextRetryAt,
        lockAcquiredAt: null,
        errorMessage: input.errorMessage,
        updatedAt: now,
      });
      const cc = state.campaignContacts.get(input.campaignContactId)!;
      state.campaignContacts.set(cc.id, {
        ...cc,
        status: "SCHEDULED",
        errorMessage: input.errorMessage,
        updatedAt: now,
      });
      state.events.push({
        id: nextId(),
        emailMessageId: msg.id,
        campaignId: input.campaignId,
        contactId: input.contactId,
        emailAccountId: input.accountId,
        eventType: "retry",
        details: {
          attempt: input.attemptCount,
          next_retry_at: input.nextRetryAt.toISOString(),
          error: input.errorMessage,
        },
        createdAt: now,
      });
    },
    async markFailed(input) {
      const now = new Date();
      const msg = state.messages.get(input.messageId)!;
      assertEmailTransition(msg.status, "FAILED");
      state.messages.set(msg.id, {
        ...msg,
        status: "FAILED",
        lockAcquiredAt: null,
        errorMessage: input.errorMessage,
        updatedAt: now,
      });
      const cc = state.campaignContacts.get(input.campaignContactId)!;
      state.campaignContacts.set(cc.id, {
        ...cc,
        status: "FAILED",
        failedAt: now,
        errorMessage: input.errorMessage,
        updatedAt: now,
      });
      state.events.push({
        id: nextId(),
        emailMessageId: msg.id,
        campaignId: input.campaignId,
        contactId: input.contactId,
        emailAccountId: input.accountId,
        eventType: "failed",
        details: input.details || { error: input.errorMessage },
        createdAt: now,
      });
    },
    async markReplied(input) {
      const msg = state.messages.get(input.messageId);
      if (!msg || !["SENT", "OPENED"].includes(msg.status)) return;
      assertEmailTransition(msg.status, "REPLIED");
      const now = new Date();
      state.messages.set(msg.id, {
        ...msg,
        status: "REPLIED",
        repliedAt: input.repliedAt,
        replySnippet: input.replySnippet,
        replyMessageId: input.replyMessageId,
        updatedAt: now,
      });
      const cc = state.campaignContacts.get(input.campaignContactId)!;
      state.campaignContacts.set(cc.id, {
        ...cc,
        status: "REPLIED",
        repliedAt: input.repliedAt,
        updatedAt: now,
      });
      state.events.push({
        id: nextId(),
        emailMessageId: msg.id,
        campaignId: input.campaignId,
        contactId: input.contactId,
        emailAccountId: input.accountId,
        eventType: "reply_detected",
        details: {
          provider_thread_id: input.providerThreadId,
          reply_message_id: input.replyMessageId,
          from: input.from,
        },
        createdAt: now,
      });
    },
    async markBounced(input) {
      const msg = state.messages.get(input.messageId);
      if (!msg || !["SENT", "OPENED"].includes(msg.status)) return;
      assertEmailTransition(msg.status, "BOUNCED");
      const now = new Date();
      state.messages.set(msg.id, {
        ...msg,
        status: "BOUNCED",
        bouncedAt: input.bouncedAt,
        errorMessage: input.errorMessage,
        updatedAt: now,
      });
      const cc = state.campaignContacts.get(input.campaignContactId)!;
      state.campaignContacts.set(cc.id, {
        ...cc,
        status: "BOUNCED",
        errorMessage: input.errorMessage,
        updatedAt: now,
      });
      state.events.push({
        id: nextId(),
        emailMessageId: msg.id,
        campaignId: input.campaignId,
        contactId: input.contactId,
        emailAccountId: input.accountId,
        eventType: "bounced",
        details: { bounce_message_id: input.bounceMessageId },
        createdAt: now,
      });
    },
    async recordOpen(trackingId, now) {
      const msg = Array.from(state.messages.values()).find(
        (m) => m.trackingId === trackingId,
      );
      if (!msg) return { recorded: false };
      const camp = state.campaigns.get(msg.campaignId);
      if (!camp || !camp.openTrackingEnabled) return { recorded: false };

      const nextCount = msg.openCount + 1;
      state.messages.set(msg.id, {
        ...msg,
        openedAt: msg.openedAt ?? now,
        lastOpenedAt: now,
        openCount: nextCount,
        updatedAt: now,
      });
      const cc = state.campaignContacts.get(msg.campaignContactId)!;
      if (cc.status === "SENT") {
        state.campaignContacts.set(cc.id, {
          ...cc,
          status: "OPENED" as EmailJobStatus,
          updatedAt: now,
        });
      }
      state.events.push({
        id: nextId(),
        emailMessageId: msg.id,
        campaignId: msg.campaignId,
        contactId: msg.contactId,
        emailAccountId: msg.emailAccountId,
        eventType: "open_detected",
        details: { open_count: nextCount },
        createdAt: now,
      });
      return {
        recorded: true,
        emailMessageId: msg.id,
        campaignId: msg.campaignId,
        contactId: msg.contactId,
      };
    },
  };

  const system: ISystemRepository = {
    async getSetting(key, fallback = null) {
      return state.settings.has(key) ? state.settings.get(key)! : fallback;
    },
    async setSetting(key, value) {
      state.settings.set(key, String(value));
    },
    async isKillSwitchActive() {
      return state.settings.get("global_kill_switch") === "true";
    },
    async createLog(entry) {
      state.logs.push({
        id: nextId(),
        ...entry,
        createdAt: new Date(),
      });
    },
    async listLogs(filters) {
      return state.logs
        .filter((l) => {
          if (filters.level && l.level !== filters.level) return false;
          if (filters.campaignId && l.campaignId !== filters.campaignId)
            return false;
          return true;
        })
        .sort((a, b) => b.id - a.id)
        .slice(0, filters.limit || 100);
    },
  };

  const blocklist: IBlocklistRepository = {
    async findAll() {
      return Array.from(state.blocklist.values()).sort((a, b) => b.id - a.id);
    },
    async listBlockedEmails() {
      return new Set(
        Array.from(state.blocklist.values()).map((b) =>
          normalizePrimaryEmail(b.email),
        ),
      );
    },
    async isBlocked(email) {
      const norm = normalizePrimaryEmail(email);
      return Array.from(state.blocklist.values()).some(
        (b) => normalizePrimaryEmail(b.email) === norm,
      );
    },
    async blockEmail(email, reason = "") {
      const norm = normalizePrimaryEmail(email);
      const now = new Date();
      let existing = Array.from(state.blocklist.values()).find(
        (b) => normalizePrimaryEmail(b.email) === norm,
      );
      if (existing) {
        existing = { ...existing, reason: reason.trim() };
        state.blocklist.set(existing.id, existing);
      } else {
        existing = {
          id: nextId(),
          email: norm,
          reason: reason.trim(),
          createdAt: now,
        };
        state.blocklist.set(existing.id, existing);
      }

      let cancelledPendingCount = 0;
      const matchingIds = new Set(
        Array.from(state.contacts.values())
          .filter((c) => normalizePrimaryEmail(c.email) === norm)
          .map((c) => c.id),
      );
      for (const [id, cc] of state.campaignContacts.entries()) {
        if (
          matchingIds.has(cc.contactId) &&
          ["QUEUED", "SCHEDULED"].includes(cc.status)
        ) {
          state.campaignContacts.set(id, {
            ...cc,
            status: "CANCELLED",
            errorMessage: "Blocked by global campaign blocklist",
            updatedAt: now,
          });
          cancelledPendingCount += 1;
        }
      }
      for (const [id, m] of state.messages.entries()) {
        if (
          matchingIds.has(m.contactId) &&
          ["QUEUED", "SCHEDULED"].includes(m.status)
        ) {
          state.messages.set(id, {
            ...m,
            status: "CANCELLED",
            errorMessage: "Blocked by global campaign blocklist",
            updatedAt: now,
          });
          state.events.push({
            id: nextId(),
            emailMessageId: m.id,
            campaignId: m.campaignId,
            contactId: m.contactId,
            emailAccountId: null,
            eventType: "cancelled",
            details: { reason: "blocked_contact" },
            createdAt: now,
          });
        }
      }
      return { blocked: existing, cancelledPendingCount };
    },
    async unblockById(id) {
      if (!state.blocklist.delete(id)) {
        throw new NotFoundError("Blocked contact not found");
      }
    },
  };

  return {
    _state: state,
    contacts,
    accounts,
    campaigns,
    messages,
    blocklist,
    system,
    async close() {},
  };
}
