import { Prisma, PrismaClient } from "@prisma/client";
import type {
  AccountStatus,
  AuthStatus,
  CampaignAttachmentData,
  CampaignRecord,
  CampaignStatus,
  ContactRecord,
  EmailAccountRecord,
  EmailJobStatus,
  EmailMessageRecord,
  LogLevel,
} from "../types/domain.js";
import { assertEmailTransition } from "../models/emailStateMachine.js";
import {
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

const CONTACT_SCALAR_SELECT = {
  id: true,
  name: true,
  email: true,
  company: true,
  role: true,
  jobUrl: true,
  linkedinUrl: true,
  source: true,
  createdAt: true,
  updatedAt: true,
} as const;

function mapContact(row: any): ContactRecord {
  return {
    ...row,
    customFields: (row.customFields as Record<string, unknown>) || {},
  };
}

const CAMPAIGN_SCALAR_SELECT = {
  id: true,
  name: true,
  description: true,
  subjectTemplate: true,
  bodyTemplate: true,
  status: true,
  timezone: true,
  startDate: true,
  startTime: true,
  endTime: true,
  daysOfWeek: true,
  dailyLimit: true,
  minIntervalSeconds: true,
  maxIntervalSeconds: true,
  openTrackingEnabled: true,
  attachmentName: true,
  attachmentMime: true,
  lastError: true,
  createdAt: true,
  updatedAt: true,
} as const;

function mapCampaign(row: any, attachmentSize?: number): CampaignRecord {
  const { attachmentData, ...rest } = row;
  const computedSize =
    attachmentSize !== undefined
      ? attachmentSize
      : attachmentData
        ? Buffer.from(attachmentData).length
        : 0;
  return {
    ...rest,
    status: row.status as CampaignStatus,
    daysOfWeek: Array.isArray(row.daysOfWeek) ? row.daysOfWeek : [1, 2, 3, 4, 5],
    attachmentName: row.attachmentName ?? null,
    attachmentMime: row.attachmentMime ?? null,
    attachmentSize: computedSize,
  };
}

function mapMessage(row: any): EmailMessageRecord {
  return {
    ...row,
    status: row.status as EmailJobStatus,
  };
}

function mapAccount(row: any): EmailAccountRecord {
  return {
    ...row,
    status: row.status as AccountStatus,
    authStatus: row.authStatus as AuthStatus,
  };
}

export function createPrismaRepositories(
  databaseUrl?: string,
): IRepositoryBundle {
  const prisma = new PrismaClient(
    databaseUrl ? { datasources: { db: { url: databaseUrl } } } : undefined,
  );

  function buildContactWhere(filters?: {
    search?: string;
    domain?: string;
    excludeCampaignId?: number;
    campaignId?: number;
    status?: string;
  }): Prisma.ContactWhereInput | undefined {
    const clauses: Prisma.ContactWhereInput[] = [];
    const searchLower = filters?.search?.trim().toLowerCase() || "";
    if (searchLower) {
      clauses.push({
        OR: [
          { name: { contains: searchLower, mode: "insensitive" } },
          { email: { contains: searchLower, mode: "insensitive" } },
          { company: { contains: searchLower, mode: "insensitive" } },
          { role: { contains: searchLower, mode: "insensitive" } },
        ],
      });
    }
    const domainClean = normalizeDomainFilter(filters?.domain);
    if (domainClean) {
      clauses.push({
        email: { endsWith: `@${domainClean}`, mode: "insensitive" },
      });
    }
    if (filters?.excludeCampaignId) {
      clauses.push({
        campaignContacts: {
          none: { campaignId: filters.excludeCampaignId },
        },
      });
    }
    if (
      filters?.campaignId ||
      (filters?.status && filters.status !== "ALL")
    ) {
      clauses.push({
        campaignContacts: {
          some: {
            ...(filters.campaignId ? { campaignId: filters.campaignId } : {}),
            ...(filters.status && filters.status !== "ALL"
              ? { status: filters.status.toUpperCase() as EmailJobStatus }
              : {}),
          },
        },
      });
    }
    return clauses.length > 0 ? { AND: clauses } : undefined;
  }

  const contacts: IContactRepository = {
    async findAll(filters) {
      const limit = Math.min(500, Math.max(1, Number(filters.limit) || 200));
      const offset = Math.max(0, Number(filters.offset) || 0);
      const where = buildContactWhere(filters);
      const rows = await prisma.contact.findMany({
        where,
        select: {
          ...CONTACT_SCALAR_SELECT,
          campaignContacts: {
            where: {
              ...(filters.campaignId ? { campaignId: filters.campaignId } : {}),
              ...(filters.status && filters.status !== "ALL"
                ? { status: filters.status.toUpperCase() as EmailJobStatus }
                : {}),
            },
            include: {
              campaign: { select: { name: true } },
              emailMessage: {
                select: {
                  id: true,
                  openedAt: true,
                  lastOpenedAt: true,
                  openCount: true,
                  bouncedAt: true,
                  providerThreadId: true,
                  providerMessageId: true,
                  replySnippet: true,
                },
              },
            },
          },
        },
        orderBy: { updatedAt: "desc" },
        take: limit,
        skip: offset,
      });

      const flattened: ContactListRow[] = [];
      for (const c of rows) {
        if (c.campaignContacts.length === 0) {
          if (filters.campaignId || (filters.status && filters.status !== "ALL")) {
            continue;
          }
          flattened.push({
            ...mapContact(c),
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
          for (const cc of c.campaignContacts) {
            const em = cc.emailMessage;
            flattened.push({
              ...mapContact(c),
              campaign_contact_id: cc.id,
              campaign_id: cc.campaignId,
              campaign_name: cc.campaign.name,
              campaign_status: cc.status as EmailJobStatus,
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
      return flattened;
    },

    async findUnique(searchOrFilters = "") {
      const filters =
        typeof searchOrFilters === "string"
          ? { search: searchOrFilters }
          : searchOrFilters || {};
      const limit = Math.min(2000, Math.max(1, Number(filters.limit) || 500));
      const offset = Math.max(0, Number(filters.offset) || 0);
      const rows = await prisma.contact.findMany({
        where: buildContactWhere({
          search: filters.search,
          domain: filters.domain,
          excludeCampaignId: filters.excludeCampaignId,
        }),
        select: CONTACT_SCALAR_SELECT,
        orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
        take: limit,
        skip: offset,
      });
      return rows.map(mapContact);
    },

    async countContacts(filters) {
      return prisma.contact.count({
        where: buildContactWhere(filters),
      });
    },

    async listDomainStats() {
      const rows = await prisma.$queryRaw<
        Array<{ domain: string; count: number }>
      >`
        SELECT split_part(lower(email), '@', 2) AS domain, COUNT(*)::int AS count
        FROM contacts
        WHERE email LIKE '%@%'
        GROUP BY 1
        ORDER BY count DESC, domain ASC
        LIMIT 300
      `;
      return rows.filter((r) => Boolean(r.domain));
    },

    async findById(id) {
      const row = await prisma.contact.findUnique({ where: { id } });
      return row ? mapContact(row) : null;
    },

    async listAllEmails() {
      const rows = await prisma.contact.findMany({ select: { email: true } });
      return rows.map((r) => r.email);
    },

    async createOrUpdate(input) {
      const row = await prisma.contact.upsert({
        where: { email: input.email },
        update: {
          name: input.name,
          company: input.company,
          role: input.role,
          jobUrl: input.jobUrl,
          linkedinUrl: input.linkedinUrl,
        },
        create: {
          name: input.name,
          email: input.email,
          company: input.company,
          role: input.role,
          jobUrl: input.jobUrl,
          linkedinUrl: input.linkedinUrl,
          source: input.source,
          customFields: (input.customFields || {}) as any,
        },
      });
      return mapContact(row);
    },

    async upsertManyFromCsv(items) {
      let inserted = 0;
      let updated = 0;
      const importedContactIds: number[] = [];
      const CHUNK_SIZE = 1000;

      const insertItems = items.filter((i) => i.action !== "update");
      const updateItems = items.filter((i) => i.action === "update");

      for (let i = 0; i < insertItems.length; i += CHUNK_SIZE) {
        const chunk = insertItems.slice(i, i + CHUNK_SIZE);
        const created = await prisma.contact.createManyAndReturn({
          data: chunk.map((item) => ({
            name: item.name,
            email: item.email,
            company: item.company,
            role: item.role,
            jobUrl: item.job_url,
            linkedinUrl: item.linkedin_url,
            source: "csv",
            customFields: item.raw as any,
          })),
          skipDuplicates: true,
          select: { id: true },
        });
        for (const r of created) importedContactIds.push(r.id);
        inserted += created.length;
      }

      for (let i = 0; i < updateItems.length; i += CHUNK_SIZE) {
        const chunk = updateItems.slice(i, i + CHUNK_SIZE);
        const emails = chunk.map((x) => x.email);
        const names = chunk.map((x) => x.name);
        const companies = chunk.map((x) => x.company);
        const roles = chunk.map((x) => x.role);
        const jobUrls = chunk.map((x) => x.job_url);
        const linkedinUrls = chunk.map((x) => x.linkedin_url);

        const updatedRows = await prisma.$queryRaw<Array<{ id: number }>>`
          UPDATE contacts AS c
          SET
            name = v.name,
            company = v.company,
            role = v.role,
            job_url = v.job_url,
            linkedin_url = v.linkedin_url,
            updated_at = NOW()
          FROM unnest(
            ${emails}::text[],
            ${names}::text[],
            ${companies}::text[],
            ${roles}::text[],
            ${jobUrls}::text[],
            ${linkedinUrls}::text[]
          ) AS v(email, name, company, role, job_url, linkedin_url)
          WHERE c.email = v.email
          RETURNING c.id
        `;
        for (const r of updatedRows) importedContactIds.push(r.id);
        updated += updatedRows.length;
      }

      return { inserted, updated, importedContactIds };
    },
  };

  const accounts: IAccountRepository = {
    async findAll() {
      const rows = await prisma.emailAccount.findMany({
        orderBy: { id: "asc" },
      });
      return rows.map(mapAccount);
    },

    async findById(id) {
      const row = await prisma.emailAccount.findUnique({ where: { id } });
      return row ? mapAccount(row) : null;
    },

    async findEligibleForCampaign(campaignId, now) {
      const links = await prisma.campaignAccount.findMany({
        where: { campaignId },
        include: { emailAccount: true },
        orderBy: { emailAccountId: "asc" },
      });
      return links
        .map((l) => mapAccount(l.emailAccount))
        .filter(
          (a) =>
            a.status === "ACTIVE" &&
            (!a.cooldownUntil || a.cooldownUntil.getTime() <= now.getTime()),
        );
    },

    async upsertOAuth(input) {
      const existing = await prisma.emailAccount.findUnique({
        where: { email: input.email },
      });
      if (existing) {
        const updated = await prisma.emailAccount.update({
          where: { id: existing.id },
          data: {
            displayName: input.displayName || existing.displayName,
            encryptedCredentials: input.encryptedCredentials,
            status: "ACTIVE",
            authStatus: "CONNECTED",
            consecutiveFailures: 0,
            cooldownUntil: null,
            lastError: null,
          },
        });
        return { account: mapAccount(updated), isNew: false };
      }

      const created = await prisma.emailAccount.create({
        data: {
          email: input.email,
          displayName: input.displayName,
          provider: "gmail",
          authType: "oauth2",
          encryptedCredentials: input.encryptedCredentials,
          dailyLimit: input.dailyLimit,
          sentToday: 0,
          sentTodayDate: input.todayKey,
          status: "ACTIVE",
          authStatus: "CONNECTED",
        },
      });
      return { account: mapAccount(created), isNew: true };
    },

    async updateSettings(id, data) {
      const existing = await prisma.emailAccount.findUnique({ where: { id } });
      if (!existing) throw new NotFoundError("Email account not found");
      const updated = await prisma.emailAccount.update({
        where: { id },
        data: {
          ...(data.dailyLimit !== undefined
            ? { dailyLimit: data.dailyLimit }
            : {}),
          ...(data.displayName !== undefined
            ? { displayName: data.displayName }
            : {}),
        },
      });
      return mapAccount(updated);
    },

    async updateCredentials(id, encryptedCredentials, authStatus) {
      await prisma.emailAccount.update({
        where: { id },
        data: { encryptedCredentials, authStatus },
      });
    },

    async updateStatus(id, data) {
      const existing = await prisma.emailAccount.findUnique({ where: { id } });
      if (!existing) throw new NotFoundError("Email account not found");
      const updated = await prisma.emailAccount.update({
        where: { id },
        data,
      });
      return mapAccount(updated);
    },

    async recordSent(id, sentToday, sentTodayDate, sentAt) {
      await prisma.emailAccount.update({
        where: { id },
        data: {
          sentToday,
          sentTodayDate,
          lastSentAt: sentAt,
          consecutiveFailures: 0,
          cooldownUntil: null,
          lastError: null,
        },
      });
    },

    async remove(id) {
      const existing = await prisma.emailAccount.findUnique({ where: { id } });
      if (!existing) throw new NotFoundError("Email account not found");
      await prisma.emailAccount.delete({ where: { id } });
    },
  };

  async function bulkInsertCampaignContacts(
    campaignId: number,
    eligibleIds: number[],
  ): Promise<number> {
    let added = 0;
    const CHUNK_SIZE = 1000;
    const uniqueIds = Array.from(new Set(eligibleIds));
    for (let i = 0; i < uniqueIds.length; i += CHUNK_SIZE) {
      const chunk = uniqueIds.slice(i, i + CHUNK_SIZE);
      if (chunk.length === 0) continue;
      const created = await prisma.campaignContact.createManyAndReturn({
        data: chunk.map((contactId) => ({
          campaignId,
          contactId,
          status: "QUEUED",
        })),
        skipDuplicates: true,
        select: { contactId: true },
      });
      if (created.length > 0) {
        await prisma.emailEvent.createMany({
          data: created.map((r) => ({
            campaignId,
            contactId: r.contactId,
            eventType: "queued",
            details: {},
          })),
        });
        added += created.length;
      }
    }
    return added;
  }

  async function hydrateCampaignRows(rows: any[]): Promise<CampaignRecord[]> {
    if (rows.length === 0) return [];
    const withAttIds = rows
      .filter((r) => Boolean(r.attachmentName))
      .map((r) => r.id as number);
    const sizeMap = new Map<number, number>();
    if (withAttIds.length > 0) {
      const sizeRows = await prisma.$queryRaw<
        Array<{ id: number; size: number }>
      >`
        SELECT id, COALESCE(octet_length(attachment_data), 0)::int AS size
        FROM campaigns
        WHERE id = ANY(${withAttIds}::int[]) AND attachment_data IS NOT NULL
      `;
      for (const s of sizeRows) sizeMap.set(s.id, s.size);
    }
    return rows.map((r) => mapCampaign(r, sizeMap.get(r.id) ?? 0));
  }

  const EMPTY_CAMPAIGN_STATS: CampaignStats = {
    total_contacts: 0,
    queued: 0,
    scheduled: 0,
    sending: 0,
    sent: 0,
    remaining: 0,
    failed: 0,
    bounced: 0,
    cancelled: 0,
    open_detected: 0,
    replies: 0,
  };

  function buildCampaignWhere(
    options?: Omit<CampaignListFilters, "limit" | "offset">,
  ): Prisma.CampaignWhereInput | undefined {
    const clauses: Prisma.CampaignWhereInput[] = [];
    if (options?.status) {
      clauses.push({ status: options.status });
    }
    const q = options?.search?.trim();
    if (q) {
      clauses.push({
        OR: [
          { name: { contains: q, mode: "insensitive" } },
          { description: { contains: q, mode: "insensitive" } },
        ],
      });
    }
    return clauses.length > 0 ? { AND: clauses } : undefined;
  }

  function buildCampaignContactWhere(
    campaignId: number,
    options?: Omit<CampaignContactFilters, "limit" | "offset">,
  ): Prisma.CampaignContactWhereInput {
    const searchLower = options?.search?.trim().toLowerCase() || "";
    return {
      campaignId,
      ...(options?.statuses?.length
        ? { status: { in: options.statuses } }
        : {}),
      ...(searchLower
        ? {
            contact: {
              OR: [
                { name: { contains: searchLower, mode: "insensitive" } },
                { email: { contains: searchLower, mode: "insensitive" } },
                { company: { contains: searchLower, mode: "insensitive" } },
                { role: { contains: searchLower, mode: "insensitive" } },
              ],
            },
          }
        : {}),
    };
  }

  const campaigns: ICampaignRepository = {
    async findAll(options) {
      const rows = await prisma.campaign.findMany({
        where: buildCampaignWhere(options),
        select: CAMPAIGN_SCALAR_SELECT,
        orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
        ...(options?.limit !== undefined ? { take: options.limit } : {}),
        ...(options?.offset !== undefined ? { skip: options.offset } : {}),
      });
      return hydrateCampaignRows(rows);
    },

    async count(options) {
      return prisma.campaign.count({
        where: buildCampaignWhere(options),
      });
    },

    async findById(id) {
      const row = await prisma.campaign.findUnique({
        where: { id },
        select: CAMPAIGN_SCALAR_SELECT,
      });
      if (!row) return null;
      const hydrated = await hydrateCampaignRows([row]);
      return hydrated[0];
    },

    async findRunningIds() {
      const rows = await prisma.campaign.findMany({
        where: { status: "RUNNING" },
        select: { id: true },
      });
      return rows.map((r) => r.id);
    },

    async create(input) {
      const row = await prisma.$transaction(async (tx) => {
        const created = await tx.campaign.create({
          select: CAMPAIGN_SCALAR_SELECT,
          data: {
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
          },
        });
        if (input.accountIds?.length) {
          await tx.campaignAccount.createMany({
            data: input.accountIds.map((emailAccountId) => ({
              campaignId: created.id,
              emailAccountId,
            })),
            skipDuplicates: true,
          });
        }
        return created;
      });
      if (input.contactIds?.length) {
        await campaigns.addContacts(row.id, input.contactIds);
      }
      return mapCampaign(row, 0);
    },

    async update(id, input) {
      const row = await prisma.$transaction(async (tx) => {
        const updated = await tx.campaign.update({
          where: { id },
          select: CAMPAIGN_SCALAR_SELECT,
          data: {
            ...(input.name !== undefined ? { name: input.name } : {}),
            ...(input.description !== undefined
              ? { description: input.description }
              : {}),
            ...(input.subjectTemplate !== undefined
              ? { subjectTemplate: input.subjectTemplate }
              : {}),
            ...(input.bodyTemplate !== undefined
              ? { bodyTemplate: input.bodyTemplate }
              : {}),
            ...(input.timezone !== undefined
              ? { timezone: input.timezone }
              : {}),
            ...(input.startDate !== undefined
              ? { startDate: input.startDate }
              : {}),
            ...(input.startTime !== undefined
              ? { startTime: input.startTime }
              : {}),
            ...(input.endTime !== undefined ? { endTime: input.endTime } : {}),
            ...(input.daysOfWeek !== undefined
              ? { daysOfWeek: input.daysOfWeek }
              : {}),
            ...(input.dailyLimit !== undefined
              ? { dailyLimit: input.dailyLimit }
              : {}),
            ...(input.minIntervalSeconds !== undefined
              ? { minIntervalSeconds: input.minIntervalSeconds }
              : {}),
            ...(input.maxIntervalSeconds !== undefined
              ? { maxIntervalSeconds: input.maxIntervalSeconds }
              : {}),
            ...(input.openTrackingEnabled !== undefined
              ? { openTrackingEnabled: input.openTrackingEnabled }
              : {}),
          },
        });
        if (input.accountIds !== undefined) {
          await tx.campaignAccount.deleteMany({ where: { campaignId: id } });
          if (input.accountIds.length > 0) {
            await tx.campaignAccount.createMany({
              data: input.accountIds.map((emailAccountId) => ({
                campaignId: id,
                emailAccountId,
              })),
              skipDuplicates: true,
            });
          }
        }
        return updated;
      });
      const [hydrated] = await hydrateCampaignRows([row]);
      return hydrated;
    },

    async delete(id) {
      await prisma.campaign.delete({ where: { id } });
    },

    async getAccounts(campaignId) {
      const links = await prisma.campaignAccount.findMany({
        where: { campaignId },
        include: { emailAccount: true },
        orderBy: { emailAccountId: "asc" },
      });
      return links.map((l) => mapAccount(l.emailAccount));
    },

    async getStatsMap(campaignIds): Promise<Map<number, CampaignStats>> {
      const result = new Map<number, CampaignStats>();
      const uniqueIds = Array.from(new Set(campaignIds)).filter((id) => id > 0);
      for (const id of uniqueIds) {
        result.set(id, { ...EMPTY_CAMPAIGN_STATS });
      }
      if (uniqueIds.length === 0) return result;

      const rows = await prisma.$queryRaw<
        Array<{
          campaign_id: number;
          total_contacts: number;
          queued: number;
          scheduled: number;
          sending: number;
          sent: number;
          failed: number;
          bounced: number;
          cancelled: number;
          replies: number;
          open_detected: number;
        }>
      >`
        SELECT
          cc.campaign_id::int AS campaign_id,
          COUNT(*)::int AS total_contacts,
          COUNT(*) FILTER (WHERE cc.status::text = 'QUEUED')::int AS queued,
          COUNT(*) FILTER (WHERE cc.status::text = 'SCHEDULED')::int AS scheduled,
          COUNT(*) FILTER (WHERE cc.status::text = 'SENDING')::int AS sending,
          COUNT(*) FILTER (WHERE cc.status::text IN ('SENT', 'OPENED', 'REPLIED'))::int AS sent,
          COUNT(*) FILTER (WHERE cc.status::text = 'FAILED')::int AS failed,
          COUNT(*) FILTER (WHERE cc.status::text = 'BOUNCED')::int AS bounced,
          COUNT(*) FILTER (WHERE cc.status::text = 'CANCELLED')::int AS cancelled,
          COUNT(*) FILTER (WHERE cc.status::text = 'REPLIED')::int AS replies,
          COUNT(*) FILTER (WHERE em.opened_at IS NOT NULL)::int AS open_detected
        FROM campaign_contacts cc
        LEFT JOIN email_messages em ON em.campaign_contact_id = cc.id
        WHERE cc.campaign_id = ANY(${uniqueIds}::int[])
        GROUP BY cc.campaign_id
      `;
      for (const row of rows) {
        const remaining = Math.max(
          0,
          row.total_contacts - row.sent - row.failed - row.bounced - row.cancelled,
        );
        result.set(row.campaign_id, {
          total_contacts: row.total_contacts,
          queued: row.queued,
          scheduled: row.scheduled,
          sending: row.sending,
          sent: row.sent,
          remaining,
          failed: row.failed,
          bounced: row.bounced,
          cancelled: row.cancelled,
          open_detected: row.open_detected,
          replies: row.replies,
        });
      }
      return result;
    },

    async getStats(campaignId): Promise<CampaignStats> {
      const map = await campaigns.getStatsMap([campaignId]);
      return map.get(campaignId) || { ...EMPTY_CAMPAIGN_STATS };
    },

    async getContactCount(campaignId) {
      return prisma.campaignContact.count({ where: { campaignId } });
    },

    async getFirstContact(campaignId) {
      const cc = await prisma.campaignContact.findFirst({
        where: { campaignId },
        include: { contact: { select: CONTACT_SCALAR_SELECT } },
        orderBy: { id: "asc" },
      });
      return cc ? mapContact(cc.contact) : null;
    },

    async getPendingContactsForScheduling(campaignId, options) {
      const rows = await prisma.campaignContact.findMany({
        where: {
          campaignId,
          status: { in: ["QUEUED", "SCHEDULED"] },
          ...(options?.afterId ? { id: { gt: options.afterId } } : {}),
        },
        include: { contact: { select: CONTACT_SCALAR_SELECT } },
        orderBy: { id: "asc" },
        ...(options?.limit !== undefined ? { take: options.limit } : {}),
      });
      return rows.map((r) => ({
        campaignContact: {
          ...r,
          status: r.status as EmailJobStatus,
        },
        contact: mapContact(r.contact),
      }));
    },

    async getScheduledOrSentTimestamps(campaignId) {
      const rows = await prisma.campaignContact.findMany({
        where: {
          campaignId,
          status: { in: ["SENT", "OPENED", "REPLIED", "SENDING"] },
        },
        select: { sentAt: true, scheduledAt: true },
      });
      return rows
        .map((r) => r.sentAt || r.scheduledAt)
        .filter((d): d is Date => Boolean(d));
    },

    async addContacts(campaignId, contactIds) {
      let added = 0;
      const CHUNK_SIZE = 1000;
      const uniqueIds = Array.from(new Set(contactIds));
      const blockedEmails = await blocklist.listBlockedEmails();

      for (let i = 0; i < uniqueIds.length; i += CHUNK_SIZE) {
        const chunk = uniqueIds.slice(i, i + CHUNK_SIZE);
        const validContacts = await prisma.contact.findMany({
          where: { id: { in: chunk } },
          select: { id: true, email: true },
        });
        const validIds = validContacts
          .filter((c) => !blockedEmails.has(normalizePrimaryEmail(c.email)))
          .map((c) => c.id);
        added += await bulkInsertCampaignContacts(campaignId, validIds);
      }
      return added;
    },

    async addMatchingContacts(campaignId, filters) {
      const blockedEmails = await blocklist.listBlockedEmails();
      const matchingContacts = await prisma.contact.findMany({
        where: buildContactWhere({
          search: filters.search,
          domain: filters.domain,
        }),
        select: { id: true, email: true },
      });
      let blockedSkipped = 0;
      const eligibleIds: number[] = [];
      for (const c of matchingContacts) {
        if (blockedEmails.has(normalizePrimaryEmail(c.email))) {
          blockedSkipped += 1;
          continue;
        }
        eligibleIds.push(c.id);
      }
      const added = await bulkInsertCampaignContacts(campaignId, eligibleIds);
      return { added, blockedSkipped };
    },

    async getContactsWithMessages(campaignId, options) {
      const rows = await prisma.campaignContact.findMany({
        where: buildCampaignContactWhere(campaignId, options),
        include: {
          contact: { select: CONTACT_SCALAR_SELECT },
          emailMessage: {
            select: {
              id: true,
              subject: true,
              body: true,
              providerMessageId: true,
              providerThreadId: true,
              openedAt: true,
              lastOpenedAt: true,
              openCount: true,
              bouncedAt: true,
              replySnippet: true,
              isDryRun: true,
              emailAccount: { select: { email: true } },
            },
          },
        },
        orderBy: [{ scheduledAt: "asc" }, { id: "asc" }],
        ...(options?.limit !== undefined ? { take: options.limit } : {}),
        ...(options?.offset !== undefined ? { skip: options.offset } : {}),
      });
      return rows.map((cc): CampaignContactDetailRow => {
        const em = cc.emailMessage;
        return {
          ...mapContact(cc.contact),
          campaign_contact_id: cc.id,
          campaign_status: cc.status as EmailJobStatus,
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
          sent_from_email: em?.emailAccount?.email ?? null,
        };
      });
    },

    async countContactsWithMessages(campaignId, options) {
      return prisma.campaignContact.count({
        where: buildCampaignContactWhere(campaignId, options),
      });
    },

    async getContactIds(campaignId) {
      const rows = await prisma.campaignContact.findMany({
        where: { campaignId },
        select: { contactId: true },
      });
      return rows.map((r) => r.contactId);
    },

    async getEvents(campaignId, limit = 200) {
      const rows = await prisma.emailEvent.findMany({
        where: { campaignId },
        include: { contact: { select: { email: true, name: true } } },
        orderBy: { id: "desc" },
        take: limit,
      });
      return rows.map((ev) => ({
        ...ev,
        details: (ev.details as Record<string, unknown>) || {},
        contact_email: ev.contact?.email ?? null,
        contact_name: ev.contact?.name ?? null,
      }));
    },

    async setStatus(campaignId, status) {
      const row = await prisma.campaign.update({
        where: { id: campaignId },
        select: CAMPAIGN_SCALAR_SELECT,
        data: { status },
      });
      const [hydrated] = await hydrateCampaignRows([row]);
      return hydrated;
    },

    async pauseAllActive() {
      const res = await prisma.campaign.updateMany({
        where: { status: { in: ["RUNNING", "SCHEDULED"] } },
        data: { status: "PAUSED" },
      });
      return res.count;
    },

    async cancelPendingForCampaign(campaignId) {
      let count = 0;
      await prisma.$transaction(
        async (tx) => {
          const pendingMsgs = await tx.emailMessage.findMany({
            where: { campaignId, status: { in: ["QUEUED", "SCHEDULED"] } },
            select: { id: true, contactId: true },
          });
          await tx.campaignContact.updateMany({
            where: { campaignId, status: { in: ["QUEUED", "SCHEDULED"] } },
            data: { status: "CANCELLED" },
          });
          const upd = await tx.emailMessage.updateMany({
            where: { campaignId, status: { in: ["QUEUED", "SCHEDULED"] } },
            data: { status: "CANCELLED" },
          });
          count = upd.count;
          if (pendingMsgs.length > 0) {
            await tx.emailEvent.createMany({
              data: pendingMsgs.map((m) => ({
                emailMessageId: m.id,
                campaignId,
                contactId: m.contactId,
                eventType: "cancelled",
                details: { reason: "campaign_cancelled" },
              })),
            });
          }
        },
        { maxWait: 10000, timeout: 60000 },
      );
      return count;
    },

    async cancelContact(campaignId, contactId) {
      await prisma.$transaction(async (tx) => {
        const cc = await tx.campaignContact.findUnique({
          where: { campaignId_contactId: { campaignId, contactId } },
          include: { emailMessage: true },
        });
        if (!cc) throw new NotFoundError("Campaign contact not found");
        assertEmailTransition(cc.status as EmailJobStatus, "CANCELLED");

        await tx.campaignContact.update({
          where: { id: cc.id },
          data: { status: "CANCELLED" },
        });
        if (cc.emailMessage) {
          assertEmailTransition(
            cc.emailMessage.status as EmailJobStatus,
            "CANCELLED",
          );
          await tx.emailMessage.update({
            where: { id: cc.emailMessage.id },
            data: { status: "CANCELLED" },
          });
        }
        await tx.emailEvent.create({
          data: {
            emailMessageId: cc.emailMessage?.id ?? null,
            campaignId,
            contactId,
            eventType: "cancelled",
            details: { reason: "contact_cancelled" },
          },
        });
      });
    },

    async completeIfNoPending(campaignId) {
      const pending = await prisma.campaignContact.count({
        where: { campaignId, status: { in: ["QUEUED", "SCHEDULED", "SENDING"] } },
      });
      if (pending === 0) {
        const res = await prisma.campaign.updateMany({
          where: { id: campaignId, status: "RUNNING" },
          data: { status: "COMPLETED" },
        });
        return res.count > 0;
      }
      return false;
    },

    async setAttachment(campaignId, attachment: CampaignAttachmentData) {
      const row = await prisma.campaign.update({
        where: { id: campaignId },
        select: CAMPAIGN_SCALAR_SELECT,
        data: {
          attachmentName: attachment.filename,
          attachmentMime: attachment.contentType,
          attachmentData: Uint8Array.from(attachment.data),
        },
      });
      return mapCampaign(row, attachment.data.length);
    },

    async clearAttachment(campaignId) {
      const row = await prisma.campaign.update({
        where: { id: campaignId },
        select: CAMPAIGN_SCALAR_SELECT,
        data: {
          attachmentName: null,
          attachmentMime: null,
          attachmentData: null,
        },
      });
      return mapCampaign(row, 0);
    },

    async getAttachment(campaignId) {
      const row = await prisma.campaign.findUnique({
        where: { id: campaignId },
        select: {
          attachmentName: true,
          attachmentMime: true,
          attachmentData: true,
        },
      });
      if (!row || !row.attachmentData || !row.attachmentName) return null;
      return {
        filename: row.attachmentName,
        contentType: row.attachmentMime || "application/pdf",
        data: Buffer.from(row.attachmentData),
      };
    },
  };

  const messages: IMessageRepository = {
    async findById(id) {
      const row = await prisma.emailMessage.findUnique({ where: { id } });
      return row ? mapMessage(row) : null;
    },

    async findByCampaign(campaignId) {
      const rows = await prisma.emailMessage.findMany({
        where: { campaignId },
        orderBy: [{ scheduledAt: "asc" }, { id: "asc" }],
        take: 500,
      });
      return rows.map(mapMessage);
    },

    async findScheduledByContactIds(campaignId, contactIds) {
      if (contactIds.length === 0) return [];
      const rows = await prisma.emailMessage.findMany({
        where: {
          campaignId,
          contactId: { in: contactIds },
          status: "SCHEDULED",
          providerMessageId: null,
        },
        orderBy: [{ scheduledAt: "asc" }, { id: "asc" }],
      });
      return rows.map(mapMessage);
    },

    async findNextDueScheduled(now): Promise<DueJobCandidate | null> {
      const row = await prisma.emailMessage.findFirst({
        where: {
          status: "SCHEDULED",
          providerMessageId: null,
          scheduledAt: { lte: now },
          OR: [{ nextRetryAt: null }, { nextRetryAt: { lte: now } }],
          campaign: { status: "RUNNING" },
          campaignContact: { status: "SCHEDULED" },
        },
        include: {
          contact: { select: CONTACT_SCALAR_SELECT },
          campaign: { select: CAMPAIGN_SCALAR_SELECT },
          campaignContact: true,
        },
        orderBy: [{ scheduledAt: "asc" }, { id: "asc" }],
      });
      if (!row) return null;
      return {
        message: mapMessage(row),
        contact: mapContact(row.contact),
        campaign: mapCampaign(row.campaign, row.campaign.attachmentName ? 1 : 0),
        campaignContact: {
          ...row.campaignContact,
          status: row.campaignContact.status as EmailJobStatus,
        },
      };
    },

    async findStuckSending(cutoff) {
      const rows = await prisma.emailMessage.findMany({
        where: { status: "SENDING", updatedAt: { lte: cutoff } },
      });
      return rows.map(mapMessage);
    },

    async findThreadsToPollReplies(limit): Promise<ReplyPollCandidate[]> {
      const rows = await prisma.emailMessage.findMany({
        where: {
          isDryRun: false,
          providerThreadId: { not: null },
          status: { in: ["SENT", "OPENED"] },
          emailAccount: {
            status: { in: ["ACTIVE", "PAUSED", "RATE_LIMITED"] },
          },
        },
        select: {
          id: true,
          campaignId: true,
          contactId: true,
          campaignContactId: true,
          emailAccountId: true,
          sendKey: true,
          trackingId: true,
          providerMessageId: true,
          providerThreadId: true,
          rfcMessageId: true,
          recipient: true,
          status: true,
          attemptCount: true,
          nextRetryAt: true,
          lockAcquiredAt: true,
          isDryRun: true,
          scheduledAt: true,
          sentAt: true,
          deliveredAt: true,
          openedAt: true,
          lastOpenedAt: true,
          openCount: true,
          repliedAt: true,
          replySnippet: true,
          replyMessageId: true,
          bouncedAt: true,
          errorMessage: true,
          createdAt: true,
          updatedAt: true,
          emailAccount: {
            select: { email: true, status: true },
          },
        },
        orderBy: { sentAt: "desc" },
        take: limit,
      });
      return rows
        .filter((r) => Boolean(r.providerThreadId && r.emailAccount))
        .map((r) => ({
          message: mapMessage({ ...r, subject: "", body: "" }),
          accountEmail: r.emailAccount!.email,
          accountStatus: r.emailAccount!.status as AccountStatus,
        }));
    },

    async countSentForCampaignSince(campaignId) {
      const rows = await prisma.emailMessage.findMany({
        where: {
          campaignId,
          status: { in: ["SENT", "OPENED", "REPLIED", "BOUNCED"] },
          sentAt: { not: null },
        },
        select: { sentAt: true },
      });
      return rows
        .map((r) => r.sentAt)
        .filter((d): d is Date => Boolean(d));
    },

    async applyScheduleResults(input) {
      let scheduledCount = 0;
      let failedValidationCount = 0;
      const now = new Date();
      const CHUNK_SIZE = 1000;

      for (let i = 0; i < input.invalid.length; i += CHUNK_SIZE) {
        const chunk = input.invalid.slice(i, i + CHUNK_SIZE);
        const ids = chunk.map((c) => c.campaignContactId);
        const reasons = chunk.map((c) => c.reason);
        await prisma.$executeRaw`
          UPDATE campaign_contacts AS cc
          SET status = 'FAILED', failed_at = ${now}, error_message = v.reason, updated_at = NOW()
          FROM unnest(${ids}::int[], ${reasons}::text[]) AS v(id, reason)
          WHERE cc.id = v.id
        `;
        await prisma.emailEvent.createMany({
          data: chunk.map((item) => ({
            campaignId: input.campaignId,
            contactId: item.contactId,
            eventType: "failed",
            details: { reason: item.reason },
          })),
        });
        failedValidationCount += chunk.length;
      }

      const existingBySendKey = new Map<
        string,
        { id: number; sendKey: string; status: string; trackingId: string | null }
      >();
      const allKeys = input.valid.map(
        (item) => `campaign:${input.campaignId}:contact:${item.contactId}`,
      );
      for (let i = 0; i < allKeys.length; i += CHUNK_SIZE) {
        const keyChunk = allKeys.slice(i, i + CHUNK_SIZE);
        const existingMsgs = await prisma.emailMessage.findMany({
          where: { campaignId: input.campaignId, sendKey: { in: keyChunk } },
          select: { id: true, sendKey: true, status: true, trackingId: true },
        });
        for (const m of existingMsgs) {
          existingBySendKey.set(m.sendKey, m);
        }
      }

      const eligibleValid = input.valid.filter((item) => {
        const sendKey = `campaign:${input.campaignId}:contact:${item.contactId}`;
        const existing = existingBySendKey.get(sendKey);
        return !(
          existing &&
          ["SENDING", "SENT", "OPENED", "BOUNCED", "REPLIED"].includes(
            existing.status,
          )
        );
      });

      const toInsert: typeof eligibleValid = [];
      const toUpdate: Array<(typeof eligibleValid)[number] & { messageId: number; trackingId: string | null }> = [];
      for (const item of eligibleValid) {
        const sendKey = `campaign:${input.campaignId}:contact:${item.contactId}`;
        const existing = existingBySendKey.get(sendKey);
        if (existing) {
          toUpdate.push({
            ...item,
            messageId: existing.id,
            trackingId: existing.trackingId || item.trackingId,
          });
        } else {
          toInsert.push(item);
        }
      }

      for (let i = 0; i < eligibleValid.length; i += CHUNK_SIZE) {
        const chunk = eligibleValid.slice(i, i + CHUNK_SIZE);
        const ccIds = chunk.map((c) => c.campaignContactId);
        const scheds = chunk.map((c) => c.scheduledAt);
        await prisma.$executeRaw`
          UPDATE campaign_contacts AS cc
          SET status = 'SCHEDULED', scheduled_at = v.scheduled_at, error_message = NULL, updated_at = NOW()
          FROM unnest(${ccIds}::int[], ${scheds}::timestamptz[]) AS v(id, scheduled_at)
          WHERE cc.id = v.id
        `;
      }

      for (let i = 0; i < toInsert.length; i += CHUNK_SIZE) {
        const chunk = toInsert.slice(i, i + CHUNK_SIZE);
        const createdMsgs = await prisma.emailMessage.createManyAndReturn({
          data: chunk.map((item) => ({
            campaignId: input.campaignId,
            contactId: item.contactId,
            campaignContactId: item.campaignContactId,
            sendKey: `campaign:${input.campaignId}:contact:${item.contactId}`,
            trackingId: item.trackingId,
            recipient: item.email,
            subject: item.subject,
            body: item.body,
            status: "SCHEDULED",
            scheduledAt: item.scheduledAt,
          })),
          skipDuplicates: true,
          select: { id: true, contactId: true, scheduledAt: true },
        });
        if (createdMsgs.length > 0) {
          await prisma.emailEvent.createMany({
            data: createdMsgs.map((m) => ({
              emailMessageId: m.id,
              campaignId: input.campaignId,
              contactId: m.contactId,
              eventType: "scheduled",
              details: { scheduled_at: m.scheduledAt?.toISOString() ?? null },
            })),
          });
          scheduledCount += createdMsgs.length;
        }
      }

      for (let i = 0; i < toUpdate.length; i += CHUNK_SIZE) {
        const chunk = toUpdate.slice(i, i + CHUNK_SIZE);
        const msgIds = chunk.map((c) => c.messageId);
        const subjects = chunk.map((c) => c.subject);
        const bodies = chunk.map((c) => c.body);
        const scheds = chunk.map((c) => c.scheduledAt);
        const trackingIds = chunk.map((c) => c.trackingId ?? "");
        await prisma.$executeRaw`
          UPDATE email_messages AS em
          SET
            subject = v.subject,
            body = v.body,
            scheduled_at = v.scheduled_at,
            status = 'SCHEDULED',
            tracking_id = NULLIF(v.tracking_id, ''),
            updated_at = NOW()
          FROM unnest(
            ${msgIds}::int[],
            ${subjects}::text[],
            ${bodies}::text[],
            ${scheds}::timestamptz[],
            ${trackingIds}::text[]
          ) AS v(id, subject, body, scheduled_at, tracking_id)
          WHERE em.id = v.id
        `;
        await prisma.emailEvent.createMany({
          data: chunk.map((item) => ({
            emailMessageId: item.messageId,
            campaignId: input.campaignId,
            contactId: item.contactId,
            eventType: "scheduled",
            details: { scheduled_at: item.scheduledAt.toISOString() },
          })),
        });
        scheduledCount += chunk.length;
      }

      return { scheduledCount, failedValidationCount };
    },

    async claimForSending(input) {
      return prisma.$transaction(async (tx) => {
        const camp = await tx.campaign.findUnique({
          where: { id: input.campaignId },
          select: { status: true },
        });
        const kill = await tx.systemSetting.findUnique({
          where: { key: "global_kill_switch" },
        });
        if (!camp || camp.status !== "RUNNING" || kill?.value === "true") {
          return false;
        }

        const msg = await tx.emailMessage.findUnique({
          where: { id: input.messageId },
        });
        if (!msg || msg.status !== "SCHEDULED" || msg.providerMessageId) {
          return false;
        }
        assertEmailTransition(msg.status as EmailJobStatus, "SENDING");

        const upd = await tx.emailMessage.updateMany({
          where: {
            id: input.messageId,
            status: "SCHEDULED",
            providerMessageId: null,
          },
          data: {
            status: "SENDING",
            emailAccountId: input.accountId,
            rfcMessageId: input.rfcMessageId,
            subject: input.subject,
            body: input.body,
            attemptCount: { increment: 1 },
            lockAcquiredAt: input.now,
          },
        });
        if (upd.count === 0) return false;

        await tx.campaignContact.updateMany({
          where: { id: input.campaignContactId, status: "SCHEDULED" },
          data: { status: "SENDING" },
        });

        await tx.emailEvent.create({
          data: {
            emailMessageId: input.messageId,
            campaignId: input.campaignId,
            contactId: msg.contactId,
            emailAccountId: input.accountId,
            eventType: "sending",
            details: {},
          },
        });
        return true;
      });
    },

    async markSent(input) {
      await prisma.$transaction(async (tx) => {
        const msg = await tx.emailMessage.findUnique({
          where: { id: input.messageId },
        });
        if (!msg) return;
        assertEmailTransition(msg.status as EmailJobStatus, "SENT");

        await tx.emailMessage.update({
          where: { id: input.messageId },
          data: {
            status: "SENT",
            providerMessageId: input.providerMessageId,
            providerThreadId: input.providerThreadId,
            rfcMessageId: input.rfcMessageId,
            isDryRun: input.isDryRun,
            sentAt: input.sentAt,
            lockAcquiredAt: null,
            errorMessage: null,
          },
        });
        await tx.campaignContact.update({
          where: { id: input.campaignContactId },
          data: { status: "SENT", sentAt: input.sentAt, errorMessage: null },
        });
        if (!input.recovered) {
          await tx.emailAccount.update({
            where: { id: input.accountId },
            data: {
              sentToday: input.sentToday,
              sentTodayDate: input.sentTodayDate,
              lastSentAt: input.sentAt,
              consecutiveFailures: 0,
              cooldownUntil: null,
              lastError: null,
            },
          });
        }
        await tx.emailEvent.create({
          data: {
            emailMessageId: input.messageId,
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
          },
        });
      });
    },

    async markRetry(input) {
      await prisma.$transaction(async (tx) => {
        const msg = await tx.emailMessage.findUnique({
          where: { id: input.messageId },
        });
        if (msg) {
          assertEmailTransition(msg.status as EmailJobStatus, "SCHEDULED");
        }
        await tx.emailMessage.update({
          where: { id: input.messageId },
          data: {
            status: "SCHEDULED",
            nextRetryAt: input.nextRetryAt,
            lockAcquiredAt: null,
            errorMessage: input.errorMessage,
          },
        });
        await tx.campaignContact.update({
          where: { id: input.campaignContactId },
          data: { status: "SCHEDULED", errorMessage: input.errorMessage },
        });
        await tx.emailEvent.create({
          data: {
            emailMessageId: input.messageId,
            campaignId: input.campaignId,
            contactId: input.contactId,
            emailAccountId: input.accountId,
            eventType: "retry",
            details: {
              attempt: input.attemptCount,
              next_retry_at: input.nextRetryAt.toISOString(),
              error: input.errorMessage,
            },
          },
        });
      });
    },

    async markFailed(input) {
      const now = new Date();
      await prisma.$transaction(async (tx) => {
        const msg = await tx.emailMessage.findUnique({
          where: { id: input.messageId },
        });
        if (msg) {
          assertEmailTransition(msg.status as EmailJobStatus, "FAILED");
        }
        await tx.emailMessage.update({
          where: { id: input.messageId },
          data: {
            status: "FAILED",
            lockAcquiredAt: null,
            errorMessage: input.errorMessage,
          },
        });
        await tx.campaignContact.update({
          where: { id: input.campaignContactId },
          data: {
            status: "FAILED",
            failedAt: now,
            errorMessage: input.errorMessage,
          },
        });
        await tx.emailEvent.create({
          data: {
            emailMessageId: input.messageId,
            campaignId: input.campaignId,
            contactId: input.contactId,
            emailAccountId: input.accountId,
            eventType: "failed",
            details: (input.details || { error: input.errorMessage }) as any,
          },
        });
      });
    },

    async markReplied(input) {
      await prisma.$transaction(async (tx) => {
        const msg = await tx.emailMessage.findUnique({
          where: { id: input.messageId },
        });
        if (!msg || !["SENT", "OPENED"].includes(msg.status)) return;
        assertEmailTransition(msg.status as EmailJobStatus, "REPLIED");

        await tx.emailMessage.update({
          where: { id: input.messageId },
          data: {
            status: "REPLIED",
            repliedAt: input.repliedAt,
            replySnippet: input.replySnippet,
            replyMessageId: input.replyMessageId,
          },
        });
        await tx.campaignContact.updateMany({
          where: {
            id: input.campaignContactId,
            status: { in: ["SENT", "OPENED"] },
          },
          data: { status: "REPLIED", repliedAt: input.repliedAt },
        });
        await tx.emailEvent.create({
          data: {
            emailMessageId: input.messageId,
            campaignId: input.campaignId,
            contactId: input.contactId,
            emailAccountId: input.accountId,
            eventType: "reply_detected",
            details: {
              provider_thread_id: input.providerThreadId,
              reply_message_id: input.replyMessageId,
              from: input.from,
            },
          },
        });
      });
    },

    async markBounced(input) {
      await prisma.$transaction(async (tx) => {
        const msg = await tx.emailMessage.findUnique({
          where: { id: input.messageId },
        });
        if (!msg || !["SENT", "OPENED"].includes(msg.status)) return;
        assertEmailTransition(msg.status as EmailJobStatus, "BOUNCED");

        await tx.emailMessage.update({
          where: { id: input.messageId },
          data: {
            status: "BOUNCED",
            bouncedAt: input.bouncedAt,
            errorMessage: input.errorMessage,
          },
        });
        await tx.campaignContact.updateMany({
          where: {
            id: input.campaignContactId,
            status: { in: ["SENT", "OPENED"] },
          },
          data: { status: "BOUNCED", errorMessage: input.errorMessage },
        });
        await tx.emailEvent.create({
          data: {
            emailMessageId: input.messageId,
            campaignId: input.campaignId,
            contactId: input.contactId,
            emailAccountId: input.accountId,
            eventType: "bounced",
            details: { bounce_message_id: input.bounceMessageId },
          },
        });
      });
    },

    async recordOpen(trackingId, now) {
      const msg = await prisma.emailMessage.findUnique({
        where: { trackingId },
        include: { campaign: true },
      });
      if (!msg || !msg.campaign.openTrackingEnabled) {
        return { recorded: false };
      }

      await prisma.$transaction(async (tx) => {
        await tx.emailMessage.update({
          where: { id: msg.id },
          data: {
            openedAt: msg.openedAt ?? now,
            lastOpenedAt: now,
            openCount: { increment: 1 },
          },
        });
        await tx.campaignContact.updateMany({
          where: { id: msg.campaignContactId, status: "SENT" },
          data: { status: "OPENED" },
        });
        await tx.emailEvent.create({
          data: {
            emailMessageId: msg.id,
            campaignId: msg.campaignId,
            contactId: msg.contactId,
            emailAccountId: msg.emailAccountId,
            eventType: "open_detected",
            details: { open_count: msg.openCount + 1 },
          },
        });
      });

      return {
        recorded: true,
        emailMessageId: msg.id,
        campaignId: msg.campaignId,
        contactId: msg.contactId,
      };
    },
  };

  let lastLogPruneMs = 0;
  const LOG_RETENTION_DAYS = 14;
  const LOG_PRUNE_INTERVAL_MS = 6 * 60 * 60 * 1000;

  const system: ISystemRepository = {
    async getSetting(key, fallback = null) {
      const row = await prisma.systemSetting.findUnique({ where: { key } });
      return row ? row.value : fallback;
    },

    async setSetting(key, value) {
      await prisma.systemSetting.upsert({
        where: { key },
        update: { value: String(value) },
        create: { key, value: String(value) },
      });
    },

    async isKillSwitchActive() {
      const val = await system.getSetting("global_kill_switch", "false");
      return val === "true";
    },

    async createLog(entry) {
      await prisma.systemLog.create({
        data: {
          level: entry.level as LogLevel,
          component: entry.component,
          message: entry.message,
          requestId: entry.requestId,
          campaignId: entry.campaignId,
          contactId: entry.contactId,
          emailMessageId: entry.emailMessageId,
          accountId: entry.accountId,
          operation: entry.operation,
          durationMs: entry.durationMs,
          errorCode: entry.errorCode,
          context: entry.context as any,
        },
      });
      const nowMs = Date.now();
      if (nowMs - lastLogPruneMs > LOG_PRUNE_INTERVAL_MS) {
        lastLogPruneMs = nowMs;
        const cutoff = new Date(
          nowMs - LOG_RETENTION_DAYS * 24 * 60 * 60 * 1000,
        );
        prisma.systemLog
          .deleteMany({ where: { createdAt: { lt: cutoff } } })
          .catch(() => {});
      }
    },

    async listLogs(filters) {
      const limit = Math.min(500, Math.max(1, Number(filters.limit) || 100));
      const rows = await prisma.systemLog.findMany({
        where: {
          ...(filters.level && ["info", "warn", "error"].includes(filters.level)
            ? { level: filters.level as LogLevel }
            : {}),
          ...(filters.campaignId ? { campaignId: filters.campaignId } : {}),
        },
        orderBy: { id: "desc" },
        take: limit,
      });
      return rows.map((r) => ({
        ...r,
        level: r.level as LogLevel,
        context: (r.context as Record<string, unknown>) || {},
      }));
    },
  };

  const blocklist: IBlocklistRepository = {
    async findAll() {
      return prisma.blockedContact.findMany({
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      });
    },

    async listBlockedEmails() {
      const rows = await prisma.blockedContact.findMany({
        select: { email: true },
      });
      return new Set(rows.map((r) => normalizePrimaryEmail(r.email)));
    },

    async isBlocked(email) {
      const norm = normalizePrimaryEmail(email);
      if (!norm) return false;
      const row = await prisma.blockedContact.findUnique({
        where: { email: norm },
        select: { id: true },
      });
      return Boolean(row);
    },

    async blockEmail(email, reason = "") {
      const norm = normalizePrimaryEmail(email);
      const blocked = await prisma.blockedContact.upsert({
        where: { email: norm },
        update: { reason: reason.trim() },
        create: { email: norm, reason: reason.trim() },
      });

      // Immediately cancel any QUEUED or SCHEDULED campaign jobs for this email
      const matchingContacts = await prisma.contact.findMany({
        where: {
          OR: [
            { email: norm },
            { email: { startsWith: `${norm.split("@")[0]}+`, mode: "insensitive" } },
          ],
        },
        select: { id: true, email: true },
      });
      const matchingIds = matchingContacts
        .filter((c) => normalizePrimaryEmail(c.email) === norm)
        .map((c) => c.id);

      let cancelledPendingCount = 0;
      if (matchingIds.length > 0) {
        await prisma.$transaction(async (tx) => {
          const pendingMsgs = await tx.emailMessage.findMany({
            where: {
              contactId: { in: matchingIds },
              status: { in: ["QUEUED", "SCHEDULED"] },
            },
            select: { id: true, campaignId: true, contactId: true },
          });
          const ccUpd = await tx.campaignContact.updateMany({
            where: {
              contactId: { in: matchingIds },
              status: { in: ["QUEUED", "SCHEDULED"] },
            },
            data: {
              status: "CANCELLED",
              errorMessage: "Blocked by global campaign blocklist",
            },
          });
          await tx.emailMessage.updateMany({
            where: {
              contactId: { in: matchingIds },
              status: { in: ["QUEUED", "SCHEDULED"] },
            },
            data: {
              status: "CANCELLED",
              errorMessage: "Blocked by global campaign blocklist",
            },
          });
          if (pendingMsgs.length > 0) {
            await tx.emailEvent.createMany({
              data: pendingMsgs.map((m) => ({
                emailMessageId: m.id,
                campaignId: m.campaignId,
                contactId: m.contactId,
                eventType: "cancelled",
                details: { reason: "blocked_contact" },
              })),
            });
          }
          cancelledPendingCount = ccUpd.count;
        });
      }

      return { blocked, cancelledPendingCount };
    },

    async unblockById(id) {
      const existing = await prisma.blockedContact.findUnique({ where: { id } });
      if (!existing) throw new NotFoundError("Blocked contact not found");
      await prisma.blockedContact.delete({ where: { id } });
    },
  };

  return {
    contacts,
    accounts,
    campaigns,
    messages,
    blocklist,
    system,
    async close() {
      await prisma.$disconnect();
    },
  };
}
