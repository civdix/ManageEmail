export const CAMPAIGN_STATUSES = [
  "DRAFT",
  "SCHEDULED",
  "RUNNING",
  "PAUSED",
  "COMPLETED",
  "CANCELLED",
  "FAILED",
] as const;

export type CampaignStatus = (typeof CAMPAIGN_STATUSES)[number];

export const EMAIL_JOB_STATUSES = [
  "QUEUED",
  "SCHEDULED",
  "SENDING",
  "SENT",
  "FAILED",
  "BOUNCED",
  "OPENED",
  "REPLIED",
  "CANCELLED",
] as const;

export type EmailJobStatus = (typeof EMAIL_JOB_STATUSES)[number];

export type AccountStatus =
  | "ACTIVE"
  | "PAUSED"
  | "AUTH_ERROR"
  | "RATE_LIMITED"
  | "DISCONNECTED";

export type AuthStatus = "CONNECTED" | "EXPIRED" | "REVOKED" | "ERROR";

export type EmailEventType =
  | "queued"
  | "scheduled"
  | "sending"
  | "sent"
  | "delivery_detected"
  | "open_detected"
  | "reply_detected"
  | "bounced"
  | "failed"
  | "retry"
  | "cancelled";

export type LogLevel = "info" | "warn" | "error";

export interface ContactRecord {
  id: number;
  name: string;
  email: string;
  company: string;
  role: string;
  jobUrl: string;
  linkedinUrl: string;
  source: string;
  customFields: Record<string, unknown>;
  createdAt: Date;
  updatedAt: Date;
}

export interface EmailAccountRecord {
  id: number;
  email: string;
  displayName: string;
  provider: string;
  authType: string;
  encryptedCredentials: string;
  dailyLimit: number;
  sentToday: number;
  sentTodayDate: string;
  lastSentAt: Date | null;
  status: AccountStatus;
  authStatus: AuthStatus;
  consecutiveFailures: number;
  cooldownUntil: Date | null;
  lastError: string | null;
  lastReplySyncAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface SanitizedEmailAccount {
  id: number;
  email: string;
  display_name: string;
  provider: string;
  auth_type: string;
  status: AccountStatus;
  auth_status: AuthStatus;
  daily_limit: number;
  sent_today: number;
  remaining_capacity: number;
  last_sent_at: string | null;
  consecutive_failures: number;
  cooldown_until: string | null;
  last_error: string | null;
  last_reply_sync_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface CampaignRecord {
  id: number;
  name: string;
  description: string;
  subjectTemplate: string;
  bodyTemplate: string;
  status: CampaignStatus;
  timezone: string;
  startDate: string | null;
  startTime: string;
  endTime: string;
  daysOfWeek: number[];
  dailyLimit: number;
  minIntervalSeconds: number;
  maxIntervalSeconds: number;
  openTrackingEnabled: boolean;
  attachmentName: string | null;
  attachmentMime: string | null;
  attachmentSize: number;
  lastError: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface CampaignAttachmentData {
  filename: string;
  contentType: string;
  data: Buffer;
}

export interface BlockedContactRecord {
  id: number;
  email: string;
  reason: string;
  createdAt: Date;
}

export interface CampaignContactRecord {
  id: number;
  campaignId: number;
  contactId: number;
  status: EmailJobStatus;
  scheduledAt: Date | null;
  sentAt: Date | null;
  failedAt: Date | null;
  repliedAt: Date | null;
  errorMessage: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface EmailMessageRecord {
  id: number;
  campaignId: number;
  contactId: number;
  campaignContactId: number;
  emailAccountId: number | null;
  sendKey: string;
  trackingId: string | null;
  providerMessageId: string | null;
  providerThreadId: string | null;
  rfcMessageId: string | null;
  recipient: string;
  subject: string;
  body: string;
  status: EmailJobStatus;
  attemptCount: number;
  nextRetryAt: Date | null;
  lockAcquiredAt: Date | null;
  isDryRun: boolean;
  scheduledAt: Date | null;
  sentAt: Date | null;
  deliveredAt: Date | null;
  openedAt: Date | null;
  lastOpenedAt: Date | null;
  openCount: number;
  repliedAt: Date | null;
  replySnippet: string | null;
  replyMessageId: string | null;
  bouncedAt: Date | null;
  errorMessage: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface EmailEventRecord {
  id: number;
  emailMessageId: number | null;
  campaignId: number | null;
  contactId: number | null;
  emailAccountId: number | null;
  eventType: EmailEventType;
  details: Record<string, unknown>;
  createdAt: Date;
}

export interface SystemLogRecord {
  id: number;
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
  createdAt: Date;
}
