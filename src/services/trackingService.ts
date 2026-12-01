import type { IMessageRepository } from "../repositories/interfaces.js";
import type { AppLogger } from "../utils/logger.js";

export function createTrackingService(
  messageRepo: IMessageRepository,
  logger?: AppLogger,
) {
  return {
    async recordOpenByTrackingId(trackingId: string) {
      if (!trackingId) return { recorded: false };
      const res = await messageRepo.recordOpen(trackingId, new Date());
      if (res.recorded) {
        logger?.info("open_tracking", "Open detected via tracking pixel", {
          operation: "open_detected",
          campaign_id: res.campaignId,
          contact_id: res.contactId,
          email_message_id: res.emailMessageId,
        });
      }
      return res;
    },
  };
}

export type TrackingService = ReturnType<typeof createTrackingService>;
