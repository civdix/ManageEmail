import type {
  AccountStatus,
  AuthStatus,
  BlockedContactRecord,
  CampaignAttachmentData,
  CampaignContactRecord,
  CampaignRecord,
  CampaignStatus,
  ContactRecord,
  EmailAccountRecord,
  EmailEventRecord,
  EmailJobStatus,
  EmailMessageRecord,
  LogLevel,
  SystemLogRecord,
} from "../types/domain.js";

export interface CampaignStats {
  total_contacts: number;
  queued: number;
  scheduled: number;
  sending: number;
  sent: number;
  remaining: number;
  failed: number;
  bounced: number;
  cancelled: number;
  open_detected: number;
  replies: number;
}

export interface ContactListRow extends ContactRecord {
  campaign_contact_id: number | null;
  campaign_id: number | null;
  campaign_name: string | null;
  campaign_status: EmailJobStatus | null;
  scheduled_at: string | null;
  sent_at: string | null;
  replied_at: string | null;
  failed_at: string | null;
  error_message: string | null;
  email_message_id: number | null;
  opened_at: string | null;
  last_opened_at: string | null;
  open_count: number;
  bounced_at: string | null;
  provider_thread_id: string | null;
  provider_message_id: string | null;
  reply_snippet: string | null;
}

export interface CampaignContactDetailRow extends ContactRecord {
  campaign_contact_id: number;
  campaign_status: EmailJobStatus;
  scheduled_at: string | null;
  sent_at: string | null;
  failed_at: string | null;
  replied_at: string | null;
  error_message: string | null;
  email_message_id: number | null;
  rendered_subject: string | null;
  rendered_body: string | null;
  provider_message_id: string | null;
  provider_thread_id: string | null;
  opened_at: string | null;
  last_opened_at: string | null;
  open_count: number;
  bounced_at: string | null;
  reply_snippet: string | null;
  is_dry_run: number;
  sent_from_email: string | null;
}

export interface DueJobCandidate {
  message: EmailMessageRecord;
  contact: ContactRecord;
  campaign: CampaignRecord;
  campaignContact: CampaignContactRecord;
}

export interface ReplyPollCandidate {
  message: EmailMessageRecord;
  accountEmail: string;
  accountStatus: AccountStatus;
}

export interface DomainContactCount {
  domain: string;
  count: number;
}

export interface IContactRepository {
  findAll(filters: {
    search?: string;
    domain?: string;
    campaignId?: number;
    status?: string;
    limit?: number;
    offset?: number;
  }): Promise<ContactListRow[]>;
  findUnique(
    searchOrFilters?:
      | string
      | {
          search?: string;
          domain?: string;
          excludeCampaignId?: number;
          limit?: number;
          offset?: number;
        },
  ): Promise<ContactRecord[]>;
  countContacts(filters?: {
    search?: string;
    domain?: string;
    excludeCampaignId?: number;
    campaignId?: number;
    status?: string;
  }): Promise<number>;
  listDomainStats(): Promise<DomainContactCount[]>;
  findById(id: number): Promise<ContactRecord | null>;
  listAllEmails(): Promise<string[]>;
  createOrUpdate(input: {
    name: string;
    email: string;
    company: string;
    role: string;
    jobUrl: string;
    linkedinUrl: string;
    source: string;
    customFields?: Record<string, unknown>;
  }): Promise<ContactRecord>;
  upsertManyFromCsv(
    items: Array<{
      action: "insert" | "update";
      name: string;
      email: string;
      company: string;
      role: string;
      job_url: string;
      linkedin_url: string;
      raw: Record<string, unknown>;
    }>,
  ): Promise<{ inserted: number; updated: number; importedContactIds: number[] }>;
}

export interface IAccountRepository {
  findAll(): Promise<EmailAccountRecord[]>;
  findById(id: number): Promise<EmailAccountRecord | null>;
  findEligibleForCampaign(
    campaignId: number,
    now: Date,
  ): Promise<EmailAccountRecord[]>;
  upsertOAuth(input: {
    email: string;
    displayName: string;
    encryptedCredentials: string;
    dailyLimit: number;
    todayKey: string;
  }): Promise<{ account: EmailAccountRecord; isNew: boolean }>;
  updateSettings(
    id: number,
    data: { dailyLimit?: number; displayName?: string },
  ): Promise<EmailAccountRecord>;
  updateCredentials(
    id: number,
    encryptedCredentials: string,
    authStatus: AuthStatus,
  ): Promise<void>;
  updateStatus(
    id: number,
    data: {
      status?: AccountStatus;
      authStatus?: AuthStatus;
      consecutiveFailures?: number;
      cooldownUntil?: Date | null;
      lastError?: string | null;
      lastReplySyncAt?: Date;
    },
  ): Promise<EmailAccountRecord>;
  recordSent(
    id: number,
    sentToday: number,
    sentTodayDate: string,
    sentAt: Date,
  ): Promise<void>;
  remove(id: number): Promise<void>;
}

export interface CampaignListFilters {
  status?: CampaignStatus;
  search?: string;
  limit?: number;
  offset?: number;
}

export interface CampaignContactFilters {
  statuses?: EmailJobStatus[];
  search?: string;
  limit?: number;
  offset?: number;
}

export interface ICampaignRepository {
  findAll(options?: CampaignListFilters): Promise<CampaignRecord[]>;
  count(options?: Omit<CampaignListFilters, "limit" | "offset">): Promise<number>;
  findById(id: number): Promise<CampaignRecord | null>;
  findRunningIds(): Promise<number[]>;
  create(input: {
    name: string;
    description: string;
    subjectTemplate: string;
    bodyTemplate: string;
    timezone: string;
    startDate: string | null;
    startTime: string;
    endTime: string;
    daysOfWeek: number[];
    dailyLimit: number;
    minIntervalSeconds: number;
    maxIntervalSeconds: number;
    openTrackingEnabled: boolean;
    accountIds?: number[];
    contactIds?: number[];
  }): Promise<CampaignRecord>;
  update(
    id: number,
    input: Partial<{
      name: string;
      description: string;
      subjectTemplate: string;
      bodyTemplate: string;
      timezone: string;
      startDate: string | null;
      startTime: string;
      endTime: string;
      daysOfWeek: number[];
      dailyLimit: number;
      minIntervalSeconds: number;
      maxIntervalSeconds: number;
      openTrackingEnabled: boolean;
      accountIds: number[];
    }>,
  ): Promise<CampaignRecord>;
  delete(id: number): Promise<void>;
  getAccounts(campaignId: number): Promise<EmailAccountRecord[]>;
  getStats(campaignId: number): Promise<CampaignStats>;
  getStatsMap(campaignIds: number[]): Promise<Map<number, CampaignStats>>;
  getContactCount(campaignId: number): Promise<number>;
  getFirstContact(campaignId: number): Promise<ContactRecord | null>;
  getPendingContactsForScheduling(
    campaignId: number,
    options?: { afterId?: number; limit?: number },
  ): Promise<Array<{ campaignContact: CampaignContactRecord; contact: ContactRecord }>>;
  getScheduledOrSentTimestamps(campaignId: number): Promise<Date[]>;
  addContacts(campaignId: number, contactIds: number[]): Promise<number>;
  addMatchingContacts(
    campaignId: number,
    filters: { search?: string; domain?: string },
  ): Promise<{ added: number; blockedSkipped: number }>;
  getContactsWithMessages(
    campaignId: number,
    options?: CampaignContactFilters,
  ): Promise<CampaignContactDetailRow[]>;
  countContactsWithMessages(
    campaignId: number,
    options?: Omit<CampaignContactFilters, "limit" | "offset">,
  ): Promise<number>;
  getContactIds(campaignId: number): Promise<number[]>;
  getEvents(
    campaignId: number,
    limit?: number,
  ): Promise<Array<EmailEventRecord & { contact_email: string | null; contact_name: string | null }>>;
  setStatus(campaignId: number, status: CampaignStatus): Promise<CampaignRecord>;
  pauseAllActive(): Promise<number>;
  cancelPendingForCampaign(campaignId: number): Promise<number>;
  cancelContact(campaignId: number, contactId: number): Promise<void>;
  completeIfNoPending(campaignId: number): Promise<boolean>;
  setAttachment(
    campaignId: number,
    attachment: CampaignAttachmentData,
  ): Promise<CampaignRecord>;
  clearAttachment(campaignId: number): Promise<CampaignRecord>;
  getAttachment(campaignId: number): Promise<CampaignAttachmentData | null>;
}

export interface IBlocklistRepository {
  findAll(): Promise<BlockedContactRecord[]>;
  listBlockedEmails(): Promise<Set<string>>;
  isBlocked(email: string): Promise<boolean>;
  blockEmail(
    email: string,
    reason?: string,
  ): Promise<{ blocked: BlockedContactRecord; cancelledPendingCount: number }>;
  unblockById(id: number): Promise<void>;
}

export interface IMessageRepository {
  findById(id: number): Promise<EmailMessageRecord | null>;
  findByCampaign(campaignId: number): Promise<EmailMessageRecord[]>;
  findScheduledByContactIds(
    campaignId: number,
    contactIds: number[],
  ): Promise<EmailMessageRecord[]>;
  findNextDueScheduled(now: Date): Promise<DueJobCandidate | null>;
  findStuckSending(cutoff: Date): Promise<EmailMessageRecord[]>;
  findThreadsToPollReplies(limit: number): Promise<ReplyPollCandidate[]>;
  countSentForCampaignSince(campaignId: number): Promise<Date[]>;
  applyScheduleResults(input: {
    campaignId: number;
    invalid: Array<{ campaignContactId: number; contactId: number; reason: string }>;
    valid: Array<{
      campaignContactId: number;
      contactId: number;
      email: string;
      subject: string;
      body: string;
      scheduledAt: Date;
      trackingId: string | null;
    }>;
  }): Promise<{ scheduledCount: number; failedValidationCount: number }>;
  claimForSending(input: {
    messageId: number;
    campaignId: number;
    campaignContactId: number;
    accountId: number;
    rfcMessageId: string;
    subject: string;
    body: string;
    now: Date;
  }): Promise<boolean>;
  markSent(input: {
    messageId: number;
    campaignId: number;
    contactId: number;
    campaignContactId: number;
    accountId: number;
    providerMessageId: string;
    providerThreadId: string;
    rfcMessageId: string;
    isDryRun: boolean;
    sentAt: Date;
    sentToday: number;
    sentTodayDate: string;
    recovered?: boolean;
  }): Promise<void>;
  markRetry(input: {
    messageId: number;
    campaignId: number;
    contactId: number;
    campaignContactId: number;
    accountId: number;
    attemptCount: number;
    nextRetryAt: Date;
    errorMessage: string;
  }): Promise<void>;
  markFailed(input: {
    messageId: number;
    campaignId: number;
    contactId: number;
    campaignContactId: number;
    accountId: number | null;
    errorMessage: string;
    details?: Record<string, unknown>;
  }): Promise<void>;
  markReplied(input: {
    messageId: number;
    campaignId: number;
    contactId: number;
    campaignContactId: number;
    accountId: number;
    repliedAt: Date;
    replySnippet: string;
    replyMessageId: string;
    providerThreadId: string;
    from: string;
  }): Promise<void>;
  markBounced(input: {
    messageId: number;
    campaignId: number;
    contactId: number;
    campaignContactId: number;
    accountId: number;
    bouncedAt: Date;
    errorMessage: string;
    bounceMessageId: string;
  }): Promise<void>;
  recordOpen(trackingId: string, now: Date): Promise<{ recorded: boolean; emailMessageId?: number; campaignId?: number; contactId?: number }>;
}

export interface ISystemRepository {
  getSetting(key: string, fallback?: string | null): Promise<string | null>;
  setSetting(key: string, value: string): Promise<void>;
  isKillSwitchActive(): Promise<boolean>;
  createLog(entry: {
    level: LogLevel;
    component: string;
    message: string;
    requestId: string | null;
    campaignId: number | null;
    contactId: number | null;
    emailMessageId: number | null;
    accountId: number | null;
    operation: string | null;
    durationMs: number | null;
    errorCode: string | null;
    context: Record<string, unknown>;
  }): Promise<void>;
  listLogs(filters: {
    level?: string;
    campaignId?: number;
    limit?: number;
  }): Promise<SystemLogRecord[]>;
}

export interface IRepositoryBundle {
  contacts: IContactRepository;
  accounts: IAccountRepository;
  campaigns: ICampaignRepository;
  messages: IMessageRepository;
  blocklist: IBlocklistRepository;
  system: ISystemRepository;
  close(): Promise<void>;
}
