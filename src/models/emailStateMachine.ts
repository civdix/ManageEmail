import type { EmailJobStatus } from "../types/domain.js";
import { ValidationError } from "../utils/errors.js";

export const EMAIL_STATES: readonly EmailJobStatus[] = [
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

const ALLOWED_TRANSITIONS: Record<EmailJobStatus, readonly EmailJobStatus[]> = {
  QUEUED: ["SCHEDULED", "FAILED", "CANCELLED"],
  SCHEDULED: ["SCHEDULED", "SENDING", "FAILED", "CANCELLED"],
  SENDING: ["SENT", "FAILED", "SCHEDULED"],
  SENT: ["OPENED", "REPLIED", "BOUNCED"],
  OPENED: ["OPENED", "REPLIED", "BOUNCED"],
  REPLIED: [],
  BOUNCED: [],
  FAILED: ["SCHEDULED", "QUEUED"],
  CANCELLED: [],
};

export function canTransitionEmailStatus(
  from: EmailJobStatus,
  to: EmailJobStatus,
): boolean {
  const allowed = ALLOWED_TRANSITIONS[from];
  return Boolean(allowed && allowed.includes(to));
}

export function assertEmailTransition(
  from: EmailJobStatus,
  to: EmailJobStatus,
  context = "email job",
): void {
  if (!canTransitionEmailStatus(from, to)) {
    throw new ValidationError(
      `Invalid ${context} status transition: ${from} -> ${to}`,
    );
  }
}
