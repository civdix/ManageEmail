import crypto from "node:crypto";
import type {
  IBlocklistRepository,
  ICampaignRepository,
  IMessageRepository,
} from "../repositories/interfaces.js";
import { normalizePrimaryEmail } from "../utils/email.js";
import type { AppLogger } from "../utils/logger.js";
import { NotFoundError, ValidationError } from "../utils/errors.js";
import { renderEmailTemplate } from "./templateService.js";

const WEEKDAY_MAP: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

export function isValidTimeZone(timeZone: string): boolean {
  try {
    Intl.DateTimeFormat("en-US", { timeZone });
    return true;
  } catch {
    return false;
  }
}

const ZONED_FORMATTER_CACHE = new Map<string, Intl.DateTimeFormat>();

function getZonedFormatter(timeZone: string): Intl.DateTimeFormat {
  let fmt = ZONED_FORMATTER_CACHE.get(timeZone);
  if (!fmt) {
    if (ZONED_FORMATTER_CACHE.size >= 100) {
      ZONED_FORMATTER_CACHE.clear();
    }
    fmt = new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      weekday: "short",
      hour12: false,
    });
    ZONED_FORMATTER_CACHE.set(timeZone, fmt);
  }
  return fmt;
}

export function getZonedParts(date: Date, timeZone: string) {
  const formatter = getZonedFormatter(timeZone);
  const parts: Record<string, string> = {};
  for (const part of formatter.formatToParts(date)) {
    if (part.type !== "literal") {
      parts[part.type] = part.value;
    }
  }
  const hour = Number(parts.hour === "24" ? "0" : parts.hour);
  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    hour,
    minute: Number(parts.minute),
    second: Number(parts.second),
    weekday: WEEKDAY_MAP[parts.weekday] ?? 0,
    dateKey: `${parts.year}-${parts.month}-${parts.day}`,
  };
}

export function zonedDateTimeToUtc(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
  timeZone: string,
): Date {
  const targetAsUtc = Date.UTC(year, month - 1, day, hour, minute, second);
  let guess = targetAsUtc;
  for (let i = 0; i < 2; i += 1) {
    const p = getZonedParts(new Date(guess), timeZone);
    const actualAsUtc = Date.UTC(
      p.year,
      p.month - 1,
      p.day,
      p.hour,
      p.minute,
      p.second,
    );
    const diff = targetAsUtc - actualAsUtc;
    if (diff === 0) break;
    guess += diff;
  }
  return new Date(guess);
}

export function addDaysToYmd(
  year: number,
  month: number,
  day: number,
  deltaDays: number,
) {
  const d = new Date(Date.UTC(year, month - 1, day + deltaDays, 12, 0, 0));
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth() + 1,
    day: d.getUTCDate(),
  };
}

export function parseTimeHm(hm: string): { hour: number; minute: number } {
  const match = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(String(hm || "").trim());
  if (!match) {
    throw new ValidationError(`Invalid HH:MM time format: ${hm}`);
  }
  return { hour: Number(match[1]), minute: Number(match[2]) };
}

export function deterministicIntervalSeconds(
  campaignId: number,
  contactId: number,
  minSeconds: number,
  maxSeconds: number,
): number {
  const minVal = Math.max(0, Number(minSeconds) || 0);
  const maxVal = Math.max(minVal, Number(maxSeconds) || minVal);
  if (minVal === maxVal) return minVal;
  const hash = crypto
    .createHash("sha256")
    .update(`${campaignId}:${contactId}`)
    .digest();
  const fraction = hash.readUInt32BE(0) / 0xffffffff;
  return minVal + Math.round(fraction * (maxVal - minVal));
}

function computeSendSlotsInternal(input: {
  campaign: {
    id: number;
    timezone?: string;
    startDate?: string | null;
    start_date?: string | null;
    startTime?: string;
    start_time?: string;
    endTime?: string;
    end_time?: string;
    daysOfWeek?: number[];
    days_of_week?: number[];
    dailyLimit?: number;
    daily_limit?: number;
    minIntervalSeconds?: number;
    min_interval_seconds?: number;
    maxIntervalSeconds?: number;
    max_interval_seconds?: number;
  };
  contacts: Array<{ id: number }>;
  now?: Date;
  initialCursorTime?: Date;
  existingSentCountsByDate?: Map<string, number>;
}) {
  const { campaign, contacts } = input;
  const now = input.now || new Date();
  const timeZone = campaign.timezone || "Asia/Kolkata";
  if (!isValidTimeZone(timeZone)) {
    throw new ValidationError(`Unsupported timezone: ${timeZone}`);
  }

  const startHm = parseTimeHm(
    campaign.startTime || campaign.start_time || "09:00",
  );
  const endHm = parseTimeHm(campaign.endTime || campaign.end_time || "18:00");
  if (endHm.hour * 60 + endHm.minute <= startHm.hour * 60 + startHm.minute) {
    throw new ValidationError("Campaign end_time must be after start_time");
  }

  const daysArr = campaign.daysOfWeek || campaign.days_of_week || [1, 2, 3, 4, 5];
  const allowedDays = new Set(daysArr.map(Number));
  if (allowedDays.size === 0) {
    throw new ValidationError("At least one day of the week must be enabled");
  }

  const dailyLimit = Math.max(
    1,
    Number(campaign.dailyLimit ?? campaign.daily_limit ?? 50),
  );
  const minInterval = Math.max(
    0,
    Number(campaign.minIntervalSeconds ?? campaign.min_interval_seconds ?? 0),
  );
  const maxInterval = Math.max(
    minInterval,
    Number(
      campaign.maxIntervalSeconds ??
        campaign.max_interval_seconds ??
        minInterval,
    ),
  );

  let cursor =
    input.initialCursorTime instanceof Date
      ? new Date(input.initialCursorTime.getTime())
      : new Date(now.getTime());
  const startDate = campaign.startDate ?? campaign.start_date;
  if (
    !input.initialCursorTime &&
    startDate &&
    /^\d{4}-\d{2}-\d{2}$/.test(startDate)
  ) {
    const [sy, sm, sd] = startDate.split("-").map(Number);
    const campaignStartUtc = zonedDateTimeToUtc(
      sy,
      sm,
      sd,
      startHm.hour,
      startHm.minute,
      0,
      timeZone,
    );
    if (campaignStartUtc.getTime() > cursor.getTime()) {
      cursor = campaignStartUtc;
    }
  }

  const countsByDate = new Map(input.existingSentCountsByDate || []);
  const slots: Array<{ contactId: number; scheduledAt: Date; dateKey: string }> =
    [];

  let cachedDay: {
    dateKey: string;
    weekday: number;
    winStartMs: number;
    winEndMs: number;
    nextDayProbeMs: number;
  } | null = null;

  const getDayWindow = (probe: Date) => {
    const p = getZonedParts(probe, timeZone);
    if (cachedDay && cachedDay.dateKey === p.dateKey) {
      return cachedDay;
    }
    const winStartMs = zonedDateTimeToUtc(
      p.year,
      p.month,
      p.day,
      startHm.hour,
      startHm.minute,
      0,
      timeZone,
    ).getTime();
    const winEndMs = zonedDateTimeToUtc(
      p.year,
      p.month,
      p.day,
      endHm.hour,
      endHm.minute,
      0,
      timeZone,
    ).getTime();
    const nextDay = addDaysToYmd(p.year, p.month, p.day, 1);
    const nextDayProbeMs = zonedDateTimeToUtc(
      nextDay.year,
      nextDay.month,
      nextDay.day,
      startHm.hour,
      startHm.minute,
      0,
      timeZone,
    ).getTime();
    cachedDay = {
      dateKey: p.dateKey,
      weekday: p.weekday,
      winStartMs,
      winEndMs,
      nextDayProbeMs,
    };
    return cachedDay;
  };

  const advanceToNextEligibleWindow = (fromDate: Date) => {
    let probeMs = fromDate.getTime();
    for (let safety = 0; safety < 1500; safety += 1) {
      const day = getDayWindow(new Date(probeMs));
      const usedToday = countsByDate.get(day.dateKey) || 0;

      if (allowedDays.has(day.weekday) && usedToday < dailyLimit) {
        const candidateMs = probeMs < day.winStartMs ? day.winStartMs : probeMs;
        if (candidateMs <= day.winEndMs) {
          return { slot: new Date(candidateMs), dateKey: day.dateKey };
        }
      }

      probeMs = day.nextDayProbeMs;
    }
    throw new ValidationError(
      "Could not find an eligible sending window within 1500 days",
    );
  };

  let nextAllowedTime = cursor;
  for (const contact of contacts) {
    const { slot, dateKey } = advanceToNextEligibleWindow(nextAllowedTime);
    slots.push({
      contactId: contact.id,
      scheduledAt: slot,
      dateKey,
    });
    countsByDate.set(dateKey, (countsByDate.get(dateKey) || 0) + 1);
    const intervalSec = deterministicIntervalSeconds(
      campaign.id,
      contact.id,
      minInterval,
      maxInterval,
    );
    nextAllowedTime = new Date(slot.getTime() + intervalSec * 1000);
  }

  return { slots, nextCursorTime: nextAllowedTime, countsByDate };
}

export function computeSendSlots(input: {
  campaign: {
    id: number;
    timezone?: string;
    startDate?: string | null;
    start_date?: string | null;
    startTime?: string;
    start_time?: string;
    endTime?: string;
    end_time?: string;
    daysOfWeek?: number[];
    days_of_week?: number[];
    dailyLimit?: number;
    daily_limit?: number;
    minIntervalSeconds?: number;
    min_interval_seconds?: number;
    maxIntervalSeconds?: number;
    max_interval_seconds?: number;
  };
  contacts: Array<{ id: number }>;
  now?: Date;
  existingSentCountsByDate?: Map<string, number>;
}) {
  return computeSendSlotsInternal(input).slots;
}

export function createSchedulerService(
  campaignRepo: ICampaignRepository,
  messageRepo: IMessageRepository,
  logger?: AppLogger,
  blocklistRepo?: IBlocklistRepository,
) {
  return {
    async scheduleCampaign(
      campaignId: number,
      options: {
        now?: Date;
        batchSize?: number;
        maxBatches?: number;
        afterId?: number;
        initialCursorTime?: Date;
        countsByDate?: Map<string, number>;
      } = {},
    ) {
      const now = options.now instanceof Date ? options.now : new Date();
      const batchSize = Math.max(50, Math.min(1000, options.batchSize || 500));
      const campaign = await campaignRepo.findById(campaignId);
      if (!campaign) throw new NotFoundError("Campaign not found");

      const assignedAccounts = await campaignRepo.getAccounts(campaign.id);
      if (assignedAccounts.length === 0) {
        throw new ValidationError(
          "Campaign requires at least one connected sending email account",
        );
      }

      const blockedEmails = blocklistRepo
        ? await blocklistRepo.listBlockedEmails()
        : new Set<string>();

      const countsByDate = options.countsByDate || new Map<string, number>();
      if (!options.countsByDate) {
        const existingTimestamps =
          await campaignRepo.getScheduledOrSentTimestamps(campaign.id);
        const tz = campaign.timezone || "Asia/Kolkata";
        for (const ts of existingTimestamps) {
          const key = getZonedParts(ts, tz).dateKey;
          countsByDate.set(key, (countsByDate.get(key) || 0) + 1);
        }
      }

      let afterId = options.afterId ?? 0;
      let cursorTime = options.initialCursorTime;
      let totalScheduledCount = 0;
      let totalFailedValidationCount = 0;
      let batchesProcessed = 0;
      let hasMore = false;

      while (true) {
        if (
          options.maxBatches !== undefined &&
          batchesProcessed >= options.maxBatches
        ) {
          const peek = await campaignRepo.getPendingContactsForScheduling(
            campaign.id,
            { afterId, limit: 1 },
          );
          hasMore = peek.length > 0;
          break;
        }

        const pendingRows = await campaignRepo.getPendingContactsForScheduling(
          campaign.id,
          { afterId, limit: batchSize },
        );
        if (pendingRows.length === 0) {
          break;
        }

        afterId = pendingRows[pendingRows.length - 1].campaignContact.id;
        batchesProcessed += 1;

        const validItems: Array<{
          campaignContactId: number;
          contactId: number;
          email: string;
          subject: string;
          body: string;
        }> = [];
        const invalidItems: Array<{
          campaignContactId: number;
          contactId: number;
          reason: string;
        }> = [];

        for (const { campaignContact, contact } of pendingRows) {
          if (blockedEmails.has(normalizePrimaryEmail(contact.email))) {
            await campaignRepo
              .cancelContact(campaign.id, contact.id)
              .catch(() => {});
            continue;
          }
          const rendered = renderEmailTemplate(
            campaign.subjectTemplate,
            campaign.bodyTemplate,
            contact as unknown as Record<string, unknown>,
          );
          if (!rendered.valid) {
            invalidItems.push({
              campaignContactId: campaignContact.id,
              contactId: contact.id,
              reason:
                rendered.missingVariables.length > 0
                  ? `Missing required template variables: ${rendered.missingVariables.join(", ")}`
                  : "Rendered email subject and body cannot be empty",
            });
          } else {
            validItems.push({
              campaignContactId: campaignContact.id,
              contactId: contact.id,
              email: contact.email,
              subject: rendered.subject,
              body: rendered.body,
            });
          }
        }

        const slotResult = computeSendSlotsInternal({
          campaign,
          contacts: validItems.map((v) => ({ id: v.contactId })),
          now,
          initialCursorTime: cursorTime,
          existingSentCountsByDate: countsByDate,
        });
        cursorTime = slotResult.nextCursorTime;
        for (const [k, v] of slotResult.countsByDate.entries()) {
          countsByDate.set(k, v);
        }
        const slotMap = new Map(
          slotResult.slots.map((s) => [s.contactId, s.scheduledAt]),
        );

        const res = await messageRepo.applyScheduleResults({
          campaignId: campaign.id,
          invalid: invalidItems,
          valid: validItems.map((v) => ({
            ...v,
            scheduledAt: slotMap.get(v.contactId)!,
            trackingId: campaign.openTrackingEnabled
              ? crypto.randomUUID()
              : null,
          })),
        });
        totalScheduledCount += res.scheduledCount;
        totalFailedValidationCount += res.failedValidationCount;

        if (pendingRows.length < batchSize) {
          break;
        }
      }

      logger?.info("scheduler", "Scheduled campaign contacts", {
        operation: "schedule_campaign",
        campaign_id: campaign.id,
        scheduledCount: totalScheduledCount,
        failedValidationCount: totalFailedValidationCount,
        hasMore,
      });

      return {
        scheduledCount: totalScheduledCount,
        failedValidationCount: totalFailedValidationCount,
        hasMore,
        nextAfterId: afterId,
        nextCursorTime: cursorTime,
        countsByDate,
      };
    },
  };
}

export type SchedulerService = ReturnType<typeof createSchedulerService>;
